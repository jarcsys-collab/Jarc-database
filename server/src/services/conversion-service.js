// Column conversion service (G4): who may convert, the HTTP-facing operations over the engine (conversion/engine.js), the
// start-up self-check, startup recovery and the in-process worker. Routes: routes/conversions.js. Spec:
// JARC-Column-System-Plan/18-G4-INTEGRATION-AND-DATABASE-SPEC.md.
//
// Who may start, cancel, resume and undo a conversion (interim rule, owner-approved; previews need the same right):
//   (a) a JARC system administrator (JARC.Admin app role) whose admin claim is FRESH: P4-0's admin re-auth rule
//       (auth/session.js adminFreshUntil: the session's sign-in + ENTRA_ADMIN_REAUTH_MINUTES, default 60), passed by the
//       routes as actor.adminFreshUntil; or
//   (b) a person with an actual WORKSPACE_ADMIN membership row in the board's workspace (under ACCOUNT_MANAGEMENT=enforced,
//       capped by their account role like every membership: Access.effective).
//   Open access (ACCESS_POLICY=development_shared, JARC_BETA_OPEN_EDITING: "everyone is admin") does NOT qualify: it is never
//   a membership row and never the JARC.Admin claim. AUTH_MODE=dev: the local development actor (never in production).
//   While a job runs, the engine re-checks the person who started (or last resumed) it before every step with stillAllowed():
//   an active user who still has that membership row, or a live session carrying JARC.Admin. Lost → paused ACTOR_LOST.
// Anyone who can view the board sees a conversion's progress (counts, masked examples, record IDs; never values).
//
// Kill switch (JARC_FEATURE_COLUMN_CONVERSION, config/index.js): enabled() is read before every start, resume and step.
// Off: start / resume of a convert job → 503 CONVERSION_DISABLED; running convert jobs pause between batches (state paused,
// SWITCHED_OFF, lock held); cancel, undo (and its job), backup resolution, lock repair and backup retention keep working.
//
// Board list (JARC_COLUMN_CONVERSION_BOARD_IDS, decision R5-3 A, plan 21 §3 "C1"): the engine (preview / start, and resume of
// a convert job) works only on a listed board while the switch is on; any other board → 503 CONVERSION_DISABLED (plan 21's
// code), checked AFTER the conversion right so a person without it learns nothing about the list, and before any write.
// Empty list = no board (fail closed). The session type-change route uses the engine only on a listed board; on any other
// board it keeps S0-A's synchronous, lossless, ≤ SYNC_LIMITS change exactly as with the switch off (routes/resources.js),
// which never creates or resumes a job and respects column locks. A running convert job whose board is no longer listed
// pauses between two batches (BOARD_NOT_ENABLED, lock held). Cancel, undo, undo preview, backup resolution, progress and
// recovery never consult the list (decision R5-1 A). boardIds null = no list (tests only; createDataLayer always passes
// config's array).
// On again: a paused job stays paused until a person presses Resume (explicit, never automatic).
const { ObjectId } = require("mongodb");
const { ConversionEngine, TERMINAL } = require("../conversion/engine");
const { CONVERSION_COLLECTIONS: CC, verifyConversionCollections } = require("../conversion/collections");
const { MAX_CLOCK_SKEW_MS } = require("../conversion/write-guard");
const BOARDS = require("../db/bootstrap").COLLECTIONS.boards;
const { SYNC_LIMITS } = require("../domain/column-conversion");
const { capWorkspaceRole, accountOf, isActiveSuperAdmin } = require("../auth/accounts");
const { ADMIN_REAUTH_MINUTES } = require("../auth/session");

