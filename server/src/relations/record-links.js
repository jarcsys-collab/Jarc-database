// recordLinks PROTOTYPE (Column System plan 17 §4, C3.1): a derived, rebuildable index of Connect cells. One document per link
// and per direction; cells stay the source of truth, always. NOT used for display (Mirror values are computed at read time and
// are never stored here or anywhere else).
//
// Gate: only while JARC_FEATURE_CONNECT_BOARDS is on (server.js runs the startup check then). With the switch off the collection
// is never created, never read, never written: code rollback below this prototype leaves an unused, harmless collection.
// Startup check (checkRecordLinks): CHECK ONLY, it never creates or changes anything. The collection must exist with exactly
// VALIDATOR and the four INDEXES. Missing or inconsistent → status { ok: false } and Connect / Mirror fail CLOSED (writes 503
// RELATIONS_UNAVAILABLE, /related unresolved with reason relations-unavailable); every other board function keeps working.
// Creating the collection is a separate, explicit, approved step: scripts/record-links-collection.js (ensureRecordLinks: creates
// what is missing, never changes what differs).
//
// Security (plan 17 §4.6): no route returns a link document; a row is never evidence of access.
const { AsyncLocalStorage } = require("async_hooks");
const { ObjectId } = require("mongodb");
const { activityEntry } = require("../services/shared");
const { ApiError } = require("../middleware/errors");
const LC = require("./link-cleanup");
const { LoadMonitor, WORKER } = require("./link-load");
// G-1 (R4 integration): rule 4 for board-document writes inside the gate, and R4's door for Connect-only record writes.
const { noteBoardSession, connectOnlyUpdate } = require("../conversion/write-guard");
// R5 record-version rule (F2): a write based on a person's expectedVersion is accepted at that version, or when only conversion
// writes to OTHER columns happened since (conversionRun). Every write below is then pinned to the version read in its transaction.
const { versionAccepts, versionClause, RUN: CONVERSION_RUN } = require("../conversion/record-version");

const COLLECTION = "recordLinks";
const SAFE_KEY_PATTERN = "^[A-Za-z0-9_-]{1,100}$";
const VALIDATOR = Object.freeze({
  $and: [
    { $jsonSchema: {
      bsonType: "object",
      additionalProperties: false,
      required: ["_id", "v", "fromBoardId", "fromRecordId", "columnKey", "toBoardId", "toRecordId", "origin", "createdAt"],
      properties: {
        _id: { bsonType: "objectId" },
        v: { bsonType: "int", enum: [1] },
        fromBoardId: { bsonType: "objectId" },
        fromRecordId: { bsonType: "objectId" },
        columnKey: { bsonType: "string", pattern: SAFE_KEY_PATTERN },
        toBoardId: { bsonType: "objectId" },
        toRecordId: { bsonType: "objectId" },
        pairId: { bsonType: "objectId" },
        origin: { enum: ["cell", "reciprocal", "rebuild"] },
        createdAt: { bsonType: "date" }
      }
    } },
    { $expr: { $ne: ["$fromRecordId", "$toRecordId"] } }
  ]
});
const VALIDATION = Object.freeze({ validationLevel: "strict", validationAction: "error" });
const INDEXES = Object.freeze([
  { name: "uniq_link", key: { fromRecordId: 1, columnKey: 1, toRecordId: 1 }, unique: true },
  { name: "to_record", key: { toRecordId: 1, fromBoardId: 1 } },
  { name: "to_board", key: { toBoardId: 1, _id: 1 } },
  { name: "from_board_column", key: { fromBoardId: 1, columnKey: 1, _id: 1 } }
]);
// write: link row operations (added + removed links) one request may cause (doc 25 §4 Bounds; beyond → 400, nothing written).
// writeIds: distinct linked IDs one request may name (the guard / liveness reads stay bounded; same as LIMITS.writeIds).
const BOUNDS = Object.freeze({ cascade: 2000, batch: 500, reconcileBatch: 200, write: 2000, writeIds: 10000 });

// G4 SEAM (doc 25 §20 / §22.3): every relationship write runs through gate.onBoard(boardId, fn). G-1 (R4 merged): the app passes R4's
// gate (conversion/write-guard.js boardGate: onBoardQueue per board, onBoards for several), so Connect writes line up with the
// counted writes on that board; cleanup pulls go through write-guard connectOnlyUpdate; board-document writes inside the gate call
// noteBoardSession (rule 4). DIRECT_GATE (the default) stays the pass-through for scripts and unit tests.
// Connect is never convertible (board-schema-service.js) and not a counted column, so the fence can never refuse a Connect key.
//
// SEAM CONTRACT (review 30 I-3; doc 25 §20.5 / §22.3). The gate may be a NON-REENTRANT per-board queue, so this service never asks it
// for a board the current operation already holds, and never makes a wait cycle:
//   (1) Re-entrancy: the boards an operation holds are its context token (AsyncLocalStorage HELD, set only by this service around
//       the gate's callback). onBoard(b) inside an operation that already holds b runs fn directly (no second gate call).
//   (2) Lock order: an operation that needs several boards takes them ALL UP FRONT, in ascending board _id (onBoards). Inside a held
//       scope, asking for a board not in it throws GateScopeError instead of waiting (that would be an out-of-order acquisition);
//       the deletion entry point (onDeletion) catches it, adds the board to its plan and retries the whole operation from the start
//       (the transaction aborted: nothing was written). Single-board writes and the cleanup worker hold at most one board at a time.
// With every multi-board holder acquiring in one global order and nobody waiting while holding out of order, no cycle can form.
const DIRECT_GATE = Object.freeze({ kind: "direct", onBoard: (_boardId, fn) => fn() });
const HELD = new AsyncLocalStorage();
class GateScopeError extends Error { constructor(boardId) { super("Board not in the operation's gate scope"); this.name = "GateScopeError"; this.boardId = boardId; } }
const REPLANS = 5;
// The actor of I4 repairs (reconcile --apply --repair-cells): a fixed name, no user (an operator step, approval A3).
const REPAIR_ACTOR = Object.freeze({ userId: null, displayName: "Link repair" });
const SENT = new WeakMap(); // values object → Map(Connect key → the value as sent), for stageCells retries (M-3)
const ANY_BOARD =Object.freeze({ has: () => true }); // the held scope under DIRECT_GATE (a pass-through holds nothing)

// Canonical JSON (sorted keys) so a validator read back from the server compares equal regardless of key order.
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === "object" && !(v instanceof Date) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));

// → { ok, reason, created: [names] }. create false: only verify (never creates anything).
async function inspect(db, { create }) {
  const created = [];
  try {
    let [info] = await db.listCollections({ name: COLLECTION }).toArray();
    if (!info) {
      if (!create) return { ok: false, reason: "missing", created };
      try { await db.createCollection(COLLECTION, { validator: VALIDATOR, ...VALIDATION }); created.push(COLLECTION); }
      catch (error) { if (error?.code !== 48) throw error; } // created concurrently
      [info] = await db.listCollections({ name: COLLECTION }).toArray();
      if (!info) return { ok: false, reason: "missing", created };
    }
    const o = info.options || {};
    if (!same(o.validator || null, VALIDATOR) || o.validationLevel !== VALIDATION.validationLevel || o.validationAction !== VALIDATION.validationAction) return { ok: false, reason: "validator-differs", created };
    const existing = new Map((await db.collection(COLLECTION).listIndexes().toArray()).map((i) => [i.name, i]));
    for (const spec of INDEXES) {
      const have = existing.get(spec.name);
      if (!have) {
        if (!create) return { ok: false, reason: `index-missing:${spec.name}`, created };
        const { key, ...options } = spec;
        await db.collection(COLLECTION).createIndex(key, options);
        created.push(spec.name);
        continue;
      }
      if (!same(have.key, spec.key) || Boolean(have.unique) !== Boolean(spec.unique)) return { ok: false, reason: `index-differs:${spec.name}`, created };
    }
    // Verify again, from the server, after any creation.
    const after = new Set((await db.collection(COLLECTION).listIndexes().toArray()).map((i) => i.name));
    const absent = INDEXES.filter((s) => !after.has(s.name)).map((s) => s.name);
    if (absent.length) return { ok: false, reason: `index-missing:${absent[0]}`, created };
    return { ok: true, reason: null, created };
  } catch (error) {
    return { ok: false, reason: `error:${error?.codeName || error?.name || "Error"}`, created }; // class only, never a message
  }
}

// Startup: verify only (created is always []).
async function checkRecordLinks(db) { return inspect(db, { create: false }); }
// The explicit script only: creates the collection / missing indexes (never changes a differing validator or index), then verifies.
async function ensureRecordLinks(db) { return inspect(db, { create: true }); }
// Startup (Connect on only): BOTH collections, check only — recordLinks and the cleanup jobs (recordLinkCleanups, C3.1-4).
// → { ok, reason, jobs } — jobs: whether the job collection is ready (a deletion queues a job only then; otherwise it still
// succeeds and --verify / --resume pick the rest up later). Nothing is ever created here.
async function checkConnectStorage(db) {
  const [links, jobs] = await Promise.all([checkRecordLinks(db), LC.checkRecordLinkCleanups(db)]);
  return { ok: links.ok && jobs.ok, reason: links.ok ? jobs.reason : links.reason, jobs: jobs.ok };
}

