// Per-column write lock, per-column write counter and write fence (G4, release R4). Wired into every record write path:
// services/record-service.js (single and batch create/update — the browser, quick create, client undo, record copy/move,
// forms and SuperForm submissions go through them), services/import-job-service.js (spreadsheet imports),
// integrations/monday/service.js (monday.com sync), the schema paths (board-service.js PATCH, board-schema-service.js) and
// board delete/move and workspace delete. The external (token) API's record writes (create / PATCH / archive) go through
// services/record-writes.js into the same record-service.js create / update, so they are guarded exactly like session writes;
// its Idempotency-Key reservation (services/api-idempotency-service.js) uses no transaction, so nothing nests.
// Spec: JARC-Column-System-Plan/18-G4-INTEGRATION-AND-DATABASE-SPEC.md §1–§2.
//
// 1. The lock. A running conversion sets board.columnMeta.<key>.lock = { jobId, kind, since, to, writes } (conversion
//    engine, release R5). A write that includes values.<key> of a locked column is REFUSED with 409 COLUMN_CONVERTING
//    (never queued). Writes to other keys proceed. New records without a value for the locked column are allowed (O10,
//    see prepareNewRecords).
//
// 2. The write counter (O9). Every guarded write that changes data in a column increments board.columnMeta.<key>.writes
//    IN THE SAME TRANSACTION as the record write, with the condition "no lock on <key>". A conversion's preview token binds
//    that counter; its start sets the lock only if the counter (and the column definition) still match, in one transaction
//    on the same board document. MongoDB transactions conflict on that document, so a record write racing a start either
//    commits first (the counter moved: the start is refused 409 PREVIEW_STALE) or sees the lock (409 COLUMN_CONVERTING) —
//    never in between. Writes to OTHER columns bump only their own counters and never invalidate a preview. The counter is
//    a plain number; it is not served by any API. Older releases ignore it.
//
//    The counter update is also conditional on the column's definition generation columnMeta.<key>.rev being the one the
//    write was validated against (absent until the first published conversion; the engine bumps it in the publishing
//    transaction): a write validated before a lock that commits after the publish is refused too (409 CONFLICT, "<label>
//    changed type while saving"). So the employee record paths (record-service.js) need NO time fence: with no lock and no
//    published conversion they behave exactly like 197f2d9, however long the write takes (review 34 I1).
//
// 3. The fence (only for the paths WITHOUT the counter condition: spreadsheet imports and the monday.com sync). Such a
//    write carries a deadline
//      deadline = (app clock when the board read started) + FENCE_MS
//    checked by the server ({ $expr: { $lt: ["$$NOW", deadline] } }), so a write validated against a pre-lock board can't
//    commit long after the lock. The engine waits GRACE_MS ≥ FENCE_MS + MAX_CLOCK_SKEW_MS + COMMIT_SLACK_MS after the lock
//    before its first read.
const { AsyncLocalStorage } = require("node:async_hooks");
const { ObjectId } = require("mongodb");
const { COLLECTIONS } = require("../db/bootstrap");
const { checkValue, hasValue, isMultiColumn, valueList } = require("../domain/board-schema");
const { ApiError } = require("../middleware/errors");
const { writeMetrics } = require("../monitoring/write-metrics");
const { enclosingSessions } = require("../db/tx-context");

const FENCE_MS = 5000;
const MAX_CLOCK_SKEW_MS = 2000; // app (Railway) vs Atlas clocks, both NTP-synchronised; checked periodically (conversion service)
const COMMIT_SLACK_MS = 3000; // a commit that passed its $$NOW check becomes visible within this
const MIN_GRACE_MS = FENCE_MS + MAX_CLOCK_SKEW_MS + COMMIT_SLACK_MS; // 10 s; the engine's default grace is 15 s
// The jobs collection (created by scripts/conversion-collections.js with the engine release). The guard only touches it
// while a lock exists, i.e. once the engine is deployed: a new record on a locked column with a default is noted on its job.
const CONVERSION_JOBS = "columnConversionJobs";
const MAX_PENDING_DEFAULTS = 1000; // per job (validator maxItems); past it, such creates are refused until the job ends

const lockOf = (board, key) => board?.columnMeta?.[key]?.lock ?? null;
const lockedKeys = (board) => Object.keys(board?.columnMeta || {}).filter((k) => lockOf(board, k));
const columnWrites = (board, key) => Number(board?.columnMeta?.[key]?.writes) || 0;

