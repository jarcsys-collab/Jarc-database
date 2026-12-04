// G4 conversion engine PROTOTYPE on a REAL MongoDB: the isolated local test instance (loopback only, replica set with
// transactions; node scripts/migration-test-db.js start), in a throwaway database. Runs every shared scenario with real
// snapshot transactions and the validators switched on, then what only a real server can prove: two concurrent starts for
// one column, the write fence ($$NOW) around the lock, the validators and index options, and an 18,248-record run (the
// largest real board's size; synthetic values). Skipped when the instance isn't running. Never reads server/.env.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto"), fs = require("fs"), net = require("net"), path = require("path");
const { MongoClient, ObjectId, BSON } = require("mongodb");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase, COLLECTIONS } = require("../src/db/bootstrap");
const { ensureConversionCollections, CONVERSION_COLLECTIONS: CC } = require("../src/conversion/collections");
const { ConversionEngine } = require("../src/conversion/engine");
const { GuardedRecordWriter } = require("../src/conversion/write-guard");
const { scenarios, makeBoard, board, cells, toMulti, ACTOR, clock, engineFor, startMulti: scenariosStart } = require("./support/conversion-fixture");

const ENV_FILE = path.resolve(__dirname, "..", "..", ".env.migration-test");
function localUri() {
  if (!fs.existsSync(ENV_FILE)) return null;
  const match = /^\s*JARC_MIGRATION_TEST_MONGODB_URI\s*=\s*(\S+)/m.exec(fs.readFileSync(ENV_FILE, "utf8"));
  return match ? match[1] : null;
}
const portOpen = () => new Promise((resolve) => { const s = net.connect({ host: "127.0.0.1", port: 27027 }); s.once("connect", () => { s.end(); resolve(true); }); s.once("error", () => resolve(false)); setTimeout(() => { s.destroy(); resolve(false); }, 1000); });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

