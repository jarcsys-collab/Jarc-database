#!/usr/bin/env node
// recordLinks (Column System plan 17 §4, doc 25 §4 / §10 / §19.6): integrity verification and safe backfill / repair FROM THE CELLS
// (the Connect cells are the source of truth; the index is derived and rebuildable). Never reads server/.env; changes a cell only with
// --apply --repair-cells (I4, through RecordLinkService.repairDeadCells; cells change only through RecordLinkService and its cleanup jobs).
//
//   node scripts/record-links-reconcile.js --report  (--board <id> | --all) <connection>   read-only diff per board (default mode)
//   node scripts/record-links-reconcile.js --verify  (--board <id> | --all) <connection>   read-only gate check (exit codes below)
//        [--record]  also stores the result (counts only) as the one status document System Health shows (doc 25 §21.5)
//   node scripts/record-links-reconcile.js --apply   (--board <id> | --all) <connection>   backfill / repair: each drifted record is
//        re-read and repaired under compare-and-set in its own transaction (RecordLinkService.reconcile), paced between batches;
//        links a pending cleanup job covers are left to the job; a row is never created to a record that no longer exists
//        [--repair-cells]  also I4: pulls DEAD IDs (no record on the linked board, no row, no pending job) out of the Connect cells
//        that hold them, each record in its own transaction under compare-and-set on its version (RecordLinkService.repairDeadCells:
//        a newer employee edit is never overwritten — the record is skipped as a conflict and repaired on the next run); one activity
//        entry per repaired record (IDs only, "Link repair"). The only reconcile mode that changes a cell; approval A3 per production run
//   node scripts/record-links-reconcile.js --resume  (--board <id> | --all) <connection>   re-leases HELD cleanup jobs (attempts reset)
//        and queues jobs for what no job covers: I3 dangling target rows → a `records` job per linked board, I5 rows of a retired
//        Connect column → a `column` job
//   node scripts/record-links-reconcile.js --purge-done --all <connection> [--dry-run]   retention (doc 25 §19.3): removes cleanup
//        jobs FINISHED more than 30 days ago, 500 per batch, paced (--pause-ms); --dry-run counts them only. Approved maintenance step.
//
//   node scripts/record-links-reconcile.js --orphans (--board <id> | --all) <connection>   C3.1-3 PACED orphan / drift scan from the
//        recordLinks side (RecordLinkService.scanOrphans, index from_board_column): every row is checked against its source record,
//        its source cell and its target record — orphan (I2), foreign / stale (I1), retired (I5), dangling (I3), pending (a job covers
//        it). --all also finds rows of boards that no longer exist. Report-only by default.
//        [--batch <n>]        rows per batch (1–500, default 200), with --pause-ms between batches
//        [--max-batches <n>]  stop after n batches and print `next` (resumable); continue with [--from <next>]
//        [--delete-orphans]   also deletes ORPHAN rows only (source record gone; re-checked in each batch's transaction). Never a
//                             cell. Everything else is left to --apply / --resume. Approval A3 per production run
//        exit codes: 0 clean, 1 drift, 2 pending jobs only, 3 not finished (continue with --from <next>)
//   <connection>  --local --db <name>  |  --uri-env <VARIABLE> --db <name> [--remote-confirm <name>]  (as record-links-collection.js)
//   --pause-ms <n>  pause between batches of 200 records (default 800; Atlas Flex pacing)
// Invariants (doc 25 §19.6): I1 rows = cells, I2 no orphan source rows, I3 no dangling target rows, I4 no dangling cell IDs, I5 no
// rows of retired Connect columns, I6 cleanup jobs healthy (none held: attempts ≥ maxAttempts; none active without progress > 15 min).
// Exit codes (--verify / --apply): 0 clean; 1 drift (any invariant) or not ready; 2 pending cleanup jobs only (not drift; G5 needs 0).
// Fails closed: if the index isn't ready nothing is written (exit 1; create it first with record-links-collection.js --apply).
// Output: board IDs, counts and (I6, for SYSTEM_ADMIN at a terminal) cleanup job IDs only — never values, names or linked IDs.
"use strict";
const { MongoClient, ObjectId } = require("mongodb");
const { COLLECTION, checkRecordLinks, RecordLinkService } = require("../src/relations/record-links");
const LC = require("../src/relations/link-cleanup");
const { connectionString } = require("./record-links-collection");

