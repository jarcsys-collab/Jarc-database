// Idempotency-Key handling (services/api-idempotency-service.js) on a REAL MongoDB: the isolated local test instance (loopback
// 127.0.0.1:27027 only; node scripts/migration-test-db.js start), in a throwaway database dropped afterwards. The fake database
// can't prove unique-index races or TTL options, so this does: concurrent identical creates, payload reuse, crash recovery,
// stale takeover, the real indexes and a repeated bootstrap. Skipped when that instance isn't running. Never reads server/.env;
// synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto"), fs = require("fs"), net = require("net"), path = require("path");
const { MongoClient, ObjectId } = require("mongodb");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase, COLLECTIONS } = require("../src/db/bootstrap");
const { createDataLayer } = require("../src/data-layer");
const { MemoryFileStore } = require("../src/files/file-store");
const { ApiIdempotencyService, payloadHash, LEASE_MS, RETENTION_MS } = require("../src/services/api-idempotency-service");

const ENV_FILE = path.resolve(__dirname, "..", "..", ".env.migration-test");
function localUri() {
  if (process.env.JARC_MIGRATION_TEST_MONGODB_URI) return process.env.JARC_MIGRATION_TEST_MONGODB_URI;
  if (!fs.existsSync(ENV_FILE)) return null;
  const match = /^\s*JARC_MIGRATION_TEST_MONGODB_URI\s*=\s*(\S+)/m.exec(fs.readFileSync(ENV_FILE, "utf8"));
  return match ? match[1] : null;
}
const portOpen = () => new Promise((resolve) => { const s = net.connect({ host: "127.0.0.1", port: 27027 }); s.once("connect", () => { s.end(); resolve(true); }); s.once("error", () => resolve(false)); setTimeout(() => { s.destroy(); resolve(false); }, 1000); });
const silent = { log() {}, info() {}, warn() {}, error() {} };
const FEATURES = { nativeForms: false, spreadsheetImports: false, apiTokens: true };

