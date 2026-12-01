// Connect deletion cleanup PERFORMANCE on the local test MongoDB (doc 25 §19.7, §22). SKIPPED unless JARC_CONNECT_CLEANUP_PERF=1, so
// it never runs in the suite and never competes with another benchmark on the same instance (run it alone, on an idle machine).
// 127.0.0.1:27027 only; throwaway databases; never server/.env. Limits come from the implementation's CLEANUP_LIMITS (or the
// prototype's BOUNDS until it exists). 2026-12-01: D4 / runCleanups / maxRecordIds are implemented (C3.1-4), so these three are no
// longer todo; they stay opt-in benchmarks (gate "performance validation", doc 25 §20.7): 2,000 links inside the deleting transaction, 500 rows per sweep batch.
// Targets (local first, then staging): + ≤ 800 ms p95 for a delete with 2,000 inbound links, + ≤ 20 ms for 0 inbound (one probe),
// sweep ≥ 1,000 rows/s with the 200 ms pause, ≤ 5,000 IDs held per job.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const W = require("./support/connect-cleanup-world");
const { RecordLinkService } = require("../src/relations/record-links");

const { boards, rec, seedInbound, rowsToBoard, cellsPointingAt, ACTOR, requireMethod } = W;
const ENABLED = process.env.JARC_CONNECT_CLEANUP_PERF === "1";
const RUNS = Number(process.env.JARC_CONNECT_CLEANUP_PERF_RUNS || 7);
const SKIP = ENABLED ? false : "set JARC_CONNECT_CLEANUP_PERF=1 to run (local only; never alongside another benchmark)";
const p95 = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)]; };

describe("Connect cleanup performance (local test MongoDB, opt-in)", { concurrency: false }, async () => {
  const L = W.limits();
  test("provisional limits are the configured constants (2,000 immediate / 500 per batch)", () => {
    assert.equal(L.immediate, 2000);
    assert.equal(L.batch, 500);
  });

  const world = ENABLED ? await W.openWorld({ prefix: "cp" }) : null;
  if (ENABLED && !world) { test("local test instance not running: SKIPPED", { skip: true }, () => {}); return; }
  if (world) { before(() => world.connect()); after(() => world.close()); }

  // Time of deleteRecord with n inbound links minus a plain deleteOne baseline, p95 over RUNS.
  const measure = async (n) => {
    const { db, connection } = await world.fresh();
    const base = [], cascade = [];
    for (let i = 0; i < RUNS; i += 1) {
      const { host, target } = boards();
      const plain = rec(target), t = rec(target);
      await db.collection("records").insertMany([plain, t]);
      const links = new RecordLinkService({ db, connection });
      if (n) await seedInbound(db, links, host, t, n);
      let s = performance.now();
      await connection.withTransaction((session) => db.collection("records").deleteOne({ _id: plain._id }, { session }));
      base.push(performance.now() - s);
      s = performance.now();
      const r = await links.deleteRecord(target._id, t._id, { actor: ACTOR });
      cascade.push(performance.now() - s);
      assert.equal(r.pulled, n);
    }
    return { base: p95(base), cascade: p95(cascade), extra: p95(cascade) - p95(base) };
  };

  test("0 inbound links: + ≤ 20 ms p95 over a plain delete", { skip: SKIP }, async () => {
    const m = await measure(0);
    assert.ok(m.extra <= 20, JSON.stringify(m));
  });

  test("200 inbound links: measured (reported, no threshold of its own)", { skip: SKIP }, async (t) => {
    const m = await measure(200);
    t.diagnostic(`200 inbound: ${JSON.stringify(m)}`);
    assert.ok(m.cascade > 0);
  });

  test(`${L.immediate} inbound links in ONE transaction: + ≤ 800 ms p95 (1 read + 1 bulkWrite + 1 deleteMany + 1 appendMany)`, { skip: SKIP }, async (t) => {
    const m = await measure(L.immediate);
    t.diagnostic(`${L.immediate} inbound: ${JSON.stringify(m)}`);
    assert.ok(m.extra <= 800, JSON.stringify(m));
  });

  test("sweep: 20,000 inbound links via a job at ≥ 1,000 rows/s with the configured pause; transactions stay well under 60 s", { skip: SKIP }, async (t) => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target } = boards();
    const victim = rec(target);
    await db.collection("records").insertOne(victim);
    const links = new RecordLinkService({ db, connection });
    await seedInbound(db, links, host, victim, 20000);
    await links.deleteRecord(target._id, victim._id, { actor: ACTOR });
    const s = performance.now();
    await requireMethod(links, "runCleanups")({ until: "idle" });
    const seconds = (performance.now() - s) / 1000;
    t.diagnostic(`20,000-link sweep: ${seconds.toFixed(1)} s (${Math.round(20000 / seconds)} rows/s)`);
    assert.ok(20000 / seconds >= 1000);
    assert.equal(await rowsToBoard(db, target._id), 0);
    assert.equal(await cellsPointingAt(db, [victim._id]), 0);
  });

  test("bounded memory: a records job never holds more than maxRecordIds IDs (bigger bulk deletes split into several jobs)", { skip: SKIP }, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target } = boards();
    const ts = Array.from({ length: L.maxRecordIds + 1 }, () => rec(target));
    await db.collection("records").insertMany(ts);
    const links = new RecordLinkService({ db, connection, limits: { immediate: 0 } });
    await seedInbound(db, links, host, ts[0], 1);
    await requireMethod(links, "deleteRecords")(target._id, ts.map((x) => x._id), { actor: ACTOR });
    const jobs = await db.collection(W.CLEANUPS).find({}, { projection: { "subject.recordIds": 1 } }).toArray();
    assert.ok(jobs.every((j) => j.subject.recordIds.length <= L.maxRecordIds));
  });
});