function parseArgs(argv) {
  const args = { mode: null, local: false, uriEnv: null, db: null, remoteConfirm: null, board: null, all: false, pauseMS: 800, record: false, dryRun: false, repairCells: false, from: null, maxBatches: null, batch: 200, deleteOrphans: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--report" || a === "--apply" || a === "--verify" || a === "--resume" || a === "--purge-done" || a === "--orphans") { if (args.mode) throw new Error("Choose one of --report, --verify, --apply, --resume, --purge-done, --orphans."); args.mode = a.slice(2); }
    else if (a === "--from") args.from = argv[++i];
    else if (a === "--max-batches") args.maxBatches = Number(argv[++i]);
    else if (a === "--batch") args.batch = Number(argv[++i]);
    else if (a === "--delete-orphans") args.deleteOrphans = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--repair-cells") args.repairCells = true;
    else if (a === "--local") args.local = true;
    else if (a === "--uri-env") args.uriEnv = argv[++i];
    else if (a === "--db") args.db = argv[++i];
    else if (a === "--remote-confirm") args.remoteConfirm = argv[++i];
    else if (a === "--board") args.board = argv[++i];
    else if (a === "--all") args.all = true;
    else if (a === "--pause-ms") args.pauseMS = Number(argv[++i]);
    else if (a === "--record") args.record = true;
    else throw new Error(`Unknown option ${a}`);
  }
  args.mode = args.mode || "report";
  if (args.local === Boolean(args.uriEnv)) throw new Error("Use --local or --uri-env <VARIABLE>.");
  if (!/^[A-Za-z0-9_-]{1,63}$/.test(args.db || "")) throw new Error("--db <name> is required.");
  if (Boolean(args.board) === args.all) throw new Error("Choose --board <id> or --all.");
  if (args.board && !/^[0-9a-f]{24}$/.test(args.board)) throw new Error("--board must be a board ID.");
  if (!Number.isInteger(args.pauseMS) || args.pauseMS < 0 || args.pauseMS > 60000) throw new Error("--pause-ms must be 0–60000.");
  if (args.record && args.mode !== "verify") throw new Error("--record goes with --verify.");
  if (args.dryRun && args.mode !== "purge-done") throw new Error("--dry-run goes with --purge-done.");
  if (args.repairCells && args.mode !== "apply") throw new Error("--repair-cells goes with --apply.");
  if (args.mode === "purge-done" && !args.all) throw new Error("--purge-done goes with --all (jobs are not per board).");
  const orphanOnly = args.from !== null || args.maxBatches !== null || args.deleteOrphans || args.batch !== 200;
  if (orphanOnly && args.mode !== "orphans") throw new Error("--from, --max-batches, --batch and --delete-orphans go with --orphans.");
  if (args.from !== null) args.from = parseCursor(args.from);
  if (args.maxBatches !== null && (!Number.isInteger(args.maxBatches) || args.maxBatches < 1 || args.maxBatches > 1000000)) throw new Error("--max-batches must be a whole number from 1.");
  if (!Number.isInteger(args.batch) || args.batch < 1 || args.batch > 500) throw new Error("--batch must be 1–500.");
  return args;
}

// The --orphans resume cursor: <board id>:<column key>:<row id | ->, as printed in `next`.
function parseCursor(text) {
  const m = /^([0-9a-f]{24}):([A-Za-z0-9_-]{1,100}):([0-9a-f]{24}|-)$/.exec(String(text || ""));
  if (!m) throw new Error("--from must be the `next` value a previous --orphans run printed.");
  return { boardId: m[1], columnKey: m[2], after: m[3] === "-" ? null : m[3] };
}
const formatCursor = (c) => (c ? `${c.boardId}:${c.columnKey}:${c.after || "-"}` : null);