describe("conversion engine on the local test MongoDB", { concurrency: false }, async () => {
  const uri = localUri();
  if (!uri || !(await portOpen())) { test("local test instance not running (scripts/migration-test-db.js start)", { skip: true }, () => {}); return; }
  assert.match(uri, /^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//); // never anything but this machine
  const dbName = `jarc_migration_test_t${crypto.randomBytes(6).toString("hex")}`;
  let client, connection, db;

  before(async () => {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    const scoped = { connect: async () => {}, close: async () => {}, db: () => client.db(dbName), startSession: (...a) => client.startSession(...a) };
    connection = new MongoConnection({ uri: "mongodb://127.0.0.1:27027", dbName: "jarc_database", createClient: () => scoped, monitor: null });
    await connection.connect();
    db = connection.db;
    assert.equal(db.databaseName, dbName);
    await ensureDatabase(db, { features: { nativeForms: false, spreadsheetImports: true, apiTokens: true } });
    const first = await ensureConversionCollections(db);
    assert.deepEqual(first.created.sort(), [CC.backups, CC.jobs].sort());
  });
  after(async () => { await client?.close(); });

  for (const [name, run] of Object.entries(scenarios)) test(name, async () => run({ db, connection }));

  test("ensureConversionCollections is idempotent and reports no validator drift", async () => {
    const again = await ensureConversionCollections(db);
    assert.deepEqual(again.created, []);
    assert.deepEqual(again.mismatched, []);
  });

  test("index options as specified (partial unique, TTL 0)", async () => {
    const jobs = await db.collection(CC.jobs).indexes(), backups = await db.collection(CC.backups).indexes();
    const active = jobs.find((i) => i.name === "uniq_active_board");
    assert.deepEqual(active.key, { boardId: 1 });
    assert.equal(active.unique, true);
    assert.deepEqual(active.partialFilterExpression, { active: true });
    assert.deepEqual(jobs.find((i) => i.name === "board_column_history").key, { boardId: 1, columnKey: 1, createdAt: -1 });
    assert.deepEqual(backups.find((i) => i.name === "uniq_job_record").key, { jobId: 1, recordId: 1 });
    const ttl = backups.find((i) => i.name === "expires");
    assert.deepEqual(ttl.key, { expiresAt: 1 });
    assert.equal(ttl.expireAfterSeconds, 0);
    assert.equal(jobs.length, 3); assert.equal(backups.length, 3); // + _id_
  });

  test("validators refuse values and unknown fields", async () => {
    const now = new Date(), base = { _id: new ObjectId(), jobId: new ObjectId(), boardId: new ObjectId(), recordId: new ObjectId(), columnKey: "kind", absent: false, original: "x", convertedTo: ["x"], recordVersion: 1, createdAt: now, expiresAt: now };
    await db.collection(CC.backups).insertOne({ ...base });
    await assert.rejects(db.collection(CC.backups).insertOne({ ...base, _id: new ObjectId(), recordId: new ObjectId(), note: "extra" }), (e) => e.code === 121);
    // expiresAt is optional on purpose (integration spec §6): a backup of an unfinished job has none, so the TTL can't touch it.
    const { expiresAt, ...noTtl } = base;
    await db.collection(CC.backups).insertOne({ ...noTtl, _id: new ObjectId(), recordId: new ObjectId() });
    await assert.rejects(db.collection(CC.backups).insertOne({ ...noTtl, _id: new ObjectId(), recordId: new ObjectId(), expiresAt: "soon" }), (e) => e.code === 121);
    const { jobId, ...noJob } = base;
    await assert.rejects(db.collection(CC.backups).insertOne({ ...noJob, _id: new ObjectId(), recordId: new ObjectId() }), (e) => e.code === 121);
    const { active, ...job } = await db.collection(CC.jobs).findOne({});
    await db.collection(CC.jobs).insertOne({ ...job, _id: new ObjectId() }); // a valid (terminal) copy is accepted
    await assert.rejects(db.collection(CC.jobs).insertOne({ ...job, _id: new ObjectId(), values: { kind: "raw" } }), (e) => e.code === 121);
    await assert.rejects(db.collection(CC.jobs).insertOne({ ...job, _id: new ObjectId(), examples: ["a".repeat(21)] }), (e) => e.code === 121);
    await assert.rejects(db.collection(CC.jobs).insertOne({ ...job, _id: new ObjectId(), state: "running" }), (e) => e.code === 121);
  });

  test("two concurrent starts for one column: exactly one wins (3 rounds)", async () => {
    for (let round = 0; round < 3; round += 1) {
      const c = clock(), b = await makeBoard(db, { records: 50 });
      const a1 = engineFor(connection, c, { instanceId: "race-1" }), a2 = engineFor(connection, c, { instanceId: "race-2" });
      const v = (await board(db, b.boardId)).version, target = { type: "dropdown", multiple: true };
      const { previewToken } = await a1.preview({ boardId: b.boardId, key: b.key, target });
      const results = await Promise.allSettled([a1.start({ boardId: b.boardId, key: b.key, target, previewToken, actor: ACTOR }), a2.start({ boardId: b.boardId, key: b.key, target, previewToken, actor: ACTOR })]);
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, JSON.stringify(results.map((r) => r.reason?.code)));
      const lost = results.find((r) => r.status === "rejected").reason;
      assert.equal(lost.status, 409);
      assert.ok(["COLUMN_BUSY", "BOARD_BUSY", "PREVIEW_STALE"].includes(lost.code), lost.code);
      assert.equal(await db.collection(CC.jobs).countDocuments({ boardId: b.boardId, active: true }), 1);
      assert.equal((await board(db, b.boardId)).version, v + 1);
    }
  });

  // STEP 4: one active job per BOARD, enforced by the database. Two starts for DIFFERENT columns of the same board, at the
  // same moment (10 rounds), and — bypassing the engine — two concurrent inserts of active jobs: exactly one each time.
  test("two concurrent starts on DIFFERENT columns of one board: exactly one active job (10 rounds + raw inserts)", async () => {
    const two = { key: "kind", label: "Kind", type: "dropdown", options: ["a", "b", "c"] };
    for (let round = 0; round < 10; round += 1) {
      const c = clock(), b = await makeBoard(db, { records: 40, column: two });
      await db.collection(COLLECTIONS.records).updateMany({ boardId: b.boardId }, { $set: { "values.note": "7" } });
      const a1 = engineFor(connection, c, { instanceId: `b-race-1-${round}` }), a2 = engineFor(connection, c, { instanceId: `b-race-2-${round}` });
      const p1 = await a1.preview({ boardId: b.boardId, key: "kind", target: { type: "dropdown", multiple: true } });
      const p2 = await a2.preview({ boardId: b.boardId, key: "note", target: { type: "number" } });
      const results = await Promise.allSettled([
        a1.start({ boardId: b.boardId, key: "kind", target: { type: "dropdown", multiple: true }, previewToken: p1.previewToken, actor: ACTOR }),
        a2.start({ boardId: b.boardId, key: "note", target: { type: "number" }, previewToken: p2.previewToken, actor: ACTOR })
      ]);
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, JSON.stringify(results.map((r) => r.reason?.code)));
      const lost = results.find((r) => r.status === "rejected").reason;
      assert.equal(lost.status, 409); assert.ok(["BOARD_BUSY", "PREVIEW_STALE"].includes(lost.code), lost.code);
      assert.equal(await db.collection(CC.jobs).countDocuments({ boardId: b.boardId, active: true }), 1);
      const locks = Object.values((await board(db, b.boardId)).columnMeta || {}).filter((m) => m.lock);
      assert.equal(locks.length, 1, "one locked column");
    }
    const boardId = new ObjectId(), base = (key) => ({ _id: new ObjectId(), schemaVersion: 1, kind: "convert", workspaceId: new ObjectId(), boardId, columnKey: key, active: true, state: "grace", from: { key, type: "text" }, target: { type: "number", multiple: false }, cursor: { lastId: null, pass: 0 }, counts: {}, createdBy: ACTOR.userId, createdAt: new Date(), updatedAt: new Date(), lockedAt: new Date() });
    const raw = await Promise.allSettled([db.collection(CC.jobs).insertOne(base("a")), db.collection(CC.jobs).insertOne(base("b"))]);
    assert.equal(raw.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(raw.find((r) => r.status === "rejected").reason.code, 11000, "duplicate key on uniq_active_board");
    await db.collection(CC.jobs).insertOne({ ...base("c"), active: undefined, state: "done" }).catch(() => {});
    const { active: _a, ...terminal } = base("d");
    await db.collection(CC.jobs).insertOne({ ...terminal, state: "done" }); // finished jobs are outside the partial index
  });

  // The S0-A gap: a write validated under the OLD type committing around the conversion. With the fence and the grace, an
  // in-flight write either lands before the check scan (and is checked) or is refused.
  test("write fence: an in-flight old-type write lands before the check and is caught", async () => {
    const b = await makeBoard(db, { records: 30, column: { key: "qty", label: "Qty", type: "text" }, cell: (i) => String(i) });
    let release; const gate = new Promise((r) => { release = r; });
    // counted: false = a write path with the fence only (imports, monday.com sync): the grace + check catch it.
    const writer = new GuardedRecordWriter({ connection, fenceMs: 600, counted: false, hooks: { afterValidate: () => gate } });
    const engine = new ConversionEngine({ connection, instanceId: "fence-1", options: { allowShortGrace: true, graceMs: 1500, pauseMs: 0, idlePauseMs: 0 } });
    const { previewToken } = await engine.preview({ boardId: b.boardId, key: "qty", target: { type: "number" } });
    const inFlight = writer.update({ boardId: b.boardId, recordId: b.ids[4], expectedVersion: 1, values: { qty: "not a number" } }); // valid as text
    await pause(50);
    const job = await engine.start({ boardId: b.boardId, key: "qty", target: { type: "number" }, previewToken, actor: ACTOR });
    await pause(100); release();
    await inFlight; // committed after the lock, inside the fence
    const end = await engine.run(job._id);
    assert.equal(end.state, "blocked", "the check scan saw the late old-type value");
    assert.equal((await board(db, b.boardId)).columns.find((x) => x.key === "qty").type, "text");
  });

  test("write fence: an in-flight write held past the fence is refused, so the conversion can't be bypassed", async () => {
    const b = await makeBoard(db, { records: 30, column: { key: "qty", label: "Qty", type: "text" }, cell: (i) => String(i) });
    let release; const gate = new Promise((r) => { release = r; });
    const writer = new GuardedRecordWriter({ connection, fenceMs: 400, counted: false, hooks: { afterValidate: () => gate } });
    const engine = new ConversionEngine({ connection, instanceId: "fence-2", options: { allowShortGrace: true, graceMs: 1000, pauseMs: 0, idlePauseMs: 0 } });
    const { previewToken } = await engine.preview({ boardId: b.boardId, key: "qty", target: { type: "number" } });
    const updating = writer.update({ boardId: b.boardId, recordId: b.ids[4], expectedVersion: 1, values: { qty: "not a number" } });
    const creating = writer.create({ boardId: b.boardId, values: { serial: "Late", qty: "also not a number" } });
    await pause(50);
    const job = await engine.start({ boardId: b.boardId, key: "qty", target: { type: "number" }, previewToken, actor: ACTOR });
    await pause(700); release(); // past the 400 ms fence
    await assert.rejects(updating, (e) => e.status === 409);
    await assert.rejects(creating, (e) => e.status === 409);
    const end = await engine.run(job._id);
    assert.equal(end.state, "done");
    assert.equal(await db.collection(COLLECTIONS.records).countDocuments({ boardId: b.boardId }), 30, "the late create never committed");
    const rows = await cells(db, b);
    assert.equal(rows.get(b.ids[4].toHexString()).values.qty, "4");
    assert.equal((await board(db, b.boardId)).columns.find((x) => x.key === "qty").type, "number");
  });

  // O9 with the counter (every write path of RecordService): an in-flight write validated BEFORE the lock can't commit after
  // it — its transaction re-checks the lock on the board document — so it is refused 409 and the job runs to the end.
  test("O9: an in-flight counted write held across the lock is refused (409 COLUMN_CONVERTING), never lost or half-converted", async () => {
    const b = await makeBoard(db, { records: 30, column: { key: "qty", label: "Qty", type: "text" }, cell: (i) => String(i) });
    let release; const gate = new Promise((r) => { release = r; });
    const writer = new GuardedRecordWriter({ connection, fenceMs: 5000, hooks: { afterValidate: () => gate } });
    const engine = new ConversionEngine({ connection, instanceId: "o9-1", options: { allowShortGrace: true, graceMs: 500, pauseMs: 0, idlePauseMs: 0 } });
    const { previewToken } = await engine.preview({ boardId: b.boardId, key: "qty", target: { type: "number" } });
    const inFlight = writer.update({ boardId: b.boardId, recordId: b.ids[4], expectedVersion: 1, values: { qty: "not a number" } });
    await pause(50);
    const job = await engine.start({ boardId: b.boardId, key: "qty", target: { type: "number" }, previewToken, actor: ACTOR });
    release();
    await assert.rejects(inFlight, (e) => e.status === 409 && e.code === "COLUMN_CONVERTING");
    const end = await engine.run(job._id);
    assert.equal(end.state, "done");
    assert.equal((await cells(db, b)).get(b.ids[4].toHexString()).values.qty, "4", "unchanged (already a number as text: path M), the refused value never written");
  });

  test("service self-check on a real server: validators and indexes as specified, clock skew measured (hello.localTime)", async () => {
    const { ConversionService } = require("../src/services/conversion-service");
    const svc = new ConversionService({ repos: {}, connection, logger: { warn() {}, log() {} } });
    const r = await svc.selfCheck();
    assert.deepEqual(r.problems, []); assert.equal(r.ok, true);
    assert.equal(typeof r.skewMs, "number"); assert.ok(Math.abs(r.skewMs) < 2000, `skew ${r.skewMs} ms`);
    const tight = new ConversionService({ repos: {}, connection, logger: { warn() {} }, clockSkewLimitMs: -1 });
    assert.equal((await tight.selfCheck()).ok, false, "a skew over the limit refuses new conversions");
  });

  // Integration (spec 18 §6): with real validators and the TTL index, a backup only gets expiresAt when its job ended well.
  test("retention: a paused (switched-off) and then failed job's backups have no expiresAt; a done job's expire 30 days after its end", async () => {
    const c = clock(), b = await makeBoard(db, { records: 180 });
    let on = true;
    const engine = engineFor(connection, c, { instanceId: "ret-1", enabled: () => on });
    const { job } = await scenariosStart(engine, db, b);
    await engine.run(job._id, { maxSteps: 4 }); // grace (wait) → checking → applying → one batch
    on = false;
    const paused = await engine.run(job._id);
    assert.equal(paused.state, "paused"); assert.equal(paused.lastError.code, "SWITCHED_OFF");
    assert.equal(await db.collection(CC.backups).countDocuments({ jobId: job._id, expiresAt: { $exists: true } }), 0);
    await assert.rejects(engine.resume(job._id, ACTOR), (e) => e.code === "CONVERSION_DISABLED");
    on = true;
    await engine.resume(job._id, ACTOR);
    await engine.run(job._id, { maxSteps: 1 }); // the second (last) batch
    await db.collection(COLLECTIONS.records).updateOne({ _id: b.ids[2] }, { $set: { [`values.${b.key}`]: "a" } }); // lock-ignoring writer
    const failed = await engine.run(job._id);
    assert.equal(failed.state, "failed");
    const n = await db.collection(CC.backups).countDocuments({ jobId: job._id });
    assert.ok(n > 0);
    assert.equal(await db.collection(CC.backups).countDocuments({ jobId: job._id, expiresAt: { $exists: true } }), 0, "failed: no expiresAt");
    assert.ok(!(await engine.recover()).released.includes(job._id.toHexString()), "recovery never releases a failed job's backups");
    assert.equal(await db.collection(CC.backups).countDocuments({ jobId: job._id, expiresAt: { $exists: true } }), 0);
    // A done job on another board: every backup expires finishedAt + 30 days.
    const b2 = await makeBoard(db, { records: 120 });
    const e2 = engineFor(connection, c, { instanceId: "ret-2" });
    const done = await e2.run((await scenariosStart(e2, db, b2)).job._id);
    assert.equal(done.state, "done");
    const rows = await db.collection(CC.backups).find({ jobId: done._id }).toArray();
    assert.equal(rows.length, done.counts.changed);
    assert.ok(rows.every((r) => r.expiresAt.getTime() === done.finishedAt.getTime() + 30 * 86400000));
  });

  test("18,248 records (largest real board size), every cell rewritten: timing and backup size", async (t) => {
    const total = 18248, c = clock();
    const b = await makeBoard(db, { records: total });
    const engine = engineFor(connection, c, { instanceId: "size-1", options: { batchSize: 100 } });
    const started = Date.now();
    const preview = await engine.preview({ boardId: b.boardId, key: b.key, target: { type: "dropdown", multiple: true } });
    const previewMs = Date.now() - started;
    const v = (await board(db, b.boardId)).version;
    const job = await engine.start({ boardId: b.boardId, key: b.key, target: { type: "dropdown", multiple: true }, expectedVersion: v, previewToken: preview.previewToken, actor: ACTOR });
    const runStarted = Date.now();
    const done = await engine.run(job._id);
    const runMs = Date.now() - runStarted;
    assert.equal(done.state, "done");
    const changed = b.originals.filter((x) => x !== undefined).length;
    assert.equal(done.counts.changed, changed);
    const sample = await db.collection(CC.backups).findOne({ jobId: job._id, absent: false, original: "b" });
    const docBytes = BSON.calculateObjectSize(sample);
    let stats = null;
    try { const [s] = await db.collection(CC.backups).aggregate([{ $collStats: { storageStats: {} } }]).toArray(); stats = { count: s.storageStats.count, avgObjSize: s.storageStats.avgObjSize, size: s.storageStats.size, storageSize: s.storageStats.storageSize, totalIndexSize: s.storageStats.totalIndexSize }; } catch (e) { stats = { unavailable: e.codeName || e.name }; }
    t.diagnostic(JSON.stringify({ total, changed, previewMs, runMs, batches: Math.ceil(total / 100), estimateSeconds: preview.engine.seconds, sampleBackupBytes: docBytes, backupsCollection: stats }));
    const rows = await cells(db, b);
    assert.deepEqual(rows.get(b.ids[1].toHexString()).values[b.key], toMulti(b.originals[1]));
  });
});
