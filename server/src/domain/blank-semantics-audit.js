// T3 (release note for T2's server change): READ-ONLY audit of saved views that use "Blank" on the server.
//
// T2 made the server's Blank — "" in an is / is not condition (`in` / `notIn` with "") — also match an EMPTY LIST: a People or
// multiple Dropdown cell with nobody / nothing chosen ([]). The browser (BoardModel.matchesFilterRule) and `empty` already read it
// that way; the earlier server rule matched only "", null and a missing value. Only boards the server filters are affected (boards
// over 2,000 records, which load in steps): smaller boards are filtered in the browser, which never changed.
//
// auditBlankSemantics(db) finds every saved view whose conditions use Blank — shared views (board documents) and personal views
// (personalViews) — and counts, per view, the records the current rule shows minus those the earlier rule showed. It only reads
// (find / countDocuments); it never writes, and nothing is changed for any view. Running it against production needs approval.
//   → { views: [{ boardId, viewId, scope: "shared" | "personal", rules: [{ key, cmp, type }], records, serverFiltered, usesMe,
//        now, before, difference }], summary: { boards, views, usingBlank, differing, serverFilteredDiffering } }
//   usesMe: the view also uses "Me", which is counted for its owner (personal) or for nobody (shared: it depends on the reader).
const F = require("./record-filter");

const FULL_LOAD_LIMIT = 2000; // the browser loads a board this size completely and filters it itself (BoardModel)
const BLANK_CMPS = new Set(["in", "notIn"]);

// The conditions of a stored view state: its filter, plus an older column filter ("in" / "on" a value) as the same rule.
function viewFilter(state) {
  const parts = [];
  if (state && typeof state.filter === "object" && state.filter) parts.push(state.filter);
  const cf = state?.columnFilter;
  if (cf && typeof cf === "object" && typeof cf.key === "string" && (cf.op === "in" || cf.op === "on")) {
    const values = (Array.isArray(cf.value) ? cf.value : [cf.value]).map((v) => String(v ?? ""));
    parts.push({ op: "and", rules: [{ key: cf.key, cmp: "in", values }] });
  }
  if (!parts.length) return null;
  return parts.length === 1 ? parts[0] : { op: "and", rules: [], groups: parts };
}

const isBlankRule = (r, byKey) => BLANK_CMPS.has(r?.cmp) && Array.isArray(r.values) && r.values.includes("") && byKey.has(r.key) && byKey.get(r.key).type !== "group";
function blankRules(filter, board) {
  const byKey = new Map((board.columns || []).map((c) => [c.key, c]));
  return F.rulesIn(filter).filter((r) => isBlankRule(r, byKey)).map((r) => ({ key: r.key, cmp: r.cmp, type: byKey.get(r.key).type }));
}

// The earlier rule: the same query, except that a Blank condition's list of literals has no empty list in it.
const withoutEmptyList = (q) => {
  if (Array.isArray(q)) return q.map(withoutEmptyList);
  if (!q || typeof q !== "object" || q instanceof Date || q.constructor?.name === "ObjectId") return q;
  return Object.fromEntries(Object.entries(q).map(([k, v]) => [k, (k === "$in" || k === "$nin") && Array.isArray(v) ? v.filter((x) => !(Array.isArray(x) && x.length === 0)) : withoutEmptyList(v)]));
};
function legacyFilterQuery(filter, board, ctx = {}) {
  const byKey = new Map((board.columns || []).map((c) => [c.key, c]));
  const node = ({ op, rules = [], groups = [] }) => {
    const parts = [...rules.map((r) => { const q = F.filterQuery({ op: "and", rules: [r] }, board, ctx); return isBlankRule(r, byKey) ? withoutEmptyList(q) : q; }), ...groups.map(node)];
    if (parts.length === 1) return parts[0];
    return { [op === "or" ? "$or" : "$and"]: parts };
  };
  return node(filter);
}

// Options for a release check (scripts/blank-semantics-audit.js): every read has maxTimeMS (the two finds findMaxTimeMS); guard
// (step, maxTimeMS, run) wraps each read (the script's bound and stop rules); between() runs before each board after the first that
// has a view using Blank (the script's pause). Defaults: the reads run as they are.
async function auditBlankSemantics(db, { maxTimeMS = 10000, findMaxTimeMS = 10000, guard = (step, ms, run) => run(ms), between = null } = {}) {
  const boards = await guard("boards", findMaxTimeMS, (ms) => db.collection("boards").find({}, { maxTimeMS: ms }).toArray());
  const personal = await guard("personal views", findMaxTimeMS, (ms) => db.collection("personalViews").find({}, { maxTimeMS: ms }).toArray());
  const records = db.collection("records"), out = [];
  const today = F.dayIn();
  let counted = 0;
  for (const [i, board] of boards.entries()) {
    const step = `board ${i + 1}/${boards.length}`;
    const views = [
      ...(board.savedViews || []).map((v) => ({ scope: "shared", id: v.id, state: v.state, me: null })),
      ...personal.filter((p) => String(p.boardId) === String(board._id)).flatMap((p) => (p.views || []).map((v) => ({ scope: "personal", id: v.id, state: v.state, me: p.userId ? `user:${String(p.userId)}` : null })))
    ];
    let total = null;
    for (const v of views) {
      const filter = viewFilter(v.state);
      if (!filter) continue;
      let rules;
      try { rules = blankRules(F.filterForBoard(filter, board, { valueMax: F.QUERY_VALUE_MAX }), board); } catch { continue; } // a view the server would refuse anyway
      if (!rules.length) continue;
      if (total === null) { if (counted++ && between) await between(); total = await guard(`total ${step}`, maxTimeMS, (ms) => records.countDocuments({ boardId: board._id, archived: false }, { maxTimeMS: ms })); }
      const ctx = { me: v.me, today }, base = { boardId: board._id, archived: false };
      const now = await guard(`now ${step}`, maxTimeMS, (ms) => records.countDocuments({ ...base, $and: [F.filterQuery(filter, board, ctx)] }, { maxTimeMS: ms }));
      const before = await guard(`before ${step}`, maxTimeMS, (ms) => records.countDocuments({ ...base, $and: [legacyFilterQuery(filter, board, ctx)] }, { maxTimeMS: ms }));
      const usesMe = F.rulesIn(filter).some((r) => (r.values || []).includes(F.ME));
      out.push({ boardId: String(board._id), viewId: v.id, scope: v.scope, rules, records: total, serverFiltered: total > FULL_LOAD_LIMIT, usesMe, now, before, difference: now - before });
    }
  }
  const differing = out.filter((v) => v.difference !== 0);
  return { views: out, summary: { boards: boards.length, views: boards.reduce((n, b) => n + (b.savedViews || []).length, 0) + personal.reduce((n, p) => n + (p.views || []).length, 0), usingBlank: out.length, differing: differing.length, serverFilteredDiffering: differing.filter((v) => v.serverFiltered).length } };
}

module.exports = { auditBlankSemantics, blankRules, legacyFilterQuery, viewFilter, FULL_LOAD_LIMIT };
