// Connect deletion cleanup (doc 25 §19, C3.1-4): the durable job collection recordLinkCleanups, its worker and its health summary.
// Called ONLY by RecordLinkService (relations/record-links.js) and by the worker it runs; no service writes a Connect cell itself.
//
// Gate: nothing here runs, reads or writes while JARC_FEATURE_CONNECT_BOARDS is off (the services get no RecordLinkService then,
// the worker is never started and System Health leaves the part out). The collection is created ONLY by the explicit, approved
// script (scripts/record-links-collection.js --apply, approval A1 extended); startup checks it and never creates it.
//
// A job is the durable rest of a deletion whose link work didn't fit (or couldn't run) inside the deleting transaction:
//   kind "records": deleted records (≤ maxRecordIds IDs): inbound (rows by to_record: pull the IDs from the source cells, delete
//                   the rows, one activity entry per changed record) → outbound (their own rows) → done
//   kind "board":   a deleted board: inbound (rows by to_board) → outbound (rows by from_board_column prefix; rows only, the cells went
//                   with the records) → final (inbound once more: records created during the post-commit sweep) → done
//   kind "column":  a deleted Connect column: outbound (its rows by from_board_column) → final ($unset of the key on records that
//                   still hold it, D6) → done
// Every batch is ONE transaction: the rows, the grouped cell pulls, the activity entries and the checkpoint (phase, cursor, counts,
// lease renewal) filtered by leaseOwner — a worker that lost its lease writes nothing. Every step is idempotent by its filter, so a
// crash between batches resumes from the checkpoint and a batch that didn't commit is redone whole.
const { ObjectId } = require("mongodb");
const { WORKER } = require("./link-load");
// G-1 (R4): the cleanup's record writes go through R4's door for Connect-only writes (never a convertible column, never counted,
// so a conversion on another column of the board never refuses them). A batch takes the turns of every board it writes in R4's
// queue BEFORE its transaction opens (runBatch → svc.onBoards), so it never waits for a turn inside an open transaction.
const { connectOnlyUpdate } = require("../conversion/write-guard");

const CLEANUP_COLLECTION = "recordLinkCleanups";
// Provisional limits (doc 25 §19.7 / §22.1): named constants, never environment variables. A RecordLinkService instance may override
// them (tests, staging tuning); the defaults never change.
const CLEANUP_LIMITS = Object.freeze({ immediate: 2000, batch: 500, pauseMS: 200, leaseMS: 60000, maxAttempts: 5, maxRecordIds: 5000 });
// Transaction and pacing protection (doc 25 §22.1). Also constants.
const CLEANUP_TUNING = Object.freeze({
  readMaxTimeMS: 5000,        // every read of a batch
  commitMaxTimeMS: 10000,     // the batch commit
  batchAbandonMS: 15000,      // one batch attempt, far below the 60 s transaction lifetime
  transientRetries: 3,        // our own cap on re-runs of a batch transaction (the driver's 120 s budget is never relied on)
  slowBatchMS: 2000,          // a slower batch (or one that needed a retry) doubles the pause ...
  maxPauseMS: 5000,           // ... up to this
  fastBatchesToHalve: 10,     // ten fast batches in a row halve it again
  backoffBaseMS: 1000,        // per-job retry backoff 1, 2, 4, 8, 16 s (± 20 %)
  backoffMaxMS: 16000,
  stalledMS: 15 * 60 * 1000,  // I6: active without progress for longer
  healthCacheMS: 30000,       // System Health summary cache
  activeListLimit: 1000,      // Q1 bound
  doneRetentionMS: 30 * 24 * 3600 * 1000, // finished jobs are kept 30 days (§19.3), then removed by purgeFinishedJobs
  purgeBatch: 500             // finished jobs removed per round trip
});
const ACTIVE_PHASES = Object.freeze(["inbound", "outbound", "final"]);
const PHASES = Object.freeze([...ACTIVE_PHASES, "done"]);
const SAFE_KEY_PATTERN = "^[A-Za-z0-9_-]{1,100}$";

