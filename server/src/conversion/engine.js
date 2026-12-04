// Resumable column conversion engine (G4). Driven by services/conversion-service.js (routes/conversions.js, the in-process
// worker) while JARC_FEATURE_COLUMN_CONVERSION=true; with the switch off no new job starts and running convert jobs pause
// between two batches (recovery — cancel, undo, lock repair — keeps working). Design:
// JARC-Column-System-Plan/16-G4-CONVERSION-ENGINE-DESIGN.md and 18-G4-INTEGRATION-AND-DATABASE-SPEC.md.
//
// One job converts one column of one board (or undoes such a conversion). It is a state machine stored in
// columnConversionJobs and driven by step() calls under a lease, so any instance can resume it after a crash:
//
//   start ─► grace ─► checking ─┬─► applying ⇄ verifying ─► publishing ─► done ─► (undo job) ─► undone
//                               └─► blocked (values don't fit: nothing changed, lock released)
//   grace / checking / applying / verifying / paused / failed ── cancel ──► cancelling ─► cancelled (originals restored)
//
//   - start (O9, atomic): ONE transaction re-reads the board, checks that the preview token's column part still matches
//     (board, column key, the column's type-defining fields, columnMeta.<key>.rev and the per-column write counter
//     columnMeta.<key>.writes that every guarded record write increments in its own transaction), that no other column of
//     the board is locked and no import runs, inserts the job (uniq_active_board: one active job per BOARD, database-
//     enforced) and sets board.columnMeta.<key>.lock. A record write racing it commits first (counter moved → 409
//     PREVIEW_STALE) or sees the lock (409 COLUMN_CONVERTING). Writes to other columns or to other fields never matter.
//     The OLD definition stays published until publishing.
//   - grace: waits graceMs (≥ write-guard MIN_GRACE_MS) so a write on a path without the counter (fenced only) has committed.
//   - checking: read-only full scan with S0-A's planner (the same strict rules, masked examples). Any value that doesn't
//     fit → blocked. The column's write counter or definition changed since the lock (only code that ignores the lock can
//     do that) → blocked PREVIEW_STALE. New records without a value for the column, deletions and edits of other columns
//     don't block (O9/O10).
//   - applying: batches of batchSize records in _id order, each ONE transaction: backups (insert) + compare-and-set cell
//     updates + cursor/counters under the lease. A crash aborts the whole batch; the next owner re-runs it.
//   - verifying: full re-scan; every value must already be in the target form (≤ verifyPasses re-apply passes).
//   - publishing: ONE transaction publishes the new definition, bumps columnMeta.<key>.rev, removes the lock, finishes the
//     job and writes one activity entry (counts only).
//   - undo (≤ 7 days, rev unchanged): a job of kind "undo" through the same states. A cell still equal to what the
//     conversion wrote gets its backup's original back; a cell edited since is SKIPPED (kept, converted to the old type by
//     the same strict rules, and reported by ID); if any kept value doesn't fit the old type the undo is blocked.
//   - cancelling: walks this job's backups and restores each cell by compare-and-set, then releases the lock.
// No cell value is ever logged, put in an error, an activity or the job document (masked examples only).
const os = require("os");
const crypto = require("crypto");
const { ObjectId } = require("mongodb");
const { COLLECTIONS } = require("../db/bootstrap");
const { CONVERSION_COLLECTIONS: CC } = require("./collections");
const { MIN_GRACE_MS, columnWrites, frozenDefinition, defaultFor, onBoardQueue, noteBoardSession } = require("./write-guard");
const { RUN, conversionWrite } = require("./record-version");
const { hasValue, checkValue, valueList, normalizeColumn, LIMITS, settingsForType, storedSettings, withColumnSettings } = require("../domain/board-schema");
const { conversionPlanner, convertCell, emptyNext, describeType, maskValue } = require("../domain/column-conversion");
const { assertConvertible, convertedColumn } = require("../services/board-schema-service");
const { ApiError } = require("../middleware/errors");
const { activityEntry } = require("../services/shared");
const { writeMetrics } = require("../monitoring/write-metrics");

// Monitoring (G4 D7, monitoring/write-metrics.js): counts by fixed reason codes and batch timings only — never a board,
// column, job or record ID, never a value. Anything outside the declared codes is recorded as "other".
const FAILURE_REASONS = ["TRANSIENT", "CONTENDED", "CAS_MISMATCH", "LEASE_LOST", "LOCK_LOST", "SCHEMA_CHANGED", "UNDO_TARGET_CHANGED", "VERIFY", "PREVIEW_STALE", "VALUES_REFUSED", "INVALID_DEFINITION", "ERROR"];
const ATTEMPT_BUCKETS = ["a1", "a2", "a3", "a4", "a5_8", "a9_16", "a17plus"];
const attemptBucket = (n) => (n <= 4 ? `a${n}` : n <= 8 ? "a5_8" : n <= 16 ? "a9_16" : "a17plus");
writeMetrics
  .declare("conversion.failures", "counter", FAILURE_REASONS, "conversion step errors, blocked jobs and failed verifications, by reason")
  .declare("conversion.batch", "timing", ["apply", "restore"], "one conversion batch transaction (apply or cancel-restore)")
  // Contention (employees editing the records of the batch being converted): bounded attempts, smaller batches, re-queue.
  .declare("conversion.batchRetries", "counter", ["apply", "restore"], "batch transaction attempts aborted by a transient error (WriteConflict) and run again")
  .declare("conversion.batchShrinks", "counter", ["apply", "restore"], "batch size halvings after an aborted attempt (down to minBatchSize)")
  .declare("conversion.batchRequeues", "counter", ["apply", "restore"], "batches handed back to the worker after batchAttempts aborted attempts (re-run later, in the board queue)")
  .declare("conversion.batchAttempts", "counter", ATTEMPT_BUCKETS, "committed batches by the attempts they needed (including re-queued ones)")
  .declare("recovery.runs", "counter", [], "conversion recovery passes (start-up and periodic)")
  .declare("recovery.failures", "counter", [], "recovery passes that threw")
  .declare("locks.orphansFound", "counter", [], "column locks whose job is missing or finished")
  .declare("locks.orphansRepaired", "counter", [], "orphan locks removed by recovery")
  .declare("recovery.backupsReleased", "counter", [], "finished jobs whose backups recovery released (crash between publish and release)")
  .declare("recovery.ageLimitCancels", "counter", [], "paused / failed jobs cancelled by the 14-day limit");
const failureReason = (code) => (FAILURE_REASONS.includes(code) ? code : "ERROR");

const DAY = 86400000;
const DEFAULTS = Object.freeze({
  graceMs: 15000, leaseMs: 60000, batchSize: 100, minBatchSize: 10, scanChunk: 1000, scanMaxTimeMS: 10000,
  pauseMs: 100, idlePauseMs: 20, opsPerSecond: 150, // pacing: ≤ opsPerSecond engine writes, leaving Flex headroom for users
  maxAttempts: 5, verifyPasses: 3,
  // Contention: a batch transaction runs at most batchAttempts times per step (halving the batch after each abort, backoff
  // retryBaseMs·2^n with jitter), then the step ends and the batch is re-queued after requeueBaseMs·2^n (≤ requeueMaxMs).
  batchAttempts: 4, retryBaseMs: 20, requeueBaseMs: 200, requeueMaxMs: 5000,
  undoWindowMs: 7 * DAY, backupTtlMs: 30 * DAY, staleMs: 7 * DAY, rollbackAfterMs: 14 * DAY, maxConflictIds: 100,
  // Recovery (review 34 M4): each run reads the boards of active / recently changed jobs (≤ recoveryJobBoards), plus ONE page
  // (≤ recoverySweepPage boards, by _id) of a full sweep of the boards that is started at most every recoveryFullSweepMs and
  // continued page by page on the following runs. So a run never reads every board, and every board is still looked at.
  recoveryJobBoards: 500, recoverySweepPage: 500, recoveryFullSweepMs: 10 * 60000, recoveryRecentMs: DAY
});
// Convert jobs in these states pause at the next step (= batch boundary) while the kill switch is off. Undo jobs and
// cancelling keep running: recovery never depends on the switch.
const SWITCHABLE = new Set(["grace", "checking", "applying", "verifying"]);
const disabled = () => new ApiError(503, "CONVERSION_DISABLED", "Column conversions are switched off on this server. Nothing was changed.");
const notListed = () => new ApiError(403, "CONVERSION_BOARD_NOT_ENABLED", "Column conversions aren't turned on for this board. Nothing was changed.");

const TERMINAL = new Set(["blocked", "done", "cancelled", "undone"]);
const RUNNABLE = Object.freeze(["grace", "checking", "applying", "verifying", "publishing", "cancelling"]);
const TRANSITIONS = Object.freeze({
  grace: ["checking", "cancelling", "paused", "failed"],
  checking: ["applying", "verifying", "blocked", "cancelling", "paused", "failed"],
  applying: ["checking", "verifying", "cancelling", "paused", "failed"],
  verifying: ["applying", "publishing", "cancelling", "paused", "failed"],
  publishing: ["done", "failed"],
  paused: ["grace", "checking", "applying", "verifying", "cancelling"],
  // A failed job resumes in the phase it failed in (resumeState): a check that never completed is run again, never skipped.
  failed: ["grace", "checking", "applying", "verifying", "publishing", "cancelling"],
  cancelling: ["cancelled", "failed"],
  done: ["undone"],
  blocked: [], cancelled: [], undone: []
});
const BUSY_IMPORTS = ["queued", "running", "paused", "removing"];

