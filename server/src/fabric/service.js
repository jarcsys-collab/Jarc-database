// Fabric Data, read only: the dataset explorers (sales → FactSales, inventory → FactInventory, customerLedger →
// FactDetailedCustLedgerEntry, purchaseOrders → FactPurchaseOrders, salesOrders → FactSalesOrders, receivingReport → FactReceivingReport, issuance → FactIssuance; datasets.js) and the v1 invoice
// views over FactSales (FABRIC_INVOICE_VIEWS). Dataset access = { datasets: Set, sensitive: boolean }: sensitive fields are
// never projected or returned without it. Invoice access = { cost: boolean } (= sensitive): landed cost, profit and margin are
// computed only for it. Output values: JS numbers stay numbers, Decimal128 becomes an exact string, dates ISO strings,
// ObjectIds hex; no driver type reaches JSON.
const { FIELD_NAMES, COST_FIELD, DOTTED_FIELD, KEY_FIELDS, HEADER_FIELDS, isRestricted } = require("./fields");
const { DATASET_NAMES, datasetNamed, permittedFields, typeOfField, sensitiveFor } = require("./datasets");
const { DatasetSource, MIN_DATE } = require("./source");
const { and, afterInOrder, sortKeys, prefix, contains, valueOf } = require("./repository");
const { fabricError, isFabricError } = require("./errors");
const { encodeCursor, decodeCursor, decodeTimedCursor, recordsQuery, resolveWindow, LIMITS, CURSOR_MAX, SESSION_CURSOR_MAX } = require("./validation");
const { ApiError } = require("../middleware/errors");
const { Double } = require("mongodb");
const fm = require("./filter-model");
const { compileFilter, boundedProblem, filterHash, keysetExpr } = require("./filter-compile");

// ---- Advanced filters (session API only) ----
// "Posting_Date" → "Posting date", "invoice_item_id" → "Invoice item id" (words in capitals stay as they are).
const labelOf = (name) => name.split(/[_.]+/).filter(Boolean).map((w, i) => (/^[A-Z0-9]+$/.test(w) && w.length > 1 ? w : i === 0 ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w.toLowerCase())).join(" ");
// The kind a field is shown with, even when it can't be filtered (sensitive or disabled).
const shownKind = (ds, f) => fm.fieldKind(ds, f) || ({ date: "date", number: "number", decimal: "number", bool: "bool" }[ds.types[f]] || (ds.filtering.categories.includes(f) ? "category" : "text"));
// The named sort (not company-bound) whose index keys orderBy is a prefix of, in index or exact reverse direction:
// { sort, dir } (dir as the sort's lead direction for sortKeys), or null.
function orderByIndexMatch(ds, orderBy) {
  for (const [name, def] of Object.entries(ds.sorts)) {
    if (def.requiresCompany || def.noDateWindow) continue;
    const keys = def.keys.filter(([f]) => f !== "_id");
    if (orderBy.length > keys.length || !orderBy.every(([f], i) => keys[i][0] === f)) continue;
    const same = orderBy.every(([, d], i) => d === keys[i][1]), reverse = orderBy.every(([, d], i) => d === -keys[i][1]);
    if (!same && !reverse) continue;
    const leadDir = def.keys.find(([f]) => f === def.lead)[1];
    return { sort: name, dir: same ? leadDir : -leadDir };
  }
  return null;
}
// Who a cursor belongs to: the session's person or the token.
// The window-size count of a range is reused this long (and at most this many ranges are kept).
const WINDOW_COUNT_MS = 30 * 1000;
const WINDOW_COUNT_ENTRIES = 500;
// A filter model that is only exact company equalities under AND: compiled to the company index key, bounded like company=.
const companyEqualityOnly = (ds, model) => Boolean(model && (model.op === "and" || model.items?.length === 1) && Array.isArray(model.items) && model.items.length
  && model.items.every((c) => c && !Array.isArray(c.items) && c.field === ds.companyField && c.op === "eq" && typeof c.value === "string" && c.value !== ""));
const callerOf = (access) => (access?.via ? `${access.via}:${access.via === "token" ? access.tokenId : access.actorId}` : null);