// The status handed to the routes: status() → { ok, reason } (frozen copy). set() after a re-check.
// jobsReady(): whether recordLinkCleanups exists as specified (default true when not given, e.g. tests).
class RecordLinkStatus {
  #value; #jobs;
  constructor(value = { ok: true, reason: null }) { this.#value = Object.freeze({ ok: Boolean(value.ok), reason: value.reason ?? null }); this.#jobs = value.jobs === undefined ? true : Boolean(value.jobs); }
  status() { return this.#value; }
  jobsReady() { return this.#jobs; }
  set(value) { this.#value = Object.freeze({ ok: Boolean(value.ok), reason: value.reason ?? null }); if (value.jobs !== undefined) this.#jobs = Boolean(value.jobs); }
}

const HEX = /^[0-9a-f]{24}$/;
const MAX_PER_CELL = 100; // domain/board-schema.js MAX_MULTI_VALUES (single: 1)
const oid = (v) => (v instanceof ObjectId ? v : new ObjectId(String(v)));
const hexOf = (v) => (typeof v === "string" ? v : v?.toHexString?.());
const idsIn = (cell) => (Array.isArray(cell) ? [...new Set(cell.filter((id) => typeof id === "string" && HEX.test(id)))] : []);
// ApiError (status, code, message) so the routes answer with the same error shape as every other refusal.
const failure = (status, code, message) => new ApiError(status, code, message);
const connectColumn = (board, key) => (board.columns || []).find((c) => c.key === key && c.type === "connect" && HEX.test(String(c.link?.boardId || "")));
const noTransactions = () => failure(503, "RELATIONS_UNAVAILABLE", "Link writes need MongoDB transactions.");
const cleanupUnavailable = () => failure(503, "RELATIONS_UNAVAILABLE", "This can't be deleted right now: its Connect links can't be cleaned up until the link storage is ready. Nothing was deleted.");
const columnChanged = () => failure(409, "CONFLICT", "This Connect column was changed or deleted meanwhile. Reload the board and try again.");

// LINK GUARD (TOCTOU fix, doc 25 finding 1). A plain find inside a snapshot transaction does NOT conflict with a concurrent delete
// or archive: the transaction would still commit a link to a record removed after its read. So every record that a write NEWLY
// links to is touched, inside the write transaction, with a CONDITIONAL WRITE: filter { _id, boardId: <linked board>, archived ≠
// true }, update $inc linkGuard. A concurrent delete / archive of that record is a write to the same document: whichever commits
// second either gets a WriteConflict (inside a transaction; withTransaction retries it on a fresh snapshot, where the filter no
// longer matches → refused) or waits for the first to commit (a write outside a transaction) and then applies after it. Either
// way a link never commits to a record whose delete / archive committed first. linkGuard is a counter only: it never changes
// version or updatedAt (no 409 for people editing the linked record) and is never serialized (api/serialize.js picks fields).
async function guardRecords(records, boardId, ids, session) {
  if (!ids.length) return { ok: true, missing: 0, archived: 0 };
  const res = await records.updateMany({ _id: { $in: ids.map(oid) }, boardId: oid(boardId), archived: { $ne: true } }, { $inc: { linkGuard: 1 } }, { session });
  if (res.matchedCount === ids.length) return { ok: true, missing: 0, archived: 0 };
  const there = await records.find({ _id: { $in: ids.map(oid) }, boardId: oid(boardId) }, { session, projection: { _id: 1, archived: 1 } }).toArray();
  return { ok: false, missing: ids.length - there.length, archived: there.filter((d) => d.archived === true).length };
}
// The carried IDs of a record move (stageCells carry): the same conditional write WITHOUT the archived condition (they were already
// linked; archive is not deletion). → Set of the IDs that exist on the linked board (read in the session after the guard write).
async function guardCarried(records, boardId, ids, session) {
  if (!ids.length) return new Set();
  const res = await records.updateMany({ _id: { $in: ids.map(oid) }, boardId: oid(boardId) }, { $inc: { linkGuard: 1 } }, { session });
  if (res.matchedCount === ids.length) return new Set(ids);
  return new Set((await records.find({ _id: { $in: ids.map(oid) }, boardId: oid(boardId) }, { session, projection: { _id: 1 } }).toArray()).map((d) => hexOf(d._id)));
}
const guardError = (g, column = null) => {
  const name = column ? `"${String(column.label || column.key).slice(0, 60)}" ` : "";
  return g.missing ? failure(400, "VALIDATION_ERROR", name ? `${name}links a record that isn't on the linked board.` : "A linked record isn't on the linked board (deleted or moved).") : failure(400, "VALIDATION_ERROR", name ? `${name}can't link an archived record.` : "An archived record can't be linked.");
};
// C3.0-b (doc 25 §6 / doc 17 row "Board / workspace archived", D-REL-4): no NEW link to a record on an archived board, or on a board
// in an archived workspace. Existing links stay (archive is not deletion) and read normally, with an archived marker on /related.
// boardDocs: linked boards as loaded ({ _id, archived, workspaceId }); workspaces: the workspaces collection. One read of the
// workspaces (only when a non-archived board remains to check). → Map(board hex → "board" | "workspace") for the archived ones.
// Not a write guard: an archive committing while a link save runs gives the same state as "linked, then archived", which is allowed.
async function archivedAmong(boardDocs, workspaces, { session, maxTimeMS } = {}) {
  const out = new Map(), byWorkspace = new Map();
  for (const b of boardDocs) {
    if (!b?._id) continue;
    const h = hexOf(b._id);
    if (b.archived === true) { out.set(h, "board"); continue; }
    const ws = hexOf(b.workspaceId);
    if (!ws || !HEX.test(ws)) continue;
    if (!byWorkspace.has(ws)) byWorkspace.set(ws, []);
    byWorkspace.get(ws).push(h);
  }
  if (byWorkspace.size && workspaces) {
    const docs = await workspaces.find({ _id: { $in: [...byWorkspace.keys()].map(oid) }, archived: true }, { session, projection: { _id: 1 }, ...(maxTimeMS ? { maxTimeMS } : {}) }).toArray();
    for (const w of docs) for (const b of byWorkspace.get(hexOf(w._id)) || []) out.set(b, "workspace");
  }
  return out;
}
// 400, reason connect-archived (after authorization: only someone who can open the linked board learns it is archived — which
// that board already shows them).
const archivedLinkError = (column, why) => new ApiError(400, "VALIDATION_ERROR", `"${String(column?.label || column?.key || "").slice(0, 60)}" can't take new links: ${why === "workspace" ? "the board it links to is in an archived workspace" : "the board it links to is archived"}.`, { reason: "connect-archived", column: column?.key ?? null });

const has = (o, k) => Boolean(o) && typeof o === "object" && Object.prototype.hasOwnProperty.call(o, k);
const connectColumns =(board) => (board.columns || []).filter((c) => c.type === "connect" && HEX.test(String(c.link?.boardId || "")));
// Activity entries for link changes and cascades: IDs only (relation-guard.activityOut redacts them on read like any Connect edit).
const linkEntry = ({ workspaceId, boardId, recordId, actor, changes, summary = "", now }) => {
  const entry = activityEntry({ workspaceId: workspaceId ?? null, boardId: oid(boardId), recordId: oid(recordId), actorUserId: actor?.userId ?? null, actorName: actor?.displayName ?? null, action: "record.updated", entityType: "record", entityId: oid(recordId), changes, summary, now });
  entry.loggedAt = now;
  return entry;
};

// The single writer and the maintenance operations. connection: MongoConnection (withTransaction) or null (no transactions:
// reads and reports only; every write refuses with 503, because the link guard needs a transaction).
// activities: optional activities collection (default db.collection("activities")) for the two-way entries.
class RecordLinkService {
  // gate: the G4 seam (DIRECT_GATE until R4; see above).
  // C3.1-4: limits (overrides of link-cleanup CLEANUP_LIMITS for this instance only: tests, staging tuning), workerId (the lease
  // owner name of this instance's cleanup worker), status (RecordLinkStatus: readiness; null = ready, as in tests).
  // load (doc 25 §22.2): the LoadMonitor this instance reports relationship-write latency / retries into and its cleanup worker
  // reads for back-pressure (relations/link-load.js); default: one of its own (the app attaches ONE RecordLinkService, so the routes'
  // writes and the worker share it). Measuring only: it never delays or refuses an employee's write.
  constructor({ db, connection = null, now = () => new Date(), pause = null, gate = DIRECT_GATE, limits = null, workerId = null, status = null, load = null }) {
    this.db = db; this.connection = connection; this.links = db.collection(COLLECTION); this.records = db.collection("records"); this.activities = db.collection("activities"); this.now = now; this.pause = pause; this.gate = gate;
    this.load = load || new LoadMonitor();
    this.cleanups = db.collection(LC.CLEANUP_COLLECTION);
    this.limits = Object.freeze({ ...LC.CLEANUP_LIMITS, ...(limits || {}) });
    this.workerId = typeof workerId === "string" && workerId ? workerId.slice(0, 100) : `w-${process.pid}-${new ObjectId().toHexString().slice(-8)}`;
    this.status = status;
    this.worker = null; this.healthCache = null;
  }
  // Readiness (RecordLinkStatus.status().ok): BOTH collections (recordLinks and recordLinkCleanups) with their validators and indexes,
  // checked at startup. Not ready → Connect cell writes are refused (503, routes) and the worker waits. Deletions (review 30 M-6,
  // fail closed, doc 25 §19.1):
  //   job collection ready (only recordLinks is not) → the deletion queues its job (principle 5); the worker runs it once ready;
  //   job collection NOT ready → no durable record of left-over work is possible, so the link work is done in the deleting
  //     transaction when it fits (≤ limits.immediate, the same all-or-nothing rule) and otherwise the deletion is REFUSED 503
  //     RELATIONS_UNAVAILABLE (nothing deleted). A board delete is refused when any recordLinks row points to or from the board;
  //     with no rows it proceeds exactly like switch-off. A missing recordLinks collection has no rows, so then every deletion
  //     behaves like switch-off. (The one exception: boards a workspace delete only finds after its commit — the refusal is
  //     logged by sweepAfterCommit and --verify reports what is left.)
  ready() { return !this.status || this.status.status?.().ok === true; }
  jobsReady() { return !this.status || typeof this.status.jobsReady !== "function" || this.status.jobsReady() === true; }
  // Test seam: an awaited hook between the steps of a write (concurrency tests widen the race window with it).
  async step(name) { if (this.pause) await this.pause(name); }
  // Runs a relationship write for one host board through the G4 gate (the R4 per-board queue + fence once merged). See the SEAM
  // CONTRACT above: re-entrant within one operation; inside a held scope, a board outside it → GateScopeError (never a wait).
  // A top-level call (not inside a held scope, not the cleanup worker) is one relationship write: measured for §22.2 back-pressure.
  onBoard(boardId, fn) {
    const b = hexOf(oid(boardId)), held = HELD.getStore();
    if (held?.has(b)) return fn();
    if (held) return Promise.reject(new GateScopeError(b));
    const run = () => this.gate.onBoard(b, () => HELD.run(new Set([b]), fn));
    return WORKER.getStore() ? run() : this.load.track("write", run);
  }
  // Several boards, all taken up front in ascending _id (one global order), then fn with all of them held.
  onBoards(boardIds, fn) {
    const ids = [...new Set(boardIds.map((x) => hexOf(oid(x))))].sort();
    const held = HELD.getStore();
    if (held) { const out = ids.find((b) => !held.has(b)); return out ? Promise.reject(new GateScopeError(out)) : fn(); }
    // G-1: R4's gate (write-guard boardGate) takes several boards in ONE call (onBoards: ascending, one operation scope). Asking it
    // board by board would make the second board a request from inside the first board's scope, which R4 refuses (its own
    // GateScopeError, never a wait). A gate without onBoards (DIRECT_GATE, test spies) is entered board by board as before.
    if (typeof this.gate.onBoards === "function") return this.gate.onBoards(ids, () => HELD.run(new Set(ids), fn));
    const enter = (i) => (i === ids.length ? HELD.run(new Set(ids), fn) : this.gate.onBoard(ids[i], () => enter(i + 1)));
    return enter(0);
  }
  // The boards a deletion of these records may write (the deleting board + the source boards of links TO them, bounded read).
  async deletionScope(boardId, ids, also = []) {
    const oids = (ids || []).map(oid);
    const rows = oids.length ? await this.links.find({ toRecordId: { $in: oids } }, { limit: this.limits.immediate + 1, projection: { _id: 0, fromBoardId: 1 } }).toArray().catch(() => []) : [];
    return [...new Set([hexOf(oid(boardId)), ...also.map((b) => hexOf(oid(b))), ...rows.map((r) => hexOf(r.fromBoardId))])];
  }
  // A deletion (with its in-transaction cleanup) as ONE gated operation: plan the boards, take them in order, run fn; a link saved
  // from another board between the plan and the transaction → GateScopeError (nothing written) → re-plan with it and run again.
  // DIRECT_GATE (until R4): no queue, nothing to order → no plan read; every board counts as held (same commands as before).
  // also: further boards the operation writes (the destination board of a record move), taken up front with the others.
  async onDeletion(boardId, ids, fn, { also = [] } = {}) {
    const nested = Boolean(HELD.getStore()) || Boolean(WORKER.getStore()); // measured once, at the outermost operation
    if (this.gate?.kind === "direct") return HELD.getStore() ? fn() : nested ? HELD.run(ANY_BOARD, fn) : this.load.track("delete", () => HELD.run(ANY_BOARD, fn));
    return nested ? this.#planned(boardId, ids, fn, also) : this.load.track("delete", () => this.#planned(boardId, ids, fn, also));
  }
  async #planned(boardId, ids, fn, also) {
    const scope = new Set(await this.deletionScope(boardId, ids, also));
    for (let attempt = 1; ; attempt += 1) {
      await this.step("after-plan");
      try { return await this.onBoards([...scope], fn); }
      catch (error) {
        // R4's gate reports a board outside the held scope with its own GateScopeError (code GATE_SCOPE, asked: [board hex]).
        const r4Scope = error?.code === "GATE_SCOPE" && Array.isArray(error.asked);
        if (!(error instanceof GateScopeError) && !r4Scope) throw error;
        if (attempt >= REPLANS) throw failure(409, "CONFLICT", "Links to these records changed meanwhile. Try again.");
        for (const b of r4Scope ? error.asked : [error.boardId]) scope.add(b);
        for (const b of await this.deletionScope(boardId, ids, also)) scope.add(b);
      }
    }
  }

  // Whether a record write needs this writer: on update paths, any values object carrying a Connect key of the board (whatever
  // the value: clearing removes rows); on create paths (create: true) only a non-empty Connect value — a new record's defaults
  // ("" / null / []) link nothing, so such a create stays exactly as R4 writes it (no link index access, no Connect step in R4's
  // insertCounted transaction; D-C-2). Since R4 every create is one transaction (records insert + the O9 counter on the board).
  touches(board, valueSets, { create = false } = {}) {
    const keys = connectColumns(board).map((c) => c.key);
    return keys.length > 0 && valueSets.some((v) => keys.some((k) => has(v, k) && (!create || (Array.isArray(v[k]) && v[k].length > 0))));
  }

  // C3.1-1 THE single relationship writer, step 1 of 2, INSIDE the caller's write transaction (session required):
  //   writes: [{ recordId, values, current }] — values: the values object about to be written (its Connect keys are rewritten in
  //   place to the value that will be stored); current: the record's STORED values read in this same session (null on create).
  // (1) validation (Connect column, distinct lowercase 24-hex, ≤ 1 single / ≤ 100 multiple, no self link) and the bounds (≤
  // BOUNDS.write added + removed links, ≤ BOUNDS.writeIds distinct IDs), (2) every NEWLY added ID is guarded on its linked board
  // (guardRecords: a conditional write, so a concurrent delete / archive conflicts instead of slipping past a read — the TOCTOU
  // fix), (3) stored IDs that no longer exist on the linked board are dropped (tolerant write) and counted.
  // Authorization (host record.editValues + linked board.view) is the caller's (routes, AuthzContext), done BEFORE this.
  // → { dropped: { [connectKey]: count }, ops }. Step 2 is syncRecords(board, docsAfterTheWrite, { session }).
  async stageCells(board, writes, { session } = {}) {
    if (!session) throw noTransactions();
    const touched = connectColumns(board).filter((c) => writes.some((w) => has(w.values, c.key)));
    const dropped = {};
    if (!touched.length) return { dropped, ops: 0 };
    // Review 30 M-3: the drop below rewrites w.values in place. withTransaction may run this again (a retry) with the same values
    // object: restore the value as SENT first, so each attempt (and `dropped`) starts from the request, not from the last attempt.
    let again = false;
    for (const w of writes) {
      if (!w.values || typeof w.values !== "object") continue;
      let sent = SENT.get(w.values);
      if (!sent) { sent = new Map(); SENT.set(w.values, sent); }
      for (const c of touched) {
        if (!has(w.values, c.key)) continue;
        if (sent.has(c.key)) { again = true; w.values[c.key] = Array.isArray(sent.get(c.key)) ? [...sent.get(c.key)] : sent.get(c.key); }
        else sent.set(c.key, Array.isArray(w.values[c.key]) ? [...w.values[c.key]] : w.values[c.key]);
      }
    }
    if (again && !WORKER.getStore()) this.load.retry("write"); // withTransaction re-ran this write (§22.2 back-pressure input)
    // carry (server-side record move, C3.1-4 §19.4 row 8): the write's IDs were ALREADY linked by the record being moved, so they are
    // not new links — an archived linked record is kept (a new link to it would be refused), a deleted one is dropped and counted
    // (tolerant write). Every carried ID is still touched by a conditional write (guardCarried), so a delete racing the move either
    // commits first (the ID is dropped) or conflicts — never a committed link to a record whose delete committed first.
    const stored = await this.assertLiveColumns(board, touched, session); // D6 (early, clear 409)
    const added = new Map(), kept = new Map(), carried = new Map(), firstColumn = new Map(); // target hex → Set(ids) / the first column linking it
    let ops = 0;
    for (const w of writes) for (const c of touched) {
      if (!has(w.values, c.key)) continue;
      const v = w.values[c.key], target = String(c.link.boardId);
      const stored = new Set(idsIn(w.current?.[c.key]));
      if (v === null || v === "") { ops += stored.size; continue; } // cleared (stored as sent)
      if (!Array.isArray(v) || v.some((id) => typeof id !== "string" || !HEX.test(id)) || new Set(v).size !== v.length) throw failure(400, "VALIDATION_ERROR", "Links must be a list of distinct record IDs.");
      if (v.length > (c.multiple ? MAX_PER_CELL : 1)) throw failure(400, "VALIDATION_ERROR", c.multiple ? "Too many linked records." : "This column links only one record.");
      if (w.recordId && v.includes(hexOf(oid(w.recordId)))) throw failure(400, "VALIDATION_ERROR", "A record can't link to itself.");
      if (!firstColumn.has(target)) firstColumn.set(target, c);
      for (const id of v) { const into = w.carry ? carried : stored.has(id) ? kept : added; if (!into.has(target)) into.set(target, new Set()); into.get(target).add(id); }
      ops += v.filter((id) => w.carry || !stored.has(id)).length + [...stored].filter((id) => !v.includes(id)).length;
    }
    if (ops > BOUNDS.write) throw failure(400, "VALIDATION_ERROR", `At most ${BOUNDS.write} links can be added or removed at once.`);
    const distinct = [...new Set([...added, ...kept, ...carried].map(([t]) => t))].reduce((n, t) => n + new Set([...(added.get(t) || []), ...(kept.get(t) || []), ...(carried.get(t) || [])]).size, 0);
    if (distinct > BOUNDS.writeIds) throw failure(400, "VALIDATION_ERROR", `At most ${BOUNDS.writeIds} linked records can be written at once.`);
    await this.step("before-guard");
    if (stored) await this.guardColumns(board, touched, session); // D6 (review I-1): conflicts with a concurrent column delete
    // C3.0-b: NEWLY added IDs only (kept and carried links to an archived board stay), read in the session.
    if (added.size) {
      const docs = await this.db.collection("boards").find({ _id: { $in: [...added.keys()].map(oid) } }, { session, projection: { _id: 1, archived: 1, workspaceId: 1 } }).toArray();
      const archived = await archivedAmong(docs, this.db.collection("workspaces"), { session });
      for (const target of added.keys()) if (archived.has(target)) throw archivedLinkError(firstColumn.get(target), archived.get(target));
    }
    for (const [target, ids] of added) {
      const g = await guardRecords(this.records, target, [...ids], session);
      if (!g.ok) throw guardError(g, firstColumn.get(target));
    }
    const live = new Map();
    for (const [target, ids] of kept) live.set(target, new Set((await this.records.find({ _id: { $in: [...ids].map(oid) }, boardId: oid(target) }, { session, projection: { _id: 1 } }).toArray()).map((d) => hexOf(d._id))));
    const carriedAlive = new Map();
    for (const [target, ids] of carried) carriedAlive.set(target, await guardCarried(this.records, target, [...ids], session));
    for (const w of writes) for (const c of touched) {
      const v = w.values?.[c.key];
      if (!Array.isArray(v)) continue;
      const target = String(c.link.boardId);
      const stored = new Set(idsIn(w.current?.[c.key])), alive = live.get(target) || new Set();
      const value = w.carry ? v.filter((id) => carriedAlive.get(target)?.has(id)) : v.filter((id) => !stored.has(id) || alive.has(id));
      if (value.length !== v.length) { dropped[c.key] = (dropped[c.key] || 0) + (v.length - value.length); w.values[c.key] = value; }
    }
    return { dropped, ops };
  }

  // D6: the caller's board was read BEFORE the transaction; a Connect column deleted (or relinked) meanwhile must not get a cell or
  // rows. Re-read the stored board's columns IN the transaction: every touched column must still be a Connect column linking the
  // same board, else 409 CONFLICT. This read alone does not conflict with a delete committing after it: guardColumns (below) is
  // what makes a racing write either conflict or commit first (and the delete then removes what it wrote). A board document that isn't
  // stored (internal callers) leaves the caller's board as it is; a deleted board has no records left to write anyway.
  // → whether the board document is stored (guardColumns runs only then).
  async assertLiveColumns(board, columns, session) {
    const stored = await this.db.collection("boards").findOne({ _id: oid(board._id) }, { session, projection: { columns: 1 } });
    if (!stored) return false;
    for (const c of columns) {
      const live = (stored.columns || []).find((x) => x.key === c.key && x.type === "connect");
      if (!live || String(live.link?.boardId || "") !== String(c.link?.boardId || "")) throw columnChanged();
    }
    return true;
  }

  // D6 COLUMN GUARD (review 30 I-1). The re-read above is a plain snapshot read: it never conflicts with a column delete that commits
  // after it, and that delete $unsets only the records that held a value in ITS snapshot — so a save on a record without a value yet
  // (or a create) would commit a cell and rows for the retired key. So every Connect write also makes a CONDITIONAL WRITE on its host
  // board document, inside the write transaction: filter { _id, every touched column still a Connect column linking the same board },
  // update $inc linkGuard. The column delete (and a relink) writes that same document: whichever commits second either gets a
  // WriteConflict (withTransaction retries on a fresh snapshot, where the re-read refuses 409) or, outside a transaction, waits for
  // the first commit. Either way no cell / row commits for a key whose delete committed first, and a delete that commits second
  // reads (and $unsets / removes) what the save wrote. linkGuard is a counter only: it never changes the board's version or updatedAt
  // (no 409 for people editing the board) and is never serialized (api/serialize.js boardToApi picks fields). Cost: two Connect writes
  // on ONE board now conflict and one retries (R4's per-board queue, concurrency 1, lines them up first once merged).
  async guardColumns(board, columns, session) {
    const linked = (c) => { const s = String(c.link?.boardId || ""); return HEX.test(s) ? { $in: [s, new ObjectId(s)] } : s; };
    // G4 rule 4 (doc 25 §20.5): a board-document write inside the gate names its session first, so a second transaction nested on
    // this board fails at once (GateNestingError) instead of waiting for a commit that can't come. Outside the gate: a no-op.
    noteBoardSession(board._id, session);
    const res = await this.db.collection("boards").updateOne({ _id: oid(board._id), $and: columns.map((c) => ({ columns: { $elemMatch: { key: c.key, type: "connect", "link.boardId": linked(c) } } })) }, { $inc: { linkGuard: 1 } }, { session });
    if (res.matchedCount !== 1) throw columnChanged();
  }

  // The rows a record's Connect cells imply.
  desired(board, record, origin = "cell") {
    const rows = [];
    for (const c of (board.columns || []).filter((x) => x.type === "connect")) {
      const to = c.link?.boardId;
      if (!to || !HEX.test(String(to))) continue;
      for (const id of idsIn(record.values?.[c.key])) {
        if (id === hexOf(record._id)) continue; // a record never links to itself (validator §4.3)
        rows.push({ v: 1, fromBoardId: oid(board._id), fromRecordId: oid(record._id), columnKey: c.key, toBoardId: oid(to), toRecordId: oid(id), origin, createdAt: this.now() });
      }
    }
    return rows;
  }

  // Makes the rows of ONE record equal to its cells (idempotent: unique upserts with $setOnInsert, deletes of extras). A row from
  // another board, or pointing at a board other than the column's linked board, is an extra too (integrity).
  async syncRecord(board, record, options = {}) { return this.syncRecords(board, [record], options); }

  // The same for a batch of records of ONE board, in two round trips whatever the size (D4: no per-record loop): one read of their
  // rows (uniq_link prefix fromRecordId) and one ordered bulkWrite. Rows already right are untouched ($setOnInsert upserts).
  // Repair options (reconcile, C3.1-4): skip(row) → true for a row the cell implies that must be neither created nor deleted (its
  // target is gone, or a pending cleanup job covers it: the job does that work); keep(row) → true for an existing row that must not
  // be deleted (covered by a pending job).
  async syncRecords(board, records, { session, origin = "cell", skip = null, keep = null } = {}) {
    if (!records.length) return { upserted: 0, deleted: 0 };
    const connectKeys = (board.columns || []).filter((c) => c.type === "connect").map((c) => c.key);
    const keyOf = (r) => `${hexOf(r.fromRecordId)}|${r.columnKey}|${hexOf(r.toRecordId)}|${hexOf(r.toBoardId)}`;
    const implied = records.flatMap((record) => this.desired(board, record, origin));
    const skipped = new Set(skip ? implied.filter((r) => skip(r)).map(keyOf) : []);
    const want = skipped.size ? implied.filter((r) => !skipped.has(keyOf(r))) : implied;
    const keys = new Set(want.map(keyOf));
    const have = await this.links.find({ fromRecordId: { $in: records.map((r) => oid(r._id)) } }, { session, projection: { _id: 1, fromRecordId: 1, fromBoardId: 1, columnKey: 1, toBoardId: 1, toRecordId: 1, pairId: 1 } }).toArray();
    const extra = have.filter((r) => !skipped.has(keyOf(r)) && !(keep && keep(r)) && (!connectKeys.includes(r.columnKey) || hexOf(r.fromBoardId) !== hexOf(board._id) || !keys.has(keyOf(r))));
    const present = new Set(have.filter((r) => !extra.includes(r)).map((r) => `${hexOf(r.fromRecordId)}|${r.columnKey}|${hexOf(r.toRecordId)}|${hexOf(r.toBoardId)}`));
    const missing = want.filter((r) => !present.has(`${hexOf(r.fromRecordId)}|${r.columnKey}|${hexOf(r.toRecordId)}|${hexOf(r.toBoardId)}`));
    // Extras first: a wrong-board row holds the unique key its correct replacement needs.
    const ops = [
      ...(extra.length ? [{ deleteMany: { filter: { _id: { $in: extra.map((r) => r._id) } } } }] : []),
      ...missing.map((r) => ({ updateOne: { filter: { fromRecordId: r.fromRecordId, columnKey: r.columnKey, toRecordId: r.toRecordId }, update: { $setOnInsert: r }, upsert: true } }))
    ];
    if (ops.length) await this.links.bulkWrite(ops, { session, ordered: true });
    return { upserted: missing.length, deleted: extra.length };
  }

  async run(fn) { return this.connection ? this.connection.withTransaction(fn) : fn(undefined); }
  // Every write: a transaction, or nothing (fail closed). Reads / reports may run without one.
  async write(fn) { if (!this.connection) throw noTransactions(); return this.connection.withTransaction(fn); }

  // L1 single writer: in ONE transaction, (1) the host record is read at expectedVersion (404 / 409), (2) the ids are validated
  // (Connect column, unique 24-hex, ≤ 1 single / ≤ 100 multiple, no self link), (3) every NEWLY added id is guarded on the linked
  // board (guardRecords: exists there and isn't archived, as a conflicting write), (4) stored ids that no longer exist on the
  // linked board are dropped (tolerant write, reported), (5) the cell ($set + $inc version, matched on version) and (6) its rows.
  // Authorization (host record.editValues + linked board.view) stays with the caller (routes, through the AuthzContext).
  // One cell through the same stageCells / syncRecords steps the record service uses, plus (when an actor is given) its activity
  // entry (IDs only) in the same transaction. → { record, dropped }
  async setLinks(board, recordId, columnKey, ids, expectedVersion, { actor = null } = {}) {
    const column = connectColumn(board, columnKey);
    if (!column) throw failure(400, "VALIDATION_ERROR", "Not a Connect column of this board.");
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !HEX.test(id)) || new Set(ids).size !== ids.length) throw failure(400, "VALIDATION_ERROR", "Links must be a list of distinct record IDs.");
    if (ids.length > (column.multiple ? MAX_PER_CELL : 1)) throw failure(400, "VALIDATION_ERROR", column.multiple ? "Too many linked records." : "This column links only one record.");
    if (ids.includes(hexOf(oid(recordId)))) throw failure(400, "VALIDATION_ERROR", "A record can't link to itself.");
    return this.onBoard(board._id, () => this.write(async (session) => {
      const current = await this.records.findOne({ _id: oid(recordId), boardId: oid(board._id) }, { session, projection: { _id: 1, version: 1, workspaceId: 1, [CONVERSION_RUN]: 1, [`values.${columnKey}`]: 1 } });
      if (!current) throw failure(404, "NOT_FOUND", "The record no longer exists.");
      // R5 rule, naming this column: a person's change since expectedVersion (or a conversion of this column) → 409.
      if (!versionAccepts(current, expectedVersion, [columnKey])) throw failure(409, "CONFLICT", "The record was changed by someone else.");
      const values = { [columnKey]: [...ids] };
      await this.stageCells({ ...board, columns: [column] }, [{ recordId, values, current: current.values || {} }], { session });
      const value = values[columnKey];
      await this.step("before-write");
      const now = this.now();
      // Pinned to the version read above (the staged cell is based on it): any write since → 409 below.
      const after = await this.records.findOneAndUpdate({ _id: oid(recordId), boardId: oid(board._id), version: current.version }, { $set: { [`values.${columnKey}`]: value, updatedAt: now }, $inc: { version: 1 } }, { session, returnDocument: "after" });
      const doc = after && after.value !== undefined && !after._id ? after.value : after; // driver 5/6 shapes
      if (!doc) throw failure(409, "CONFLICT", "The record was changed by someone else.");
      await this.syncRecord(board, doc, { session });
      const before = idsIn(current.values?.[columnKey]);
      if (actor && JSON.stringify(before) !== JSON.stringify(value)) await this.activities.insertOne(linkEntry({ workspaceId: board.workspaceId ?? current.workspaceId, boardId: board._id, recordId, actor, changes: [{ field: `values.${columnKey}`, from: before, to: value }], now }), { session });
      return { record: doc, dropped: ids.length - value.length };
    }));
  }

  // C3.2 prototype (NOT reachable from any route; two-way stays off): a two-way pair. Both cells, both rows (one per direction,
  // same pairId; origin reciprocal on the far side) and one activity entry per side (IDs only) in ONE transaction; any failure
  // writes nothing (never silently one-way). a / b: { board, recordId, columnKey }.
  //   authz (required, fail closed): { canEditValues(board) → boolean } from the caller's AuthzContext — two-way needs
  //     record.editValues on BOTH boards (doc 25 §5, X3); missing or false → 403 and nothing is read or written.
  //   actor: { userId, displayName } for the activity entries.
  // Checks: each column is a Connect column linking the other board; no self link; both records guarded (exist on their board,
  // not archived: guardRecords); single columns already holding another link → 400; ≤ 100 per cell; an existing link → 409.
  async linkPair(a, b, { authz, actor } = {}) {
    if (!authz || typeof authz.canEditValues !== "function" || !authz.canEditValues(a.board) || !authz.canEditValues(b.board)) throw failure(403, "FORBIDDEN", "Two-way links need edit rights on both boards.");
    const ca = connectColumn(a.board, a.columnKey), cb = connectColumn(b.board, b.columnKey);
    if (!ca || !cb || String(ca.link.boardId) !== hexOf(b.board._id) || String(cb.link.boardId) !== hexOf(a.board._id)) throw failure(400, "VALIDATION_ERROR", "Each column must be a Connect column linking the other board.");
    if (hexOf(oid(a.recordId)) === hexOf(oid(b.recordId))) throw failure(400, "VALIDATION_ERROR", "A record can't link to itself.");
    const pairId = new ObjectId();
    return this.write(async (session) => {
      for (const side of [a, b]) { const g = await guardRecords(this.records, side.board._id, [hexOf(oid(side.recordId))], session); if (!g.ok) throw g.missing ? failure(404, "NOT_FOUND", "A record of the pair no longer exists.") : guardError(g); }
      const now = this.now();
      const entries = [];
      for (const [from, to, column] of [[a, b, ca], [b, a, cb]]) {
        const doc = await this.records.findOne({ _id: oid(from.recordId) }, { session, projection: { workspaceId: 1, version: 1, [`values.${from.columnKey}`]: 1 } });
        const cell = idsIn(doc.values?.[from.columnKey]), id = hexOf(oid(to.recordId));
        if (cell.includes(id)) throw failure(409, "CONFLICT", "These records are already linked.");
        if (cell.length >= (column.multiple ? MAX_PER_CELL : 1)) throw failure(400, "VALIDATION_ERROR", column.multiple ? "Too many linked records." : "This column links only one record.");
        await this.records.updateOne({ _id: oid(from.recordId), boardId: oid(from.board._id), version: doc.version }, { $set: { [`values.${from.columnKey}`]: [...cell, id], updatedAt: now }, $inc: { version: 1 } }, { session });
        entries.push({ workspaceId: from.board.workspaceId ?? doc.workspaceId ?? null, boardId: oid(from.board._id), recordId: oid(from.recordId), actorUserId: actor?.userId ?? null, actorName: actor?.displayName ?? null, action: "record.updated", entityType: "record", entityId: oid(from.recordId), changes: [{ field: `values.${from.columnKey}`, from: cell, to: [...cell, id] }], summary: "", createdAt: now, loggedAt: now });
      }
      try {
        await this.links.insertMany([
          { v: 1, fromBoardId: oid(a.board._id), fromRecordId: oid(a.recordId), columnKey: a.columnKey, toBoardId: oid(b.board._id), toRecordId: oid(b.recordId), pairId, origin: "cell", createdAt: now },
          { v: 1, fromBoardId: oid(b.board._id), fromRecordId: oid(b.recordId), columnKey: b.columnKey, toBoardId: oid(a.board._id), toRecordId: oid(a.recordId), pairId, origin: "reciprocal", createdAt: now }
        ], { session });
      } catch (error) { if (error?.code === 11000) throw failure(409, "CONFLICT", "These records are already linked."); throw error; }
      await this.activities.insertMany(entries, { session });
      return pairId;
    });
  }

  // Removes a pair, scoped to the board it is asked from (boardId must be one side of the pair, else 404 — a pairId alone never
  // reaches another board's records), with the same authz rule and activity as linkPair. Each $pull is filtered by the row's
  // own board. → number of rows removed.
  async unpair(pairId, { boardId, authz, actor, boards } = {}) {
    if (!authz || typeof authz.canEditValues !== "function") throw failure(403, "FORBIDDEN", "Two-way links need edit rights on both boards.");
    if (!boardId || !HEX.test(hexOf(oid(boardId)))) throw failure(404, "NOT_FOUND", "Link not found.");
    return this.write(async (session) => {
      const rows = await this.links.find({ pairId: oid(pairId) }, { session }).toArray();
      if (!rows.some((r) => hexOf(r.fromBoardId) === hexOf(oid(boardId)))) throw failure(404, "NOT_FOUND", "Link not found.");
      const sides = rows.map((r) => boards?.get?.(hexOf(r.fromBoardId)) || { _id: r.fromBoardId });
      if (!sides.every((s) => authz.canEditValues(s))) throw failure(403, "FORBIDDEN", "Two-way links need edit rights on both boards.");
      const now = this.now(), entries = [];
      for (const r of rows) {
        const before = await this.records.findOneAndUpdate({ _id: r.fromRecordId, boardId: r.fromBoardId }, { $pull: { [`values.${r.columnKey}`]: hexOf(r.toRecordId) }, $inc: { version: 1 }, $set: { updatedAt: now } }, { session, returnDocument: "before", projection: { workspaceId: 1, [`values.${r.columnKey}`]: 1 } });
        const doc = before && before.value !== undefined && !before._id ? before.value : before;
        if (!doc) continue; // record already gone: its row goes below
        const cell = idsIn(doc.values?.[r.columnKey]);
        entries.push({ workspaceId: doc.workspaceId ?? null, boardId: r.fromBoardId, recordId: r.fromRecordId, actorUserId: actor?.userId ?? null, actorName: actor?.displayName ?? null, action: "record.updated", entityType: "record", entityId: r.fromRecordId, changes: [{ field: `values.${r.columnKey}`, from: cell, to: cell.filter((x) => x !== hexOf(r.toRecordId)) }], summary: "", createdAt: now, loggedAt: now });
      }
      await this.links.deleteMany({ pairId: oid(pairId) }, { session });
      if (entries.length) await this.activities.insertMany(entries, { session });
      return rows.length;
    });
  }

  // The pending cleanup work (active jobs: records, boards, Connect columns), so reconcile reports what a job will still do as
  // `pending` (not drift) and never repairs it. Bounded (active jobs are few; ≥ 1,000 is itself a System Health warning).
  async activeCoverage() {
    const jobs = await this.cleanups.find({ phase: { $in: [...LC.ACTIVE_PHASES] } }, { projection: { kind: 1, subject: 1 }, limit: 1000 }).toArray().catch(() => []);
    const cover = { records: new Set(), boards: new Set(), columns: new Set(), jobs: jobs.length };
    for (const j of jobs) {
      if (j.kind === "records") for (const id of j.subject?.recordIds || []) cover.records.add(hexOf(id));
      else if (j.kind === "board" && j.subject?.boardId) cover.boards.add(hexOf(j.subject.boardId));
      else if (j.kind === "column" && j.subject?.boardId) cover.columns.add(`${hexOf(j.subject.boardId)}|${j.subject.columnKey}`);
    }
    cover.covers = (r) => cover.records.has(hexOf(r.toRecordId)) || cover.records.has(hexOf(r.fromRecordId)) || cover.boards.has(hexOf(r.toBoardId)) || cover.boards.has(hexOf(r.fromBoardId)) || cover.columns.has(`${hexOf(r.fromBoardId)}|${r.columnKey}`);
    return cover;
  }

  // Which linked records still exist ("board|id" set), one indexed read per linked board.
  async liveTargets(rows, session) {
    const byBoard = new Map();
    for (const r of rows) { const b = hexOf(r.toBoardId); if (!byBoard.has(b)) byBoard.set(b, new Set()); byBoard.get(b).add(hexOf(r.toRecordId)); }
    const alive = new Set();
    for (const [b, ids] of byBoard) for (const d of await this.records.find({ _id: { $in: [...ids].map(oid) }, boardId: oid(b) }, { session, projection: { _id: 1 } }).toArray()) alive.add(`${b}|${hexOf(d._id)}`);
    return alive;
  }

  // Reconciliation (report by default): streams the board's records in batches and diffs their cells against their rows (key
  // fromRecord | column | toRecord | toBoard, so a row pointing at the wrong board counts as extra + missing).
  // apply (finding 2): only records with a difference are repaired, each in its OWN transaction that re-reads the record and
  // then does a compare-and-set on it ({ _id, boardId, version: <just read> } → $inc linkGuard). Any concurrent write to that
  // record (setLinks, an ordinary edit, a cascade) is a write to the same document: it either committed before this read (the
  // repair uses the newer cell) or conflicts (WriteConflict → withTransaction retries with a fresh read) or waits for this commit
  // and then applies its own rows after it. Reconcile never writes a cell — only rows — so it can never overwrite an employee's
  // edit, and it can never write rows from a cell value that has since changed. apply without transactions refuses (503).
  // C3.1-4 (doc 25 §19.6): a link a pending cleanup job covers is `pending` (reported, never repaired: cells change only through the
  // job); a cell ID whose record no longer exists is `dangling` (I3: its row still exists) or `dead` (I4: no row) — never missing,
  // and repair never creates a row to it (D1); rows of a retired Connect column are `retired` (I5), rows whose source record is gone
  // `orphans` (I2) — both also counted in `extra` as before. Those keys appear only when non-zero.
  // pauseMS: a pause between batches (the CLI paces production runs). collect: also return danglingTargets (Map board → Set of IDs,
  // for --resume; never printed). → counts only (no IDs, no values).
  // repairCells (with apply; I4 repair, CLI --apply --repair-cells, approval A3 per production run): every record holding `dead` IDs
  // gets them pulled from its cell by repairDeadCells (compare-and-set, see there). → also repairedCells / repairConflicts when non-zero.
  async reconcile(board, { apply = false, pauseMS = 0, collect = false, repairCells = false, actor = REPAIR_ACTOR } = {}) {
    if (apply && !this.connection) throw noTransactions();
    if (repairCells && !apply) throw new Error("repairCells needs apply");
    const report = { scanned: 0, missing: 0, extra: 0, applied: apply };
    const more = { pending: 0, dangling: 0, dead: 0, retired: 0, orphans: 0, repairedCells: 0, repairConflicts: 0 };
    const danglingTargets = new Map();
    const cover = await this.activeCoverage();
    const liveKeys = new Set(connectColumns(board).map((c) => c.key));
    const connectKeys = (board.columns || []).filter((c) => c.type === "connect").map((c) => c.key);
    const fields = Object.fromEntries([["_id", 1], ["version", 1], ...connectKeys.map((k) => [`values.${k}`, 1])]);
    const keyOf = (r) => `${hexOf(r.fromRecordId)}|${r.columnKey}|${hexOf(r.toRecordId)}|${hexOf(r.toBoardId)}`;
    let after = null;
    for (;;) {
      const page = await this.records.find({ boardId: oid(board._id), ...(after ? { _id: { $gt: after } } : {}) }, { sort: { _id: 1 }, limit: BOUNDS.reconcileBatch, projection: fields }).toArray();
      if (!page.length) break;
      after = page.at(-1)._id;
      report.scanned += page.length;
      const ids = page.map((r) => r._id);
      const rows = await this.links.find({ fromRecordId: { $in: ids } }, { projection: { fromRecordId: 1, fromBoardId: 1, columnKey: 1, toRecordId: 1, toBoardId: 1 } }).toArray();
      const mine = rows.filter((r) => hexOf(r.fromBoardId) === hexOf(board._id)), foreign = rows.filter((r) => hexOf(r.fromBoardId) !== hexOf(board._id));
      const have = new Set(mine.map(keyOf));
      const implied = page.flatMap((r) => this.desired(board, r));
      const alive = await this.liveTargets(implied);
      const want = new Set(), drifted = new Set(), deadIn = new Set();
      for (const w of implied) {
        const k = keyOf(w);
        want.add(k);
        if (cover.covers(w)) { more.pending += 1; continue; }
        if (!alive.has(`${hexOf(w.toBoardId)}|${hexOf(w.toRecordId)}`)) {
          if (have.has(k)) { more.dangling += 1; if (collect) { const b = hexOf(w.toBoardId); if (!danglingTargets.has(b)) danglingTargets.set(b, new Set()); danglingTargets.get(b).add(hexOf(w.toRecordId)); } }
          else { more.dead += 1; deadIn.add(hexOf(w.fromRecordId)); }
          continue;
        }
        if (!have.has(k)) { report.missing += 1; drifted.add(hexOf(w.fromRecordId)); }
      }
      for (const h of mine) {
        if (want.has(keyOf(h))) continue;
        if (cover.covers(h)) { more.pending += 1; continue; }
        if (!liveKeys.has(h.columnKey)) more.retired += 1;
        report.extra += 1; drifted.add(hexOf(h.fromRecordId));
      }
      for (const f of foreign) { report.extra += 1; drifted.add(hexOf(f.fromRecordId)); }
      if (apply && drifted.size) for (const id of drifted) await this.repairRecord(board, id, fields, cover);
      if (repairCells) for (const id of deadIn) {
        const r = await this.repairDeadCells(board, id, fields, cover, { actor });
        if (r.outcome === "conflict") more.repairConflicts += 1; else more.repairedCells += r.cells;
      }
      if (pauseMS) await new Promise((resolve) => setTimeout(resolve, pauseMS));
    }
    // Rows whose source record no longer exists (deleted without the cascade) — unless a pending job removes them. C3.1-3: the
    // PACED scan (scanOrphans: index from_board_column, bounded batches, the same pause), replacing the unpaced $lookup.
    const scan = await this.scanOrphans({ boardId: board._id, apply, pauseMS, checks: "orphans", cover });
    more.pending += scan.pending;
    more.orphans += scan.orphans;
    report.extra += scan.orphans;
    const out = { ...report };
    for (const [k, v] of Object.entries(more)) if (v) out[k] = v;
    if (collect) out.danglingTargets = danglingTargets;
    return out;
  }

  // C3.1-3 PACED orphan / drift scan (doc 25 §19.6 I2; §4: "the orphan $lookup must be paced too"). It pages through recordLinks
  // by the index from_board_column ({ fromBoardId, columnKey, _id }). Per source board (the one asked, or every distinct fromBoardId,
  // so the rows of a deleted board are found too), per column key (distinct), the rows come in _id order, `batch` rows at a time
  // (at most BOUNDS.batch), with pauseMS between batches. Per batch: ONE read of the source records by _id; with checks "all" also
  // ONE read per linked board of the target records (liveTargets) and one board read per source board. Each row is one of:
  //   orphan    its source record no longer exists (I2)                         apply: deleted (re-checked inside the transaction)
  //   foreign   its source record is on another board (I1 drift)                report only (reconcile --apply repairs it)
  //   stale     the source cell no longer holds the link (I1 drift)             report only (reconcile --apply)
  //   retired   no live Connect column with that key on the source board (I5)  report only (--resume queues its job)
  //   dangling  its target record no longer exists (I3)                         report only (--resume)
  //   pending   a pending cleanup job covers it: never drift, never touched
  // checks "orphans": only orphan / pending (what reconcile needs; no cell or target reads). Resumable: after maxBatches it stops and
  // returns cursor { boardId, columnKey, after } (board hex, key, row _id hex or null); pass it back as `from` to continue from
  // there; done is true once every row was visited. Report-only by default; apply needs transactions (503 otherwise). Counts only.
  async scanOrphans({ boardId = null, from = null, batch = BOUNDS.reconcileBatch, pauseMS = 0, maxBatches = Infinity, apply = false, checks = "all", cover = null } = {}) {
    if (apply && !this.connection) throw noTransactions();
    const size = Math.max(1, Math.min(BOUNDS.batch, Math.floor(Number(batch)) || BOUNDS.reconcileBatch));
    const coverage = cover || await this.activeCoverage();
    const out = { scanned: 0, batches: 0, boards: 0, orphans: 0, foreign: 0, stale: 0, retired: 0, dangling: 0, pending: 0, deleted: 0, done: false, cursor: null };
    const start = from?.boardId ? hexOf(oid(from.boardId)) : null;
    const boards = boardId ? [hexOf(oid(boardId))] : (await this.links.distinct("fromBoardId", start ? { fromBoardId: { $gte: oid(start) } } : {})).map(hexOf).sort();
    const pause = () => (pauseMS ? new Promise((resolve) => setTimeout(resolve, pauseMS)) : null);
    for (const b of boards) {
      if (start && b < start) continue;
      out.boards += 1;
      const keys = (await this.links.distinct("columnKey", { fromBoardId: oid(b) })).filter((k) => typeof k === "string").sort();
      const boardDoc = checks === "all" ? await this.db.collection("boards").findOne({ _id: oid(b) }, { projection: { columns: 1 } }) : null;
      for (const k of keys) {
        let after = null;
        if (start === b && typeof from?.columnKey === "string") {
          if (k < from.columnKey) continue;
          if (k === from.columnKey && from.after) after = oid(from.after);
        }
        for (;;) {
          if (out.batches >= maxBatches) { out.cursor = { boardId: b, columnKey: k, after: after ? hexOf(after) : null }; return out; }
          if (out.batches > 0) await pause();
          const rows = await this.links.find({ fromBoardId: oid(b), columnKey: k, ...(after ? { _id: { $gt: after } } : {}) }, { sort: { _id: 1 }, limit: size, hint: "from_board_column", projection: { _id: 1, fromBoardId: 1, fromRecordId: 1, columnKey: 1, toBoardId: 1, toRecordId: 1 } }).toArray();
          if (!rows.length) break;
          out.batches += 1; out.scanned += rows.length; after = rows.at(-1)._id;
          await this.#classifyRows(b, k, rows, boardDoc, coverage, checks, apply, out);
          if (rows.length < size) break;
        }
      }
    }
    out.done = true;
    return out;
  }
  async #classifyRows(b, k, rows, boardDoc, cover, checks, apply, out) {
    const all = checks === "all";
    const srcIds = [...new Set(rows.map((r) => hexOf(r.fromRecordId)))].map(oid);
    const src = new Map((await this.records.find({ _id: { $in: srcIds } }, { projection: all ? { _id: 1, boardId: 1, [`values.${k}`]: 1 } : { _id: 1 } }).toArray()).map((d) => [hexOf(d._id), d]));
    const live = all && boardDoc ? connectColumn(boardDoc, k) : null;
    const alive = all ? await this.liveTargets(rows.filter((r) => src.has(hexOf(r.fromRecordId)))) : null;
    const orphanRows = [];
    // A row is classified first; only a row that would be drift and that a pending job covers counts as `pending` instead (a
    // consistent row is never counted, as in reconcile).
    const kindOf = (r) => {
      const s = src.get(hexOf(r.fromRecordId));
      if (!s) return "orphans";
      if (!all) return null;
      if (hexOf(s.boardId) !== b) return "foreign";
      if (!live) return "retired";
      if (String(live.link.boardId) !== hexOf(r.toBoardId) || !idsIn(s.values?.[k]).includes(hexOf(r.toRecordId))) return "stale";
      return alive.has(`${hexOf(r.toBoardId)}|${hexOf(r.toRecordId)}`) ? null : "dangling";
    };
    for (const r of rows) {
      const kind = kindOf(r);
      if (!kind) continue;
      if (cover.covers(r)) { out.pending += 1; continue; }
      out[kind] += 1;
      if (kind === "orphans") orphanRows.push(r);
    }
    if (!apply || !orphanRows.length) return;
    // Record IDs are never reused, so a missing source record never comes back; re-read in the transaction anyway (fail safe).
    out.deleted += await this.write(async (session) => {
      const back = new Set((await this.records.find({ _id: { $in: orphanRows.map((r) => r.fromRecordId) } }, { session, projection: { _id: 1 } }).toArray()).map((d) => hexOf(d._id)));
      const gone = orphanRows.filter((r) => !back.has(hexOf(r.fromRecordId)));
      if (!gone.length) return 0;
      return (await this.links.deleteMany({ _id: { $in: gone.map((r) => r._id) }, fromBoardId: oid(b) }, { session })).deletedCount;
    });
  }