class Crash extends Error { constructor(point) { super(`simulated crash at ${point}`); this.name = "Crash"; this.point = point; } }
const codedError = (code) => Object.assign(new Error(code), { code });
const leaseLost = () => codedError("LEASE_LOST");
const busy = (message, code = "COLUMN_BUSY") => new ApiError(409, code, message);

// Exact equality of two stored cells (MongoDB $eq on the whole value: an array never equals a scalar; missing ≠ null).
const exact = (a, b) => (a === undefined || b === undefined ? a === b : JSON.stringify(a) === JSON.stringify(b));
// Compare-and-set on one cell: the record still holds exactly `value` (or has no value for the key).
const cellIs = (path, value) => (value === undefined ? { [path]: { $exists: false } } : { $expr: { $eq: [`$${path}`, { $literal: value }] } });
const jitter = (ms) => Math.round(ms * (0.5 + Math.random())); // 50–150 %: aborted writers don't retry in lockstep
const hex = (id) => (id instanceof ObjectId ? id.toHexString() : String(id));
const TYPE_FIELDS = ["type", "multiple", "options", "colors", "defaultValue"];

// The published column: the target's type fields, the CURRENT column's other fields (a rename during the job is kept).
function publishedColumn(current, to) {
  const next = { ...current };
  for (const f of TYPE_FIELDS) { if (to[f] === undefined) delete next[f]; else next[f] = to[f]; }
  return normalizeColumn(next, `Column "${current.key}"`);
}

// The strict S0-A rule for one cell: { ok, next } (next undefined = unchanged) or { ok: false, reason }.
function cellRule(fromColumn, target, toColumn) {
  const toMulti = target.type === "owner" || (target.type === "dropdown" && target.multiple);
  return (value) => (hasValue(value) ? convertCell(value, fromColumn, target, toColumn) : { ok: true, next: emptyNext(value, target, toMulti) });
}
// The column a convert job publishes: S0-A's convertedColumn, but KEEPING the default when it is still a valid default of the
// new type (e.g. "b" for a Dropdown that now allows several values: new records still get ["b"]). convertedColumn drops every
// default its cell rule would rewrite, which on a REQUIRED column made every create without a value fail after the conversion,
// and records created during the conversion (O10) had a default that later records wouldn't get. Only an unchanged string
// default that validates as the new column's default is kept; anything else is dropped as before (S0-A's own change of type
// is unchanged).
function engineColumn(from, target) {
  const to = convertedColumn(from, target);
  const d = from.defaultValue;
  if (hasValue(to.defaultValue) || typeof d !== "string" || !hasValue(d)) return to;
  const candidate = { ...to, defaultValue: d };
  try { checkValue(candidate, defaultFor(candidate)); return candidate; } catch { return to; }
}
const needsWrite = (cell, value) => cell.ok && cell.next !== undefined && !exact(cell.next, value);
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
// The column part of a preview token (O9): what the start re-checks atomically. `allowed` is bound too, so a token of a
// refused preview can never start a job.
function columnPart(board, column, target, allowed) {
  const meta = board.columnMeta?.[column.key] || {};
  return sha(JSON.stringify(["g4-o9", String(board._id), column.key, frozenDefinition(column), meta.rev ?? 0, columnWrites(board, column.key), target.type, Boolean(target.multiple), Boolean(allowed)])).slice(0, 16);
}
const writesFilter = (key, n) => ({ [`columnMeta.${key}.writes`]: n ? n : { $exists: false } });

class ConversionEngine {
  // connection: db/connection.js MongoConnection (or the test fake). now: clock (tests advance it). instanceId: lease owner
  // (instance + boot nonce). canConvert(userId, job): actor re-check before each step (capability lost → paused ACTOR_LOST).
  // faults(point): test hook; throwing a Crash simulates the process dying at that point. onPublished(boardId): e.g. the
  // search index refresh. sleep(ms): how run() waits (tests pass a no-op).
  // enabled(): the kill switch (JARC_FEATURE_COLUMN_CONVERSION), read before every start, resume and step.
  // boardAllowed(boardId): the board list (JARC_COLUMN_CONVERSION_BOARD_IDS), read with the switch before every start, resume
  // and step of a convert job; never for cancel, undo or recovery.
  constructor({ connection, options = {}, now = () => new Date(), instanceId = null, canConvert = async () => true, faults = null, onPublished = null, sleep = null, enabled = () => true, boardAllowed = () => true, logger = null } = {}) {
    this.connection = connection;
    this.enabled = enabled;
    this.boardAllowed = boardAllowed;
    this.logger = logger;
    this.options = { ...DEFAULTS, ...options };
    if (this.options.graceMs < MIN_GRACE_MS && !options.allowShortGrace) throw new Error(`graceMs must be at least ${MIN_GRACE_MS} (write fence + clock skew + commit slack).`);
    this.now = now;
    this.instanceId = instanceId || `${os.hostname().slice(0, 40)}:${process.pid}:${crypto.randomBytes(6).toString("hex")}`;
    Object.assign(this, { canConvert, faults, onPublished, sleep: sleep || ((ms) => new Promise((r) => setTimeout(r, ms))) });
    this.batchSize = this.options.batchSize;
    this.contention = new Map(); // job id → { attempts: for the batch at the cursor so far, requeues } (in memory only)
  }

  get db() { return this.connection.db; }
  tx(fn) { return this.connection.withTransaction(fn, { metric: "conversion" }); }
  // Publish / release update the board document, which every counted employee write also updates (O9 counter): they take
  // their turn in this process's board queue so local writes don't abort them over and over (performance only).
  boardTx(job, fn) { return onBoardQueue(job.boardId, () => this.tx(fn), { source: "engine" }); }

  // One batch transaction (apply / cancel-restore) under contention. Employees saving records of the batch (other columns,
  // O10) abort the engine's transaction with WriteConflict: its snapshot spans up to batchSize records, theirs one. Left to
  // the driver, the batch re-ran at once with the same size until its 120 s limit (≈ 120 attempts measured). Here:
  //   - each attempt is ONE whole transaction (body(session, size)): it commits everything or nothing, so nothing about what
  //     is written changes — backups (uniq_job_record), compare-and-set cells + version + conversionRun, cursor under lease;
  //   - after an aborted attempt the batch is halved (≥ minBatchSize; the cursor only moves past what committed) and the
  //     next attempt waits retryBaseMs·2^n with jitter, and runs in this process's per-board write queue (it waits behind
  //     the employees' queued writes, which then can't race it; the queue is performance only, never correctness);
  //   - after batchAttempts aborts the step ends with CONTENDED: stepSafe re-queues the job (backoff, no failure attempt
  //     counted — employee activity never fails a job), and the run loop re-checks cancel / pause / kill switch first.
  async batchTx(job, label, body) {
    const o = this.options, key = hex(job._id), state = this.contention.get(key) || { attempts: 0, requeues: 0 };
    let size = this.batchSize; // already reduced when this batch was re-queued
    for (let attempt = 1; ; attempt += 1) {
      const queued = attempt > 1 || state.requeues > 0;
      const run = () => this.connection.withTransaction((session) => body(session, size), { metric: "conversion", maxAttempts: 1 });
      try {
        const out = queued ? await onBoardQueue(job.boardId, run, { source: "engine" }) : await run();
        writeMetrics.count("conversion.batchAttempts", attemptBucket(state.attempts + attempt));
        this.contention.delete(key);
        this.batchSize = size;
        return out;
      } catch (error) {
        if (!(error?.code === "TX_CONTENDED" || error?.code === 112 || error?.hasErrorLabel?.("TransientTransactionError"))) throw error;
        writeMetrics.count("conversion.batchRetries", label);
        const next = Math.max(o.minBatchSize, Math.floor(size / 2));
        if (next < size) { size = next; writeMetrics.count("conversion.batchShrinks", label); }
        if (attempt >= o.batchAttempts) {
          this.batchSize = size;
          this.contention.set(key, { attempts: state.attempts + attempt, requeues: state.requeues + 1 });
          writeMetrics.count("conversion.batchRequeues", label);
          throw Object.assign(new Error("CONTENDED"), { code: "CONTENDED", requeues: state.requeues + 1 });
        }
        await this.sleep(jitter(o.retryBaseMs * 2 ** (attempt - 1)));
      }
    }
  }
  get jobs() { return this.db.collection(CC.jobs); }
  get backups() { return this.db.collection(CC.backups); }
  get boards() { return this.db.collection(COLLECTIONS.boards); }
  get records() { return this.db.collection(COLLECTIONS.records); }
  fault(point) { if (this.faults) this.faults(point); }
  later(ms) { return new Date(this.now().getTime() + ms); }

  // ---- Preview (read-only; no lock): full-board counts with the S0-A planner, the engine path and an estimate, API impact.
  async preview({ boardId, key, target }) {
    const board = await this.boards.findOne({ _id: boardId });
    if (!board) throw new ApiError(404, "NOT_FOUND", "The board doesn't exist.");
    const column = columnOf(board, key);
    assertConvertible(column, target);
    target = { type: target.type, multiple: target.multiple === true };
    const planner = conversionPlanner({ board, column, to: target, toColumn: convertedColumn(column, target) });
    const data = crypto.createHash("sha256"); // the data part: cells with a value only (new empty rows don't change it)
    for await (const rows of this.scan(boardId, key)) for (const r of rows) { const v = r.values?.[key]; planner.add(r._id, v); if (hasValue(v)) data.update(`${hex(r._id)}\u0000${JSON.stringify(v)}\n`); }
    const { details } = planner.finish();
    const reason = details.reason === "BOARD_TOO_LARGE" ? null : details.reason; // no size limit for the engine
    const { tooLarge, limits, previewToken: s0aToken, ...rest } = details;
    // The engine's token: the column part (from the board as read BEFORE the scan) + 16 hex of the data part.
    const previewToken = columnPart(board, column, target, reason === null) + data.digest("hex").slice(0, 16);
    // summary: every record is counted exactly once — changed (rewritten), unchanged (already fits, or empty) or refused.
    const summary = { total: details.total, changed: details.rewrites, unchanged: details.total - details.rewrites - details.incompatible, refused: details.incompatible, convertible: details.convertible };
    return {
      dryRun: true, affected: details.incompatible, ...rest, previewToken, reason, allowed: reason === null, summary, boardVersion: board.version,
      engine: { path: details.rewrites ? "J" : "M", ...this.estimate({ total: details.total, rewrites: details.rewrites }) },
      busy: Boolean(board.columnMeta?.[key]?.lock), apiImpact: await this.apiImpact(board, key)
    };
  }

