// C3.1-4 remainder (doc 25 §19.6 I4, §22.2, §21.3):
//   I4 automatic repair — reconcile --apply --repair-cells pulls DEAD cell IDs (no record, no row, no pending job) under compare-and-set:
//      never overwriting a newer employee edit, leaving pending cleanup (and I3 dangling rows) alone, activity IDs only;
//   load back-pressure — the cleanup worker pauses / slows while relationship-write latency, batch latency, retries or (with R4) the
//      board-queue wait exceed bounds, and never stalls; the counters reach System Health for administrators only;
//   System Health viewers (SYSTEM_HEALTH_VIEWER_OIDS) get the §21.3 allow-list subset (counts and fixed words only).
// Local test MongoDB only (127.0.0.1:27027; throwaway databases; skipped when not running; never server/.env). No benchmark.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const W = require("./support/connect-cleanup-world");
const { RecordLinkService, COLLECTION, REPAIR_ACTOR } = require("../src/relations/record-links");
const { LoadMonitor, MiniMetrics, LOAD_BOUNDS } = require("../src/relations/link-load");
const LC = require("../src/relations/link-cleanup");
const { viewerView } = require("../src/routes/system-health");

const { boards, rec, hex, reconcileCli, CLEANUPS, ACTOR, seedInbound } = W;
const ITER = Number(process.env.JARC_CLEANUP_RACE_ITERATIONS || 25);

describe("§22.2 LoadMonitor (no database)", () => {
  const clock = () => { let t = 1_000_000; return { now: () => t, add: (ms) => { t += ms; } }; };
  test("no samples → no pressure; slow relationship writes (p95 > bound, ≥ minSamples) → latency; the window expires", () => {
    const c = clock(), m = new LoadMonitor({ now: c.now, metrics: new MiniMetrics() });
    assert.equal(m.pressure(), null);
    for (let i = 0; i < LOAD_BOUNDS.minSamples - 1; i += 1) m.observe("write", 5000);
    assert.equal(m.pressure(), null, "too few samples for a p95");
    m.observe("write", 5000);
    assert.equal(m.pressure(), "latency");
    c.add(LOAD_BOUNDS.windowMS + 1);
    assert.equal(m.pressure(), null, "only the last minute counts");
    for (let i = 0; i < 20; i += 1) m.observe("write", 20);
    assert.equal(m.pressure(), null, "fast writes: no pressure");
  });
  test("retries above the bound or one failure in the window → retries; slow cleanup batches → latency", () => {
    const c = clock(), m = new LoadMonitor({ now: c.now, metrics: new MiniMetrics() });
    for (let i = 0; i <= LOAD_BOUNDS.retriesPerWindow; i += 1) m.retry("write");
    assert.equal(m.pressure(), "retries");
    c.add(LOAD_BOUNDS.windowMS + 1);
    m.failure("batch", "WriteConflict");
    assert.equal(m.pressure(), "retries");
    c.add(LOAD_BOUNDS.windowMS + 1);
    for (let i = 0; i < 5; i += 1) m.observe("batch", 3000);
    assert.equal(m.pressure(), "latency");
  });
  test("queue wait (R4's queue.wait in the G4 registry, when present): the p95 of the window's DELTA, not the lifetime total", () => {
    const c = clock();
    const reg = new MiniMetrics().declare("queue.wait", "timing", []);
    for (let i = 0; i < 50; i += 1) reg.time("queue.wait", 2000); // old waits, before the window
    const m = new LoadMonitor({ now: c.now, metrics: reg });
    assert.equal(m.pressure(), null, "first look: no window yet");
    c.add(10_000);
    for (let i = 0; i < 20; i += 1) reg.time("queue.wait", 3);
    assert.equal(m.pressure(), null, "recent waits are short: the old slow ones don't count");
    c.add(10_000);
    for (let i = 0; i < 20; i += 1) reg.time("queue.wait", 900);
    assert.equal(m.pressure(), "queue");
  });
  test("beforeBatch: sleeps pauseMS while there is pressure, at most maxPausePerBatchMS (then the batch runs anyway); stop() ends it", async () => {
    const c = clock(), m = new LoadMonitor({ now: c.now, metrics: new MiniMetrics(), bounds: { windowMS: 10 * 60 * 1000 } });
    for (let i = 0; i < 10; i += 1) m.observe("write", 9000);
    const sleeps = [];
    const w = await m.beforeBatch({ sleep: async (ms) => { sleeps.push(ms); c.add(ms); } });
    assert.equal(w.reason, "latency");
    assert.equal(w.waitedMS, LOAD_BOUNDS.maxPausePerBatchMS);
    assert.ok(sleeps.every((ms) => ms <= LOAD_BOUNDS.pauseMS));
    assert.equal(m.pauses.latency, sleeps.length);
    let stopped = false;
    const s = await m.beforeBatch({ stop: () => stopped, sleep: async () => { stopped = true; } });
    assert.equal(s.waitedMS, LOAD_BOUNDS.pauseMS);
    const sum = m.summary();
    assert.equal(sum.state, "slowed");
    assert.doesNotMatch(JSON.stringify(sum), /[0-9a-f]{24}/, "no identifiers in the summary");
  });
});

