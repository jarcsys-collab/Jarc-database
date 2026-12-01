// Values with counts for the board toolbar's Quick filters (T2): GET /boards/:id/records/facets?keys=a,b&filter&also&q&archived&search&limit.
//
// One aggregation per request, for at most MAX_KEYS columns:
//   $match   the board, the archived flag, the search text and every condition that names none of the asked columns (index board_active)
//   $project only the fields still needed (the asked columns and those the remaining conditions read)
//   $facet   one branch per column, plus __total (records matching every condition):
//              $match  the remaining conditions, EXCEPT the column's own (below) — a column's counts show what choosing a value
//                      would give, as monday.com does
//              then    choices / text / number / people: the cell's distinct entries ($setUnion, so a record counts once per value),
//                      blank ("" / null / missing / []) as "", optional search within the values (escaped, case-insensitive),
//                      counted, blank first then most frequent, at most `limit` (+1 to tell that more exist)
//                      checkbox: "true" (ticked) / "false" (anything else, as `unchecked`)
//                      date:     one count per period (DATE_BUCKETS, the existing datePreset periods, counted from today in
//                                TIME_ZONE) and blank: a record can be in several periods (today is also this week)
//                      group:    the record's group (groupId) by name; "" = no group
// A column's own conditions: the top-level conditions (of filter and of also, when joined by "and") that name only that column,
// a rule on it or a group whose every rule is on it. Conditions joined by "or" at the top, and groups mixing columns, always apply
// (leaving one out could only show wrong counts). Nothing here changes how filters match: the same filterQuery builds every part.
//
// Refused (400, before any query): Connect, Mirror and Files columns (their values are links or files; S0-B restricted columns are
// Connect / Mirror, so the refusal is the same for everyone and tells nothing about the linked board), unknown columns, more than
// MAX_KEYS columns, search with more than one column.
const { fail, isSafeKey } = require("../validation/common");
const recordFilter = require("./record-filter");

const MAX_KEYS = 8;
const LIMIT = Object.freeze({ default: 50, max: 200 });
const SEARCH_MAX = 100;
const REFUSED_TYPES = new Set(["connect", "mirror", "files"]);
// Date periods offered as quick choices (each is an existing datePreset period, so a chosen one is saved as a relative condition).
const DATE_BUCKETS = Object.freeze(["yesterday", "today", "tomorrow", "lastWeek", "thisWeek", "nextWeek", "lastMonth", "thisMonth", "nextMonth"]);
const TOTAL = "__total";
// Values longer than this come back as their first VALUE_MAX characters with truncated: true (see branchFor). It is the filter's
// value limit, so every value returned whole can be chosen exactly, and a truncated one can't be named by a filter at all.
const VALUE_MAX = recordFilter.MAX.value;

// ?keys=a,b,c → the columns, checked against the board.
function facetKeys(raw, board) {
  if (typeof raw !== "string" || !raw.trim()) fail("keys must list 1 to 8 column keys, separated by commas.");
  const keys = [...new Set(raw.split(",").map((k) => k.trim()).filter(Boolean))];
  if (!keys.length || keys.length > MAX_KEYS) fail(`keys must list 1 to ${MAX_KEYS} column keys, separated by commas.`);
  const byKey = new Map(board.columns.map((c) => [c.key, c]));
  return keys.map((key) => {
    if (!isSafeKey(key) || !byKey.has(key)) fail(`keys names a column this board doesn't have (${String(key).slice(0, 40)}).`);
    const column = byKey.get(key);
    if (REFUSED_TYPES.has(column.type)) fail(`"${String(column.label || key).slice(0, 40)}" has no values to count (links, mirrored values and files aren't counted).`);
    return column;
  });
}

// The keys a node reads (rules and nested groups).
const keysOf = (node) => new Set(recordFilter.rulesIn(node).map((r) => r.key));
// A filter as its top-level parts: [{ node, keys }]. Joined by "or" (with more than one part): one part, never left out.
function conjuncts(filter) {
  if (!filter) return [];
  const parts = [...(filter.rules || []).map((r) => ({ op: "and", rules: [r] })), ...(filter.groups || [])];
  if (filter.op === "or" && parts.length > 1) return [{ node: filter, keys: keysOf(filter) }];
  return parts.map((node) => ({ node, keys: keysOf(node) }));
}
// A part that names only this column: the column's own condition.
const ownOf = (part, key) => part.keys.size > 0 && [...part.keys].every((k) => k === key);