// I6 and the pending job count, from the active jobs (index `pending`, bounded).
async function jobHealth(db, now = new Date()) {
  const active = await db.collection(LC.CLEANUP_COLLECTION).find({ phase: { $in: [...LC.ACTIVE_PHASES] } }, { projection: { attempts: 1, updatedAt: 1 }, limit: LC.CLEANUP_TUNING.activeListLimit }).toArray().catch(() => []);
  const held = active.filter((j) => (j.attempts || 0) >= LC.CLEANUP_LIMITS.maxAttempts);
  const stalled = active.filter((j) => j.updatedAt instanceof Date && now.getTime() - j.updatedAt.getTime() > LC.CLEANUP_TUNING.stalledMS);
  const jobIds = [...new Set([...held, ...stalled].map((j) => j._id.toHexString()))];
  return { jobs: active.length, I6: { stalled: stalled.length, held: held.length, jobIds } };
}

// → { ready, reason, boards: [{ boardId, scanned, missing, extra, pending? }], total: { missing, extra }, invariants, pending, ok, exitCode }
async function run(db, connection, { mode, board, pauseMS = 0, record = false, dryRun = false, repairCells = false, from = null, maxBatches = null, batch = 200, deleteOrphans = false, now = new Date() }) {
  const started = Date.now();
  if (mode === "purge-done") { // retention only: the job collection must exist as specified (never created here)
    const jobs = await LC.checkRecordLinkCleanups(db);
    if (!jobs.ok) return { ready: false, reason: jobs.reason, boards: [], total: { missing: 0, extra: 0 }, ok: false, exitCode: 1 };
    return { ready: true, reason: null, purge: { dryRun, ...(await LC.purgeFinishedJobs(db, { now, pauseMS, dryRun })) }, ok: true, exitCode: 0 };
  }
  const ready = await checkRecordLinks(db);
  if (!ready.ok) return { ready: false, reason: ready.reason, boards: [], total: { missing: 0, extra: 0 }, ok: false, exitCode: 1 };
  if (mode === "orphans") { // C3.1-3: paced, resumable, from the recordLinks side; report-only unless deleteOrphans
    const links = new RecordLinkService({ db, connection: deleteOrphans ? connection : null });
    const scan = await links.scanOrphans({ boardId: board, from, batch, pauseMS, maxBatches: maxBatches ?? Infinity, apply: deleteOrphans });
    const { cursor, done, ...counts } = scan;
    const drift = counts.orphans - counts.deleted + counts.foreign + counts.stale + counts.retired + counts.dangling > 0;
    const exitCode = drift ? 1 : !done ? 3 : counts.pending > 0 ? 2 : 0;
    return { ready: true, reason: null, orphans: { ...counts, deleteOrphans }, complete: done, next: formatCursor(cursor), ok: exitCode === 0, exitCode };
  }
  // --resume and --record write into recordLinkCleanups: only when it exists as specified (never created implicitly here).
  if (mode === "resume" || record) { const jobs = await LC.checkRecordLinkCleanups(db); if (!jobs.ok) return { ready: false, reason: jobs.reason, boards: [], total: { missing: 0, extra: 0 }, ok: false, exitCode: 1 }; }
  const filter = { "columns.type": "connect", ...(board ? { _id: new ObjectId(board) } : {}) };
  const boards = await db.collection("boards").find(filter, { projection: { _id: 1, columns: 1 } }).sort({ _id: 1 }).toArray();
  const writes = mode === "apply" || mode === "resume";
  const links = new RecordLinkService({ db, connection: writes ? connection : null });
  const out = [], dangling = new Map(), retired = [];
  const inv = { I1: 0, I2: 0, I3: 0, I4: 0, I5: 0 };
  const repaired = { cells: 0, conflicts: 0 };
  let pendingLinks = 0;
  for (const b of boards) {
    if (mode === "apply") { const a = await links.reconcile(b, { apply: true, pauseMS, repairCells }); repaired.cells += a.repairedCells || 0; repaired.conflicts += a.repairConflicts || 0; }
    const r = await links.reconcile(b, { pauseMS: mode === "apply" ? pauseMS : 0, collect: mode === "resume" });
    out.push({ boardId: b._id.toHexString(), scanned: r.scanned, missing: r.missing, extra: r.extra, ...(r.pending ? { pending: r.pending } : {}) });
    inv.I1 += r.missing + r.extra - (r.retired || 0) - (r.orphans || 0);
    inv.I2 += r.orphans || 0; inv.I3 += r.dangling || 0; inv.I4 += r.dead || 0; inv.I5 += r.retired || 0;
    pendingLinks += r.pending || 0;
    if (r.danglingTargets) for (const [tb, ids] of r.danglingTargets) { if (!dangling.has(tb)) dangling.set(tb, new Set()); for (const id of ids) dangling.get(tb).add(id); }
    if (mode === "resume" && r.retired) {
      const live = new Set((b.columns || []).filter((c) => c.type === "connect").map((c) => c.key));
      const keys = await db.collection(COLLECTION).distinct("columnKey", { fromBoardId: b._id });
      for (const k of keys.filter((key) => !live.has(key))) retired.push([b._id, k]);
    }
  }
  const total = out.reduce((t, r) => ({ missing: t.missing + r.missing, extra: t.extra + r.extra }), { missing: 0, extra: 0 });
  let health = await jobHealth(db);
  let resumed = null;
  if (mode === "resume") {
    const now = new Date();
    const held = await db.collection(LC.CLEANUP_COLLECTION).updateMany({ phase: { $in: [...LC.ACTIVE_PHASES] }, attempts: { $gte: LC.CLEANUP_LIMITS.maxAttempts } }, { $set: { attempts: 0, lastError: null, leaseOwner: null, leaseUntil: null, updatedAt: now } });
    let created = 0;
    for (const [tb, ids] of dangling) {
      const list = [...ids].map((id) => new ObjectId(id));
      await connection.withTransaction(async (session) => { if (await links.queueRecords(tb, list, session, null)) created += 1; });
    }
    for (const [bid, key] of retired) await connection.withTransaction(async (session) => { if (await links.queue("column", { boardId: bid, columnKey: key }, LC.jobKey.column(bid, key), session, null)) created += 1; });
    resumed = { heldReleased: held.modifiedCount, jobsQueued: created };
    health = await jobHealth(db);
  }
  const invariants = { ...inv, I6: health.I6 };
  const drift = inv.I1 + inv.I2 + inv.I3 + inv.I4 + inv.I5 + health.I6.stalled + health.I6.held > 0;
  const pending = { jobs: health.jobs, links: pendingLinks };
  const exitCode = drift ? 1 : health.jobs > 0 ? 2 : 0;
  const result = { ready: true, reason: null, boards: out, total, invariants, pending, ok: exitCode === 0, exitCode, ...(resumed ? { resumed } : {}), ...(repairCells ? { repairedCells: repaired } : {}) };
  if (record) {
    const counts = { ...inv, I6: health.I6.stalled + health.I6.held };
    await db.collection(LC.CLEANUP_COLLECTION).replaceOne({ _id: "verify" }, { _id: "verify", kind: "status", v: 1, at: new Date(), exitCode, durationMs: Date.now() - started, invariants: counts, boards: boards.length }, { upsert: true });
    result.recorded = true;
  }
  return result;
}

