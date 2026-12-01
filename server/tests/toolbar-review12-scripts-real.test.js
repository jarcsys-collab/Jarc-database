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

  // Release prep (doc 13): the four checks on the real server, every command watched. Only reads go out, each find / aggregate /
  // count with maxTimeMS; nothing is written; the printed output holds counts and keys only.
  guarded("all four checks: only reads, each with maxTimeMS (command monitoring); nothing written; output without values; allowDiskUse accepted locally", async () => {
    const lib = require("../scripts/lib/read-only-check");
    const { audit } = require("../scripts/blank-semantics-audit");
    const { allowDiskUseCheck } = require("../scripts/flex-allow-disk-use-check");
    const small = { _id: new ObjectId(), publicId: 100020, name: "Secret small board", columns: [{ key: "serial", type: "text" }, { key: "who", type: "owner" }], groups: [{ id: "g1", name: "G" }],
      savedViews: [{ id: "v-blank", name: "Secret view name", state: { view: "table", filter: { op: "and", rules: [{ key: "who", cmp: "in", values: [""] }] } } }] };
    await db.collection("boards").insertOne(small);
    await db.collection("records").insertMany([{ boardId: small._id, archived: false, groupId: "g1", values: { serial: "Secret A", who: [] } }, { boardId: small._id, archived: false, groupId: "g1", values: { serial: "Secret B", who: "" } }, { boardId: small._id, archived: false, groupId: "g1", values: { serial: "Secret C", who: ["Alice Example"] } }]);
    const sizes = async () => Object.fromEntries(await Promise.all(["boards", "records", "personalViews"].map(async (c) => [c, await db.collection(c).countDocuments()])));
    const before = await sizes();
    const uri = setting("JARC_MIGRATION_TEST_MONGODB_URI"), problems = [], exits = [], commands = [];
    const { client: watched } = await lib.connect({ uri }, { onViolation: (p) => problems.push(p), exit: (c) => exits.push(c) });
    watched.on("commandStarted", (e) => commands.push({ name: e.commandName, maxTimeMS: e.command.maxTimeMS, readPreference: e.command.$readPreference?.mode ?? null }));
    try {
      const rdb = watched.db(dbName);
      const lengths = await textLengths(rdb, { minRecords: 0 });
      const people = await plainPeople(rdb);
      const blank = await audit(rdb);
      const flex = await allowDiskUseCheck(rdb, 100020);
      assert.ok(lengths.length && people.length);
      assert.deepEqual(blank.views.map((v) => [v.viewId, v.scope, v.now, v.before, v.difference]), [["v-blank", "shared", 1, 1, 0]], "Blank: production's reading kept (owner decision): no view changes");
      assert.deepEqual([flex.accepted, flex.records, flex.total, flex.distinctGroups], [true, 3, 3, 1], "the local server accepts allowDiskUse");
      assert.doesNotMatch(JSON.stringify({ lengths, people, blank, flex }), /Secret|Alice|example|sss|mmm|mongodb:/, "no values, names or connection string");
    } finally { await watched.close(); }
    assert.deepEqual(problems, []); assert.deepEqual(exits, []);
    const sent = new Set(commands.map((c) => c.name));
    assert.ok([...sent].every((n) => lib.READ_COMMANDS.includes(n)), `only reads: ${[...sent].join(", ")}`);
    const queries = commands.filter((c) => ["find", "aggregate", "count"].includes(c.name));
    assert.ok(queries.length > 5 && queries.every((c) => Number.isInteger(c.maxTimeMS) && c.maxTimeMS > 0 && c.maxTimeMS <= 15000), "every query bounded");
    assert.deepEqual(await sizes(), before, "nothing written");
  });

  // Check 5 (doc 13, pending owner approval): long values in saved views, counts and lengths only; reads only, bounded.
  guarded("long-value-views: counts views with a value over 500 characters (filter, status, person, T0 column filter), shared and personal; reads only", async () => {
    const lib = require("../scripts/lib/read-only-check");
    const { longValueViews } = require("../scripts/long-value-views");
    const v = (n, c = "v") => c.repeat(n);
    await db.collection("boards").insertOne({ _id: new ObjectId(), publicId: 100030, name: "Secret views board", columns: [], savedViews: [
      { id: "a", name: "Secret short", state: { filter: { op: "and", rules: [{ key: "x", cmp: "in", values: [v(500)] }] } } },
      { id: "b", name: "Secret nested", state: { filter: { op: "and", rules: [], groups: [{ op: "or", rules: [{ key: "x", cmp: "contains", values: ["Alice Example", v(700, "w")] }] }] } } },
      { id: "c", name: "Secret status", state: { status: v(900, "s"), personFilter: "Bob" } },
      { id: "d", name: "Secret column", state: { columnFilter: JSON.stringify({ key: "x", op: "contains", value: v(980, "c") }) } }
    ] });
    await db.collection("personalViews").insertOne({ _id: new ObjectId(), userId: new ObjectId(), boardId: new ObjectId(), views: [{ id: "p", name: "Secret personal", state: { personFilter: v(1200, "p") } }, { id: "q", state: { view: "table" } }] });
    const uri = setting("JARC_MIGRATION_TEST_MONGODB_URI"), problems = [], commands = [];
    const { client: watched } = await lib.connect({ uri }, { onViolation: (x) => problems.push(x), exit: () => problems.push("exit") });
    watched.on("commandStarted", (e) => commands.push({ name: e.commandName, maxTimeMS: e.command.maxTimeMS, projection: e.command.projection }));
    let r;
    try { r = await longValueViews(watched.db(dbName)); } finally { await watched.close(); }
    assert.deepEqual(problems, []);
    assert.deepEqual(r.viewsOver500, { shared: 3, personal: 1 }, JSON.stringify(r));
    assert.deepEqual(r.bySetting, { filter: 1, status: 1, personFilter: 1, columnFilter: 1 });
    assert.equal(r.maxLength, 1200); assert.equal(r.over1000, 2, "the 1,200-character person setting, and the T0 column filter text (its 980-character value plus key and op)"); assert.equal(r.over6000, 0);
    assert.ok(r.views.shared >= 4 && r.views.personal >= 2);
    assert.doesNotMatch(JSON.stringify(r), /Secret|Alice|Bob|vvv|"a"|"p"/, "counts and lengths only");
    const finds = commands.filter((c) => c.name === "find");
    assert.equal(finds.length, 2); assert.ok(finds.every((c) => c.maxTimeMS === 10000));
    assert.deepEqual(finds.map((c) => c.projection), [{ _id: 0, "savedViews.state": 1 }, { _id: 0, "views.state": 1 }], "never userId or boardId");
    assert.ok(commands.every((c) => lib.READ_COMMANDS.includes(c.name)));
  });

  // Check 6 (doc 13, pending owner approval): the server version only, with no data read.
  guarded("server-version: { version } only, one buildInfo command and nothing else (no data read)", async () => {
    const lib = require("../scripts/lib/read-only-check");
    const { serverVersion, CLIENT_OPTIONS } = require("../scripts/server-version");
    const commands = [], problems = [];
    const { client } = await lib.connect({ uri: setting("JARC_MIGRATION_TEST_MONGODB_URI") }, { onViolation: (x) => problems.push(x), exit: () => problems.push("exit"), clientOptions: CLIENT_OPTIONS });
    client.on("commandStarted", (e) => commands.push(e.commandName));
    let r; try { r = await serverVersion(client.db(dbName)); } finally { await client.close(); }
    assert.match(r.version, /^\d+\.\d+/); assert.deepEqual(Object.keys(r), ["version"]);
    assert.deepEqual(problems, []);
    assert.deepEqual(commands.filter((c) => !["hello", "isMaster", "ismaster", "saslStart", "saslContinue", "endSessions", "ping"].includes(c)), ["buildInfo"], "one buildInfo, no read of any collection");
  });

  guarded("the scripts as run: JSON with counts only; exit 0", () => {
    const uri = setting("JARC_MIGRATION_TEST_MONGODB_URI"), env = { ...process.env }; delete env.JARC_READ_ONLY_CHECK_URI;
    for (const [script, extra] of [["facet-text-lengths.js", ["--min", "0"]], ["people-plain-names.js", []], ["blank-semantics-audit.js", []], ["flex-allow-disk-use-check.js", ["--board", "100020"]], ["long-value-views.js", []], ["server-version.js", []]]) {
      let out;
      try { out = execFileSync(process.execPath, [path.join(__dirname, "../scripts", script), "--uri", uri, "--db", dbName, ...extra], { stdio: "pipe", env, timeout: 60000 }).toString(); }
      catch (e) { assert.fail(`${script} failed: ${String(e.stderr).split(uri).join("<uri>")}`); } // never the local URI in a report
      const body = JSON.parse(out);
      if (script === "server-version.js") assert.deepEqual(Object.keys(body), ["version"], "check 6 prints the version only"); else assert.ok(typeof body.check === "string", script);
      assert.doesNotMatch(out, /Secret|Alice|example\.com|mongodb:|127\.0\.0\.1/, `${script}: no values, names or connection string`);
    }
  });

  test("every script refuses a non-loopback MongoDB, and --production-read-only without JARC_READ_ONLY_CHECK_URI or with --uri, before connecting", () => {
    const env = { ...process.env }; delete env.JARC_READ_ONLY_CHECK_URI;
    const refusal = (script, args, e = env) => { try { execFileSync(process.execPath, [path.join(__dirname, "../scripts", script), ...args], { stdio: "pipe", env: e, timeout: 20000 }); return ""; } catch (x) { return String(x.stderr); } };
    for (const script of ["facet-text-lengths.js", "people-plain-names.js", "blank-semantics-audit.js", "flex-allow-disk-use-check.js", "long-value-views.js", "server-version.js"]) {
      const board = script.startsWith("flex") ? ["--board", "100001"] : [];
      assert.match(refusal(script, ["--uri", "mongodb+srv://cluster.example.net", "--db", "jarc_database", ...board]), /only connects to a loopback MongoDB/, script);
      assert.match(refusal(script, ["--production-read-only", "--db", "jarc_database", ...board]), /needs JARC_READ_ONLY_CHECK_URI/, script);
      const secret = "mongodb+srv://someone:pa55word@cluster.example.net/";
      const both = refusal(script, ["--production-read-only", "--uri", secret, "--db", "jarc_database", ...board], { ...env, JARC_READ_ONLY_CHECK_URI: secret });
      assert.match(both, /never from --uri/, script); assert.doesNotMatch(both, /pa55word/, `${script} never prints the connection string`);
    }
  });
});
