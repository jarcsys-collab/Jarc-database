// scripts/connect-production-inventory.js (doc 25 §20.7 gate "production inventory"): loopback-only unless --production-read-only,
// read commands only, every read bounded by maxTimeMS, counts only (no names, IDs or values in the output). A test double records
// every call; the real-Mongo check runs it once against the local test instance (skipped when it isn't running). Never production.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId, MongoClient } = require("mongodb");
const { parseArgs, inventory } = require("../scripts/connect-production-inventory");
const W = require("./support/connect-cleanup-world");

function fakeDb({ boards, counts = {}, collections = [] }) {
  const calls = [];
  const coll = (name) => ({
    find(filter, options) { calls.push({ op: "find", name, filter, options }); return { toArray: async () => boards.slice(0, options.limit) }; },
    async countDocuments(filter, options) { calls.push({ op: "countDocuments", name, filter, options }); return counts[String(filter.boardId)] || 0; },
    async estimatedDocumentCount(options) { calls.push({ op: "estimatedDocumentCount", name, options }); return 7; },
    insertOne() { throw new Error("write attempted"); }, updateMany() { throw new Error("write attempted"); }, deleteMany() { throw new Error("write attempted"); }
  });
  return { calls, collection: coll, listCollections: (filter, options) => { calls.push({ op: "listCollections", filter, options }); return { toArray: async () => collections.map((name) => ({ name })) }; } };
}

describe("Connect production inventory script (read-only, not run against production)", () => {
  test("refuses a non-loopback URI unless --production-read-only; refuses unknown options and bad bounds", () => {
    assert.throws(() => parseArgs(["--uri", "mongodb+srv://u:p@cluster0.example.net/x", "--db", "jarc"], {}), /Refused: not a loopback/);
    assert.doesNotThrow(() => parseArgs(["--uri", "mongodb+srv://u:p@cluster0.example.net/x", "--db", "jarc", "--production-read-only"], {}));
    for (const uri of ["mongodb://127.0.0.1:27027", "mongodb://u:p@localhost:27017/x?replicaSet=rs0", "mongodb://[::1]:27017"]) assert.doesNotThrow(() => parseArgs(["--uri", uri, "--db", "t"], {}), uri);
    assert.throws(() => parseArgs(["--uri", "mongodb://127.0.0.1.evil.example:27017", "--db", "t"], {}), /Refused/);
    assert.throws(() => parseArgs(["--uri", "mongodb://127.0.0.1", "--db", "t", "--apply"], {}), /Unknown option/);
    assert.throws(() => parseArgs(["--uri", "mongodb://127.0.0.1", "--db", "t", "--max-time-ms", "0"], {}), /max-time-ms/);
    assert.throws(() => parseArgs(["--db", "t"], {}), /Usage/);
    assert.equal(parseArgs(["--db", "t"], { JARC_INVENTORY_URI: "mongodb://127.0.0.1:1" }).uri, "mongodb://127.0.0.1:1", "URI from the environment");
  });

  test("counts only; every read has maxTimeMS; only read commands are used; nothing but counts and booleans in the output", async () => {
    const a = new ObjectId(), b = new ObjectId(), c = new ObjectId();
    const boards = [
      { _id: a, columns: [{ key: "client", type: "connect" }, { key: "n", type: "mirror" }, { key: "t", type: "text" }] },
      { _id: b, columns: [{ key: "x", type: "connect" }, { key: "y", type: "connect" }] },
      { _id: c, columns: [{ key: "t", type: "text" }] }
    ];
    const db = fakeDb({ boards, counts: { [String(a)]: 3, [String(b)]: 2 }, collections: ["recordLinks"] });
    const out = await inventory(db, { maxTimeMS: 1234, maxBoards: 10 });
    assert.deepEqual(out, { boards: 3, boardsWithConnect: 2, connectColumns: 3, boardsWithMirror: 1, mirrorColumns: 1, recordsWithConnectValues: 5, recordLinks: { exists: true, estimatedCount: 7 }, recordLinkCleanups: { exists: false, estimatedCount: null }, truncated: false, readOnly: true });
    assert.ok(db.calls.every((x) => ["listCollections", "find", "countDocuments", "estimatedDocumentCount"].includes(x.op)));
    assert.ok(db.calls.filter((x) => x.op !== "listCollections").every((x) => x.options?.maxTimeMS === 1234), "maxTimeMS on every read");
    assert.equal(db.calls.filter((x) => x.op === "countDocuments").length, 2, "one count per board WITH Connect columns");
    assert.doesNotMatch(JSON.stringify(out), /[0-9a-f]{24}|client/);
  });

  test("bounded: more boards than --max-boards → truncated", async () => {
    const boards = Array.from({ length: 5 }, () => ({ _id: new ObjectId(), columns: [] }));
    const out = await inventory(fakeDb({ boards }), { maxTimeMS: 1000, maxBoards: 3 });
    assert.equal(out.boards, 3);
    assert.equal(out.truncated, true);
  });

  test("real local test MongoDB (loopback only): the count query counts non-empty Connect cells only", async (t) => {
    const uri = W.localUri();
    if (!uri || !(await W.portOpen())) return t.skip("the local test instance isn't running");
    assert.match(uri, /127\.0\.0\.1:27027/);
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    const name = `jarc_migration_test_inv${Date.now().toString(36)}`;
    const db = client.db(name);
    try {
      const board = new ObjectId();
      await db.collection("boards").insertOne({ _id: board, columns: [{ key: "c", type: "connect" }, { key: "m", type: "mirror" }] });
      await db.collection("records").insertMany([{ boardId: board, values: { c: ["a"] } }, { boardId: board, values: { c: [] } }, { boardId: board, values: {} }, { boardId: board, values: { c: null } }, { boardId: new ObjectId(), values: { c: ["x"] } }]);
      const out = await inventory(db, { maxTimeMS: 5000, maxBoards: 10 });
      assert.equal(out.recordsWithConnectValues, 1);
      assert.equal(out.mirrorColumns, 1);
      assert.equal(out.recordLinks.exists, false);
    } finally { await db.dropDatabase().catch(() => {}); await client.close(); }
  });
});
