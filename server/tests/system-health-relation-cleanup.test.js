// System Health — relationship cleanup (doc 25 §21): status rules, counts only (no board / record / column IDs, names, values or
// actors), indexed reads only (explain: IXSCAN on `pending` for Q1–Q3, no COLLSCAN, no in-memory SORT), the 30 s cache, and the
// viewer allow-list (the §21.3 subset: counts and fixed words only). Local test MongoDB only (127.0.0.1:27027; throwaway databases;
// skipped when not running; never server/.env).
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const W = require("./support/connect-cleanup-world");
const LC = require("../src/relations/link-cleanup");
const { RecordLinkService, RecordLinkStatus } = require("../src/relations/record-links");
const { viewerView } = require("../src/routes/system-health");

const stages = (p) => { const out = []; const walk = (s) => { if (!s) return; out.push(s.stage + (s.indexName ? `:${s.indexName}` : "")); walk(s.inputStage); (s.inputStages || []).forEach(walk); }; walk(p); return out; };

describe("System Health relationship cleanup (local test MongoDB)", { concurrency: false }, async () => {
  // §21.3 (implemented 2026-11-27, superseding the earlier admin-only choice): viewers get the allow-listed subset only.
  test("viewers (SYSTEM_HEALTH_VIEWER_OIDS) get the §21.3 subset only: counts and fixed words — never job IDs, error codes, per-invariant counts or load; no part while Connect is off", () => {
    const admin = { enabled: true, ready: true, status: "degraded", jobs: { pending: 2, running: 1, held: 1, completed24h: 4, active: 4 }, oldestPendingAgeSec: 30, retries: 3, lastSuccessAt: "2026-11-27T10:00:00.000Z", integrity: { result: "drift", at: "2026-11-27T09:00:00.000Z", exitCode: 1, invariants: { I1: 2 } }, rows: 10, active: [{ jobId: "65a000000000000000000099", kind: "board", lastError: "WriteConflict" }], load: { state: "slowed", reason: "latency" } };
    const full = { generatedAt: new Date().toISOString(), server: {}, database: {}, api: {}, integrations: { monday: {}, googleDrive: {} }, jobs: { relationCleanup: admin } };
    assert.deepEqual(viewerView(full).jobs.relationCleanup, { enabled: true, ready: true, status: "degraded", pending: 2, running: 1, held: 1, completed24h: 4, oldestPendingAgeSec: 30, lastSuccessAt: "2026-11-27T10:00:00.000Z", integrity: { result: "drift", at: "2026-11-27T09:00:00.000Z" } });
    assert.deepEqual(viewerView({ ...full, jobs: { relationCleanup: { status: "<script>", integrity: { result: "x" } } } }).jobs.relationCleanup.status, "unknown", "fixed vocabulary");
    assert.deepEqual(viewerView({ ...full, jobs: { relationCleanup: { unavailable: true, error: "SECRET_CODE" } } }).jobs.relationCleanup, { unavailable: true });
    assert.equal("relationCleanup" in viewerView({ ...full, jobs: {} }).jobs, false, "Connect off: no part for viewers either");
  });

  const world = await W.openWorld({ prefix: "sh" });
  if (!world) { test("local test instance not running: SKIPPED, nothing proven here", { skip: true }, () => {}); return; }
  before(() => world.connect());
  after(() => world.close());
  const seed = async (db, docs) => { if (docs.length) await db.collection(LC.CLEANUP_COLLECTION).insertMany(docs); };
  const job = (over = {}) => ({ ...LC.newJob("records", { boardId: new ObjectId(), recordIds: [new ObjectId()] }, `records:${new ObjectId().toHexString()}`, { userId: new ObjectId(), displayName: "Secret Person" }, new Date()), ...over });

  test("healthy / degraded rules: held job, oldest pending ≥ 15 min, drift, stale or missing verify; counts only", async () => {
    const { db } = await world.fresh({ cleanups: true });
    const now = new Date();
    await db.collection(LC.CLEANUP_COLLECTION).insertOne({ _id: "verify", kind: "status", v: 1, at: now, exitCode: 0, durationMs: 5, invariants: { I1: 0, I2: 0, I3: 0, I4: 0, I5: 0, I6: 0 }, boards: 2 });
    await seed(db, [job({ phase: "done", doneAt: new Date(now - 3600e3), leaseUntil: null }), job()]);
    let h = await LC.cleanupHealth(db, { now });
    assert.equal(h.status, "healthy");
    assert.deepEqual({ ...h.jobs }, { pending: 1, running: 0, held: 0, completed24h: 1, active: 1 });
    assert.equal(h.integrity.result, "clean");
    const text = JSON.stringify(h);
    assert.doesNotMatch(text, /Secret Person|boardId|recordIds|columnKey|actor/, "no names, subjects or actors");
    await seed(db, [job({ attempts: LC.CLEANUP_LIMITS.maxAttempts, lastError: "WriteConflict" })]);
    h = await LC.cleanupHealth(db, { now });
    assert.equal(h.status, "degraded"); assert.equal(h.jobs.held, 1);
    assert.ok(h.active.some((a) => a.lastError === "WriteConflict"));
    const { db: db2 } = await world.fresh({ cleanups: true });
    await seed(db2, [job({ createdAt: new Date(now - 16 * 60e3) })]);
    await db2.collection(LC.CLEANUP_COLLECTION).insertOne({ _id: "verify", kind: "status", v: 1, at: now, exitCode: 2, durationMs: 5, invariants: {}, boards: 1 });
    h = await LC.cleanupHealth(db2, { now });
    assert.equal(h.status, "degraded", "oldest pending ≥ 15 min (I6)");
    assert.equal(h.integrity.result, "pending");
    const { db: db3 } = await world.fresh({ cleanups: true });
    h = await LC.cleanupHealth(db3, { now });
    assert.equal(h.integrity.result, "unknown"); assert.equal(h.status, "degraded", "no verify result yet (or older than 26 h)");
    h = await LC.cleanupHealth(db3, { now, ready: { ok: false } });
    assert.equal(h.status, "unavailable");
  });

  test("explain: Q1 active set, Q2 done in 24 h, Q3 newest done and lease acquisition are IXSCANs on `pending` — no COLLSCAN, no SORT", async () => {
    const { db } = await world.fresh({ cleanups: true });
    const now = new Date();
    await seed(db, [...Array.from({ length: 300 }, (_, i) => job({ phase: "done", doneAt: new Date(now - i * 3600e3), leaseUntil: null })), ...Array.from({ length: 5 }, () => job())]);
    const c = db.collection(LC.CLEANUP_COLLECTION);
    const plans = {
      Q1: await c.find({ phase: { $in: [...LC.ACTIVE_PHASES] } }).hint("pending").limit(1000).explain("executionStats"),
      Q2: await c.find({ phase: "done", leaseUntil: null, doneAt: { $gte: new Date(now - 86400e3) } }).hint("pending").explain("executionStats"),
      Q3: await c.find({ phase: "done", leaseUntil: null }).sort({ doneAt: -1 }).hint("pending").limit(1).explain("executionStats"),
      lease: await c.find(LC.acquireFilter(now, LC.CLEANUP_LIMITS)).limit(1).explain("executionStats")
    };
    for (const [name, e] of Object.entries(plans)) {
      const s = stages(e.queryPlanner.winningPlan);
      assert.ok(s.includes("IXSCAN:pending"), `${name}: ${s.join(" < ")}`);
      assert.ok(!s.includes("COLLSCAN") && !s.includes("SORT"), `${name}: ${s.join(" < ")}`);
    }
    assert.equal(plans.Q2.executionStats.totalKeysExamined, plans.Q2.executionStats.nReturned, "Q2: doneAt is a range on the index (no filter over all done jobs)");
    assert.equal(plans.Q3.executionStats.totalKeysExamined, 1, "Q3: one key");
  });

  test("RecordLinkService.healthSummary is cached 30 s in process", async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const links = new RecordLinkService({ db, connection, status: new RecordLinkStatus({ ok: true }) });
    const first = await links.healthSummary();
    await seed(db, [job()]);
    assert.equal(await links.healthSummary(), first, "same object within 30 s");
    links.healthCache.at -= LC.CLEANUP_TUNING.healthCacheMS + 1;
    assert.equal((await links.healthSummary()).jobs.pending, 1);
  });
});
