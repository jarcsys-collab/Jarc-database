// G4 rollback procedure (spec 18 §10), verified on the local test MongoDB with synthetic data:
//   1. new code: one conversion finished, one running → switch OFF → it pauses at a batch boundary → cancel it (works while
//      off) → the worker restores it → check: no active job, no column lock;
//   2. the OLDER release (a checkout of the production release without G4, e.g. fc9c58a, given by JARC_ROLLBACK_SERVER_DIR
//      = its server/ directory) runs against the same data: it reads the boards (no columnState served), edits the
//      converted column with new-type values, creates records, renames, changes another column's type with S0-A — and
//      ignores columnMeta and both conversion collections (left exactly as they were);
//   3. new code again (roll forward): recovery finds nothing to repair, a new conversion runs.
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
  assert.equal(fs.existsSync(path.join(OLD, "src", "conversion")), false, "the older release must not contain the conversion engine");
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

  test("switch off → pause → cancel → no locks; the older release works on the data and ignores columnMeta and the collections; roll forward", async () => {
    const dl = await newLayer("rb-new");
    const svc = dl.services.conversions; svc.configure({ environment: "test" });
    const ws = (await dl.services.workspaces.create({ name: "Rollback" }, actor));
    const mk = async (name) => {
      const b = await dl.services.boards.create(ws._id, { name, columns: [{ key: "serial", label: "Item", type: "text", required: true }, { key: "note", label: "Note", type: "text" }, { key: "kind", label: "Kind", type: "dropdown", options: ["a", "b", "c"] }] }, actor);
      await dl.services.records.createMany(b._id, { records: Array.from({ length: 40 }, (_, i) => ({ values: { serial: `Synthetic ${i}`, kind: ["a", "b", "c"][i % 3], note: String(i) } })) }, actor);
      return dl.repos.boards.findById(b._id);
    };
    const done = await mk("Converted"), running = await mk("Running");
    const start = async (b) => svc.start(actor, b, "kind", { type: "dropdown", multiple: true, previewToken: (await svc.preview(actor, b, "kind", { type: "dropdown", multiple: true })).previewToken });
    const d = await start(done);
    assert.equal((await tickUntil(svc, d.id, (j) => !j.active)).state, "done");
    const r = await start(running);
    await pause(250);
    for (let i = 0; i < 3; i += 1) { const j = await svc.engine.claim(new ObjectId(r.id)); if (j) await svc.engine.stepSafe(j); }
    // §10 step 1: switch off — the running job pauses at the next batch boundary, lock held.
    flags.on = false;
    const paused = await tickUntil(svc, r.id, (j) => j.state === "paused");
    assert.equal(paused.lastError.code, "SWITCHED_OFF");
    // step 2: cancel (works while off) and let the worker restore it.
    await svc.cancel(actor, running, r.id);
    assert.equal((await tickUntil(svc, r.id, (j) => !j.active)).state, "cancelled");
    // step 3: no active job, no lock anywhere.
    assert.equal(await db.collection(CC.jobs).countDocuments({ active: true }), 0);
    const locked = (await db.collection(COLLECTIONS.boards).find({ columnMeta: { $exists: true } }).toArray()).filter((b) => Object.values(b.columnMeta).some((m) => m?.lock));
    assert.deepEqual(locked, []);
    svc.stopWorker();
    const snapshot = { jobs: await db.collection(CC.jobs).find({}).sort({ _id: 1 }).toArray(), backups: await db.collection(CC.backups).countDocuments(), meta: (await db.collection(COLLECTIONS.boards).findOne({ _id: done._id })).columnMeta };

    // step 4: the older release on the same data.
    const old = { conn: require(path.join(OLD, "src", "db", "connection")), dataLayer: require(path.join(OLD, "src", "data-layer")), serialize: require(path.join(OLD, "src", "api", "serialize")) };
    const oldConnection = await connect(old.conn.MongoConnection);
    const odl = old.dataLayer.createDataLayer({ connection: oldConnection, logger: quiet, environment: "test" });
    const oldBoard = await odl.services.boards.get(done._id);
    const served = old.serialize.boardToApi(oldBoard);
    assert.equal(served.columnState, undefined, "the older release serves no conversion state");
    assert.equal(served.columns.find((c) => c.key === "kind").multiple, true, "it sees the converted (published) column");
    const recs = await odl.repos.records.listAllForBoard(done._id);
    const one = recs.find((x) => Array.isArray(x.values.kind));
    const edited = await odl.services.records.update(one._id, { expectedVersion: one.version, values: { kind: ["a", "b"] } }, actor);
    assert.deepEqual(edited.values.kind, ["a", "b"], "new-type values are edited by the older release");
    const created = await odl.services.records.create(done._id, { values: { serial: "Made by the older release", kind: ["c"] } }, actor);
    assert.deepEqual(created.values.kind, ["c"]);
    const renamed = await odl.services.boards.update(done._id, { expectedVersion: oldBoard.version, name: "Renamed by the older release" }, actor);
    assert.ok(renamed);
    const restoredBoard = await odl.repos.boards.findById(running._id);
    const typed = await odl.services.schema.changeType(running._id, "note", { expectedVersion: restoredBoard.version, type: "number" }, {}, actor);
    assert.equal(typed.board.columns.find((c) => c.key === "note").type, "number", "S0-A's synchronous type change works on the restored board");
    const afterOld = { jobs: await db.collection(CC.jobs).find({}).sort({ _id: 1 }).toArray(), backups: await db.collection(CC.backups).countDocuments(), meta: (await db.collection(COLLECTIONS.boards).findOne({ _id: done._id })).columnMeta };
    assert.deepEqual(afterOld.jobs, snapshot.jobs, "jobs untouched by the older release");
    assert.equal(afterOld.backups, snapshot.backups, "backups untouched");
    assert.equal(afterOld.meta.kind.rev, snapshot.meta.kind.rev); assert.equal(afterOld.meta.kind.lock, undefined);
    assert.equal(afterOld.meta.kind.writes, snapshot.meta.kind.writes, "the older release doesn't count writes (it ignores columnMeta)");

    // step 5: roll forward — the new code takes the data as it is.
    flags.on = true;
    const dl2 = await newLayer("rb-forward");
    const svc2 = dl2.services.conversions; svc2.configure({ environment: "test" });
    const rec = await svc2.engine.recover();
    assert.deepEqual(rec.repaired, []);
    const fwd = await dl2.repos.boards.findById(running._id);
    const again = await svc2.start(actor, fwd, "kind", { type: "dropdown", multiple: true, previewToken: (await svc2.preview(actor, fwd, "kind", { type: "dropdown", multiple: true })).previewToken });
    assert.equal((await tickUntil(svc2, again.id, (j) => !j.active)).state, "done");
    svc2.stopWorker();
  });
});
