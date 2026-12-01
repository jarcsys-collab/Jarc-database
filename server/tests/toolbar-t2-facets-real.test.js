// T2 Quick filter counts on REAL MongoDB (the verified local test instance from .env.migration-test; skipped when it isn't running).
//   1. correctness: for every column type, each value's count equals the count of records that choosing it gives (same server
//      path as the list), with and without conditions;
//   2. measurements on synthetic boards of 18,000 and 50,000 records of realistic size (~2.5 KB): 8 columns in one request, cold
//      and warm (cache cleared, so the database does the work each time), with a filter, plus explain("executionStats") and the
//      count of records for comparison. Results are printed (T2 notes, 09-T2-IMPLEMENTATION-NOTES.md). Budget: 50k warm < 3 s.
// Each run uses its own throw-away database, dropped afterwards. Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const { ObjectId, MongoClient } = require("mongodb");
const F = require("../src/domain/record-filter");
const facetsDomain = require("../src/domain/record-facets");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase } = require("../src/db/bootstrap");
const { createDataLayer } = require("../src/data-layer");
const { MemoryFileStore } = require("../src/files/file-store");

const quiet = { log() {}, warn() {}, error() {} };
const actor = Object.freeze({ userId: new ObjectId(), kind: "entra", displayName: "Tester" });
const settingFile = path.join(__dirname, "../../.env.migration-test");
const setting = (key) => { if (!fs.existsSync(settingFile)) return null; const m = new RegExp(`^\\s*${key}\\s*=\\s*"?([^"\\r\\n]*)`, "m").exec(fs.readFileSync(settingFile, "utf8")); return m ? m[1].trim() : null; };
const COLUMNS = [
  { key: "serial", label: "Item", type: "text", required: true }, { key: "state", label: "State", type: "status", options: ["Open", "Done", "Waiting", "Review"] },
  { key: "prio", label: "Priority", type: "priority" }, { key: "tags", label: "Tags", type: "dropdown", options: ["Red", "Blue", "Green"], multiple: true },
  { key: "owner", label: "Owner", type: "owner" }, { key: "ok", label: "OK", type: "checkbox" }, { key: "due", label: "Due", type: "date" },
  { key: "qty", label: "Qty", type: "number" }, { key: "notes", label: "Notes", type: "text" }, { key: "grp", label: "Group", type: "group" }
];
const enc = (q) => Object.fromEntries(Object.entries(q).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]));
const people = Array.from({ length: 20 }, () => `user:${new ObjectId().toHexString()}`);

function recordDoc(i, { ws, board, today, pad }) {
  const values = {
    serial: `R${i}`, state: ["Open", "Done", "Waiting", "Review", ""][i % 5], prio: ["Low", "Medium", "High", ""][i % 4],
    tags: [["Red"], ["Red", "Blue"], [], ["Green"], ["Blue", "Green"], ["Red", "Red"]][i % 6], owner: i % 9 === 0 ? [] : [people[i % 20], ...(i % 4 === 0 ? [people[(i + 3) % 20]] : [])],
    due: i % 8 === 7 ? "" : F.addDays(today, (i % 61) - 30), qty: i % 10 === 0 ? "" : (i % 50) * 2, notes: `${["north", "south", "east", "west"][i % 4]} site ${i % 300} ${pad}`
  };
  if (i % 7 !== 6) values.ok = i % 3 === 0;
  return { _id: new ObjectId(), workspaceId: ws._id, boardId: board._id, groupId: i % 4 === 3 ? null : board.groups[i % 3]?.id ?? null, values, position: i * 10, archived: i % 97 === 0, pinned: false, version: 1, createdAt: new Date(), updatedAt: new Date() };
}