  // Seconds, from the pacing model (design §7): grace + 2 projected scans + max(pause per batch, writes at opsPerSecond).
  estimate({ total, rewrites }) {
    const o = this.options, batches = Math.ceil(total / o.batchSize), writeBatches = Math.min(batches, rewrites); // worst case: changed cells spread out
    const writes = rewrites * 2 + (rewrites ? batches : 0);
    const scan = (2 * total) / 5000; // projected { _id, one value } documents per second, observed order of magnitude
    const apply = rewrites ? Math.max((writeBatches * o.pauseMs + (batches - writeBatches) * o.idlePauseMs) / 1000, writes / o.opsPerSecond) : 0;
    return { batches: rewrites ? batches : 0, writes, seconds: Math.ceil(o.graceMs / 1000 + scan + apply) };
  }

  // Who reads this board through the token API (no names, no values): active tokens naming the board, by product.
  async apiImpact(board, key) {
    const now = this.now(), recent = new Date(now.getTime() - 30 * DAY);
    let rows = [];
    try { rows = await this.db.collection(COLLECTIONS.apiTokens).find({ boardIds: board._id, revokedAt: null, expiresAt: { $gt: now } }, { projection: { _id: 1, product: 1, lastUsedAt: 1 }, limit: 1000 }).toArray(); }
    catch { rows = []; }
    const byProduct = {};
    for (const t of rows) byProduct[t.product || "jarc"] = (byProduct[t.product || "jarc"] || 0) + 1;
    const recentlyUsed = rows.filter((t) => t.lastUsedAt && t.lastUsedAt > recent).length;
    return {
      columnKey: key, keyPreserved: true, activeTokens: rows.length, recentlyUsed, byProduct,
      level: recentlyUsed ? "confirm" : rows.length ? "warning" : "none",
      note: "The column ID stays the same. Values are returned as stored; the column's type in the external API changes when the conversion is published."
    };
  }

  // ---- Start: lock + job in one transaction. Returns the job (202 semantics: the work continues in the background).
  // O9: no full re-scan and no board-version rule. The token's column part is re-computed from the board read INSIDE the
  // transaction; the lock update is conditional on the same write counter, and it writes the board document, so a record
  // write's transaction (which increments that counter on the same document) and this one can't both commit unseen.
  // expectedVersion is accepted for older browsers and ignored.
  async start({ boardId, key, target, previewToken, actor, previewTotal = null }) {
    if (!this.enabled()) throw disabled();
    if (!this.boardAllowed(boardId)) throw notListed();
    target = { type: target.type, multiple: target.multiple === true };
    if (typeof previewToken !== "string" || !/^[0-9a-f]{32}$/.test(previewToken)) throw new ApiError(400, "PREVIEW_REQUIRED", "Check the column first (preview), then start the conversion with the preview's token.");
    const now = this.now();
    const job = await this.tx(async (session) => {
      const board = await this.boards.findOne({ _id: boardId }, { session });
      if (!board) throw new ApiError(404, "NOT_FOUND", "The board doesn't exist.");
      const column = columnOf(board, key);
      if (board.columnMeta?.[key]?.lock) throw busy("This column is already being converted.");
      assertBoardFree(board);
      assertConvertible(column, target);
      const part = previewToken.slice(0, 16);
      if (part !== columnPart(board, column, target, true)) {
        if (part === columnPart(board, column, target, false)) throw new ApiError(400, "CONVERSION_REFUSED", "Some values don't fit the new type, so nothing was changed.");
        throw new ApiError(409, "PREVIEW_STALE", "This column changed since you checked it. Refresh the preview and try again.");
      }
      await this.assertBoardIdle(board, session);
      const doc = this.newJob({ kind: "convert", board, column, target, previewToken, expectedVersion: board.version, actor, now });
      if (Number.isInteger(previewTotal) && previewTotal >= 0) doc.counts.previewTotal = previewTotal; // D4: to report records removed since the preview (in counts: the validator allows no new top-level field)
      await this.lockColumn(board, key, doc, session);
      return doc;
    }).catch(duplicateToBusy);
    return job;
  }

  newJob({ kind, board, column, target, previewToken = null, expectedVersion, actor, now, undoOf = null, to = null }) {
    return {
      _id: new ObjectId(), schemaVersion: 1, kind, workspaceId: board.workspaceId, boardId: board._id, columnKey: column.key, active: true,
      state: "grace", from: column, to, target, previewToken, expectedBoardVersion: expectedVersion, ...(undoOf ? { undoOf } : {}),
      rev: board.columnMeta?.[column.key]?.rev ?? 0, lockWrites: columnWrites(board, column.key), pendingDefaults: [], cursor: { lastId: null, pass: 0 },
      counts: { total: 0, scanned: 0, unchanged: 0, changed: 0, alreadyApplied: 0, unresolved: 0, conflicts: 0, restored: 0, skipped: 0, newSince: 0, leftovers: 0, takeovers: 0, defaults: 0, atCheck: 0, removed: 0, missing: 0 },
      reasons: {}, examples: [], conflictIds: [], attempts: 0, lastError: null, leaseOwner: null, leaseUntil: null,
      cancelRequested: false, pauseRequested: false, createdBy: actor.userId, actorName: actor.displayName ?? null, resumedBy: [],
      createdAt: now, updatedAt: now, lockedAt: now
    };
  }

  async lockColumn(board, key, job, session) {
    await this.jobs.insertOne(job, { session }); // uniq_active_board: one active job per board (database-enforced)
    const lock = { jobId: job._id, kind: job.kind, since: job.lockedAt, to: describeType(job.target.type, job.target.multiple), writes: job.lockWrites };
    const res = await this.boards.updateOne({ _id: board._id, version: board.version, [`columnMeta.${key}.lock`]: { $exists: false }, ...writesFilter(key, job.lockWrites) }, { $set: { [`columnMeta.${key}.lock`]: lock, updatedAt: job.lockedAt }, $inc: { version: 1 } }, { session });
    if (!res.matchedCount) throw new ApiError(409, "PREVIEW_STALE", "This column changed since you checked it. Refresh the preview and try again.");
    // One activity entry (counts and types only): the live-update stream tells every open browser to re-read the board,
    // which then shows the column as read-only (columnState.converting) — the "structural event at the lock" (design §9).
    await this.boardEvent(board, job, job.kind === "undo" ? "column.type_restore_started" : "column.conversion_started", `${job.kind === "undo" ? "Started undoing the type change of" : "Started converting"} ${job.from.label || key} to ${lock.to}`, job.lockedAt, session);
  }

  async boardEvent(board, job, action, summary, now, session) {
    await this.db.collection(COLLECTIONS.activities).insertOne({ ...activityEntry({ workspaceId: board.workspaceId, boardId: board._id, actorUserId: job.createdBy, actorName: job.actorName ?? null, action, entityType: "board", entityId: board._id, summary, now }), loggedAt: now }, { session });
  }

  async assertBoardIdle(board, session) {
    let running = 0;
    try { running = await this.db.collection(COLLECTIONS.importJobs).countDocuments({ boardId: board._id, status: { $in: BUSY_IMPORTS } }, { session }); } catch { running = 0; }
    if (running) throw busy("An import is running on this board. Try again when it has finished.", "BOARD_BUSY");
  }

  // ---- Control (each re-checked by the caller's authorization: column.convertType on the board; design §8).
  async cancel(jobId) {
    const job = await this.jobs.findOne({ _id: jobId });
    if (!job) throw new ApiError(404, "NOT_FOUND", "No such conversion.");
    if (job.state === "done") throw new ApiError(409, "CONVERSION_DONE", "The conversion has finished. Use undo instead.");
    if (TERMINAL.has(job.state)) return job;
    if (job.state === "publishing") throw new ApiError(409, "CONVERSION_PUBLISHING", "The conversion is being published and can no longer be cancelled.");
    if (job.state === "paused" || job.state === "failed") {
      await this.jobs.updateOne({ _id: jobId, state: job.state }, { $set: { state: "cancelling", cancelRequested: true, cursor: { lastId: null, pass: 0 }, leaseOwner: null, leaseUntil: null, updatedAt: this.now() } });
    } else await this.jobs.updateOne({ _id: jobId, active: true }, { $set: { cancelRequested: true, updatedAt: this.now() } });
    return this.jobs.findOne({ _id: jobId });
  }

  async pause(jobId) { await this.jobs.updateOne({ _id: jobId, active: true, state: { $in: ["grace", "checking", "applying", "verifying"] } }, { $set: { pauseRequested: true, updatedAt: this.now() } }); return this.jobs.findOne({ _id: jobId }); }

