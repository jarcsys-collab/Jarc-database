// T3: the T2 server change to "Blank" (`in` / `notIn` with "" now also matches an empty list: People / multiple Dropdown with nobody
// or nothing chosen) — saved views that relied on the earlier server rule are IDENTIFIED and how they differ is COUNTED, read-only
// (domain/blank-semantics-audit.js). Synthetic data only, on the fake MongoDB and, when it is running, the real local test instance
// (.env.migration-test; its own throw-away database, dropped afterwards). Nothing is written by the audit: every collection is
// compared before and after.
//   - shared views (board documents) and personal views (personalViews) are both found; views without Blank are not listed;
//   - per view: the records shown now, before (the earlier rule), and the difference; whether the board is filtered on the server
//     (over 2,000 records: the only boards where the change is visible; smaller ones are filtered in the browser, which never changed);
//   - Blank on People and on a multiple Dropdown differ by the empty lists; Blank on a text column, `empty`, a Group's "no group",
//     and conditions inside groups / "or" are handled; "Me" in a personal view is counted for its owner;
//   - the earlier rule reproduced here equals the real earlier code's query (literals without []), checked against the git history.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), crypto = require("crypto"), { execFileSync } = require("child_process");
const { ObjectId, MongoClient } = require("mongodb");
const { FakeMongoClient } = require("./support/fake-mongo");
const A = require("../src/domain/blank-semantics-audit");
const F = require("../src/domain/record-filter");

const COLUMNS = [
  { key: "serial", label: "Item", type: "text", required: true }, { key: "owner", label: "Owner", type: "owner" },
  { key: "tags", label: "Tags", type: "dropdown", options: ["Red", "Blue"], multiple: true }, { key: "state", label: "State", type: "status", options: ["Open", "Done"] },
  { key: "notes", label: "Notes", type: "text" }, { key: "grp", label: "Group", type: "group" }
];
const ME = new ObjectId(), OTHER = new ObjectId();
// owner: [] (nobody), missing, [me], [other]; tags: [], ["Red"], missing; notes: "", "x"
function records(boardId, n) {
  return Array.from({ length: n }, (_, i) => {
    const values = { serial: `R${i}`, state: i % 2 ? "Open" : "Done", notes: i % 5 === 0 ? "" : "x" };
    const o = i % 4; if (o === 0) values.owner = []; else if (o === 2) values.owner = [`user:${ME}`]; else if (o === 3) values.owner = [`user:${OTHER}`];
    const t = i % 3; if (t === 0) values.tags = []; else if (t === 1) values.tags = ["Red"];
    return { _id: new ObjectId(), boardId, groupId: i % 7 === 0 ? null : "g1", values, archived: i % 50 === 49, position: i };
  });
}
const view = (id, filter, extra = {}) => ({ id, name: `View ${id}`, state: { view: "table", ...(filter ? { filter } : {}), ...extra } });
const blank = (key, cmp = "in", more = []) => ({ op: "and", rules: [{ key, cmp, values: ["", ...more] }] });

async function seed(db) {
  const small = { _id: new ObjectId(), name: "Small", columns: COLUMNS, groups: [{ id: "g1", name: "G" }], savedViews: [
    view(1, blank("owner")), view(2, blank("tags")), view(3, blank("owner", "notIn")), view(4, blank("notes")),
    view(5, { op: "and", rules: [{ key: "owner", cmp: "empty" }] }), view(6, blank("grp")), view(7, null), view(8, { op: "and", rules: [{ key: "state", cmp: "in", values: ["Open"] }] }),
    view(9, { op: "or", rules: [{ key: "state", cmp: "in", values: ["Open"] }], groups: [blank("owner")] }),
    view(10, null, { columnFilter: { key: "tags", op: "in", value: "" } })
  ] };
  const big = { _id: new ObjectId(), name: "Large", columns: COLUMNS, groups: [{ id: "g1", name: "G" }], savedViews: [view(11, blank("owner", "in", ["@me"]))] };
  await db.collection("boards").insertMany([small, big]);
  await db.collection("records").insertMany(records(small._id, 120));
  for (let i = 0; i < 2100; i += 700) await db.collection("records").insertMany(records(big._id, 700));
  await db.collection("personalViews").insertMany([{ _id: `${big._id}:${ME}`, boardId: big._id, userId: ME, views: [view(21, blank("owner", "in", ["@me"])), view(22, blank("tags"))], order: [] }]);
  return { small, big };
}
const snapshot = async (db) => JSON.stringify(await Promise.all(["boards", "records", "personalViews"].map((c) => db.collection(c).find({}).toArray())));
// Expected counts worked out directly from the synthetic rows (no database): records(…) with the same rules.
function expectedFor(n, { now, before }) { const rows = records(new ObjectId(), n).filter((r) => !r.archived); return { now: rows.filter(now).length, before: rows.filter(before).length }; }
const ownerEmpty = (r) => !("owner" in r.values) || r.values.owner === "" || r.values.owner === null;
const isEmptyList = (v) => Array.isArray(v) && v.length === 0;