// The JARC.Admin claim of this request is fresh (P4-0): the session carries the claim, the actor is a system admin in effect
// (enforced accounts: an active Super Admin), and the claim's freshness deadline (actor.adminFreshUntil, from
// auth/session.js adminFreshUntil) is still ahead. Open access never sets these.
function isFreshSystemAdmin(actor, { now = new Date() } = {}) {
  if (!actor || actor.kind !== "entra" || actor.hasAdminAppRole !== true || actor.isSystemAdmin !== true) return false;
  return actor.adminFreshUntil instanceof Date && actor.adminFreshUntil.getTime() > now.getTime();
}
const { ApiError } = require("../middleware/errors");
const { isObject, fail } = require("../validation/common");

const TOKEN = /^[0-9a-f]{32}$/;
const disabled = () => new ApiError(503, "CONVERSION_DISABLED", "Column conversions are switched off on this server. Nothing was changed.");
const notListed = () => new ApiError(503, "CONVERSION_DISABLED", "Column conversions aren't turned on for this board. Nothing was changed.");
const unavailable = () => new ApiError(503, "CONVERSION_UNAVAILABLE", "Column conversions aren't available on this server yet (its database isn't prepared). Nothing was changed.");

function parseTarget(body, { needToken = false } = {}) {
  if (!isObject(body)) fail("Send the new type as a JSON object.");
  const allowed = ["type", "multiple", "expectedVersion", "previewToken", "confirmApiImpact", ...(needToken ? ["previewTotal"] : [])]; // expectedVersion: accepted, not used (O9)
  const extra = Object.keys(body).find((k) => !allowed.includes(k));
  if (extra) fail(`"${extra.slice(0, 40)}" is not allowed here.`);
  if (typeof body.type !== "string" || !/^[a-z_]{1,40}$/.test(body.type)) fail("type must be a column type.");
  if (body.multiple !== undefined && typeof body.multiple !== "boolean") fail("multiple must be true or false.");
  const out = { target: { type: body.type, multiple: body.multiple === true } };
  if (needToken) {
    if (body.expectedVersion !== undefined && (!Number.isInteger(body.expectedVersion) || body.expectedVersion < 0)) fail("expectedVersion must be a board version.");
    if (typeof body.previewToken !== "string" || !TOKEN.test(body.previewToken)) throw new ApiError(400, "PREVIEW_REQUIRED", "Check the column first (preview), then start the conversion with the preview's token.");
    if (body.confirmApiImpact !== undefined && typeof body.confirmApiImpact !== "boolean") fail("confirmApiImpact must be true or false.");
    // previewTotal (optional, D4): the preview's record count, so the job can report records removed since the preview.
    if (body.previewTotal !== undefined && (!Number.isInteger(body.previewTotal) || body.previewTotal < 0 || body.previewTotal > 1e9)) fail("previewTotal must be the preview's record count.");
    Object.assign(out, { previewToken: body.previewToken, confirmApiImpact: body.confirmApiImpact === true, previewTotal: body.previewTotal ?? null });
  }
  return out;
}

class ConversionService {
  // enabled: boolean or () => boolean (the kill switch). accountMode: as auth/access.js. environment: "production" refuses the
  // development actor. engineOptions / now / sleep / instanceId: passed to the engine (tests shorten the grace).
  constructor({ repos, connection, logger = console, searchIndex = null, enabled = false, boardIds = null, accountMode = "off", environment = "development", engineOptions = {}, now = () => new Date(), sleep = null, instanceId = null, clockSkewLimitMs = MAX_CLOCK_SKEW_MS }) {
    Object.assign(this, { repos, connection, logger, accountMode, environment, now, clockSkewLimitMs });
    this.switch = typeof enabled === "function" ? enabled : () => enabled === true;
    this.setBoardList(boardIds);
    this.engine = new ConversionEngine({
      connection, options: engineOptions, now, sleep, instanceId, logger, enabled: () => this.enabled(), boardAllowed: (boardId) => this.boardListed(boardId),
      canConvert: (userId, job) => this.stillAllowed(userId, job),
      onPublished: (boardId) => searchIndex?.refreshBoard?.(boardId) // one paced re-index after publication (design §3.6)
    });
    this.ready = null; this.problems = []; this.timer = null; this.running = false; this.stopping = false;
    this.checkedAt = null; this.recovery = null; // last self-check time; last recovery { at, ok, repaired, released, error }
    this.dormant = false; this.starting = null; // see startWorker
  }

