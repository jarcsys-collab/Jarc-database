// G4 O9 coverage on a REAL MongoDB (the isolated local test instance, loopback only; a throwaway database per run, dropped
// at the end; synthetic data). For EVERY operation that can change a converting column's effective data, through the real
// HTTP routes (Microsoft Entra sign-in in test mode, a fresh JARC administrator) or the production service where no route
// exists: take a conversion preview → perform the operation → start with the preview's token. The start must be refused
// 409 PREVIEW_STALE when the column's data or definition changed, and must start (202) when it didn't; started jobs are run
// to the end and the converted column checked. An oracle compares the column's cells before and after each operation.
//
// Decisions encoded here (spec 18 §1.1 / 19): deleting records (single, batch, a record moved OUT to another board, board
// purge) never makes a preview stale — a deletion can only remove values the preview already allowed, so the conversion
// stays exactly as previewed minus those rows (the job's counts reflect the rows that still exist). Archived records are in
// the conversion's scope (the engine scans by board), so archive / unarchive / group moves change nothing. Display-only
// changes (label, width, visibility, G3 columnSettings) and new rows without a value never stale. A write sequence that
// ends where it started (edit + undo) is counted conservatively: stale.
// Skipped when the local instance isn't running. Never reads server/.env.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto"), fs = require("fs"), net = require("net"), path = require("path");
const { MongoClient, ObjectId } = require("mongodb");
const { startEntraApp, SessionClient, validState } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { ensureConversionCollections, CONVERSION_COLLECTIONS: CC } = require("../src/conversion/collections");

const ENV_FILE = path.resolve(__dirname, "..", "..", ".env.migration-test");
function localUri() {
  if (!fs.existsSync(ENV_FILE)) return null;
  const match = /^\s*JARC_MIGRATION_TEST_MONGODB_URI\s*=\s*(\S+)/m.exec(fs.readFileSync(ENV_FILE, "utf8"));
  return match ? match[1] : null;
}
const portOpen = () => new Promise((resolve) => { const s = net.connect({ host: "127.0.0.1", port: 27027 }); s.once("connect", () => { s.end(); resolve(true); }); s.once("error", () => resolve(false)); setTimeout(() => { s.destroy(); resolve(false); }, 1000); });
// The test user may not dropDatabase: drop every collection (an empty database disappears).
const dropAll = async (client, name) => { if (!client) return; const d = client.db(name); for (const x of await d.listCollections({}, { nameOnly: true }).toArray().catch(() => [])) await d.collection(x.name).drop().catch(() => {}); };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const LETTERS = ["a", "b", "c"];
const COLUMNS = [
  { key: "serial", label: "Item", type: "text", required: true },
  { key: "note", label: "Note", type: "text" },
  { key: "kind", label: "Kind", type: "dropdown", options: [...LETTERS] },
  { key: "qty", label: "Qty", type: "text" }
];
const MULTI = { type: "dropdown", multiple: true };

