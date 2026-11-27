// Conversion engine monitoring (G4 D7): conversion failures by reason code, batch timings, recovery runs and failures, orphan
// locks found / repaired — counts and timings only, never a board, column, job or record ID or a value. Fake MongoDB,
// synthetic data.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase, COLLECTIONS } = require("../src/db/bootstrap");
const { FakeMongoClient } = require("./support/fake-mongo");
const { ensureConversionCollections, CONVERSION_COLLECTIONS: CC } = require("../src/conversion/collections");
const { writeMetrics } = require("../src/monitoring/write-metrics");
const { clock, makeBoard, engineFor, startMulti } = require("./support/conversion-fixture");

const OBJECTID_RE = /(^|[^0-9a-f])[0-9a-f]{24}([^0-9a-f]|$)/i;

async function fakeEnv() {
  const fake = new FakeMongoClient();
  const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
  await connection.connect();
  await ensureDatabase(connection.db);
  await ensureConversionCollections(connection.db);
  return { db: connection.db, connection };
}
const counter = (name) => writeMetrics.snapshot().counters[name] || { total: 0, by: {} };

describe("conversion engine metrics", () => {
  test("a conversion: transactions labelled 'conversion', batch timings; a step error and a verify failure counted by reason; recovery and orphan locks counted; no IDs or values", async () => {
    writeMetrics.reset();
    const { db, connection } = await fakeEnv();
    const c = clock(), b = await makeBoard(db, { records: 120, cell: (i) => ["a", "b", "c"][i % 3] }), engine = engineFor(connection, c);
    const { job } = await startMulti(engine, db, b);
    assert.ok(counter("tx.calls").by.conversion >= 1, "the start transaction is counted as 'conversion'");
    const done = await engine.run(job._id);
    assert.equal(done.state, "done");
    const t = writeMetrics.snapshot().timings["conversion.batch"];
    assert.equal(t.apply.count, 2, "two apply batches of 100");

    // A step error (a simulated non-transient failure) → counted as ERROR; a verify that finds a value no rule accepts → VERIFY.
    const b2 = await makeBoard(db, { records: 30, cell: (i) => ["a", "b", "c"][i % 3] }), e2 = engineFor(connection, c, { faults: (p) => { if (p === "apply:afterRecords") throw Object.assign(new Error("synthetic"), { code: "SOMETHING_ELSE" }); }, options: { maxAttempts: 1 } });
    const { job: j2 } = await startMulti(e2, db, b2);
    assert.equal((await e2.run(j2._id)).state, "failed");
    assert.equal(counter("conversion.failures").by.ERROR, 1, "an unknown code is recorded as ERROR, never as itself");
    const b3 = await makeBoard(db, { records: 30, cell: (i) => ["a", "b", "c"][i % 3] }), e3 = engineFor(connection, c, { faults: (p) => { if (p === "apply:afterCommit") faultHook(); } });
    let faultHook = () => {};
    const { job: j3 } = await startMulti(e3, db, b3);
    faultHook = () => { faultHook = () => {}; injected = db.collection(COLLECTIONS.records).updateOne({ _id: b3.ids[29] }, { $set: { "values.kind": { synthetic: "unchecked" } } }); };
    let injected = null;
    const r3 = await e3.run(j3._id);
    await injected;
    assert.equal(r3.state, "failed", "a converted cell changed by lock-ignoring code: verification fails");
    assert.equal(counter("conversion.failures").by.VERIFY, 1);
    // Recovery: an orphan lock (its job missing) is found and repaired.
    await db.collection(COLLECTIONS.boards).updateOne({ _id: b.boardId }, { $set: { "columnMeta.note.lock": { jobId: new ObjectId(), kind: "convert", since: c.now(), to: "number", writes: 0 } } });
    await engine.recover();
    assert.equal(counter("recovery.runs").total, 1);
    assert.equal(counter("locks.orphansFound").total, 1);
    assert.equal(counter("locks.orphansRepaired").total, 1);
    // A recovery that throws is counted.
    const broken = engineFor({ get db() { throw Object.assign(new Error("synthetic down"), { code: "DOWN" }); }, withTransaction: async () => {} }, c);
    await assert.rejects(broken.recover());
    assert.equal(counter("recovery.failures").total, 1);
    const text = JSON.stringify(writeMetrics.snapshot()) + (writeMetrics.summaryLine(Date.now() + 1e9) || "");
    assert.ok(!OBJECTID_RE.test(text), "no ObjectId");
    for (const id of [b.boardId, b2.boardId, job._id, j2._id, j3._id, b.ids[0]]) assert.ok(!text.includes(String(id)), "no board / job / record id");
    for (const v of ["synthetic", "Synthetic", "unchecked", "kind", "note"]) assert.ok(!text.includes(v), `no value or column key (${v})`);
    assert.ok(await db.collection(CC.jobs).countDocuments({}) >= 3);
  });

  test("blocked jobs are counted by reason class (values refused / preview stale), never by value", async () => {
    writeMetrics.reset();
    const { db, connection } = await fakeEnv();
    const c = clock(), b = await makeBoard(db, { records: 20, cell: (i) => ["a", "b", "c"][i % 3] }), engine = engineFor(connection, c);
    const { job } = await startMulti(engine, db, b);
    // Lock-ignoring code writes a value no rule accepts during the grace period: the check refuses it.
    await db.collection(COLLECTIONS.records).updateOne({ _id: b.ids[0] }, { $set: { "values.kind": { synthetic: true } } });
    assert.equal((await engine.run(job._id)).state, "blocked");
    assert.equal(counter("conversion.failures").by.VALUES_REFUSED, 1);
    const b2 = await makeBoard(db, { records: 20, cell: (i) => ["a", "b", "c"][i % 3] });
    const { job: j2 } = await startMulti(engine, db, b2);
    await db.collection(COLLECTIONS.boards).updateOne({ _id: b2.boardId }, { $inc: { "columnMeta.kind.writes": 1 } }); // counter moved under the lock
    assert.equal((await engine.run(j2._id)).state, "blocked");
    assert.equal(counter("conversion.failures").by.PREVIEW_STALE, 1);
  });

  test("contention: aborted batch attempts are retried with a smaller batch, then re-queued; never a failure attempt; counted without IDs", async () => {
    writeMetrics.reset();
    const { db, connection } = await fakeEnv();
    const c = clock(), b = await makeBoard(db, { records: 250, cell: (i) => ["a", "b", "c"][i % 3] });
    // The first 6 apply attempts abort like a WriteConflict (TransientTransactionError label): 4 in the first step (100 → 50 →
    // 25 → 12 → re-queued at 10), 2 more after the re-queue; then everything commits.
    let aborts = 6;
    const conflict = () => Object.assign(new Error("synthetic write conflict"), { code: 112, codeName: "WriteConflict", hasErrorLabel: (l) => l === "TransientTransactionError" });
    const engine = engineFor(connection, c, { faults: (p) => { if (p === "apply:afterRecords" && aborts > 0) { aborts -= 1; throw conflict(); } } });
    const { job } = await startMulti(engine, db, b);
    const done = await engine.run(job._id);
    assert.equal(done.state, "done");
    assert.equal(done.attempts || 0, 0, "contention never counts as a failure attempt");
    assert.equal(done.counts.changed, 250, "every record converted exactly once");
    assert.equal(await db.collection(CC.backups).countDocuments({ jobId: job._id }), 250, "one backup per record (aborted attempts left nothing)");
    const snap = writeMetrics.snapshot().counters;
    assert.equal(snap["conversion.batchRetries"].by.apply, 6);
    assert.equal(snap["conversion.batchShrinks"].by.apply, 4, "100 → 50 → 25 → 12 → 10 (floor)");
    assert.equal(snap["conversion.batchRequeues"].by.apply, 1);
    assert.equal(snap["conversion.failures"].by.CONTENDED, 1);
    assert.equal(snap["conversion.batchAttempts"].by.a5_8, 1, "the contended batch committed on its 7th attempt");
    const text = JSON.stringify(writeMetrics.snapshot());
    assert.ok(!OBJECTID_RE.test(text), "no ObjectId");
  });
});
