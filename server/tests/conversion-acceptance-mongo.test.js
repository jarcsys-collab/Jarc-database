// G4 acceptance on a REAL MongoDB (the isolated local test instance, loopback only, replica set; a throwaway database per
// run; synthetic data). The production services (createDataLayer: RecordService, ConversionService and its worker) are
// used, not test doubles:
//   - O9: record writes racing a conversion start — every write either commits before the lock (the start is then refused
//     PREVIEW_STALE) or is refused after it (409 COLUMN_CONVERTING); never lost, never half-converted. Writes to other
//     columns during the start always succeed and never block it.
//   - O10: concurrent record creation during a job (with and without a column default).
//   - one active job per board under concurrent starts on different columns (STEP 4).
//   - worker recovery after a server restart (lease taken over), the kill switch toggled off/on during an active job
//     (pause at a batch boundary, explicit resume), the 14-day automatic cancellation with an injected clock.
//   - backup retention with the real TTL monitor: only backups whose expiresAt passed are removed; a failed job's never.
// Skipped when the local instance isn't running. Never reads server/.env.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto"), fs = require("fs"), net = require("net"), path = require("path");
const { MongoClient, ObjectId } = require("mongodb");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase, COLLECTIONS } = require("../src/db/bootstrap");
const { createDataLayer } = require("../src/data-layer");
const { ensureConversionCollections, CONVERSION_COLLECTIONS: CC } = require("../src/conversion/collections");

const ENV_FILE = path.resolve(__dirname, "..", "..", ".env.migration-test");
function localUri() {
  if (!fs.existsSync(ENV_FILE)) return null;
  const match = /^\s*JARC_MIGRATION_TEST_MONGODB_URI\s*=\s*(\S+)/m.exec(fs.readFileSync(ENV_FILE, "utf8"));
  return match ? match[1] : null;
}
const portOpen = () => new Promise((resolve) => { const s = net.connect({ host: "127.0.0.1", port: 27027 }); s.once("connect", () => { s.end(); resolve(true); }); s.once("error", () => resolve(false)); setTimeout(() => { s.destroy(); resolve(false); }, 1000); });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = { log() {}, warn() {}, error() {} };
const LETTERS = ["a", "b", "c"];

