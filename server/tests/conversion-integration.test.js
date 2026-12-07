// G4 column conversion engine, wired (local integration; in-memory fake MongoDB, synthetic data only):
//   - the routes: preview (full-board counts), start (previewToken), progress, cancel, resume, undo, one job per board and column;
//   - the write guard on every record write path (409 COLUMN_CONVERTING) and on schema / board operations;
//   - the kill switch (JARC_FEATURE_COLUMN_CONVERSION): off refuses new jobs, pauses running ones between batches, and keeps
//     cancel, undo, lock repair and backup retention working; on again resumes;
//   - backup retention: no expiresAt until the job ended well (failed / paused / conflicted jobs keep theirs);
//   - authorization: fresh JARC.Admin or a real WORKSPACE_ADMIN membership row; open access never qualifies.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { startMongoApp, startEntraApp, SessionClient, api } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { ensureConversionCollections, CONVERSION_COLLECTIONS: CC } = require("../src/conversion/collections");
const { loadColumnConversion } = require("../src/config");
const { isFreshSystemAdmin } = require("../src/services/conversion-service");
const { definitions, plan, apply, parseArgs } = require("../scripts/conversion-collections");
const crypto = require("crypto");

const COLUMNS = [
  { key: "serial", label: "Item", type: "text", required: true },
  { key: "note", label: "Note", type: "text" },
  { key: "kind", label: "Kind", type: "dropdown", options: ["a", "b", "c"] },
  { key: "qty", label: "Qty", type: "text" }
];
const LETTERS = ["a", "b", "c"];

// A fast engine for tests: no grace wait, no pacing, a sleep that returns at once (the switch is a mutable flag).
async function prepare(svc, db, state) {
  await ensureConversionCollections(db);
  svc.switch = () => state.on;
  svc.engine.options = { ...svc.engine.options, graceMs: 0, pauseMs: 0, idlePauseMs: 0 };
  svc.engine.sleep = async () => {};
  svc.ready = null;
}