// Validator: a job, or the single cached --verify status document (_id "verify", doc 25 §21.5). additionalProperties:false on both.
const idOrNull = { bsonType: ["objectId", "null"] };
const JOB_SCHEMA = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "v", "kind", "subject", "key", "phase", "cursor", "counts", "attempts", "lastError", "actor", "leaseOwner", "leaseUntil", "createdAt", "updatedAt", "doneAt"],
  properties: {
    _id: { bsonType: "objectId" },
    v: { bsonType: "int", enum: [1] },
    kind: { enum: ["records", "board", "column"] },
    subject: {
      bsonType: "object", additionalProperties: false, required: ["boardId"],
      properties: { boardId: { bsonType: "objectId" }, recordIds: { bsonType: "array", maxItems: CLEANUP_LIMITS.maxRecordIds, items: { bsonType: "objectId" } }, columnKey: { bsonType: "string", pattern: SAFE_KEY_PATTERN } }
    },
    key: { bsonType: "string", maxLength: 200 },
    phase: { enum: [...PHASES] },
    cursor: idOrNull,
    counts: { bsonType: "object", additionalProperties: false, required: ["rows", "cells", "activity"], properties: { rows: { bsonType: ["int", "long", "double"] }, cells: { bsonType: ["int", "long", "double"] }, activity: { bsonType: ["int", "long", "double"] } } },
    attempts: { bsonType: ["int", "long", "double"] },
    lastError: { bsonType: ["string", "null"], maxLength: 64 },
    actor: { bsonType: "object", additionalProperties: false, required: ["userId", "displayName"], properties: { userId: idOrNull, displayName: { bsonType: ["string", "null"], maxLength: 200 } } },
    leaseOwner: { bsonType: ["string", "null"], maxLength: 100 },
    leaseUntil: { bsonType: ["date", "null"] },
    createdAt: { bsonType: "date" },
    updatedAt: { bsonType: "date" },
    doneAt: { bsonType: ["date", "null"] }
  }
};
const STATUS_SCHEMA = {
  bsonType: "object",
  additionalProperties: false,
  required: ["_id", "v", "kind", "at", "exitCode", "durationMs", "invariants", "boards"],
  properties: {
    _id: { enum: ["verify"] },
    v: { bsonType: "int", enum: [1] },
    kind: { enum: ["status"] },
    at: { bsonType: "date" },
    exitCode: { bsonType: "int", enum: [0, 1, 2] },
    durationMs: { bsonType: ["int", "long", "double"] },
    invariants: { bsonType: "object", additionalProperties: false, properties: Object.fromEntries(["I1", "I2", "I3", "I4", "I5", "I6"].map((k) => [k, { bsonType: ["int", "long", "double"] }])) },
    boards: { bsonType: ["int", "long", "double"] }
  }
};
const CLEANUP_VALIDATOR = Object.freeze({ $jsonSchema: { oneOf: [JOB_SCHEMA, STATUS_SCHEMA] } });
const CLEANUP_VALIDATION = Object.freeze({ validationLevel: "strict", validationAction: "error" });
// Indexes (doc 25 §19.3 as amended by §21.4; the explain evidence is in doc 25 §19.3):
//   uniq_key  idempotent insert (one job per subject; 11000 / an existing key = already queued)
//   pending   { phase, leaseUntil, doneAt:-1 } — lease acquisition and retry scheduling (phase ∈ active, leaseUntil null or ≤ now),
//             the active-job list (Q1, phase prefix) and the done-job reads of System Health (Q2 count since, Q3 newest), both with
//             phase "done" + leaseUntil null equality, so doneAt is a range / sort on the index (no in-memory sort, no third index).
// Original proposal (§19.3, before the amendment): pending { phase:1, leaseUntil:1 } (PENDING_ORIGINAL; kept for the record only).
const PENDING_ORIGINAL = Object.freeze({ phase: 1, leaseUntil: 1 });
const CLEANUP_INDEXES = Object.freeze([
  Object.freeze({ name: "uniq_key", key: Object.freeze({ key: 1 }), unique: true }),
  Object.freeze({ name: "pending", key: Object.freeze({ phase: 1, leaseUntil: 1, doneAt: -1 }) })
]);

const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === "object" && !(v instanceof Date) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
// Index keys are ORDERED (a compound index with another field order is a different index).
const sameKey = (a, b) => JSON.stringify(Object.entries(a || {})) === JSON.stringify(Object.entries(b || {}));