// "dropdown_multiple" → "Dropdown (several values)", "number" → "Number".
const TYPE_NAMES = Object.freeze({ dropdown_multiple: "Dropdown (several values)", owner: "People", checkbox: "Checkbox", link: "Link", email: "Email", phone: "Phone" });
const typeName = (to) => (!to ? "another type" : TYPE_NAMES[to] || `${String(to).charAt(0).toUpperCase()}${String(to).slice(1).replace(/_/g, " ")}`);
const labelOf = (board, key) => String(board?.columns?.find((c) => c.key === key)?.label || key).slice(0, 80);
// "<label> is being converted to <type>; try again when it finishes." (the first locked column named by the write).
function convertingMessage(board, keys, tail = "try again when it finishes.") {
  const key = keys[0];
  return `${labelOf(board, key)} is being converted to ${typeName(lockOf(board, key)?.to)}; ${tail}`;
}
const converting = (board, keys, tail) => { writeMetrics.count("guard.refusals", "COLUMN_CONVERTING"); return new ApiError(409, "COLUMN_CONVERTING", convertingMessage(board, keys, tail), { columns: keys }); };
// A record write refused because a column definition moved under it (lock, publish or a job finishing) rather than the record:
// still 409 CONFLICT with the same message and details for the session API (unchanged). `reason` is a server-side marker only
// (sendError serializes status, code, message and details, never it): the external API answers it as 409 COLUMN_CHANGED
// instead of VERSION_CONFLICT (routes/external-api.js writeError), because the record itself did not change.
const COLUMN_CHANGED = "COLUMN_CHANGED";
const columnChanged = (message, details) => Object.assign(new ApiError(409, "CONFLICT", message, details), { reason: COLUMN_CHANGED });

function assertColumnsWritable(board, keys) {
  const locked = [...new Set(keys)].filter((k) => lockOf(board, k));
  if (locked.length) throw converting(board, locked);
}

const fenceDeadline = (startedAt, fenceMs = FENCE_MS) => new Date(startedAt + fenceMs);
const fenced = (filter, deadline) => (deadline ? { $and: [filter, { $expr: { $lt: ["$$NOW", deadline] } }] } : filter);
// The $$NOW condition alone (for the insert re-check inside a transaction).
const beforeDeadline = (deadline) => ({ $expr: { $lt: ["$$NOW", deadline] } });

// Every value key a write carries (one or several values objects; non-objects are ignored).
const keysOf = (valueSets) => [...new Set(valueSets.flatMap((v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v) : [])))];
// The guard for record updates: 409 COLUMN_CONVERTING when any of the values names a locked column.
const assertValuesWritable = (board, valueSets) => { if (lockedKeys(board).length) assertColumnsWritable(board, keysOf(valueSets)); };
// The keys whose data a NEW record writes (a real value; empty cells and empty defaults don't count).
const createdKeys = (valueSets) => [...new Set(valueSets.flatMap((v) => Object.entries(v || {}).filter(([, x]) => hasValue(x)).map(([k]) => k)))];

