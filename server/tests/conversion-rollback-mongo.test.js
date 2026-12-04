// G4 rollback procedure (spec 18 §10), verified on the local test MongoDB with synthetic data:
//   1. new code: one conversion finished, one running → switch OFF → it pauses at a batch boundary → cancel it (works while
//      off) → the worker restores it → check: no lock on either board. Also left as they are at rollback time: one job PAUSED
//      by the switch-off and never cancelled, and one FAILED job (verification found a value it didn't convert);
//   2. the OLDER release (the production release without the conversion ENGINE, given by JARC_ROLLBACK_SERVER_DIR = its
//      server/ directory; e47798d and later carry R4's write guard, src/conversion/write-guard.js, but no engine) runs against
//      the same data: it reads the boards (no columnState served), edits the converted column with new-type values, creates
//      records, renames, changes another column's type with S0-A, with no data lost. It never touches the conversion
//      collections and never moves a lock or a definition generation (rev). R4's guard (e47798d) DOES count writes of
//      convertible columns (columnMeta.<key>.writes) and DOES honour a lock left by an uncancelled paused / failed job: the
//      locked column refuses values (409 COLUMN_CONVERTING) and the board can't be deleted (409 BOARD_BUSY) until the new
//      code finishes or cancels the job. Hence the procedure: cancel every active job before rolling back;
//   3. new code again (roll forward): recovery finds nothing to repair, the paused job resumes to done, the failed job is
//      cancelled and restored, and a new conversion runs.
// Skipped without the local instance or without JARC_ROLLBACK_SERVER_DIR. Never reads server/.env.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto"), fs = require("fs"), net = require("net"), path = require("path");
const { MongoClient, ObjectId } = require("mongodb");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase, COLLECTIONS } = require("../src/db/bootstrap");
const { createDataLayer } = require("../src/data-layer");
const { ensureConversionCollections, CONVERSION_COLLECTIONS: CC } = require("../src/conversion/collections");

const ENV_FILE = path.resolve(__dirname, "..", "..", ".env.migration-test");
const OLD = process.env.JARC_ROLLBACK_SERVER_DIR || null;
function localUri() {
  if (!fs.existsSync(ENV_FILE)) return null;
  const match = /^\s*JARC_MIGRATION_TEST_MONGODB_URI\s*=\s*(\S+)/m.exec(fs.readFileSync(ENV_FILE, "utf8"));
  return match ? match[1] : null;
}
const portOpen = () => new Promise((resolve) => { const s = net.connect({ host: "127.0.0.1", port: 27027 }); s.once("connect", () => { s.end(); resolve(true); }); s.once("error", () => resolve(false)); setTimeout(() => { s.destroy(); resolve(false); }, 1000); });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = { log() {}, warn() {}, error() {} };