describe("Idempotency-Key on the local test MongoDB", { concurrency: false }, async () => {
  const uri = localUri();
  if (!uri || !(await portOpen())) { test("local test instance not running: SKIPPED, nothing proven here", { skip: true }, () => {}); return; }
  assert.match(uri, /^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//, "never anything but this machine");
  const dbName = `jarc_migration_test_t${crypto.randomBytes(6).toString("hex")}`;
  let client, db, dl, service, actor, board, firstBootstrap;
  const keys = () => db.collection(COLLECTIONS.apiIdempotencyKeys);
  const recordsOf = (boardId = board._id) => db.collection(COLLECTIONS.records).countDocuments({ boardId });
  const creator = (payload) => (id) => dl.services.records.create(board._id, payload, actor, undefined, { id });
  const run = (tokenId, key, payload, create = creator(payload)) => service.runCreate({ tokenId, key, boardId: board._id, payload }, create);

  before(async () => {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    const connection = new MongoConnection({ uri: "mongodb://127.0.0.1:27027", dbName: "jarc_database", monitor: null, createClient: () => ({ connect: async () => {}, close: async () => {}, db: () => client.db(dbName), startSession: (...a) => client.startSession(...a) }) });
    await connection.connect();
    db = connection.db;
    assert.equal(db.databaseName, dbName);
    firstBootstrap = await ensureDatabase(db, { features: FEATURES });
    dl = createDataLayer({ connection, logger: silent, fileStore: new MemoryFileStore(), environment: "test" });
    service = dl.services.idempotency;
    const user = { _id: new ObjectId(), tenantId: "t", source: "entra", status: "active", displayName: "Synthetic Owner", createdAt: new Date() };
    await db.collection(COLLECTIONS.users).insertOne(user);
    actor = { userId: user._id, kind: "entra", isSystemAdmin: false, displayName: user.displayName };
    const ws = await dl.services.workspaces.create({ name: "Synthetic idempotency" }, actor);
    board = await dl.services.boards.create(ws._id, { name: "Synthetic board", columns: [{ key: "serial", label: "Item", type: "text", required: true }] }, actor);
  });
  after(async () => { await client?.db(dbName).dropDatabase().catch(() => {}); await client?.close(); });

  test("bootstrap creates apiIdempotencyKeys with the unique and TTL indexes (real options), and a re-run changes nothing", async () => {
    assert.ok(firstBootstrap.createdCollections.includes(COLLECTIONS.apiIdempotencyKeys));
    const indexes = await keys().indexes();
    const unique = indexes.find((i) => i.name === "token_key_unique"), ttl = indexes.find((i) => i.name === "expires_ttl");
    assert.deepEqual(unique.key, { tokenId: 1, key: 1 }); assert.equal(unique.unique, true);
    assert.deepEqual(ttl.key, { expiresAt: 1 }); assert.equal(ttl.expireAfterSeconds, 0); assert.ok(!ttl.unique);
    assert.deepEqual(indexes.map((i) => i.name).sort(), ["_id_", "expires_ttl", "token_key_unique"]);
    const again = await ensureDatabase(db, { features: FEATURES });
    await ensureDatabase(db, { features: FEATURES });
    assert.deepEqual(again.createdCollections, []);
    assert.deepEqual(await keys().indexes(), indexes, "re-runs leave the indexes exactly as they were");
  });

  test("the unique index refuses a second reservation for the same token and key (11000); another token is fine", async () => {
    const tokenId = new ObjectId();
    const doc = () => ({ tokenId, key: "raw-dup", state: "pending", expiresAt: new Date(Date.now() + RETENTION_MS) });
    await keys().insertOne(doc());
    await assert.rejects(keys().insertOne(doc()), (e) => e.code === 11000);
    await keys().insertOne({ ...doc(), tokenId: new ObjectId() });
  });

  test("20 concurrent identical creates → exactly 1 record; the other 19 replay or answer IN_PROGRESS", async () => {
    const tokenId = new ObjectId(), payload = { values: { serial: "PAR-1" } };
    const before = await recordsOf();
    const settled = await Promise.allSettled(Array.from({ length: 20 }, () => run(tokenId, "k-par-20", payload)));
    const created = settled.filter((s) => s.status === "fulfilled" && !s.value.replayed);
    const replayed = settled.filter((s) => s.status === "fulfilled" && s.value.replayed).length;
    const inProgress = settled.filter((s) => s.status === "rejected" && s.reason.code === "IDEMPOTENCY_IN_PROGRESS" && s.reason.retryAfter === 2).length;
    const unexpected = settled.filter((s) => s.status === "rejected" && s.reason.code !== "IDEMPOTENCY_IN_PROGRESS").map((s) => s.reason?.message);
    assert.deepEqual(unexpected, []);
    assert.equal(created.length, 1); assert.equal(replayed + inProgress, 19);
    console.log(`  [observed] 20 concurrent: created 1, replayed ${replayed}, in progress ${inProgress}`);
    assert.equal(await recordsOf() - before, 1);
    const stored = await keys().find({ tokenId }).toArray();
    assert.equal(stored.length, 1); assert.equal(stored[0].state, "done");
    assert.ok(stored[0].recordId.equals(created[0].value.record._id));
    // Afterwards every retry replays the same record.
    const later = await run(tokenId, "k-par-20", payload);
    assert.equal(later.replayed, true); assert.ok(later.record._id.equals(created[0].value.record._id));
  });

  test("same key with a different payload → 409 IDEMPOTENCY_KEY_REUSED; no second record", async () => {
    const tokenId = new ObjectId();
    await run(tokenId, "k-reuse", { values: { serial: "R-1" } });
    const before = await recordsOf();
    await assert.rejects(run(tokenId, "k-reuse", { values: { serial: "R-2" } }), (e) => e.status === 409 && e.code === "IDEMPOTENCY_KEY_REUSED");
    assert.equal(await recordsOf(), before);
  });

  test("crash after the record insert, before mark-done → the retry replays the record; no duplicate", async () => {
    const tokenId = new ObjectId(), payload = { values: { serial: "CRASH-AFTER" } };
    const before = await recordsOf();
    let made = null;
    // The process "dies" right after the record is written: the error stands for the lost response; mark-done never runs.
    const dying = async (id) => { made = await creator(payload)(id); throw new Error("synthetic process death"); };
    await assert.rejects(run(tokenId, "k-crash-after", payload, dying), /synthetic process death/);
    const left = await keys().findOne({ tokenId, key: "k-crash-after" });
    assert.equal(left.state, "pending"); assert.ok(left.recordId.equals(made._id));
    const retry = await run(tokenId, "k-crash-after", payload);
    assert.equal(retry.replayed, true); assert.ok(retry.record._id.equals(made._id));
    assert.equal((await keys().findOne({ _id: left._id })).state, "done");
    assert.equal(await recordsOf() - before, 1);
  });

  test("crash before the record insert → after the 30 s lease, concurrent retries take over and create exactly one record", async () => {
    const tokenId = new ObjectId(), payload = { values: { serial: "CRASH-BEFORE" } };
    const at = new Date(Date.now() - LEASE_MS - 1000), recordId = new ObjectId();
    await keys().insertOne({ _id: new ObjectId(), tokenId, key: "k-crash-before", boardId: board._id, operation: "record.create", payloadHash: payloadHash(payload), recordId, state: "pending", status: null, createdAt: at, updatedAt: at, expiresAt: new Date(at.getTime() + RETENTION_MS) });
    const before = await recordsOf();
    const settled = await Promise.allSettled(Array.from({ length: 10 }, () => run(tokenId, "k-crash-before", payload)));
    const created = settled.filter((s) => s.status === "fulfilled" && !s.value.replayed);
    const unexpected = settled.filter((s) => s.status === "rejected" && s.reason.code !== "IDEMPOTENCY_IN_PROGRESS").map((s) => s.reason?.message);
    assert.deepEqual(unexpected, []);
    assert.equal(created.length, 1, "one takeover wins");
    assert.ok(created[0].value.record._id.equals(recordId), "created with the reserved _id");
    console.log(`  [observed] stale takeover x10: created ${created.length}, replayed ${settled.filter((s) => s.status === "fulfilled" && s.value.replayed).length}, in progress ${settled.filter((s) => s.status === "rejected").length}`);
    assert.equal(await recordsOf() - before, 1);
    assert.equal((await keys().findOne({ tokenId, key: "k-crash-before" })).state, "done");
  });

  test("a late original writer inserting the same _id after a takeover hits MongoDB's _id uniqueness → replay, one record", async () => {
    const tokenId = new ObjectId(), payload = { values: { serial: "LATE" } };
    const first = await run(tokenId, "k-late", payload);
    const reservation = await keys().findOne({ tokenId, key: "k-late" });
    const before = await recordsOf();
    const late = await service.execute({ ...reservation, state: "pending" }, creator(payload));
    assert.equal(late.replayed, true); assert.ok(late.record._id.equals(first.record._id));
    assert.equal(await recordsOf(), before);
  });

  test("a client error releases the reservation on the real database; the new key then creates", async () => {
    const tokenId = new ObjectId();
    await assert.rejects(run(tokenId, "k-bad", { values: {} }), (e) => e.status === 400);
    assert.equal(await keys().countDocuments({ tokenId, key: "k-bad" }), 0);
    const fixed = await run(tokenId, "k-good", { values: { serial: "FIXED" } });
    assert.equal(fixed.replayed, false);
  });

  test("a separate service instance (another server process) sees the same reservations", async () => {
    const tokenId = new ObjectId(), payload = { values: { serial: "TWO-PROCESSES" } };
    const first = await run(tokenId, "k-proc", payload);
    const other = new ApiIdempotencyService({ repos: dl.repos, logger: silent });
    const again = await other.runCreate({ tokenId, key: "k-proc", boardId: board._id, payload }, creator(payload));
    assert.equal(again.replayed, true); assert.ok(again.record._id.equals(first.record._id));
  });
});