// The keys whose write counter matters (performance, 19-G4-GUARD-PERFORMANCE.md): only columns a conversion can ever lock.
// The Item column and Group, Files, Connect and Mirror columns can never be converted (board-schema-service.js
// assertConvertible refuses them, to and from, and no other path changes a column's type), so no preview token ever binds
// their counter and no lock can exist on them: their writes need no board update. A key that isn't a column of the board as
// read is counted (conservative).
const NEVER_CONVERTED_TYPES = new Set(["group", "files", "connect", "mirror"]);
const PRIMARY_COLUMN = "serial";
function countedKeys(board, keys) {
  const byKey = new Map((board?.columns || []).map((c) => [c.key, c]));
  return [...new Set(keys)].filter((k) => { const c = byKey.get(k); return !c || (k !== PRIMARY_COLUMN && !NEVER_CONVERTED_TYPES.has(c.type)); });
}
// Connect link REMOVAL writes (G-1, doc 25 §19.5 G4 rows): record updates that touch ONLY Connect cells (a pull from, or unset of,
// a Connect cell) plus version and updatedAt — relations/record-links.js pullRows (deletion cascades) and repairDeadCells (I4 cell
// repair), relations/link-cleanup.js column final pass. They go through this check: anything else in the update (another column,
// another field, another operator) throws — a write naming a convertible column there would bypass O9.
// Connect is never convertible (NEVER_CONVERTED_TYPES) and never counted, so a Connect-only write needs no lock check, no counter and
// no fence, and is never refused 409 COLUMN_CONVERTING by a conversion on another column of the board. The other Connect-only
// writes do NOT use this helper, and are Connect-only by construction:
//   - record-links.js setLinks: $set of ONE cell whose key connectColumn() verified is a Connect column (+ version, updatedAt);
//   - the linkGuard guards (record-links.js guardRecords / guardCarried / repairRecord's CAS, comment-service's record guard, the
//     board-document guards guardColumns and record-move's destination guard): $inc linkGuard only — no cell, no version.
// Connect writes that carry other values go through record-service (validated, locks checked, counted). connectKeys: the Connect
// column keys the caller removes from (live or retired). → update.
const CONNECT_UPDATE_OPERATORS = new Set(["$pull", "$unset", "$inc", "$set"]);
function connectOnlyUpdate(update, connectKeys) {
  const allowed = new Set([...connectKeys].map((k) => `values.${k}`));
  for (const [op, part] of Object.entries(update || {})) {
    if (!CONNECT_UPDATE_OPERATORS.has(op) || !part || typeof part !== "object") throw new TypeError(`A Connect cleanup write can't use ${op}.`);
    for (const field of Object.keys(part)) {
      const ok = op === "$inc" ? field === "version" : op === "$set" ? field === "updatedAt" : allowed.has(field);
      if (!ok) throw new TypeError(`A Connect cleanup write can't change ${field}.`);
    }
  }
  return update;
}

// Whether a write leaves a cell exactly as it was (absent stays absent; JSON-equal otherwise — key order differences count
// as a change, which only over-counts). Used with the record as it was IN the writing transaction, so it is exact.
const sameCell = (a, b) => (a === undefined || b === undefined ? a === b : JSON.stringify(a) === JSON.stringify(b));
// The counted keys a versioned update really changes, given the record before it (read in the same transaction).
const changedKeys = (board, before, values) => countedKeys(board, Object.keys(values || {})).filter((k) => !sameCell(before?.values?.[k], values[k]));

// The default a new record gets for a column (validation/resources.js recordValues, the same rule).
const defaultFor = (column) => (column.type === "checkbox" ? false : isMultiColumn(column) ? valueList(column.defaultValue) : column.defaultValue ?? "");

// O10 — new records while a column is being converted. Call BEFORE validation with the raw values objects (copies are
// returned; the request body is not changed). For each locked column:
//   - a real value sent for it → 409 COLUMN_CONVERTING ("<label> is being converted to <type>; try again when it finishes.");
//   - an empty value, or none → the key is left out, and validation must NOT fill its default (skipDefaults);
//   - its default is not empty → the record is created without the cell and noted on the job (deferred); the engine writes
//     the NEW column's default when it publishes (or the old default when the job is cancelled or blocked), with a backup
//     so undo restores the old default. Nothing is dropped. Beyond MAX_PENDING_DEFAULTS such creates are refused.
//   - a required column without a default can't get a value now → 409.
// Returns { valueSets, skipDefaults: Set, deferred: [{ key, jobId }] }.
function prepareNewRecords(board, rawValueSets) {
  const locked = lockedKeys(board);
  if (!locked.length) return { valueSets: rawValueSets, skipDefaults: new Set(), deferred: [] };
  const sent = new Set();
  const valueSets = rawValueSets.map((values) => {
    if (!values || typeof values !== "object" || Array.isArray(values)) return values; // validation reports it
    const copy = { ...values };
    for (const key of locked) {
      if (!Object.prototype.hasOwnProperty.call(copy, key)) continue;
      if (hasValue(copy[key])) sent.add(key); else delete copy[key];
    }
    return copy;
  });
  if (sent.size) throw converting(board, [...sent]);
  const deferred = [];
  for (const key of locked) {
    const column = board.columns.find((c) => c.key === key);
    if (!column) continue;
    if (hasValue(defaultFor(column))) deferred.push({ key, jobId: lockOf(board, key).jobId });
    else if (column.required) throw converting(board, [key], "new records need a value for it, so try again when it finishes.");
  }
  return { valueSets, skipDefaults: new Set(locked), deferred };
}