  async resume(jobId, actor) {
    const job = await this.jobs.findOne({ _id: jobId });
    if (!job || !["paused", "failed"].includes(job.state)) throw new ApiError(409, "NOT_RESUMABLE", "Only a paused or failed conversion can be resumed.");
    if (job.kind === "convert" && !this.enabled()) throw disabled(); // cancel stays available while off
    if (job.kind === "convert" && !this.boardAllowed(job.boardId)) throw notListed(); // and while the board isn't listed
    const to = resumeTarget(job);
    // Back to the phase it stopped in. A check that didn't complete (no definition to publish yet) is run again from the
    // start, with the O9 counter re-check; applying starts a new pass over the board (cells already written are recognised
    // by their backups); verifying and publishing simply run again.
    const set = { state: to, pauseRequested: false, attempts: 0, lastError: null, leaseOwner: null, leaseUntil: null, updatedAt: this.now(), ...(to === "checking" || to === "applying" ? { cursor: { lastId: null, pass: to === "applying" ? job.cursor.pass + 1 : job.cursor.pass } } : {}) };
    await this.jobs.updateOne({ _id: jobId, state: job.state }, { $set: set, $push: { resumedBy: { $each: [actor.userId], $slice: -50 } } });
    return this.jobs.findOne({ _id: jobId });
  }

  // ---- Undo (design §6): preview, then a job of kind "undo".
  async undoCheck(jobId) {
    const job = await this.jobs.findOne({ _id: jobId });
    if (!job || job.kind !== "convert") throw new ApiError(404, "NOT_FOUND", "No such conversion.");
    if (job.state !== "done") throw new ApiError(409, "UNDO_UNAVAILABLE", "Only a finished conversion can be undone.");
    if (!(this.now() < job.undoUntil)) throw new ApiError(409, "UNDO_EXPIRED", "The 7-day undo window has ended.");
    const board = await this.boards.findOne({ _id: job.boardId });
    const meta = board?.columnMeta?.[job.columnKey];
    if (!board || meta?.lock || (meta?.rev ?? 0) !== job.flipRev) throw new ApiError(409, "UNDO_UNAVAILABLE", "The column has changed since this conversion, so it can't be undone.");
    const backups = await this.backups.countDocuments({ jobId: job._id });
    if (backups !== job.counts.changed + (job.counts.defaults || 0)) throw new ApiError(409, "BACKUP_MISSING", "The backup of this conversion is incomplete, so it can't be undone.");
    return { job, board, column: columnOf(board, job.columnKey) };
  }

  async undoPreview(jobId) {
    const { job, board, column } = await this.undoCheck(jobId);
    const undo = { kind: "undo", undoOf: job._id, boardId: job.boardId, columnKey: job.columnKey, from: column, to: job.from, target: { type: job.from.type, multiple: Boolean(job.from.multiple) }, lockedAt: job.flippedAt };
    const tally = await this.tallyUndo(undo, board);
    const missing = Math.max(0, (await this.backups.countDocuments({ jobId: job._id })) - tally.restored - tally.skipped); // D4: deleted since
    return { allowed: tally.unresolved === 0, restorable: tally.restored, skipped: tally.skipped, newSince: tally.newSince, missing, unresolved: tally.unresolved, reasons: tally.reasons, examples: tally.examples, conflictIds: tally.conflictIds.map(hex), undoUntil: job.undoUntil };
  }

  async startUndo(jobId, { actor, expectedVersion }) {
    const now = this.now();
    const undo = await this.tx(async (session) => {
      const { job, column } = await this.undoCheck(jobId);
      const board = await this.boards.findOne({ _id: job.boardId }, { session });
      if (board.version !== expectedVersion) throw new ApiError(409, "CONFLICT", "The board changed. Check the undo preview again.");
      assertBoardFree(board);
      const doc = this.newJob({ kind: "undo", board, column, target: { type: job.from.type, multiple: Boolean(job.from.multiple) }, expectedVersion, actor, now, undoOf: job._id, to: job.from });
      await this.lockColumn(board, job.columnKey, doc, session);
      return doc;
    }).catch(duplicateToBusy);
    return undo;
  }

  // ---- Worker. claim(): take a runnable job whose lease is free or expired (or ours). One job per call.
  async claim(jobId = null) {
    const now = this.now();
    const filter = { active: true, state: { $in: RUNNABLE }, $or: [{ leaseOwner: this.instanceId }, { leaseUntil: null }, { leaseUntil: { $lt: now } }], ...(jobId ? { _id: jobId } : {}) };
    // hint: the partial unique index holds active jobs only, so the claim never scans the finished (audit) jobs.
    const before = await this.jobs.findOneAndUpdate(filter, { $set: { leaseOwner: this.instanceId, leaseUntil: this.later(this.options.leaseMs), updatedAt: now } }, { returnDocument: "before", sort: { createdAt: 1 }, hint: "uniq_active_board" });
    if (!before) return null;
    if (before.leaseOwner && before.leaseOwner !== this.instanceId) await this.jobs.updateOne({ _id: before._id }, { $inc: { "counts.takeovers": 1 } });
    return this.jobs.findOne({ _id: before._id });
  }

  // Runs one job until it is terminal, paused, failed, waiting with no sleeper, or maxSteps. Returns the job document.
  async run(jobId, { maxSteps = 1e6, wait = true } = {}) {
    for (let i = 0; i < maxSteps; i += 1) {
      if (this.stopRequested) { // shutting down: between two steps, so the lease can be handed back at once
        await this.jobs.updateOne({ _id: jobId, leaseOwner: this.instanceId }, { $set: { leaseOwner: null, leaseUntil: null } });
        return this.jobs.findOne({ _id: jobId });
      }
      const job = await this.claim(jobId);
      if (!job) return this.jobs.findOne({ _id: jobId });
      const result = await this.stepSafe(job);
      if (result.stop) return this.jobs.findOne({ _id: jobId });
      if (result.wait) { if (!wait) return this.jobs.findOne({ _id: jobId }); await this.sleep(result.wait); }
      else if (result.pause) await this.sleep(result.pause);
    }
    return this.jobs.findOne({ _id: jobId });
  }

  async stepSafe(job) {
    try {
      const result = await this.step(job);
      if (result.attemptsReset && job.attempts) await this.jobs.updateOne({ _id: job._id, leaseOwner: this.instanceId }, { $set: { attempts: 0 } });
      return result;
    } catch (error) {
      if (error instanceof Crash) throw error; // the process "died": nothing more is written
      if (error?.code === "LEASE_LOST") { writeMetrics.count("conversion.failures", "LEASE_LOST"); return { stop: true }; }
      // Contention (batchTx): nothing was written; the same batch runs again after a backoff, in the board queue. Not a
      // failure attempt: employees editing the board never fail the job (cancel / pause / switch-off are checked first).
      if (error?.code === "CONTENDED") {
        writeMetrics.count("conversion.failures", "CONTENDED");
        const o = this.options;
        return { pause: jitter(Math.min(o.requeueMaxMs, o.requeueBaseMs * 2 ** Math.min(10, (error.requeues || 1) - 1))) };
      }
      const transient = error?.code === "CAS_MISMATCH" || error?.code === 112 || error?.hasErrorLabel?.("TransientTransactionError");
      writeMetrics.count("conversion.failures", error?.code === "CAS_MISMATCH" ? "CAS_MISMATCH" : transient ? "TRANSIENT" : failureReason(error?.code));
      if (transient) this.batchSize = Math.max(this.options.minBatchSize, Math.floor(this.batchSize / 2)); // back off
      const attempts = (job.attempts || 0) + 1, code = String(transient ? "TRANSIENT" : error?.codeName || error?.code || error?.name || "ERROR").slice(0, 64);
      const failed = attempts >= this.options.maxAttempts && TRANSITIONS[job.state]?.includes("failed");
      await this.jobs.updateOne({ _id: job._id, leaseOwner: this.instanceId, state: job.state }, { $set: { attempts, lastError: { code, at: this.now() }, updatedAt: this.now(), ...(failed ? { state: "failed", resumeState: job.state, leaseOwner: null, leaseUntil: null } : {}) } });
      return failed ? { stop: true } : { pause: Math.min(30000, 250 * 2 ** attempts) };
    }
  }

  async step(job) {
    const now = this.now();
    if (job.state !== "cancelling" && job.state !== "publishing") {
      if (now - job.lockedAt > this.options.rollbackAfterMs && !job.cancelRequested) { await this.jobs.updateOne({ _id: job._id }, { $set: { cancelRequested: true, lastError: { code: "AGE_LIMIT", at: now } } }); job.cancelRequested = true; }
      if (job.cancelRequested) { await this.move(job, "cancelling", { cursor: { lastId: null, pass: 0 } }); return {}; }
      if (job.pauseRequested) { await this.move(job, "paused", { resumeState: job.state, leaseOwner: null, leaseUntil: null }); return { stop: true }; }
      // Kill switch off: a convert job stops here, between two batch transactions (never inside one), lock held.
      if (job.kind === "convert" && SWITCHABLE.has(job.state) && !this.enabled()) { await this.move(job, "paused", { resumeState: job.state, lastError: { code: "SWITCHED_OFF", at: now }, leaseOwner: null, leaseUntil: null }); this.log(job, "paused (switched off)"); return { stop: true }; }
      // Board no longer listed (JARC_COLUMN_CONVERSION_BOARD_IDS changed): the same pause, lock held; Resume refused while unlisted.
      if (job.kind === "convert" && SWITCHABLE.has(job.state) && !this.boardAllowed(job.boardId)) { await this.move(job, "paused", { resumeState: job.state, lastError: { code: "BOARD_NOT_ENABLED", at: now }, leaseOwner: null, leaseUntil: null }); this.log(job, "paused (board not listed)"); return { stop: true }; }
      if (!await this.canConvert(job.resumedBy?.at(-1) || job.createdBy, job)) { await this.move(job, "paused", { resumeState: job.state, lastError: { code: "ACTOR_LOST", at: now }, leaseOwner: null, leaseUntil: null }); return { stop: true }; }
    }
    switch (job.state) {
      case "grace": {
        const left = job.lockedAt.getTime() + this.options.graceMs - now.getTime();
        if (left > 0) return { wait: left };
        await this.move(job, "checking");
        return {};
      }
      case "checking": return this.check(job);
      case "applying":
        // Never apply without the checked definition (e.g. a job brought here by an older resume rule): check again first.
        if (!job.to) { await this.move(job, "checking", { cursor: { lastId: null, pass: job.cursor.pass } }); return {}; }
        return this.applyBatch(job);
      case "verifying": return this.verify(job);
      case "publishing": return this.publish(job);
      case "cancelling": return this.rollbackBatch(job);
      default: return { stop: true };
    }
  }

