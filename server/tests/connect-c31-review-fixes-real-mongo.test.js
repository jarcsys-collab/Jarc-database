// Regression tests for the C3.1 independent review (doc 30, findings I-1 … I-3 and M-1 … M-6), derived from the reviewer's probes
// (probes-c31/c31-probe.test.js, c31-probe-gate.test.js). Local test MongoDB only (127.0.0.1:27027, URI from the git-ignored
// .env.migration-test; throwaway databases; skipped when not running; never server/.env). Race loops are small by default
// (JARC_CLEANUP_RACE_ITERATIONS, default 25).
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const W = require("./support/connect-cleanup-world");
const { AsyncLocalStorage } = require("async_hooks");
const { ObjectId } = require("mongodb");
const { RecordLinkService } = require("../src/relations/record-links");

const { boards, rec, cellOf, rowsTo, hex, sleep, ACTOR } = W;
const ITERATIONS = Number(process.env.JARC_CLEANUP_RACE_ITERATIONS || 25);
const jitter = () => sleep(Math.floor(Math.random() * 12));

// I-3: a NON-REENTRANT per-board FIFO queue (the shape R4's onBoardQueue has, without its 3 s timeout, so a cycle would hang).
// The queue itself watches its callers (its own AsyncLocalStorage, independent of the service's): a call for a board the caller
// already holds (re-entry) or for a board below the highest one it holds (out of order) is recorded as a violation.
function queueGate() {
  const tails = new Map(), calls = [], violations = [], mine = new AsyncLocalStorage();
  return { calls, violations, kind: "queue", onBoard(boardId, fn) {
    const held = mine.getStore() || [];
    calls.push(boardId);
    if (held.includes(boardId)) violations.push(`re-entry ${boardId}`);
    else if (held.some((b) => b > boardId)) violations.push(`out of order ${boardId} after ${held.join(",")}`);
    const prev = tails.get(boardId) || Promise.resolve();
    const run = prev.then(() => mine.run([...held, boardId], fn));
    tails.set(boardId, run.catch(() => {}));
    return run;
  } };
}
const withTimeout = (p, ms = 8000) => Promise.race([p, new Promise((_, reject) => setTimeout(() => reject(new Error(`hung > ${ms} ms`)), ms).unref())]);

// The Connect column delete exactly as board-schema-service.deleteColumn does it (the reviewer's replica): board update matched on
// version, $unset only on the records whose values[key] !== undefined in ITS snapshot, then onColumnDeleted(session).
// pause: awaited between the delete's reads and its writes (widens the race window for the "delete first" order).
async function deleteColumnTxn(db, connection, links, host, key, { pause = null } = {}) {
  let first = true;
  return connection.withTransaction(async (session) => {
    const board = await db.collection("boards").findOne({ _id: host._id }, { session });
    const records = await db.collection("records").find({ boardId: host._id }, { session }).toArray();
    if (pause && first) { first = false; await pause(); }
    const res = await db.collection("boards").updateOne({ _id: host._id, version: board.version }, { $set: { columns: board.columns.filter((c) => c.key !== key), retiredColumns: [{ key, type: "connect", at: new Date() }] }, $inc: { version: 1 } }, { session });
    if (res.matchedCount !== 1) throw new Error("board changed");
    for (const r of records.filter((x) => x.values[key] !== undefined)) await db.collection("records").updateOne({ _id: r._id, version: r.version }, { $unset: { [`values.${key}`]: "" }, $inc: { version: 1 } }, { session });
    return links.onColumnDeleted(host._id, key, { session, actor: ACTOR });
  });
}
// What the retired key left behind on the host board: records still holding it, and its rows.
async function leftovers(db, host, key = "client") {
  return {
    cells: await db.collection("records").countDocuments({ boardId: host._id, [`values.${key}`]: { $exists: true } }),
    rows: await db.collection("recordLinks").countDocuments({ fromBoardId: host._id, columnKey: key })
  };
}
// A record create carrying a Connect value as record-service.create runs it (stage → insert → rows, one transaction).
async function createLinked(links, connection, board, doc) {
  return links.onBoard(board._id, () => connection.withTransaction(async (session) => {
    await links.stageCells(board, [{ recordId: doc._id, values: doc.values, current: null }], { session });
    await links.db.collection("records").insertOne(doc, { session });
    await links.syncRecords(board, [doc], { session });
  }));
}