// Per-board write queue (performance only; 19-G4-GUARD-PERFORMANCE.md). Counted writes to ONE board all update that board's
// document, so concurrent transactions on it abort each other (WriteConflict) and the driver re-runs them — under load most
// of the work is retries. Running this process's counted transactions for a board one at a time (`concurrency` 1; 2 was
// measured too: more retries, no throughput gain) removes the retry storms; MongoDB still decides
// atomicity and ordering (the queue is never relied on for correctness: other instances, the engine and imports aren't in
// it). A write waits at most maxWaitMs and then runs regardless, so a slow transaction can't hold others back (the employee
// paths have no time fence, so a long wait never refuses a write; review 34 I1). Different boards never wait for each other.
const boardQueues = new Map();
const QUEUE_MAX_WAIT_MS = 3000, QUEUE_CONCURRENCY = 1;
// source ("record" | "batch" | "engine"): who waits, for the split metrics queue.waitBy / queue.timeoutsBy (other → "other").
// One turn of a board's queue (no scope handling; onBoardQueue / onBoards below are the public entries).
// queues: the process-wide board queues, or one operation's own queues for the work it runs inside its turn (see onBoards);
// metrics: false for the latter (they are not employee writes waiting for a board).
async function queueTurn(key, fn, { maxWaitMs = QUEUE_MAX_WAIT_MS, concurrency = QUEUE_CONCURRENCY, source = null, queues = boardQueues, metrics = true } = {}) {
  const boardQueues = queues;
  let q = boardQueues.get(key);
  if (!q) { q = { active: 0, waiting: [] }; boardQueues.set(key, q); }
  const queuedAt = performance.now();
  if (q.active >= concurrency) {
    await new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      waiter.timer = setTimeout(() => { const i = q.waiting.indexOf(waiter); if (i >= 0) q.waiting.splice(i, 1); if (metrics) { writeMetrics.count("queue.timeouts"); writeMetrics.count("queue.timeoutsBy", source); } resolve(); }, maxWaitMs);
      waiter.timer.unref?.();
      q.waiting.push(waiter);
    });
  }
  const waited = performance.now() - queuedAt;
  if (metrics) {
    writeMetrics.time("queue.wait", waited); // 0 when the board was free: the distribution of every counted write
    writeMetrics.time("queue.waitBy", waited, source);
  }
  q.active += 1;
  try { return await fn(); } finally {
    q.active -= 1;
    const next = q.waiting.shift();
    if (next) { clearTimeout(next.timer); next.resolve(); }
    if (!q.active && !q.waiting.length && boardQueues.get(key) === q) boardQueues.delete(key);
  }
}

