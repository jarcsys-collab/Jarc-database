// S0-B relationship security (Column System plan 17 §1): what a reader may learn through Connect / Mirror columns.
//
// Built on the shared authorization foundation (auth/authz-context.js): ONE request-scoped context per request (authzFor), ONE
// ctx.boards($in) for every linked board, then ctx.can() in memory. A linked board that is missing (deleted), not visible, or
// whose ID isn't a lower-case 24-hex string is restricted (fails closed).
//
//   relatedAccess(ctx, boards)        → Map(hostBoardHex → Set(restricted Connect keys ∪ the keys of the Mirrors that follow them))
//   recordsOut(ctx, board, docs)      → the records as the API returns them, restricted cells left out and listed in `restricted`
//   activityOut(ctx, entries)         → activity entries with Connect changes redacted ({ field, from: null, to: null, restricted })
//
// Under shared access (development_shared / beta open editing) every board is visible, so nothing changes for anyone today.
const { CAP } = require("../auth/capabilities");
const { AUTHZ_FIELDS } = require("../auth/authz-context");
const { candidateBoardOutcome } = require("../auth/authz-shadow");
const { recordToApi, activityToApi } = require("../api/serialize");

const HEX = /^[0-9a-f]{24}$/;
const hexOf = (id) => (typeof id === "string" ? id : id && typeof id.toHexString === "function" ? id.toHexString() : null);
// Upper case is NOT lower-cased here: a Connect column whose stored target isn't canonical fails closed (plan 35 F10).
const targetOf = (column) => { const id = hexOf(column?.link?.boardId); return id && HEX.test(id) ? id : null; };
const connectsOf = (board) => (board?.columns || []).filter((c) => c?.type === "connect");
const mirrorsVia = (board, key) => (board?.columns || []).filter((c) => c?.type === "mirror" && c.mirror?.via === key);

// One context per request, created on first use (never shared across requests, never cached elsewhere: plan 35 F7).
const contexts = new WeakMap();
function authzFor(req, access) {
  let ctx = contexts.get(req);
  if (!ctx) { ctx = access.context(req.actor); contexts.set(req, ctx); const s = shadows.get(access); if (s) shadowOf.set(ctx, s); }
  return ctx;
}

// Shadow authorization (EM plan 49 §5, auth/authz-shadow.js): PREPARATION ONLY. Nothing in the app calls attachShadow (no
// variable is read; JARC_ACCESS_SHADOW stays a proposal), so today no evaluator exists and this costs one WeakMap lookup per
// request. When a test (or a later approved release) attaches a ShadowEvaluator in "log" mode to an Access instance, every
// linked-board visibility decision made through authzFor() contexts is compared with the role_based candidate (membership only,
// shared access off). The comparison runs AFTER the real decision, never throws, never changes what is returned.
const shadows = new WeakMap(); // Access → ShadowEvaluator
const shadowOf = new WeakMap(); // AuthzContext → ShadowEvaluator
function attachShadow(access, evaluator) { if (evaluator) shadows.set(access, evaluator); else shadows.delete(access); }
function shadowLinked(ctx, target, visible) {
  const shadow = shadowOf.get(ctx);
  if (!shadow) return;
  try { shadow.shadow({ surface: "relation", cap: CAP.BOARD_VIEW, actual: visible ? "allow" : "not_found" }, () => (target ? candidateBoardOutcome({ cap: CAP.BOARD_VIEW, isSystemAdmin: ctx.actor?.isSystemAdmin === true, membershipRole: ctx.realRole(hexOf(target.workspaceId)), mode: ctx.mode }) : "not_found")); } catch { /* never affects the request */ }
}

// The hook for column-level visibility (P4-5). Today every column a reader can reach is visible.
const columnVisible = () => true;

// Owner decision 2026-12-01 (doc 25 §20.8, doc 17 §1.2 row 12): which deleted linked boards this reader may be TOLD were deleted.
// candidates: the well-formed linked-board IDs this reader can't use — deleted AND existing-but-not-viewable alike, so the one
// tombstone read (ctx.formerBoardsViewable) is the same whichever they are; missing: those of them that no longer exist.
// → Set(the missing IDs to disclose). A context without the method (tests' fakes, older callers) discloses nothing (fails closed).
async function disclosedDeleted(ctx, candidates, missing) {
  if (!candidates.size || typeof ctx?.formerBoardsViewable !== "function") return new Set();
  const allowed = await ctx.formerBoardsViewable([...candidates]);
  return new Set([...missing].filter((id) => allowed.has(id)));
}