describe("C3.1-4 I4 repair, worker back-pressure, System Health subset (local test MongoDB)", { concurrency: false }, async () => {
  const world = await W.openWorld({ prefix: "rl" });
  if (!world) { test("local test instance not running: SKIPPED, nothing proven here", { skip: true }, () => {}); return; }
  before(() => world.connect());
  after(() => world.close());

  // Host H linking 3 targets per record; t[0] deleted WITHOUT cleanup and its rows removed → a dead ID (I4).
  const dead = async ({ cleanups = true, pause = null } = {}) => {
    const { db, dbName, connection } = await world.fresh({ cleanups });
    const { host, target } = boards();
    await db.collection("boards").insertMany([host, target]);
    const ts = Array.from({ length: 3 }, () => rec(target));
    const hs = [rec(host, { client: ts.map((t) => hex(t._id)), note: "orig" }), rec(host, { client: [hex(ts[1]._id)] })];
    await db.collection("records").insertMany([...ts, ...hs]);
    const links = new RecordLinkService({ db, connection, pause });
    await links.reconcile(host, { apply: true });
    await db.collection("records").deleteOne({ _id: ts[0]._id });
    await db.collection(COLLECTION).deleteMany({ toRecordId: ts[0]._id });
    return { db, dbName, connection, host, target, ts, hs, links };
  };

  test("--apply --repair-cells: dead IDs pulled (one version bump, one 'Link repair' entry, IDs only), live links untouched → --verify 0", async () => {
    const w = await dead();
    const v = await reconcileCli(w.dbName, ["--verify", "--all"]);
    assert.equal(v.code, 1);
    assert.equal(v.out.invariants.I4, 1);
    const plain = await reconcileCli(w.dbName, ["--apply", "--all", "--pause-ms", "0"]);
    assert.equal(await W.versionOf(w.db, w.hs[0]._id), 1, "--apply alone never changes a cell");
    assert.equal(plain.out.repairedCells, undefined);
    const a = await reconcileCli(w.dbName, ["--apply", "--repair-cells", "--all", "--pause-ms", "0"]);
    assert.deepEqual(a.out.repairedCells, { cells: 1, conflicts: 0 });
    assert.deepEqual(await W.cellOf(w.db, w.hs[0]._id), [hex(w.ts[1]._id), hex(w.ts[2]._id)]);
    assert.equal(await W.versionOf(w.db, w.hs[0]._id), 2);
    assert.equal(await W.versionOf(w.db, w.hs[1]._id), 1, "a record without dead IDs is not touched");
    const entries = await w.db.collection("activities").find({}).toArray();
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0].changes, [{ field: "values.client", from: w.hs[0].values.client, to: [hex(w.ts[1]._id), hex(w.ts[2]._id)] }]);
    assert.equal(entries[0].actorName, REPAIR_ACTOR.displayName);
    assert.equal(entries[0].actorUserId, null);
    assert.equal(entries[0].summary, "Linked record deleted");
    assert.equal((await reconcileCli(w.dbName, ["--verify", "--all"])).code, 0);
    const again = await reconcileCli(w.dbName, ["--apply", "--repair-cells", "--all", "--pause-ms", "0"]);
    assert.deepEqual(again.out.repairedCells, { cells: 0, conflicts: 0 }, "idempotent");
    await assert.rejects(reconcileCli(w.dbName, ["--verify", "--repair-cells", "--all"]), /--repair-cells goes with --apply/);
  });

  test("pending cleanup is distinguished: an ID a pending job covers is reported `pending`, never repaired (the job does it); verify exit 2", async () => {
    const w = await dead();
    await w.connection.withTransaction((session) => w.links.queueRecords(w.target._id, [w.ts[0]._id], session, ACTOR));
    const r = await w.links.reconcile(w.host, { apply: true, repairCells: true });
    assert.equal(r.repairedCells, undefined);
    assert.ok(r.pending >= 1);
    assert.equal(await W.versionOf(w.db, w.hs[0]._id), 1);
    assert.equal((await reconcileCli(w.dbName, ["--verify", "--all"])).code, 2);
  });

  test("I3 dangling IDs (the row still exists) are left to --resume (a job), not pulled by the I4 repair", async () => {
    const w = await dead();
    const t2 = w.ts[2]._id;
    await w.db.collection("records").deleteOne({ _id: t2 }); // its rows stay → dangling
    const r = await w.links.reconcile(w.host, { apply: true, repairCells: true });
    assert.equal(r.repairedCells, 1, "only the dead ID's cell");
    assert.deepEqual(await W.cellOf(w.db, w.hs[0]._id), [hex(w.ts[1]._id), hex(t2)]);
    assert.equal(await W.rowsTo(w.db, t2), 1);
  });

  test("compare-and-set: an employee edit committed inside the repair window is KEPT — the repair's write conflicts and re-runs on the newer version (or skips as a conflict); never a lost update", async () => {
    let fire = null, reads = 0;
    const w = await dead({ pause: async (s) => { if (s !== "repair-cells-after-read") return; reads += 1; if (fire) { const f = fire; fire = null; await f(); } } });
    fire = () => w.db.collection("records").updateOne({ _id: w.hs[0]._id }, { $set: { "values.note": "employee" }, $inc: { version: 1 } });
    const r1 = await w.links.reconcile(w.host, { apply: true, repairCells: true });
    assert.equal((r1.repairedCells || 0) + (r1.repairConflicts || 0), 1);
    if (r1.repairedCells) assert.ok(reads >= 2, "the repair re-read the record after the conflicting edit (transaction retry)");
    const mid = await w.db.collection("records").findOne({ _id: w.hs[0]._id });
    assert.equal(mid.values.note, "employee", "the employee's edit is never overwritten");
    if (r1.repairConflicts) assert.equal(mid.values.client.length, 3, "skipped: nothing pulled over the newer version");
    else assert.equal(mid.version, 3, "employee bump + one repair bump");
    await w.links.reconcile(w.host, { apply: true, repairCells: true });
    const fin = await w.db.collection("records").findOne({ _id: w.hs[0]._id });
    assert.equal(fin.values.note, "employee");
    assert.deepEqual(fin.values.client, [hex(w.ts[1]._id), hex(w.ts[2]._id)]);
  });

  test("compare-and-set (no transaction retry possible): a stale version read → `conflict`, the cell is left exactly as the newer write made it", async () => {
    const w = await dead();
    const fields = { _id: 1, version: 1, "values.client": 1 };
    // The repair's CAS step in isolation: a version that no longer matches (the record was edited after this read).
    const fresh = await w.db.collection("records").findOne({ _id: w.hs[0]._id }, { projection: fields });
    await w.db.collection("records").updateOne({ _id: w.hs[0]._id }, { $inc: { version: 1 }, $set: { "values.note": "newer" } });
    const cas = await w.db.collection("records").updateOne({ _id: fresh._id, version: fresh.version, "values.client": { $in: [hex(w.ts[0]._id)] } }, { $pull: { "values.client": { $in: [hex(w.ts[0]._id)] } } });
    assert.equal(cas.matchedCount, 0, "the filter shape repairDeadCells uses can't match a newer version");
    assert.equal((await w.db.collection("records").findOne({ _id: w.hs[0]._id })).values.client.length, 3);
  });

  test(`concurrency (${ITER}×): repair ∥ an employee adding a valid link to the same cell — the employee's link always survives; no dead ID after ≤ 2 runs; rows = cells`, async () => {
    let conflicts = 0;
    for (let i = 0; i < ITER; i += 1) {
      const w = await dead();
      const extra = rec(w.target);
      await w.db.collection("records").insertOne(extra);
      const writer = new RecordLinkService({ db: w.db, connection: w.connection });
      const [rep, edit] = await Promise.allSettled([
        w.links.reconcile(w.host, { apply: true, repairCells: true }),
        (async () => { await new Promise((r) => setTimeout(r, Math.random() * 15)); const cur = await w.db.collection("records").findOne({ _id: w.hs[0]._id }); return writer.setLinks(w.host, w.hs[0]._id, "client", [...cur.values.client, hex(extra._id)], cur.version); })()
      ]);
      assert.equal(rep.status, "fulfilled", String(rep.reason));
      conflicts += rep.value.repairConflicts || 0;
      if (edit.status === "rejected") assert.equal(edit.reason?.status, 409, String(edit.reason));
      await w.links.reconcile(w.host, { apply: true, repairCells: true });
      const cell = await W.cellOf(w.db, w.hs[0]._id);
      assert.ok(!cell.includes(hex(w.ts[0]._id)), "dead ID gone");
      if (edit.status === "fulfilled") assert.ok(cell.includes(hex(extra._id)), "the employee's link survives");
      const r = await w.links.reconcile(w.host);
      assert.equal(r.missing + r.extra + (r.dead || 0), 0, JSON.stringify(r));
    }
    assert.ok(conflicts >= 0);
  });

  test("worker back-pressure: under latency pressure the worker sleeps (bounded per batch) between batches and still finishes the job; pauses reach the summary", async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target } = boards();
    const t = rec(target);
    await db.collection("records").insertOne(t);
    const load = new LoadMonitor({ metrics: new MiniMetrics(), bounds: { maxPausePerBatchMS: 10, pauseMS: 5 } });
    const links = new RecordLinkService({ db, connection, limits: { pauseMS: 0, batch: 2, immediate: 1 }, load });
    await seedInbound(db, links, host, t, 5);
    await links.deleteRecord(target._id, t._id, { expectedVersion: 1, actor: ACTOR }); // 5 > immediate → a records job
    assert.equal(await db.collection(CLEANUPS).countDocuments({ phase: { $ne: "done" } }), 1);
    for (let i = 0; i < 10; i += 1) load.observe("write", 9000); // employees' relationship writes are slow right now
    const sleeps = [];
    links.loadSleep = async (ms) => { sleeps.push(ms); };
    const out = await links.runCleanups({ until: "idle" });
    assert.ok(out.batches >= 3);
    assert.ok(sleeps.length >= out.batches * 2, `paused before every batch (${sleeps.length} sleeps / ${out.batches} batches)`);
    assert.ok(out.loadWaitMS <= out.batches * 10, "bounded per batch: slowed, never stalled");
    assert.equal(await W.rowsTo(db, t._id), 0);
    assert.equal(await W.cellsPointingAt(db, [t._id]), 0);
    assert.ok(load.summary().pauses.latency >= out.batches);
    assert.ok(load.summary().batches.samples >= out.batches, "batches are measured");
    // No pressure → no sleep at all.
    const calm = new RecordLinkService({ db, connection, limits: { pauseMS: 0 }, load: new LoadMonitor({ metrics: new MiniMetrics() }) });
    const s2 = []; calm.loadSleep = async (ms) => { s2.push(ms); };
    await calm.runCleanups({ until: "idle" });
    assert.deepEqual(s2, []);
  });

  test("relationship writes feed the monitor (latency samples); System Health: load for administrators, the §21.3 subset for viewers", async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target } = boards();
    const t = rec(target), h = rec(host, { client: [] });
    await db.collection("boards").insertMany([host, target]);
    await db.collection("records").insertMany([t, h]);
    const load = new LoadMonitor({ metrics: new MiniMetrics() });
    const links = new RecordLinkService({ db, connection, load });
    await links.setLinks(host, h._id, "client", [hex(t._id)], 1);
    assert.equal(load.summary().writes.samples, 1);
    const admin = await links.healthSummary();
    assert.ok(admin.load && admin.load.state === "normal" && admin.load.pauses);
    await db.collection(CLEANUPS).insertOne({ ...LC.newJob("records", { boardId: new ObjectId(), recordIds: [new ObjectId()] }, `records:${new ObjectId().toHexString()}`, { userId: new ObjectId(), displayName: "Secret Person" }, new Date()), attempts: 6, lastError: "WriteConflict" });
    links.healthCache = null;
    const full = { generatedAt: new Date().toISOString(), server: {}, database: {}, api: {}, integrations: { monday: {}, googleDrive: {} }, jobs: { relationCleanup: await links.healthSummary() } };
    const v = viewerView(full).jobs.relationCleanup;
    assert.deepEqual(Object.keys(v).sort(), ["completed24h", "enabled", "held", "integrity", "lastSuccessAt", "oldestPendingAgeSec", "pending", "ready", "running", "status"].sort());
    assert.equal(v.held, 1);
    assert.equal(v.status, "degraded");
    assert.deepEqual(Object.keys(v.integrity).sort(), ["at", "result"]);
    assert.doesNotMatch(JSON.stringify(v), /[0-9a-f]{24}|WriteConflict|Secret|load|jobId|invariants/, "no job IDs, error codes, names, load details or per-invariant counts");
  });
});