// The gate contract (JARC-Column-System-Plan/25 §20.5; Connect's RecordLinkService({ gate }) plugs into it):
//   (1) Re-entrant, per operation: every turn of the gate is an explicit operation node (AsyncLocalStorage, set only around
//       the callback and only while it runs: the ownership token). A call for boards the CURRENT node holds is the same
//       operation re-entering: it never takes a second process-wide queue turn. It runs as a child node and takes its turn
//       in the current node's own small queue, per board: a genuinely nested call (awaited, nothing else of this operation
//       running on that board) runs at once; independent work the operation started in parallel on the same board (e.g.
//       Promise.all) waits its turn there, one at a time, bounded by maxWaitMs (then it proceeds, as everywhere in the queue).
//       Calls from OTHER operations are never re-entrant: they wait in the process-wide queue. Review 34 §5.
//   (2) Lock order: an operation that needs several boards takes them all up front with onBoards, in ascending board _id
//       (24-char lowercase hex strings compare like the ObjectIds). Asking for a board outside the held scope throws
//       GateScopeError at once and never waits (that is what could deadlock two operations holding A→B and B→A).
//   (3) fn runs exactly once. A queue wait past maxWaitMs still proceeds (MongoDB decides; the queue is performance only).
const heldBoards = new AsyncLocalStorage();
class GateScopeError extends Error {
  constructor(asked, held) { super("A board outside this operation's scope was requested inside the board gate."); this.name = "GateScopeError"; this.code = "GATE_SCOPE"; this.asked = asked; this.held = held; }
}
const boardKeyOf = (id) => (id && typeof id.toHexString === "function" ? id.toHexString() : String(id));
// The boards the current operation holds (keys), or null outside the gate.
function heldScope() { const s = heldBoards.getStore(); return s && s.active ? s : null; }
const heldBoardIds = () => { const s = heldScope(); return s ? [...s.boards] : []; };
// One operation node: boards it may use (a child inherits its parent's), its own queues for its children, and the session
// claims of the whole operation (shared from the root, rule 4).
async function withinScope(keys, fn, parent = null) {
  const scope = { boards: parent ? parent.boards : new Set(keys), active: true, parent, kids: new Map(), sessions: parent ? parent.sessions : new Map() };
  try { return await heldBoards.run(scope, fn); } finally { scope.active = false; }
}
// Rule 4 of the contract (review 34 I3): code inside the gate that opens a transaction on a board it already holds must pass
// the OUTER session down. A second transaction on the same board document, started from inside the first and awaited by it,
// can never commit (the first holds the document; the driver retries the WriteConflict for up to 120 s). Enforced for the
// board-document writes of this module (the O9 counter, countColumnWrites) and of every writer that calls noteBoardSession
// first (the engine's publish / release; Connect's RecordLinkService must too): the first transaction that writes a held
// board claims it; a write to that board from another session whose transaction is NESTED inside the claiming one (the
// claimer is among its enclosing transactions, db/tx-context.js) while the claimer is still open throws GateNestingError at
// once. PARALLEL transactions (siblings, e.g. Promise.all in one scope) are not nested: they proceed exactly as before
// (MongoDB serialises them; the loser retries its WriteConflict and succeeds). Review 34 §5.
class GateNestingError extends Error {
  constructor(board) { super("A second transaction on a board this operation already writes in a transaction: pass the outer session down."); this.name = "GateNestingError"; this.code = "GATE_NESTED_TRANSACTION"; this.board = board; }
}
function assertNotNestedOnHeldBoard(boardId, session) {
  const scope = heldScope();
  if (!scope || !session) return;
  const key = boardKeyOf(boardId);
  if (!scope.boards.has(key)) return;
  const owner = scope.sessions.get(key);
  const open = (s) => typeof s?.inTransaction === "function" && s.inTransaction() && !s.hasEnded;
  if (owner && owner !== session && open(owner)) {
    if (enclosingSessions().includes(owner)) throw new GateNestingError(key); // nested inside the claimer: can never commit
    return; // parallel: proceeds as before G4's check (the claim stays with the first)
  }
  scope.sessions.set(key, session);
}
const noteBoardSession = assertNotNestedOnHeldBoard;

// Several boards for one operation: deduplicated, taken in ascending _id, then fn once with all of them held.
async function onBoards(boardIds, fn, opts = {}) {
  const keys = [...new Set((boardIds || []).map(boardKeyOf))].sort();
  if (!keys.length) throw new TypeError("onBoards needs at least one board.");
  const held = heldScope();
  if (held) {
    const outside = keys.filter((k) => !held.boards.has(k));
    if (outside.length) throw new GateScopeError(outside, [...held.boards]);
    // Re-entry by this operation: a child node, in this node's own queues (ascending, bounded), never the process-wide queue.
    const local = { maxWaitMs: opts.maxWaitMs ?? QUEUE_MAX_WAIT_MS, queues: held.kids, metrics: false };
    const turn = (i) => (i === keys.length ? withinScope(keys, fn, held) : queueTurn(keys[i], () => turn(i + 1), local));
    return turn(0);
  }
  const take = (i) => (i === keys.length ? withinScope(keys, fn) : queueTurn(keys[i], () => take(i + 1), opts));
  return take(0);
}
async function onBoardQueue(boardId, fn, opts = {}) { return onBoards([boardId], fn, opts); }
// The gate object Connect's RecordLinkService takes ({ gate }): called with a board hex ID, runs fn exactly once.
const boardGate = Object.freeze({ onBoard: (boardId, fn, opts) => onBoardQueue(boardId, fn, opts), onBoards, held: heldBoardIds });

