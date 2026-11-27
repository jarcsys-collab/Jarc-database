// Connect cleanup JOBS (doc 25 §19.3, D5): durable cursor, lease, crash / restart resume, duplicate workers, poison jobs held (never
// dropped), readiness off, idempotent insert and reprocessing, configurable provisional limits. Local test MongoDB only
// (127.0.0.1:27027; throwaway databases; skipped when not running; never server/.env).
// Small limits ({ immediate: 10, batch: 5, pauseMS: 0 }) keep every test cheap; the real defaults are asserted separately.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const W = require("./support/connect-cleanup-world");
const { RecordLinkService, RecordLinkStatus, BOUNDS, COLLECTION } = require("../src/relations/record-links");

const { boards, rec, cellOf, versionOf, rowsTo, cellsPointingAt, seedInbound, ACTOR, hex, requireMethod, requireCleanup, CLEANUPS } = W;
const SMALL = Object.freeze({ immediate: 10, batch: 5, pauseMS: 0, leaseMS: 60000, maxAttempts: 5 });

describe("Connect cleanup jobs (local test MongoDB)", { concurrency: false }, async () => {
  // ---- Limits (no database) -------------------------------------------------------------------------------------------------
  test("provisional limits: 2,000 links inside the deleting transaction, 500 rows per sweep batch (prototype BOUNDS, frozen)", () => {
    assert.equal(BOUNDS.cascade, 2000);
    assert.equal(BOUNDS.batch, 500);
    assert.ok(Object.isFrozen(BOUNDS));
  });

  test("CLEANUP_LIMITS are named constants (not variables), frozen, and overridable per service instance for tests and staging tuning", { todo: "C3.1-4: link-cleanup.js CLEANUP_LIMITS + RecordLinkService({ limits })" }, () => {
    const { CLEANUP_LIMITS } = requireCleanup();
    assert.deepEqual({ ...CLEANUP_LIMITS }, { immediate: 2000, batch: 500, pauseMS: 200, leaseMS: 60000, maxAttempts: 5, maxRecordIds: 5000 });
    assert.ok(Object.isFrozen(CLEANUP_LIMITS));
    const links = new RecordLinkService({ db: { collection: () => ({}) }, connection: null, limits: { immediate: 10 } });
    assert.equal(links.limits.immediate, 10);
    assert.equal(links.limits.batch, 500, "unspecified limits keep their defaults");
    assert.equal(CLEANUP_LIMITS.immediate, 2000, "an override never changes the defaults");
  });

  const world = await W.openWorld({ prefix: "cj" });
  if (!world) { test("local test instance not running: SKIPPED, nothing proven here", { skip: true }, () => {}); return; }
  before(() => world.connect());
  after(() => world.close());
  const service = (db, connection, extra = {}) => new RecordLinkService({ db, connection, limits: SMALL, workerId: "w1", ...extra });
  // A deleted target with n inbound links (> SMALL.immediate → a records job).
  const seeded = async (db, connection, n, extra) => {
    const { host, target } = boards();
    const t = rec(target);
    await db.collection("records").insertOne(t);
    const links = service(db, connection, extra);
    const hosts = await seedInbound(db, links, host, t, n);
    return { host, target, t, hosts, links };
  };
  const bumps = async (db, hosts) => (await db.collection("records").find({ _id: { $in: hosts.map((h) => h._id) } }, { projection: { version: 1 } }).toArray()).map((d) => d.version - 1);

  test("the prototype's sweeps are paced by BOUNDS.batch (1,100 rows → 3 deletes of ≤ 500)", async () => {
    const { db, connection } = await world.fresh();
    const { host, target } = boards();
    const rows = Array.from({ length: 1100 }, () => ({ v: 1, fromBoardId: host._id, fromRecordId: new ObjectId(), columnKey: "client", toBoardId: target._id, toRecordId: new ObjectId(), origin: "cell", createdAt: new Date() }));
    await db.collection(COLLECTION).insertMany(rows);
    const links = new RecordLinkService({ db, connection });
    const sizes = [];
    const real = links.links.deleteMany.bind(links.links);
    links.links.deleteMany = (filter, ...rest) => { sizes.push(filter._id.$in.length); return real(filter, ...rest); };
    assert.equal(await links.onColumnDeleted(host._id, "client"), 1100);
    assert.deepEqual(sizes, [500, 500, 100]);
  });

  test("D5: a crash during a board sweep leaves DURABLE work (a job), and a new worker finishes it", { todo: "D5: onBoardDeleted inserts a board job; nothing in memory only" }, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target } = boards();
    const ts = Array.from({ length: 3 }, () => rec(target));
    await db.collection("records").insertMany(ts);
    const links = new RecordLinkService({ db, connection });
    const hosts = [];
    for (const t of ts) hosts.push(...await seedInbound(db, links, host, t, 4));
    await db.collection("records").deleteMany({ boardId: target._id });
    // Fault injection: the first row delete crashes (process killed mid-sweep).
    const real = links.links.deleteMany.bind(links.links);
    let calls = 0;
    links.links.deleteMany = (...a) => { calls += 1; if (calls === 1) return Promise.reject(new Error("crash")); return real(...a); };
    await Promise.allSettled([links.onBoardDeleted(target._id, { actor: ACTOR })]);
    const durable = await db.collection(CLEANUPS).countDocuments({ kind: "board", "subject.boardId": target._id, phase: { $ne: "done" } });
    assert.equal(durable, 1, "D5: the remaining work is a job in recordLinkCleanups, not lost with the process");
    await requireMethod(new RecordLinkService({ db, connection }), "runCleanups")({ until: "idle" });
    assert.equal(await W.rowsToBoard(db, target._id), 0);
    assert.equal(await cellsPointingAt(db, ts.map((t) => t._id)), 0);
  });

  test("the job is inserted IFF the delete commits (forced abort after the insert → no job, no delete)", { todo: "C3.1-4: job insert inside the deleting transaction" }, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { target, t, links } = await seeded(db, connection, 12);
    const deleteRecords = requireMethod(links, "deleteRecords");
    await assert.rejects(connection.withTransaction(async (session) => { await deleteRecords(target._id, [t._id], { session, actor: ACTOR }); throw new Error("abort"); }), /abort/);
    assert.equal(await db.collection(CLEANUPS).countDocuments({}), 0, "no job for a rolled-back delete");
    assert.equal(await db.collection("records").countDocuments({ _id: t._id }), 1, "no delete either");
    await deleteRecords(target._id, [t._id], { actor: ACTOR });
    const jobs = await db.collection(CLEANUPS).find({}).toArray();
    assert.equal(jobs.length, 1, "a committed delete always has its job");
    assert.equal(jobs[0].kind, "records");
    assert.equal(jobs[0].phase, "inbound");
    assert.deepEqual(jobs[0].subject.recordIds.map(hex), [hex(t._id)]);
    assert.deepEqual(jobs[0].actor, { userId: ACTOR.userId, displayName: ACTOR.displayName });
    assert.equal(await rowsTo(db, t._id), 12, "all-or-job: nothing pulled in the transaction");
  });

  test("interrupted job: crash after batch 2, a restarted worker resumes from the job's counters; result equals an uninterrupted run; no record bumped twice", { todo: "C3.1-4: runCleanups + resumable phases" }, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    let batches = 0;
    const { target, t, hosts, links } = await seeded(db, connection, 23, { pause: async (s) => { if (s === "after-batch" && ++batches === 2) throw new Error("crash"); } });
    await requireMethod(links, "deleteRecord")(target._id, t._id, { expectedVersion: 1, actor: ACTOR });
    await assert.rejects(requireMethod(links, "runCleanups")({ until: "idle" }), /crash/);
    const job = await db.collection(CLEANUPS).findOne({ kind: "records" });
    assert.equal(job.counts.rows, 10, "two committed batches of 5");
    assert.notEqual(job.phase, "done");
    await db.collection(CLEANUPS).updateOne({ _id: job._id }, { $set: { leaseUntil: new Date(0) } }); // the dead worker's lease expired
    await service(db, connection, { workerId: "w2" }).runCleanups({ until: "idle" });
    const done = await db.collection(CLEANUPS).findOne({ _id: job._id });
    assert.equal(done.phase, "done");
    assert.equal(done.counts.rows, 23);
    assert.equal(done.counts.cells, 23);
    assert.equal(await rowsTo(db, t._id), 0);
    assert.equal(await cellsPointingAt(db, [t._id]), 0);
    assert.deepEqual([...new Set(await bumps(db, hosts))], [1], "every source record bumped exactly once");
    assert.equal(await db.collection("activities").countDocuments({ action: "record.updated", recordId: { $in: hosts.map((h) => h._id) } }), 23, "one activity entry per changed cell, none duplicated by the resume");
  });

  test("lease: a worker that lost its lease writes NOTHING (its batch aborts on the leaseOwner filter)", { todo: "C3.1-4: lease-filtered cursor write" }, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    let stolen = false;
    const { target, t, hosts, links } = await seeded(db, connection, 12, { pause: async (s) => {
      if (s === "before-batch-commit" && !stolen) { stolen = true; await db.collection(CLEANUPS).updateMany({}, { $set: { leaseOwner: "w2", leaseUntil: new Date(Date.now() + 60000) } }); }
    } });
    await requireMethod(links, "deleteRecord")(target._id, t._id, { expectedVersion: 1, actor: ACTOR });
    await Promise.allSettled([requireMethod(links, "runCleanups")({ until: "idle" })]);
    assert.ok(stolen, "the lease was taken during the batch");
    const job = await db.collection(CLEANUPS).findOne({});
    assert.equal(job.leaseOwner, "w2");
    assert.equal(job.counts.rows, 0, "the stale worker's batch did not commit");
    assert.equal(await rowsTo(db, t._id), 12);
    assert.deepEqual([...new Set(await bumps(db, hosts))], [0], "no source record touched by the stale worker");
  });

  test("duplicate workers: two workers on one job never process the same rows (lease); every record bumped once, counts exact", { todo: "C3.1-4: lease protection" }, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { target, t, hosts, links } = await seeded(db, connection, 31);
    await requireMethod(links, "deleteRecord")(target._id, t._id, { expectedVersion: 1, actor: ACTOR });
    const a = service(db, connection, { workerId: "wa" }), b = service(db, connection, { workerId: "wb" });
    const results = await Promise.allSettled([requireMethod(a, "runCleanups")({ until: "idle" }), requireMethod(b, "runCleanups")({ until: "idle" })]);
    assert.ok(results.every((r) => r.status === "fulfilled"), "a worker that finds the job leased just moves on");
    const job = await db.collection(CLEANUPS).findOne({});
    assert.equal(job.phase, "done");
    assert.equal(job.counts.rows, 31);
    assert.deepEqual([...new Set(await bumps(db, hosts))], [1]);
    assert.equal(await db.collection("activities").countDocuments({ recordId: { $in: hosts.map((h) => h._id) } }), 31);
  });

  test("poison job: after maxAttempts the job is HELD (phase kept, lastError = class only), never dropped; --verify exits 1; --resume + a fix finishes it", { todo: "C3.1-4: attempts / held + reconcile --resume" }, async () => {
    const { db, dbName, connection } = await world.fresh({ cleanups: true });
    const failing = { pause: async (s) => { if (s === "before-batch") throw Object.assign(new Error(`cell ${"secret-value"} broke`), { codeName: "WriteConflict" }); } };
    const { host, target, t, links } = await seeded(db, connection, 12, failing);
    await db.collection("boards").insertMany([host, target]);
    await requireMethod(links, "deleteRecord")(target._id, t._id, { expectedVersion: 1, actor: ACTOR });
    for (let i = 0; i < SMALL.maxAttempts + 2; i += 1) {
      await Promise.allSettled([requireMethod(links, "runCleanups")({ until: "idle" })]);
      await db.collection(CLEANUPS).updateMany({}, { $set: { leaseUntil: new Date(0) } });
    }
    const job = await db.collection(CLEANUPS).findOne({});
    assert.ok(job, "never dropped automatically");
    assert.notEqual(job.phase, "done");
    assert.ok(job.attempts >= SMALL.maxAttempts);
    assert.equal(job.lastError, "WriteConflict", "error class only");
    assert.doesNotMatch(JSON.stringify(job), /secret-value/, "never a message or value");
    assert.equal(await rowsTo(db, t._id), 12, "held: nothing half-done");
    assert.equal((await W.reconcileCli(dbName, ["--verify", "--all"])).code, 1, "a held job fails verify (I6)");
    assert.equal((await W.reconcileCli(dbName, ["--resume", "--all"])).code, 0);
    await service(db, connection).runCleanups({ until: "idle" });
    assert.equal((await db.collection(CLEANUPS).findOne({})).phase, "done");
    assert.equal(await cellsPointingAt(db, [t._id]), 0);
  });

  test("readiness off: the delete still succeeds and ALWAYS queues a job; the worker waits until readiness passes", { todo: "C3.1-4: fail closed (principle 5)" }, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const status = new RecordLinkStatus({ ok: false, reason: "index-missing:to_board" });
    const { target, t, links } = await seeded(db, connection, 3, { status });
    const r = await requireMethod(links, "deleteRecord")(target._id, t._id, { expectedVersion: 1, actor: ACTOR });
    assert.equal(r.pulled, 0, "nothing pulled while the index isn't ready (3 links, under the limit)");
    assert.equal(await db.collection("records").countDocuments({ _id: t._id }), 0, "deleting is never blocked by Connect");
    assert.equal(await db.collection(CLEANUPS).countDocuments({ phase: { $ne: "done" } }), 1);
    const idle = await links.runCleanups({ until: "idle" });
    assert.equal(idle.waiting, true);
    assert.equal(await rowsTo(db, t._id), 3, "the worker didn't start");
    status.set({ ok: true, reason: null });
    await links.runCleanups({ until: "idle" });
    assert.equal(await rowsTo(db, t._id), 0);
  });

  test("idempotent insert: the same subject queued twice is ONE job (unique key; 11000 = already queued)", { todo: "C3.1-4: uniq_key" }, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { target } = boards();
    const links = service(db, connection);
    for (let i = 0; i < 2; i += 1) await connection.withTransaction((session) => links.onBoardDeleted(target._id, { session, actor: ACTOR }));
    const jobs = await db.collection(CLEANUPS).find({}).toArray();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].key, `board:${hex(target._id)}`);
  });

  test("idempotent reprocessing: re-running a finished job from the start changes nothing (no version bump, no activity, no rows)", { todo: "C3.1-4: idempotent-by-filter steps (principle 4)" }, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { target, t, hosts, links } = await seeded(db, connection, 12);
    await requireMethod(links, "deleteRecord")(target._id, t._id, { expectedVersion: 1, actor: ACTOR });
    await requireMethod(links, "runCleanups")({ until: "idle" });
    const before = { v: await bumps(db, hosts), a: await db.collection("activities").countDocuments({}) };
    await db.collection(CLEANUPS).updateMany({}, { $set: { phase: "inbound", cursor: null, leaseOwner: null, leaseUntil: null, doneAt: null } });
    await links.runCleanups({ until: "idle" });
    assert.deepEqual(await bumps(db, hosts), before.v);
    assert.equal(await db.collection("activities").countDocuments({}), before.a);
    assert.equal((await db.collection(CLEANUPS).findOne({})).phase, "done");
  });

  test("retention: done jobs are kept (no TTL index) for the reconcile script to remove with approval", { todo: "C3.1-4: CLEANUP_INDEXES" }, async () => {
    const { CLEANUP_INDEXES, CLEANUP_COLLECTION } = requireCleanup();
    assert.equal(CLEANUP_COLLECTION, CLEANUPS);
    assert.deepEqual(CLEANUP_INDEXES.map((i) => i.name).sort(), ["pending", "uniq_key"]);
    assert.ok(CLEANUP_INDEXES.every((i) => i.expireAfterSeconds === undefined), "no TTL");
    const { db } = await world.fresh();
    const { checkRecordLinkCleanups } = requireCleanup();
    assert.equal((await checkRecordLinkCleanups(db)).ok, false, "check-only at startup: missing stays missing");
    assert.deepEqual(await db.listCollections({ name: CLEANUPS }).toArray(), [], "never created by the check");
  });

  test("a sweep of a records job keeps cells the employee changed meanwhile (pull only the deleted ID)", { todo: "C3.1-4: runCleanups" }, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target, t, hosts, links } = await seeded(db, connection, 12);
    const extra = rec(target);
    await db.collection("records").insertOne(extra);
    await requireMethod(links, "deleteRecord")(target._id, t._id, { expectedVersion: 1, actor: ACTOR });
    // An employee adds another link on one source record before the sweep reaches it.
    // They add one to what they see (still the dangling old link while the job is pending): the tolerant write drops the
    // deleted ID and keeps theirs.
    const seen = (await cellOf(db, hosts[11]._id)) || [];
    await new RecordLinkService({ db, connection }).setLinks(host, hosts[11]._id, "client", [...seen, hex(extra._id)], await versionOf(db, hosts[11]._id));
    await requireMethod(links, "runCleanups")({ until: "idle" });
    assert.deepEqual(await cellOf(db, hosts[11]._id), [hex(extra._id)], "the employee's new link is kept");
    assert.equal(await rowsTo(db, extra._id), 1);
  });
});