  // Conditional state change under our lease. Terminal states drop `active` (frees uniq_active_column) and the lease.
  async move(job, to, set = {}, { session } = {}) {
    if (!TRANSITIONS[job.state]?.includes(to)) throw new Error(`invalid transition ${job.state} → ${to}`);
    const update = { $set: { state: to, updatedAt: this.now(), ...set } };
    if (TERMINAL.has(to)) { update.$set.leaseOwner = null; update.$set.leaseUntil = null; update.$unset = { active: "" }; }
    const res = await this.jobs.updateOne({ _id: job._id, state: job.state, leaseOwner: this.instanceId }, update, { session });
    if (!res.matchedCount) throw leaseLost();
    job.state = to;
  }

  // Keyset scan of one column over the whole board, in _id order, chunk by chunk (each find bounded by maxTimeMS).
  async *scan(boardId, key, { session } = {}) {
    let after = null;
    for (;;) {
      const rows = await this.records.find({ boardId, ...(after ? { _id: { $gt: after } } : {}) }, { projection: { _id: 1, createdAt: 1, [`values.${key}`]: 1 }, sort: { _id: 1 }, limit: this.options.scanChunk, maxTimeMS: this.options.scanMaxTimeMS, session }).toArray();
      if (!rows.length) return;
      yield rows;
      if (rows.length < this.options.scanChunk) return;
      after = rows.at(-1)._id;
    }
  }

  async renewLease(job) {
    const res = await this.jobs.updateOne({ _id: job._id, state: job.state, leaseOwner: this.instanceId }, { $set: { leaseUntil: this.later(this.options.leaseMs) } });
    if (!res.matchedCount) throw leaseLost();
  }

  async lockedBoard(job, session) {
    const board = await this.boards.findOne({ _id: job.boardId }, { session });
    if (!board || !board.columnMeta?.[job.columnKey]?.lock?.jobId?.equals?.(job._id)) throw codedError("LOCK_LOST");
    const column = columnOf(board, job.columnKey);
    if (column.type !== job.from.type || Boolean(column.multiple) !== Boolean(job.from.multiple)) throw codedError("SCHEMA_CHANGED");
    return { board, column };
  }

  // The rule a job applies: { decide(value, priorBackup) → { ok, write, next, absent, how } }.
  ruleOf(job) {
    const toColumn = job.kind === "undo" ? job.to || job.from : (job.to || engineColumn(job.from, job.target));
    const rule = cellRule(job.from, job.target, toColumn);
    return (value, prior) => {
      if (job.kind === "undo" && prior) {
        if (exact(value, prior.convertedTo)) return { ok: true, write: !(prior.absent ? value === undefined : exact(prior.original, value)), next: prior.original, absent: prior.absent, how: "restored" };
        const cell = rule(value);
        return { ...cell, write: needsWrite(cell, value), how: "skipped" };
      }
      const cell = rule(value);
      return { ...cell, write: needsWrite(cell, value), how: "converted" };
    };
  }

  // ---- checking (read-only)
  async check(job) {
    const { board, column } = await this.lockedBoard(job);
    if (job.kind === "undo") return this.checkUndo(job, board);
    // O9: the counter and the type-defining fields can't move while the lock holds; if they did, code that ignores the lock
    // wrote (e.g. an older release during a deploy): stop without writing anything.
    const stale = columnWrites(board, job.columnKey) !== (job.lockWrites ?? 0) || frozenDefinition(column) !== frozenDefinition(job.from);
    const toColumn = engineColumn(job.from, job.target);
    const planner = conversionPlanner({ board: { ...board, version: job.expectedBoardVersion }, column: job.from, to: job.target, toColumn });
    let atCheck = 0; // D4: records that existed before the lock (deleted / moved-out ones are reported at verification)
    for await (const rows of this.scan(job.boardId, job.columnKey)) { for (const r of rows) { planner.add(r._id, r.values?.[job.columnKey]); if (beforeLock(r, job.lockedAt)) atCheck += 1; } await this.renewLease(job); }
    const { details, options } = planner.finish();
    const counts = { ...job.counts, total: details.total, unresolved: details.incompatible, atCheck };
    const reasons = Object.fromEntries(Object.entries(details.lossy).filter(([, n]) => n > 0));
    let reason = details.reason === "BOARD_TOO_LARGE" ? null : details.reason;
    if (!reason && stale) reason = "PREVIEW_STALE";
    let to = null;
    if (!reason) { try { to = normalizeColumn(options ? { ...toColumn, options } : toColumn, `Column "${job.columnKey}"`); } catch { reason = "INVALID_DEFINITION"; } }
    if (reason) { writeMetrics.count("conversion.failures", reason === "PREVIEW_STALE" || reason === "INVALID_DEFINITION" ? reason : "VALUES_REFUSED"); return this.release(job, "blocked", { counts, reasons: { ...reasons, [reason]: 1 }, examples: details.examples.slice(0, 3) }); }
    await this.move(job, details.rewrites ? "applying" : "verifying", { to, counts, cursor: { lastId: null, pass: 0 } }); // no rewrites: metadata-only (path M)
    return { attemptsReset: true };
  }

  async tallyUndo(job, board) {
    const decide = this.ruleOf(job), t = { restored: 0, skipped: 0, newSince: 0, unresolved: 0, reasons: {}, examples: [], conflictIds: [], options: new Set() };
    for await (const rows of this.scan(job.boardId, job.columnKey)) {
      const prior = await this.backupMap(job.undoOf, rows.map((r) => r._id));
      for (const r of rows) {
        const value = r.values?.[job.columnKey], p = prior.get(hex(r._id)), d = decide(value, p);
        if (d.how === "restored") { t.restored += 1; for (const v of valueList(d.next)) t.options.add(v); continue; }
        if (p) { t.skipped += 1; if (t.conflictIds.length < this.options.maxConflictIds) t.conflictIds.push(r._id); }
        else if (r.createdAt && job.lockedAt && r.createdAt > job.lockedAt) t.newSince += 1;
        if (!d.ok) { t.unresolved += 1; t.reasons[d.reason] = (t.reasons[d.reason] || 0) + 1; if (t.examples.length < 3) t.examples.push(maskValue(value)); continue; }
        for (const v of valueList(d.next === undefined ? value : d.next)) t.options.add(v);
      }
      if (job.leaseOwner) await this.renewLease(job);
    }
    return t;
  }

  async checkUndo(job, board) {
    const original = await this.jobs.findOne({ _id: job.undoOf });
    const t = await this.tallyUndo({ ...job, lockedAt: original.flippedAt }, board);
    // D4: backups whose record was deleted (or moved off the board) since: nothing to restore — skipped and reported, never re-inserted.
    const priorBackups = await this.backups.countDocuments({ jobId: job.undoOf });
    const counts = { ...job.counts, unresolved: t.unresolved, priorBackups, missing: Math.max(0, priorBackups - t.restored - t.skipped) };
    if (t.unresolved) { writeMetrics.count("conversion.failures", "VALUES_REFUSED"); return this.release(job, "blocked", { counts, reasons: t.reasons, examples: t.examples }); }
    let to = { ...original.from };
    if (to.type === "dropdown") to.options = [...new Set([...(original.from.options || []), ...t.options])].slice(0, LIMITS.options + 1);
    try { to = normalizeColumn(to, `Column "${job.columnKey}"`); } catch { return this.release(job, "blocked", { counts, reasons: { INVALID_DEFINITION: 1 } }); }
    await this.move(job, "applying", { to, counts, cursor: { lastId: null, pass: 0 } });
    return { attemptsReset: true };
  }

  async backupMap(jobId, recordIds, { session } = {}) {
    if (!jobId || !recordIds.length) return new Map();
    const rows = await this.backups.find({ jobId, recordId: { $in: recordIds } }, { session }).toArray();
    return new Map(rows.map((b) => [hex(b.recordId), b]));
  }