describe("rollback procedure (spec §10) against an older release", { concurrency: false }, async () => {
  const uri = localUri();
  if (!uri || !(await portOpen())) { test("local test instance not running", { skip: true }, () => {}); return; }
  if (!OLD || !fs.existsSync(path.join(OLD, "src", "data-layer.js"))) { test("JARC_ROLLBACK_SERVER_DIR not set (a checkout of the release to roll back to)", { skip: true }, () => {}); return; }
  // The rollback target must not contain the conversion ENGINE (the job runner and its service). R4's write guard
  // (src/conversion/write-guard.js, in production since e47798d) is allowed: its behaviour is asserted below.
  for (const f of [["src", "conversion", "engine.js"], ["src", "services", "conversion-service.js"]]) assert.equal(fs.existsSync(path.join(OLD, ...f)), false, `the older release must not contain the conversion engine (${f.join("/")})`);
  const OLD_HAS_GUARD = fs.existsSync(path.join(OLD, "src", "conversion", "write-guard.js"));
  const dbName = `jarc_migration_test_rb${crypto.randomBytes(5).toString("hex")}`;
  let client, scoped, db, actor, flags = { on: true };
  const connect = (MongoConnectionClass) => { const c = new MongoConnectionClass({ uri: "mongodb://127.0.0.1:27027", dbName: "jarc_database", createClient: () => scoped, monitor: null }); return c.connect().then(() => c); };
  const newLayer = async (id) => {
    const connection = await connect(MongoConnection);
    const dl = createDataLayer({ connection, logger: quiet, environment: "test", columnConversion: () => flags.on, conversionOptions: { instanceId: id, engineOptions: { allowShortGrace: true, graceMs: 200, pauseMs: 0, idlePauseMs: 0, batchSize: 10, opsPerSecond: 1e6 } } });
    dl.services.conversions.engine.sleep = (ms) => pause(Math.min(ms, 30));
    return dl;
  };
  const tickUntil = async (svc, id, done) => { for (let i = 0; i < 200; i += 1) { await svc.tick(); const j = await db.collection(CC.jobs).findOne({ _id: new ObjectId(id) }); if (done(j)) return j; await pause(20); } throw new Error("job never got there"); };

  before(async () => {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    scoped = { connect: async () => {}, close: async () => {}, db: () => client.db(dbName), startSession: (...a) => client.startSession(...a) };
    db = client.db(dbName);
    await ensureDatabase(db); await ensureConversionCollections(db);
    const user = { _id: new ObjectId(), displayName: "Synthetic Admin", status: "active", devKey: "dev", createdAt: new Date(), updatedAt: new Date(), version: 1 };
    await db.collection(COLLECTIONS.users).insertOne(user);
    actor = Object.freeze({ userId: user._id, kind: "development", displayName: "Synthetic Admin", isSystemAdmin: true });
  });
  after(async () => { await client?.close(); });

  test("switch off → pause → cancel → no locks; the older release works on the data, keeps R4's counters and honours uncancelled locks; roll forward", async (t) => {
    t.diagnostic(`test database ${dbName}; older release: write guard ${OLD_HAS_GUARD}`);
    const dl = await newLayer("rb-new");
    const svc = dl.services.conversions; svc.configure({ environment: "test" });
    const ws = (await dl.services.workspaces.create({ name: "Rollback" }, actor));
    const mk = async (name) => {
      const b = await dl.services.boards.create(ws._id, { name, columns: [{ key: "serial", label: "Item", type: "text", required: true }, { key: "note", label: "Note", type: "text" }, { key: "kind", label: "Kind", type: "dropdown", options: ["a", "b", "c"] }] }, actor);
      await dl.services.records.createMany(b._id, { records: Array.from({ length: 40 }, (_, i) => ({ values: { serial: `Synthetic ${i}`, kind: ["a", "b", "c"][i % 3], note: String(i) } })) }, actor);
      return dl.repos.boards.findById(b._id);
    };
    const done = await mk("Converted"), running = await mk("Running"), parked = await mk("Paused at rollback"), failing = await mk("Failed at rollback");
    const start = async (b) => svc.start(actor, b, "kind", { type: "dropdown", multiple: true, previewToken: (await svc.preview(actor, b, "kind", { type: "dropdown", multiple: true })).previewToken });
    const d = await start(done);
    assert.equal((await tickUntil(svc, d.id, (j) => !j.active)).state, "done");
    // A FAILED job: every batch applied, then a lock-ignoring raw write changes a converted cell, so verification finds a
    // conflict and the job fails (engine.js verify: conflicts → "failed", lock kept, resumeState applying).
    const fj = await start(failing);
    let fstate = null;
    for (let i = 0; i < 100 && fstate?.state !== "verifying"; i += 1) fstate = await svc.engine.run(new ObjectId(fj.id), { maxSteps: 1 });
    assert.equal(fstate.state, "verifying");
    await db.collection(COLLECTIONS.records).updateOne({ boardId: failing._id, "values.serial": "Synthetic 2" }, { $set: { "values.kind": "a" } });
    const failedJob = await svc.engine.run(new ObjectId(fj.id));
    assert.deepEqual([failedJob.state, failedJob.active, failedJob.lastError.code], ["failed", true, "VERIFY"]);
    const r = await start(running), p = await start(parked);
    await pause(250);
    for (const id of [r.id, p.id]) for (let i = 0; i < 3; i += 1) { const j = await svc.engine.claim(new ObjectId(id)); if (j) await svc.engine.stepSafe(j); }
    // §10 step 1: switch off — the running jobs pause at the next batch boundary, lock held.
    flags.on = false;
    for (const id of [r.id, p.id]) assert.equal((await tickUntil(svc, id, (j) => j.state === "paused")).lastError.code, "SWITCHED_OFF");
    // step 2: cancel (works while off) and let the worker restore it. The parked job and the failed job are NOT cancelled.
    await svc.cancel(actor, running, r.id);
    assert.equal((await tickUntil(svc, r.id, (j) => !j.active)).state, "cancelled");
    // step 3: the cancelled and the finished boards hold no lock; only the uncancelled paused / failed jobs are active and locked.
    assert.deepEqual((await db.collection(CC.jobs).find({ active: true }).toArray()).map((j) => [j.boardId.toHexString(), j.state]).sort(), [[parked._id.toHexString(), "paused"], [failing._id.toHexString(), "failed"]].sort());
    const locked = (await db.collection(COLLECTIONS.boards).find({ columnMeta: { $exists: true } }).toArray()).filter((b) => Object.values(b.columnMeta).some((m) => m?.lock));
    assert.deepEqual(locked.map((b) => [b._id.toHexString(), Object.keys(b.columnMeta).filter((k) => b.columnMeta[k]?.lock)]).sort(), [[parked._id.toHexString(), ["kind"]], [failing._id.toHexString(), ["kind"]]].sort());
    svc.stopWorker();
    const metaOf = async (b) => (await db.collection(COLLECTIONS.boards).findOne({ _id: b._id })).columnMeta;
    const recordsOf = async (b) => new Map((await db.collection(COLLECTIONS.records).find({ boardId: b._id }).toArray()).map((x) => [x._id.toHexString(), x]));
    const snapshot = { jobs: await db.collection(CC.jobs).find({}).sort({ _id: 1 }).toArray(), backups: await db.collection(CC.backups).find({}).sort({ _id: 1 }).toArray(), meta: await metaOf(done) };
    const boardsBefore = {}, recordsBefore = {};
    for (const b of [done, running, parked, failing]) { boardsBefore[b.name] = await metaOf(b); recordsBefore[b.name] = await recordsOf(b); }
    // No data lost by the older release: every record still there, equal except the ones it was asked to change; plus its creates.
    const assertKept = async (b, changedIds, createdCount) => {
      const now = await recordsOf(b);
      assert.equal(now.size, recordsBefore[b.name].size + createdCount, `${b.name}: record count`);
      for (const [id, doc] of recordsBefore[b.name]) { assert.ok(now.has(id), `${b.name}: record kept`); if (!changedIds.includes(id)) assert.deepEqual(now.get(id), doc, `${b.name}: record unchanged`); }
    };

    // step 4: the older release on the same data.
    const old = { conn: require(path.join(OLD, "src", "db", "connection")), dataLayer: require(path.join(OLD, "src", "data-layer")), serialize: require(path.join(OLD, "src", "api", "serialize")) };
    const oldConnection = await connect(old.conn.MongoConnection);
    const odl = old.dataLayer.createDataLayer({ connection: oldConnection, logger: quiet, environment: "test" });
    // The older release has its own copy of the driver (its own node_modules), so IDs handed to it are its own ObjectIds.
    const OldObjectId = require(require.resolve("mongodb", { paths: [OLD] })).ObjectId;
    const o = (id) => new OldObjectId(String(id));
    const oldActor = Object.freeze({ ...actor, userId: o(actor.userId) });
    const oldBoard = await odl.services.boards.get(o(done._id));
    const served = old.serialize.boardToApi(oldBoard);
    // e47798d's serializer already knows R5's metadata (api/serialize.js:35-45 columnStateOut): after a published conversion it
    // serves exactly { typeChangedAt, previousType } for that column and nothing "converting" (no lock is left). An older
    // release without it serves no columnState at all.
    const doneMeta = (await db.collection(COLLECTIONS.boards).findOne({ _id: done._id })).columnMeta;
    const OLD_SERVES_STATE = /function columnStateOut/.test(fs.readFileSync(path.join(OLD, "src", "api", "serialize.js"), "utf8"));
    assert.deepEqual(served.columnState, OLD_SERVES_STATE ? { kind: { typeChangedAt: doneMeta.kind.typeChangedAt.toISOString(), previousType: "dropdown" } } : undefined, "conversion state as the older release serves it");
    assert.equal(served.columns.find((c) => c.key === "kind").multiple, true, "it sees the converted (published) column");
    const recs = await odl.repos.records.listAllForBoard(o(done._id));
    const one = recs.find((x) => Array.isArray(x.values.kind));
    const edited = await odl.services.records.update(one._id, { expectedVersion: one.version, values: { kind: ["a", "b"] } }, oldActor);
    assert.deepEqual(edited.values.kind, ["a", "b"], "new-type values are edited by the older release");
    const created = await odl.services.records.create(o(done._id), { values: { serial: "Made by the older release", kind: ["c"] } }, oldActor);
    assert.deepEqual(created.values.kind, ["c"]);
    const renamed = await odl.services.boards.update(o(done._id), { expectedVersion: oldBoard.version, name: "Renamed by the older release" }, oldActor);
    assert.ok(renamed);
    await assertKept(done, [one._id.toHexString()], 1);
    const restoredBoard = await odl.repos.boards.findById(o(running._id));
    assert.equal(old.serialize.boardToApi(restoredBoard).columnState, undefined, "the cancelled board: no conversion state left");
    assert.deepEqual(restoredBoard.columns.find((c) => c.key === "kind"), running.columns.find((c) => c.key === "kind"), "the cancelled column is back to its old definition");
    const runningKinds = [...recordsBefore[running.name].values()].map((x) => x.values.kind);
    assert.ok(runningKinds.every((k) => ["a", "b", "c"].includes(k)), "the cancelled board's values are restored to the old type");
    const typed = await odl.services.schema.changeType(o(running._id), "note", { expectedVersion: restoredBoard.version, type: "number" }, {}, oldActor);
    assert.equal(typed.board.columns.find((c) => c.key === "note").type, "number", "S0-A's synchronous type change works on the restored board");
    const runningAfter = await recordsOf(running);
    assert.equal(runningAfter.size, 40);
    assert.deepEqual([...runningAfter.values()].map((x) => x.values.kind).sort(), [...runningKinds].sort(), "no value lost on the restored board");

    // The uncancelled PAUSED and FAILED jobs at rollback time. e47798d reads their lock correctly (api/serialize.js:40, the job
    // is genuinely active) and its guard keeps protecting the half-converted column: values for it are refused
    // (write-guard.js:67-70 assertColumnsWritable via :78 assertValuesWritable, record-service.js:242), as are a create that
    // gives it a value (:113 prepareNewRecords), its S0-A type change (board-schema-service.js:93) and the board's deletion
    // (write-guard.js:294-298 assertBoardUnlocked, board-service.js:122). Other columns, creates without the column and a
    // rename work. So the procedure must cancel (or finish) every active job before rolling back.
    const refused = async (promise, code) => assert.rejects(promise, (e) => e?.status === 409 && e?.code === code);
    for (const [b, job] of [[parked, p.id], [failing, fj.id]]) {
      const ob = await odl.services.boards.get(o(b._id));
      const state = old.serialize.boardToApi(ob).columnState;
      if (OLD_SERVES_STATE) assert.deepEqual([state.kind.converting, state.kind.conversionId, state.kind.to], [true, job, boardsBefore[b.name].kind.lock.to], `${b.name}: served as converting`);
      const rows = await odl.repos.records.listAllForBoard(o(b._id));
      const target = rows.find((x) => x.values.serial === "Synthetic 5");
      const counter = (m, k) => Number(m?.[k]?.writes) || 0;
      if (OLD_HAS_GUARD) {
        await refused(odl.services.records.update(target._id, { expectedVersion: target.version, values: { kind: "b" } }, oldActor), "COLUMN_CONVERTING");
        await refused(odl.services.records.create(o(b._id), { values: { serial: "With the locked column", kind: "a" } }, oldActor), "COLUMN_CONVERTING");
        await refused(odl.services.schema.changeType(o(b._id), "kind", { expectedVersion: ob.version, type: "text" }, {}, oldActor), "COLUMN_CONVERTING");
        await refused(odl.services.boards.delete(o(b._id), ob.version, oldActor), "BOARD_BUSY");
      }
      const noted = await odl.services.records.update(target._id, { expectedVersion: target.version, values: { note: "edited after rollback" } }, oldActor);
      assert.equal(noted.values.note, "edited after rollback", `${b.name}: another column is writable`);
      const plain = await odl.services.records.create(o(b._id), { values: { serial: "Without the locked column" } }, oldActor);
      assert.equal(plain.values.kind, undefined, `${b.name}: created without the locked column`);
      assert.ok(await odl.services.boards.update(o(b._id), { expectedVersion: ob.version, name: `${b.name} (renamed)` }, oldActor), `${b.name}: renamed`);
      await assertKept(b, [target._id.toHexString()], 1);
      const meta = await metaOf(b);
      assert.deepEqual(meta.kind.lock, boardsBefore[b.name].kind.lock, `${b.name}: the lock is left exactly as it was`);
      assert.equal(counter(meta, "kind"), counter(boardsBefore[b.name], "kind"), `${b.name}: refused writes count nothing`);
      assert.equal(counter(meta, "note"), counter(boardsBefore[b.name], "note") + (OLD_HAS_GUARD ? 1 : 0), `${b.name}: the note edit is counted (write-guard.js:256-266)`);
    }
    const afterOld = { jobs: await db.collection(CC.jobs).find({}).sort({ _id: 1 }).toArray(), backups: await db.collection(CC.backups).find({}).sort({ _id: 1 }).toArray(), meta: await metaOf(done) };
    assert.deepEqual(afterOld.jobs, snapshot.jobs, "jobs untouched by the older release");
    assert.deepEqual(afterOld.backups, snapshot.backups, "backups untouched");
    assert.equal(afterOld.meta.kind.rev, snapshot.meta.kind.rev); assert.equal(afterOld.meta.kind.lock, undefined);
    // R4's guard (e47798d) counts every write that changes a convertible column, in the same transaction, on condition of no
    // lock and the same definition generation as validated: write-guard.js:256-266 (countColumnWrites: filter lock $exists
    // false + rev, $inc columnMeta.<key>.writes), called by record-service.js:257 (update: changedKeys) and :229 (create:
    // createdKeys). So the edit and the create above each add exactly 1. An older release without the guard ignores it.
    assert.equal(afterOld.meta.kind.writes, (snapshot.meta.kind.writes || 0) + (OLD_HAS_GUARD ? 2 : 0), "write counter as the older release's guard keeps it");

    // step 5: roll forward — the new code takes the data as it is.
    flags.on = true;
    const dl2 = await newLayer("rb-forward");
    const svc2 = dl2.services.conversions; svc2.configure({ environment: "test" });
    const rec = await svc2.engine.recover();
    assert.deepEqual(rec.repaired, []);
    // The paused job resumes and finishes, including the record the older release created and the note it edited.
    const parkedNow = await dl2.repos.boards.findById(parked._id);
    await svc2.resume(actor, parkedNow, p.id);
    assert.equal((await tickUntil(svc2, p.id, (j) => !j.active)).state, "done");
    const parkedRecs = [...(await recordsOf(parked)).values()];
    assert.equal(parkedRecs.length, 41);
    assert.ok(parkedRecs.filter((x) => x.values.serial !== "Without the locked column").every((x) => Array.isArray(x.values.kind)), "every value converted");
    assert.equal(parkedRecs.find((x) => x.values.serial === "Synthetic 5").values.note, "edited after rollback");
    // The failed job is cancelled and restored.
    const failingNow = await dl2.repos.boards.findById(failing._id);
    await svc2.cancel(actor, failingNow, fj.id);
    assert.equal((await tickUntil(svc2, fj.id, (j) => !j.active)).state, "cancelled");
    assert.equal((await dl2.repos.boards.findById(failing._id)).columns.find((c) => c.key === "kind").multiple, failing.columns.find((c) => c.key === "kind").multiple, "the failed column keeps its old definition");
    assert.equal((await recordsOf(failing)).size, 41);
    // A new conversion on the board the older release changed with S0-A.
    const fwd = await dl2.repos.boards.findById(running._id);
    const again = await svc2.start(actor, fwd, "kind", { type: "dropdown", multiple: true, previewToken: (await svc2.preview(actor, fwd, "kind", { type: "dropdown", multiple: true })).previewToken });
    assert.equal((await tickUntil(svc2, again.id, (j) => !j.active)).state, "done");
    svc2.stopWorker();
    assert.equal(await db.collection(CC.jobs).countDocuments({ active: true }), 0, "no active job left");
    const lockedAfter = (await db.collection(COLLECTIONS.boards).find({ columnMeta: { $exists: true } }).toArray()).filter((b) => Object.values(b.columnMeta).some((m) => m?.lock));
    assert.deepEqual(lockedAfter, [], "no lock left");
  });
});
