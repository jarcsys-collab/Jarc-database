// History index B (EM 63 §2): the declared accountAudit indexes, exactly. In memory only (fake MongoDB); the real-MongoDB proof
// (plans, results unchanged, upgrade of an existing deployment) is account-audit-index-b-real-mongo.test.js.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { ensureDatabase, INDEXES, FEATURE_INDEXES } = require("../src/db/bootstrap");
const { MongoConnection } = require("../src/db/connection");
const { FakeMongoClient } = require("./support/fake-mongo");

const EXPECTED = [
  { name: "target_time", key: { targetUserId: 1, at: -1 } },
  { name: "time", key: { at: -1 } },
  { name: "target_ws_time", key: { targetUserId: 1, workspaceId: 1, at: -1, _id: -1 } },
  { name: "ref_ws_time", key: { targetRef: 1, workspaceId: 1, at: -1, _id: -1 } }
];
// JSON.stringify keeps key order, which is what an index key pattern means (deepEqual ignores it).
const exact = (specs) => JSON.stringify(specs.map((s) => ({ name: s.name, key: s.key, ...s })));

describe("History index B: declared indexes", () => {
  test("INDEXES.accountAudit is exactly target_time, time, target_ws_time, ref_ws_time (key order included)", () => {
    assert.equal(exact(INDEXES.accountAudit), exact(EXPECTED));
    for (const s of INDEXES.accountAudit) assert.deepEqual(Object.keys(s).sort(), ["key", "name"], `${s.name}: no options (not unique, no partial filter, not sparse, no collation, no TTL)`);
  });

  test("index names are unique within every collection", () => {
    for (const [collection, specs] of [...Object.entries(INDEXES), ...Object.values(FEATURE_INDEXES).flatMap((c) => Object.entries(c))]) {
      const names = specs.map((s) => s.name);
      assert.equal(new Set(names).size, names.length, `${collection}: duplicate index name`);
      assert.ok(names.every((n) => typeof n === "string" && n.length), `${collection}: every index is named`);
    }
  });

  test("ensureDatabase asks for the two B indexes with only their name as an option, and a re-run is a no-op", async () => {
    const fake = new FakeMongoClient();
    const c = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
    await c.connect();
    await ensureDatabase(c.db);
    const audit = c.db.collection("accountAudit");
    const calls = audit.calls.filter((x) => x.op === "createIndex");
    assert.equal(JSON.stringify(calls.map((x) => [x.key, x.options])), JSON.stringify(EXPECTED.map(({ name, key }) => [key, { name }])));
    const before = await audit.listIndexes().toArray();
    await ensureDatabase(c.db);
    assert.deepEqual(await audit.listIndexes().toArray(), before);
    assert.deepEqual(before.map((i) => i.name), ["_id_", "target_time", "time", "target_ws_time", "ref_ws_time"]);
  });
});