// → { ok, reason, created }. create false: verify only (never creates anything). Never changes what differs.
async function inspectCleanups(db, { create }) {
  const created = [];
  try {
    let [info] = await db.listCollections({ name: CLEANUP_COLLECTION }).toArray();
    if (!info) {
      if (!create) return { ok: false, reason: "cleanups-missing", created };
      try { await db.createCollection(CLEANUP_COLLECTION, { validator: CLEANUP_VALIDATOR, ...CLEANUP_VALIDATION }); created.push(CLEANUP_COLLECTION); }
      catch (error) { if (error?.code !== 48) throw error; }
      [info] = await db.listCollections({ name: CLEANUP_COLLECTION }).toArray();
      if (!info) return { ok: false, reason: "cleanups-missing", created };
    }
    const o = info.options || {};
    if (!same(o.validator || null, CLEANUP_VALIDATOR) || o.validationLevel !== CLEANUP_VALIDATION.validationLevel || o.validationAction !== CLEANUP_VALIDATION.validationAction) return { ok: false, reason: "cleanups-validator-differs", created };
    const existing = new Map((await db.collection(CLEANUP_COLLECTION).listIndexes().toArray()).map((i) => [i.name, i]));
    for (const spec of CLEANUP_INDEXES) {
      const have = existing.get(spec.name);
      if (!have) {
        if (!create) return { ok: false, reason: `cleanups-index-missing:${spec.name}`, created };
        const { key, ...options } = spec;
        await db.collection(CLEANUP_COLLECTION).createIndex(key, options);
        created.push(spec.name);
        continue;
      }
      if (!sameKey(have.key, spec.key) || Boolean(have.unique) !== Boolean(spec.unique) || have.expireAfterSeconds !== undefined) return { ok: false, reason: `cleanups-index-differs:${spec.name}`, created };
    }
    const after = new Set((await db.collection(CLEANUP_COLLECTION).listIndexes().toArray()).map((i) => i.name));
    const absent = CLEANUP_INDEXES.filter((s) => !after.has(s.name)).map((s) => s.name);
    if (absent.length) return { ok: false, reason: `cleanups-index-missing:${absent[0]}`, created };
    return { ok: true, reason: null, created };
  } catch (error) {
    return { ok: false, reason: `error:${error?.codeName || error?.name || "Error"}`, created }; // class only, never a message
  }
}
async function checkRecordLinkCleanups(db) { return inspectCleanups(db, { create: false }); }
async function ensureRecordLinkCleanups(db) { return inspectCleanups(db, { create: true }); }

// Error class for lastError / metrics: a known code name or the error's class, never a message or a value.
const ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
function errorClass(error) {
  const label = error?.hasErrorLabel?.("TransientTransactionError") ? "TransientTransactionError" : null;
  const c = error?.codeName || (error?.code && typeof error.code === "string" ? error.code : null) || label || error?.name || "Error";
  return ERROR_CLASS.test(String(c)) ? String(c) : "other";
}
class CleanupError extends Error { constructor(code) { super(code); this.name = "CleanupError"; this.codeName = code; } }

const hexOf = (v) => (typeof v === "string" ? v : v?.toHexString?.());
const actorOf = (actor) => ({ userId: actor?.userId instanceof ObjectId ? actor.userId : (typeof actor?.userId === "string" && /^[0-9a-f]{24}$/.test(actor.userId) ? new ObjectId(actor.userId) : null), displayName: typeof actor?.displayName === "string" ? actor.displayName.slice(0, 200) : null });
const FIRST_PHASE = Object.freeze({ records: "inbound", board: "inbound", column: "outbound" });
const jobKey = { board: (boardId) => `board:${hexOf(boardId)}`, column: (boardId, key) => `column:${hexOf(boardId)}:${key}`, records: () => `records:${new ObjectId().toHexString()}` };

function newJob(kind, subject, key, actor, now) {
  return { _id: new ObjectId(), v: 1, kind, subject, key, phase: FIRST_PHASE[kind], cursor: null, counts: { rows: 0, cells: 0, activity: 0 }, attempts: 0, lastError: null, actor: actorOf(actor), leaseOwner: null, leaseUntil: null, createdAt: now, updatedAt: now, doneAt: null };
}