describe("T2 facets on real MongoDB (local test instance)", { timeout: 600000 }, () => {
  let client = null, skip = false, dbName, dl, s, db;
  before(async () => {
    const uri = setting("JARC_MIGRATION_TEST_MONGODB_URI");
    if (!uri) { skip = true; return; }
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 2000 });
    try { await client.connect(); await client.db("admin").command({ ping: 1 }); } catch { skip = true; await client.close().catch(() => {}); client = null; return; }
    dbName = `jarc_migration_test_t2${crypto.randomBytes(5).toString("hex")}`;
    const raw = client, connection = new MongoConnection({ uri: "mongodb://local.invalid", dbName: "jarc_database", createClient: () => ({ connect: async () => {}, close: async () => {}, startSession: (...a) => raw.startSession(...a), db: () => raw.db(dbName) }) });
    await connection.connect(); await ensureDatabase(connection.db);
    db = connection.db;
    dl = createDataLayer({ connection, logger: quiet, fileStore: new MemoryFileStore() }); s = dl.services;
  });
  after(async () => { if (client) { await client.db(dbName).dropDatabase().catch(() => {}); await client.close(); } });
  const guarded = (name, fn) => test(name, async (t) => { if (skip) return t.skip("the local test instance isn't running"); return fn(); });
  const makeBoard = async (name, n, { pad = "" } = {}) => {
    const ws = await s.workspaces.create({ name }, actor), board = await s.boards.create(ws._id, { name, columns: COLUMNS, groups: [{ name: "First" }, { name: "Second" }, { name: "Third" }] }, actor);
    const today = F.dayIn();
    for (let i = 0; i < n; i += 1000) await db.collection("records").insertMany(Array.from({ length: Math.min(1000, n - i) }, (_, j) => recordDoc(i + j, { ws, board, today, pad })), { ordered: false });
    return board;
  };
  const reading = { me: people[0], scope: "test" };
  const choice = (column, value) => (column.type === "checkbox" ? { key: column.key, cmp: value === "true" ? "checked" : "unchecked" } : column.type === "date" && value ? { key: column.key, cmp: "datePreset", values: [value] } : { key: column.key, cmp: "in", values: [value] });

  guarded("correctness: every value's count equals the count of records for choosing it (every type, with and without conditions)", async () => {
    const board = await makeBoard("Correct", 600);
    const keysA = ["state", "prio", "tags", "owner", "ok"], keysB = ["due", "qty", "notes", "grp"];
    for (const filter of [null, { op: "and", rules: [{ key: "state", cmp: "in", values: ["Open", ""] }, { key: "tags", cmp: "in", values: ["Red"] }, { key: "qty", cmp: "gte", values: ["10"] }] }, { op: "or", rules: [{ key: "prio", cmp: "in", values: ["High"] }, { key: "ok", cmp: "checked" }] }]) {
      for (const keys of [keysA, keysB]) {
        const res = await s.records.facets(board._id, enc({ keys: keys.join(","), filter, limit: "200" }), reading);
        assert.equal(res.total, (await s.records.count(board._id, enc({ filter }), reading)).total);
        for (const key of keys) {
          const column = COLUMNS.find((c) => c.key === key);
          const own = filter && filter.op === "and" ? { op: "and", rules: filter.rules.filter((r) => r.key !== key) } : filter;
          const base = own && own.rules?.length ? own : own?.op === "or" ? own : null;
          for (const { value, count } of res.facets[key].values) {
            const rule = choice(column, value), f2 = !base ? { op: "and", rules: [rule] } : base.op === "or" ? { op: "and", rules: [rule], groups: [base] } : { op: "and", rules: [...base.rules, rule] };
            assert.equal(count, (await s.records.count(board._id, enc({ filter: f2 }), reading)).total, `${key}=${value} ${JSON.stringify(filter)}`);
          }
        }
      }
    }
  });

  // Review 12 I1 / I2 (probes12/facet-size.probe.js): long migrated text. Before the fix, 8 text columns of 9,900-character values
  // gave 15.9 MB of JSON, and one column of 99,000-character values failed the whole request (BSONObjectTooLarge, code 10334).
  guarded("I1/I2: long text (8 columns x 9,900 characters; 1 column x 100,000) is counted, truncated to 500 characters, and stays small", async () => {
    const cols = [{ key: "serial", label: "Item", type: "text" }, ...Array.from({ length: 7 }, (_, i) => ({ key: `t${i}`, label: `T${i}`, type: "text" }))];
    const ws = await s.workspaces.create({ name: "Long" }, actor), board = await s.boards.create(ws._id, { name: "Long", columns: cols, groups: [{ name: "G" }] }, actor);
    const fill = async (n, len, keys) => {
      await db.collection("records").deleteMany({ boardId: board._id });
      for (let i = 0; i < n; i += 20) await db.collection("records").insertMany(Array.from({ length: Math.min(20, n - i) }, (_, j) => ({ _id: new ObjectId(), workspaceId: ws._id, boardId: board._id, groupId: board.groups[0].id, values: Object.fromEntries(keys.map((k) => [k, `${k}-${(i + j) % 115}-` + "x".repeat(len)])), position: i + j, archived: false, pinned: false, version: 1, createdAt: new Date(), updatedAt: new Date() })));
    };
    await fill(230, 9900, cols.map((c) => c.key));
    s.records.facetCache.clear();
    const wide = await s.records.facets(board._id, { keys: cols.map((c) => c.key).join(","), limit: "200" }, reading);
    const bytes = JSON.stringify(wide).length;
    assert.ok(bytes < 1024 * 1024, `the answer stays under 1 MB (${bytes} bytes; was 15.9 MB)`);
    for (const c of cols) {
      const f = wide.facets[c.key];
      assert.equal(f.failed, undefined);
      assert.equal(f.values.length, 115, "one entry per distinct value"); assert.ok(f.values.every((v) => v.truncated && v.value.length === 500 && v.count === 2));
      assert.equal(new Set(f.values.map((v) => v.hash)).size, 115, "each long value has its own hash (real $toHashedIndexKey)"); assert.ok(f.values.every((v) => typeof v.hash === "string" && /^-?\d+$/.test(v.hash)));
    }
    await fill(230, 100000, ["serial", "t0"]);
    s.records.facetCache.clear();
    const one = await s.records.facets(board._id, { keys: "t0,serial", limit: "21" }, reading);
    assert.equal(one.total, 230);
    for (const k of ["t0", "serial"]) { assert.equal(one.facets[k].failed, undefined, `${k} counted`); assert.equal(one.facets[k].values.length, 21); assert.equal(one.facets[k].more, true); assert.ok(one.facets[k].values.every((v) => v.truncated && v.count === 2)); }
    assert.ok(JSON.stringify(one).length < 64 * 1024);
    const found = await s.records.facets(board._id, { keys: "t0", search: "t0-7-x" }, reading);
    assert.deepEqual(found.facets.t0.values.map((v) => [v.value.slice(0, 7), v.count, v.truncated]), [["t0-7-xx", 2, true]], "search within long values");
    await db.collection("records").deleteMany({ boardId: board._id });
  });

  guarded("measurements: 18,000 and 50,000 records, 8 columns in one request (cold / warm), with a filter, explain, and the count for comparison", async () => {
    const keys = "state,prio,tags,owner,ok,due,qty,grp";
    const filter = { op: "and", rules: [{ key: "state", cmp: "in", values: ["Open", "Waiting"] }, { key: "notes", cmp: "contains", values: ["north"] }] };
    const out = [];
    for (const n of [18000, 50000]) {
      const pad = "x".repeat(2200);
      const t0 = Date.now(); const board = await makeBoard(`Bench ${n}`, n, { pad }); const seeded = Date.now() - t0;
      const time = async (fn) => { const t = process.hrtime.bigint(); const r = await fn(); return [Number(process.hrtime.bigint() - t) / 1e6, r]; };
      const run = (q) => { s.records.facetCache.clear(); return s.records.facets(board._id, enc(q), reading); };
      const [cold] = await time(() => run({ keys }));
      const warm = []; for (let i = 0; i < 3; i += 1) warm.push((await time(() => run({ keys })))[0]);
      const filtered = []; for (let i = 0; i < 3; i += 1) filtered.push((await time(() => run({ keys, filter })))[0]);
      const [cachedMs, cachedRes] = await time(() => s.records.facets(board._id, enc({ keys, filter }), reading));
      assert.equal("cached" in cachedRes, false);
      const counts = []; for (let i = 0; i < 3; i += 1) counts.push((await time(() => s.records.count(board._id, enc({ filter }), reading)))[0]);
      // explain: the whole aggregation as the service runs it.
      const columns = facetsDomain.facetKeys(keys, board), ctx = { me: reading.me, today: F.dayIn() };
      const pipeline = facetsDomain.facetPipeline(board, columns, { filter: F.filterForBoard(filter, board), also: null, searchParts: [], archived: false }, { ctx, limit: 50 });
      const [first, ...rest] = pipeline;
      const explained = await db.collection("records").aggregate([{ $match: { boardId: board._id, ...first.$match } }, ...rest], { allowDiskUse: true }).explain("executionStats");
      const stats = JSON.stringify(explained);
      const docsExamined = Number((/"totalDocsExamined":(\d+)/.exec(stats) || [])[1] || NaN), keysExamined = Number((/"totalKeysExamined":(\d+)/.exec(stats) || [])[1] || NaN), index = (/"indexName":"([^"]+)"/.exec(stats) || [])[1] || "none";
      const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
      out.push({ records: n, seededMs: seeded, coldMs: Math.round(cold), warmMedianMs: Math.round(med(warm)), filteredMedianMs: Math.round(med(filtered)), cachedMs: Math.round(cachedMs * 10) / 10, countMedianMs: Math.round(med(counts)), docsExamined, keysExamined, index });
      await db.collection("records").deleteMany({ boardId: board._id });
    }
    console.log(`T2 facet measurements: ${JSON.stringify(out)}`);
    const fifty = out.find((o) => o.records === 50000);
    assert.ok(fifty.warmMedianMs < 3000, `50k warm budget 3 s: ${fifty.warmMedianMs} ms`);
    assert.ok(out.every((o) => o.index === "board_active"), "the per-board index is used (no collection scan)");
  });
});
