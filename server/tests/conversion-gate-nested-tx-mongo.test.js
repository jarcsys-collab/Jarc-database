// Gate contract rule 4 (doc 25 §20.5, review 34 I3), on a REAL MongoDB (the isolated local test instance, loopback only; a
// throwaway database dropped at the end; synthetic data): code inside the gate that opens a SECOND transaction on a board
// it already writes in a transaction used to stall (the outer transaction holds the board document; the driver retries the
// inner WriteConflict for up to 120 s). Now the guarded board write (countColumnWrites) detects it and throws
// GateNestingError at once; both transactions abort (nothing written), the gate scope, the sessions and the board queue are
// released, and the next operation on that board proceeds immediately. Passing the outer session down works; sequential
// transactions inside one gate scope work. Skipped when the local instance isn't running. Never reads server/.env.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto"), fs = require("fs"), net = require("net"), path = require("path");
const { MongoClient, ObjectId } = require("mongodb");
const { MongoConnection } = require("../src/db/connection");
const guard = require("../src/conversion/write-guard");

const ENV_FILE = path.resolve(__dirname, "..", "..", ".env.migration-test");
function localUri() {
  if (!fs.existsSync(ENV_FILE)) return null;
  const match = /^\s*JARC_MIGRATION_TEST_MONGODB_URI\s*=\s*(\S+)/m.exec(fs.readFileSync(ENV_FILE, "utf8"));
  return match ? match[1] : null;
}
const portOpen = () => new Promise((resolve) => { const s = net.connect({ host: "127.0.0.1", port: 27027 }); s.once("connect", () => { s.end(); resolve(true); }); s.once("error", () => resolve(false)); setTimeout(() => { s.destroy(); resolve(false); }, 1000); });