  // ---- applying: one transaction per batch.
  async applyBatch(job) {
    const key = job.columnKey, path = `values.${key}`, decide = this.ruleOf(job);
    let writes = 0, empty = false;
    const started = Date.now();
    await this.batchTx(job, "apply", async (session, size) => {
      writes = 0; empty = false;
      const live = await this.jobs.findOne({ _id: job._id, state: "applying", leaseOwner: this.instanceId }, { session });
      if (!live) throw leaseLost();
      const after = live.cursor.lastId;
      const rows = await this.records.find({ boardId: job.boardId, ...(after ? { _id: { $gt: after } } : {}) }, { projection: { _id: 1, version: 1, [RUN]: 1, [path]: 1 }, sort: { _id: 1 }, limit: size, session }).toArray();
      if (!rows.length) { empty = true; await this.move(live, "verifying", { cursor: { lastId: null, pass: live.cursor.pass } }, { session }); return; }
      const ids = rows.map((r) => r._id);
      const mine = await this.backupMap(job._id, ids, { session });
      const prior = job.kind === "undo" ? await this.backupMap(job.undoOf, ids, { session }) : new Map();
      const now = this.now(), inc = { "counts.scanned": rows.length }, conflictIds = [], newBackups = [], ops = [];
      const bump = (k) => { inc[`counts.${k}`] = (inc[`counts.${k}`] || 0) + 1; };
      for (const r of rows) {
        const value = r.values?.[key], mineB = mine.get(hex(r._id));
        if (mineB) { if (mineB.convertedAbsent ? value === undefined : exact(value, mineB.convertedTo)) bump("alreadyApplied"); else { bump("conflicts"); conflictIds.push(r._id); } continue; }
        const d = decide(value, prior.get(hex(r._id)));
        if (d.how === "skipped") { bump("skipped"); conflictIds.push(r._id); }
        if (!d.ok) { bump("conflicts"); if (d.how !== "skipped") conflictIds.push(r._id); continue; }
        if (!d.write) { bump(d.how === "restored" ? "restored" : "unchanged"); continue; }
        bump(d.how === "restored" ? "restored" : "changed");
        const absent = d.absent === true;
        newBackups.push({ _id: new ObjectId(), jobId: job._id, boardId: job.boardId, recordId: r._id, columnKey: key, ...(value === undefined ? {} : { original: value }), absent: value === undefined, ...(absent ? { convertedAbsent: true } : { convertedTo: d.next }), recordVersion: r.version ?? 0, createdAt: now }); // NO expiresAt: the TTL can't touch it until the job ends well (releaseBackups)
        ops.push(cellWrite(r, key, job, now, absent ? { unset: true } : { value: d.next }, cellIs(path, value)));
      }
      if (newBackups.length) await this.backups.insertMany(newBackups, { session, ordered: true });
      this.fault("apply:afterBackups");
      if (ops.length) {
        const res = await this.records.bulkWrite(ops, { ordered: true, session });
        if (res.matchedCount !== ops.length) throw codedError("CAS_MISMATCH"); // a cell changed under us: abort, re-read, retry
      }
      this.fault("apply:afterRecords");
      const update = { $set: { "cursor.lastId": rows.at(-1)._id, updatedAt: now, leaseUntil: this.later(this.options.leaseMs) }, $inc: inc };
      if (conflictIds.length) update.$push = { conflictIds: { $each: conflictIds.slice(0, this.options.maxConflictIds), $slice: this.options.maxConflictIds } };
      const res = await this.jobs.updateOne({ _id: job._id, state: "applying", leaseOwner: this.instanceId }, update, { session });
      if (!res.matchedCount) throw leaseLost();
      writes = newBackups.length + ops.length + 1;
    });
    this.fault("apply:afterCommit");
    if (empty) return {};
    writeMetrics.time("conversion.batch", Date.now() - started, "apply");
    if (this.batchSize < this.options.batchSize) this.batchSize = Math.min(this.options.batchSize, this.batchSize * 2); // recover after back-off
    const budget = (writes / this.options.opsPerSecond) * 1000 - (Date.now() - started);
    return { attemptsReset: true, pause: writes > 1 ? Math.max(this.options.pauseMs, budget) : this.options.idlePauseMs };
  }

  // ---- verifying (read-only): every value must already be in the target form.
  async verify(job) {
    const decide = this.ruleOf(job), key = job.columnKey;
    const allowed = job.to?.type === "dropdown" ? new Set(job.to.options || []) : null;
    let leftovers = 0, conflicts = 0, present = 0, withPrior = 0;
    for await (const rows of this.scan(job.boardId, key)) {
      const ids = rows.map((r) => r._id);
      const mine = await this.backupMap(job._id, ids);
      const prior = job.kind === "undo" ? await this.backupMap(job.undoOf, ids) : new Map();
      for (const r of rows) {
        const value = r.values?.[key], m = mine.get(hex(r._id)), p = prior.get(hex(r._id));
        if (beforeLock(r, job.lockedAt)) present += 1;
        if (p) withPrior += 1;
        if (m) { if (m.convertedAbsent ? value === undefined : exact(value, m.convertedTo)) continue; conflicts += 1; leftovers += 1; continue; }
        if (job.kind === "undo" && p && (p.absent ? value === undefined : exact(value, p.original))) continue; // already the original
        const d = decide(value, null);
        if (!d.ok || d.write) { leftovers += 1; continue; }
        if (allowed && hasValue(value) && valueList(value).some((v) => !allowed.has(v))) leftovers += 1;
      }
      await this.renewLease(job);
    }
    if (!leftovers) { await this.move(job, "publishing", { "counts.leftovers": 0, ...removedCounts(job, present, withPrior) }); return {}; }
    if (conflicts === 0 && job.cursor.pass < this.options.verifyPasses) { await this.move(job, "applying", { cursor: { lastId: null, pass: job.cursor.pass + 1 }, "counts.leftovers": leftovers }); return {}; }
    writeMetrics.count("conversion.failures", "VERIFY");
    await this.move(job, "failed", { "counts.leftovers": leftovers, resumeState: "applying", lastError: { code: "VERIFY", at: this.now() }, leaseOwner: null, leaseUntil: null });
    return { stop: true };
  }

  // ---- publishing: one transaction (definition + rev + lock removal + job done + activity).
  async publish(job) {
    const key = job.columnKey;
    await this.boardTx(job, async (session) => {
      const live = await this.jobs.findOne({ _id: job._id, state: "publishing", leaseOwner: this.instanceId }, { session });
      if (!live) throw leaseLost();
      const { board, column } = await this.lockedBoard(job, session);
      const now = this.now(), next = publishedColumn(column, live.to), rev = (board.columnMeta?.[key]?.rev ?? 0) + 1;
      const columns = board.columns.map((c) => (c.key === key ? next : c));
      // G3 display settings follow the new type (as S0-A's change does): entries the new type doesn't define are dropped.
      const settings = withColumnSettings(board, columns, key, settingsForType(next.type, storedSettings(board, column)));
      const settingsUpdate = JSON.stringify(settings) === JSON.stringify(board.columnSettings ?? null) ? {} : settings ? { set: { columnSettings: settings } } : { unset: { columnSettings: "" } };
      noteBoardSession(board._id, session); // gate rule 4 (doc 25 §20.5): this raw board write claims the held board
      const res = await this.boards.updateOne({ _id: board._id, [`columnMeta.${key}.lock.jobId`]: job._id }, {
        $set: { columns, updatedAt: now, [`columnMeta.${key}.rev`]: rev, [`columnMeta.${key}.typeChangedAt`]: now, [`columnMeta.${key}.previousType`]: describeType(column.type, column.multiple), ...(settingsUpdate.set || {}) },
        $unset: { [`columnMeta.${key}.lock`]: "", ...(settingsUpdate.unset || {}) }, $inc: { version: 1, [`columnMeta.${key}.writes`]: 1 }
      }, { session });
      if (!res.matchedCount) throw codedError("LOCK_LOST");
      // The value such a record would have had: the old default, converted by the job's own rule (as every existing cell
      // was); if the old default doesn't convert, the new column's default.
      const oldDefault = defaultFor(live.from), cell = hasValue(oldDefault) ? this.ruleOf(live)(oldDefault, null) : null;
      const defaults = await this.writePendingDefaults(live, oldDefault, cell?.ok ? (cell.next === undefined ? oldDefault : cell.next) : defaultFor(next), session, now);
      if (defaults) live.counts = { ...live.counts, defaults };
      const done = { flipRev: rev, flippedAt: now, finishedAt: now, ...(defaults ? { "counts.defaults": defaults } : {}), ...(live.kind === "convert" ? { undoUntil: new Date(now.getTime() + this.options.undoWindowMs) } : {}), backupExpiresAt: new Date(now.getTime() + this.options.backupTtlMs) };
      await this.move(live, "done", done, { session });
      if (live.kind === "undo") {
        const r = await this.jobs.updateOne({ _id: live.undoOf, state: "done" }, { $set: { state: "undone", undoneBy: live._id, updatedAt: now } }, { session });
        if (!r.matchedCount) throw codedError("UNDO_TARGET_CHANGED");
      }
      const c = live.counts, label = column.label || key;
      const summary = live.kind === "undo"
        ? `Restored ${label} to ${describeType(next.type, next.multiple)} (${c.restored} restored, ${c.skipped} edited since and kept${c.missing ? `, ${c.missing} records deleted since` : ""})`
        : `Changed ${label} from ${describeType(column.type, column.multiple)} to ${describeType(next.type, next.multiple)} (${c.changed} values rewritten${c.removed ? `; ${c.removed} records removed since the preview` : ""})`;
      await this.db.collection(COLLECTIONS.activities).insertOne({ ...activityEntry({ workspaceId: board.workspaceId, boardId: board._id, actorUserId: live.createdBy, actorName: live.actorName, action: live.kind === "undo" ? "column.type_restored" : "column.type_changed", entityType: "board", entityId: board._id, summary, changes: [{ field: `columns.${key}.type`, from: describeType(column.type, column.multiple), to: describeType(next.type, next.multiple) }], now }), loggedAt: now }, { session });
      this.fault("publish:beforeCommit");
    });
    this.log(job, "published");
    await this.releaseBackups(job._id).catch(() => {}); // a failure here is repaired by recover()
    await this.onPublished?.(job.boardId);
    return { stop: true };
  }