  enabled() { return this.switch() === true; }
  // The board list: null = no list (tests), else a Set of board _id hex strings (empty = no board may convert).
  setBoardList(ids) { this.boardList = ids === null || ids === undefined ? null : new Set([...ids].map(String)); return this; }
  boardListed(boardId) { return this.boardList === null || this.boardList.has(String(boardId)); }
  enabledFor(boardId) { return this.enabled() && this.boardListed(boardId); }
  assertBoardListed(board) { if (!this.boardListed(board._id)) throw notListed(); }
  // Start-up line and System Health: how many boards are listed and how many of them don't exist (counts only, never IDs).
  async boardListSummary() {
    if (this.boardList === null) return null;
    const ids = [...this.boardList];
    if (!ids.length) return { listed: 0, notFound: 0 };
    const found = await this.connection.db.collection(BOARDS).countDocuments({ _id: { $in: ids.map((id) => new ObjectId(id)) } });
    return { listed: ids.length, notFound: ids.length - found };
  }
  // app.js: the account mode and environment the routes run with (they decide how memberships are capped and whether the
  // development actor exists).
  configure({ accountMode, environment, access } = {}) { if (accountMode) this.accountMode = accountMode; if (environment) this.environment = environment; if (access) this.access = access; return this; }
  get jobs() { return this.connection.db.collection(CC.jobs); }

  // ---- Start-up self-check: collections with the expected validators and the 4 indexes, and the app vs database clock.
  async selfCheck() {
    const problems = [];
    try { problems.push(...(await verifyConversionCollections(this.connection.db)).problems); }
    catch (error) { problems.push(`check failed: ${error?.codeName || error?.name || "Error"}`); }
    let skewMs = null;
    try {
      const t0 = Date.now(), hello = await this.connection.db.command({ hello: 1 }), t1 = Date.now();
      if (hello?.localTime instanceof Date) skewMs = hello.localTime.getTime() - (t0 + t1) / 2;
    } catch { skewMs = null; } // a server that doesn't report its clock (the test fake): not checked
    if (skewMs !== null && Math.abs(skewMs) > this.clockSkewLimitMs) problems.push("clock skew between this server and the database is too large");
    const changed = problems.join("; ") !== (this.problems || []).join("; ") || this.ready === null;
    this.ready = problems.length === 0; this.problems = problems; this.skewMs = skewMs; this.checkedAt = this.now();
    if (!this.ready && changed) this.logger.warn?.(`[conversion] self-check failed: ${problems.join("; ")}. New conversions are refused until it passes (scripts/conversion-collections.js).`);
    return { ok: this.ready, problems, skewMs };
  }
  async assertReady() { if (this.ready !== true) await this.selfCheck(); if (!this.ready) throw unavailable(); }