describe("C3.1 review fixes (local test MongoDB)", { concurrency: false }, async () => {
  const world = await W.openWorld({ prefix: "rf" });
  if (!world) { test("local test instance not running: SKIPPED, nothing proven here", { skip: true }, () => {}); return; }
  before(() => world.connect());
  after(() => world.close());

  // ---- I-1 (D6) ---------------------------------------------------------------------------------------------------------------
  test(`I-1 save first (${ITERATIONS}×): a link save on a record WITHOUT the key, paused after its board re-read while a Connect column delete commits, is refused 409 — no cell, no row`, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    for (let i = 0; i < ITERATIONS; i += 1) {
      const { host, target } = boards();
      const t = rec(target), h = rec(host); // no values.client at all (probe P1)
      await db.collection("boards").insertMany([host, target]);
      await db.collection("records").insertMany([t, h]);
      let release, reached, first = true;
      const hold = new Promise((r) => { release = r; }), atGuard = new Promise((r) => { reached = r; });
      const links = new RecordLinkService({ db, connection, pause: async (s) => { if (s === "before-guard" && first) { first = false; reached(); await hold; } } });
      const save = links.setLinks(host, h._id, "client", [hex(t._id)], 1, { actor: ACTOR }).then(() => "committed", (e) => `refused ${e.status} ${e.code}`);
      await atGuard;
      await deleteColumnTxn(db, connection, new RecordLinkService({ db, connection }), host, "client");
      release();
      assert.equal(await save, "refused 409 CONFLICT", `iteration ${i}`);
      assert.equal(await cellOf(db, h._id), undefined, `iteration ${i}: no cell for the retired key`);
      assert.equal(await rowsTo(db, t._id), 0, `iteration ${i}: no row for the retired key`);
    }
  });

  test(`I-1 delete first (${ITERATIONS}×): a save (setLinks / create) committing while the column delete is between its reads and writes makes the delete retry; it then removes what the save wrote`, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    for (let i = 0; i < ITERATIONS; i += 1) {
      const { host, target } = boards();
      const t = rec(target), h = rec(host);
      await db.collection("boards").insertMany([host, target]);
      await db.collection("records").insertMany([t, h]);
      const links = new RecordLinkService({ db, connection });
      const created = rec(host, { client: [hex(t._id)] });
      await deleteColumnTxn(db, connection, links, host, "client", { pause: async () => {
        await links.setLinks(host, h._id, "client", [hex(t._id)], 1, { actor: ACTOR });
        await createLinked(links, connection, host, created);
      } });
      const board = await db.collection("boards").findOne({ _id: host._id });
      assert.ok(!board.columns.some((c) => c.key === "client"), "the delete committed (after its retry)");
      assert.deepEqual(await leftovers(db, host), { cells: 0, rows: 0 }, `iteration ${i}: nothing left for the retired key`);
    }
  });

  test(`I-1 random interleaving (${ITERATIONS}×): link save + linked create ∥ Connect column delete — whatever commits, no cell and no row survive for the retired key; the board's version is untouched by the guard`, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const stats = { committed: 0, refused: 0 };
    for (let i = 0; i < ITERATIONS; i += 1) {
      const { host, target } = boards();
      const t = rec(target), h = rec(host);
      await db.collection("boards").insertMany([host, target]);
      await db.collection("records").insertMany([t, h]);
      const links = new RecordLinkService({ db, connection });
      const res = await Promise.allSettled([
        (async () => { await jitter(); return links.setLinks(host, h._id, "client", [hex(t._id)], 1); })(),
        (async () => { await jitter(); return createLinked(links, connection, host, rec(host, { client: [hex(t._id)] })); })(),
        (async () => { await jitter(); return deleteColumnTxn(db, connection, links, host, "client"); })()
      ]);
      assert.equal(res[2].status, "fulfilled", String(res[2].reason));
      for (const r of res.slice(0, 2)) { if (r.status === "fulfilled") stats.committed += 1; else { assert.equal(r.reason.status, 409, String(r.reason)); stats.refused += 1; } }
      assert.deepEqual(await leftovers(db, host), { cells: 0, rows: 0 }, `iteration ${i}`);
      assert.equal((await db.collection("boards").findOne({ _id: host._id })).version, 2, "only the delete bumped the board version");
    }
    assert.equal(stats.committed + stats.refused, 2 * ITERATIONS);
  });

  test("I-1: a Connect write with the column live still works (guard is a counter only: no board version / updatedAt change)", async () => {
    const { db, connection } = await world.fresh();
    const { host, target } = boards();
    const t = rec(target), h = rec(host);
    await db.collection("boards").insertMany([host, target]);
    await db.collection("records").insertMany([t, h]);
    const links = new RecordLinkService({ db, connection });
    await links.setLinks(host, h._id, "client", [hex(t._id)], 1);
    const b = await db.collection("boards").findOne({ _id: host._id });
    assert.equal(b.version, 1);
    assert.equal(b.linkGuard, 1);
    assert.deepEqual(await cellOf(db, h._id), [hex(t._id)]);
    assert.equal(await rowsTo(db, t._id), 1);
  });

  // ---- I-2 --------------------------------------------------------------------------------------------------------------------
  // Backoff is time-based; the passes shortcut it by clearing leaseUntil on released jobs.
  async function passes(db, links, n) {
    for (let i = 0; i < n; i += 1) {
      await links.runCleanups({ until: "idle" }).catch(() => {});
      await db.collection(W.CLEANUPS).updateMany({ leaseOwner: null }, { $set: { leaseUntil: null } });
    }
  }

  test("I-2 (probe P2): a long job with transient failures spread over its life (every retry makes progress) finishes — attempts counts consecutive failures only", async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target } = boards();
    const t = rec(target);
    await db.collection("boards").insertMany([host, target]);
    await db.collection("records").insertOne(t);
    let n = 0;
    const links = new RecordLinkService({ db, connection, limits: { immediate: 1, batch: 2, pauseMS: 0 }, pause: async (s) => { if (s === "before-batch" && ++n % 2 === 0) throw Object.assign(new Error("x"), { codeName: "WriteConflict" }); } });
    const hosts = await W.seedInbound(db, links, host, t, 20);
    await links.deleteRecord(target._id, t._id, { expectedVersion: 1, actor: ACTOR });
    await passes(db, links, 20);
    const job = await db.collection(W.CLEANUPS).findOne({ kind: "records" });
    assert.equal(job.phase, "done", `held although each retry made progress (attempts=${job.attempts}, rows=${job.counts.rows})`);
    assert.equal(job.attempts, 0);
    assert.equal(job.counts.rows, 20);
    for (const h of hosts) assert.deepEqual(await cellOf(db, h._id), []);
  });

  test("I-2: the SAME batch failing maxAttempts times in a row still holds the job (never dropped, never retried until --resume)", async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target } = boards();
    const t = rec(target);
    await db.collection("boards").insertMany([host, target]);
    await db.collection("records").insertOne(t);
    let batches = 0;
    const links = new RecordLinkService({ db, connection, limits: { immediate: 1, batch: 2, pauseMS: 0 }, pause: async (s) => { if (s === "before-batch" && ++batches > 2) throw Object.assign(new Error("x"), { codeName: "WriteConflict" }); } });
    await W.seedInbound(db, links, host, t, 20);
    await links.deleteRecord(target._id, t._id, { expectedVersion: 1, actor: ACTOR });
    await passes(db, links, 12);
    const job = await db.collection(W.CLEANUPS).findOne({ kind: "records" });
    assert.equal(job.phase, "inbound");
    assert.equal(job.attempts, 5, "held after 5 consecutive failures");
    assert.equal(job.counts.rows, 4, "the two committed batches are kept");
  });

  // ---- I-3 (G4 seam) ----------------------------------------------------------------------------------------------------------
  const linkedBoard = (name, to = null) => {
    const id = new ObjectId();
    return { _id: id, workspaceId: new ObjectId(), name, version: 1, columns: [{ key: "serial", type: "text", label: "Item" }, { key: "link", type: "connect", label: "Link", multiple: true, link: { boardId: hex(to || id) } }] };
  };

  test("I-3 (probe P3): deleting a record linked from its OWN board through a non-reentrant per-board queue finishes; the queue is entered once, never re-entered", async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const board = linkedBoard("Self");
    await db.collection("boards").insertOne(board);
    const a = rec(board), b = rec(board, { link: [] });
    await db.collection("records").insertMany([a, b]);
    await new RecordLinkService({ db, connection }).setLinks(board, b._id, "link", [hex(a._id)], 1);
    const gate = queueGate();
    const links = new RecordLinkService({ db, connection, gate });
    await withTimeout(links.deleteRecord(board._id, a._id, { expectedVersion: 1, actor: ACTOR }));
    assert.deepEqual(gate.calls, [hex(board._id)]);
    assert.deepEqual(gate.violations, []);
    assert.deepEqual(await cellOf(db, b._id, "link"), []);
  });

  test(`I-3 cross-board (${ITERATIONS}×): deletes on A (linked from B) ∥ on B (linked from A) through the queue gate — no hang, boards always taken up front in ascending _id, every link pulled`, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const plain = new RecordLinkService({ db, connection });
    for (let i = 0; i < ITERATIONS; i += 1) {
      const A = linkedBoard("A"), B = linkedBoard("B");
      A.columns[1].link.boardId = hex(B._id); B.columns[1].link.boardId = hex(A._id);
      await db.collection("boards").insertMany([A, B]);
      const a1 = rec(A), a2 = rec(A, { link: [] }), b1 = rec(B), b2 = rec(B, { link: [] });
      await db.collection("records").insertMany([a1, a2, b1, b2]);
      await plain.setLinks(A, a2._id, "link", [hex(b1._id)], 1);
      await plain.setLinks(B, b2._id, "link", [hex(a1._id)], 1);
      const gate = queueGate();
      const links = new RecordLinkService({ db, connection, gate });
      await withTimeout(Promise.all([
        (async () => { await jitter(); return links.deleteRecord(A._id, a1._id, { expectedVersion: 1, actor: ACTOR }); })(),
        (async () => { await jitter(); return links.deleteRecords(B._id, [b1._id], { actor: ACTOR }); })()
      ]));
      assert.deepEqual(gate.violations, [], `iteration ${i}`);
      assert.deepEqual(gate.calls.slice().sort(), [hex(A._id), hex(A._id), hex(B._id), hex(B._id)].sort(), "each deletion took both boards once");
      assert.deepEqual(await cellOf(db, b2._id, "link"), [], `iteration ${i}`);
      assert.deepEqual(await cellOf(db, a2._id, "link"), [], `iteration ${i}`);
    }
  });

  test("I-3 re-plan: a link saved from a third board between the plan and the transaction → the deletion aborts (nothing written), re-plans with that board and pulls it too", async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const T = linkedBoard("T"), H = linkedBoard("H", T._id), C = linkedBoard("C", T._id);
    await db.collection("boards").insertMany([T, H, C]);
    const t = rec(T), h = rec(H, { link: [] }), c = rec(C, { link: [] });
    await db.collection("records").insertMany([t, h, c]);
    const plain = new RecordLinkService({ db, connection });
    await plain.setLinks(H, h._id, "link", [hex(t._id)], 1);
    const gate = queueGate();
    let plans = 0;
    const links = new RecordLinkService({ db, connection, gate, pause: async (s) => { if (s === "after-plan" && ++plans === 1) await plain.setLinks(C, c._id, "link", [hex(t._id)], 1); } });
    await withTimeout(links.deleteRecord(T._id, t._id, { expectedVersion: 1, actor: ACTOR }));
    assert.equal(plans, 2, "planned twice");
    assert.deepEqual(gate.violations, []);
    assert.deepEqual(await cellOf(db, h._id, "link"), []);
    assert.deepEqual(await cellOf(db, c._id, "link"), [], "the late link from C is pulled");
    assert.equal(await rowsTo(db, t._id), 0);
    assert.equal(await db.collection("records").countDocuments({ _id: t._id }), 0);
  });

  // ---- M-2 --------------------------------------------------------------------------------------------------------------------
  // A collection whose first findOne misses (as if another queue's insert committed right after this one's read).
  const racedCollection = (real) => { let reads = 0; return { findOne: (q, o) => (reads++ === 0 ? Promise.resolve(null) : real.findOne(q, o)), insertOne: (d, o) => real.insertOne(d, o), updateOne: (...a) => real.updateOne(...a) }; };

  test("M-2: queueJob losing the race to a concurrent queue of the same key returns the queued job — inside a transaction (11000 → transient → re-run) and without one; never a 500", async () => {
    const LC = require("../src/relations/link-cleanup");
    const { db, connection } = await world.fresh({ cleanups: true });
    const col = db.collection(W.CLEANUPS), boardId = new ObjectId();
    const winner = LC.newJob("column", { boardId, columnKey: "client" }, LC.jobKey.column(boardId, "client"), ACTOR, new Date());
    await col.insertOne(winner);
    let runs = 0;
    const raced = racedCollection(col); // one race: the re-run's read sees the committed job
    const inTxn = await connection.withTransaction(async (session) => { runs += 1; return LC.queueJob(raced, LC.newJob("column", { boardId, columnKey: "client" }, LC.jobKey.column(boardId, "client"), ACTOR, new Date()), session); });
    assert.equal(hex(inTxn._id), hex(winner._id), "the transaction re-ran and found the queued job");
    assert.equal(runs, 2);
    const plain = await LC.queueJob(racedCollection(col), LC.newJob("column", { boardId, columnKey: "client" }, LC.jobKey.column(boardId, "client"), ACTOR, new Date()), undefined);
    assert.equal(hex(plain._id), hex(winner._id));
    assert.equal(await col.countDocuments({ key: winner.key }), 1, "one job per key");
  });

  // ---- M-3 --------------------------------------------------------------------------------------------------------------------
  test("M-3: a retried transaction reports the same `dropped` as the first attempt (stageCells restores the value as sent)", async () => {
    const { MongoServerError } = require("mongodb");
    const { db, connection } = await world.fresh();
    const { host, target } = boards();
    const t1 = rec(target), t2 = rec(target), h = rec(host, { client: [] });
    await db.collection("boards").insertMany([host, target]);
    await db.collection("records").insertMany([t1, t2, h]);
    const links = new RecordLinkService({ db, connection });
    await links.setLinks(host, h._id, "client", [hex(t1._id), hex(t2._id)], 1);
    await db.collection("records").deleteOne({ _id: t2._id }); // t2 gone: a kept ID that is dropped (tolerant write)
    const values = { client: [hex(t1._id), hex(t2._id)] }, reports = [];
    await connection.withTransaction(async (session) => {
      const current = (await db.collection("records").findOne({ _id: h._id }, { session })).values;
      const staged = await links.stageCells(host, [{ recordId: h._id, values, current }], { session });
      reports.push({ dropped: staged.dropped.client || 0, value: [...values.client] });
      if (reports.length === 1) { const e = new MongoServerError({ message: "simulated", code: 112, codeName: "WriteConflict" }); e.addErrorLabel("TransientTransactionError"); throw e; }
    });
    assert.deepEqual(reports, [{ dropped: 1, value: [hex(t1._id)] }, { dropped: 1, value: [hex(t1._id)] }]);
  });

  // ---- M-4 --------------------------------------------------------------------------------------------------------------------
  test("M-4 retention: finished jobs older than 30 days are removed in batches through index `pending` (no scan); recent / active jobs and the verify status stay; CLI --purge-done [--dry-run]", async () => {
    const LC = require("../src/relations/link-cleanup");
    const { db, dbName } = await world.fresh({ cleanups: true });
    const col = db.collection(W.CLEANUPS), day = 24 * 3600 * 1000, now = new Date();
    const job = (doneAgoDays, phase = "done") => {
      const j = LC.newJob("records", { boardId: new ObjectId(), recordIds: [new ObjectId()] }, LC.jobKey.records(), ACTOR, new Date(now.getTime() - 40 * day));
      return phase === "done" ? { ...j, phase, doneAt: new Date(now.getTime() - doneAgoDays * day) } : { ...j, phase };
    };
    await col.insertMany([job(31), job(45), job(60), job(5), job(0, "inbound")]);
    await col.insertOne({ _id: "verify", v: 1, kind: "status", at: now, exitCode: 0, durationMs: 1, invariants: {}, boards: 0 });
    const plan = await col.find({ phase: "done", leaseUntil: null, doneAt: { $lt: new Date(now.getTime() - LC.CLEANUP_TUNING.doneRetentionMS) } }, { hint: "pending" }).explain("executionStats");
    assert.match(JSON.stringify(plan.queryPlanner.winningPlan), /IXSCAN/);
    assert.equal(plan.executionStats.totalDocsExamined, 3, "only the due jobs are read");
    const dry = await W.reconcileCli(dbName, ["--purge-done", "--all", "--dry-run", "--pause-ms", "0"]);
    assert.equal(dry.code, 0);
    assert.deepEqual(dry.out.purge, { dryRun: true, due: 3, removed: 0 });
    assert.equal(await col.countDocuments({}), 6, "dry run removes nothing");
    assert.deepEqual(await LC.purgeFinishedJobs(db, { now, batch: 2, pauseMS: 0 }), { due: 3, removed: 3 });
    assert.equal(await col.countDocuments({ phase: "done" }), 1, "the recent finished job stays");
    assert.equal(await col.countDocuments({ phase: "inbound" }), 1, "the active job stays");
    assert.equal(await col.countDocuments({ _id: "verify" }), 1, "the verify status stays");
    const again = await W.reconcileCli(dbName, ["--purge-done", "--all", "--pause-ms", "0"]);
    assert.deepEqual(again.out.purge, { dryRun: false, due: 0, removed: 0 });
  });

  // ---- M-6 --------------------------------------------------------------------------------------------------------------------
  test("M-6 fail closed: only recordLinkCleanups missing → deletes clean up inline when they fit, are refused 503 (nothing deleted) when they don't; boards with links refused, without links deleted; nothing created", async () => {
    const { RecordLinkStatus } = require("../src/relations/record-links");
    const { db, connection } = await world.fresh(); // recordLinks only — no recordLinkCleanups
    const status = new RecordLinkStatus({ ok: false, reason: "cleanups-missing", jobs: false });
    const { host, target } = boards();
    const t1 = rec(target), t2 = rec(target), lone = rec(target), h1 = rec(host, { client: [] }), h2 = rec(host, { client: [] });
    await db.collection("boards").insertMany([host, target]);
    await db.collection("records").insertMany([t1, t2, lone, h1, h2]);
    const writer = new RecordLinkService({ db, connection });
    await writer.setLinks(host, h1._id, "client", [hex(t1._id), hex(t2._id)], 1);
    await writer.setLinks(host, h2._id, "client", [hex(t2._id)], 1);
    const links = new RecordLinkService({ db, connection, status, limits: { immediate: 1 } });
    assert.equal(links.ready(), false);
    // Fits (1 link): cleaned inline.
    await links.deleteRecord(target._id, t1._id, { expectedVersion: 1, actor: ACTOR });
    assert.deepEqual(await cellOf(db, h1._id), [hex(t2._id)]);
    // Doesn't fit (2 links, no job possible): refused, nothing deleted, nothing pulled.
    await assert.rejects(() => links.deleteRecord(target._id, t2._id, { expectedVersion: 1, actor: ACTOR }), (e) => e.status === 503 && e.code === "RELATIONS_UNAVAILABLE");
    assert.equal(await db.collection("records").countDocuments({ _id: t2._id }), 1);
    assert.equal(await rowsTo(db, t2._id), 2);
    // No links: deleted as with the switch off.
    await links.deleteRecord(target._id, lone._id, { expectedVersion: 1 });
    assert.equal(await db.collection("records").countDocuments({ _id: lone._id }), 0);
    // Board with links: refused inside the deleting transaction; a board without links: no job, proceeds.
    await assert.rejects(() => connection.withTransaction((session) => links.onBoardDeleted(target._id, { session, actor: ACTOR })), (e) => e.status === 503);
    const empty = boards().target;
    assert.equal(await connection.withTransaction((session) => links.onBoardDeleted(empty._id, { session, actor: ACTOR })), null);
    // Connect column delete: rows inline when they fit, refused when they don't.
    await assert.rejects(() => connection.withTransaction((session) => links.onColumnDeleted(host._id, "client", { session, actor: ACTOR })), (e) => e.status === 503, "2 rows > immediate 1");
    const roomy = new RecordLinkService({ db, connection, status });
    assert.deepEqual(await connection.withTransaction((session) => roomy.onColumnDeleted(host._id, "client", { session, actor: ACTOR })), { rows: 2, job: null });
    assert.equal((await db.listCollections({ name: W.CLEANUPS }).toArray()).length, 0, "the job collection is never created implicitly");
  });
});