const asString = (expr) => ({ $convert: { input: expr, to: "string", onError: "", onNull: "" } });
// Blank as the server's filter reads it (record-filter.js literals): "", null or missing; an empty list is not Blank there.
const isBlank = (path) => ({ $in: [{ $ifNull: [path, ""] }, [""]] });

function branchFor(column, { others, today, search, limit }) {
  const stages = others.length ? [{ $match: others.length === 1 ? others[0] : { $and: others } }] : [];
  const path = `$values.${column.key}`;
  if (column.type === "checkbox") {
    stages.push({ $group: { _id: { $cond: [{ $in: [{ $ifNull: [path, null] }, [true, "true"]] }, "true", "false"] }, n: { $sum: 1 } } });
    return stages;
  }
  if (column.type === "date") {
    const sums = { [`b_`]: { $sum: { $cond: [isBlank(path), 1, 0] } } };
    for (const name of DATE_BUCKETS) {
      const [from, to] = recordFilter.presetRange(name, 0, today);
      sums[`b_${name}`] = { $sum: { $cond: [{ $and: [{ $eq: [{ $type: path }, "string"] }, { $gte: [path, from] }, { $lte: [path, to] }] }, 1, 0] } };
    }
    stages.push({ $group: { _id: null, ...sums } });
    return stages;
  }
  // Every other column: its distinct entries. A list counts each entry once; "", null or missing is blank (""). An empty list
  // counts under no value: choosing Blank on the server doesn't show it (record-filter.js literals), so the counts match the list.
  const source = column.type === "group" ? "$groupId" : path;
  stages.push({ $project: { v: { $cond: [{ $isArray: source }, { $setUnion: [source, []] }, [source]] } } });
  stages.push({ $unwind: "$v" });
  stages.push({ $project: { v: asString("$v") } });
  if (search) stages.push({ $match: { v: { $regex: recordFilter.escapeRegex(search), $options: "i" } } });
  // A value longer than VALUE_MAX (the longest value a filter can name) is grouped by its first VALUE_MAX characters and a hash of
  // the whole value: still one count per distinct value, but the answer holds at most VALUE_MAX characters per value, so it can
  // never approach MongoDB's 16 MB document limit (99,000-character migrated notes gave BSONObjectTooLarge, review 12 I2).
  stages.push({ $group: { _id: { $cond: [{ $gt: [{ $strLenCP: "$v" }, VALUE_MAX] }, { p: { $substrCP: ["$v", 0, VALUE_MAX] }, h: { $toHashedIndexKey: "$v" } }, "$v"] }, n: { $sum: 1 } } });
  stages.push({ $addFields: { blank: { $cond: [{ $eq: ["$_id", ""] }, 1, 0] } } });
  stages.push({ $sort: { blank: -1, n: -1, _id: 1 } });
  stages.push({ $limit: limit + 1 });
  return stages;
}

// The pipeline for one request. parts: { filter, also, q (query parts for the search text, already built), archived } where filter
// and also are the board-checked filters. ctx: { me, today } for this reading.
function facetPipeline(board, columns, { filter, also, searchParts = [], archived }, { ctx, search = null, limit = LIMIT.default }) {
  const today = ctx.today, byKey = new Map(board.columns.map((c) => [c.key, c]));
  const asked = new Set(columns.map((c) => c.key));
  const query = (node) => recordFilter.filterQuery(node, board, ctx);
  const all = [...conjuncts(filter), ...conjuncts(also)];
  const common = [{ archived }, ...searchParts], rest = [];
  for (const part of all) {
    if ([...part.keys].some((k) => asked.has(k))) rest.push({ ...part, query: query(part.node) });
    else common.push(query(part.node));
  }
  const fields = new Set(["groupId"]);
  for (const c of columns) if (c.type !== "group") fields.add(`values.${c.key}`);
  for (const part of rest) for (const k of part.keys) { const c = byKey.get(k); if (c && c.type !== "group") fields.add(`values.${k}`); else if (k === "updatedAt") fields.add("updatedAt"); }
  const facet = { [TOTAL]: [...(rest.length ? [{ $match: rest.length === 1 ? rest[0].query : { $and: rest.map((p) => p.query) } }] : []), { $group: { _id: null, n: { $sum: 1 } } }] };
  for (const column of columns) {
    const others = rest.filter((p) => !ownOf(p, column.key)).map((p) => p.query);
    facet[column.key] = branchFor(column, { others, today, search, limit });
  }
  return [{ $match: { $and: common } }, { $project: Object.fromEntries([...fields].map((f) => [f, 1])) }, { $facet: facet }];
}