  // C3.1-5 backlinks reads (index to_record { toRecordId, fromBoardId }). These only READ rows: the caller authorizes every source
  // board through the request's context and checks each row against its source cell (services/related-service.js backlinks); a row
  // is never evidence of access (plan 17 §4.6). inboundBoards: the distinct source boards (≤ the number of boards).
  async inboundBoards(recordId, { maxTimeMS = 5000 } = {}) {
    return (await this.links.distinct("fromBoardId", { toRecordId: oid(recordId) }, { maxTimeMS })).map(hexOf);
  }
  // The rows to a record from the given (visible) source boards only, in source-board order, at most `limit`.
  async inboundRows(recordId, boardIds, { limit, maxTimeMS = 5000 } = {}) {
    if (!boardIds.length) return [];
    return this.links.find({ toRecordId: oid(recordId), fromBoardId: { $in: boardIds.map(oid) } }, { sort: { fromBoardId: 1 }, limit, hint: "to_record", projection: { _id: 0, fromBoardId: 1, fromRecordId: 1, columnKey: 1, toBoardId: 1 }, maxTimeMS }).toArray();
  }

  // One record's rows made equal to its CURRENT cell, under compare-and-set (see reconcile). → "repaired" | "gone" | "conflict".
  // cover (activeCoverage): rows a pending job covers are left to it; a row is never created to a record that no longer exists.
  async repairRecord(board, recordId, fields, cover = null) {
    return this.write(async (session) => {
      const fresh = await this.records.findOne({ _id: oid(recordId), boardId: oid(board._id) }, { session, projection: fields });
      if (!fresh) { if (!cover?.records.has(hexOf(oid(recordId)))) await this.links.deleteMany({ fromRecordId: oid(recordId), fromBoardId: oid(board._id) }, { session }); return "gone"; }
      await this.step("repair-after-read");
      const cas = await this.records.updateOne({ _id: fresh._id, boardId: oid(board._id), version: fresh.version ?? null }, { $inc: { linkGuard: 1 } }, { session });
      if (cas.matchedCount !== 1) return "conflict"; // changed since the read: the writer that changed it keeps its own rows
      const alive = await this.liveTargets(this.desired(board, fresh), session);
      const covered = (r) => Boolean(cover?.covers(r));
      await this.syncRecord(board, fresh, { session, origin: "rebuild", skip: (r) => covered(r) || !alive.has(`${hexOf(r.toBoardId)}|${hexOf(r.toRecordId)}`), keep: covered });
      return "repaired";
    });
  }