// The counter bump (O9), inside the caller's transaction: one update of the board for every key the write changes,
// conditional on none of them being locked. Refused → 409 COLUMN_CONVERTING (or 404 when the board is gone). Collections
// are taken from `db` (repositories in unit tests may be stubs without a database: then nothing is counted).
// validatedOn (the board the write's values were validated against): the counter update also requires each key's
// columnMeta.<key>.rev to be the one seen then, so a conversion published meanwhile refuses the write (see header, 2.).
const revOf = (board, key) => Number(board?.columnMeta?.[key]?.rev) || 0;
async function countColumnWrites(db, boardId, keys, { session, validatedOn = null } = {}) {
  const unique = [...new Set(keys)];
  if (!unique.length || !db?.collection) return;
  assertNotNestedOnHeldBoard(boardId, session);
  const boards = db.collection(COLLECTIONS.boards);
  const filter = { _id: boardId }, inc = {};
  for (const k of unique) {
    filter[`columnMeta.${k}.lock`] = { $exists: false }; inc[`columnMeta.${k}.writes`] = 1;
    if (validatedOn) { const rev = revOf(validatedOn, k); filter[`columnMeta.${k}.rev`] = rev ? rev : { $exists: false }; }
  }
  const res = await boards.updateOne(filter, { $inc: inc }, { session });
  if (res && res.matchedCount === 0) {
    const fresh = await boards.findOne({ _id: boardId }, { session, projection: { columns: 1, columnMeta: 1 } });
    if (!fresh) throw new ApiError(404, "NOT_FOUND", "The board doesn't exist.");
    assertColumnsWritable(fresh, unique);
    writeMetrics.count("guard.refusals", "CONFLICT");
    const changed = validatedOn ? unique.find((k) => revOf(fresh, k) !== revOf(validatedOn, k)) : null;
    if (changed) throw columnChanged(`${labelOf(fresh, changed)} changed type while saving. Reload and try again.`, { columns: [changed] });
    throw columnChanged("The board changed while saving. Reload and try again.");
  }
}

// Notes new records on the job of a locked column with a default (O10), inside the creating transaction. The job must still
// be running and not publishing; otherwise the board changed meanwhile → 409 CONFLICT (the browser reloads and retries).
async function notePendingDefaults(db, deferred, recordIds, { session } = {}) {
  if (!deferred.length || !recordIds.length) return;
  if (recordIds.length > MAX_PENDING_DEFAULTS) throw new ApiError(409, "COLUMN_CONVERTING", "Too many new records at once while a column is being converted. Try again when it finishes.");
  const jobs = db.collection(CONVERSION_JOBS);
  const ids = [...new Map(deferred.map((d) => [String(d.jobId), d.jobId])).values()];
  for (const _id of ids) {
    const res = await jobs.updateOne(
      { _id, active: true, state: { $in: ["grace", "checking", "applying", "verifying", "paused", "failed"] }, [`pendingDefaults.${MAX_PENDING_DEFAULTS - recordIds.length}`]: { $exists: false } },
      { $push: { pendingDefaults: { $each: recordIds } } }, { session });
    if (!res.matchedCount) throw columnChanged("A column of this board is finishing its conversion. Reload and try again.");
  }
}

// Board-level operations that would carry a converting column away (delete, move to another workspace).
function assertBoardUnlocked(board, what = "changed") {
  const locked = lockedKeys(board);
  if (locked.length) writeMetrics.count("guard.refusals", "BOARD_BUSY");
  if (locked.length) throw new ApiError(409, "BOARD_BUSY", `${labelOf(board, locked[0])} is being converted to ${typeName(lockOf(board, locked[0])?.to)}, so the board can't be ${what} until it finishes.`, { columns: locked });
}

// Schema changes to a locked column. Its type-defining fields (and its existence) are frozen while the conversion runs —
// the engine publishes from them; label, description, width, visibility and the G3 display settings (stored apart, in
// board.columnSettings) may still change. A denylist on purpose, so display fields added later stay editable; every field
// that decides which values are valid is in it.
const FROZEN_FIELDS = Object.freeze(["type", "multiple", "options", "colors", "defaultValue", "required", "link", "mirror", "connection"]);
// The frozen part of a column, as one canonical string (also the column half of a conversion preview token).
const frozenDefinition = (column) => JSON.stringify(FROZEN_FIELDS.map((f) => column?.[f] ?? null));
function assertSchemaWritable(board, nextColumns) {
  const locked = lockedKeys(board);
  if (!locked.length || !Array.isArray(nextColumns)) return;
  const bad = locked.filter((key) => {
    const before = board.columns.find((c) => c.key === key), after = nextColumns.find((c) => c?.key === key);
    if (!before) return false;
    if (!after) return true;
    return frozenDefinition(before) !== frozenDefinition(after);
  });
  if (bad.length) throw converting(board, bad, "its type, options and settings can't change (and it can't be deleted) until it finishes.");
}