// Inserts the job INSIDE the caller's transaction (so a committed delete always has its job and a rolled-back one never does).
// An active job with the same key = already queued (idempotent); a finished one with the same key (a column key retired, restored
// and deleted again) is started over. → the job document.
// Two concurrent queues of one key (review 30 M-2): the loser's insert fails with 11000 (or a WriteConflict). Inside a transaction
// the server has aborted it then, so the 11000 is relabelled TransientTransactionError and withTransaction re-runs the caller's
// whole transaction, whose findOne now sees the committed job ("already queued"). Without a session: read the winner's job.
async function queueJob(col, job, session) {
  const existing = await col.findOne({ key: job.key }, { session });
  if (!existing) {
    try { await col.insertOne(job, { session }); return job; }
    catch (error) {
      if (error?.code !== 11000) throw error;
      if (session?.inTransaction?.()) { error.addErrorLabel?.("TransientTransactionError"); throw error; }
      const winner = await col.findOne({ key: job.key });
      if (!winner) throw error;
      return winner;
    }
  }
  if (existing.phase !== "done") return existing;
  const reset = { phase: job.phase, cursor: null, counts: { rows: 0, cells: 0, activity: 0 }, attempts: 0, lastError: null, actor: job.actor, leaseOwner: null, leaseUntil: null, updatedAt: job.updatedAt, doneAt: null, subject: job.subject };
  await col.updateOne({ _id: existing._id, phase: "done" }, { $set: reset }, { session });
  return { ...existing, ...reset };
}

const sleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });
const jitter = (ms) => Math.round(ms * (0.8 + Math.random() * 0.4));
const backoffMS = (attempts) => jitter(Math.min(CLEANUP_TUNING.backoffMaxMS, CLEANUP_TUNING.backoffBaseMS * 2 ** Math.max(0, attempts - 1)));

// Lease acquisition (index `pending`): an active job that isn't held (attempts < maxAttempts) whose lease is free or expired
// (leaseUntil null or ≤ now; a failed attempt sets leaseUntil = now + backoff with no owner = retry scheduling).
function acquireFilter(now, limits) {
  return { phase: { $in: [...ACTIVE_PHASES] }, $or: [{ leaseUntil: null }, { leaseUntil: { $lte: now } }], attempts: { $lt: limits.maxAttempts } };
}

// One phase step of one job, inside the batch transaction. → { rows, cells, activity, next: { phase, cursor } }.
async function phaseStep(svc, job, session, limits) {
  const ro = { session, maxTimeMS: CLEANUP_TUNING.readMaxTimeMS };
  const proj = { _id: 1, fromRecordId: 1, fromBoardId: 1, columnKey: 1, toRecordId: 1 };
  const boardId = job.subject.boardId;
  const pulls = async (rows, summary) => {
    if (!rows.length) return { rows: 0, cells: 0, activity: 0 };
    const p = await svc.pullRows(rows, session, { actor: job.actor, summary });
    await svc.links.deleteMany({ _id: { $in: rows.map((r) => r._id) } }, { session });
    return { rows: rows.length, cells: p.cells, activity: p.activity };
  };
  const dropRows = async (rows) => { if (rows.length) await svc.links.deleteMany({ _id: { $in: rows.map((r) => r._id) } }, { session }); return { rows: rows.length, cells: 0, activity: 0 }; };
  if (job.kind === "records") {
    const ids = job.subject.recordIds || [];
    if (job.phase === "inbound") {
      const rows = await svc.links.find({ toRecordId: { $in: ids } }, { ...ro, limit: limits.batch, projection: proj, hint: "to_record" }).toArray();
      return rows.length ? { ...(await pulls(rows, "Linked record deleted")), next: { phase: "inbound", cursor: null } } : { rows: 0, cells: 0, activity: 0, next: { phase: "outbound", cursor: null } };
    }
    if (job.phase === "outbound") {
      const rows = await svc.links.find({ fromRecordId: { $in: ids } }, { ...ro, limit: limits.batch, projection: { _id: 1 }, hint: "uniq_link" }).toArray();
      return rows.length ? { ...(await dropRows(rows)), next: { phase: "outbound", cursor: null } } : { rows: 0, cells: 0, activity: 0, next: { phase: "done", cursor: null } };
    }
  }
  if (job.kind === "board") {
    if (job.phase === "inbound" || job.phase === "final") {
      const after = job.cursor || new ObjectId("000000000000000000000000");
      const rows = await svc.links.find({ toBoardId: boardId, _id: { $gt: after } }, { ...ro, sort: { toBoardId: 1, _id: 1 }, limit: limits.batch, projection: proj, hint: "to_board" }).toArray();
      if (rows.length) return { ...(await pulls(rows, "Linked board deleted")), next: { phase: job.phase, cursor: rows.at(-1)._id } };
      return { rows: 0, cells: 0, activity: 0, next: { phase: job.phase === "inbound" ? "outbound" : "done", cursor: null } };
    }
    if (job.phase === "outbound") {
      const rows = await svc.links.find({ fromBoardId: boardId }, { ...ro, sort: { fromBoardId: 1, columnKey: 1, _id: 1 }, limit: limits.batch, projection: { _id: 1 }, hint: "from_board_column" }).toArray();
      return rows.length ? { ...(await dropRows(rows)), next: { phase: "outbound", cursor: null } } : { rows: 0, cells: 0, activity: 0, next: { phase: "final", cursor: null } };
    }
  }
  if (job.kind === "column") {
    const key = job.subject.columnKey;
    if (job.phase === "outbound") {
      const rows = await svc.links.find({ fromBoardId: boardId, columnKey: key }, { ...ro, sort: { fromBoardId: 1, columnKey: 1, _id: 1 }, limit: limits.batch, projection: { _id: 1 }, hint: "from_board_column" }).toArray();
      return rows.length ? { ...(await dropRows(rows)), next: { phase: "outbound", cursor: null } } : { rows: 0, cells: 0, activity: 0, next: { phase: "final", cursor: null } };
    }
    if (job.phase === "final") {
      // D6 final cell pass: records that still hold the retired key (a write that raced the delete). Skipped when the key is a live
      // column again (it can't be while this job runs: re-adding it is refused 409 CLEANUP_PENDING).
      const board = await svc.db.collection("boards").findOne({ _id: boardId }, { ...ro, projection: { columns: 1 } });
      if (board && (board.columns || []).some((c) => c.key === key)) return { rows: 0, cells: 0, activity: 0, next: { phase: "done", cursor: null } };
      const field = `values.${key}`;
      const held = await svc.records.find({ boardId, [field]: { $exists: true } }, { ...ro, limit: limits.batch, projection: { _id: 1 } }).toArray();
      if (!held.length) return { rows: 0, cells: 0, activity: 0, next: { phase: "done", cursor: null } };
      const res = await svc.onBoard(boardId, () => svc.records.updateMany({ _id: { $in: held.map((d) => d._id) }, boardId, [field]: { $exists: true } }, connectOnlyUpdate({ $unset: { [field]: "" }, $inc: { version: 1 }, $set: { updatedAt: svc.now() } }, [key]), { session }));
      return { rows: 0, cells: res.modifiedCount, activity: 0, next: { phase: "final", cursor: null } };
    }
  }
  return { rows: 0, cells: 0, activity: 0, next: { phase: "done", cursor: null } };
}