describe("G4 acceptance on the local test MongoDB (production services)", { concurrency: false }, async () => {
  const uri = localUri();
  if (!uri || !(await portOpen())) { test("local test instance not running (scripts/migration-test-db.js start)", { skip: true }, () => {}); return; }
  assert.match(uri, /^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//);
  const dbName = `jarc_migration_test_g4a${crypto.randomBytes(5).toString("hex")}`;
  let client, connection, db, dl, actor;
  const clock = { offset: 0, now: () => new Date(Date.now() + clock.offset) };
  const flags = { on: true };

  // A service like production's, with a short grace (allowShortGrace: tests only) and an injected clock.
  const service = (dataLayer, extra = {}) => {
    const svc = dataLayer.services.conversions;
    svc.switch = () => flags.on;
    svc.now = clock.now; svc.engine.now = clock.now;
    svc.engine.options = { ...svc.engine.options, allowShortGrace: true, graceMs: extra.graceMs ?? 300, pauseMs: 0, idlePauseMs: 0, batchSize: extra.batchSize ?? 100, opsPerSecond: 1e6 };
    svc.engine.batchSize = svc.engine.options.batchSize;
    svc.engine.sleep = (ms) => pause(Math.min(ms, 50));
    svc.ready = null;
    return svc;
  };
  const layer = (instanceId) => {
    const d = createDataLayer({ connection, logger: quiet, environment: "test", columnConversion: () => flags.on, conversionOptions: { instanceId, engineOptions: { allowShortGrace: true, graceMs: 300 } } });
    d.services.conversions.configure({ environment: "test" });
    return d;
  };

  before(async () => {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    const scoped = { connect: async () => {}, close: async () => {}, db: () => client.db(dbName), startSession: (...a) => client.startSession(...a) };
    connection = new MongoConnection({ uri: "mongodb://127.0.0.1:27027", dbName: "jarc_database", createClient: () => scoped, monitor: null });
    await connection.connect();
    db = connection.db;
    assert.equal(db.databaseName, dbName);
    await ensureDatabase(db);
    await ensureConversionCollections(db);
    dl = layer("acceptance-A");
    const user = { _id: new ObjectId(), displayName: "Synthetic Admin", status: "active", devKey: "dev", createdAt: new Date(), updatedAt: new Date(), version: 1 };
    await db.collection(COLLECTIONS.users).insertOne(user);
    actor = Object.freeze({ userId: user._id, kind: "development", displayName: "Synthetic Admin" });
  });
  after(async () => { dl?.services.conversions.stopWorker(); await client?.close(); });

  async function newBoard(n = 60, { kindDefault } = {}) {
    const ws = { _id: new ObjectId(), name: "Acceptance", description: "", position: 1000, createdBy: actor.userId, createdAt: new Date(), updatedAt: new Date(), version: 1 };
    await db.collection(COLLECTIONS.workspaces).insertOne(ws);
    const board = { _id: new ObjectId(), workspaceId: ws._id, name: "Acceptance board", description: "", icon: "", archived: false, position: 1000, manualOrder: false,
      columns: [{ key: "serial", label: "Item", type: "text", required: true }, { key: "note", label: "Note", type: "text" }, { key: "kind", label: "Kind", type: "dropdown", options: [...LETTERS], ...(kindDefault ? { defaultValue: kindDefault } : {}) }],
      groups: [{ id: "grp_accept1", name: "Group", position: 1000 }], savedViews: [], version: 1, createdBy: actor.userId, createdAt: new Date(), updatedAt: new Date() };
    await db.collection(COLLECTIONS.boards).insertOne(board);
    for (let i = 0; i < n; i += 100) await dl.services.records.createMany(board._id, { records: Array.from({ length: Math.min(100, n - i) }, (_, k) => ({ values: { serial: `Synthetic ${i + k}`, kind: LETTERS[(i + k) % 3] } })) }, actor);
    return board;
  }
  const rows = (b) => db.collection(COLLECTIONS.records).find({ boardId: b._id }).sort({ _id: 1 }).toArray();
  const job = (id) => db.collection(CC.jobs).findOne({ _id: new ObjectId(String(id)) });
  const boardDoc = (b) => db.collection(COLLECTIONS.boards).findOne({ _id: b._id });
  const target = { type: "dropdown", multiple: true };
  const previewOf = (svc, b, key = "kind", t = target) => svc.preview(actor, b, key, t);
  const startOf = (svc, b, token, key = "kind", t = target) => svc.start(actor, b, key, { ...t, previewToken: token });
  async function runToEnd(svc, id, rounds = 200) { for (let i = 0; i < rounds; i += 1) { await svc.tick(); const j = await job(id); if (!j.active) return j; await pause(20); } return job(id); }

  test("O9: 20 rounds of cell edits racing the start — each edit lands before the lock (start refused) or is refused after it", async () => {
    const svc = service(dl);
    let starts = 0, stale = 0;
    for (let round = 0; round < 20; round += 1) {
      const b = await newBoard(30);
      const records = await rows(b);
      const p = await previewOf(svc, b);
      // Spread over ~40 ms around the start, so every ordering happens across the rounds.
      const edits = records.slice(0, 6).map((r, i) => pause([0, 3, 6, 10, 15, 25][i] + [0, 60, 8, 15][round % 4]).then(() => dl.services.records.update(r._id, { expectedVersion: r.version, values: { kind: LETTERS[(i + 1) % 3] } }, actor)).then(() => ({ ok: true, id: r._id, value: LETTERS[(i + 1) % 3] }), (e) => ({ ok: false, code: e.code, id: r._id })));
      const others = records.slice(10, 16).map((r) => dl.services.records.update(r._id, { expectedVersion: r.version, values: { note: `other ${round}` } }, actor).then(() => ({ ok: true }), (e) => ({ ok: false, code: e.code })));
      const started = await pause(round % 4 === 0 ? 20 : 0).then(() => startOf(svc, b, p.previewToken)).then((c) => ({ ok: true, id: c.id }), (e) => ({ ok: false, code: e.code }));
      const results = await Promise.all(edits), otherResults = await Promise.all(others);
      assert.ok(otherResults.every((r) => r.ok), `writes to another column never fail: ${JSON.stringify(otherResults)}`);
      for (const r of results) if (!r.ok) assert.ok(["COLUMN_CONVERTING", "CONFLICT"].includes(r.code), r.code);
      if (!started.ok) {
        stale += 1;
        assert.equal(started.code, "PREVIEW_STALE");
        assert.ok(results.some((r) => r.ok), "refused only because an edit of the column committed first");
        assert.equal(await db.collection(CC.jobs).countDocuments({ boardId: b._id }), 0);
        continue;
      }
      starts += 1;
      const end = await runToEnd(svc, started.id);
      assert.equal(end.state, "done", JSON.stringify(end.reasons));
      const after = new Map((await rows(b)).map((r) => [String(r._id), r]));
      for (const r of results) {
        const cell = after.get(String(r.id)).values.kind;
        assert.ok(Array.isArray(cell), "converted, never half-converted");
        if (r.ok) assert.deepEqual(cell, [r.value], "a committed edit is never lost");
      }
      for (const r of after.values()) assert.ok(Array.isArray(r.values.kind) || r.values.kind === undefined);
    }
    // Which side wins a timed race depends on the machine (review 34 M7: one run had all 20 rounds end PREVIEW_STALE), so
    // the 20 rounds above only assert safety. Both orderings are then forced, so this test never passes or fails on timing:
    assert.equal(starts + stale, 20);
    const records = dl.services.records, realCheck = records.checkPeople.bind(records);
    // (1) edit first: an edit of the column commits, then the start with the earlier preview → PREVIEW_STALE, no job.
    {
      const b = await newBoard(10), [r] = await rows(b), p = await previewOf(svc, b);
      await records.update(r._id, { expectedVersion: r.version, values: { kind: "b" } }, actor);
      await assert.rejects(startOf(svc, b, p.previewToken), (e) => e.code === "PREVIEW_STALE");
      assert.equal(await db.collection(CC.jobs).countDocuments({ boardId: b._id }), 0);
      stale += 1;
    }
    // (2) lock first, with an edit IN FLIGHT: the edit read the board before the lock (validated unlocked), the start then
    // sets the lock, and the edit commits after it — refused by the O9 counter condition in its own transaction (there is no
    // time fence any more, review 34 I1). The conversion then finishes with no edit lost.
    {
      const b = await newBoard(10), [r] = await rows(b), p = await previewOf(svc, b);
      let release, reached;
      const atGate = new Promise((res) => { reached = res; }), gate = new Promise((res) => { release = res; });
      records.checkPeople = async (...args) => { reached(); await gate; return realCheck(...args); };
      let inFlight;
      try {
        inFlight = records.update(r._id, { expectedVersion: r.version, values: { kind: "c" } }, actor).then(() => ({ ok: true }), (e) => ({ ok: false, code: e.code }));
        await atGate;
        records.checkPeople = realCheck;
        const started = await startOf(svc, b, p.previewToken);
        release();
        assert.deepEqual(await inFlight, { ok: false, code: "COLUMN_CONVERTING" }, "validated before the lock, committed after it: refused");
        const end = await runToEnd(svc, started.id);
        assert.equal(end.state, "done");
        assert.deepEqual((await rows(b))[0].values.kind, [r.values.kind], "the refused edit wrote nothing; the cell was converted");
        starts += 1;
      } finally { records.checkPeople = realCheck; release?.(); }
    }
    assert.ok(starts > 0, "a start won (forced above)"); assert.ok(stale > 0, "an edit won (forced above)");
  });

  test("STEP 4: concurrent starts on two different columns of one board → exactly one active job (10 rounds)", async () => {
    const svc = service(dl);
    for (let round = 0; round < 10; round += 1) {
      const b = await newBoard(20);
      await db.collection(COLLECTIONS.records).updateMany({ boardId: b._id }, { $set: { "values.note": "5" } });
      const p1 = await previewOf(svc, b), p2 = await previewOf(svc, b, "note", { type: "number" });
      const r = await Promise.allSettled([startOf(svc, b, p1.previewToken), startOf(svc, b, p2.previewToken, "note", { type: "number" })]);
      assert.equal(r.filter((x) => x.status === "fulfilled").length, 1, JSON.stringify(r.map((x) => x.reason?.code)));
      assert.ok(["BOARD_BUSY", "PREVIEW_STALE"].includes(r.find((x) => x.status === "rejected").reason.code));
      assert.equal(await db.collection(CC.jobs).countDocuments({ boardId: b._id, active: true }), 1);
      await runToEnd(svc, r.find((x) => x.status === "fulfilled").value.id);
    }
  });

  test("O10: 30 concurrent creates during a job (no value, empty value, explicit value); with and without a default", async () => {
    for (const kindDefault of [undefined, "b"]) {
      const svc = service(dl, { batchSize: 20 });
      const b = await newBoard(120, { kindDefault });
      const p = await previewOf(svc, b);
      const started = await startOf(svc, b, p.previewToken);
      const ticking = runToEnd(svc, started.id);
      const creates = Array.from({ length: 30 }, (_, i) => dl.services.records.create(b._id, { values: i % 3 === 0 ? { serial: `New ${i}` } : i % 3 === 1 ? { serial: `New ${i}`, kind: "" } : { serial: `New ${i}`, kind: "a" } }, actor).then((r) => ({ ok: true, id: r._id, i }), (e) => ({ ok: false, code: e.code, message: e.message, i })));
      const results = await Promise.all(creates);
      const end = await ticking;
      assert.equal(end.state, "done");
      for (const r of results) {
        if (r.i % 3 === 2) { assert.equal(r.ok, false); assert.equal(r.code, "COLUMN_CONVERTING"); assert.match(r.message, /^Kind is being converted to Dropdown \(several values\); try again when it finishes\.$/); continue; }
        if (!r.ok) { assert.equal(r.code, "CONFLICT", "only the 'finishing' race may refuse, and then nothing is written"); continue; }
        const rec = await db.collection(COLLECTIONS.records).findOne({ _id: r.id });
        if (kindDefault) assert.deepEqual(rec.values.kind, ["b"], "the default, converted at publish (never dropped)");
        else assert.equal(rec.values.kind, undefined);
      }
      assert.equal(await db.collection(COLLECTIONS.records).countDocuments({ boardId: b._id, "values.serial": /^New / }), results.filter((r) => r.ok).length, "no refused create left a record");
      const published = (await boardDoc(b)).columns.find((c) => c.key === "kind");
      assert.equal(published.multiple, true);
      for (const r of await rows(b)) assert.ok(r.values.kind === undefined || Array.isArray(r.values.kind), "schema consistent");
    }
  });

  test("worker recovery: a server 'restart' mid-job (lease left behind) — a new instance takes over and finishes", async () => {
    const svc = service(dl, { batchSize: 10 });
    const b = await newBoard(80);
    const p = await previewOf(svc, b);
    const started = await startOf(svc, b, p.previewToken);
    await pause(350); // grace over
    for (let i = 0; i < 4; i += 1) { const j = await svc.engine.claim(started.id ? new ObjectId(started.id) : null); if (j) await svc.engine.stepSafe(j); }
    const mid = await job(started.id);
    assert.ok(["applying", "verifying"].includes(mid.state), mid.state);
    // The first instance dies holding the lease (no stopWorker): its lease expires.
    await db.collection(CC.jobs).updateOne({ _id: mid._id }, { $set: { leaseUntil: new Date(Date.now() - 1000) } });
    const other = layer("acceptance-B"), svc2 = service(other, { batchSize: 10 });
    const end = await runToEnd(svc2, started.id);
    assert.equal(end.state, "done"); assert.ok(end.counts.takeovers >= 1, "taken over by the new instance");
    assert.equal(end.counts.changed, 80);
    assert.equal(await db.collection(CC.backups).countDocuments({ jobId: end._id }), 80, "every cell exactly once");
  });

  test("kill switch toggled off during an active job: pauses at a batch boundary (lock held); on again: stays paused until Resume", async () => {
    const svc = service(dl, { batchSize: 10 });
    const b = await newBoard(100);
    const p = await previewOf(svc, b);
    const started = await startOf(svc, b, p.previewToken);
    await pause(350);
    let j = null;
    for (let i = 0; i < 4; i += 1) { j = await svc.engine.claim(new ObjectId(started.id)); if (j) await svc.engine.stepSafe(j); }
    flags.on = false;
    await svc.tick();
    j = await job(started.id);
    assert.equal(j.state, "paused"); assert.equal(j.lastError.code, "SWITCHED_OFF");
    assert.equal(j.counts.scanned % 10, 0, "stopped between two batches");
    assert.equal(await db.collection(CC.backups).countDocuments({ jobId: j._id }), j.counts.changed, "no half batch");
    assert.ok((await boardDoc(b)).columnMeta.kind.lock, "the column stays read-only");
    await assert.rejects(svc.resume(actor, b, started.id), (e) => e.code === "CONVERSION_DISABLED");
    flags.on = true;
    await svc.tick();
    assert.equal((await job(started.id)).state, "paused", "no automatic resume");
    await svc.resume(actor, b, started.id);
    const end = await runToEnd(svc, started.id);
    assert.equal(end.state, "done"); assert.equal(end.counts.changed, 100);
  });

  test("14-day automatic cancellation end to end (injected clock): a paused job is cancelled by recovery and its cells restored", async () => {
    const svc = service(dl, { batchSize: 10 });
    const b = await newBoard(50);
    const before = (await rows(b)).map((r) => r.values.kind);
    const p = await previewOf(svc, b);
    const started = await startOf(svc, b, p.previewToken);
    await pause(350);
    for (let i = 0; i < 4; i += 1) { const j = await svc.engine.claim(new ObjectId(started.id)); if (j) await svc.engine.stepSafe(j); }
    flags.on = false; await svc.tick(); flags.on = true;
    assert.equal((await job(started.id)).state, "paused");
    clock.offset = 13 * 86400000; await svc.tick();
    assert.equal((await job(started.id)).state, "paused", "day 13: still paused");
    clock.offset = 14 * 86400000 + 60000;
    const end = await runToEnd(svc, started.id);
    clock.offset = 0;
    assert.equal(end.state, "cancelled"); assert.equal(end.lastError.code, "AGE_LIMIT");
    assert.deepEqual((await rows(b)).map((r) => r.values.kind), before, "originals restored");
    assert.equal((await boardDoc(b)).columnMeta.kind.lock, undefined);
    assert.equal((await svc.status(b, started.id)).state, "cancelled");
  });

  test("backup retention with the real TTL monitor: only expired backups go; failed / paused / held ones stay (≤ 150 s)", async (t) => {
    const svc = service(dl);
    // A done job (backups get expiresAt = finish + 30 days) — moved into the past to let the TTL monitor act.
    const b1 = await newBoard(15);
    const done = await runToEnd(svc, (await startOf(svc, b1, (await previewOf(svc, b1)).previewToken)).id);
    assert.equal(done.state, "done");
    const released = await db.collection(CC.backups).countDocuments({ jobId: done._id, expiresAt: { $exists: true } });
    assert.equal(released, 15);
    await db.collection(CC.backups).updateMany({ jobId: done._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    // A failed job and a paused job: backups without expiresAt.
    const b2 = await newBoard(15), b3 = await newBoard(15);
    const s2 = await startOf(svc, b2, (await previewOf(svc, b2)).previewToken), s3 = await startOf(svc, b3, (await previewOf(svc, b3)).previewToken);
    await pause(350);
    for (const id of [s2.id, s3.id]) for (let i = 0; i < 3; i += 1) { const j = await svc.engine.claim(new ObjectId(id)); if (j) await svc.engine.stepSafe(j); }
    await db.collection(CC.jobs).updateOne({ _id: new ObjectId(s2.id) }, { $set: { state: "failed", resumeState: "applying", leaseOwner: null, leaseUntil: null } });
    await db.collection(CC.jobs).updateOne({ _id: new ObjectId(s3.id) }, { $set: { state: "paused", resumeState: "applying", leaseOwner: null, leaseUntil: null } });
    const held = await db.collection(CC.backups).countDocuments({ jobId: { $in: [new ObjectId(s2.id), new ObjectId(s3.id)] } });
    assert.ok(held > 0);
    assert.equal(await db.collection(CC.backups).countDocuments({ jobId: { $in: [new ObjectId(s2.id), new ObjectId(s3.id)] }, expiresAt: { $exists: true } }), 0);
    await svc.tick(); // recovery must not release them
    const deadline = Date.now() + 150000;
    while (Date.now() < deadline && await db.collection(CC.backups).countDocuments({ jobId: done._id })) await pause(2000);
    t.diagnostic(`TTL removed the expired backups after ${Math.round((150000 - (deadline - Date.now())) / 1000)} s`);
    assert.equal(await db.collection(CC.backups).countDocuments({ jobId: done._id }), 0, "the TTL monitor removed exactly the expired ones");
    assert.equal(await db.collection(CC.backups).countDocuments({ jobId: { $in: [new ObjectId(s2.id), new ObjectId(s3.id)] } }), held, "backups a failed or paused job may need are untouched");
    for (const [b, id] of [[b2, s2.id], [b3, s3.id]]) { await svc.cancel(actor, b, id); assert.equal((await runToEnd(svc, id)).state, "cancelled", "and they can still be cancelled (restored)"); }
  });

  test("collections script on a database made with the OLD definition: --apply --migrate → per-board index, current validators; idempotent; verify", async () => {
    const { plan, apply } = require("../scripts/conversion-collections");
    const { JOB_VALIDATOR, BACKUP_VALIDATOR, verifyConversionCollections } = require("../src/conversion/collections");
    const old = client.db(`${dbName}_old`);
    const oldJobs = JSON.parse(JSON.stringify(JOB_VALIDATOR)); delete oldJobs.$jsonSchema.properties.lockWrites; delete oldJobs.$jsonSchema.properties.pendingDefaults;
    await old.createCollection(CC.jobs, { validator: oldJobs, validationLevel: "strict", validationAction: "error" });
    await old.createCollection(CC.backups, { validator: BACKUP_VALIDATOR, validationLevel: "strict", validationAction: "error" });
    await old.collection(CC.jobs).createIndex({ boardId: 1, columnKey: 1 }, { name: "uniq_active_column", unique: true, partialFilterExpression: { active: true } });
    const p0 = await plan(old);
    assert.deepEqual(p0.validatorDiffers, [CC.jobs]); assert.deepEqual(p0.obsoleteIndexes, [`${CC.jobs}.uniq_active_column`]); assert.ok(p0.createIndexes.includes(`${CC.jobs}.uniq_active_board`));
    const v0 = await verifyConversionCollections(old);
    assert.equal(v0.ok, false); assert.ok(v0.problems.some((x) => /obsolete index/.test(x)));
    // Refused while a job is active.
    await old.collection(CC.jobs).insertOne({ _id: new ObjectId(), schemaVersion: 1, kind: "convert", workspaceId: new ObjectId(), boardId: new ObjectId(), columnKey: "k", active: true, state: "grace", from: {}, target: { type: "text", multiple: false }, cursor: { lastId: null, pass: 0 }, counts: {}, createdBy: new ObjectId(), createdAt: new Date(), updatedAt: new Date(), lockedAt: new Date() });
    await assert.rejects(apply(old, { migrate: true }), /active/);
    await old.collection(CC.jobs).updateMany({}, { $unset: { active: "" }, $set: { state: "done" } });
    // The local test user is readWriteAnyDatabase (no collMod): the validator step says what it needs, after the index step.
    await assert.rejects(apply(old, { migrate: true }), /collMod \(the dbAdmin role\)\. Already done: removed columnConversionJobs\.uniq_active_column/);
    // The same database with the current validators (as an admin's collMod leaves it): migrate finishes, verify passes.
    const cur = client.db(`${dbName}_old2`);
    await cur.createCollection(CC.jobs, { validator: JOB_VALIDATOR, validationLevel: "strict", validationAction: "error" });
    await cur.createCollection(CC.backups, { validator: BACKUP_VALIDATOR, validationLevel: "strict", validationAction: "error" });
    await cur.collection(CC.jobs).createIndex({ boardId: 1, columnKey: 1 }, { name: "uniq_active_column", unique: true, partialFilterExpression: { active: true } });
    const r = await apply(cur, { migrate: true });
    assert.deepEqual(r.migrated.validatorsUpdated, []); assert.deepEqual(r.migrated.obsoleteDropped, [`${CC.jobs}.uniq_active_column`]);
    assert.equal(r.verify.ok, true, JSON.stringify(r.verify.problems));
    const names = (await cur.collection(CC.jobs).indexes()).map((i) => i.name).sort();
    assert.deepEqual(names, ["_id_", "board_column_history", "uniq_active_board"]);
    const again = await apply(cur, { migrate: true });
    assert.deepEqual(again.created, []); assert.deepEqual(again.migrated, { validatorsUpdated: [], obsoleteDropped: [] }); assert.equal(again.verify.ok, true);
  });
  test("System Health summary: counts from job documents and collection metadata, no values", async () => {
    const svc = service(dl);
    const b = await newBoard(10);
    const started = await startOf(svc, b, (await previewOf(svc, b)).previewToken);
    const h = await svc.healthSummary();
    assert.equal(h.counts.active, 1); assert.equal(h.counts.lockedColumns, 1);
    assert.equal(h.active[0].id, started.id); assert.equal(h.active[0].columnKey, "kind");
    assert.equal(typeof h.backups.documents, "number"); assert.ok(h.backups.storageBytes === null || h.backups.storageBytes > 0);
    const text = JSON.stringify(h);
    assert.ok(!/Synthetic \d/.test(text), "no cell value");
    await runToEnd(svc, started.id);
  });
});