  // I4 repair (doc 25 §19.6): pulls the DEAD IDs out of one record's Connect cells — IDs whose record no longer exists on the column's
  // linked board AND that have no row (pre-C3.1 data, or a cleanup that ran before the index existed). In ONE transaction:
  //   (1) re-read the record (its current cell and version), (2) recompute which of its IDs are dead NOW, in the session (record IDs are
  //   server-generated and never reused, so a dead ID never comes back), leaving out every ID a pending cleanup job covers (`pending`:
  //   the job does that work) and every ID that still has a row (I3 `dangling`: --resume queues its job), (3) a compare-and-set pull
  //   ({ _id, boardId, version: <just read>, "values.<k>": { $in: dead } } → $pull only those IDs + $inc version) and (4) one
  //   record.updated activity entry, IDs only (actor "Link repair", summary "Linked record deleted"), like a cleanup pull.
  // A concurrent employee edit either committed before the read (the repair uses the newer cell) or is a write to the same document
  // (WriteConflict → withTransaction re-runs on a fresh read) — or, outside a transaction, it bumps the version first and the CAS
  // matches nothing: "conflict", the edit is kept untouched and the next run repairs. Only dead IDs are ever removed; nothing is added.
  // → { outcome: "repaired" | "clean" | "gone" | "conflict", cells: number of (record, column) cells changed }
  async repairDeadCells(board, recordId, fields, cover = null, { actor = REPAIR_ACTOR } = {}) {
    return this.onBoard(board._id, () => this.write(async (session) => {
      const fresh = await this.records.findOne({ _id: oid(recordId), boardId: oid(board._id) }, { session, projection: fields });
      if (!fresh) return { outcome: "gone", cells: 0 };
      await this.step("repair-cells-after-read");
      const implied = this.desired(board, fresh);
      if (!implied.length) return { outcome: "clean", cells: 0 };
      const alive = await this.liveTargets(implied, session);
      const rows = new Set((await this.links.find({ fromRecordId: fresh._id }, { session, projection: { columnKey: 1, toRecordId: 1 } }).toArray()).map((r) => `${r.columnKey}|${hexOf(r.toRecordId)}`));
      const dead = new Map(); // column key → Set(ids)
      for (const r of implied) {
        if (alive.has(`${hexOf(r.toBoardId)}|${hexOf(r.toRecordId)}`) || cover?.covers(r) || rows.has(`${r.columnKey}|${hexOf(r.toRecordId)}`)) continue;
        if (!dead.has(r.columnKey)) dead.set(r.columnKey, new Set());
        dead.get(r.columnKey).add(hexOf(r.toRecordId));
      }
      if (!dead.size) return { outcome: "clean", cells: 0 };
      const keys = [...dead.keys()].sort(), now = this.now();
      const cas = await this.records.updateOne(
        { _id: fresh._id, boardId: oid(board._id), version: fresh.version ?? null, $or: keys.map((k) => ({ [`values.${k}`]: { $in: [...dead.get(k)] } })) },
        connectOnlyUpdate({ $pull: Object.fromEntries(keys.map((k) => [`values.${k}`, { $in: [...dead.get(k)] }])), $inc: { version: 1 }, $set: { updatedAt: now } }, keys),
        { session });
      if (cas.matchedCount !== 1) return { outcome: "conflict", cells: 0 };
      const changes = keys.map((k) => { const cell = idsIn(fresh.values?.[k]); return { field: `values.${k}`, from: cell, to: cell.filter((x) => !dead.get(k).has(x)) }; });
      await this.activities.insertOne(linkEntry({ workspaceId: board.workspaceId ?? null, boardId: board._id, recordId: fresh._id, actor, changes, summary: "Linked record deleted", now }), { session });
      return { outcome: "repaired", cells: keys.length };
    }));
  }