  // ---- Authorization
  async controlRight(actor, board) {
    if (actor?.kind === "development" && this.environment !== "production") return "DEVELOPMENT";
    if (isFreshSystemAdmin(actor, { now: this.now() })) return "SYSTEM_ADMIN";
    if (!actor?.userId) return null;
    // A REAL membership row only (never development_shared / beta open editing), capped like every membership.
    const m = await this.repos.memberships.findActive(board.workspaceId, actor.userId);
    const role = !m ? null : this.access?.effective ? this.access.effective(actor, m.role) : this.accountMode === "enforced" && actor.account ? capWorkspaceRole(actor.account, m.role) : m.role;
    return role === "WORKSPACE_ADMIN" ? "WORKSPACE_ADMIN" : null;
  }
  async requireControl(actor, board) {
    const right = await this.controlRight(actor, board);
    if (right) return right;
    if (actor?.hasAdminAppRole && actor?.isSystemAdmin) throw new ApiError(403, "FRESH_SIGN_IN_REQUIRED", `Sign out and sign in again: changing a column's type as a JARC administrator needs a recent sign-in (within ${ADMIN_REAUTH_MINUTES} minutes unless configured otherwise).`);
    throw new ApiError(403, "CONVERSION_FORBIDDEN", "Only this workspace's admins or a JARC administrator can change a column's type.");
  }
  // Background re-check before every engine step (no request, so no session freshness): see the header.
  async stillAllowed(userId, job) {
    const user = await this.repos.users.findById(userId);
    if (!user || user.status !== "active") return false;
    if (user.devKey && this.environment !== "production") return true; // the local development user (AUTH_MODE=dev)
    const account = this.accountMode === "off" ? null : accountOf(user);
    const m = await this.repos.memberships.findActive(job.workspaceId, userId);
    if (m && (account && this.accountMode === "enforced" ? capWorkspaceRole(account, m.role) : m.role) === "WORKSPACE_ADMIN") return true;
    if (this.accountMode === "enforced" && !isActiveSuperAdmin(account)) return false;
    const now = this.now();
    return Boolean(await this.repos.sessions.sessions.findOne({ userId, isSystemAdmin: true, expiresAt: { $gt: now }, idleExpiresAt: { $gt: now } }, { projection: { _id: 1 } }));
  }

  // ---- Operations (the routes have already loaded the board and checked that the caller can view it)
  async job(board, id) {
    if (typeof id !== "string" || !/^[0-9a-f]{24}$/.test(id)) throw new ApiError(404, "NOT_FOUND", "No such conversion.");
    const job = await this.jobs.findOne({ _id: new ObjectId(id), boardId: board._id });
    if (!job) throw new ApiError(404, "NOT_FOUND", "No such conversion.");
    return job;
  }

  // What the browser needs to offer the feature on this board: on / ready / may this person control conversions here.
  // enabled is false on a board that isn't listed (plan 21 §3); boardListed says why (only about this board, which the caller
  // can already open). typeChange: how a type change runs here — engine (listed, switch on) or S0-A's synchronous change, and
  // whether this board is over S0-A's size limit (then every target needs the engine: unavailable here). The board is
  // counted only while the switch is on and the board isn't listed (nothing extra otherwise), and the count stops at the
  // limit + 1 (the same filter as countAllForBoard, bounded: it never scans past what the answer needs).
  async capabilities(actor, board) {
    const engine = this.enabledFor(board._id);
    const legacyTooLarge = !engine && this.enabled() ? (await this.repos.records.collection.countDocuments({ boardId: board._id }, { limit: SYNC_LIMITS.records + 1 })) > SYNC_LIMITS.records : false;
    return { enabled: engine, boardListed: this.boardListed(board._id), ready: this.ready !== false, canControl: Boolean(await this.controlRight(actor, board)), typeChange: { engine, legacyMaxRecords: SYNC_LIMITS.records, legacyTooLarge } };
  }

  async list(actor, board) {
    const rows = await this.jobs.find({ boardId: board._id }, { sort: { createdAt: -1 }, limit: 20, projection: { _id: 1 } }).toArray();
    const items = [];
    for (const r of rows) items.push(await this.engine.status(r._id));
    return { items, ...(await this.capabilities(actor, board)) };
  }

  async status(board, id) { const job = await this.job(board, id); return this.engine.status(job._id); }

  async preview(actor, board, key, body) {
    if (!this.enabled()) throw disabled();
    await this.requireControl(actor, board); // the right first: someone without it learns nothing about the board list
    this.assertBoardListed(board);
    await this.assertReady();
    const { target } = parseTarget(body);
    return this.engine.preview({ boardId: board._id, key, target });
  }

