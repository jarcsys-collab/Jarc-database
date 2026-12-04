// G4 conversion health in System Health (fake MongoDB, synthetic data): the administrator's view lists active conversions
// (board, column key, state, progress), paused / failed counts, locked columns, the last recovery, retained backups and
// their storage, and the switch; System Health viewers get counts only (no board, column or job identifiers); never a cell
// value or backup content. The page renders it with the existing System Health facts list.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");
const { ObjectId } = require("mongodb");
const { startMongoApp, api } = require("./helpers");
const { ensureConversionCollections, CONVERSION_COLLECTIONS: CC } = require("../src/conversion/collections");
const { viewerView } = require("../src/routes/system-health");

describe("conversion health (System Health)", () => {
  let app, svc, b;
  const call = (method, p, body) => api(app.url, method, `/api/v1${p}`, body);
  before(async () => {
    app = await startMongoApp();
    svc = app.dataLayer.services.conversions;
    await ensureConversionCollections(app.db);
    svc.switch = () => true;
    svc.engine.options = { ...svc.engine.options, graceMs: 0, pauseMs: 0, idlePauseMs: 0 };
    svc.engine.sleep = async () => {};
    const ws = (await call("POST", "/workspaces", { name: "Health" })).body.workspace;
    b = (await call("POST", `/workspaces/${ws.id}/boards`, { name: "Health board", columns: [{ key: "serial", label: "Item", type: "text", required: true }, { key: "kind", label: "Kind", type: "dropdown", options: ["a", "b"] }] })).body.board;
    await call("POST", `/boards/${b.id}/records/batch`, { records: Array.from({ length: 8 }, (_, i) => ({ values: { serial: `Secret value ${i}`, kind: i % 2 ? "a" : "b" } })) });
  });
  after(async () => { svc.stopWorker(); await app.close(); });

  test("administrator view: active job, locked column, recovery, backups (counts from job documents), switch; no values", async () => {
    const p = (await call("POST", `/boards/${b.id}/columns/kind/conversions/preview`, { type: "dropdown", multiple: true })).body.preview;
    const started = (await call("POST", `/boards/${b.id}/columns/kind/conversions`, { type: "dropdown", multiple: true, previewToken: p.previewToken })).body.conversion;
    await svc.engine.recover(); svc.recovery = { at: new Date(), ok: true, repaired: 0, released: 0, error: null };
    const h = (await call("GET", "/admin/system-health")).body;
    const c = h.jobs.conversions;
    assert.equal(c.enabled, true); assert.equal(c.counts.active, 1); assert.equal(c.counts.lockedColumns, 1); assert.equal(c.counts.paused, 0);
    assert.equal(c.active[0].id, started.id); assert.equal(c.active[0].boardName, "Health board"); assert.equal(c.active[0].columnKey, "kind"); assert.equal(c.active[0].to, "dropdown_multiple");
    assert.equal(c.recovery.ok, true); assert.ok(c.backups.documents === null || typeof c.backups.documents === "number", "estimatedDocumentCount (null on the in-memory fake; a number on MongoDB)");
    assert.ok(!JSON.stringify(c).includes("Secret value"), "no cell value");
    await svc.tick();
    const done = (await call("GET", "/admin/system-health")).body.jobs.conversions;
    assert.equal(done.counts.active, 0); assert.equal(done.backups.heldWithoutExpiry, 0, "a done job's backups have their expiry");
    // A paused job and a held (cancelled with conflicts) job.
    await app.db.collection(CC.jobs).insertOne({ _id: new ObjectId(), schemaVersion: 1, kind: "convert", workspaceId: new ObjectId(), boardId: new ObjectId(), columnKey: "k", active: true, state: "paused", from: {}, target: { type: "text", multiple: false }, cursor: { lastId: null, pass: 0 }, counts: { changed: 7 }, createdBy: new ObjectId(), createdAt: new Date(), updatedAt: new Date(), lockedAt: new Date(), lastError: { code: "SWITCHED_OFF", at: new Date() } });
    await app.db.collection(CC.jobs).insertOne({ _id: new ObjectId(), schemaVersion: 1, kind: "convert", workspaceId: new ObjectId(), boardId: new ObjectId(), columnKey: "k", state: "cancelled", from: {}, target: { type: "text", multiple: false }, cursor: { lastId: null, pass: 0 }, counts: { changed: 5, conflicts: 2 }, createdBy: new ObjectId(), createdAt: new Date(), updatedAt: new Date(), lockedAt: new Date() });
    const later = (await call("GET", "/admin/system-health")).body.jobs.conversions;
    assert.equal(later.counts.paused, 1); assert.equal(later.active[0].lastError, "SWITCHED_OFF");
    assert.equal(later.backups.heldWithoutExpiry, 12, "5 held by the conflicted cancel + 7 by the paused job");
  });

  test("viewer view: an allow-list of counts and times only", () => {
    const full = { scope: "admin", server: {}, database: {}, api: {}, integrations: { monday: {}, googleDrive: {} }, jobs: { conversions: { enabled: true, ready: true, problems: ["x"], counts: { active: 2, running: 1, paused: 1, failed: 0, lockedColumns: 2 }, active: [{ id: "0123456789abcdef01234567", boardId: "0123456789abcdef01234568", boardName: "Private board", columnKey: "secret_key" }], recovery: { at: "2026-11-27T00:00:00.000Z", ok: true, repaired: 1 }, backups: { documents: 40, heldWithoutExpiry: 3, storageBytes: 9000 } } } };
    const v = viewerView(full).jobs.conversions;
    assert.deepEqual(Object.keys(v).sort(), ["active", "backupDocuments", "backupStorageBytes", "backupsHeld", "enabled", "failed", "lockedColumns", "paused", "ready", "recoveryAt", "recoveryOk", "running"].sort());
    assert.equal(v.active, 2); assert.equal(v.backupsHeld, 3);
    assert.ok(!/Private board|secret_key|0123456789abcdef/.test(JSON.stringify(v)));
  });

  test("the page: rows in the existing facts list, escaped, admin and viewer shapes", () => {
    const code = fs.readFileSync(path.join(__dirname, "..", "..", "site", "assets", "SystemHealthPanel.js"), "utf8");
    const ctx = { window: {}, document: {}, icon: () => "", console };
    vm.createContext(ctx); vm.runInContext(`${code}\nthis.P = typeof SystemHealthPanel !== "undefined" ? SystemHealthPanel : window.SystemHealthPanel;`, ctx);
    const P = ctx.P; assert.ok(P, "SystemHealthPanel loaded");
    const self = Object.create(P.prototype);
    Object.defineProperty(self, "view", { value: { relative: () => "just now", escape: (s) => String(s).replace(/[&<>"]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]) } });
    if (typeof self.esc !== "function") self.esc = (s) => self.view.escape(s);
    const admin = self.conversionRows({ enabled: true, ready: true, counts: { active: 1, running: 0, paused: 1, failed: 0, lockedColumns: 1 }, active: [{ boardName: "<b>Board</b>", columnKey: "kind", kind: "convert", to: "number", state: "paused", percent: 40, since: "2026-11-27T00:00:00.000Z", lastError: "SWITCHED_OFF" }], recovery: { at: "2026-11-27T00:00:00.000Z", ok: true, repaired: 1 }, backups: { documents: 10, heldWithoutExpiry: 4, storageBytes: 2097152 } });
    assert.equal(admin.length, 4);
    assert.match(admin[0][1], /switched on · 0 running · 1 paused · 0 failed · 1 locked column$/); assert.equal(admin[0][2], "warn");
    assert.match(admin[1][0], /&lt;b&gt;Board&lt;\/b&gt;/); assert.match(admin[1][1], /paused 40 % · since just now · SWITCHED_OFF/);
    assert.match(admin[2][1], /^ok · just now · 1 lock repaired$/);
    assert.match(admin[3][1], /10 kept · 4 without expiry · about 2.0 MB on disk/);
    const viewer = self.conversionRows({ enabled: false, ready: true, active: 0, running: 0, paused: 0, failed: 0, lockedColumns: 0, recoveryAt: null, recoveryOk: null, backupDocuments: 0, backupsHeld: 0, backupStorageBytes: null });
    assert.equal(viewer.length, 3); assert.match(viewer[0][1], /^switched off/);
    assert.equal(self.conversionRows(null).length, 0);
    assert.deepEqual(JSON.parse(JSON.stringify(self.conversionRows({ enabled: false, dormant: true }))), [["Column conversions", "switched off", ""]], "dormant: one row");
  });
});

// The switch unset (production default): what the worker and System Health do, with and without the conversion collections.
describe("conversion worker while switched off (JARC_FEATURE_COLUMN_CONVERSION unset)", () => {
  // Counts every database call the service makes from here on (collection reads, commands, listCollections) and its log lines.
  function instrument(app, svc) {
    const calls = [], logs = [];
    const db = app.db;
    // Commands: the conversion ones only (hello = the self-check's clock, collStats on the backups); System Health's own ping is not ours.
    const realCommand = db.command.bind(db);
    db.command = (cmd, ...rest) => { if (cmd?.hello || cmd?.collStats === CC.backups) calls.push(`command:${Object.keys(cmd)[0]}`); return realCommand(cmd, ...rest); };
    const realList = db.listCollections.bind(db);
    db.listCollections = (...args) => { calls.push("listCollections"); return realList(...args); };
    for (const coll of [svc.jobs, db.collection(CC.backups)]) for (const name of ["find", "estimatedDocumentCount", "findOne", "updateOne"]) { if (typeof coll[name] !== "function") continue; const real = coll[name].bind(coll); coll[name] = (...args) => { calls.push(`${coll.collectionName || "coll"}.${name}`); return real(...args); }; }
    svc.logger = { warn: (m) => logs.push(["warn", m]), error: (m) => logs.push(["error", m]), info: (m) => logs.push(["info", m]), log: (m) => logs.push(["log", m]) };
    const realCheck = svc.selfCheck.bind(svc); svc.selfCheck = (...a) => { calls.push("selfCheck"); return realCheck(...a); };
    return { calls, logs };
  }
  const health = async (app) => (await api(app.url, "GET", "/api/v1/admin/system-health")).body;

  test("no conversion collections: dormant — no worker, no self-check, no warning; System Health shows one row with no database call", async () => {
    const app = await startMongoApp();
    const svc = app.dataLayer.services.conversions;
    try {
      assert.equal(svc.enabled(), false);
      const { calls, logs } = instrument(app, svc);
      assert.deepEqual(await svc.startWorker({ intervalMs: 20 }), { dormant: true });
      assert.deepEqual(calls, ["listCollections"], "one listCollections decides it");
      assert.equal(svc.timer, null, "no periodic tick");
      await new Promise((r) => setTimeout(r, 80));
      calls.length = 0;
      const h = await health(app);
      assert.deepEqual(h.jobs.conversions, { enabled: false, dormant: true });
      assert.deepEqual(calls, [], "no conversion database call for System Health (and nothing ran in the meantime)");
      assert.deepEqual(viewerView(h).jobs.conversions, { enabled: false, dormant: true }, "viewers: the same single fact");
      assert.deepEqual(logs, [], "no self-check warning");
      assert.equal(svc.recovery, null);
    } finally { svc.stopWorker(); await app.close(); }
  });

  test("conversion collections present (an earlier job may need recovery): the worker runs as before while off", async () => {
    const app = await startMongoApp();
    const svc = app.dataLayer.services.conversions;
    await ensureConversionCollections(app.db);
    try {
      const { calls } = instrument(app, svc);
      assert.deepEqual(await svc.startWorker({ intervalMs: 20 }), { dormant: false });
      assert.ok(svc.timer, "the worker runs");
      for (let i = 0; i < 50 && !svc.recovery; i += 1) await new Promise((r) => setTimeout(r, 10));
      assert.ok(svc.recovery?.ok, "recovery ran with the switch off");
      assert.ok(calls.includes("selfCheck"));
      const c = (await health(app)).jobs.conversions;
      assert.equal(c.enabled, false); assert.equal(c.dormant, undefined);
      assert.equal(c.counts.active, 0); assert.equal(c.recovery.ok, true);
    } finally { svc.stopWorker(); await app.close(); }
  });
});