  // ---- Deletion cleanup (doc 25 §19, C3.1-4). Every path goes through cleanupDeleted / onBoardDeleted / onColumnDeleted, inside
  // the deleting transaction: at most limits.immediate link operations there (all-or-job), otherwise ONE durable job
  // (relations/link-cleanup.js) inserted in the same transaction — a committed delete always has its job, a rolled-back one never.

  // Pulls the rows' target IDs out of their source cells (rows: { fromRecordId, fromBoardId, columnKey, toRecordId }), inside the
  // caller's transaction. Doc 25 §19.2:
  //   D2 each pull is filtered by the IDs ("values.<k>": { $in }), so a repeat matches nothing and bumps no version;
  //   D3 every source record changed gets ONE record.updated entry on its own board (IDs only, actor = the deleter, a fixed summary);
  //   D4 rows are grouped by source record: one read of those records and ONE unordered bulkWrite per source board (ascending board
  //      _id, each through the G4 gate) with one update per record ($pull on every affected key, one $inc), never a per-row loop.
  // A row naming another board than its source record's is never used to edit a cell. The rows themselves are the caller's.
  // → { cells: pulled (record, key) pairs, activity: entries, pulledByBoard: Map(source board hex → IDs pulled) }
  async pullRows(rows, session, { actor = null, summary = "Linked record deleted" } = {}) {
    const out = { cells: 0, activity: 0, pulledByBoard: new Map() };
    if (!rows.length) return out;
    const bySource = new Map(); // fromRecordId hex → { boardId, keys: Map(key → Set(target hex)) }
    for (const r of rows) {
      const k = hexOf(r.fromRecordId);
      const s = bySource.get(k) || { boardId: r.fromBoardId, keys: new Map() };
      if (!s.keys.has(r.columnKey)) s.keys.set(r.columnKey, new Set());
      s.keys.get(r.columnKey).add(hexOf(r.toRecordId));
      bySource.set(k, s);
    }
    const fields = { _id: 1, boardId: 1, workspaceId: 1 };
    for (const s of bySource.values()) for (const key of s.keys.keys()) fields[`values.${key}`] = 1;
    const sources = await this.records.find({ _id: { $in: [...bySource.keys()].map(oid) } }, { session, projection: fields }).toArray();
    const now = this.now(), perBoard = new Map(), entries = [];
    for (const doc of sources) {
      const s = bySource.get(hexOf(doc._id));
      if (!s || hexOf(doc.boardId) !== hexOf(s.boardId)) continue;
      const hits = [], changes = [];
      for (const key of [...s.keys.keys()].sort()) {
        const ids = s.keys.get(key), cell = Array.isArray(doc.values?.[key]) ? doc.values[key] : [];
        const hit = [...new Set(cell.filter((x) => ids.has(x)))];
        if (!hit.length) continue; // already pulled (D2)
        hits.push([key, hit]);
        changes.push({ field: `values.${key}`, from: cell, to: cell.filter((x) => !ids.has(x)) });
      }
      if (!hits.length) continue;
      const b = hexOf(doc.boardId);
      if (!perBoard.has(b)) perBoard.set(b, []);
      // G-1: through R4's door for Connect-only writes (write-guard connectOnlyUpdate): only these Connect keys, version, updatedAt.
      perBoard.get(b).push({ updateOne: { filter: { _id: doc._id, boardId: doc.boardId, $or: hits.map(([k, hit]) => ({ [`values.${k}`]: { $in: hit } })) }, update: connectOnlyUpdate({ $pull: Object.fromEntries(hits.map(([k, hit]) => [`values.${k}`, { $in: hit }])), $inc: { version: 1 }, $set: { updatedAt: now } }, hits.map(([k]) => k)) } });
      out.cells += hits.length;
      out.pulledByBoard.set(b, (out.pulledByBoard.get(b) || 0) + hits.reduce((n, [, hit]) => n + hit.length, 0));
      entries.push(linkEntry({ workspaceId: doc.workspaceId, boardId: doc.boardId, recordId: doc._id, actor, changes, summary, now }));
    }
    for (const b of [...perBoard.keys()].sort()) await this.onBoard(b, () => this.records.bulkWrite(perBoard.get(b), { session, ordered: false }));
    if (entries.length) await this.activities.insertMany(entries, { session });
    out.activity = entries.length;
    return out;
  }