  // O9: the start is atomic and cheap (no second full scan): the engine re-checks the preview token's column part (the
  // column's type-defining fields, its type revision and its write counter) in the same transaction that sets the lock.
  // Changed since the preview → 409 PREVIEW_STALE ("refresh the preview"); a refused preview's token → 400
  // CONVERSION_REFUSED. Edits of other columns, new rows without a value and deletions don't make a preview stale. The S0-A
  // rules stay the validation layer: the engine re-checks every value after the grace period (blocked if one doesn't fit).
  async start(actor, board, key, body) {
    if (!this.enabled()) throw disabled();
    await this.requireControl(actor, board);
    this.assertBoardListed(board);
    await this.assertReady();
    const { target, previewToken, confirmApiImpact, previewTotal } = parseTarget(body, { needToken: true });
    const apiImpact = await this.engine.apiImpact(board, key);
    if (apiImpact.level === "confirm" && !confirmApiImpact) throw new ApiError(409, "API_CONFIRMATION_REQUIRED", "API keys used in the last 30 days read this board. Confirm that integrations can handle the new type.", { apiImpact });
    const job = await this.engine.start({ boardId: board._id, key, target, previewToken, actor, previewTotal });
    this.engine.log(job, `started → ${target.type}${target.multiple ? " (multiple)" : ""}`);
    this.wake();
    return this.engine.status(job._id);
  }

  async cancel(actor, board, id) {
    const job = await this.job(board, id);
    await this.requireControl(actor, board);
    await this.engine.cancel(job._id);
    this.wake();
    return this.engine.status(job._id);
  }

  async resume(actor, board, id) {
    const job = await this.job(board, id);
    await this.requireControl(actor, board);
    await this.engine.resume(job._id, actor);
    this.wake();
    return this.engine.status(job._id);
  }

  async undoPreview(actor, board, id) {
    const job = await this.job(board, id);
    await this.requireControl(actor, board);
    const fresh = await this.repos.boards.findById(board._id);
    return { ...(await this.engine.undoPreview(job._id)), boardVersion: fresh.version };
  }

  // Undo stays available while the switch is off (recovery never depends on it). Needs the collections, though.
  async undo(actor, board, id, body) {
    const job = await this.job(board, id);
    await this.requireControl(actor, board);
    await this.assertReady();
    if (!isObject(body) || !Number.isInteger(body.expectedVersion)) fail("expectedVersion must be the board version the undo preview was made for.");
    const undo = await this.engine.startUndo(job._id, { actor, expectedVersion: body.expectedVersion });
    this.engine.log(undo, "undo started");
    this.wake();
    return this.engine.status(undo._id);
  }

  // A cancelled conversion that left conflicting cells keeps its backups (no expiry) until a fresh JARC administrator
  // resolves it here, after looking at the listed records. Then its backups expire like any other (30 days).
  async resolveBackups(actor, board, id) {
    const job = await this.job(board, id);
    if (!isFreshSystemAdmin(actor, { now: this.now() }) && !(actor?.kind === "development" && this.environment !== "production")) throw new ApiError(403, "FRESH_SIGN_IN_REQUIRED", "Only a JARC administrator with a recent sign-in can release a conversion's backups.");
    await this.assertReady();
    await this.engine.resolveBackups(job._id, actor);
    return this.engine.status(job._id);
  }