describe("conversion routes, write guard and kill switch (development API, fake MongoDB)", () => {
  let app, ws, svc;
  const state = { on: false };
  const call = (method, path, body) => api(app.url, method, `/api/v1${path}`, body);
  const board = async (id) => (await call("GET", `/boards/${id}`)).body.board;
  async function newBoard(records = 30, cell = (i) => (i % 7 === 0 ? "" : LETTERS[i % 3])) {
    const b = (await call("POST", `/workspaces/${ws.id}/boards`, { name: "Conversion board", columns: COLUMNS })).body.board;
    const items = Array.from({ length: records }, (_, i) => ({ values: { serial: `Synthetic ${i}`, note: "", kind: cell(i), qty: String(i) } }));
    for (let i = 0; i < items.length; i += 100) assert.equal((await call("POST", `/boards/${b.id}/records/batch`, { records: items.slice(i, i + 100) })).status, 201);
    return board(b.id);
  }
  const records = async (b) => app.db.collection("records").find({ boardId: new ObjectId(b.id) }).toArray();
  async function startMulti(b, key = "kind") {
    const p = await call("POST", `/boards/${b.id}/columns/${key}/conversions/preview`, { type: "dropdown", multiple: true });
    assert.equal(p.status, 200, JSON.stringify(p.body));
    const s = await call("POST", `/boards/${b.id}/columns/${key}/conversions`, { type: "dropdown", multiple: true, expectedVersion: p.body.preview.boardVersion, previewToken: p.body.preview.previewToken });
    assert.equal(s.status, 202, JSON.stringify(s.body));
    return { preview: p.body.preview, conversion: s.body.conversion };
  }
  const jobDoc = (id) => app.db.collection(CC.jobs).findOne({ _id: new ObjectId(id) });
  const backups = (id) => app.db.collection(CC.backups).find({ jobId: new ObjectId(id) }).toArray();

  before(async () => {
    app = await startMongoApp();
    svc = app.dataLayer.services.conversions;
    await prepare(svc, app.db, state);
    ws = (await call("POST", "/workspaces", { name: "Conversions" })).body.workspace;
  });
  after(async () => { svc.stopWorker(); await app.close(); });

  test("the variable: unset, empty or false = off; true = on; anything else stops startup", () => {
    assert.deepEqual(loadColumnConversion({}), { enabled: false, boardIds: [] });
    assert.deepEqual(loadColumnConversion({ JARC_FEATURE_COLUMN_CONVERSION: "" }), { enabled: false, boardIds: [] });
    assert.deepEqual(loadColumnConversion({ JARC_FEATURE_COLUMN_CONVERSION: "false" }), { enabled: false, boardIds: [] });
    assert.deepEqual(loadColumnConversion({ JARC_FEATURE_COLUMN_CONVERSION: "true" }), { enabled: true, boardIds: [] });
    assert.throws(() => loadColumnConversion({ JARC_FEATURE_COLUMN_CONVERSION: "on" }), /must be true or false/);
  });

  test("switch off: new conversions refused (503), /features hides it, the legacy type change stays S0-A's", async () => {
    state.on = false;
    const b = await newBoard(10);
    const p = await call("POST", `/boards/${b.id}/columns/kind/conversions/preview`, { type: "dropdown", multiple: true });
    assert.equal(p.status, 503); assert.equal(p.body.error.code, "CONVERSION_DISABLED");
    const s = await call("POST", `/boards/${b.id}/columns/kind/conversions`, { type: "dropdown", multiple: true, expectedVersion: b.version, previewToken: "0".repeat(32) });
    assert.equal(s.status, 503);
    assert.equal((await call("GET", "/features")).body.features.columnConversion, undefined);
    const list = await call("GET", `/boards/${b.id}/conversions`);
    assert.equal(list.status, 200); assert.equal(list.body.enabled, false); assert.deepEqual(list.body.items, []);
    const legacy = await call("POST", `/boards/${b.id}/columns/kind/type`, { expectedVersion: b.version, type: "dropdown", multiple: true });
    assert.equal(legacy.status, 200, "S0-A's synchronous path while off"); assert.equal(legacy.body.board.columns.find((c) => c.key === "kind").multiple, true);
  });

  test("preview: accurate full-board counts (changed + unchanged + refused = total), token, API impact; start needs the token", async () => {
    state.on = true;
    assert.deepEqual((await call("GET", "/features")).body.features.columnConversion, { enabled: true, ready: true });
    const b = await newBoard(40);
    await app.db.collection("records").updateOne({ boardId: new ObjectId(b.id), "values.serial": "Synthetic 5" }, { $set: { "values.qty": "12x" } });
    const p = await call("POST", `/boards/${b.id}/columns/qty/conversions/preview`, { type: "number" });
    assert.equal(p.status, 200);
    const s = p.body.preview.summary;
    assert.equal(s.total, 40); assert.equal(s.refused, 1); assert.equal(s.changed + s.unchanged + s.refused, s.total);
    assert.equal(p.body.preview.allowed, false); assert.ok(p.body.preview.examples.every((e) => /^[9a]*$/.test(e)), "masked");
    assert.equal(p.body.preview.apiImpact.level, "none"); assert.equal(p.body.preview.apiImpact.keyPreserved, true);
    const noToken = await call("POST", `/boards/${b.id}/columns/qty/conversions`, { type: "number", expectedVersion: b.version });
    assert.equal(noToken.status, 400); assert.equal(noToken.body.error.code, "PREVIEW_REQUIRED");
    const refused = await call("POST", `/boards/${b.id}/columns/qty/conversions`, { type: "number", expectedVersion: b.version, previewToken: p.body.preview.previewToken });
    assert.equal(refused.status, 400); assert.equal(refused.body.error.code, "CONVERSION_REFUSED", "S0-A's refusal stays the validation layer");
    assert.equal(await app.db.collection(CC.jobs).countDocuments({ boardId: new ObjectId(b.id) }), 0, "nothing started");
  });

  test("a full conversion: lock → guarded writes → done (key kept, published once, backups get their expiry) → undo", async () => {
    state.on = true;
    const b = await newBoard(30);
    const { conversion } = await startMulti(b);
    assert.equal(conversion.state, "grace");
    const locked = await board(b.id);
    assert.equal(locked.columnState.kind.converting, true); assert.equal(locked.columnState.kind.conversionId, conversion.id);
    const [r1] = await records(b);
    // record writes
    let res = await call("PATCH", `/records/${r1._id}`, { expectedVersion: r1.version, values: { kind: "b" } });
    assert.equal(res.status, 409); assert.equal(res.body.error.code, "COLUMN_CONVERTING");
    res = await call("PATCH", `/records/${r1._id}`, { expectedVersion: r1.version, values: { note: "other column" } });
    assert.equal(res.status, 200, "other columns stay writable");
    assert.equal((await call("POST", `/boards/${b.id}/records`, { values: { serial: "New", kind: "a" } })).body.error.code, "COLUMN_CONVERTING");
    assert.equal((await call("POST", `/boards/${b.id}/records/batch`, { records: [{ values: { serial: "N2", kind: "c" } }] })).status, 409);
    const fresh = (await records(b)).find((r) => r._id.equals(r1._id));
    assert.equal((await call("PATCH", `/boards/${b.id}/records`, { items: [{ id: String(fresh._id), expectedVersion: fresh.version, values: { kind: "c" } }] })).body.error.code, "COLUMN_CONVERTING");
    // schema and board operations
    let cur = await board(b.id);
    const optionsChanged = cur.columns.map((c) => (c.key === "kind" ? { ...c, options: ["a", "b", "c", "d"] } : c));
    assert.equal((await call("PATCH", `/boards/${b.id}`, { expectedVersion: cur.version, columns: optionsChanged })).body.error.code, "COLUMN_CONVERTING");
    const renamed = cur.columns.map((c) => (c.key === "kind" ? { ...c, label: "Kind (renamed)", width: 222 } : c));
    assert.equal((await call("PATCH", `/boards/${b.id}`, { expectedVersion: cur.version, columns: renamed })).status, 200, "label and width may change");
    cur = await board(b.id);
    assert.equal((await call("DELETE", `/boards/${b.id}/columns/kind?expectedVersion=${cur.version}`)).body.error.code, "COLUMN_CONVERTING");
    assert.equal((await call("PUT", `/boards/${b.id}/columns/kind/options?dryRun=true`, { expectedVersion: cur.version, items: [{ from: "a", to: "z" }] })).status, 409);
    assert.equal((await call("DELETE", `/boards/${b.id}?expectedVersion=${cur.version}`)).body.error.code, "BOARD_BUSY");
    // one active job per column and per board
    const again = await call("POST", `/boards/${b.id}/columns/kind/conversions/preview`, { type: "text" });
    const busy = await call("POST", `/boards/${b.id}/columns/kind/conversions`, { type: "text", expectedVersion: again.body.preview.boardVersion, previewToken: again.body.preview.previewToken });
    assert.equal(busy.status, 409); assert.equal(busy.body.error.code, "COLUMN_BUSY");
    const other = await call("POST", `/boards/${b.id}/columns/qty/conversions/preview`, { type: "number" });
    const second = await call("POST", `/boards/${b.id}/columns/qty/conversions`, { type: "number", expectedVersion: other.body.preview.boardVersion, previewToken: other.body.preview.previewToken });
    assert.equal(second.status, 409); assert.equal(second.body.error.code, "BOARD_BUSY");
    // run it
    await svc.tick();
    const done = (await call("GET", `/boards/${b.id}/conversions/${conversion.id}`)).body.conversion;
    assert.equal(done.state, "done"); assert.equal(done.undoAvailable, true); assert.equal(done.percent, 100);
    const after = await board(b.id);
    const col = after.columns.find((c) => c.key === "kind");
    assert.equal(col.multiple, true); assert.equal(col.label, "Kind (renamed)", "a rename during the job is kept"); assert.equal(col.width, 222);
    assert.equal(after.columnState.kind.converting, undefined); assert.equal(after.columnState.kind.previousType, "dropdown");
    for (const r of await records(b)) if (r.values.kind !== undefined) assert.ok(Array.isArray(r.values.kind));
    assert.equal(await app.db.collection("activities").countDocuments({ boardId: new ObjectId(b.id), action: "column.type_changed" }), 1, "published once");
    const kept = await backups(conversion.id);
    assert.equal(kept.length, done.counts.changed); assert.ok(kept.every((x) => x.expiresAt instanceof Date), "released after done");
    assert.ok((await jobDoc(conversion.id)).backupsReleasedAt);
    // after: the new type is writable; an edit made now is kept by the undo (skipped, reported by ID)
    const one = (await records(b)).find((r) => r.values.kind?.length === 1 && r.values.kind[0] === "a");
    assert.equal((await call("PATCH", `/records/${one._id}`, { expectedVersion: one.version, values: { kind: ["b"] } })).status, 200);
    // undo works with the switch OFF (recovery never depends on it)
    state.on = false;
    const up = await call("POST", `/boards/${b.id}/conversions/${conversion.id}/undo/preview`);
    assert.equal(up.status, 200); assert.equal(up.body.preview.allowed, true); assert.equal(up.body.preview.skipped, 1);
    const undo = await call("POST", `/boards/${b.id}/conversions/${conversion.id}/undo`, { expectedVersion: up.body.preview.boardVersion });
    assert.equal(undo.status, 202, JSON.stringify(undo.body));
    await svc.tick();
    assert.equal((await call("GET", `/boards/${b.id}/conversions/${undo.body.conversion.id}`)).body.conversion.state, "done");
    assert.equal((await jobDoc(conversion.id)).state, "undone");
    const restored = await board(b.id);
    assert.equal(restored.columns.find((c) => c.key === "kind").multiple, undefined);
    for (const r of await records(b)) if (r._id.equals(one._id)) assert.equal(r.values.kind, "b", "the later edit is kept, as the old type"); else if (r.values.kind !== undefined) assert.equal(typeof r.values.kind, "string");
  });

  // O9/O10 (owner decisions): a new record during the grace period no longer blocks the job; its empty value is left out.
  test("O10: a new record during the grace period is created without the column and the job still finishes", async () => {
    state.on = true;
    const b = await newBoard(15);
    const { conversion } = await startMulti(b);
    const res = await call("POST", `/boards/${b.id}/records`, { values: { serial: "New", kind: "" } });
    assert.equal(res.status, 201); assert.equal("kind" in res.body.record.values, false);
    await svc.tick();
    const end = (await call("GET", `/boards/${b.id}/conversions/${conversion.id}`)).body.conversion;
    assert.equal(end.state, "done", JSON.stringify(end.reasons));
    assert.equal((await board(b.id)).columns.find((c) => c.key === "kind").multiple, true);
    assert.equal((await records(b)).find((r) => r.values.serial === "New").values.kind, undefined, "absent is valid in the new type");
  });

  test("O9 over HTTP: a cell edit of the column after the preview → 409 PREVIEW_STALE; edits of other columns don't matter", async () => {
    state.on = true;
    const b = await newBoard(10);
    const p1 = (await call("POST", `/boards/${b.id}/columns/kind/conversions/preview`, { type: "dropdown", multiple: true })).body.preview;
    const [r] = await records(b);
    assert.equal((await call("PATCH", `/records/${r._id}`, { expectedVersion: r.version, values: { kind: "c" } })).status, 200);
    const stale = await call("POST", `/boards/${b.id}/columns/kind/conversions`, { type: "dropdown", multiple: true, previewToken: p1.previewToken });
    assert.equal(stale.status, 409); assert.equal(stale.body.error.code, "PREVIEW_STALE"); assert.match(stale.body.error.message, /Refresh the preview/);
    assert.equal(await app.db.collection(CC.jobs).countDocuments({ boardId: new ObjectId(b.id) }), 0);
    const p2 = (await call("POST", `/boards/${b.id}/columns/kind/conversions/preview`, { type: "dropdown", multiple: true })).body.preview;
    const fresh = (await records(b))[1];
    assert.equal((await call("PATCH", `/records/${fresh._id}`, { expectedVersion: fresh.version, values: { note: "other column" } })).status, 200);
    assert.equal((await call("POST", `/boards/${b.id}/records`, { values: { serial: "Added" } })).status, 201);
    const cur = await board(b.id);
    assert.equal((await call("PATCH", `/boards/${b.id}`, { expectedVersion: cur.version, name: "Renamed meanwhile" })).status, 200, "the board version moves");
    const ok = await call("POST", `/boards/${b.id}/columns/kind/conversions`, { type: "dropdown", multiple: true, previewToken: p2.previewToken });
    assert.equal(ok.status, 202, JSON.stringify(ok.body));
    await svc.tick();
    assert.equal((await jobDoc(ok.body.conversion.id)).state, "done");
  });

  test("O10 forms and SuperForms (FormService): no answer → created without the column; an answer or a hidden default → 409 naming it", async () => {
    state.on = true;
    const b = await newBoard(5);
    const mk = async (fields) => { const r = await call("POST", `/boards/${b.id}/forms`, { name: `F${fields.length}`, status: "published", mode: "create", fields }); assert.equal(r.status, 201, r.text); return r.body.form; };
    const visible = await mk([{ key: "serial" }, { key: "kind" }]);
    const hidden = await mk([{ key: "serial" }, { key: "note" }, { key: "kind", hidden: true, defaultValue: "a" }]);
    const { conversion } = await startMulti(b);
    const submit = (form, values) => call("POST", `/forms/${form.id}/submit`, { submissionKey: crypto.randomUUID(), values });
    const none = await submit(visible, { serial: "Form row" });
    assert.equal(none.status, 201, none.text); assert.equal(none.body.record.values.kind, undefined);
    const answered = await submit(visible, { serial: "Form row 2", kind: "b" });
    assert.equal(answered.status, 409); assert.equal(answered.body.error.code, "COLUMN_CONVERTING");
    assert.equal(answered.body.error.message, "Kind is being converted to Dropdown (several values); try again when it finishes.");
    const designerDefault = await submit(hidden, { serial: "Hidden default" });
    assert.equal(designerDefault.status, 409, "a form's hidden default is the form's explicit value: refused, never dropped");
    assert.equal((await records(b)).filter((r) => /^Form row 2|^Hidden default/.test(r.values.serial)).length, 0);
    await svc.tick();
    assert.equal((await jobDoc(conversion.id)).state, "done");
    assert.equal((await submit(visible, { serial: "After", kind: "b" })).status, 201, "accepted again once finished");
  });

  test("O10 with a column DEFAULT over HTTP: quick create, batch create → created without it, then given the converted default", async () => {
    state.on = true;
    const cols = COLUMNS.map((c) => (c.key === "kind" ? { ...c, defaultValue: "b" } : c));
    const created = (await call("POST", `/workspaces/${ws.id}/boards`, { name: "Defaults", columns: cols })).body.board;
    await call("POST", `/boards/${created.id}/records/batch`, { records: Array.from({ length: 12 }, (_, i) => ({ values: { serial: `S${i}`, kind: LETTERS[i % 3] } })) });
    const b = await board(created.id);
    const { conversion } = await startMulti(b);
    const one = await call("POST", `/boards/${b.id}/records`, { values: { serial: "Quick" } });
    const many = await call("POST", `/boards/${b.id}/records/batch`, { records: [{ values: { serial: "B1" } }, { values: { serial: "B2", kind: "" } }] });
    assert.equal(one.status, 201); assert.equal(many.status, 201);
    assert.equal((await jobDoc(conversion.id)).pendingDefaults.length, 3);
    await svc.tick();
    const done = await jobDoc(conversion.id);
    assert.equal(done.state, "done"); assert.equal(done.counts.defaults, 3);
    for (const r of await records(b)) if (["Quick", "B1", "B2"].includes(r.values.serial)) assert.deepEqual(r.values.kind, ["b"]);
    const status = (await call("GET", `/boards/${b.id}/conversions/${conversion.id}`)).body.conversion;
    assert.equal(status.undoAvailable, true);
  });

  test("O10 imports: an import can't start on a converting board, a conversion can't start during an import", async () => {
    state.on = true;
    const b = await newBoard(5);
    const jobs = app.dataLayer.services.importJobs, actor = { userId: (await app.db.collection("users").findOne({}))._id, displayName: "Dev" };
    const boardDoc = async () => app.db.collection("boards").findOne({ _id: new ObjectId(b.id) });
    const csv = Buffer.from("Item,Kind\nImported 1,a\nImported 2,b\n");
    let job = await jobs.upload(await boardDoc(), csv, { name: "k.csv" }, actor);
    job = await jobs.configure(job, await boardDoc(), { mapping: { serial: 0, kind: 1 } });
    await app.db.collection("importJobs").updateOne({ _id: job._id }, { $set: { status: "running" } }); // an import in progress
    const p = (await call("POST", `/boards/${b.id}/columns/kind/conversions/preview`, { type: "dropdown", multiple: true })).body.preview;
    const busy = await call("POST", `/boards/${b.id}/columns/kind/conversions`, { type: "dropdown", multiple: true, previewToken: p.previewToken });
    assert.equal(busy.status, 409); assert.equal(busy.body.error.code, "BOARD_BUSY");
    await app.db.collection("importJobs").updateOne({ _id: job._id }, { $set: { status: "ready" } });
    const { conversion } = await startMulti(await board(b.id));
    await assert.rejects(jobs.start(job, await boardDoc(), {}, actor), (e) => e.code === "BOARD_BUSY");
    await svc.tick();
    assert.equal((await jobDoc(conversion.id)).state, "done");
  });

  test("O10 monday.com sync: a batch naming a converting column is refused as a whole (the sync retries), others proceed", async () => {
    const { MondayIntegration } = require("../src/integrations/monday/service");
    const { mapColumns } = require("../src/integrations/monday/mapping");
    const { item, COLUMNS: MCOLS } = require("./support/mock-monday");
    const { columns, plan } = mapColumns({ columns: MCOLS, groups: [{ id: "g1" }] });
    const b = (await call("POST", `/workspaces/${ws.id}/boards`, { name: "Synced", columns: columns.filter((c) => c.type !== "group") })).body.board;
    const doc = await app.db.collection("boards").findOne({ _id: new ObjectId(b.id) });
    const monday = new MondayIntegration({ repos: app.dataLayer.repos, connection: app.dataLayer.connection || app.connection, config: { enabled: true, configured: true, missing: [] }, logger: { log() {}, warn() {}, error() {} } });
    const boardMap = { plan, columns: doc.columns, groupIds: {}, sourceId: "111" };
    assert.equal(await monday.upsertItems(doc, boardMap, [item(1)]), 1);
    await app.db.collection("boards").updateOne({ _id: doc._id }, { $set: { "columnMeta.m_status.lock": { jobId: new ObjectId(), kind: "convert", since: new Date(), to: "text" } } });
    await assert.rejects(monday.upsertItems(doc, boardMap, [item(2)]), (e) => e.code === "COLUMN_CONVERTING");
    assert.equal(await app.db.collection("records").countDocuments({ boardId: doc._id }), 1, "nothing of the refused batch was written");
  });

  test("kill switch mid-job: pauses between batches (lock held, backups kept without expiry); resume refused while off; on again → done", async () => {
    state.on = true;
    const b = await newBoard(260);
    const { conversion } = await startMulti(b);
    await svc.engine.run(new ObjectId(conversion.id), { maxSteps: 3 }); // grace → checking → applying (one batch)
    const mid = await jobDoc(conversion.id);
    assert.equal(mid.state, "applying"); assert.equal(mid.counts.scanned, 100);
    state.on = false;
    await svc.tick();
    const paused = (await call("GET", `/boards/${b.id}/conversions/${conversion.id}`)).body.conversion;
    assert.equal(paused.state, "paused"); assert.equal(paused.switchedOff, true); assert.equal(paused.lastError, "SWITCHED_OFF"); assert.equal(paused.resumable, true);
    const j = await jobDoc(conversion.id);
    assert.equal(j.counts.scanned, 100, "stopped at the batch boundary: never a half-written batch");
    const held = await backups(conversion.id);
    assert.equal(held.length, j.counts.changed); assert.ok(held.every((x) => x.expiresAt === undefined), "no expiresAt while paused");
    assert.equal((await board(b.id)).columnState.kind.converting, true, "lock held while paused");
    const [r] = await records(b);
    assert.equal((await call("PATCH", `/records/${r._id}`, { expectedVersion: r.version, values: { kind: "a" } })).status, 409, "still read-only");
    const resumeOff = await call("POST", `/boards/${b.id}/conversions/${conversion.id}/resume`);
    assert.equal(resumeOff.status, 503); assert.equal(resumeOff.body.error.code, "CONVERSION_DISABLED");
    state.on = true;
    assert.equal((await call("POST", `/boards/${b.id}/conversions/${conversion.id}/resume`)).status, 200);
    await svc.tick();
    const done = await jobDoc(conversion.id);
    assert.equal(done.state, "done"); assert.equal(done.counts.changed, (await backups(conversion.id)).length);
    assert.ok((await backups(conversion.id)).every((x) => x.expiresAt instanceof Date));
  });

  test("switched off: cancel still works and restores every cell exactly; backups then expire (no conflicts)", async () => {
    state.on = true;
    const b = await newBoard(230);
    const originals = new Map((await records(b)).map((r) => [String(r._id), r.values.kind]));
    const { conversion } = await startMulti(b);
    await svc.engine.run(new ObjectId(conversion.id), { maxSteps: 5 });
    state.on = false;
    await svc.tick();
    assert.equal((await jobDoc(conversion.id)).state, "paused");
    const c = await call("POST", `/boards/${b.id}/conversions/${conversion.id}/cancel`);
    assert.equal(c.status, 200);
    await svc.tick();
    const end = await jobDoc(conversion.id);
    assert.equal(end.state, "cancelled"); assert.equal(end.active, undefined);
    for (const r of await records(b)) assert.deepEqual(r.values.kind, originals.get(String(r._id)));
    assert.equal((await board(b.id)).columnState?.kind?.converting, undefined, "lock released");
    assert.ok((await backups(conversion.id)).every((x) => x.expiresAt instanceof Date));
  });

  test("a FAILED job's backups have no expiresAt; cancelled with conflicts keeps them until a person resolves it", async () => {
    state.on = true;
    const b = await newBoard(130);
    const { conversion } = await startMulti(b);
    await svc.engine.run(new ObjectId(conversion.id), { maxSteps: 4 });
    const victim = (await records(b)).sort((x, y) => (String(x._id) < String(y._id) ? -1 : 1))[1];
    await app.db.collection("records").updateOne({ _id: victim._id }, { $set: { "values.kind": "c" } }); // code that ignores the lock
    await svc.tick();
    const failed = await jobDoc(conversion.id);
    assert.equal(failed.state, "failed"); assert.equal(failed.lastError.code, "VERIFY");
    const kept = await backups(conversion.id);
    assert.ok(kept.length > 0); assert.ok(kept.every((x) => !("expiresAt" in x)), "the only recoverable copy can't expire");
    assert.equal((await call("POST", `/boards/${b.id}/conversions/${conversion.id}/cancel`)).status, 200);
    await svc.tick();
    const end = await jobDoc(conversion.id);
    assert.equal(end.state, "cancelled"); assert.ok(end.counts.conflicts > 0);
    assert.ok((await backups(conversion.id)).every((x) => !("expiresAt" in x)), "conflicted cancel: backups held");
    assert.equal((await call("GET", `/boards/${b.id}/conversions/${conversion.id}`)).body.conversion.backupsHeld, true);
    const resolved = await call("POST", `/boards/${b.id}/conversions/${conversion.id}/resolve-backups`);
    assert.equal(resolved.status, 200);
    assert.ok((await backups(conversion.id)).every((x) => x.expiresAt instanceof Date));
  });

  test("startup recovery runs with the switch off: an orphan lock is released and pending backup retention is scheduled", async () => {
    state.on = false;
    const b = await newBoard(5);
    const before = await app.db.collection("boards").findOne({ _id: new ObjectId(b.id) });
    await app.db.collection("boards").updateOne({ _id: before._id }, { $set: { "columnMeta.kind.lock": { jobId: new ObjectId(), kind: "convert", since: new Date(), to: "text" } } });
    assert.equal((await call("PATCH", `/records/${(await records(b))[0]._id}`, { expectedVersion: 1, values: { kind: "a" } })).status, 409);
    // Start-up: a new process begins with a fresh rolling sweep (review 34 M4: later runs read one page of boards each).
    svc.engine.recoverySweep = null;
    const { repaired } = await svc.engine.recover();
    assert.ok(repaired.some((r) => r.boardId === b.id && r.columnKey === "kind"));
    const after = await app.db.collection("boards").findOne({ _id: before._id });
    assert.equal(after.columnMeta.kind.lock, undefined); assert.equal(after.version, before.version + 1);
  });

  test("the legacy type change is routed through the engine while on (202; the ENGINE preview's token is required)", async () => {
    state.on = true;
    const b = await newBoard(12);
    const noToken = await call("POST", `/boards/${b.id}/columns/kind/type`, { expectedVersion: b.version, type: "dropdown", multiple: true });
    assert.equal(noToken.status, 400); assert.equal(noToken.body.error.code, "PREVIEW_REQUIRED");
    const dry = await call("POST", `/boards/${b.id}/columns/kind/type?dryRun=true`, { expectedVersion: b.version, type: "dropdown", multiple: true });
    assert.equal(dry.status, 200);
    const s0a = await call("POST", `/boards/${b.id}/columns/kind/type`, { expectedVersion: b.version, type: "dropdown", multiple: true, previewToken: dry.body.previewToken });
    // Review 34 M3: that is what a browser still running pre-engine code sends: it now hears "reload the page", not "refresh
    // the preview" (which it can't do). Nothing started, nothing changed.
    assert.equal(s0a.status, 409, "S0-A's dry-run token is not an engine token"); assert.equal(s0a.body.error.code, "RELOAD_REQUIRED");
    assert.match(s0a.body.error.message, /Reload the page/);
    assert.equal((await board(b.id)).columnMeta?.kind?.lock, undefined);
    const stale = await call("POST", `/boards/${b.id}/columns/kind/type`, { expectedVersion: b.version, type: "dropdown", multiple: true, previewToken: "0".repeat(32) });
    assert.equal(stale.body.error.code, "PREVIEW_STALE", "any other unknown token: still a stale preview");
    const engine = await call("POST", `/boards/${b.id}/columns/kind/conversions/preview`, { type: "dropdown", multiple: true });
    const started = await call("POST", `/boards/${b.id}/columns/kind/type`, { expectedVersion: b.version, type: "dropdown", multiple: true, previewToken: engine.body.preview.previewToken });
    assert.equal(started.status, 202, JSON.stringify(started.body)); assert.equal(started.body.conversion.state, "grace");
    await svc.tick();
    assert.equal((await board(b.id)).columns.find((c) => c.key === "kind").multiple, true);
  });

  test("the deployment script: exact definitions (2 collections, strict validators, 4 indexes + records.board_id), idempotent apply", async () => {
    const d = definitions();
    assert.deepEqual(d.collections.map((c) => c.name), [CC.jobs, CC.backups]);
    assert.ok(d.collections.every((c) => c.options.validationLevel === "strict" && c.options.validationAction === "error" && c.options.validator.$jsonSchema.additionalProperties === false));
    assert.equal(d.collections[1].options.validator.$jsonSchema.required.includes("expiresAt"), false);
    assert.deepEqual(d.indexes.map((i) => `${i.collection}.${i.name}`), [`${CC.jobs}.uniq_active_board`, `${CC.jobs}.board_column_history`, `${CC.backups}.uniq_job_record`, `${CC.backups}.expires`, "records.board_id"]);
    const p = await plan(app.db); // already created in before()
    assert.deepEqual(p.createCollections, []); assert.deepEqual(p.indexConflicts, []);
    const r = await apply(app.db);
    assert.deepEqual(r.created, []); assert.equal(r.verify.ok, true);
    assert.throws(() => parseArgs(["--apply"]), /needs --local or --uri-env/);
    assert.throws(() => parseArgs(["--dry-run", "--local"]), /--db/);
  });
});