describe("O9 coverage: every operation that changes a converting column's data makes its preview stale (real MongoDB)", { concurrency: false }, async () => {
  const uri = localUri();
  if (!uri || !(await portOpen())) { test("local test instance not running (scripts/migration-test-db.js start)", { skip: true }, () => {}); return; }
  assert.match(uri, /^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//);
  const dbName = `jarc_migration_test_o9c${crypto.randomBytes(5).toString("hex")}`;
  let client, app, c, db, svc, ws, actor;
  const call = async (method, p, body) => c.request(method, `/api/v1${p}`, body);

  before(async () => {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    const scoped = { connect: async () => {}, close: async () => {}, db: () => client.db(dbName), startSession: (...a) => client.startSession(...a) };
    const issuer = await createTokenIssuer();
    app = await startEntraApp({ issuer, fake: scoped });
    db = app.db;
    assert.equal(db.databaseName, dbName);
    await ensureConversionCollections(db);
    svc = app.dataLayer.services.conversions;
    svc.switch = () => true; svc.ready = null;
    svc.engine.options = { ...svc.engine.options, allowShortGrace: true, graceMs: 50, pauseMs: 0, idlePauseMs: 0, opsPerSecond: 1e6 };
    svc.engine.sleep = (ms) => pause(Math.min(ms, 20));
    c = new SessionClient(app.url, app.entra.appOrigin);
    const admin = issuer.person("Coverage Admin", { admin: true });
    assert.equal((await c.signIn(admin)).status, 201);
    ws = (await call("POST", "/workspaces", { name: "O9 coverage (synthetic)" })).body.workspace;
    const user = await db.collection("users").findOne({});
    actor = { userId: user._id, displayName: user.displayName || "Coverage Admin", kind: "entra" };
  });
  after(async () => { svc?.stopWorker(); await app?.close(); await dropAll(client, dbName); await client?.close(); });

  async function newBoard({ n = 12, columns = COLUMNS, values = (i) => ({ serial: `Synthetic ${i}`, kind: i % 4 === 3 ? "" : LETTERS[i % 3], qty: String(i) }) } = {}) {
    const b = (await call("POST", `/workspaces/${ws.id}/boards`, { name: "Coverage board", columns })).body.board;
    assert.ok(b, "board created");
    if (n) assert.equal((await call("POST", `/boards/${b.id}/records/batch`, { records: Array.from({ length: n }, (_, i) => ({ values: values(i) })) })).status, 201);
    return b;
  }
  const boardOf = async (b) => (await call("GET", `/boards/${b.id}`)).body.board;
  const rows = (b) => db.collection("records").find({ boardId: new ObjectId(b.id) }).sort({ _id: 1 }).toArray();
  // The column's data: id → value of every cell that has one (what a conversion converts).
  const cells = async (b, key) => new Map((await rows(b)).filter((r) => r.values?.[key] !== undefined && r.values[key] !== "" && !(Array.isArray(r.values[key]) && !r.values[key].length)).map((r) => [String(r._id), JSON.stringify(r.values[key])]));
  // Changed = a cell was added or its value changed (deletions only remove previewed values: by design not a change).
  const changedBetween = (a, z) => [...z].some(([id, v]) => a.get(id) !== v);
  const preview = async (b, key = "kind", target = MULTI) => { const r = await call("POST", `/boards/${b.id}/columns/${key}/conversions/preview`, target); assert.equal(r.status, 200, r.text); assert.equal(r.body.preview.allowed, true, r.text); return r.body.preview.previewToken; };
  const start = (b, token, key = "kind", target = MULTI) => call("POST", `/boards/${b.id}/columns/${key}/conversions`, { ...target, previewToken: token, confirmApiImpact: true });
  async function runToEnd(id) { for (let i = 0; i < 300; i += 1) { await svc.tick(); const j = await db.collection(CC.jobs).findOne({ _id: new ObjectId(id) }); if (!j.active) return j; await pause(20); } throw new Error("job did not finish"); }

  // One case: a fresh board, preview, the operation, start. expect: "stale" | "start" | <status code>.
  async function check(name, op, expect, { key = "kind", target = MULTI, board = {}, oracle = true } = {}) {
    const b = await newBoard(board);
    const token = await preview(b, key, target);
    const before = await cells(b, key);
    const ctx = { b, records: await rows(b), key };
    await op(ctx);
    const afterCells = await cells(b, key).catch(() => new Map());
    const r = await start(b, token, key, target);
    if (expect === "stale") {
      assert.equal(r.status, 409, `${name}: expected PREVIEW_STALE, got ${r.status} ${r.text}`);
      assert.equal(r.body.error.code, "PREVIEW_STALE", name);
      assert.equal(await db.collection(CC.jobs).countDocuments({ boardId: new ObjectId(b.id) }), 0, `${name}: no job`);
      if (oracle) assert.equal(changedBetween(before, afterCells) || ctx.definitionChanged === true, true, `${name}: the oracle agrees the column changed`);
    } else if (expect === "start") {
      assert.equal(r.status, 202, `${name}: expected the start to succeed, got ${r.status} ${r.text}`);
      if (oracle) assert.equal(changedBetween(before, afterCells), false, `${name}: the oracle agrees nothing changed`);
      const end = await runToEnd(r.body.conversion.id);
      assert.equal(end.state, "done", `${name}: ${JSON.stringify(end.reasons)}`);
      for (const x of await rows(b)) assert.ok(x.values[key] === undefined || (target.multiple ? Array.isArray(x.values[key]) : true), `${name}: converted`);
      return { b, job: end };
    } else assert.equal(r.status, expect, `${name}: ${r.text}`);
    return { b, r };
  }
  const patch = (rec, body) => call("PATCH", `/records/${rec._id}`, { expectedVersion: rec.version, ...body });

  // ---- record writes
  test("cell edit of the column → stale; the same value again → starts; another column / the Item name → starts", async () => {
    await check("edit", async ({ records }) => assert.equal((await patch(records[0], { values: { kind: "c" === records[0].values.kind ? "a" : "c" } })).status, 200), "stale");
    await check("same value", async ({ records }) => assert.equal((await patch(records[0], { values: { kind: records[0].values.kind } })).status, 200), "start");
    await check("other column", async ({ records }) => assert.equal((await patch(records[0], { values: { note: "other" } })).status, 200), "start");
    await check("item rename", async ({ records }) => assert.equal((await patch(records[0], { values: { serial: "Renamed" } })).status, 200), "start");
  });

  test("undo of a cell edit (client undo = the old value written back) → stale (counted conservatively)", async () => {
    await check("edit + undo", async ({ records }) => {
      const r = records[0];
      const e = await patch(r, { values: { kind: r.values.kind === "a" ? "b" : "a" } }); assert.equal(e.status, 200);
      assert.equal((await call("PATCH", `/records/${r._id}`, { expectedVersion: e.body.record.version, values: { kind: r.values.kind } })).status, 200);
    }, "stale", { oracle: false });
  });

  test("batch update naming the column → stale; a batch of other columns or identical values → starts", async () => {
    const batch = (records, values) => call("PATCH", `/boards/${records[0].boardId}/records`, { items: records.slice(0, 5).map((r) => ({ id: String(r._id), expectedVersion: r.version, values: values(r) })) });
    await check("batch kind", async ({ records }) => assert.equal((await batch(records, () => ({ kind: "b" }))).status, 200), "stale");
    await check("batch note", async ({ records }) => assert.equal((await batch(records, () => ({ note: "bulk" }))).status, 200), "start");
    await check("batch same", async ({ records }) => assert.equal((await batch(records, (r) => ({ kind: r.values.kind }))).status, 200), "start");
  });

  test("creates: with a value → stale; without it (no default) → starts; default applied on create → stale; quick create", async () => {
    await check("create with value", async ({ b }) => assert.equal((await call("POST", `/boards/${b.id}/records`, { values: { serial: "New", kind: "a" } })).status, 201), "stale");
    await check("create without value", async ({ b }) => assert.equal((await call("POST", `/boards/${b.id}/records`, { values: { serial: "New" } })).status, 201), "start");
    const defaulted = COLUMNS.map((x) => (x.key === "kind" ? { ...x, defaultValue: "b" } : x));
    await check("quick create, column default", async ({ b }) => assert.equal((await call("POST", `/boards/${b.id}/records`, { values: { serial: "Quick" } })).status, 201), "stale", { board: { columns: defaulted } });
    await check("batch create (paste / CSV in the browser)", async ({ b }) => assert.equal((await call("POST", `/boards/${b.id}/records/batch`, { records: [{ values: { serial: "P1", kind: "c" } }, { values: { serial: "P2" } }] })).status, 201), "stale");
    await check("duplicate record (a copy of its values)", async ({ b, records }) => assert.equal((await call("POST", `/boards/${b.id}/records`, { values: { serial: "Copy", kind: records[0].values.kind } })).status, 201), "stale");
  });

  test("concurrent record creation: 12 parallel creates with values → stale; 12 without → starts", async () => {
    await check("parallel with", async ({ b }) => { const r = await Promise.all(Array.from({ length: 12 }, (_, i) => call("POST", `/boards/${b.id}/records`, { values: { serial: `Par ${i}`, kind: LETTERS[i % 3] } }))); assert.ok(r.every((x) => x.status === 201)); }, "stale");
    await check("parallel without", async ({ b }) => { const r = await Promise.all(Array.from({ length: 12 }, (_, i) => call("POST", `/boards/${b.id}/records`, { values: { serial: `Par ${i}` } }))); assert.ok(r.every((x) => x.status === 201)); }, "start");
  });

  test("deletions (single, batch, record moved OUT, group delete) and archive / unarchive / group moves → start; conversion exact", async () => {
    const del = await check("delete one holding a value", async ({ records }) => assert.equal((await call("DELETE", `/records/${records[0]._id}?expectedVersion=${records[0].version}`)).status, 200), "start");
    assert.equal(del.job.counts.total, 11, "the job converted the rows that still exist");
    await check("batch delete", async ({ b, records }) => assert.equal((await call("POST", `/boards/${b.id}/records/delete`, { records: records.slice(0, 4).map((r) => ({ id: String(r._id), expectedVersion: r.version })) })).status, 200), "start");
    await check("archive + unarchive", async ({ records }) => {
      const a = await patch(records[1], { archived: true }); assert.equal(a.status, 200);
      assert.equal((await call("PATCH", `/records/${records[1]._id}`, { expectedVersion: a.body.record.version, archived: false })).status, 200);
      assert.equal((await patch(records[2], { archived: true })).status, 200, "and one stays archived (still converted: the scope is the whole board)");
    }, "start");
    const archivedDone = await check("archived records are converted", async ({ records }) => assert.equal((await patch(records[0], { archived: true })).status, 200), "start");
    const archived = (await rows(archivedDone.b)).find((r) => r.archived);
    assert.ok(Array.isArray(archived.values.kind), "an archived record's cell is converted too");
    await check("move to another group", async ({ b, records }) => {
      const groups = (await boardOf(b)).groups;
      const next = (await call("PATCH", `/boards/${b.id}`, { expectedVersion: (await boardOf(b)).version, groups: [...groups.map((g) => ({ id: g.id, name: g.name })), { id: "grp_second0", name: "Second" }] }));
      assert.equal(next.status, 200, next.text);
      assert.equal((await patch(records[0], { groupId: "grp_second0" })).status, 200);
    }, "start");
  });

  test("record moved between boards: OUT of the converting board → start; INTO it (with a value) → stale", async () => {
    await check("move out (copy to another board, delete here)", async ({ records }) => {
      const other = await newBoard({ n: 0 });
      assert.equal((await call("POST", `/boards/${other.id}/records`, { values: { serial: records[0].values.serial, kind: records[0].values.kind } })).status, 201);
      assert.equal((await call("DELETE", `/records/${records[0]._id}?expectedVersion=${records[0].version}`)).status, 200);
    }, "start");
    await check("move in (from another board)", async ({ b }) => {
      const other = await newBoard({ n: 1 });
      const [r] = await rows(other);
      assert.equal((await call("POST", `/boards/${b.id}/records`, { values: { serial: r.values.serial, kind: r.values.kind } })).status, 201);
      assert.equal((await call("DELETE", `/records/${r._id}?expectedVersion=${r.version}`)).status, 200);
    }, "stale");
  });

  test("undo / restore of deleted records (the browser re-creates them with their values) → stale", async () => {
    await check("restore", async ({ b, records }) => {
      const r = records[0];
      assert.equal((await call("DELETE", `/records/${r._id}?expectedVersion=${r.version}`)).status, 200);
      assert.equal((await call("POST", `/boards/${b.id}/records/batch`, { records: [{ values: r.values, groupId: r.groupId }] })).status, 201);
    }, "stale");
  });

  // ---- forms (native forms and SuperForms both submit through FormService.submit → RecordService create / update)
  test("form submissions: create with an answer → stale; without → starts; an update-mode form changing the cell → stale", async () => {
    const form = async (b, fields, mode = "create") => { const r = await call("POST", `/boards/${b.id}/forms`, { name: `F ${mode}`, status: "published", mode, fields }); assert.equal(r.status, 201, r.text); return r.body.form; };
    const submit = (f, values, extra = {}) => call("POST", `/forms/${f.id}/submit`, { submissionKey: crypto.randomUUID(), values, ...extra });
    await check("form answer", async ({ b }) => assert.equal((await submit(await form(b, [{ key: "serial" }, { key: "kind" }]), { serial: "Form", kind: "b" })).status, 201), "stale");
    await check("form without the column", async ({ b }) => assert.equal((await submit(await form(b, [{ key: "serial" }, { key: "note" }]), { serial: "Form", note: "n" })).status, 201), "start");
    await check("update-mode form", async ({ b, records }) => {
      const f = await form(b, [{ key: "kind" }], "update");
      const r = await submit(f, { kind: records[0].values.kind === "a" ? "b" : "a" }, { recordId: String(records[0]._id), expectedVersion: records[0].version });
      assert.equal(r.status, 201, r.text);
    }, "stale");
  });

  // ---- imports
  test("spreadsheet import into the board (import job worker) naming the column → stale; a legacy import (new workspaces) → starts", async () => {
    const jobs = app.dataLayer.services.importJobs;
    const importInto = async (b, csv, mapping) => {
      const doc = await db.collection("boards").findOne({ _id: new ObjectId(b.id) });
      let job = await jobs.upload(doc, Buffer.from(csv), { name: `i-${crypto.randomBytes(3).toString("hex")}.csv` }, actor);
      job = await jobs.configure(job, doc, { mapping });
      await jobs.start(job, doc, {}, actor);
      jobs.wake?.();
      for (let i = 0; i < 400; i += 1) { const j = await db.collection("importJobs").findOne({ _id: job._id }); if (!["queued", "running"].includes(j.status)) { assert.equal(j.status, "done", JSON.stringify(j.lastError)); return; } await pause(25); }
      throw new Error("import did not finish");
    };
    await check("import job with the column", async ({ b }) => importInto(b, `Item,Kind\nImported ${crypto.randomUUID()},a\nImported 2,c\n`, { serial: 0, kind: 1 }), "stale");
    await check("import job without the column (no default)", async ({ b }) => importInto(b, `Item,Note\nImported ${crypto.randomUUID()},x\n`, { serial: 0, note: 1 }), "start");
    await check("legacy state import (creates new workspaces only)", async () => {
      const r = await call("POST", "/imports", validState({ workspaces: [{ id: `w${crypto.randomBytes(3).toString("hex")}`, name: "Legacy", boards: [{ id: `b${crypto.randomBytes(3).toString("hex")}`, name: "Legacy board", columns: [{ key: "serial", label: "Item", type: "text" }], records: [{ id: 1, serial: "Legacy row" }] }] }] }));
      assert.equal(r.status, 201, r.text);
    }, "start");
  });

  test("monday.com sync writing the column → stale (synced boards are read-only and can't be converted; the counter stays honest)", async () => {
    const { MondayIntegration } = require("../src/integrations/monday/service");
    const { mapColumns } = require("../src/integrations/monday/mapping");
    const { item, COLUMNS: MCOLS } = require("./support/mock-monday");
    const { columns, plan } = mapColumns({ columns: MCOLS, groups: [{ id: "g1" }] });
    const usable = columns.filter((x) => x.type !== "group");
    const text = usable.find((x) => x.type === "text" && x.key !== "serial");
    assert.ok(text, "the mock board maps a text column");
    const monday = new MondayIntegration({ repos: app.dataLayer.repos, connection: app.connection, config: { enabled: true, configured: true, missing: [] }, logger: { log() {}, warn() {}, error() {} } });
    await check("monday sync", async ({ b }) => {
      const doc = await db.collection("boards").findOne({ _id: new ObjectId(b.id) });
      assert.equal(await monday.upsertItems(doc, { plan, columns: doc.columns, groupIds: {}, sourceId: "111" }, [item(7)]), 1);
    }, "stale", { key: text.key, target: { type: "dropdown", multiple: false }, board: { columns: usable, n: 2, values: (i) => ({ serial: `M ${i}`, [text.key]: "x" }) }, oracle: false });
  });

  // ---- column-level changes
  test("options rename (rewrites values) → stale; merge → stale; a new option (definition) → stale; required on → stale", async () => {
    const options = (b, items) => call("PUT", `/boards/${b.id}/columns/kind/options`, { expectedVersion: b.version, items });
    await check("rename an option", async (ctx) => { const b = await boardOf(ctx.b); assert.equal((await options(b, [{ from: "a", to: "A" }, { from: "b", to: "b" }, { from: "c", to: "c" }])).status, 200); }, "stale");
    await check("merge two options", async (ctx) => { const b = await boardOf(ctx.b); assert.equal((await options(b, [{ from: "a", to: "b" }, { from: "b", to: "b" }, { from: "c", to: "c" }])).status, 200); }, "stale");
    await check("add an option", async (ctx) => { ctx.definitionChanged = true; const b = await boardOf(ctx.b); assert.equal((await options(b, [{ from: "a", to: "a" }, { from: "b", to: "b" }, { from: "c", to: "c" }, { from: null, to: "d" }])).status, 200); }, "stale", { oracle: false });
    await check("required switched on", async (ctx) => { ctx.definitionChanged = true; const b = await boardOf(ctx.b); const r = await call("PATCH", `/boards/${b.id}`, { expectedVersion: b.version, columns: b.columns.map((x) => (x.key === "kind" ? { ...x, required: true } : x)) }); assert.equal(r.status, 200, r.text); }, "stale", { oracle: false });
  });

  test("delete the column → start 404; duplicate it → starts; delete the board → 404; move the board → starts", async () => {
    await check("delete column", async (ctx) => { const b = await boardOf(ctx.b); assert.equal((await call("DELETE", `/boards/${b.id}/columns/kind?expectedVersion=${b.version}`)).status, 200); }, 404, { oracle: false });
    await check("duplicate column", async (ctx) => { const b = await boardOf(ctx.b); const r = await call("POST", `/boards/${b.id}/columns`, { expectedVersion: b.version, column: { key: "kind_copy", label: "Kind copy", type: "dropdown", options: [...LETTERS] }, copyFrom: "kind" }); assert.equal(r.status, 201, r.text); }, "start");
    await check("delete board (records purged)", async (ctx) => { const b = await boardOf(ctx.b); assert.equal((await call("DELETE", `/boards/${b.id}?expectedVersion=${b.version}`)).status, 200); }, 404, { oracle: false });
    await check("move board to another workspace", async (ctx) => {
      const other = (await call("POST", "/workspaces", { name: "Other (synthetic)" })).body.workspace;
      const b = await boardOf(ctx.b);
      const r = await call("POST", `/boards/${b.id}/move`, { expectedVersion: b.version, workspaceId: other.id });
      assert.equal(r.status, 200, r.text);
    }, "start");
  });

  test("display-only changes: label, width, visibility, G3 column settings → start (never stale)", async () => {
    await check("label / width / hidden", async (ctx) => {
      const b = await boardOf(ctx.b);
      const r = await call("PATCH", `/boards/${b.id}`, { expectedVersion: b.version, columns: b.columns.map((x) => (x.key === "kind" ? { ...x, label: "Kind (renamed)", width: 222, visible: false } : x)) });
      assert.equal(r.status, 200, r.text);
    }, "start");
    await check("G3 settings on the converting column", async (ctx) => {
      const b = await boardOf(ctx.b);
      const r = await call("PATCH", `/boards/${b.id}`, { expectedVersion: b.version, columns: b.columns.map((x) => (x.key === "qty" ? { ...x, settings: { wrap: true } } : x)) });
      assert.equal(r.status, 200, r.text);
      assert.ok((await db.collection("boards").findOne({ _id: new ObjectId(b.id) })).columnSettings, "stored in columnSettings");
    }, "start", { key: "qty", target: { type: "number", multiple: false } });
  });
});
