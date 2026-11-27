// Review 12: the two READ-ONLY release checks, on REAL MongoDB (the verified local test instance from .env.migration-test; skipped
// when it isn't running). Throw-away database, synthetic data only, dropped afterwards.
//   scripts/facet-text-lengths.js  longest text per column on boards over 2,000 records (lengths and counts only, never values)
//   scripts/people-plain-names.js  People cells holding plain names instead of user references (counts only)
// Both scripts refuse any non-loopback URI, and neither writes.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const { execFileSync } = require("child_process");
const { ObjectId, MongoClient } = require("mongodb");
const { textLengths } = require("../scripts/facet-text-lengths");
const { plainPeople } = require("../scripts/people-plain-names");

const settingFile = path.join(__dirname, "../../.env.migration-test");
const setting = (key) => { if (!fs.existsSync(settingFile)) return null; const m = new RegExp(`^\\s*${key}\\s*=\\s*"?([^"\\r\\n]*)`, "m").exec(fs.readFileSync(settingFile, "utf8")); return m ? m[1].trim() : null; };

describe("review 12 read-only checks (real local MongoDB)", { timeout: 120000 }, () => {
  let client = null, skip = false, db, dbName;
  before(async () => {
    const uri = setting("JARC_MIGRATION_TEST_MONGODB_URI");
    if (!uri) { skip = true; return; }
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 2000 });
    try { await client.connect(); await client.db("admin").command({ ping: 1 }); } catch { skip = true; await client.close().catch(() => {}); client = null; return; }
    dbName = `jarc_migration_test_r12${crypto.randomBytes(5).toString("hex")}`; db = client.db(dbName);
  });
  after(async () => { if (client) { await client.db(dbName).dropDatabase().catch(() => {}); await client.close(); } });
  const guarded = (name, fn) => test(name, async (t) => { if (skip) return t.skip("the local test instance isn't running"); return fn(); });

  guarded("facet-text-lengths: per large board and text column, the longest value and how many exceed 500 / 10,000; small boards left out", async () => {
    const big = { _id: new ObjectId(), publicId: 100001, name: "Secret board name", columns: [{ key: "serial", type: "text", label: "Item" }, { key: "notes", type: "text", label: "Notes" }, { key: "tags", type: "dropdown" }, { key: "multi", type: "text" }] };
    const small = { _id: new ObjectId(), publicId: 100002, columns: [{ key: "notes", type: "text" }] };
    await db.collection("boards").insertMany([big, small]);
    const docs = Array.from({ length: 2050 }, (_, i) => ({ boardId: big._id, values: { serial: `R${i}`, notes: i === 7 ? "s".repeat(99000) : i < 30 ? "m".repeat(800) : "short", tags: "x".repeat(5000), multi: i === 3 ? ["a", "b".repeat(700)] : [] } }));
    for (let i = 0; i < docs.length; i += 500) await db.collection("records").insertMany(docs.slice(i, i + 500));
    await db.collection("records").insertOne({ boardId: small._id, values: { notes: "z".repeat(50000) } });
    const before = await db.collection("records").countDocuments();
    const rows = await textLengths(db);
    assert.deepEqual(rows.map((r) => [r.publicId, r.records, r.column, r.maxLength, r.over500, r.over10000]), [[100001, 2050, "serial", 5, 0, 0], [100001, 2050, "notes", 99000, 30, 1], [100001, 2050, "multi", 700, 1, 0]]);
    assert.doesNotMatch(JSON.stringify(rows), /Secret|sss|mmm|Notes/, "no values or names");
    assert.equal(await db.collection("records").countDocuments(), before, "nothing written");
  });

  guarded("people-plain-names: counts People cells with plain entries (alone or beside user references); user references only are fine", async () => {
    const ref = () => `user:${new ObjectId().toHexString()}`;
    const b = { _id: new ObjectId(), publicId: 100010, columns: [{ key: "owner", type: "owner" }, { key: "helpers", type: "owner", multiple: true }, { key: "notes", type: "text" }] };
    await db.collection("boards").insertOne(b);
    await db.collection("records").insertMany([
      { boardId: b._id, values: { owner: ref(), helpers: [ref(), ref()] } },
      { boardId: b._id, values: { owner: "Alice Example", helpers: [ref(), "AE"] } },
      { boardId: b._id, values: { owner: ["bob@example.com"], helpers: ["Carol"] } },
      { boardId: b._id, values: { owner: "", helpers: [] } },
      { boardId: b._id, values: { notes: "not a People column" } }
    ]);
    const rows = await plainPeople(db);
    assert.deepEqual(rows.filter((r) => r.publicId === 100010).map((r) => [r.column, r.onlyPlain, r.mixed]), [["owner", 2, 0], ["helpers", 1, 1]]);
    assert.doesNotMatch(JSON.stringify(rows), /Alice|Carol|example/);
  });

  test("both scripts refuse a non-loopback MongoDB before connecting", () => {
    for (const script of ["facet-text-lengths.js", "people-plain-names.js"]) {
      let message = "";
      try { execFileSync(process.execPath, [path.join(__dirname, "../scripts", script), "--uri", "mongodb+srv://cluster.example.net", "--db", "jarc_database"], { stdio: "pipe" }); }
      catch (e) { message = String(e.stderr); }
      assert.match(message, /only connects to a loopback MongoDB/, script);
    }
  });
});