async function main(argv = process.argv.slice(2), out = (s) => process.stdout.write(`${s}\n`), env = process.env) {
  const args = parseArgs(argv);
  const client = new MongoClient(connectionString(args, env), { serverSelectionTimeoutMS: 8000 });
  await client.connect();
  try {
    const db = client.db(args.db);
    const connection = { withTransaction: async (fn) => { const s = client.startSession(); try { return await s.withTransaction(() => fn(s), { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } }); } finally { await s.endSession(); } } };
    const result = await run(db, connection, { mode: args.mode, board: args.board, pauseMS: args.pauseMS, record: args.record, dryRun: args.dryRun, repairCells: args.repairCells, from: args.from, maxBatches: args.maxBatches, batch: args.batch, deleteOrphans: args.deleteOrphans });
    const { exitCode, ...shown } = result;
    out(JSON.stringify({ database: args.db, mode: args.mode, ...shown }, null, 2));
    if (!result.ready) return 1;
    if (args.mode === "report" || args.mode === "resume" || args.mode === "purge-done") return 0;
    return exitCode;
  } finally { await client.close(); }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (error) => { process.stderr.write(`record-links-reconcile: ${String(error?.message || error).replace(/mongodb(\+srv)?:\/\/\S+/g, "<uri>")}\n`); process.exitCode = 1; });
}

module.exports = { parseArgs, parseCursor, formatCursor, run, main };