// The boards one batch of this job will write records on (review of e8f9584, item 4): read BEFORE the transaction, with the same
// filters as phaseStep, so the batch takes them all up front in one gate call (svc.onBoards: R4's queue, ascending) and never waits
// for a board turn inside an open transaction. Row deletes (outbound phases) write no record: no board. → [board hex].
async function batchBoards(svc, jobId, limits) {
  const job = await svc.cleanups.findOne({ _id: jobId, leaseOwner: svc.workerId }, { maxTimeMS: CLEANUP_TUNING.readMaxTimeMS });
  if (!job) return [];
  const ro = { maxTimeMS: CLEANUP_TUNING.readMaxTimeMS, limit: limits.batch, projection: { _id: 0, fromBoardId: 1 } };
  const boardId = job.subject.boardId;
  let rows = [];
  if (job.kind === "records" && job.phase === "inbound") rows = await svc.links.find({ toRecordId: { $in: job.subject.recordIds || [] } }, { ...ro, hint: "to_record" }).toArray();
  else if (job.kind === "board" && (job.phase === "inbound" || job.phase === "final")) rows = await svc.links.find({ toBoardId: boardId, _id: { $gt: job.cursor || new ObjectId("000000000000000000000000") } }, { ...ro, sort: { toBoardId: 1, _id: 1 }, hint: "to_board" }).toArray();
  else if (job.kind === "column" && job.phase === "final") return [hexOf(boardId)];
  return [...new Set(rows.map((r) => hexOf(r.fromBoardId)))];
}
const scopeMiss = (error) => error?.name === "GateScopeError" || (error?.code === "GATE_SCOPE" && Array.isArray(error.asked));
const SCOPE_REPLANS = 5;