  // Queues a job inside the caller's session (none while the job collection isn't ready: the delete still succeeds; --verify /
  // --resume find what is left). → the job, or null.
  async queue(kind, subject, key, session, actor) {
    if (!this.jobsReady()) return null;
    return LC.queueJob(this.cleanups, LC.newJob(kind, subject, key, actor, this.now()), session);
  }
  async queueRecords(boardId, ids, session, actor) {
    let board = boardId ? oid(boardId) : null;
    if (!board) board = (await this.links.findOne({ toRecordId: { $in: ids } }, { session, projection: { toBoardId: 1 } }))?.toBoardId || null;
    if (!board) return null; // nothing links to these records (and no board known): nothing to clean
    let first = null;
    for (let i = 0; i < ids.length; i += this.limits.maxRecordIds) {
      const job = await this.queue("records", { boardId: board, recordIds: ids.slice(i, i + this.limits.maxRecordIds) }, LC.jobKey.records(), session, actor);
      first ??= job;
    }
    return first;
  }

  // Records deleted IN THE CALLER'S TRANSACTION (session required): their own rows go and every link TO them is pulled from the
  // source cells (+ rows, + one activity entry per changed record), all in this transaction when the total ≤ limits.immediate;
  // otherwise NONE of it here and one `records` job instead (all-or-job: the outcome never depends on where a limit cut a list).
  // Not ready → the job when the job collection is ready; otherwise inline when it fits, else 503 (see ready()).
  // → { own, pulled, more, job, pulledByBoard }
  // summary: the fixed text of the source records' activity entries ("Linked record deleted"; a move: "Linked record moved").
  async cleanupDeleted(boardId, ids, session, { actor = null, summary = "Linked record deleted" } = {}) {
    const oids = [...new Set(ids.map((x) => hexOf(oid(x))))].map(oid);
    const none = { own: 0, pulled: 0, more: false, job: null, pulledByBoard: new Map() };
    if (!oids.length) return none;
    if (!this.ready() && this.jobsReady()) return { ...none, more: true, job: await this.queueRecords(boardId, oids, session, actor) };
    const limit = this.limits.immediate;
    const inbound = await this.links.find({ toRecordId: { $in: oids } }, { session, limit: limit + 1, projection: { _id: 1, fromRecordId: 1, fromBoardId: 1, columnKey: 1, toRecordId: 1, toBoardId: 1 } }).toArray();
    const ownCount = inbound.length > limit ? 0 : await this.links.countDocuments({ fromRecordId: { $in: oids } }, { session, limit: limit + 1 - inbound.length });
    if (inbound.length + ownCount > limit && !this.jobsReady()) throw cleanupUnavailable();
    if (inbound.length + ownCount > limit) return { ...none, more: true, job: await this.queueRecords(boardId || inbound[0]?.toBoardId, oids, session, actor) };
    const own = ownCount ? (await this.links.deleteMany({ fromRecordId: { $in: oids } }, { session })).deletedCount : 0;
    const pulled = await this.pullRows(inbound, session, { actor, summary });
    if (inbound.length) await this.links.deleteMany({ _id: { $in: inbound.map((r) => r._id) } }, { session });
    return { own, pulled: inbound.length, more: false, job: null, pulledByBoard: pulled.pulledByBoard };
  }
  // The monday rollback's name for it (records of one board already deleted in its session).
  async cleanupInbound(boardId, ids, session, options = {}) { return this.cleanupDeleted(boardId, ids, session, options); }