  // ---- Worker: one job at a time per instance; started with the server, runs whether the switch is on or off (off: it
  // pauses convert jobs, finishes cancellations and undos, repairs orphan locks and schedules backup retention).
  //
  // Dormant: switched off AND neither conversion collection exists (no job can ever have run on this database). Then nothing
  // runs: no tick, no self-check every 30 s, no "missing collection" warning, and System Health gets { enabled: false,
  // dormant: true } without a database call. One listCollections at start-up decides it. If the collections exist (an earlier
  // job may need recovery), the worker runs exactly as before even while off: the switch only stops NEW conversions.
  // A switch turned on needs a restart (it is an environment variable), which runs this decision again.
  // → Promise<{ dormant }> (server.js logs one line from it; the decision never blocks start-up).
  startWorker({ intervalMs = 30000 } = {}) {
    if (this.timer || this.starting) return this.starting || Promise.resolve({ dormant: false });
    this.stopping = false; this.engine.stopRequested = false;
    const begin = () => {
      if (this.stopping || this.timer) return;
      this.timer = setInterval(() => this.tickSafe(), intervalMs);
      this.timer.unref?.();
      setImmediate(() => this.tickSafe());
    };
    if (this.enabled()) { this.dormant = false; begin(); return Promise.resolve({ dormant: false }); }
    this.starting = this.collectionsExist()
      .then((exist) => { this.dormant = !exist; if (exist) begin(); return { dormant: this.dormant }; })
      .catch(() => { this.dormant = false; begin(); return { dormant: false }; }) // undecided: behave as before
      .finally(() => { this.starting = null; });
    return this.starting;
  }
  async collectionsExist() {
    const names = new Set((await this.connection.db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
    return names.has(CC.jobs) || names.has(CC.backups);
  }
  isDormant() { return this.dormant === true && !this.enabled(); }
  stopWorker() { this.stopping = true; this.engine.stopRequested = true; if (this.timer) clearInterval(this.timer); this.timer = null; }
  wake() { if (this.timer) setImmediate(() => this.tickSafe()); }
  tickSafe() { return this.tick().catch((error) => this.logger.error?.(`[conversion] worker: ${error?.codeName || error?.code || error?.name || "Error"}`)); }

  async tick({ maxJobs = 10 } = {}) {
    if (this.running) return { ran: 0 };
    this.running = true;
    let ran = 0;
    try {
      // Collections missing: no job can exist yet, so nothing to recover; checked again next tick. Any other self-check problem
      // (validator drift, clock skew) only refuses NEW conversions: existing jobs still run, pause, cancel and recover.
      // The self-check (collections, validators, indexes, app ↔ database clock) runs until it passes and then again every
      // SELF_CHECK_MS (one `hello` and two list commands: cheap), so clock skew that appears later is noticed.
      if (this.ready !== true || !this.checkedAt || this.now() - this.checkedAt >= SELF_CHECK_MS) await this.selfCheck();
      if (this.problems.some((p) => p.startsWith("missing collection"))) return { ran: 0 };
      // Startup (first tick) and periodic: orphan locks, backup retention — independent of the switch. Its outcome is kept
      // for System Health (time, result, counts; no values).
      try {
        const r = await this.engine.recover();
        this.recovery = { at: this.now(), ok: true, repaired: r.repaired.length, released: r.released.length, expired: (r.expired || []).length, error: null };
      } catch (error) {
        this.recovery = { at: this.now(), ok: false, repaired: 0, released: 0, error: String(error?.codeName || error?.code || error?.name || "ERROR").slice(0, 64) };
        throw error;
      }
      for (; ran < maxJobs && !this.stopping; ran += 1) {
        const job = await this.engine.claim();
        if (!job) break;
        await this.engine.run(job._id);
      }
    } finally { this.running = false; }
    return { ran };
  }

  // Active jobs (System Health / rollback checks): counts by state, no values.
  async activeSummary() {
    const rows = await this.jobs.find({ active: true }, { projection: { state: 1, lockedAt: 1 } }).toArray();
    const byState = {};
    for (const r of rows) byState[r.state] = (byState[r.state] || 0) + 1;
    return { active: rows.length, byState, terminal: [...TERMINAL] };
  }

  // System Health (administrators and System Health viewers; routes/system-health.js): no cell value, no backup content.
  //   active   the active jobs (index uniq_active_board holds only those): board, column key, kind, state, progress, since
  //   held     backups still kept with no expiry: summed from the job documents' counters (no backup scan)
  //   backups  estimatedDocumentCount (collection metadata, no scan) and the collection's storage from collStats
  async healthSummary() {
    // Switched off, never used here: no database call (a set board list is only counted; it is inert while off).
    if (this.isDormant()) return { enabled: false, dormant: true, ...(this.boardList?.size ? { boards: { listed: this.boardList.size, notFound: null } } : {}) };
    const now = this.now();
    // The board list (counts only, never IDs). Switch on with no board listed: a problem (fail closed: nothing can convert).
    let boards = null;
    try { boards = await this.boardListSummary(); } catch { boards = this.boardList ? { listed: this.boardList.size, notFound: null } : null; }
    const boardProblems = !boards ? [] : [...(this.enabled() && boards.listed === 0 ? ["conversion on, no boards listed"] : []), ...(boards.notFound ? [`${boards.notFound} listed board${boards.notFound === 1 ? "" : "s"} not found`] : [])];
    const active = await this.jobs.find({ active: true }, { hint: "uniq_active_board", projection: { boardId: 1, columnKey: 1, kind: 1, state: 1, counts: 1, lockedAt: 1, lastError: 1, target: 1, pendingDefaults: 1 }, limit: 200 }).toArray();
    // Terminal jobs whose backups have no expiry yet (cancelled with conflicts, or awaiting retention): their counters say how many.
    const held = await this.jobs.find({ active: { $exists: false }, backupsReleasedAt: { $exists: false }, "counts.changed": { $gt: 0 } }, { projection: { counts: 1 }, limit: 1000 }).toArray();
    const backups = this.connection.db.collection(CC.backups);
    let backupDocs = null, storageBytes = null, sizeBytes = null;
    try { backupDocs = await backups.estimatedDocumentCount(); } catch { backupDocs = null; }
    try { const s = await this.connection.db.command({ collStats: CC.backups }); storageBytes = Number.isFinite(s?.storageSize) ? s.storageSize + (s.totalIndexSize || 0) : null; sizeBytes = Number.isFinite(s?.size) ? s.size : null; } catch { storageBytes = null; }
    const lockedColumns = active.length; // one lock per active job (one job per board)
    const sum = (rows, f) => rows.reduce((n, r) => n + (Number(f(r)) || 0), 0);
    const activeBackups = sum(active, (j) => (j.counts?.changed || 0) + (j.counts?.defaults || 0));
    return {
      enabled: this.enabled(), ready: this.ready !== false, problems: [...(this.problems || []), ...boardProblems], ...(boards ? { boards } : {}), skewMs: Number.isFinite(this.skewMs) ? Math.round(this.skewMs) : null,
      checkedAt: this.checkedAt ? this.checkedAt.toISOString() : null,
      active: active.map((j) => ({ id: j._id.toHexString(), boardId: j.boardId.toHexString(), columnKey: j.columnKey, kind: j.kind, state: j.state, to: describeTarget(j.target), percent: progressOf(j), since: j.lockedAt ? j.lockedAt.toISOString() : null, stale: Boolean(j.lockedAt && now - j.lockedAt > this.engine.options.staleMs), lastError: j.lastError?.code ?? null, pendingDefaults: (j.pendingDefaults || []).length })),
      counts: { active: active.length, running: active.filter((j) => !["paused", "failed"].includes(j.state)).length, paused: active.filter((j) => j.state === "paused").length, failed: active.filter((j) => j.state === "failed").length, lockedColumns },
      recovery: this.recovery ? { at: this.recovery.at.toISOString(), ok: this.recovery.ok, repaired: this.recovery.repaired, released: this.recovery.released, error: this.recovery.error } : null,
      backups: { documents: backupDocs, heldWithoutExpiry: sum(held, (j) => j.counts?.changed) + activeBackups, heldJobs: held.length, activeJobBackups: activeBackups, storageBytes, logicalBytes: sizeBytes }
    };
  }
}

const SELF_CHECK_MS = 5 * 60 * 1000;
const describeTarget = (t) => (t?.type === "dropdown" && t.multiple ? "dropdown_multiple" : t?.type || null);
const progressOf = (j) => { const total = j.counts?.total || 0; return { grace: 0, checking: 5, applying: total ? 10 + Math.floor((80 * Math.min(j.counts.scanned || 0, total)) / total) : 10, verifying: 92, publishing: 98 }[j.state] ?? null; };

module.exports = { ConversionService, parseTarget, isFreshSystemAdmin, SELF_CHECK_MS };