// One batch of one leased job: ONE transaction holding the phase step and the lease-filtered checkpoint, inside ONE gate call that
// holds every board the batch writes (taken before the transaction opens). A board the plan missed (rows changed between the plan
// read and the transaction) → the gate's scope error, nothing written → planned again (at most SCOPE_REPLANS), then the failure is
// recorded as for any failed batch. DIRECT_GATE (scripts, unit tests): no plan read, as before. → { done, retried }.
async function runBatch(svc, jobId, limits) {
  if (svc.gate?.kind === "direct") return runBatchIn(svc, jobId, limits);
  for (let attempt = 1; ; attempt += 1) {
    const boards = await batchBoards(svc, jobId, limits);
    try { return await (boards.length ? svc.onBoards(boards, () => runBatchIn(svc, jobId, limits)) : runBatchIn(svc, jobId, limits)); }
    catch (error) { if (!scopeMiss(error) || attempt >= SCOPE_REPLANS) throw error; }
  }
}
async function runBatchIn(svc, jobId, limits) {
  const started = Date.now();
  let tries = 0;
  const result = await svc.connection.withTransaction(async (session) => {
    tries += 1;
    if (tries > 1 + CLEANUP_TUNING.transientRetries) throw new CleanupError("TransientRetriesExceeded");
    if (Date.now() - started > CLEANUP_TUNING.batchAbandonMS) throw new CleanupError("BatchTimeout");
    const job = await svc.cleanups.findOne({ _id: jobId, leaseOwner: svc.workerId }, { session, maxTimeMS: CLEANUP_TUNING.readMaxTimeMS });
    if (!job) throw new CleanupError("LeaseLost");
    const step = await phaseStep(svc, job, session, limits);
    await svc.step("before-batch-commit");
    const now = svc.now(), done = step.next.phase === "done";
    // attempts counts CONSECUTIVE failures (review 30 I-2): a committed batch is progress, so it resets the count. A job is held only
    // when the same batch keeps failing, never because transient failures were spread over a long run.
    const set = done
      ? { phase: "done", cursor: null, attempts: 0, leaseOwner: null, leaseUntil: null, doneAt: now, updatedAt: now }
      : { phase: step.next.phase, cursor: step.next.cursor, attempts: 0, leaseUntil: new Date(now.getTime() + limits.leaseMS), updatedAt: now };
    const ck = await svc.cleanups.updateOne({ _id: jobId, leaseOwner: svc.workerId }, { $set: set, $inc: { "counts.rows": step.rows, "counts.cells": step.cells, "counts.activity": step.activity } }, { session });
    if (ck.matchedCount !== 1) throw new CleanupError("LeaseLost"); // aborts the whole batch: a stale worker writes nothing
    return { done };
  }, { maxCommitTimeMS: CLEANUP_TUNING.commitMaxTimeMS });
  return { ...result, retried: tries > 1, ms: Date.now() - started };
}

// A failed attempt: attempts + 1 (consecutive: every committed batch resets it to 0), lastError = class only, lease released with the backoff as the retry time (filtered by our lease,
// so a worker that lost the job records nothing). attempts ≥ maxAttempts → held: never dropped, never retried until --resume.
async function recordFailure(svc, jobId, error) {
  const job = await svc.cleanups.findOne({ _id: jobId, leaseOwner: svc.workerId }, { projection: { attempts: 1 } }).catch(() => null);
  if (!job) return;
  const attempts = (job.attempts || 0) + 1, now = svc.now();
  await svc.cleanups.updateOne({ _id: jobId, leaseOwner: svc.workerId }, { $set: { attempts, lastError: errorClass(error), leaseOwner: null, leaseUntil: new Date(now.getTime() + backoffMS(attempts)), updatedAt: now } }).catch(() => {});
}