  // Record deleted (already, by the caller): its own rows go; links TO it are pulled from the source cells and their rows go, in
  // one transaction (all-or-job as cleanupDeleted). actor: { userId, displayName } of the person deleting.
  async onRecordDeleted(recordId, { actor = null } = {}) { return this.write((session) => this.cascade(recordId, session, { actor })); }

  // The record delete AND its cleanup in ONE transaction (DELETE /records/:id): a link save racing it either commits first (the
  // cleanup, reading after it, pulls it) or loses the guard write (refused). boardId scopes it. session: run inside the caller's
  // transaction (the caller adds its own record.deleted entry there). → { own, pulled, more } (+ job when one was queued)
  async deleteRecord(boardId, recordId, { expectedVersion, actor = null, session = null } = {}) {
    const run = async (s) => {
      // R5 rule for a delete (it names no column: conversion-only changes since expectedVersion are accepted), as deleteVersioned.
      const res = await this.records.deleteOne({ _id: oid(recordId), boardId: oid(boardId), ...(expectedVersion === undefined ? {} : versionClause(expectedVersion)) }, { session: s });
      if (res.deletedCount !== 1) throw failure(404, "NOT_FOUND", "The record no longer exists or was changed.");
      const r = await this.cleanupDeleted(boardId, [recordId], s, { actor });
      const out = { own: r.own, pulled: r.pulled, more: r.more, ...(r.job ? { job: r.job } : {}) };
      Object.defineProperty(out, "pulledByBoard", { value: r.pulledByBoard, enumerable: false }); // for the route count (never serialized)
      return out;
    };
    return session ? run(session) : this.onDeletion(boardId, [recordId], () => this.write(run));
  }