describe("gate rule 4: no second transaction on a held board (real MongoDB)", { concurrency: false }, async () => {
  const uri = localUri();
  if (!uri || !(await portOpen())) { test("local test instance not running", { skip: true }, () => {}); return; }
  assert.match(uri, /^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//);
  const dbName = `jarc_migration_test_gn${crypto.randomBytes(5).toString("hex")}`;
  let client, connection, db, boards;
  const newBoard = async () => { const _id = new ObjectId(); await boards.insertOne({ _id, columns: [], columnMeta: {} }); return _id; };
  const meta = async (id) => (await boards.findOne({ _id: id })).columnMeta;

  before(async () => {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    connection = new MongoConnection({ uri: "mongodb://127.0.0.1:27027", dbName: "jarc_database", createClient: () => ({ connect: async () => {}, close: async () => {}, db: () => client.db(dbName), startSession: (...a) => client.startSession(...a) }) });
    await connection.connect();
    db = connection.db; boards = db.collection("boards");
    assert.equal(db.databaseName, dbName);
  });
  after(async () => {
    if (client) { const d = client.db(dbName); for (const x of await d.listCollections({}, { nameOnly: true }).toArray().catch(() => [])) await d.collection(x.name).drop().catch(() => {}); await client.close(); }
  });

  test("a nested transaction on the held board fails at once (GateNestingError), nothing is written, and the board is free again", async () => {
    const A = await newBoard();
    const t0 = Date.now();
    let sessionsSeen = [];
    await assert.rejects(guard.onBoards([A], () => connection.withTransaction(async (outer) => {
      sessionsSeen.push(outer);
      await guard.countColumnWrites(db, A, ["x"], { session: outer });
      // The hazard: a re-entrant call (runs at once, by design) that opens its OWN transaction on the same board.
      return guard.onBoardQueue(A, () => connection.withTransaction(async (inner) => { sessionsSeen.push(inner); await guard.countColumnWrites(db, A, ["y"], { session: inner }); }));
    })), (e) => e instanceof guard.GateNestingError && e.code === "GATE_NESTED_TRANSACTION");
    assert.ok(Date.now() - t0 < 3000, `failed promptly (${Date.now() - t0} ms), not after the driver's 120 s retries`);
    assert.deepEqual(await meta(A), {}, "both transactions aborted: nothing counted");
    assert.ok(sessionsSeen.every((s) => s.hasEnded), "both sessions ended");
    assert.deepEqual(guard.heldBoardIds(), [], "the gate scope is gone");
    // The next operation on that board proceeds immediately (queue released, no lock left on the document).
    const t1 = Date.now();
    await guard.onBoardQueue(A, () => connection.withTransaction((s) => guard.countColumnWrites(db, A, ["x"], { session: s })), { maxWaitMs: 60000 });
    assert.ok(Date.now() - t1 < 2000, `the next operation ran at once (${Date.now() - t1} ms)`);
    assert.equal((await meta(A)).x.writes, 1);
    // And an employee write from outside any gate too.
    await connection.withTransaction((s) => guard.countColumnWrites(db, A, ["y"], { session: s }));
    assert.equal((await meta(A)).y.writes, 1);
  });

  test("PARALLEL transactions on one held board (Promise.all in one gate scope) are not nesting: both commit, no GateNestingError", async () => {
    const A = await newBoard();
    const t0 = Date.now();
    await guard.onBoards([A], () => Promise.all(Array.from({ length: 4 }, (_, i) => connection.withTransaction((s) => guard.countColumnWrites(db, A, [`p${i}`, "shared"], { session: s })))));
    const m = await meta(A);
    assert.deepEqual([m.p0.writes, m.p1.writes, m.p2.writes, m.p3.writes, m.shared.writes], [1, 1, 1, 1, 4], "every parallel transaction committed (WriteConflict retried by the driver)");
    assert.ok(Date.now() - t0 < 10000);
    // And nesting is still refused in the same scope shape.
    await assert.rejects(guard.onBoards([A], () => connection.withTransaction(async (outer) => {
      await guard.countColumnWrites(db, A, ["x"], { session: outer });
      await connection.withTransaction((inner) => guard.countColumnWrites(db, A, ["y"], { session: inner }));
    })), guard.GateNestingError);
  });

  test("parallel work of ONE operation through the gate (Promise.all of re-entrant calls, each its own transaction) waits its turn and completes; repeated with concurrent operations: never a GateNestingError", async () => {
    const [A, B] = [await newBoard(), await newBoard()];
    const errors = [];
    const t0 = Date.now();
    for (let run = 0; run < 10; run += 1) {
      const op = (boards, tag) => guard.onBoards(boards, () => Promise.all(Array.from({ length: 3 }, (_, i) => guard.onBoardQueue(A, () => connection.withTransaction(async (s) => {
        await guard.countColumnWrites(db, A, [`${tag}${i}`, "all"], { session: s });
        // a genuinely nested call that passes its session down (supported)
        await guard.onBoardQueue(A, () => guard.countColumnWrites(db, A, ["nested"], { session: s }));
      })))), { maxWaitMs: 60000 }).catch((e) => errors.push(e.code || e.message));
      await Promise.all([op([A], "x"), op([A, B], "y"), op([B, A], "z")]);
    }
    assert.deepEqual(errors, [], "no false GateNestingError, no failure");
    const m = await meta(A);
    assert.equal(m.all.writes, 90, "every transaction committed once (10 runs × 3 operations × 3 children)");
    assert.equal(m.nested.writes, 90);
    assert.ok(Date.now() - t0 < 30000, `bounded (${Date.now() - t0} ms)`);
  });

  test("a child that throws inside its transaction: its session ends, nothing it wrote stays, the next child and the next operation proceed at once", async () => {
    const A = await newBoard();
    const sessions = [];
    const results = await guard.onBoards([A], () => Promise.allSettled([
      guard.onBoardQueue(A, () => connection.withTransaction(async (s) => { sessions.push(s); await guard.countColumnWrites(db, A, ["bad"], { session: s }); throw new Error("child fails"); })),
      guard.onBoardQueue(A, () => connection.withTransaction(async (s) => { sessions.push(s); await guard.countColumnWrites(db, A, ["good"], { session: s }); }))
    ]));
    assert.deepEqual(results.map((r) => r.status), ["rejected", "fulfilled"]);
    assert.ok(sessions.every((s) => s.hasEnded), "both sessions ended");
    const m = await meta(A);
    assert.equal(m.bad, undefined, "the failed child's write was rolled back");
    assert.equal(m.good.writes, 1);
    const t1 = Date.now();
    await guard.onBoardQueue(A, () => connection.withTransaction((s) => guard.countColumnWrites(db, A, ["next"], { session: s })), { maxWaitMs: 60000 });
    assert.ok(Date.now() - t1 < 2000);
  });

  test("a RAW board write (no helper) in the outer transaction, then a nested transaction on the same board: fails cleanly and bounded (NESTED_TRANSACTION_CONFLICT), nothing written, everything released", async () => {
    const A = await newBoard();
    const t0 = Date.now();
    let inner = null;
    await assert.rejects(guard.onBoards([A], () => connection.withTransaction(async (outer) => {
      await boards.updateOne({ _id: A }, { $set: { "columnMeta.raw.writes": 1 } }, { session: outer }); // bypasses the helper
      await connection.withTransaction(async (s) => { inner = s; await boards.updateOne({ _id: A }, { $set: { "columnMeta.raw2.writes": 1 } }, { session: s }); });
    })), (e) => e.code === "NESTED_TRANSACTION_CONFLICT");
    assert.ok(Date.now() - t0 < 5000, `bounded (${Date.now() - t0} ms), not the driver's 120 s`);
    assert.deepEqual(await meta(A), {}, "nothing written");
    assert.ok(inner?.hasEnded, "the nested session ended");
    assert.deepEqual(guard.heldBoardIds(), []);
    const t1 = Date.now();
    await guard.onBoardQueue(A, () => connection.withTransaction((s) => guard.countColumnWrites(db, A, ["next"], { session: s })), { maxWaitMs: 60000 });
    assert.ok(Date.now() - t1 < 2000, "the next operation proceeds");
    // A top-level transaction that merely conflicts with another top-level one is unchanged (the driver retries, it commits).
    await Promise.all([connection.withTransaction((s) => boards.updateOne({ _id: A }, { $inc: { "columnMeta.top.writes": 1 } }, { session: s })), connection.withTransaction((s) => boards.updateOne({ _id: A }, { $inc: { "columnMeta.top.writes": 1 } }, { session: s }))]);
    assert.equal((await meta(A)).top.writes, 2);
  });

  test("passing the outer session down is the supported way: one transaction, both writes counted", async () => {
    const A = await newBoard();
    await guard.onBoards([A], () => connection.withTransaction(async (outer) => {
      await guard.countColumnWrites(db, A, ["x"], { session: outer });
      await guard.onBoardQueue(A, () => guard.countColumnWrites(db, A, ["y"], { session: outer }));
    }));
    assert.deepEqual([(await meta(A)).x.writes, (await meta(A)).y.writes], [1, 1]);
  });

  test("sequential transactions inside one gate scope, and a nested transaction on ANOTHER held board, are fine", async () => {
    const [A, B] = [await newBoard(), await newBoard()];
    await guard.onBoards([A, B], async () => {
      await connection.withTransaction((s) => guard.countColumnWrites(db, A, ["x"], { session: s }));
      await connection.withTransaction((s) => guard.countColumnWrites(db, A, ["x"], { session: s })); // the first one has committed
      await connection.withTransaction(async (outer) => {
        await guard.countColumnWrites(db, A, ["z"], { session: outer });
        await connection.withTransaction((inner) => guard.countColumnWrites(db, B, ["z"], { session: inner })); // a different board document
      });
    });
    assert.equal((await meta(A)).x.writes, 2);
    assert.deepEqual([(await meta(A)).z.writes, (await meta(B)).z.writes], [1, 1]);
  });
});