// The worker loop. until "idle": returns when no job can be taken now. → { jobs, batches, waiting }.
//   waiting: true when readiness is off (the worker never starts then; jobs wait and resume once it passes).
// A failed batch is recorded on the job and rethrown (the background worker catches it and carries on with the next pass).
async function runCleanups(svc, { until = "idle", stop = () => false } = {}) {
  const out = { jobs: 0, batches: 0, waiting: false };
  const limits = svc.limits;
  let pause = limits.pauseMS, fast = 0;
  for (;;) {
    if (stop()) return out;
    if (!svc.ready()) { out.waiting = true; return out; }
    const now = svc.now();
    const leased = await svc.cleanups.findOneAndUpdate(acquireFilter(now, limits), { $set: { leaseOwner: svc.workerId, leaseUntil: new Date(now.getTime() + limits.leaseMS), updatedAt: now } }, { returnDocument: "after", hint: "pending", maxTimeMS: CLEANUP_TUNING.readMaxTimeMS });
    const job = leased && leased.value !== undefined && !leased._id ? leased.value : leased; // driver 5 / 6 shapes
    if (!job) return out;
    out.jobs += 1;
    try {
      for (;;) {
        if (stop()) return out; // between batches only (Railway SIGTERM): the lease expires, nothing half-written
        // §22.2 back-pressure: while relationship writes / batches are slow, retries rose or (with R4) the board queue waits, sleep
        // and look again — at most LOAD_BOUNDS.maxPausePerBatchMS, then one batch runs anyway (slowed, never stalled).
        if (svc.load) { const w = await svc.load.beforeBatch({ stop, sleep: svc.loadSleep || sleep }); if (w.waitedMS) out.loadWaitMS = (out.loadWaitMS || 0) + w.waitedMS; if (stop()) return out; }
        await svc.step("before-batch");
        let r;
        try { r = await WORKER.run(true, () => runBatch(svc, job._id, limits)); }
        catch (error) { if (error?.codeName !== "LeaseLost") svc.load?.failure("batch", errorClass(error)); throw error; }
        svc.load?.observe("batch", r.ms);
        if (r.retried) svc.load?.retry("batch", "TransientTransactionError");
        out.batches += 1;
        await svc.step("after-batch");
        if (r.done) break;
        if (r.ms > CLEANUP_TUNING.slowBatchMS || r.retried) { pause = Math.min(CLEANUP_TUNING.maxPauseMS, Math.max(1, pause) * 2); fast = 0; }
        else if (++fast >= CLEANUP_TUNING.fastBatchesToHalve) { pause = Math.max(limits.pauseMS, Math.floor(pause / 2)); fast = 0; }
        if (pause) await sleep(pause);
      }
    } catch (error) {
      if (error?.codeName === "LeaseLost") continue; // another worker owns it now: move on
      await recordFailure(svc, job._id, error);
      throw error;
    }
    if (until !== "idle") return out;
  }
}

// Retention (doc 25 §19.3, review 30 M-4): removes FINISHED jobs whose doneAt is older than the retention, in batches (index
// `pending`: phase "done" + leaseUntil null equality, doneAt range — no collection scan), with a pause between batches. Active jobs
// and the "verify" status document never match (phase "done" only). Run by scripts/record-links-reconcile.js --purge-done (an
// explicit, approved maintenance step, like --resume); dryRun → counts only. No TTL index: the startup check accepts exactly the
// two A1-approved indexes and refuses any with expireAfterSeconds, so a TTL would need a new approval and would delete
// unpaced on Atlas Flex. → { due, removed }
async function purgeFinishedJobs(db, { now = new Date(), olderThanMS = CLEANUP_TUNING.doneRetentionMS, batch = CLEANUP_TUNING.purgeBatch, pauseMS = 200, dryRun = false } = {}) {
  const col = db.collection(CLEANUP_COLLECTION);
  const filter = { phase: "done", leaseUntil: null, doneAt: { $lt: new Date(now.getTime() - olderThanMS) } };
  if (dryRun) return { due: await col.countDocuments(filter, { hint: "pending", maxTimeMS: CLEANUP_TUNING.readMaxTimeMS }), removed: 0 };
  let removed = 0;
  for (;;) {
    const ids = (await col.find(filter, { projection: { _id: 1 }, limit: batch, hint: "pending", maxTimeMS: CLEANUP_TUNING.readMaxTimeMS }).toArray()).map((d) => d._id);
    if (!ids.length) break;
    removed += (await col.deleteMany({ _id: { $in: ids }, ...filter })).deletedCount;
    if (ids.length < batch) break;
    if (pauseMS) await sleep(pauseMS);
  }
  return { due: removed, removed };
}

