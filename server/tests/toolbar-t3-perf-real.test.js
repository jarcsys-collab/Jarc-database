// T3 server-side costs on REAL MongoDB (the verified local test instance from .env.migration-test; skipped when it isn't running):
// the first page of records (100) sorted by one level and by pinned + four levels (the T3 maximum), unfiltered and with a filter,
// and the count of records, on synthetic boards of 2,000 and 18,000 records of realistic size (~2.5 KB). Medians of 3 runs are
// printed (10-T3-IMPLEMENTATION-NOTES.md); the order of the four-level page is checked against a sort in Node. Its own throw-away
// database, dropped afterwards. Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const { ObjectId, MongoClient } = require("mongodb");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase } = require("../src/db/bootstrap");
const { createDataLayer } = require("../src/data-layer");
const { MemoryFileStore } = require("../src/files/file-store");

const quiet = { log() {}, warn() {}, error() {} };
const actor = Object.freeze({ userId: new ObjectId(), kind: "entra", displayName: "Tester" });
const settingFile = path.join(__dirname, "../../.env.migration-test");
const setting = (key) => { if (!fs.existsSync(settingFile)) return null; const m = new RegExp(`^\\s*${key}\\s*=\\s*"?([^"\\r\\n]*)`, "m").exec(fs.readFileSync(settingFile, "utf8")); return m ? m[1].trim() : null; };
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "state", label: "State", type: "status", options: ["Open", "Done", "Waiting"] }, { key: "prio", label: "Priority", type: "priority" },
  { key: "qty", label: "Qty", type: "number" }, { key: "notes", label: "Notes", type: "text" }];
const values = (i, pad) => ({ serial: `R${String(i).padStart(6, "0")}`, state: ["Open", "Done", "Waiting"][i % 3], prio: ["High", "Low", "Medium"][(i >> 1) % 3], qty: (i * 7) % 50, notes: `${["north", "south"][i % 2]} ${pad}` });
const FOUR = [{ key: "state", dir: "asc" }, { key: "prio", dir: "desc" }, { key: "qty", dir: "asc" }, { key: "serial", dir: "desc" }];
const enc = (q) => Object.fromEntries(Object.entries(q).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]));

describe("T3 sort and count costs on real MongoDB (local test instance)", { timeout: 600000 }, () => {
  let client = null, skip = false, dbName, s, db;
  before(async () => {
    const uri = setting("JARC_MIGRATION_TEST_MONGODB_URI");
    if (!uri) { skip = true; return; }
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 2000 });
    try { await client.connect(); await client.db("admin").command({ ping: 1 }); } catch { skip = true; await client.close().catch(() => {}); client = null; return; }
    dbName = `jarc_migration_test_t3p${crypto.randomBytes(5).toString("hex")}`;
    const raw = client, connection = new MongoConnection({ uri: "mongodb://local.invalid", dbName: "jarc_database", createClient: () => ({ connect: async () => {}, close: async () => {}, startSession: (...a) => raw.startSession(...a), db: () => raw.db(dbName) }) });
    await connection.connect(); await ensureDatabase(connection.db);
    db = connection.db; s = createDataLayer({ connection, logger: quiet, fileStore: new MemoryFileStore() }).services;
  });
  after(async () => { if (client) { await client.db(dbName).dropDatabase().catch(() => {}); await client.close(); } });

  test("first page with one level and with pinned + four levels, unfiltered and filtered, and the count: 2,000 and 18,000 records", async (t) => {
    if (skip) return t.skip("the local test instance isn't running");
    const out = [], pad = "x".repeat(2300);
    for (const n of [2000, 18000]) {
      const ws = await s.workspaces.create({ name: `Perf ${n}` }, actor), board = await s.boards.create(ws._id, { name: `Perf ${n}`, columns: COLUMNS }, actor);
      for (let i = 0; i < n; i += 1000) await db.collection("records").insertMany(Array.from({ length: Math.min(1000, n - i) }, (_, j) => ({ _id: new ObjectId(), workspaceId: ws._id, boardId: board._id, groupId: null, values: values(i + j, pad), position: (i + j) * 10, archived: false, pinned: false, version: 1, createdAt: new Date(), updatedAt: new Date() })), { ordered: false });
      const time = async (fn) => { const at = process.hrtime.bigint(); const r = await fn(); return [Number(process.hrtime.bigint() - at) / 1e6, r]; };
      const med = async (fn) => { const a = []; let last; for (let i = 0; i < 3; i += 1) { const [ms, r] = await time(fn); a.push(ms); last = r; } return [Math.round(a.sort((x, y) => x - y)[1]), last]; };
      const filter = { op: "and", rules: [{ key: "notes", cmp: "contains", values: ["north"] }] };
      const one = [{ key: "pinned", dir: "desc" }, { key: "state", dir: "asc" }], four = [{ key: "pinned", dir: "desc" }, ...FOUR];
      const [oneMs] = await med(() => s.records.list(board._id, enc({ orderBy: one, limit: "100" }), {}));
      const [fourMs, page] = await med(() => s.records.list(board._id, enc({ orderBy: four, limit: "100" }), {}));
      const [fourFilteredMs] = await med(() => s.records.list(board._id, enc({ orderBy: four, filter, limit: "100" }), {}));
      const [countMs, count] = await med(() => s.records.count(board._id, enc({ filter }), {}));
      // The page is in four-level order (server collation: numeric strings; numbers as numbers).
      const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
      const expected = Array.from({ length: n }, (_, i) => values(i, "")).sort((a, b) => { for (const l of FOUR) { const c = typeof a[l.key] === "number" ? a[l.key] - b[l.key] : collator.compare(a[l.key], b[l.key]); if (c) return l.dir === "desc" ? -c : c; } return 0; }).slice(0, 100).map((v) => v.serial);
      assert.deepEqual(page.items.map((r) => r.values.serial), expected, `${n}: the first page in four-level order`);
      assert.equal(count.total, n / 2);
      out.push({ records: n, oneLevelMs: oneMs, fourLevelsMs: fourMs, fourLevelsFilteredMs: fourFilteredMs, countFilteredMs: countMs });
    }
    console.log(`T3 sort measurements (real MongoDB): ${JSON.stringify(out)}`);
    const big = out.find((o) => o.records === 18000);
    assert.ok(big.fourLevelsMs < 5000, `18k four levels under the 10 s list limit with room: ${big.fourLevelsMs} ms`);
  });
});