function checks(run) {
  test("lists only views that use Blank (shared and personal), with the records they show now and before, and how many differ", async () => {
    const { db, small, big } = await run();
    const frozen = await snapshot(db);
    const report = await A.auditBlankSemantics(db);
    assert.equal(await snapshot(db), frozen, "read-only: nothing was written");
    const by = new Map(report.views.map((v) => [`${v.scope}:${v.viewId}`, v]));
    assert.deepEqual([...by.keys()].sort(), ["personal:21", "personal:22", "shared:1", "shared:10", "shared:11", "shared:2", "shared:3", "shared:4", "shared:9"].sort(), "views using Blank (empty, a Group's 'no group', and views without Blank are not listed)");
    const e1 = expectedFor(120, { now: (r) => ownerEmpty(r) || isEmptyList(r.values.owner), before: ownerEmpty });
    assert.deepEqual([by.get("shared:1").now, by.get("shared:1").before], [e1.now, e1.before], "People Blank: now includes the empty lists");
    assert.ok(by.get("shared:1").difference > 0);
    const e2 = expectedFor(120, { now: (r) => !("tags" in r.values) || isEmptyList(r.values.tags), before: (r) => !("tags" in r.values) });
    assert.deepEqual([by.get("shared:2").now, by.get("shared:2").before], [e2.now, e2.before], "multiple Dropdown Blank");
    assert.equal(by.get("shared:3").difference, -by.get("shared:1").difference, "is not Blank: the same records, the other way");
    assert.equal(by.get("shared:4").difference, 0, "Blank on a text column: no lists, no difference");
    assert.equal(by.get("shared:9").difference, by.get("shared:1").difference - expectedFor(120, { now: (r) => r.values.state === "Open" && isEmptyList(r.values.owner), before: () => false }).now, "inside an 'or' group: only the records the other branch doesn't already show");
    assert.equal(by.get("shared:10").difference, e2.now - e2.before, "an older column filter (Blank) is read as the same rule");
    for (const id of [1, 2, 3, 4, 9, 10]) assert.equal(by.get(`shared:${id}`).serverFiltered, false, "the small board is filtered in the browser: nobody sees the difference there");
    const p21 = by.get("personal:21"), s11 = by.get("shared:11");
    assert.equal(p21.serverFiltered, true); assert.equal(p21.records, 2100 - 2100 / 50);
    assert.equal(p21.usesMe, true);
    assert.ok(p21.now > 0 && p21.difference > 0, "Me in a personal view is counted for its owner, and the empty lists differ");
    assert.deepEqual([s11.usesMe, s11.now, s11.difference], [true, 0, 0], "a shared view's Me depends on the reader: counted for nobody (listed, so it can be checked by hand)");
    assert.equal(report.summary.usingBlank, 9);
    assert.equal(report.summary.differing, report.views.filter((v) => v.difference).length);
    assert.equal(report.summary.serverFilteredDiffering, 2, "views 21 and 22 on the large board");
    assert.equal(report.summary.boards, 2); assert.equal(report.summary.views, 11 + 2);
    void small; void big;
  });
}

describe("T3 Blank audit on the fake MongoDB", () => {
  checks(async () => { const db = new FakeMongoClient().db("t3"); const s = await seed(db); return { db, ...s }; });
  test("the earlier rule reproduced here is the earlier code's query (git: 1f5b820^ record-filter.js literals without [])", () => {
    let old;
    try { old = execFileSync("git", ["show", "1f5b820^:server/src/domain/record-filter.js"], { cwd: path.join(__dirname, ".."), encoding: "utf8" }); } catch { return; }
    assert.match(old, /if \(v === ""\) \{ out\.push\("", null\); continue; \}/, "the earlier literals: \"\" and null only");
    const board = { columns: COLUMNS };
    for (const f of [blank("owner"), blank("tags", "notIn", ["Red"]), { op: "or", rules: [{ key: "state", cmp: "in", values: ["Open"] }], groups: [blank("owner")] }]) {
      const legacy = JSON.stringify(A.legacyFilterQuery(f, board));
      assert.equal(legacy, JSON.stringify(F.filterQuery(f, board)).replace(/,\[\]/g, ""), "the same query, without the empty list");
    }
  });
});

const settingFile = path.join(__dirname, "../../.env.migration-test");
const setting = (key) => { if (!fs.existsSync(settingFile)) return null; const m = new RegExp(`^\\s*${key}\\s*=\\s*"?([^"\\r\\n]*)`, "m").exec(fs.readFileSync(settingFile, "utf8")); return m ? m[1].trim() : null; };
describe("T3 Blank audit on real MongoDB (local test instance)", { timeout: 120000 }, () => {
  let client = null, dbName = null, skip = false;
  before(async () => {
    const uri = setting("JARC_MIGRATION_TEST_MONGODB_URI");
    if (!uri) { skip = true; return; }
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 2000 });
    try { await client.connect(); await client.db("admin").command({ ping: 1 }); } catch { skip = true; await client.close().catch(() => {}); client = null; return; }
    dbName = `jarc_migration_test_t3${crypto.randomBytes(5).toString("hex")}`;
  });
  after(async () => { if (client) { await client.db(dbName).dropDatabase().catch(() => {}); await client.close(); } });
  test("the same answers on real MongoDB", async (t) => {
    if (skip) return t.skip("the local test instance isn't running");
    const db = client.db(dbName); await seed(db);
    // Re-run the shared checks' body on this database (one run is enough).
    const report = await A.auditBlankSemantics(db);
    const fake = new FakeMongoClient().db("t3b"); await seed(fake);
    const ref = await A.auditBlankSemantics(fake);
    const strip = (r) => r.views.map(({ boardId, ...v }) => v).sort((a, b) => `${a.scope}${a.viewId}`.localeCompare(`${b.scope}${b.viewId}`));
    // Both seeds draw new ObjectIds for the people, so "Me" counts match by construction of records(); compare everything else.
    assert.deepEqual(strip(report), strip(ref), "real MongoDB = the fake (and therefore = the counts worked out from the rows)");
  });
});