// → Map(hostBoardHex → { restricted: Set, broken: Set }). C3.0-a + owner decision 2026-12-01: a Connect column whose linked board NO
// LONGER EXISTS (a well-formed ID that ctx.boards finds nothing for) is `broken` ONLY for a reader authorized for that board's former
// context (ctx.formerBoardsViewable: SYSTEM_ADMIN, shared access, or a role with board.view in the workspace the board was in when
// it was deleted, at read time). For everyone else it is `restricted`, exactly like a board that exists but this reader can't open
// (same keys, same shape, same reads) — no distinction between deleted and inaccessible. A malformed or non-canonical target ID
// stays `restricted` (fails closed). For REDACTION, broken columns (and their Mirrors) are still in `restricted`: their cells, which
// can only hold IDs of deleted records, are never served. Read-time only: nothing is rewritten (the board job empties the cells).
// options.broken: work out `broken` at all (routes: only while JARC_FEATURE_CONNECT_BOARDS is on). Off (the default): `broken` is
// always empty and no tombstone read is made — the S0-B behaviour of 197f2d9.
async function connectStates(ctx, boards, { broken: wantBroken = false } = {}) {
  const out = new Map();
  const targets = new Set();
  for (const b of boards) for (const c of connectsOf(b)) { const t = targetOf(c); if (t) targets.add(t); }
  let loaded = new Map();
  if (targets.size) { await ctx.visibility(); loaded = await ctx.boards([...targets], AUTHZ_FIELDS); }
  let disclosed = NONE;
  if (wantBroken) {
    const candidates = new Set(), missing = new Set();
    for (const t of targets) { const target = loaded.get(t); if (!target) missing.add(t); if (!target || !ctx.can(CAP.BOARD_VIEW, target)) candidates.add(t); }
    disclosed = await disclosedDeleted(ctx, candidates, missing);
  }
  for (const b of boards) {
    const restricted = new Set(), broken = new Set();
    for (const c of connectsOf(b)) {
      const t = targetOf(c), target = t ? loaded.get(t) : null;
      if (t && !target && disclosed.has(t)) broken.add(c.key); // ctx.boards answers every well-formed ID (null = no such board)
      const visible = Boolean(target) && ctx.can(CAP.BOARD_VIEW, target);
      shadowLinked(ctx, target, visible);
      if (!visible || !columnVisible(target, c)) { restricted.add(c.key); for (const m of mirrorsVia(b, c.key)) restricted.add(m.key); }
    }
    out.set(hexOf(b._id), { restricted, broken });
  }
  return out;
}
async function relatedAccess(ctx, boards) {
  const out = new Map();
  for (const [id, s] of await connectStates(ctx, boards)) out.set(id, s.restricted);
  return out;
}

const NONE = new Set();
async function restrictedFor(ctx, board) {
  if (!connectsOf(board).length) return NONE; // 0 extra reads for a board without Connect columns
  return (await relatedAccess(ctx, [board])).get(hexOf(board._id)) || NONE;
}
// The board's broken Connect keys for THIS reader (C3.0-a, disclosure rule above; the board read is memoised by the context, so the
// only extra read after restrictedFor is the one tombstone read, made whenever a linked board is unavailable to this reader).
async function brokenFor(ctx, board) {
  if (!connectsOf(board).length) return NONE;
  return (await connectStates(ctx, [board], { broken: true })).get(hexOf(board._id))?.broken || NONE;
}

// A record as the API returns it: with its board's workspace (the stored copy can lag a board move; P4-0) and with the cells of
// restricted Connect columns left out. Mirror cells are left out for everyone (plan 17 §3): what is stored there is a placeholder,
// never the worked-out value, which the screens take from /related (restricted, partial and unavailable marks included).
async function recordsOut(ctx, board, docs) {
  const restricted = await restrictedFor(ctx, board);
  const mirrors = new Set((board?.columns || []).filter((c) => c?.type === "mirror").map((c) => c.key));
  const ws = board.workspaceId;
  return docs.map((doc) => recordToApi(!ws || doc.workspaceId?.equals?.(ws) ? doc : { ...doc, workspaceId: ws }, { restricted, mirrors }));
}

