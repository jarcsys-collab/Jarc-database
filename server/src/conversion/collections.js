// Column conversion engine (G4): the two collections, their validators and their indexes.
//
// Not part of db/bootstrap.js: start-up never creates them. They are created by the deployment script
// (scripts/conversion-collections.js --apply) BEFORE the code that uses them is deployed; the conversion service's
// self-check (services/conversion-service.js) refuses to start jobs while they are missing or differ.
//
//   columnConversionJobs     one document per conversion or undo job: state, cursor, counts, actor, timestamps. NO cell values
//                            (masked examples only, at most 3 × 20 characters). Kept as the audit record (no TTL).
//   columnConversionBackups  one document per CHANGED cell: the value before and the value written. Never exposed, logged or
//                            exported. expiresAt is set only when the job ended well (30 days after its end); until then
//                            the TTL index can't remove them.
const { COLLECTIONS } = require("../db/bootstrap");
const { CONVERSION_JOBS, MAX_PENDING_DEFAULTS } = require("./write-guard");

const CONVERSION_COLLECTIONS = Object.freeze({ jobs: CONVERSION_JOBS, backups: "columnConversionBackups" });

const STATES = Object.freeze(["grace", "checking", "applying", "verifying", "publishing", "paused", "failed", "cancelling", "blocked", "done", "cancelled", "undone"]);
const COLUMN_KEY_PATTERN = "^[A-Za-z0-9_-]{1,100}$"; // validation/common.js SAFE_KEY
const count = { bsonType: "number", minimum: 0 };
const date = { bsonType: "date" };
const oid = { bsonType: "objectId" };

const JOB_VALIDATOR = Object.freeze({
  $jsonSchema: {
    bsonType: "object",
    required: ["_id", "schemaVersion", "kind", "workspaceId", "boardId", "columnKey", "state", "from", "target", "cursor", "counts", "createdBy", "createdAt", "updatedAt", "lockedAt"],
    additionalProperties: false,
    properties: {
      _id: oid,
      schemaVersion: { enum: [1] },
      kind: { enum: ["convert", "undo"] },
      workspaceId: oid, boardId: oid,
      columnKey: { bsonType: "string", pattern: COLUMN_KEY_PATTERN },
      active: { enum: [true] }, // present only while the job is not terminal (uniq_active_board: one active job per board)
      state: { enum: [...STATES] },
      resumeState: { enum: [...STATES] },
      from: { bsonType: "object" }, // the full column definition before (the restore source)
      to: { bsonType: ["object", "null"] }, // the full definition to publish (filled by the check phase)
      target: { bsonType: "object", required: ["type", "multiple"], additionalProperties: false, properties: { type: { bsonType: "string", maxLength: 40 }, multiple: { bsonType: "bool" } } },
      previewToken: { bsonType: ["string", "null"], pattern: "^[0-9a-f]{32}$" },
      lockWrites: count, // board.columnMeta.<key>.writes when the lock was set (O9: re-checked after the grace period)
      // O10: records created while the job runs whose converting column has a default: the engine writes it at the end.
      pendingDefaults: { bsonType: "array", maxItems: MAX_PENDING_DEFAULTS, items: oid },
      expectedBoardVersion: count,
      undoOf: oid, undoneBy: oid,
      rev: count, flipRev: count,
      cursor: { bsonType: "object", required: ["lastId", "pass"], additionalProperties: false, properties: { lastId: { bsonType: ["objectId", "null"] }, pass: count } },
      counts: { bsonType: "object", additionalProperties: count },
      reasons: { bsonType: "object", additionalProperties: count },
      examples: { bsonType: "array", maxItems: 3, items: { bsonType: "string", maxLength: 20 } }, // masked (digits → 9, letters → a)
      conflictIds: { bsonType: "array", maxItems: 100, items: oid },
      attempts: count,
      lastError: { bsonType: ["object", "null"], additionalProperties: false, properties: { code: { bsonType: "string", maxLength: 64 }, at: date } },
      leaseOwner: { bsonType: ["string", "null"], maxLength: 120 },
      leaseUntil: { bsonType: ["date", "null"] },
      cancelRequested: { bsonType: "bool" }, pauseRequested: { bsonType: "bool" },
      createdBy: oid,
      actorName: { bsonType: ["string", "null"], maxLength: 200 },
      resumedBy: { bsonType: "array", maxItems: 50, items: oid },
      createdAt: date, updatedAt: date, lockedAt: date, flippedAt: date, finishedAt: date, undoUntil: date, backupExpiresAt: date,
      backupsReleasedAt: date, // set once this job's backups got their expiresAt (the job ended well, or a person resolved it)
      resolvedBy: oid // who released the backups of a job that ended with conflicts (explicit resolution)
    }
  }
});

const BACKUP_VALIDATOR = Object.freeze({
  $jsonSchema: {
    bsonType: "object",
    // expiresAt is NOT required: it is absent until the job ends well (engine.js releaseBackups), so the TTL index can never
    // remove the only copy of a value an incomplete, failed, paused or conflicted job may still have to restore.
    required: ["_id", "jobId", "boardId", "recordId", "columnKey", "absent", "createdAt"],
    additionalProperties: false,
    properties: {
      _id: oid, jobId: oid, boardId: oid, recordId: oid,
      columnKey: { bsonType: "string", pattern: COLUMN_KEY_PATTERN },
      original: {}, // the stored value before (any JSON value); missing when absent is true
      absent: { bsonType: "bool" }, // the record had no value for the key at all (restore = $unset)
      convertedTo: {}, // the value the job wrote: the compare-and-set target of undo and rollback
      convertedAbsent: { bsonType: "bool" }, // the job removed the value (an undo restoring "no value"); then no convertedTo
      recordVersion: count,
      createdAt: date, expiresAt: date // TTL (index "expires", expireAfterSeconds 0); documents without it never expire
    }
  }
});