describe("conversion authorization (Microsoft Entra sign-in, role_based)", () => {
  let app, issuer, people, svc, ws, b;
  const state = { on: true };
  const clients = new Map();
  async function browserOf(person) {
    if (!clients.has(person)) { const c = new SessionClient(app.url, app.entra.appOrigin); const res = await c.signIn(person); assert.equal(res.status, 201, res.text); clients.set(person, c); }
    return clients.get(person);
  }
  const as = async (person, method, path, body) => (await browserOf(person)).request(method, path, body);
  const userId = async (person) => new ObjectId((await as(person, "GET", "/api/v1/me")).body.user.id);
  const preview = (person, key = "kind") => as(person, "POST", `/api/v1/boards/${b.id}/columns/${key}/conversions/preview`, { type: "dropdown", multiple: true });

  before(async () => {
    issuer = await createTokenIssuer();
    app = await startEntraApp({ issuer });
    svc = app.dataLayer.services.conversions;
    await prepare(svc, app.db, state);
    people = { sysadmin: issuer.person("Sys Admin", { admin: true }), stale: issuer.person("Stale Admin", { admin: true }), wsadmin: issuer.person("Wanda Admin"), member: issuer.person("Manny Member"), viewer: issuer.person("Vic Viewer"), outsider: issuer.person("Olive Outsider") };
    for (const p of Object.values(people)) await as(p, "GET", "/api/v1/me");
    ws = (await as(people.sysadmin, "POST", "/api/v1/workspaces", { name: "Auth" })).body.workspace;
    for (const [k, role] of [["wsadmin", "WORKSPACE_ADMIN"], ["member", "MEMBER"], ["viewer", "VIEWER"]]) assert.ok((await as(people.sysadmin, "POST", `/api/v1/workspaces/${ws.id}/members`, { userId: String(await userId(people[k])), role })).status < 300);
    b = (await as(people.sysadmin, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Auth board", columns: COLUMNS })).body.board;
    await as(people.sysadmin, "POST", `/api/v1/boards/${b.id}/records/batch`, { records: Array.from({ length: 12 }, (_, i) => ({ values: { serial: `S${i}`, kind: LETTERS[i % 3] } })) });
    // The stale administrator signed in 2 hours ago (the JARC.Admin claim is that old).
    await app.dataLayer.repos.sessions.sessions.updateMany({ userId: await userId(people.stale) }, { $set: { createdAt: new Date(Date.now() - 2 * 3600 * 1000) } });
  });
  after(async () => { await app.close(); });

  test("fresh admin = P4-0's admin claim freshness (adminFreshUntil) + the claim + effective admin", () => {
    const now = new Date();
    const base = { kind: "entra", hasAdminAppRole: true, isSystemAdmin: true, adminFreshUntil: new Date(now.getTime() + 60000) };
    assert.equal(isFreshSystemAdmin(base, { now }), true);
    assert.equal(isFreshSystemAdmin({ ...base, adminFreshUntil: new Date(now.getTime() - 1) }, { now }), false);
    assert.equal(isFreshSystemAdmin({ ...base, adminFreshUntil: null }, { now }), false, "no claim on the session");
    assert.equal(isFreshSystemAdmin({ ...base, hasAdminAppRole: false }, { now }), false);
    assert.equal(isFreshSystemAdmin({ ...base, isSystemAdmin: false }, { now }), false, "enforced accounts: not a Super Admin");
    assert.equal(isFreshSystemAdmin({ ...base, kind: "development" }, { now }), false);
  });

  test("fresh JARC.Admin and a real WORKSPACE_ADMIN membership may preview; member, viewer → 403; stale admin → 403 FRESH_SIGN_IN_REQUIRED; outsider → 404", async () => {
    assert.equal((await preview(people.sysadmin)).status, 200);
    assert.equal((await preview(people.wsadmin)).status, 200);
    for (const p of [people.member, people.viewer]) { const r = await preview(p); assert.equal(r.status, 403); assert.equal(r.body.error.code, "CONVERSION_FORBIDDEN"); }
    const stale = await preview(people.stale);
    assert.equal(stale.status, 403); assert.equal(stale.body.error.code, "FRESH_SIGN_IN_REQUIRED");
    assert.equal((await preview(people.outsider)).status, 404);
    assert.equal((await as(people.viewer, "GET", `/api/v1/boards/${b.id}/conversions`)).body.canControl, false);
    assert.equal((await as(people.wsadmin, "GET", `/api/v1/boards/${b.id}/conversions`)).body.canControl, true);
  });

  test("start / cancel / undo: only those two; the legacy type route while on follows the same rule; actor loss pauses the job", async () => {
    const p = (await preview(people.wsadmin)).body.preview;
    const body = { type: "dropdown", multiple: true, expectedVersion: p.boardVersion, previewToken: p.previewToken };
    assert.equal((await as(people.member, "POST", `/api/v1/boards/${b.id}/columns/kind/conversions`, body)).status, 403);
    assert.equal((await as(people.member, "POST", `/api/v1/boards/${b.id}/columns/kind/type`, body)).status, 403, "legacy route: member");
    const started = await as(people.wsadmin, "POST", `/api/v1/boards/${b.id}/columns/kind/conversions`, body);
    assert.equal(started.status, 202, started.text);
    const id = started.body.conversion.id;
    assert.equal((await as(people.member, "POST", `/api/v1/boards/${b.id}/conversions/${id}/cancel`)).status, 403);
    assert.equal((await as(people.viewer, "GET", `/api/v1/boards/${b.id}/conversions/${id}`)).status, 200, "viewers see progress");
    // the starter loses the membership row → the job pauses (ACTOR_LOST) before its next step, lock held
    const wsadminId = await userId(people.wsadmin);
    await app.db.collection("workspaceMembers").updateOne({ workspaceId: new ObjectId(ws.id), userId: wsadminId }, { $set: { status: "removed" } });
    await svc.tick();
    const j = await app.db.collection(CC.jobs).findOne({ _id: new ObjectId(id) });
    assert.equal(j.state, "paused"); assert.equal(j.lastError.code, "ACTOR_LOST");
    // a fresh JARC administrator resumes it (resumedBy), and then may undo it
    assert.equal((await as(people.sysadmin, "POST", `/api/v1/boards/${b.id}/conversions/${id}/resume`)).status, 200);
    await svc.tick();
    assert.equal((await app.db.collection(CC.jobs).findOne({ _id: new ObjectId(id) })).state, "done");
    assert.equal((await as(people.member, "POST", `/api/v1/boards/${b.id}/conversions/${id}/undo/preview`)).status, 403);
    assert.equal((await as(people.stale, "POST", `/api/v1/boards/${b.id}/conversions/${id}/undo/preview`)).status, 403);
    assert.equal((await as(people.sysadmin, "POST", `/api/v1/boards/${b.id}/conversions/${id}/undo/preview`)).status, 200);
    assert.equal((await as(people.member, "POST", `/api/v1/boards/${b.id}/conversions/${id}/resolve-backups`)).status, 403, "resolve: JARC administrators only");
    assert.equal((await as(people.wsadmin, "GET", `/api/v1/boards/${b.id}/conversions/${id}`)).status, 404, "no longer a member: the board is invisible");
  });
});

describe("open access never qualifies (development_shared and beta open editing)", () => {
  for (const mode of ["development_shared", "beta"]) {
    test(`${mode}: everyone is admin in every workspace, but only a membership row or fresh JARC.Admin may convert`, async () => {
      const issuer = await createTokenIssuer();
      const app = await startEntraApp({ issuer, ...(mode === "beta" ? { betaOpenEditing: true } : { accessPolicy: "development_shared" }) });
      try {
        const svc = app.dataLayer.services.conversions; await prepare(svc, app.db, { on: true });
        const owner = issuer.person("Owner Person"), anyone = issuer.person("Any Employee");
        const co = new SessionClient(app.url, app.entra.appOrigin), ca = new SessionClient(app.url, app.entra.appOrigin);
        assert.equal((await co.signIn(owner)).status, 201); assert.equal((await ca.signIn(anyone)).status, 201);
        const ws = (await co.request("POST", "/api/v1/workspaces", { name: "Shared" })).body.workspace; // the creator gets a WORKSPACE_ADMIN row
        const board = (await co.request("POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "B", columns: COLUMNS })).body.board;
        const req = (c) => c.request("POST", `/api/v1/boards/${board.id}/columns/kind/conversions/preview`, { type: "text" });
        const open = await req(ca);
        assert.equal(open.status, 403, `${mode}: open access is not enough (${open.text})`); assert.equal(open.body.error.code, "CONVERSION_FORBIDDEN");
        assert.equal((await ca.request("POST", `/api/v1/boards/${board.id}/columns/kind/type?dryRun=true`, { expectedVersion: board.version, type: "text" })).status, 200, "S0-A's dry run is unchanged");
        assert.equal((await req(co)).status, 200, "a real WORKSPACE_ADMIN membership row qualifies");
      } finally { await app.close(); }
    });
  }
});


// API keys (token API) during a conversion: a read-only key's reads keep working, the column's key is unchanged and is
// flagged state "converting" (values as stored, old type) until publication; the token's scopes are unchanged; a read key has
// no write path. Keys with records.write (production 629315f) are covered by api-write-conversion-engine.test.js. Synthetic data.
describe("API-key compatibility during a conversion (token API, read-only)", () => {
  let app, issuer, admin, b, ws, svc;
  const KEY = require("crypto").randomBytes(32);
  const ext = async (token, url, method = "GET") => { const res = await fetch(`${app.url}/api/v1/external${url}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(method === "GET" || method === "HEAD" ? {} : { body: "{}" }) }); const text = await res.text(); return { status: res.status, body: text ? JSON.parse(text) : null }; };
  before(async () => {
    issuer = await createTokenIssuer();
    app = await startEntraApp({ issuer, apiTokens: { key: KEY, issuePerHour: 1000, maxActive: 1000 } });
    svc = app.dataLayer.services.conversions; await prepare(svc, app.db, { on: true });
    admin = issuer.person("Token Admin", { admin: true });
    const c = new SessionClient(app.url, app.entra.appOrigin); assert.equal((await c.signIn(admin)).status, 201);
    app.client = c;
    app.dataLayer.services.apiTokens.adminObjectIds = Object.freeze([admin.oid.toLowerCase()]);
    ws = (await c.request("POST", "/api/v1/workspaces", { name: "Tokens" })).body.workspace;
    b = (await c.request("POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Token board", columns: COLUMNS })).body.board;
    await c.request("POST", `/api/v1/boards/${b.id}/records/batch`, { records: Array.from({ length: 12 }, (_, i) => ({ values: { serial: `S${i}`, kind: LETTERS[i % 3] } })) });
  });
  after(async () => { svc.stopWorker(); await app.close(); });

  test("reads during the job: state converting + pendingType, old-type values, same key; scopes unchanged; no write path; after: new type", async () => {
    const c = app.client;
    const issued = await c.request("POST", "/api/v1/me/api-tokens", { name: "Synthetic BI", workspaceId: ws.id, boardIds: [b.id], scopes: ["read"], expiresAt: new Date(Date.now() + 5 * 86400000).toISOString() });
    assert.equal(issued.status, 201, issued.text);
    const { secret } = issued.body;
    const before = await ext(secret, `/boards/${b.id}/columns`);
    assert.equal(before.status, 200);
    const p = (await c.request("POST", `/api/v1/boards/${b.id}/columns/kind/conversions/preview`, { type: "dropdown", multiple: true })).body.preview;
    assert.equal(p.apiImpact.activeTokens, 1);
    const unconfirmed = await c.request("POST", `/api/v1/boards/${b.id}/columns/kind/conversions`, { type: "dropdown", multiple: true, previewToken: p.previewToken });
    assert.equal(unconfirmed.status, 409); assert.equal(unconfirmed.body.error.code, "API_CONFIRMATION_REQUIRED", "a key used recently needs the person's confirmation");
    const started = await c.request("POST", `/api/v1/boards/${b.id}/columns/kind/conversions`, { type: "dropdown", multiple: true, previewToken: p.previewToken, confirmApiImpact: true });
    assert.equal(started.status, 202, started.text);
    const during = (await ext(secret, `/boards/${b.id}/columns`)).body;
    const col = (during.items || during.columns || []).find((x) => x.id === "kind");
    assert.equal(col.state, "converting"); assert.equal(col.pendingType, "dropdown_multiple"); assert.equal(col.type, "dropdown");
    const recs = await ext(secret, `/boards/${b.id}/records`);
    assert.equal(recs.status, 200);
    assert.ok(JSON.stringify(recs.body).includes("\"S1\""), "records are readable during the job");
    for (const method of ["POST", "PATCH", "PUT", "DELETE"]) assert.ok([403, 404, 405].includes((await ext(secret, `/boards/${b.id}/records`, method)).status), `${method} is not a token path`);
    const token = await app.db.collection("apiTokens").findOne({ _id: new ObjectId(issued.body.token.id) });
    assert.deepEqual(token.scopes, ["read"], "scopes unchanged");
    await svc.tick();
    const after = (await ext(secret, `/boards/${b.id}/columns`)).body;
    const published = (after.items || after.columns || []).find((x) => x.id === "kind");
    assert.equal(published.state, undefined); assert.equal(published.multiple, true); assert.equal(published.previousType, "dropdown");
  });
});