// Activity entries (plan 17 §1.2 row 7). Stored Connect changes keep their IDs (audit); on read, a change of a Connect column whose
// linked board the reader can't view, of a RETIRED Connect column (its target is unknown), or of an unknown key on a board that
// is gone or not loadable while the value looks like a list of record IDs, is returned as { field, from: null, to: null,
// restricted: true }. Reads: at most one board $in for the entries' boards, one for their linked boards (plus memberships).
// Owner decision 2026-12-01: the fixed summaries of the link cleanup entries ("Linked board deleted" / "Linked record deleted" /
// "Linked record moved") are read as "Linked records removed" when a Connect change of the entry is hidden from this reader — so a
// reader who can't open the linked board can't tell a deleted board from deleted or moved records. "Linked board deleted" stays only
// for a reader authorized for the deleted board's former context (connectStates broken; + the one tombstone read, made only when
// such an entry is in the page).
// options.connect: whether JARC_FEATURE_CONNECT_BOARDS is on (routes). Off (the default): no tombstone read and no summary rewrite —
// exactly the S0-B redaction of 3da5a98 (restricted Connect changes are still redacted).
const CLEANUP_SUMMARIES = new Set(["Linked board deleted", "Linked record deleted", "Linked record moved"]);
const GENERIC_CLEANUP = "Linked records removed";
const ID_LIST = (v) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && HEX.test(x));
async function activityOut(ctx, entries, { connect = false } = {}) {
  const valueKey = (field) => (typeof field === "string" && field.startsWith("values.") ? field.slice(7) : null);
  const touched = entries.filter((e) => (e.changes || []).some((c) => valueKey(c.field) !== null));
  if (!touched.length) return entries.map(activityToApi);
  await ctx.visibility();
  const boardIds = [...new Set(touched.map((e) => hexOf(e.boardId)).filter((id) => id && HEX.test(id)))];
  const boards = boardIds.length ? await ctx.boards(boardIds, { columns: 1, retiredColumns: 1 }) : new Map();
  const present = [...boards.values()].filter(Boolean);
  const states = await connectStates(ctx, present, { broken: connect && touched.some((e) => e.summary === "Linked board deleted") });
  return entries.map((entry) => {
    const out = activityToApi(entry);
    if (!(entry.changes || []).some((c) => valueKey(c.field) !== null)) return out;
    const b = boards.get(hexOf(entry.boardId)) || null;
    const state = b ? states.get(hexOf(b._id)) : null;
    const restricted = state?.restricted || NONE, broken = state?.broken || NONE;
    let hiddenUndisclosed = false;
    out.changes = out.changes.map((change, i) => {
      const key = valueKey(change.field);
      if (key === null) return change;
      const raw = entry.changes[i];
      const column = b?.columns?.find((c) => c.key === key);
      let hide;
      if (!b) hide = ID_LIST(raw.from) || ID_LIST(raw.to); // board gone or unreadable: fail closed on anything that looks like links
      else if (column) hide = column.type === "connect" && restricted.has(key);
      else hide = (b.retiredColumns || []).some((r) => r.key === key && r.type === "connect") || ID_LIST(raw.from) || ID_LIST(raw.to);
      if (hide && !broken.has(key)) hiddenUndisclosed = true;
      return hide ? { field: change.field, from: null, to: null, restricted: true } : change;
    });
    if (connect && hiddenUndisclosed && CLEANUP_SUMMARIES.has(entry.summary) && Object.prototype.hasOwnProperty.call(out, "summary")) out.summary = GENERIC_CLEANUP;
    return out;
  });
}

// Connect deletion cleanup (doc 25 §19.4 rows 2 / 8): how many links a delete / move removed, counted ONLY on boards the person can
// view (links on other boards are not counted: no oracle). pulledByBoard: Map(source board hex → IDs pulled). → number
async function linksRemovedFor(ctx, pulledByBoard) {
  if (!pulledByBoard?.size) return 0;
  await ctx.visibility();
  const boards = await ctx.boards([...pulledByBoard.keys()], AUTHZ_FIELDS);
  let n = 0;
  for (const [id, count] of pulledByBoard) { const b = boards.get(id); if (b && ctx.can(CAP.BOARD_VIEW, b)) n += count; }
  return n;
}

module.exports = { linksRemovedFor, authzFor, attachShadow, connectStates, disclosedDeleted, brokenFor, relatedAccess, restrictedFor, recordsOut, activityOut, columnVisible, targetOf, connectsOf, mirrorsVia };