  // Backup retention (design §5.6, integration spec §6): a backup has NO expiresAt while its job could still need it to
  // restore anything. Only a job that ended well — done (convert or undo), or cancelled with every cell restored (no
  // conflicts) — gets expiresAt = backupExpiresAt (finish + 30 days) on its backups, plus backupsReleasedAt on the job.
  // Failed, paused, cancelling and cancelled-with-conflicts jobs keep their backups indefinitely until a person resolves
  // them (resolveBackups). Idempotent (only backups still without expiresAt are touched); re-run by recover() after a crash.
  async releaseBackups(jobId, { force = false, actor = null } = {}) {
    const job = await this.jobs.findOne({ _id: jobId });
    if (!job || job.backupsReleasedAt) return job;
    if (!force && !releasable(job)) return job;
    const expiresAt = job.backupExpiresAt || new Date(this.now().getTime() + this.options.backupTtlMs);
    await this.backups.updateMany({ jobId: job._id, expiresAt: { $exists: false } }, { $set: { expiresAt } });
    await this.jobs.updateOne({ _id: job._id, backupsReleasedAt: { $exists: false } }, { $set: { backupsReleasedAt: this.now(), backupExpiresAt: expiresAt, ...(actor ? { resolvedBy: actor.userId } : {}) } });
    return this.jobs.findOne({ _id: job._id });
  }

  // A person explicitly resolves a TERMINAL job whose backups are held (cancelled with conflicts): its backups then expire
  // like any other (30 days). Non-terminal jobs (paused, failed) must be resumed or cancelled first.
  async resolveBackups(jobId, actor) {
    const job = await this.jobs.findOne({ _id: jobId });
    if (!job) throw new ApiError(404, "NOT_FOUND", "No such conversion.");
    if (!TERMINAL.has(job.state)) throw new ApiError(409, "NOT_TERMINAL", "Resume or cancel this conversion first.");
    return this.releaseBackups(jobId, { force: true, actor });
  }

  // Start-up (and periodic) recovery, independent of the kill switch:
  //   - a board lock whose job is missing or already terminal is removed (board version + 1), so a column can never stay
  //     read-only because of a crash between two writes that should have been one (they are one transaction; this is
  //     defence in depth, e.g. after a manual database restore);
  //   - jobs that ended well but whose backups have no expiresAt yet get it (crash between publish and releaseBackups).
  // Active jobs with an expired lease need nothing here: the worker's claim takes them over.
  async recover() {
    writeMetrics.count("recovery.runs");
    try {
      const r = await this.recoverNow();
      writeMetrics.count("locks.orphansRepaired", r.repaired.length);
      writeMetrics.count("recovery.backupsReleased", r.released.length);
      writeMetrics.count("recovery.ageLimitCancels", r.expired.length);
      return r;
    } catch (error) { writeMetrics.count("recovery.failures"); throw error; }
  }

  async recoverNow() {
    const repaired = [], released = [], o = this.options, nowMs = this.now().getTime();
    // Bounded (review 34 M4): the boards of active or recently changed jobs, then one page of the rolling full sweep.
    const sweep = (this.recoverySweep ??= { after: null, lastFullAt: -Infinity, pages: 0 });
    const jobBoards = await this.jobs.find({ $or: [{ active: true }, { updatedAt: { $gte: new Date(nowMs - o.recoveryRecentMs) } }] }, { projection: { boardId: 1 }, limit: o.recoveryJobBoards }).toArray();
    const ids = [...new Map(jobBoards.map((j) => [String(j.boardId), j.boardId])).values()];
    const boards = ids.length ? await this.boards.find({ _id: { $in: ids } }, { projection: { _id: 1, columnMeta: 1 } }).toArray() : [];
    if (sweep.after !== null || nowMs - sweep.lastFullAt >= o.recoveryFullSweepMs) {
      const page = await this.boards.find({ columnMeta: { $exists: true }, ...(sweep.after ? { _id: { $gt: sweep.after } } : {}) }, { projection: { _id: 1, columnMeta: 1 }, sort: { _id: 1 }, limit: o.recoverySweepPage }).toArray();
      sweep.pages += 1;
      if (page.length < o.recoverySweepPage) { sweep.after = null; sweep.lastFullAt = nowMs; } else sweep.after = page.at(-1)._id;
      const seen = new Set(boards.map((b) => String(b._id)));
      for (const b of page) if (!seen.has(String(b._id))) boards.push(b);
    }
    for (const b of boards) {
      for (const [key, meta] of Object.entries(b.columnMeta || {})) {
        const lock = meta?.lock;
        if (!lock?.jobId) continue;
        const job = await this.jobs.findOne({ _id: lock.jobId }, { projection: { state: 1, active: 1 } });
        if (job && job.active === true && !TERMINAL.has(job.state)) continue;
        writeMetrics.count("locks.orphansFound");
        const res = await this.boards.updateOne({ _id: b._id, [`columnMeta.${key}.lock.jobId`]: lock.jobId }, { $unset: { [`columnMeta.${key}.lock`]: "" }, $set: { updatedAt: this.now() }, $inc: { version: 1 } });
        if (res.modifiedCount) repaired.push({ boardId: hex(b._id), columnKey: key, jobId: hex(lock.jobId) });
      }
    }
    // The 14-day limit (rollbackAfterMs) also applies to jobs nobody runs any more: a paused or failed job whose lock is
    // older than that is cancelled here (its cells are restored from the backups by the worker), so no column stays
    // read-only for ever. Running jobs check the limit themselves before every step.
    const limit = new Date(this.now().getTime() - this.options.rollbackAfterMs), expired = [];
    for (const j of await this.jobs.find({ active: true, state: { $in: ["paused", "failed"] }, lockedAt: { $lt: limit } }, { projection: { _id: 1, state: 1 }, limit: 200 }).toArray()) {
      const res = await this.jobs.updateOne({ _id: j._id, state: j.state }, { $set: { state: "cancelling", cancelRequested: true, cursor: { lastId: null, pass: 0 }, leaseOwner: null, leaseUntil: null, lastError: { code: "AGE_LIMIT", at: this.now() }, updatedAt: this.now() } });
      if (res.modifiedCount) expired.push(hex(j._id));
    }
    for (const id of expired) this.logger?.warn?.(`[conversion] ${id} reached the 14-day limit while paused or failed: cancelling (originals restored)`);
    const pending = await this.jobs.find({ state: { $in: ["done", "undone", "cancelled"] }, backupsReleasedAt: { $exists: false } }, { projection: { _id: 1 }, limit: 200 }).toArray();
    for (const { _id } of pending) { const j = await this.releaseBackups(_id); if (j?.backupsReleasedAt) released.push(hex(_id)); }
    for (const r of repaired) this.logger?.warn?.(`[conversion] released an orphan lock: board ${r.boardId} column ${r.columnKey} job ${r.jobId}`);
    return { repaired, released, expired };
  }

  log(job, what) { this.logger?.log?.(`[conversion] ${hex(job._id)} ${hex(job.boardId)} ${job.columnKey} ${job.kind} ${what}`); }

  // ---- cancelling: restore this job's backups (compare-and-set on what the job wrote), then release the lock.
  async rollbackBatch(job) {
    const key = job.columnKey, path = `values.${key}`, started = Date.now();
    let finished = false;
    await this.batchTx(job, "restore", async (session, size) => {
      const live = await this.jobs.findOne({ _id: job._id, state: "cancelling", leaseOwner: this.instanceId }, { session });
      if (!live) throw leaseLost();
      const after = live.cursor.lastId;
      const rows = await this.backups.find({ jobId: job._id, ...(after ? { recordId: { $gt: after } } : {}) }, { sort: { recordId: 1 }, limit: size, session }).toArray();
      if (!rows.length) { finished = true; await this.releaseIn(live, "cancelled", {}, session); return; }
      const recs = new Map((await this.records.find({ _id: { $in: rows.map((b) => b.recordId) }, boardId: job.boardId }, { projection: { _id: 1, version: 1, [RUN]: 1, [path]: 1 }, session }).toArray()).map((r) => [hex(r._id), r]));
      const inc = {}, ops = [], conflictIds = [], now = this.now();
      const bump = (k) => { inc[`counts.${k}`] = (inc[`counts.${k}`] || 0) + 1; };
      for (const b of rows) {
        const rec = recs.get(hex(b.recordId));
        if (!rec) { bump("missing"); continue; }
        const value = rec.values?.[key];
        if (b.absent ? value === undefined : exact(value, b.original)) { bump("restored"); continue; } // already restored
        if (!(b.convertedAbsent ? value === undefined : exact(value, b.convertedTo))) { bump("conflicts"); conflictIds.push(b.recordId); continue; } // only lock-ignoring code
        bump("restored");
        ops.push(cellWrite(rec, key, job, now, b.absent ? { unset: true } : { value: b.original }, cellIs(path, value)));
      }
      if (ops.length) { const res = await this.records.bulkWrite(ops, { ordered: true, session }); if (res.matchedCount !== ops.length) throw codedError("CAS_MISMATCH"); }
      this.fault("rollback:afterRestore");
      const update = { $set: { "cursor.lastId": rows.at(-1).recordId, updatedAt: now, leaseUntil: this.later(this.options.leaseMs) }, ...(Object.keys(inc).length ? { $inc: inc } : {}) };
      if (conflictIds.length) update.$push = { conflictIds: { $each: conflictIds.slice(0, this.options.maxConflictIds), $slice: this.options.maxConflictIds } };
      const res = await this.jobs.updateOne({ _id: job._id, state: "cancelling", leaseOwner: this.instanceId }, update, { session });
      if (!res.matchedCount) throw leaseLost();
    });
    if (!finished) writeMetrics.time("conversion.batch", Date.now() - started, "restore");
    if (finished) { this.log(job, "cancelled"); await this.releaseBackups(job._id).catch(() => {}); } // kept when any cell conflicted
    return finished ? { stop: true } : { attemptsReset: true, pause: this.options.idlePauseMs };
  }