  // Many records of ONE board deleted with their cleanup in one transaction (bulk delete, group delete with records, the originals
  // of a move, import removal, D8). IDs not on the board (already deleted) are skipped. guard: extra filter fields every deleted
  // record must match (import / monday: { version: 1, ... }); versions: Map(id hex → expectedVersion) (bulk delete: a record
  // changed meanwhile is not deleted; the caller compares `deleted`) under R5's rule (conversion-only changes since are accepted);
  // pinned: Map(id hex → exact version) for a caller whose data was read at that version (the originals of a move: their copies
  // were built from that read, so ANY write since, a conversion's included, must refuse). session: inside the caller's transaction.
  // → { deleted, deletedIds, pulled, job, pulledByBoard }
  async deleteRecords(boardId, ids, { actor = null, session = null, guard = null, versions = null, pinned = null, summary = undefined } = {}) {
    if (versions && pinned) throw new TypeError("deleteRecords takes versions or pinned, not both.");
    const run = async (s) => {
      const want = [...new Set((ids || []).map((x) => hexOf(oid(x))))].map(oid);
      const empty = { deleted: 0, deletedIds: [], pulled: 0, job: null, pulledByBoard: new Map() };
      if (!want.length) return empty;
      const scope = { boardId: oid(boardId), ...(guard || {}) };
      const found = await this.records.find({ _id: { $in: want }, ...scope }, { session: s, projection: { _id: 1, version: 1, [CONVERSION_RUN]: 1 } }).toArray();
      const doomed = versions ? found.filter((d) => versions.has(hexOf(d._id)) && versionAccepts(d, versions.get(hexOf(d._id)), []))
        : pinned ? found.filter((d) => pinned.get(hexOf(d._id)) === d.version) : found;
      if (!doomed.length) return empty;
      // Each delete matched on the version just read in this transaction.
      const res = versions || pinned
        ? await this.records.bulkWrite(doomed.map((d) => ({ deleteOne: { filter: { _id: d._id, ...scope, version: d.version } } })), { session: s, ordered: false })
        : await this.records.deleteMany({ _id: { $in: doomed.map((d) => d._id) }, ...scope }, { session: s });
      const deletedIds = doomed.map((d) => d._id);
      const r = await this.cleanupDeleted(boardId, deletedIds, s, { actor, ...(summary ? { summary } : {}) });
      return { deleted: res.deletedCount, deletedIds, pulled: r.pulled, job: r.job, pulledByBoard: r.pulledByBoard };
    };
    return session ? run(session) : this.onDeletion(boardId, ids || [], () => this.write(run));
  }

  // Inside the caller's transaction (legacy shape of the prototype, used by onRecordDeleted): cleanupDeleted for one record.
  // → { own, pulled, more }
  async cascade(recordId, session, { actor = null } = {}) {
    const r = await this.cleanupDeleted(null, [recordId], session, { actor });
    return { own: r.own, pulled: r.pulled, more: r.more };
  }

  // Board deleted (path 4 / 5 / import remove-board; D1, D5): ONE `board` job, inserted in the caller's transaction (session) or in
  // its own: inbound (pull the board's record IDs from source cells on other boards + rows) → outbound (the board's own rows; the
  // cells went with the records) → final (inbound once more) → done. Idempotent per board. → the job (null: job collection not ready)
  async onBoardDeleted(boardId, { session = null, actor = null } = {}) {
    const run = async (s) => {
      if (!this.jobsReady()) { // M-6: no job possible → proceed only when nothing links to or from the board
        const any = await this.links.findOne({ $or: [{ toBoardId: oid(boardId) }, { fromBoardId: oid(boardId) }] }, { session: s, projection: { _id: 1 } });
        if (any) throw cleanupUnavailable();
        return null;
      }
      return this.queue("board", { boardId: oid(boardId) }, LC.jobKey.board(boardId), s, actor);
    };
    return session ? run(session) : this.write(run);
  }

  // Connect column deleted (path 6). With session (board-schema-service.deleteColumn, whose transaction $unsets the cells): its rows
  // go in that transaction when ≤ limits.immediate, else ONE `column` job (rows, then a final cell pass for D6). → { rows, job }
  // Without a session (maintenance): the rows only, paced by from_board_column (the cells must already be gone). → number of rows
  async onColumnDeleted(boardId, columnKey, { session = null, actor = null } = {}) {
    if (session) {
      const filter = { fromBoardId: oid(boardId), columnKey };
      const queueIt = async () => ({ rows: 0, job: await this.queue("column", { boardId: oid(boardId), columnKey }, LC.jobKey.column(boardId, columnKey), session, actor) });
      if (!this.ready() && this.jobsReady()) return queueIt();
      const n = await this.links.countDocuments(filter, { session, limit: this.limits.immediate + 1 });
      if (n > this.limits.immediate && !this.jobsReady()) throw cleanupUnavailable(); // M-6
      if (n > this.limits.immediate) return queueIt();
      return { rows: n ? (await this.links.deleteMany(filter, { session })).deletedCount : 0, job: null };
    }
    let n = 0;
    for (;;) {
      const batch = await this.links.find({ fromBoardId: oid(boardId), columnKey }, { sort: { fromBoardId: 1, columnKey: 1, _id: 1 }, limit: BOUNDS.batch, projection: { _id: 1 } }).toArray();
      if (!batch.length) break;
      n += (await this.links.deleteMany({ _id: { $in: batch.map((r) => r._id) } })).deletedCount;
    }
    return n;
  }

  // D6: whether a Connect column's cleanup job still runs (re-adding the retired key is refused 409 CLEANUP_PENDING meanwhile).
  async columnCleanupPending(boardId, columnKey, session = null) {
    return Boolean(await this.cleanups.findOne({ key: LC.jobKey.column(boardId, columnKey), phase: { $in: [...LC.ACTIVE_PHASES] } }, { session, projection: { _id: 1 } }));
  }

  // The cleanup worker (relations/link-cleanup.js): runCleanups({ until: "idle" }) → { jobs, batches, waiting }.
  async runCleanups(options = {}) { return LC.runCleanups(this, options); }

  // Background worker (server.js, only while Connect is on): one pass every intervalMS (unref'd), one job at a time per instance,
  // stopped between batches by stopCleanupWorker (SIGTERM). A failing pass is logged by error class only.
  startCleanupWorker({ intervalMS = 5000, logger = console } = {}) {
    if (this.worker) return;
    const w = { stopping: false, timer: null, running: null };
    this.worker = w;
    const tick = async () => {
      w.timer = null;
      if (w.stopping) return;
      w.running = this.runCleanups({ until: "idle", stop: () => w.stopping }).catch((error) => logger.warn?.(`[connect-cleanup] pass failed: ${LC.errorClass(error)}`));
      await w.running;
      w.running = null;
      if (!w.stopping) { w.timer = setTimeout(tick, intervalMS); w.timer.unref?.(); }
    };
    w.timer = setTimeout(tick, Math.min(intervalMS, 1000));
    w.timer.unref?.();
  }
  async stopCleanupWorker() {
    const w = this.worker;
    if (!w) return;
    w.stopping = true;
    if (w.timer) clearTimeout(w.timer);
    await w.running?.catch(() => {});
    this.worker = null;
  }

  // System Health (doc 25 §21): counts only, cached 30 s in process; never board / record / column IDs, names, values or actors.
  async healthSummary() {
    const t = Date.now();
    if (this.healthCache && t - this.healthCache.at < LC.CLEANUP_TUNING.healthCacheMS) return this.healthCache.value;
    // + load (§22.2 back-pressure: state, window p95s, retry / failure counts, pauses by reason; administrators only, no identifiers).
    const value = { ...(await LC.cleanupHealth(this.db, { now: this.now(), limits: this.limits, ready: { ok: this.ready() }, linksCollection: this.links })), load: this.load.summary() };
    this.healthCache = { at: t, value };
    return value;
  }
}

module.exports = { COLLECTION, linkEntry, VALIDATOR, VALIDATION, INDEXES, BOUNDS, DIRECT_GATE, REPAIR_ACTOR, sameDefinition: same, archivedAmong, archivedLinkError, checkRecordLinks, ensureRecordLinks, checkConnectStorage, RecordLinkStatus, RecordLinkService };