// A minimal stand-in for RecordService.update / create with the guard applied (used by the engine tests). Validates each
// value against the board's CURRENT column definition, exactly like the live write paths, and counts column writes.
//   hooks.afterValidate: awaited between validation and the write (tests use it to hold a write "in flight").
class GuardedRecordWriter {
  constructor({ connection, fenceMs = FENCE_MS, hooks = {}, counted = true }) { Object.assign(this, { connection, fenceMs, hooks, counted }); }
  get db() { return this.connection.db; }

  async validated(boardId, values) {
    const startedAt = Date.now();
    const board = await this.db.collection(COLLECTIONS.boards).findOne({ _id: boardId });
    if (!board) throw new ApiError(404, "NOT_FOUND", "The board doesn't exist.");
    assertColumnsWritable(board, Object.keys(values));
    for (const [key, value] of Object.entries(values)) {
      const column = board.columns.find((c) => c.key === key);
      if (!column) throw new ApiError(400, "VALIDATION_ERROR", "Unknown column.");
      try { checkValue(column, value); } catch { throw new ApiError(400, "VALIDATION_ERROR", "A value doesn't fit its column."); }
    }
    await this.hooks.afterValidate?.();
    return { board, deadline: fenceDeadline(startedAt, this.fenceMs) };
  }

  async update({ boardId, recordId, expectedVersion, values, actorId = null }) {
    const { deadline } = await this.validated(boardId, values);
    const set = { updatedAt: new Date(), updatedBy: actorId };
    for (const [key, value] of Object.entries(values)) set[`values.${key}`] = value;
    await this.connection.withTransaction(async (session) => {
      if (this.counted) await countColumnWrites(this.db, boardId, Object.keys(values), { session });
      const res = await this.db.collection(COLLECTIONS.records).updateOne(fenced({ _id: recordId, boardId, version: expectedVersion }, deadline), { $set: set, $inc: { version: 1 } }, { session });
      if (!res.matchedCount) throw new ApiError(409, "CONFLICT", "The record was changed meanwhile, or the board changed while saving. Reload and try again.");
    });
    return { version: expectedVersion + 1 };
  }

  async create({ boardId, values, actorId = null }) {
    const { board, deadline } = await this.validated(boardId, values);
    const now = new Date(), doc = { _id: new ObjectId(), workspaceId: board.workspaceId, boardId, values, groupId: board.groups?.[0]?.id ?? null, position: 0, archived: false, pinned: false, createdBy: actorId, updatedBy: actorId, createdAt: now, updatedAt: now, version: 1 };
    const records = this.db.collection(COLLECTIONS.records);
    await this.connection.withTransaction(async (session) => {
      await records.insertOne({ ...doc }, { session });
      if (this.counted) await countColumnWrites(this.db, boardId, createdKeys([values]), { session });
      if (!await records.findOne({ _id: doc._id, $expr: { $lt: ["$$NOW", deadline] } }, { session, projection: { _id: 1 } })) {
        throw new ApiError(409, "CONFLICT", "The board changed while saving. Reload and try again.");
      }
    });
    return doc;
  }
}

module.exports = {
  FENCE_MS, MAX_CLOCK_SKEW_MS, COMMIT_SLACK_MS, MIN_GRACE_MS, FROZEN_FIELDS, CONVERSION_JOBS, MAX_PENDING_DEFAULTS,
  onBoardQueue, onBoards, boardGate, GateScopeError, GateNestingError, noteBoardSession, heldBoardIds, QUEUE_MAX_WAIT_MS, QUEUE_CONCURRENCY, lockOf, lockedKeys, columnWrites, keysOf, createdKeys, countedKeys, changedKeys, sameCell, NEVER_CONVERTED_TYPES, defaultFor, typeName, convertingMessage, frozenDefinition,
  assertColumnsWritable, assertValuesWritable, prepareNewRecords, countColumnWrites, notePendingDefaults, assertBoardUnlocked, assertSchemaWritable, connectOnlyUpdate,
  fenceDeadline, fenced, beforeDeadline, GuardedRecordWriter, COLUMN_CHANGED
};