  // Ends a job without publishing (blocked / cancelled): removes the lock (board version + 1) and drops `active`.
  async release(job, state, set = {}) {
    await this.boardTx(job, (session) => this.releaseIn(job, state, set, session));
    return { stop: true };
  }

  async releaseIn(job, state, set, session) {
    const now = this.now();
    noteBoardSession(job.boardId, session); // gate rule 4 (doc 25 §20.5): the raw board write below claims the held board
    await this.boards.updateOne({ _id: job.boardId, [`columnMeta.${job.columnKey}.lock.jobId`]: job._id }, { $unset: { [`columnMeta.${job.columnKey}.lock`]: "" }, $set: { updatedAt: now }, $inc: { version: 1, [`columnMeta.${job.columnKey}.writes`]: 1 } }, { session });
    // O10: records created meanwhile without the column get the column's (unchanged) default, as if created normally.
    await this.writePendingDefaults(job, null, defaultFor(job.from), session, now);
    await this.move({ ...job }, state, { finishedAt: now, ...set }, { session });
    const board = { _id: job.boardId, workspaceId: job.workspaceId };
    await this.boardEvent(board, job, state === "blocked" ? "column.conversion_blocked" : "column.conversion_cancelled", state === "blocked" ? `Stopped converting ${job.from?.label || job.columnKey}: nothing was changed` : `Cancelled converting ${job.from?.label || job.columnKey}: the original values were restored`, now, session);
  }

  // O10: the records created while the job ran whose column has a default (job.pendingDefaults, noted by the write guard in
  // the creating transaction) get it now, in the publishing / releasing transaction — only where the cell is still absent.
  //   publish: the old default converted by the job's rule (else the new column's default); a backup { original: old
  //            default, convertedTo: that value } is kept per record, so undo restores the old default exactly like any
  //            converted cell (counts.defaults).
  //   cancel / blocked: the old (unchanged) default, no backup (nothing was converted).
  // Returns how many records got a value.
  async writePendingDefaults(job, oldDefault, value, session, now) {
    const live = await this.jobs.findOne({ _id: job._id }, { session, projection: { pendingDefaults: 1 } });
    const ids = live?.pendingDefaults || [];
    if (!ids.length || !hasValue(value)) return 0;
    const path = `values.${job.columnKey}`;
    const rows = await this.records.find({ _id: { $in: ids }, boardId: job.boardId, [path]: { $exists: false } }, { projection: { _id: 1, version: 1, [RUN]: 1 }, session }).toArray();
    if (!rows.length) return 0;
    if (oldDefault !== null) {
      await this.backups.insertMany(rows.map((r) => ({ _id: new ObjectId(), jobId: job._id, boardId: job.boardId, recordId: r._id, columnKey: job.columnKey, original: oldDefault, absent: false, convertedTo: value, recordVersion: r.version ?? 0, createdAt: now })), { session });
    }
    // Per record (each carries its own conversionRun); in this transaction, so a record changed since the read aborts it
    // (WriteConflict, retried) rather than not matching. updatedBy stays the creator's (as before).
    const res = await this.records.bulkWrite(rows.map((r) => cellWrite(r, job.columnKey, job, now, { value }, { [path]: { $exists: false } }, { by: false })), { ordered: true, session });
    if (res.matchedCount !== rows.length) throw codedError("CAS_MISMATCH");
    return rows.length;
  }

  // ---- Progress (no values; masked examples and record IDs only for someone who can already read the board).
  async status(jobId) {
    const j = await this.jobs.findOne({ _id: jobId });
    if (!j) return null;
    const now = this.now(), total = j.counts.total || 0;
    const percent = { grace: 0, checking: 5, applying: total ? 10 + Math.floor((80 * Math.min(j.counts.scanned, total)) / total) : 10, verifying: 92, publishing: 98 }[j.state] ?? (TERMINAL.has(j.state) ? 100 : null);
    return {
      id: hex(j._id), kind: j.kind, state: j.state, columnKey: j.columnKey, to: describeType(j.target.type, j.target.multiple), percent,
      pass: j.cursor.pass, counts: j.counts, reasons: j.reasons, examples: j.examples, conflicts: j.conflictIds.length, conflictIds: j.conflictIds.map(hex),
      attempts: j.attempts, lastError: j.lastError?.code ?? null, stale: !TERMINAL.has(j.state) && now - j.lockedAt > this.options.staleMs,
      undoAvailable: j.kind === "convert" && j.state === "done" && now < j.undoUntil, undoUntil: j.undoUntil ?? null, createdAt: j.createdAt, finishedAt: j.finishedAt ?? null,
      boardId: hex(j.boardId), from: describeType(j.from.type, j.from.multiple), undoOf: j.undoOf ? hex(j.undoOf) : null, active: j.active === true,
      pendingDefaults: (j.pendingDefaults || []).length,
      removed: j.counts.removed || 0, missing: j.counts.missing || 0, previewTotal: j.counts.previewTotal ?? null,
      cancelRequested: Boolean(j.cancelRequested), resumable: ["paused", "failed"].includes(j.state), cancellable: !TERMINAL.has(j.state) && j.state !== "publishing",
      switchedOff: j.lastError?.code === "SWITCHED_OFF", backupsHeld: !j.backupsReleasedAt && (j.counts.changed || 0) > 0, backupExpiresAt: j.backupsReleasedAt ? j.backupExpiresAt ?? null : null
    };
  }
}

// One conversion write of one cell (apply, cancel restore, O10 defaults), as a bulkWrite operation: compare-and-set on the
// cell (`cas`) and on the version read in the same transaction, version + 1 like every change, and conversionRun
// (conversion/record-version.js) so a person's write based on the version before it isn't refused because of it.
function cellWrite(r, key, job, now, { value, unset = false }, cas, { by = true } = {}) {
  const path = `values.${key}`, w = conversionWrite(r, key);
  const set = { updatedAt: now, ...(by ? { updatedBy: job.createdBy } : {}), ...(w ? w.set : {}), ...(unset ? {} : { [path]: value }) };
  return { updateOne: { filter: { _id: r._id, boardId: job.boardId, ...cas, ...(w ? w.filter : {}) }, update: { ...(unset ? { $unset: { [path]: "" } } : {}), $set: set, $inc: { version: 1 } } } };
}

// D4: a record that existed when the job locked the column (created before the lock; records without createdAt count as old).
const beforeLock = (r, lockedAt) => !(r.createdAt && lockedAt && r.createdAt > lockedAt);

// D4: what the job reports about records that disappeared (deleted, or moved off the board) — informational only; the
// conversion's safety never depends on it (every value that still exists is re-checked; restores never re-insert).
//   convert: removed = (preview's count − pre-lock records at the check) + (pre-lock records at the check − those still there now)
//   undo:    missing = the converted records' backups whose record no longer exists
function removedCounts(job, present, withPrior) {
  if (job.kind === "undo") return { "counts.missing": Math.max(0, (job.counts.priorBackups || 0) - withPrior) };
  const atCheck = job.counts.atCheck || 0, sincePreview = Number.isInteger(job.counts.previewTotal) ? Math.max(0, job.counts.previewTotal - atCheck) : 0;
  return { "counts.removed": sincePreview + Math.max(0, atCheck - present) };
}

function columnOf(board, key) {
  const column = board.columns.find((c) => c.key === key);
  if (!column) throw new ApiError(404, "NOT_FOUND", "This column doesn't exist on the board.");
  return column;
}

// One active conversion per board (design O7): a lock on any other column of the board refuses the start. Enforced
// together with the board-version compare-and-set in lockColumn (two starts that read the same version can't both win).
function assertBoardFree(board) {
  const other = Object.entries(board.columnMeta || {}).find(([, m]) => m?.lock);
  if (other) throw busy("Another column of this board is being converted. Try again when it has finished.", "BOARD_BUSY");
}

// May this job's backups get their 30-day expiry? Only when nothing could still need them to restore a cell.
function releasable(job) {
  if (job.state === "done" || job.state === "undone" || job.state === "blocked") return true;
  if (job.state === "cancelled") return (job.counts?.conflicts || 0) === 0; // deleted records (missing) leave nothing to restore
  return false;
}

function duplicateToBusy(error) {
  if (error?.code === 11000) throw busy("Another conversion is running on this board. Try again when it has finished.", "BOARD_BUSY");
  throw error;
}

// Where Resume sends a paused or failed job (reviewer finding 1: a job that failed in grace/checking must not skip the check).
function resumeTarget(job) {
  if (job.state === "paused") return job.resumeState || "checking";
  const at = job.resumeState;
  if (at === "grace") return "grace"; // the grace period is measured from the lock: it simply ends at once if it has passed
  if (!at || at === "checking") return "checking";
  if (at === "applying") return job.to ? "applying" : "checking";
  if (at === "verifying") return job.to ? "verifying" : "checking";
  if (at === "publishing" || at === "cancelling") return at;
  return "checking";
}

module.exports = { ConversionEngine, Crash, DEFAULTS, TERMINAL, RUNNABLE, TRANSITIONS, SWITCHABLE, publishedColumn, cellRule, exact, cellIs, releasable, resumeTarget, columnPart };