// ---- All records (session API only: window=all, validation.js recordsQuery { allRecords }) ----
// A date-led list without a date window is read as consecutive PHASES, each one index-bounded range of the date index:
//   dated        the date field holds a date that is a real one: { $gte: 1900-01-01 } where the date field is one of the dataset's
//                blankDateFields, otherwise { $gte: MIN_DATE } (every date; future dates included)
//   placeholder  (only where the date field is one of the dataset's blankDateFields) a date before 1900, the source's "no date":
//                { $gte: MIN_DATE, $lt: 1900-01-01 }
//   undated      everything else (null, missing, any other BSON type): DatasetSource.undatedMatch, { $not: { $gte: MIN_DATE } }
// The phases are served in this order in BOTH sort directions (the direction applies within each phase). A row's phase is
// decided by these very expressions: "undated" is the exact complement of { $gte: MIN_DATE }, and the other two split
// { $gte: MIN_DATE } at one instant, so every row the dataset serves is in exactly one phase.
// The ONE exception is an ARRAY in the date field (the source, typed columns, is not known to write one). MongoDB matches an
// array when any element satisfies each operator, sorts it by its lowest (up) or highest (down) element, and compares it as one
// value in $expr; an index on it is multikey and can't be walked in order. The true consequences, all of them kept honest:
//   - such a row is in every phase one of its elements falls in (dated and placeholder both, with dates on both sides of 1900),
//     so it can be returned MORE THAN ONCE, also on several pages of one phase (its place in the order is not a position the
//     continuation can pass: afterInOrder / keysetExpr { arrayKeys } keep it matched instead of losing it);
//   - a page that ENDS on such a row has no position to continue from (allRecordsPosition: null): hasMore true, nextCursor
//     null, cursorTooLong true, complete false. The rows after it can't be reached at that page size (a larger page can);
//   - no list is "complete" with a row skipped: every other row is placed by its own scalar value exactly once, and an array
//     row stays matched until the last page of its phase.
// A single walk of the index can't do this: once its position is on a non-date value the continuation bound re-reads every
// dated key on each page, and going up it would serve the undated rows first.
function allRecordsPhases(ds) {
  const f = ds.dateField, undatedPhase = { name: "undated", match: DatasetSource.undatedMatch(ds) };
  if (!ds.blankDateFields.includes(f)) return [{ name: "dated", match: { [f]: { $gte: MIN_DATE } } }, undatedPhase];
  return [{ name: "dated", match: { [f]: { $gte: fm.BLANK_DATE_BEFORE } } }, { name: "placeholder", match: { [f]: { $gte: MIN_DATE, $lt: fm.BLANK_DATE_BEFORE } } }, undatedPhase];
}
// The position of an all-records page as its cursor carries it (all-records lists only: every other list keeps its cursor values
// exactly as before). The undated phase holds whatever the source wrote in the date field:
//   a number that is not finite (NaN, Infinity, -Infinity) goes as a BSON Double, so the cursor holds its Extended JSON and the
//     next page's keyset compares the very same value (MongoDB orders NaN below every other number and equal to itself). As a
//     plain number it has no cursor form, and the list would stop at that row (cursorTooLong) with the rows after it unreachable;
//   an invalid Date (a stored date outside what JavaScript can hold: the driver reads it without its value) can't be carried at
//     all: null, so the page says cursorTooLong and is never "complete" (and nothing throws);
//   an ARRAY is not a position at all (see the phases above): a cursor carrying it made the next page's comparison skip the
//     rest of the phase while the list still ended "complete". null, as for the invalid Date;
//   any other value a cursor is not known to carry exactly (a regular expression, binary data, a timestamp, any other BSON
//     wrapper or class): null as well. Carried, and tested: null, text, numbers, booleans, dates, ObjectIds, decimals and plain
//     documents.
const CARRIED_BSON = new Set(["ObjectId", "Decimal128", "Double", "Int32", "Long"]);
const carriedExactly = (v) => {
  if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") return true;
  if (typeof v !== "object" || Array.isArray(v)) return false;
  if (v instanceof Date) return !Number.isNaN(v.getTime());
  if (v._bsontype) return CARRIED_BSON.has(v._bsontype);
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const allRecordsPosition = (values) => (values.every(carriedExactly) ? values.map((v) => (typeof v === "number" && !Number.isFinite(v) ? new Double(v) : v)) : null);
const thousands = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
// Why a search or a filter is refused in all-records mode, in words (the codes are the existing ones).
const ALL_BOUNDED_MESSAGE = (ds) => `This filter can't run across all records of ${ds.label}. Choose a date range of up to ${ds.maxDays} days, or add an exact company, and try again.`;
function allTooLargeMessage(ds, { max, estimate, company }) {
  if (company) return `Search and filters can't run across all records of this company in ${ds.label} (more than ${thousands(max)}). Choose a date range of up to ${ds.maxDays} days and try again.`;
  // A dataset with a base filter never states its collection size (it counts rows the dataset doesn't serve).
  const size = !ds.baseFilter && Number.isInteger(estimate) && estimate > max ? `about ${thousands(estimate)}` : `more than ${thousands(max)}`;
  return `Search and filters can't run across all ${size} records of ${ds.label}. Choose a date range of up to ${ds.maxDays} days, or an exact company, and try again.`;
}

// A value as JSON may carry it.
function plain(value) {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  switch (value._bsontype) {
    case "Decimal128": return value.toString();
    case "ObjectId": return value.toHexString();
    case "Long": return value.toString();
    case "Int32": case "Double": return Number(value.valueOf());
    default: break;
  }
  if (Array.isArray(value)) return value.map(plain);
  return null; // nested documents and other BSON types are never passed through
}
function typeOf(value) {
  if (value === undefined || value === null) return "null";
  if (value instanceof Date) return "date";
  if (typeof value === "number" || value?._bsontype === "Int32" || value?._bsontype === "Double" || value?._bsontype === "Long") return "number";
  if (typeof value === "string") return "string";
  if (typeof value === "boolean") return "bool";
  if (value?._bsontype === "Decimal128") return "decimal";
  if (value?._bsontype === "ObjectId") return "objectId";
  return "null";
}
const round2 = (n) => (typeof n === "number" && Number.isFinite(n) ? Math.round(n * 100) / 100 : null);
// A header value from repository.invoiceSummary: { n, i, v } for the first line that has one, or null.
const firstPresent = (first) => (first && typeof first === "object" && !first._bsontype && !(first instanceof Date) ? first.v ?? null : null);
const distinct = (values) => (Array.isArray(values) ? [...new Set(values.filter((v) => v !== null && v !== undefined).map(plain))].sort() : []);
const costOf = (doc) => ({ landedCost: plain(doc.costLanded), profit: plain(doc.costProfit), marginPct: round2(doc.costMargin), rowsWithCost: doc.rowsWithCost ?? 0 });
const accessOut = (access) => ({ cost: Boolean(access?.cost) });

function lineItem(doc, cost) {
  const item = {
    id: plain(doc._id), lineNo: plain(doc.Line_No), hasLineDetail: doc.Line_No !== null && doc.Line_No !== undefined,
    itemId: plain(doc.invoice_item_id), itemName: plain(doc.invoice_item_name), description2: plain(doc.Description_2),
    quantity: plain(doc.invoice_item_quantity), amount: plain(doc.invoice_item_amount),
    quantitySales: plain(doc.invoice_item_quantity_sales), amountSales: plain(doc.invoice_item_amount_sales), unitPrice: plain(doc.Unit_Price),
    uom: plain(doc.uom_code ?? doc.uom), salesDataSource: plain(doc.sales_data_source), salesType: plain(doc.sales_type)
  };
  if (cost) item.cost = { landedCostPerUnit: plain(doc.lc), landedCost: plain(doc.lineCost), profit: plain(doc.lineProfit), marginPct: round2(doc.lineMargin) };
  return item;
}

// ---- Dataset explorers ----
// The access a dataset response reports: the datasets this caller may read and whether it sees sensitive fields (of `ds` when
// given: the customer ledger has its own sensitive list, datasets.js sensitiveFor; /status reports the readers' flag).
const datasetAccess = (access, ds = null) => ({ datasets: DATASET_NAMES.filter((n) => access?.datasets?.has?.(n)), sensitive: ds ? sensitiveFor(access, ds) : access?.sensitive === true });
// A field's value as JSON carries it; Business Central's blank dates (0001-01-01) become null.
function outValue(ds, field, raw) {
  if (raw instanceof Date && ds.blankDateFields.includes(field) && raw.getUTCFullYear() < 1900) return null;
  return plain(raw);
}
// A row's date, labelled (only for a dataset with dateStatus, datasets.js; issuance): "dated" = a real date; "placeholder" = a
// date before 1900 (the source's zero date: not a date, the real one is unknown; its value is returned as null); "undated" = no
// date at all (null, missing or not a date). Additive: the value itself is unchanged (null in the last two cases).
const dateStatusOf = (raw) => (raw instanceof Date && !Number.isNaN(raw.getTime()) ? (raw.getUTCFullYear() < 1900 ? "placeholder" : "dated") : "undated");
const REASON_ORDER = ["FABRIC_UNSAFE_CREDENTIALS", "FABRIC_UNAVAILABLE", "FABRIC_SOURCE_MISSING", "FABRIC_INDEX_REQUIRED"];
const sortModes = (ds, info) => Object.fromEntries(Object.keys(ds.sorts).map((s) => [s, info?.hints[s] ? "indexed" : info?.small ? "small" : "unavailable"]));

class FabricService {
  // repository: FabricRepository; sources: { [dataset]: DatasetSource }; indexes: FabricIndexes (the invoice views);
  // config: config.fabricData; now: for tests.
  constructor({ repository, sources = {}, indexes, config, connection = null, now = () => new Date() }) {
    this.repository = repository;
    this.sources = sources;
    this.indexes = indexes;
    this.config = config;
    this.connection = connection;
    this.now = now;
  }

  // The rows in one range (window + company), counted up to max + 1 with the query's index; reused for WINDOW_COUNT_MS. Only the
  // count is kept (no caller, filter or value from a row), so it is the same for every reader of the dataset.
  // at: now in ms (this.now()). Returns { rows, at }: at is when that count was taken (earlier when it was reused).
  async windowRows(ds, plan, window, company, match, max, at) {
    if (!this.windowCounts) this.windowCounts = new Map();
    const key = JSON.stringify([ds.name, plan.mode, plan.hint ?? null, window ? [window.dateFrom, window.dateTo] : null, company ? [company.value] : null, max]);
    const hit = this.windowCounts.get(key);
    if (hit && at - hit.at >= 0 && at - hit.at < WINDOW_COUNT_MS) return { rows: hit.rows, at: hit.at };
    const rows = await this.repository.countMatching(ds, match, { hint: plan.hint, limit: max + 1 });
    if (this.windowCounts.size >= WINDOW_COUNT_ENTRIES) this.windowCounts.delete(this.windowCounts.keys().next().value);
    this.windowCounts.set(key, { at, rows });
    return { rows, at };
  }

  get limits() {
    return { defaultDays: LIMITS.defaultDays, maxDays: LIMITS.maxDays, maxWindowRows: this.config.maxWindowRows, recordPageMax: LIMITS.recordPageMax, recordPageDefault: LIMITS.recordPageDefault, unindexedScanMax: this.config.unindexedScanMax ?? 20000, invoicePageMax: LIMITS.invoicePageMax, linePageMax: LIMITS.linePageMax };
  }

  source(name) {
    const source = this.sources[name];
    if (!source || !datasetNamed(name)) throw new Error("fabric service: no such dataset source.");
    return source;
  }

  // Always answers (the route sends 200): per dataset the caller may read, whether it's there, its mode (indexed | small |
  // unavailable), size estimate, missing indexes and date span. available: at least one dataset can be read.
  async status(access) {
    const datasets = {};
    for (const name of datasetAccess(access).datasets) datasets[name] = await this.datasetStatus(name);
    const states = Object.values(datasets);
    const available = states.some((d) => d.available);
    const reason = available ? null : REASON_ORDER.find((r) => states.some((d) => d.reason === r)) || "FABRIC_UNAVAILABLE";
    const out = { available, reason, checkedAt: this.now().toISOString(), datasets, access: datasetAccess(access), limits: this.limits };
    if (this.config.invoiceViews && access?.datasets?.has?.("sales")) {
      try {
        const caps = await this.indexes.capabilities();
        out.invoiceViews = { capabilities: { invoiceList: caps.invoiceList, invoiceDetail: caps.invoiceDetail }, missingIndexes: caps.missingIndexes };
      } catch (error) {
        if (!isFabricError(error)) throw error;
        out.invoiceViews = { capabilities: { invoiceList: false, invoiceDetail: false }, missingIndexes: [] };
      }
    }
    return out;
  }

  // The latest date that is not after now: `latest` itself unless it is in the future, then the source's (null when unknown).
  async latestPast(source, latest) {
    const now = this.now();
    if (!(latest instanceof Date) || latest <= now) return latest instanceof Date ? latest : null;
    return source.latestNotAfter(now);
  }

  async datasetStatus(name) {
    const ds = datasetNamed(name), source = this.source(name);
    const window = (small) => ({ field: ds.dateField, defaultDays: LIMITS.defaultDays, maxDays: ds.windowOptionalWhenSmall && small ? null : ds.maxDays, optional: Boolean(ds.windowOptionalWhenSmall && small) });
    try {
      // Fresh: MongoDB counts a missing collection as 0 documents, and listIndexes says it's gone (FABRIC_SOURCE_MISSING).
      source.invalidate();
      const info = await source.info();
      const bounds = await source.shownBounds(); // bounds(), minus a blank (0001-01-01) date where the date field can be blank
      const mode = DatasetSource.modeOf(info, ds);
      // undated (P12, additive): rows no date window reaches exist (true), don't (false) or can't be checked without a scan
      // (null). Window-by-window clients use it to know /export is needed for every row; one indexed count, limit 1.
      // A failed check (timeout, FABRIC_BUSY) never makes a healthy dataset look unavailable: it reports undated null (unknown).
      const undated = mode === "unavailable" ? null : await source.hasUndated().catch((error) => { if (isFabricError(error)) return null; throw error; });
      return {
        available: mode !== "unavailable", reason: mode === "unavailable" ? "FABRIC_INDEX_REQUIRED" : null, label: ds.label, mode,
        // A dataset with a base filter (the customer ledger) reports no estimate: collection metadata counts the excluded rows
        // too, and the difference to an export's count would reveal how many there are (P12 review MINOR-5).
        estimate: ds.baseFilter ? null : info.estimate, missingIndexes: info.missingIndexes, earliestDate: plain(bounds.earliestDate), latestDate: plain(bounds.latestDate),
        undated, sorts: sortModes(ds, info), window: window(mode === "small"),
        // Only for a dataset whose default view must not follow a future-dated row (purchase orders): the latest date that is
        // not after today, which is where the default window ends and what the browser states as the source's latest date.
        ...(ds.defaultWindowAtLatestPast === true ? { latestDateNotAfterToday: plain(await this.latestPast(source, bounds.latestDate)) } : {}),
        // Only for a dataset whose row rule leaves source rows out and says so (datasets.js rowCounts; issuance): three counts,
        // reported separately. raw is collection metadata (an estimate, never a scan); included is one count over the dataset's
        // own index; excluded is the difference. A count that can't be read (no index, timeout) is null, never a guess.
        ...(ds.rowCounts === true ? { rowCounts: mode === "unavailable" ? { raw: Number.isInteger(info.estimate) ? info.estimate : null, included: null, excluded: null, rawIsEstimate: true } : await source.rowCounts().catch((error) => { if (isFabricError(error)) return { raw: Number.isInteger(info.estimate) ? info.estimate : null, included: null, excluded: null, rawIsEstimate: true }; throw error; }) } : {})
      };
    } catch (error) {
      if (!isFabricError(error)) throw error;
      const reason = ["FABRIC_SOURCE_MISSING", "FABRIC_UNSAFE_CREDENTIALS"].includes(error.code) ? error.code : "FABRIC_UNAVAILABLE";
      return { available: false, reason, label: ds.label, mode: "unavailable", estimate: null, missingIndexes: [], earliestDate: null, latestDate: null, undated: null, sorts: sortModes(ds, null), window: window(false) };
    }
  }

  // GET /:dataset/schema: no database call. Sensitive fields are left out entirely unless the caller may see them.
  // advanced (session API only): each field also gets label, kind, operators [{ op, class }], valueSource, orderable and
  // requiresDateWindow, and the response gets filterModel, orderBy, dateWindow and searchFields. Without it: unchanged.
  schema(name, access, { advanced = false } = {}) {
    const out = this.baseSchema(name, access);
    if (!advanced) return out;
    const ds = datasetNamed(name);
    const required = !ds.windowOptionalWhenSmall;
    out.fields = out.fields.map((f) => {
      const operators = fm.fieldOperators(ds, f.name);
      return { ...f, label: labelOf(f.name), kind: shownKind(ds, f.name), operators, valueSource: fm.valueSource(ds, f.name), orderable: fm.orderable(ds, f.name), requiresDateWindow: required && operators.length > 0 };
    });
    const c = fm.catalog();
    const { maxDepth, maxConditions, maxGroups, maxListValues, maxText, maxEncoded } = c.limits;
    out.filterModel = { version: c.version, limits: { maxDepth, maxConditions, maxGroups, maxListValues, maxText, maxEncoded, maxN: c.limits.maxN }, weekStarts: c.weekStarts, timeZone: c.timeZone, units: c.units, operators: c.operators.map(({ id, label, shape, nullable }) => ({ op: id, label, shape, nullable })) };
    out.orderBy = { maxKeys: c.orderBy.maxKeys };
    out.dateWindow = { field: ds.dateField, required, defaultDays: LIMITS.defaultDays, maxDays: ds.maxDays };
    out.searchFields = ds.searchFields.map(([field, match]) => ({ field, match }));
    return out;
  }

  baseSchema(name, access) {
    const ds = datasetNamed(name);
    const sensitive = sensitiveFor(access, ds);
    const filterFields = new Set(Object.values(ds.filters).map((f) => f.field));
    const searchFields = new Set(ds.searchFields.map(([f]) => f));
    const sortOf = Object.fromEntries(Object.entries(ds.sorts).map(([s, def]) => [def.lead, s]));
    return {
      dataset: ds.name, label: ds.label,
      fields: permittedFields(ds, sensitive).map((f) => ({ name: f, type: typeOfField(ds, f), sensitive: ds.sensitive.includes(f), filterable: filterFields.has(f), sortable: Boolean(sortOf[f]), sort: sortOf[f] || null, searchable: searchFields.has(f) })),
      filters: Object.entries(ds.filters).map(([filter, f]) => ({ name: filter, field: f.field, type: f.type })),
      // requiresCompany: the records request must name a company (company=~ for none); dateRange false: dateFrom / dateTo
      // are refused with this sort.
      sorts: Object.entries(ds.sorts).map(([s, def]) => ({ name: s, field: def.lead, keys: def.keys.map(([f]) => f), default: s === ds.defaultSort, requiresCompany: def.requiresCompany === true, dateRange: def.noDateWindow !== true })),
      search: ds.searchFields.map(([field, match]) => ({ field, match })),
      defaultColumns: [...ds.defaultColumns], dateField: ds.dateField, companyField: ds.companyField, recordKey: [...ds.recordKey],
      // Only for a dataset whose record key is NOT a row identity (sales orders: company + order number names the ORDER; many
      // lines share it). The record's id is then the only row identifier, and it changes when the source reloads.
      ...(ds.recordKeyUnique === false ? { recordKeyUnique: false, rowIdentity: "id" } : {}),
      access: datasetAccess(access, ds)
    };
  }

  // GET /:dataset/records: one page in a sort's order (keyset cursor). No totals: they would need a scan.
  // advanced (session API only): filter= (the v1 model), orderBy= and searchField= (validation.recordsQuery). The date window
  // stays its own top-level conjunct: nothing in the filter, at any depth, can replace or widen it.
  // undated (internal, the export's last partition, export.js; never a request parameter): instead of a date window, only the
  // rows whose date field no window can match (DatasetSource.undatedMatch), in the date sort; the cursor binds w: "undated".
  // allRecords (the session routes /records and /count only, router.js; never the export): window=all is accepted. It reads
  // every record with no date window at all (no default window, no latest-date lookup). A date-led order is then served in
  // phases (allRecordsPhases above): up to limit + 1 rows are filled across phase boundaries in this one request, with at most
  // one bounded query per phase; the cursor is bound to the phase of the last row shown (binding w: ["all", phase]) and signed
  // like every session cursor. pagination.phase names that phase; complete is true only when the last phase is exhausted.
  // Every safeguard stays: a search or filter is counted over its range first and refused over FABRIC_MAX_WINDOW_ROWS.
  async listRecords(name, rawQuery, access, { advanced = false, undated = false, allRecords = false } = {}) {
    const ds = datasetNamed(name), source = this.source(name);
    const sensitive = sensitiveFor(access, ds);
    const now = this.now();
    const query = recordsQuery(ds, rawQuery, { sensitive, advanced, now, allRecords: allRecords === true && !undated }); // 400s before any database call
    if (undated && (query.from || query.to || query.orderBy || ds.sorts[query.sort].noDateWindow)) throw new Error("fabric service: undated reads use the date sort and no window.");
    const all = query.all === true;
    const { sortName, plan, sortDef, keys, window } = await this.readShape(ds, source, query, { undated, now });
    // All records in a date-led order: the phases, and the one the cursor stands in.
    const phases = all && keys[0][0] === ds.dateField ? allRecordsPhases(ds) : null;
    // Session API (advanced): bound to everything that shaped the list: window, filters, search, order, the filter model, the
    // access level and the caller. External token API: exactly the efbfdf4 binding (window, filters, search, sort, direction)
    // and the 512-character limit, so its cursors behave as before (12-api-compatibility.md E1/E2; filter=, orderBy= and
    // searchField= are refused there anyway).
    const bindingFor = (w) => (advanced ? {
      w, f: query.filters.map((f) => [f.name, f.value]), q: query.q, sf: query.searchField?.[0] ?? null,
      s: query.orderBy ? null : query.sort, ob: query.orderBy ? keys : null, d: query.orderBy ? null : query.dir,
      fm: query.filter ? filterHash(query.filter) : null, a: sensitive, who: callerOf(access)
    } : { w, f: query.filters.map((f) => [f.name, f.value]), q: query.q, s: query.sort, d: query.dir });
    const cursorMax = advanced ? SESSION_CURSOR_MAX : CURSOR_MAX;
    const route = `records:${ds.name}`;
    // Session cursors are timed (their signed issued-at t = when the range was last counted); external cursors stay efbfdf4's.
    const nowMs = now.getTime();
    let binding = bindingFor(undated ? "undated" : window ? [window.dateFrom, window.dateTo] : phases ? ["all", phases[0].name] : all ? ["all"] : null);
    let timed = null, phaseAt = 0;
    if (phases && query.cursor !== undefined) {
      // The phase is part of what the cursor's signature covers: the cursor verifies under exactly one phase's binding.
      let refused = null;
      for (let i = 0; i < phases.length; i += 1) {
        const candidate = bindingFor(["all", phases[i].name]);
        try { timed = decodeTimedCursor(query.cursor, route, candidate, keys.length, cursorMax); binding = candidate; phaseAt = i; refused = null; break; } catch (error) { refused = error; }
      }
      if (refused) throw refused;
    } else if (advanced) timed = decodeTimedCursor(query.cursor, route, binding, keys.length, cursorMax);
    const cursorValues = advanced ? timed?.values ?? null : decodeCursor(query.cursor, route, binding, keys.length, cursorMax);
    // A later page skips the count only while its cursor's count is fresh (WINDOW_COUNT_MS, as the window-count reuse); an
    // older (or future-dated) session cursor recounts the range. External cursors carry no time and skip as before.
    const countFresh = cursorValues !== null && (!advanced || (nowMs - timed.issuedAt >= 0 && nowMs - timed.issuedAt < WINDOW_COUNT_MS));
    let countedAt = timed && countFresh ? timed.issuedAt : nowMs;

    const { base, company, others, search, compiled } = this.matchParts(ds, query, { window, undated, now });
    if (compiled && boundedProblem(ds, query.filter, { mode: plan.mode, hasWindow: Boolean(window || undated), indexKeys: keys.map(([f]) => f).filter((f) => f !== "_id"), extraBound: Boolean(company) })) {
      throw new ApiError(400, "VALIDATION_ERROR", all ? ALL_BOUNDED_MESSAGE(ds) : "Add a date range or an exact company to use this filter.", { path: "$", reason: "bounded", ...(all ? { all: true } : {}) });
    }

    // A search or an equality filter can match few rows, so a page might walk the whole window (or the whole company, for a
    // company-bounded sort): only ranges of at most FABRIC_MAX_WINDOW_ROWS rows are searched or filtered. They are counted
    // with the query's own index over exactly the range it bounds (window + company), up to max + 1; small mode skips the
    // count only when the whole collection is under the cap.
    // Cheaper (11-benchmarks pattern 3), same cap: (1) a later page (a valid signed cursor) skips the count: its binding holds
    // the window, the legacy filters, q and the filter model, so its first page passed this same check; (2) a filter that is only
    // an exact company (the advanced form of company=) is bounded like company=, which never counted; (3) the count of one
    // range (dataset, mode, index, window, company) is reused for WINDOW_COUNT_MS by the first pages of other filters on it.
    // All records: the range is the whole dataset (or the whole company), so a search or filter runs only on a dataset (or
    // company) of at most that many rows; otherwise it is refused, in words that say why and what to choose instead.
    if (this.needsRangeCount(ds, query, { others, compiled, sortDef }) && !countFresh) {
      const max = this.config.maxWindowRows;
      const info = await source.info();
      if (plan.mode === "indexed" || info.estimate > max) {
        const counted = await this.windowRows(ds, plan, undated ? { dateFrom: "undated", dateTo: "undated" } : window, company, and(...base), max, nowMs);
        if (counted.rows > max) throw all ? new ApiError(422, "FABRIC_RANGE_TOO_LARGE", allTooLargeMessage(ds, { max, estimate: info.estimate, company: Boolean(company) }), { rows: counted.rows, max, all: true }) : fabricError("FABRIC_RANGE_TOO_LARGE", { rows: counted.rows, max });
        countedAt = counted.at;
      }
    }

    // A company-bound sort led by the company key: that key is fixed by the company filter (and the signed cursor matches it).
    const pinned = sortDef.requiresCompany && keys[0][0] === ds.companyField ? 1 : 0;
    // Small-mode orderBy sorts in memory over any orderable keys (nullable, either direction): one $expr keyset, no index bound.
    // The lead key's continuation bound. A date window holds the date field to one BSON type (dates in the window), so a
    // date-led read with a window keeps the plain typed bound, exactly as before. Every other read (a company-bound sort
    // led by a number / document-number key, which never has a window; a date sort read without a window in small mode)
    // uses the open bound (repository.js afterInOrder): rows whose lead key is null, missing or of another BSON type are
    // reached on the later pages too, in both directions.
    const leadWindowed = Boolean(window) && keys[pinned][0] === ds.dateField;
    const inMemory = Boolean(query.orderBy) && plan.mode !== "indexed";
    let docs, phaseOf = null, phaseEnd = null;
    if (!phases) {
      // All records in an order NOT led by the date (a company-bound sort, an orderBy sorted in memory): the same rule as in
      // the phases below, { arrayKeys } and allRecordsPosition. Every other read (a date window, the export's undated
      // partition, the external API): its keyset and its cursor exactly as in production, where a row with an array in a
      // sort key can be skipped or repeated across pages (not changed here: those responses stay byte-identical).
      const arrays = all ? { arrayKeys: true } : {};
      const keyset = inMemory ? keysetExpr(keys, cursorValues, arrays) : afterInOrder(keys, cursorValues, pinned, { typedBound: !undated, openBound: !leadWindowed, ...arrays });
      const match = and(...base, ...others, search, compiled, keyset);
      docs = await this.repository.records(ds, { match, keys, limit: query.limit, fields: query.fields, hint: plan.hint });
    } else {
      // From the cursor's phase on, one bounded query per phase until limit + 1 rows are in hand or the last phase is exhausted.
      // In the dated and placeholder phases the date field is held to dates by the phase's own range, so the continuation bound
      // is the typed one (as a windowed read's); in the undated phase it is the export's undated read ($expr keyset only).
      // arrayKeys (all records only): a row with an array in the date field or in any other sort key stays matched on every
      // page of a phase it is in, so it is never skipped (it may repeat; a page ending on it stops the list, allRecordsPosition).
      docs = []; phaseOf = [];
      let values = cursorValues;
      for (let i = phaseAt; i < phases.length && docs.length <= query.limit; i += 1) {
        const keyset = inMemory ? keysetExpr(keys, values, { arrayKeys: true }) : afterInOrder(keys, values, 0, { typedBound: phases[i].name !== "undated", arrayKeys: true });
        const match = and(phases[i].match, ...base, ...others, search, compiled, keyset);
        const got = await this.repository.records(ds, { match, keys, limit: query.limit - docs.length, fields: query.fields, hint: plan.hint });
        for (const doc of got) { docs.push(doc); phaseOf.push(phases[i].name); }
        values = null; // the next phase starts at its beginning
        phaseEnd = phases[i].name;
      }
    }
    if (!docs.length) { source.invalidate(); await source.plan(sortName); } // a dropped collection answers with nothing
    const more = docs.length > query.limit;
    const shown = docs.slice(0, query.limit);
    const last = shown.at(-1);
    // The next page continues in the phase of the last row shown.
    if (phases && last) binding = bindingFor(["all", phaseOf[shown.length - 1]]);
    const position = more && last ? keys.map(([f]) => valueOf(last, f) ?? null) : null;
    // All records only: the position goes through allRecordsPosition (non-finite numbers carried exactly; null = can't be
    // carried: an array, an invalid Date, any value not known to be carried exactly. Then hasMore stays true with no cursor:
    // cursorTooLong true, complete false).
    // Every all-records order, date-led or not; any other read keeps its position as in production.
    const carried = position && all ? allRecordsPosition(position) : position;
    const nextCursor = carried ? encodeCursor(route, binding, carried, cursorMax, advanced ? { issuedAt: countedAt } : {}) : null;
    const out = {
      dataset: ds.name, mode: plan.mode, fields: query.fields,
      items: shown.map((doc) => ({ id: plain(doc._id), values: Object.fromEntries(query.fields.map((f) => [f, outValue(ds, f, valueOf(doc, f))])), ...(ds.dateStatus === true ? { dateStatus: dateStatusOf(valueOf(doc, ds.dateField)) } : {}) })),
      // complete / window / windowIsDefault (additive, P12): complete is true exactly on the last page OF THIS WINDOW; with
      // windowIsDefault true the caller gave no dates and only the default window was read (not all data: use /export).
      // phase (all records in a date-led order only): the phase of the last row of this page (the one the next page continues
      // in), or the last phase read when the page is empty. complete is then true only when the LAST phase is exhausted.
      pagination: { limit: query.limit, hasMore: more, nextCursor, ...(more && !nextCursor ? { cursorTooLong: true } : {}), complete: !more, window: window ? { dateFrom: window.dateFrom, dateTo: window.dateTo } : null, windowIsDefault: Boolean(window?.defaulted), ...(phases ? { phase: last ? phaseOf[shown.length - 1] : phaseEnd } : {}) },
      window: window ? { field: ds.dateField, dateFrom: window.dateFrom, dateTo: window.dateTo, defaulted: window.defaulted } : undated ? { field: ds.dateField, dateFrom: null, dateTo: null, defaulted: false, undated: true } : { field: ds.dateField, dateFrom: null, dateTo: null, defaulted: false, all: true },
      sort: query.orderBy ? { name: null, dir: keys[0][1] === 1 ? "asc" : "desc" } : { name: query.sort, dir: query.dir === 1 ? "asc" : "desc" },
      access: datasetAccess(access, ds)
    };
    if (advanced) {
      out.appliedFilter = query.filter;
      out.orderBy = query.orderBy ? keys.map(([field, d]) => ({ field, dir: d === 1 ? "asc" : "desc" })) : null;
      out.searchField = query.searchField?.[0] ?? null;
    }
    return out;
  }

  // The order and range of a records read (listRecords and countRecords): the sort's index plan, its keys and the date window.
  // all (query.all, window=all): no window and no latest-date lookup.
  async readShape(ds, source, query, { undated = false, now }) {
    const all = query.all === true;
    // orderBy: walks the index it is a prefix of when there is one; otherwise only small mode may sort by it (in memory).
    const indexMatch = query.orderBy ? orderByIndexMatch(ds, query.orderBy) : null;
    const sortName = query.orderBy ? indexMatch?.sort || ds.defaultSort : query.sort;
    const plan = await source.plan(sortName); // FABRIC_INDEX_REQUIRED before any query (small mode: on a fresh estimate)
    const sortDef = ds.sorts[sortName];
    let keys;
    if (!query.orderBy) keys = sortKeys(sortDef, query.dir);
    else if (plan.mode !== "indexed") keys = [...query.orderBy, ["_id", 1]];
    else if (indexMatch) keys = sortKeys(sortDef, indexMatch.dir);
    else throw new ApiError(400, "VALIDATION_ERROR", "This order needs an index: sort by the date (then company and number) instead.", { path: "orderBy", reason: "orderBy" });
    // A sort not led by the date (noDateWindow) never has a window: its company bounds the index walk instead.
    const optional = Boolean(sortDef.noDateWindow || (ds.windowOptionalWhenSmall && plan.mode === "small"));
    const needsLatest = !all && !undated && !query.to && !(optional && !query.from);
    let latest = needsLatest ? (await source.bounds()).latestDate : null;
    // A dataset with future-dated outliers (datasets.js defaultWindowEndsByToday: the customer ledger): with no dates given, the
    // default window ends at the latest date or today (UTC), whichever is earlier. With dateFrom alone the latest date is kept,
    // so an explicit future dateFrom still reaches the outliers (as does any explicit dateTo).
    // defaultWindowAtLatestPast (purchase orders): then at the latest date that is not after today rather than at today, so a
    // source that is behind still opens on its most recent rows (today when that date can't be read).
    if (ds.defaultWindowEndsByToday === true && !query.from && !query.to && latest instanceof Date && latest > now) latest = ds.defaultWindowAtLatestPast === true ? (await source.latestNotAfter(now)) || now : now;
    const window = sortDef.noDateWindow || undated || all ? null : resolveWindow(query, { latest, now, maxDays: optional ? null : ds.maxDays, optional });
    return { sortName, plan, sortDef, keys, window };
  }

  // The parts of a records read's match (listRecords and countRecords), each built from validated values only: base (the date
  // window or the undated range, then the company), the other equality filters, the search and the compiled filter model.
  matchParts(ds, query, { window, undated = false, now }) {
    const base = [];
    if (window) base.push({ [ds.dateField]: { $gte: window.from, $lt: window.toExcl } });
    if (undated) base.push(DatasetSource.undatedMatch(ds));
    const company = query.filters.find((f) => f.name === "company");
    if (company) base.push({ [company.field]: company.value });
    // Equality, except a "present" filter (datasets.js: sales orders itemLines): the field has a value (true), or is "", null
    // or missing (false).
    const others = query.filters.filter((f) => f.name !== "company").map((f) => (f.present === true ? { [f.field]: f.value ? { $nin: ["", null] } : { $in: ["", null] } } : { [f.field]: f.value }));
    const searchOver = query.searchField ? [query.searchField] : ds.searchFields;
    const search = query.q ? { $or: searchOver.map(([f, kind]) => (kind === "prefix" ? prefix(f, query.q, false) : contains(f, query.q))) } : null;
    const compiled = query.filter ? compileFilter(ds, query.filter, { now }) : null;
    return { base, company, others, search, compiled };
  }

  // Whether a read is searched or filtered in a way that can match few rows of its range, so the range is counted first (see
  // listRecords): a search, an equality filter other than the company, or a filter model that is more than an exact company.
  needsRangeCount(ds, query, { others, compiled, sortDef }) {
    return Boolean(query.q || others.length || (compiled && !(companyEqualityOnly(ds, query.filter) && sortDef.keys.some(([f]) => f === ds.companyField))));
  }

  // GET /:dataset/count (session API only): how many records the same query as /records matches, WITHOUT ever counting without
  // a bound. → { dataset, total: integer | null, kind, cap: integer | null, reason?, reasonCode? }
  //   kind "exact"        total is the number of matching records when it was counted
  //        "estimate"     total is the collection's metadata estimate (no scan): the whole dataset, no filter
  //        "atLeast"      more than `cap` records match: total = cap, and the real number is larger
  //        "unavailable"  total is null: it can't be counted safely (reason says why, in words; reasonCode names it)
  // The whole dataset (no window, no company, no search, no filter):
  //   a dataset that reports its served rows (issuance, source.rowCounts: one count of its own partial index) → exact;
  //   another dataset with a base filter (the customer ledger: its estimate would count the excluded rows too) → exact from one
  //   bounded count only while the whole collection is at most `cap` rows, otherwise unavailable;
  //   every other dataset → its estimate.
  // Anything else (a date window, a company, a search or a filter): one count bounded by limit cap + 1 and the query time
  // limit, under the SAME safeguards as /records: a filter /records would refuse is "unavailable" here, never run unbounded.
  // cap = FABRIC_MAX_WINDOW_ROWS. limit, cursor, fields and the order are validated as /records validates them, then ignored.
  async countRecords(name, rawQuery, access) {
    const ds = datasetNamed(name), source = this.source(name);
    const now = this.now(), nowMs = now.getTime();
    const query = recordsQuery(ds, rawQuery, { sensitive: sensitiveFor(access, ds), advanced: true, now, allRecords: true });
    const { plan, sortDef, keys, window } = await this.readShape(ds, source, query, { now });
    const { base, company, others, search, compiled } = this.matchParts(ds, query, { window, now });
    const cap = this.config.maxWindowRows;
    const answer = (total, kind, bounded, why = null) => ({ dataset: ds.name, total, kind, cap: bounded ? cap : null, ...(why ? { reason: why[1], reasonCode: why[0] } : {}) });
    const filtered = Boolean(query.q || others.length || compiled);
    try {
      if (!window && !company && !filtered) {
        if (ds.rowCounts === true) {
          const counts = await source.rowCounts();
          return Number.isInteger(counts.included) ? answer(counts.included, "exact", false) : answer(null, "unavailable", false, ["COUNT_UNAVAILABLE", "The records of this dataset couldn't be counted right now."]);
        }
        const info = await source.info();
        if (!ds.baseFilter) return Number.isInteger(info.estimate) ? answer(info.estimate, "estimate", false) : answer(null, "unavailable", false, ["COUNT_UNAVAILABLE", "The size of this dataset isn't known right now."]);
        if (!(Number.isInteger(info.estimate) && info.estimate <= cap)) return answer(null, "unavailable", false, ["EXCLUDED_ROWS", "This dataset leaves some source rows out, so its total can't be stated without counting every row."]);
        const counted = await this.windowRows(ds, plan, null, null, {}, cap, nowMs);
        return counted.rows > cap ? answer(null, "unavailable", true, ["EXCLUDED_ROWS", "This dataset leaves some source rows out, so its total can't be stated without counting every row."]) : answer(counted.rows, "exact", true);
      }
      if (compiled && boundedProblem(ds, query.filter, { mode: plan.mode, hasWindow: Boolean(window), indexKeys: keys.map(([f]) => f).filter((f) => f !== "_id"), extraBound: Boolean(company) })) {
        return answer(null, "unavailable", true, ["FILTER_NEEDS_RANGE", query.all ? ALL_BOUNDED_MESSAGE(ds) : "Add a date range or an exact company to use this filter."]);
      }
      // The range itself (window + company), counted once and reused as /records reuses it.
      const range = await this.windowRows(ds, plan, window, company, and(...base), cap, nowMs);
      if (!filtered) return range.rows > cap ? answer(cap, "atLeast", true) : answer(range.rows, "exact", true);
      if (range.rows > cap && this.needsRangeCount(ds, query, { others, compiled, sortDef })) {
        const info = await source.info();
        // Small mode searches a collection that is itself under the cap without counting it (as /records does).
        if (plan.mode === "indexed" || info.estimate > cap) return answer(null, "unavailable", true, ["RANGE_TOO_LARGE", query.all ? allTooLargeMessage(ds, { max: cap, estimate: info.estimate, company: Boolean(company) }) : "This date range has too many rows to search or filter. Narrow the date range or add a company filter."]);
      }
      const matched = await this.repository.countMatching(ds, and(...base, ...others, search, compiled), { hint: plan.hint, limit: cap + 1 });
      return matched > cap ? answer(cap, "atLeast", true) : answer(matched, "exact", true);
    } catch (error) {
      if (error?.code !== "FABRIC_TIMEOUT") throw error;
      return answer(null, "unavailable", true, ["TIMEOUT", "Counting these records took too long. The list itself is not affected."]);
    }
  }

  // GET /:dataset/records/:id: every permitted field in the verified order, and the display key.
  async getRecord(name, id, access) {
    const ds = datasetNamed(name), source = this.source(name);
    const fields = permittedFields(ds, sensitiveFor(access, ds));
    const doc = await this.repository.record(ds, { id, fields });
    if (!doc) { source.invalidate(); await source.info(); throw fabricError("FABRIC_RECORD_NOT_FOUND"); }
    return {
      dataset: ds.name,
      record: {
        id: plain(doc._id),
        key: Object.fromEntries(ds.recordKey.map((f) => [f, outValue(ds, f, valueOf(doc, f))])),
        // Sales orders only: the key names the ORDER, which other lines share; id above is this row's only identity.
        ...(ds.recordKeyUnique === false ? { keyUnique: false } : {}),
        ...(ds.dateStatus === true ? { dateStatus: dateStatusOf(valueOf(doc, ds.dateField)) } : {}),
        fields: fields.map((f) => { const raw = valueOf(doc, f); return { name: f, value: outValue(ds, f, raw), type: typeOf(raw) }; })
      },
      access: datasetAccess(access, ds)
    };
  }

  // The dataset's full authorized date span, for whole-history readers (the export): the earliest and latest value of its date
  // field over the rows every caller may see (the dataset's base filter applied, e.g. the ledger's EMPLOYEE rows excluded),
  // future-dated rows included, and whether undated rows (null, missing or non-date date field: DatasetSource.undatedMatch, the
  // rows no window matches) exist. Dataset authorisation is the caller's job (as for listRecords); no row value is returned.
  // → { dataset, field, mode: "indexed" | "small", earliestDate: Date | null, latestDate: Date | null,
  //     dateFrom: "YYYY-MM-DD" | null, dateTo: "YYYY-MM-DD" | null (UTC days of those dates, inclusive), undated: boolean }
  // Both dates null = no dated rows. Throws FABRIC_INDEX_REQUIRED (no date index and not small), and FABRIC_UNAVAILABLE when the
  // dates couldn't be read (bounds() returns null on a timeout) although dated rows exist: never an empty span by mistake.
  // The dates are bounds()'s, cached up to 60 s (an upstream reload within that minute can move them).
  async dateBounds(name) {
    const ds = datasetNamed(name), source = this.source(name);
    const plan = await source.plan(ds.defaultSort);
    const { earliestDate, latestDate } = await source.bounds();
    if (!earliestDate || !latestDate) {
      const dated = await this.repository.countMatching(ds, { [ds.dateField]: { $gte: MIN_DATE } }, { hint: plan.hint, limit: 1 });
      if (dated > 0) throw fabricError("FABRIC_UNAVAILABLE");
    }
    const undated = await source.hasUndated();
    if (undated === null) throw fabricError("FABRIC_INDEX_REQUIRED", { missingIndexes: [] });
    const day = (d) => (d ? d.toISOString().slice(0, 10) : null);
    const both = Boolean(earliestDate && latestDate);
    return { dataset: ds.name, field: ds.dateField, mode: plan.mode, earliestDate: both ? earliestDate : null, latestDate: both ? latestDate : null, dateFrom: both ? day(earliestDate) : null, dateTo: both ? day(latestDate) : null, undated };
  }

  // ---- Invoice views (FABRIC_INVOICE_VIEWS) ----
  // A query on a dropped collection (e.g. during an upstream reload) simply finds nothing: MongoDB doesn't fail it, not even
  // with a hint. So an empty answer is confirmed by re-reading the indexes, bypassing their cache: FABRIC_SOURCE_MISSING when
  // the collection is gone, FABRIC_INDEX_REQUIRED when it came back without the capability's index.
  async recheck(capability = null) {
    this.indexes.invalidate();
    if (capability) await this.indexes.require(capability);
    return this.indexes.capabilities();
  }

  async listInvoices(query, access) {
    const cost = Boolean(access?.cost);
    const hint = await this.indexes.require("invoiceList");
    const max = this.config.maxWindowRows;
    const rows = await this.repository.countWindow(query.window, { hint, max });
    if (rows > max) throw fabricError("FABRIC_RANGE_TOO_LARGE", { rows, max });
    if (rows === 0) await this.recheck("invoiceList");
    const sort = query.sort, dir = query.dir;
    const page = await this.repository.invoiceList({ window: query.window, sort, dir, cursorValues: query.cursorValues, limit: query.limit, cost, hint, rowLimit: max + 1 });
    const more = page.items.length > query.limit;
    const docs = page.items.slice(0, query.limit);
    const last = docs.at(-1);
    const items = docs.map((doc) => {
      const item = {
        company: plain(doc.company), invoiceNo: plain(doc.invoiceNo), invoiceDate: plain(doc.invoiceDate), dueDate: plain(doc.dueDate),
        customerId: plain(doc.customerId), customerName: plain(doc.customerName), rows: doc.rows, lineDetailRows: doc.lineDetailRows,
        amount: plain(doc.amount), quantity: plain(doc.quantity), headerTotal: plain(doc.headerTotal), sources: distinct(doc.sources),
        cancelled: plain(doc.cancelled), closed: plain(doc.closed)
      };
      if (cost) item.cost = costOf(doc);
      return item;
    });
    return {
      items,
      pagination: { limit: query.limit, hasMore: more, nextCursor: more && last ? encodeCursor("invoices", query.binding, page.keys.map((k) => last[k])) : null },
      total: { invoices: page.total.invoices ?? 0, rows: page.total.rows ?? 0 },
      window: { dateFrom: query.window.dateFrom, dateTo: query.window.dateTo },
      companies: page.companies.map((c) => ({ company: plain(c._id), rows: c.rows })),
      access: accessOut(access)
    };
  }

  async getInvoice(company, invoiceNo, access) {
    const cost = Boolean(access?.cost);
    const hint = await this.indexes.require("invoiceDetail");
    const s = await this.repository.invoiceSummary({ company, invoiceNo, cost, hint, rowLimit: this.config.maxWindowRows });
    if (!s || !s.rows) { await this.recheck("invoiceDetail"); throw fabricError("FABRIC_INVOICE_NOT_FOUND"); }
    const header = Object.fromEntries(HEADER_FIELDS.map((f) => [f, plain(firstPresent(s[`h_${f}`]))]));
    header.sales_data_source = distinct(s.sources);
    header.sales_type = distinct(s.salesTypes);
    if (cost) header.territory = plain(firstPresent(s.h_territory)); // Custom.2: restricted
    const invoice = {
      company, invoiceNo, invoiceDate: plain(s.firstDate), dueDate: plain(firstPresent(s.h_dueDate)),
      customerId: plain(firstPresent(s.h_customerId)), customerName: plain(firstPresent(s.h_customerName)), header,
      summary: { rows: s.rows, lineDetailRows: s.lineDetailRows, amount: plain(s.amount), quantity: plain(s.quantity), headerTotal: plain(s.headerTotal), sources: distinct(s.sources), firstDate: plain(s.firstDate), lastDate: plain(s.lastDate) }
    };
    if (cost) invoice.cost = costOf(s);
    return { invoice, access: accessOut(access) };
  }

  async listInvoiceLines(company, invoiceNo, query, access) {
    const cost = Boolean(access?.cost);
    const hint = await this.indexes.require("invoiceDetail");
    const docs = await this.repository.invoiceLines({ company, invoiceNo, cursorValues: query.cursorValues, limit: query.limit, cost, hint });
    if (!docs.length) await this.recheck("invoiceDetail");
    if (!docs.length && !query.cursorValues) throw fabricError("FABRIC_INVOICE_NOT_FOUND");
    return this.page(docs, query, "lines", (doc) => [doc.Line_No ?? null, doc._id], (doc) => lineItem(doc, cost), access);
  }

  async getLine(company, invoiceNo, id, access) {
    const cost = Boolean(access?.cost);
    const doc = await this.repository.line({ company, invoiceNo, id, cost });
    if (!doc) { await this.recheck(); throw fabricError("FABRIC_LINE_NOT_FOUND"); }
    // A final allow-list: only the verified names, in their order, whatever else the document has.
    const fields = FIELD_NAMES.filter((name) => cost || !isRestricted(name)).map((name) => {
      const raw = name === DOTTED_FIELD ? doc.custom2 : doc[name];
      return { name, value: plain(raw), type: typeOf(raw) };
    });
    const keys = Object.fromEntries(KEY_FIELDS.map((k) => [k, plain(doc[k])]));
    return { line: { id: plain(doc._id), fields, keys }, access: accessOut(access) };
  }

  page(docs, query, route, keyOf, map, access) {
    const more = docs.length > query.limit;
    const shown = docs.slice(0, query.limit);
    const last = shown.at(-1);
    return { items: shown.map(map), pagination: { limit: query.limit, hasMore: more, nextCursor: more && last ? encodeCursor(route, query.binding, keyOf(last)) : null }, access: accessOut(access) };
  }
}

// The internal listRecords options the export relies on (export.js checks this before reading the undated partition).
FabricService.EXPORT_OPTIONS = Object.freeze(["undated"]);

module.exports = { FabricService, plain, typeOf };