// The aggregation's one document → { total, facets: { key: { values: [{ value, count, truncated? }], more, failed? } } }.
// truncated: the value is longer than VALUE_MAX; `value` is its beginning (it can't be chosen: a filter can't name it) and `hash`
// identifies the whole value, so two long values sharing their first VALUE_MAX characters are two entries, never one merged count.
// No condition is ever built from a truncated entry: the browser disables it, and a filter value is at most VALUE_MAX characters
// and matches exactly (so the 500-character beginning, if typed in, matches only a cell that is exactly that text).
// failed (service level, services/record-service.js): that column's counts couldn't be computed; the other columns still are.
function facetResult(board, columns, doc, { limit = LIMIT.default } = {}) {
  const out = { total: doc?.[TOTAL]?.[0]?.n || 0, facets: {} };
  const groupName = new Map((board.groups || []).map((g) => [g.id, g.name]));
  for (const column of columns) {
    const rows = doc?.[column.key] || [];
    if (column.type === "checkbox") {
      const n = Object.fromEntries(rows.map((r) => [r._id, r.n]));
      out.facets[column.key] = { values: [{ value: "true", count: n.true || 0 }, { value: "false", count: n.false || 0 }], more: false };
      continue;
    }
    if (column.type === "date") {
      const row = rows[0] || {};
      out.facets[column.key] = { values: [...DATE_BUCKETS.map((name) => ({ value: name, count: row[`b_${name}`] || 0 })), { value: "", count: row.b_ || 0 }], more: false };
      continue;
    }
    // hash: tells apart two long values that begin with the same 500 characters (each keeps its own count; neither can be chosen).
    let values = rows.slice(0, limit).map((r) => (r._id && typeof r._id === "object" ? { value: String(r._id.p), count: r.n, truncated: true, hash: String(r._id.h) } : { value: r._id, count: r.n }));
    // A group by its name ("" = no group); a group ID no longer on the board can't be chosen, so it isn't offered.
    if (column.type === "group") values = values.map((v) => (v.value === "" ? v : { value: groupName.get(v.value), count: v.count })).filter((v) => typeof v.value === "string");
    out.facets[column.key] = { values, more: rows.length > limit };
  }
  return out;
}

// ?search= and ?limit=
function facetOptions(query, keys) {
  const rawSearch = query.search, rawLimit = query.limit;
  let search = null, limit = LIMIT.default;
  if (rawSearch !== undefined) {
    if (typeof rawSearch !== "string") fail("search must be given once.");
    search = rawSearch.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
    if (search.length > SEARCH_MAX) fail(`search can be at most ${SEARCH_MAX} characters.`);
    if (search && keys.length !== 1) fail("search works on one column at a time.");
    if (!search) search = null;
  }
  if (rawLimit !== undefined) {
    if (typeof rawLimit !== "string" || !/^\d{1,3}$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > LIMIT.max) fail(`limit must be a whole number from 1 to ${LIMIT.max}.`);
    limit = Number(rawLimit);
  }
  return { search, limit };
}

module.exports = { MAX_KEYS, LIMIT, VALUE_MAX, TOTAL, DATE_BUCKETS, REFUSED_TYPES, facetKeys, facetOptions, facetPipeline, facetResult, conjuncts, ownOf };