const VALIDATION = Object.freeze({ validationLevel: "strict", validationAction: "error" });

// 4 secondary indexes. uniq_active_board: at most ONE active job per BOARD (owner requirement), which implies one per
// column; it replaces the prototype's uniq_active_column { boardId, columnKey } (a strict subset of its guarantee, so
// keeping both would only cost writes and space). The script removes the obsolete one where a local database has it.
const CONVERSION_INDEXES = Object.freeze({
  [CONVERSION_COLLECTIONS.jobs]: Object.freeze([
    { name: "uniq_active_board", key: { boardId: 1 }, unique: true, partialFilterExpression: { active: true } },
    { name: "board_column_history", key: { boardId: 1, columnKey: 1, createdAt: -1 } }
  ]),
  [CONVERSION_COLLECTIONS.backups]: Object.freeze([
    { name: "uniq_job_record", key: { jobId: 1, recordId: 1 }, unique: true },
    { name: "expires", key: { expiresAt: 1 }, expireAfterSeconds: 0 }
  ]),
  // Not new in production (it exists there while API tokens are on); the scans need it, so it is ensured with the same spec.
  [COLLECTIONS.records]: Object.freeze([{ name: "board_id", key: { boardId: 1, _id: 1 } }])
});

// Indexes of an earlier definition that are no longer wanted (exact name and key): reported by verify, removed by the
// script's --apply --drop-obsolete. Never anything else.
const OBSOLETE_INDEXES = Object.freeze([
  { collection: CONVERSION_COLLECTIONS.jobs, name: "uniq_active_column", key: { boardId: 1, columnKey: 1 } }
]);

// Idempotent: creates what is missing, never drops or changes anything. An existing collection whose validator differs is
// reported (mismatch), not modified; an existing index with the same name and other options makes createIndex fail, which
// stops the caller (the same rule as db/bootstrap.js).
async function ensureConversionCollections(db) {
  const existing = new Map((await db.listCollections({}, { nameOnly: false }).toArray()).map((c) => [c.name, c]));
  const created = [], mismatched = [];
  for (const [name, validator] of [[CONVERSION_COLLECTIONS.jobs, JOB_VALIDATOR], [CONVERSION_COLLECTIONS.backups, BACKUP_VALIDATOR]]) {
    const found = existing.get(name);
    if (found) {
      if (found.options && JSON.stringify(found.options.validator ?? null) !== JSON.stringify(validator)) mismatched.push(name);
      continue;
    }
    try { await db.createCollection(name, { validator, ...VALIDATION }); created.push(name); }
    catch (error) { if (error?.code !== 48) throw error; }
  }
  let indexes = 0;
  for (const [collection, specs] of Object.entries(CONVERSION_INDEXES)) {
    for (const { key, ...options } of specs) { await db.collection(collection).createIndex(key, options); indexes += 1; }
  }
  return { created, mismatched, indexes };
}

// Read-only check (start-up self-check and the script's --verify): both collections exist with exactly these validators,
// and every index exists with the same key and options. Returns { ok, problems: [names only] }. A database that can't
// report validators (the in-memory test fake) is checked for collections and indexes only.
async function verifyConversionCollections(db) {
  const problems = [];
  const found = new Map((await db.listCollections({}, { nameOnly: false }).toArray()).map((c) => [c.name, c]));
  for (const [name, validator] of [[CONVERSION_COLLECTIONS.jobs, JOB_VALIDATOR], [CONVERSION_COLLECTIONS.backups, BACKUP_VALIDATOR]]) {
    const c = found.get(name);
    if (!c) { problems.push(`missing collection ${name}`); continue; }
    if (c.options && c.options.validator !== undefined && JSON.stringify(c.options.validator) !== JSON.stringify(validator)) problems.push(`validator differs on ${name}`);
    if (c.options && c.options.validationLevel !== undefined && (c.options.validationLevel !== VALIDATION.validationLevel || c.options.validationAction !== VALIDATION.validationAction)) problems.push(`validation level/action differs on ${name}`);
  }
  for (const [collection, specs] of Object.entries(CONVERSION_INDEXES)) {
    if (collection !== COLLECTIONS.records && !found.has(collection)) continue;
    let existing = [];
    try { existing = await db.collection(collection).listIndexes().toArray(); } catch { existing = []; }
    for (const { name, key, ...options } of specs) {
      const index = existing.find((i) => i.name === name);
      if (!index) { problems.push(`missing index ${collection}.${name}`); continue; }
      if (JSON.stringify(index.key) !== JSON.stringify(key)) problems.push(`index key differs ${collection}.${name}`);
      for (const [opt, value] of Object.entries(options)) if (JSON.stringify(index[opt]) !== JSON.stringify(value)) problems.push(`index option ${opt} differs ${collection}.${name}`);
    }
    for (const old of OBSOLETE_INDEXES.filter((o) => o.collection === collection)) {
      if (existing.some((i) => i.name === old.name)) problems.push(`obsolete index ${collection}.${old.name} (run --apply --drop-obsolete)`);
    }
  }
  return { ok: problems.length === 0, problems };
}

module.exports = { CONVERSION_COLLECTIONS, CONVERSION_INDEXES, OBSOLETE_INDEXES, JOB_VALIDATOR, BACKUP_VALIDATOR, VALIDATION, STATES, ensureConversionCollections, verifyConversionCollections };