// System Health (doc 25 §21.2 / §21.4): indexed or metadata reads only (Q1 active set, Q2 done in 24 h, Q3 newest done, Q4 the cached
// verify status, Q5 recordLinks metadata count). Counts, words, ages and the jobs' own _id only — never a board, record or column
// ID, a name, a value or an actor.
async function cleanupHealth(db, { now = new Date(), limits = CLEANUP_LIMITS, ready = { ok: true, reason: null }, linksCollection } = {}) {
  const col = db.collection(CLEANUP_COLLECTION);
  const t = now.getTime();
  const [active, completed24h, last, verify, rows] = await Promise.all([
    col.find({ phase: { $in: [...ACTIVE_PHASES] } }, { projection: { kind: 1, phase: 1, attempts: 1, lastError: 1, counts: 1, createdAt: 1, updatedAt: 1, leaseUntil: 1, leaseOwner: 1 }, limit: CLEANUP_TUNING.activeListLimit, hint: "pending", maxTimeMS: CLEANUP_TUNING.readMaxTimeMS }).toArray(),
    col.countDocuments({ phase: "done", leaseUntil: null, doneAt: { $gte: new Date(t - 24 * 3600 * 1000) } }, { hint: "pending", maxTimeMS: CLEANUP_TUNING.readMaxTimeMS }),
    col.findOne({ phase: "done", leaseUntil: null }, { sort: { doneAt: -1 }, projection: { doneAt: 1 }, hint: "pending", maxTimeMS: CLEANUP_TUNING.readMaxTimeMS }),
    col.findOne({ _id: "verify" }, { maxTimeMS: CLEANUP_TUNING.readMaxTimeMS }),
    linksCollection ? linksCollection.estimatedDocumentCount() : null
  ]);
  const held = active.filter((j) => (j.attempts || 0) >= limits.maxAttempts);
  const running = active.filter((j) => !held.includes(j) && j.leaseOwner && j.leaseUntil && j.leaseUntil.getTime() > t);
  const pending = active.filter((j) => !held.includes(j) && !running.includes(j));
  const oldest = pending.reduce((m, j) => Math.min(m, j.createdAt?.getTime?.() ?? t), t);
  const oldestPendingAgeSec = pending.length ? Math.round((t - oldest) / 1000) : 0;
  const integrityAge = verify?.at ? t - verify.at.getTime() : null;
  const integrity = !verify ? "unknown" : verify.exitCode === 0 ? "clean" : verify.exitCode === 2 ? "pending" : "drift";
  const stale = integrityAge === null || integrityAge > 26 * 3600 * 1000;
  const status = !ready.ok ? "unavailable"
    : held.length || oldestPendingAgeSec >= CLEANUP_TUNING.stalledMS / 1000 || integrity === "drift" || stale || active.length >= CLEANUP_TUNING.activeListLimit ? "degraded" : "healthy";
  const code = (v) => (typeof v === "string" && ERROR_CLASS.test(v) ? v : v ? "other" : null);
  return {
    enabled: true, ready: Boolean(ready.ok), status,
    jobs: { pending: pending.length, running: running.length, held: held.length, completed24h, active: active.length >= CLEANUP_TUNING.activeListLimit ? `${CLEANUP_TUNING.activeListLimit}+` : active.length },
    oldestPendingAgeSec,
    retries: active.reduce((n, j) => n + (j.attempts || 0), 0),
    lastSuccessAt: last?.doneAt ? last.doneAt.toISOString() : null,
    integrity: { result: integrity, at: verify?.at ? verify.at.toISOString() : null, exitCode: verify ? verify.exitCode : null, invariants: verify?.invariants ? Object.fromEntries(Object.entries(verify.invariants).filter(([k, v]) => /^I[1-6]$/.test(k) && Number.isFinite(v))) : null },
    rows,
    active: active.sort((a, b) => (b.createdAt?.getTime?.() || 0) - (a.createdAt?.getTime?.() || 0)).slice(0, 20).map((j) => ({ jobId: hexOf(j._id), kind: j.kind, phase: j.phase, ageSec: Math.round((t - (j.createdAt?.getTime?.() ?? t)) / 1000), attempts: j.attempts || 0, lastError: code(j.lastError), progress: { rows: j.counts?.rows || 0, cells: j.counts?.cells || 0, activity: j.counts?.activity || 0 } }))
  };
}

module.exports = {
  CLEANUP_COLLECTION, CLEANUP_LIMITS, CLEANUP_TUNING, CLEANUP_VALIDATOR, CLEANUP_VALIDATION, CLEANUP_INDEXES, PENDING_ORIGINAL, ACTIVE_PHASES,
  checkRecordLinkCleanups, ensureRecordLinkCleanups, cleanupHealth, runCleanups, purgeFinishedJobs, queueJob, newJob, jobKey, errorClass, CleanupError, acquireFilter
};
