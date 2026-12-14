// Saves and record loads that overlap (ResourceApiAdapter.syncRecords). A save's state is taken when the change is made; it is
// sent later (behind an earlier save still running). Records that reach the adapter in between (a "Load more" page, a server view
// page, a record a form just created, one record merged on its own), or that the adapter holds without the board ever showing them
// (an export's pages), were never in that state. They must not be read as records the person removed: no DELETE for them, and no
// "would have removed shared data" refusal. The interleavings are fixed with held responses (no timing luck). The unchanged
// browser model in resource mode against the real API on the fake MongoDB; page sizes are made small so a 120-record board pages
// like a large one. Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");
const { startMongoApp, api } = require("./helpers");
const { loadBrowser } = require("./support/browser-model");

const COLUMNS = [{ key: "serial", label: "Name", type: "text", required: true }, { key: "note", label: "Note", type: "text" }];
const BIG = 120, PAGE = 20; // a board over FULL_LOAD_LIMIT (50 here) loads PAGE records at a time
let app, fault = null, writes = [], reads = [];
const call = (method, p, body) => api(app.url, method, p, body);
// Every write the models send ("METHOD /path" and the IDs a batch delete names); `fault(url, init)` may hold or answer a request.
const fetchImpl = (u, init = {}) => {
  const url = new URL(String(u)), method = init.method || "GET";
  if (method === "GET") reads.push(url.pathname + url.search);
  if (method !== "GET") writes.push({ method, path: url.pathname, body: method === "PATCH" && init.body ? JSON.parse(init.body) : null, ids: method === "POST" && url.pathname.endsWith("/records/delete") ? JSON.parse(init.body).records.map((r) => r.id) : null });
  return fault?.(String(u), init) || fetch(u, init);
};
const isPatch = (u, init, id) => init?.method === "PATCH" && u.includes(`/records/${id ?? ""}`);
const deferred = () => { let release; const promise = new Promise((r) => { release = r; }); return { promise, release }; };
const until = async (check, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await new Promise((r) => setTimeout(r, 10)); } return false; };
// The record IDs the models asked the server to delete (single DELETEs and batch deletes).
const deleted = () => writes.flatMap((w) => (w.method === "DELETE" && /^\/api\/v1\/records\//.test(w.path) ? [w.path.split("/").pop()] : w.ids || []));
const rollbacks = (events) => events.filter((e) => e.type === "jarc-rollback").map((e) => e.detail);

async function makeBoard(ws, name, count) {
  const board = (await call("POST", `/api/v1/workspaces/${ws}/boards`, { name, columns: COLUMNS })).body.board;
  assert.equal((await call("POST", `/api/v1/boards/${board.id}/records/batch`, { records: Array.from({ length: count }, (_, j) => ({ values: { serial: `${name} ${String(j).padStart(4, "0")}`, note: "n" } })) })).status, 201);
  return board;
}
const serverIds = async (boardId) => (await call("GET", `/api/v1/boards/${boardId}/records?limit=1000`)).body.items.map((r) => r.id);
const serverCount = async (boardId) => (await serverIds(boardId)).length;
const serverNote = async (id) => (await call("GET", `/api/v1/records/${id}`)).body.record?.values?.note;
async function tab() {
  const browser = loadBrowser();
  Object.assign(browser.window.ResourceApiAdapter, { PAGE_SIZE: PAGE, FULL_LOAD_LIMIT: 50 });
  const model = browser.newResourceModel({ baseUrl: `${app.url}/api/v1`, fetchImpl, timeoutMs: 10000 });
  await model.init();
  return { model, events: browser.events, adapter: model.storage.adapter, browser };
}
const settle = async (model) => { await model.lastSave; await model.storage.queue; };
const loaded = (model, id) => until(() => !["loading", "none"].includes(model.boardLoadState(id).state));
async function open(model, board, ws) { model.openBoard(board.id, ws); assert.ok(await loaded(model, board.id)); await settle(model); }
// Holds the first PATCH of `id` until released: a save "in flight" that the next saves queue behind.
function holdPatch(id) { const gate = deferred(); fault = (u, init) => (isPatch(u, init, id) ? gate.promise.then(() => fetch(u, init)) : null); return gate; }
// The FormsPanel method a submitted form uses (FormsPanel.adoptCreatedRecord), unchanged, on this model.
function formsPanel(model) {
  const FormsPanel = vm.runInNewContext(`${fs.readFileSync(path.resolve(__dirname, "..", "..", "site", "assets", "FormsPanel.js"), "utf8")}\nFormsPanel`, { window: {}, console });
  return new FormsPanel({ model });
}
async function withServerView(model, board, ws, prefix) {
  const view = (await call("PATCH", `/api/v1/boards/${board.id}`, { expectedVersion: board.version, savedViews: [{ name: `${prefix}xx`, state: { view: "table", filter: { op: "and", rules: [{ key: "serial", cmp: "startsWith", values: [prefix] }] } } }] })).body.board.savedViews[0];
  await open(model, board, ws);
  model.applyView(view.id); model.syncServerQuery();
  assert.ok(await until(() => model.serverView && model.serverView.total !== null), "the server view counted");
  return model.serverViewFlat ? null : model.groupOf(model.board.records[0]);
}

before(async () => { app = await startMongoApp(); });
after(async () => { fault = null; await app.close(); });

describe("Records that arrive while a save waits are never read as removed", () => {
  let ws;
  before(async () => { ws = (await call("POST", "/api/v1/workspaces", { name: "Race" })).body.workspace.id; });

  test("(a) cell edit in flight, Load more queued, a second edit queued behind it → both edits save; nothing refused or deleted", async () => {
    const big = await makeBoard(ws, "BigA", BIG);
    const { model, events } = await tab();
    await open(model, big, ws);
    assert.equal(model.rows.length, PAGE);
    const [first, second] = model.rows;
    writes = [];
    const gate = holdPatch(first.id);
    try {
      model.updateCell(first.id, "note", "A"); const saveA = model.lastSave;
      const more = model.ensureBoardRecords(big.id, { more: true }); // "Load more": queued behind save A
      model.updateCell(second.id, "note", "B"); const saveB = model.lastSave; // its state: the first page only
      gate.release();
      await more;
      assert.deepEqual([await saveA, await saveB], [true, true], "both saves succeed");
    } finally { fault = null; }
    await settle(model);
    assert.equal(model.rows.length, 2 * PAGE, "the page was added");
    assert.deepEqual(rollbacks(events), [], "nothing was refused or rolled back");
    assert.deepEqual(deleted(), []);
    assert.deepEqual([await serverNote(first.id), await serverNote(second.id)], ["A", "B"]);
    assert.equal(await serverCount(big.id), BIG);
  });

  test("(a2) one cell edit in flight while a page arrives (guard: already safe before the fix) → saves, nothing deleted", async () => {
    const big = await makeBoard(ws, "BigA2", BIG);
    const { model, events } = await tab();
    await open(model, big, ws);
    const [row] = model.rows;
    writes = [];
    const gate = holdPatch(row.id);
    try {
      model.updateCell(row.id, "note", "in flight"); const save = model.lastSave;
      assert.ok(await until(() => writes.some((w) => w.method === "PATCH")), "the PATCH is on its way");
      await model.storage.adapter.loadBoardRecords(big.id, { more: true }); // read directly, not behind the save
      gate.release();
      assert.equal(await save, true);
    } finally { fault = null; }
    assert.deepEqual(rollbacks(events), []);
    assert.deepEqual(deleted(), []);
    assert.equal(await serverCount(big.id), BIG);
  });

  test("(b) delete of X queued behind a save in flight, a Load more page arrives → exactly one DELETE (X); the page's records stay", async () => {
    const big = await makeBoard(ws, "BigB", BIG);
    const { model, events } = await tab();
    await open(model, big, ws);
    const [first, x] = model.rows;
    writes = [];
    const gate = holdPatch(first.id);
    try {
      model.updateCell(first.id, "note", "A"); const saveA = model.lastSave;
      const more = model.ensureBoardRecords(big.id, { more: true });
      model.remove([x.id]); const del = model.lastSave; // its state: the first page without X, not the next page
      gate.release();
      await more;
      assert.deepEqual([await saveA, await del], [true, true]);
    } finally { fault = null; }
    await settle(model);
    assert.deepEqual(deleted(), [x.id], "only X was deleted");
    assert.deepEqual(rollbacks(events), []);
    assert.equal(model.rows.length, 2 * PAGE - 1);
    assert.equal(await serverCount(big.id), BIG - 1, "every record of the page is still on the server");
  });

  test("(b2) delete of X in flight (its DELETE held) while a page arrives (guard: already safe before the fix) → exactly one DELETE (X)", async () => {
    const big = await makeBoard(ws, "BigB2", BIG);
    const { model, events } = await tab();
    await open(model, big, ws);
    const [x] = model.rows;
    writes = [];
    const gate = deferred();
    fault = (u, init) => (init?.method === "DELETE" ? gate.promise.then(() => fetch(u, init)) : null);
    try {
      model.remove([x.id]); const del = model.lastSave;
      assert.ok(await until(() => writes.some((w) => w.method === "DELETE")));
      await model.storage.adapter.loadBoardRecords(big.id, { more: true });
      gate.release();
      assert.equal(await del, true);
    } finally { fault = null; }
    assert.deepEqual(deleted(), [x.id]);
    assert.deepEqual(rollbacks(events), []);
    assert.equal(await serverCount(big.id), BIG - 1);
  });

  test("(c) server view page (loadFiltered → addServerPage) while a delete waits behind a save → only the deleted record goes", async () => {
    const big = await makeBoard(ws, "BigC", BIG);
    const { model, events } = await tab();
    const group = await withServerView(model, big, ws, "BigC 00");
    assert.equal(await model.loadServerPage(group, { limit: PAGE }), true, "a first page of the view");
    await settle(model);
    const before = model.board.records.length, [first, x] = model.rows;
    writes = [];
    const gate = holdPatch(first.id);
    try {
      model.updateCell(first.id, "note", "A"); const saveA = model.lastSave;
      model.remove([x.id]); const del = model.lastSave;
      assert.equal(await model.loadServerPage(group, { limit: PAGE }), true, "the next page arrived while both saves wait"); // not behind the saves
      assert.ok(model.board.records.length > before - 1, "the page added rows");
      gate.release();
      assert.deepEqual([await saveA, await del], [true, true]);
    } finally { fault = null; }
    await settle(model);
    assert.deepEqual(deleted(), [x.id], "only X was deleted");
    assert.deepEqual(rollbacks(events), []);
    assert.equal(await serverCount(big.id), BIG - 1);
  });

  test("(c2) server view page while a cell edit waits behind a save → the edit saves (no 'removed shared data' refusal)", async () => {
    const big = await makeBoard(ws, "BigC2", BIG);
    const { model, events } = await tab();
    const group = await withServerView(model, big, ws, "BigC2 00");
    assert.equal(await model.loadServerPage(group, { limit: PAGE }), true); await settle(model);
    const [first, second] = model.rows;
    writes = [];
    const gate = holdPatch(first.id);
    try {
      model.updateCell(first.id, "note", "A"); const saveA = model.lastSave;
      model.updateCell(second.id, "note", "B"); const saveB = model.lastSave;
      assert.equal(await model.loadServerPage(group, { limit: PAGE }), true);
      gate.release();
      assert.deepEqual([await saveA, await saveB], [true, true]);
    } finally { fault = null; }
    assert.deepEqual(rollbacks(events), []);
    assert.deepEqual(deleted(), []);
    assert.equal(await serverNote(second.id), "B");
  });

  test("(d) a form's new record adopted (FormsPanel.adoptCreatedRecord) while a delete waits behind a save → the new record stays", async () => {
    const small = await makeBoard(ws, "SmallD", 30);
    const { model, events } = await tab();
    await open(model, small, ws);
    const [first, x] = model.rows, panel = formsPanel(model);
    writes = [];
    const gate = holdPatch(first.id);
    let created;
    try {
      model.updateCell(first.id, "note", "A"); const saveA = model.lastSave;
      model.remove([x.id]); const del = model.lastSave;
      // A form submission created a record (server-side), and the panel shows it on the board at once.
      created = (await call("POST", `/api/v1/boards/${small.id}/records`, { values: { serial: "From a form", note: "form" } })).body.record;
      assert.ok(panel.adoptCreatedRecord(created), "adopted onto the board");
      gate.release();
      assert.deepEqual([await saveA, await del], [true, true]);
    } finally { fault = null; }
    await settle(model);
    assert.deepEqual(deleted(), [x.id], "only X was deleted");
    assert.deepEqual(rollbacks(events), []);
    assert.equal((await call("GET", `/api/v1/records/${created.id}`)).status, 200, "the form's record is still there");
    assert.ok(model.rows.some((r) => r.id === created.id));
  });

  test("(e) one record stored and merged in one step (search navigation) while a delete waits behind a save → no DELETE for it", async () => {
    const big = await makeBoard(ws, "BigE", BIG);
    const { model, events, adapter } = await tab();
    await open(model, big, ws);
    const [first, x] = model.rows;
    const far = (await call("GET", `/api/v1/boards/${big.id}/records?limit=1000`)).body.items.at(-1); // beyond the loaded page
    assert.ok(far && !model.rows.some((r) => r.id === far.id), "a record not loaded here");
    writes = [];
    const gate = holdPatch(first.id);
    try {
      model.updateCell(first.id, "note", "A"); const saveA = model.lastSave;
      model.remove([x.id]); const del = model.lastSave;
      adapter.records.set(far.id, adapter.recordFrom(far));
      model.mergeLoadedRecords(big.id, { records: [adapter.modelRow(adapter.records.get(far.id), adapter.boards.get(big.id))] });
      gate.release();
      assert.deepEqual([await saveA, await del], [true, true]);
    } finally { fault = null; }
    await settle(model);
    assert.deepEqual(deleted(), [x.id], "only X was deleted");
    assert.deepEqual(rollbacks(events), []);
    assert.equal((await call("GET", `/api/v1/records/${far.id}`)).status, 200, "the merged record is still there");
  });
  // (e) through the search code itself (ResourceApiAdapter.locateRecord + adoptLocatedRecord, then mergeLoadedRecords, as
  // AppController.openSearchResult does), with the lookup answered while the save is held.
  test("(e2) Search JARC locate (locateRecord → adoptLocatedRecord → merge) while a delete waits behind a save → no DELETE for it", async () => {
    const big = await makeBoard(ws, "BigE2", BIG);
    const { model, events, adapter } = await tab();
    await open(model, big, ws);
    const [first, x] = model.rows;
    const far = (await call("GET", `/api/v1/boards/${big.id}/records?limit=1000`)).body.items.at(-1);
    assert.ok(far && !model.rows.some((r) => r.id === far.id), "a record not loaded here");
    writes = [];
    const gate = holdPatch(first.id);
    try {
      model.updateCell(first.id, "note", "A"); const saveA = model.lastSave;
      model.remove([x.id]); const del = model.lastSave;
      const found = await adapter.locateRecord(far.id);
      assert.equal(adapter.records.has(far.id), false, "the lookup alone stores nothing");
      const row = adapter.adoptLocatedRecord(found.record);
      model.mergeLoadedRecords(big.id, { records: [row], activity: null });
      assert.ok(model.rows.some((r) => r.id === far.id), "the located record is on the board");
      gate.release();
      assert.deepEqual([await saveA, await del], [true, true]);
    } finally { fault = null; }
    await settle(model);
    assert.deepEqual(deleted(), [x.id], "only X was deleted");
    assert.deepEqual(rollbacks(events), []);
    assert.equal((await call("GET", `/api/v1/records/${far.id}`)).status, 200, "the located record is still there");
    model.updateCell(far.id, "note", "edited after locate");
    assert.equal(await model.lastSave, true, "the located record saves as an update");
    assert.equal(await serverNote(far.id), "edited after locate");
  });
  test("(e3) a located record held here only from a page (not shown) and changed by a colleague since → the newer copy is shown and saved", async () => {
    const big = await makeBoard(ws, "BigE3", BIG);
    const { model, adapter } = await tab();
    await open(model, big, ws);
    const far = (await call("GET", `/api/v1/boards/${big.id}/records?limit=1000`)).body.items.at(-1);
    adapter.storeLoaded(far); // as an export's page would: held here, never shown on the board
    assert.equal(adapter.recordAddedAt.get(String(far.id)), Infinity);
    await colleague(far.id, { values: { note: "colleague" } });
    const found = await adapter.locateRecord(far.id);
    const row = adapter.adoptLocatedRecord(found.record);
    assert.equal(row.note, "colleague", "the newer copy replaces the older loaded-only one");
    model.mergeLoadedRecords(big.id, { records: [row], activity: null });
    assert.notEqual(adapter.recordAddedAt.get(String(far.id)), Infinity, "counted as shown once merged (noteShown)");
    writes = [];
    model.updateCell(far.id, "serial", "Renamed after locate");
    assert.equal(await model.lastSave, true, "saved with the current version (no conflict)");
    await settle(model);
    assert.equal(await serverNote(far.id), "colleague", "the colleague's edit was kept");
    assert.deepEqual(deleted(), []);
  });
  test("(e4) X deleted (its delete waiting behind a save), then located from search → not added back; X deleted once, never created again", async () => {
    const big = await makeBoard(ws, "BigE4", BIG);
    const { model, events, adapter } = await tab();
    await open(model, big, ws);
    const [first, x] = model.rows;
    const serial = x.serial;
    writes = [];
    const gate = holdPatch(first.id);
    let row;
    try {
      model.updateCell(first.id, "note", "A"); const saveA = model.lastSave;
      model.remove([x.id]); const del = model.lastSave;
      assert.ok(!model.rows.some((r) => r.id === x.id), "X is gone from the board here");
      const found = await adapter.locateRecord(x.id); // the DELETE hasn't been sent: the server still has X
      row = adapter.adoptLocatedRecord(found.record);
      if (row) model.mergeLoadedRecords(big.id, { records: [row], activity: null }); // as openSearchResult does when adopt answers
      gate.release();
      assert.deepEqual([await saveA, await del], [true, true]);
    } finally { fault = null; }
    await settle(model);
    model.updateCell(first.id, "note", "B"); // the next save
    assert.equal(await model.lastSave, true);
    await settle(model);
    assert.deepEqual(deleted(), [x.id], "X deleted once");
    const left = (await call("GET", `/api/v1/boards/${big.id}/records?limit=1000`)).body.items.filter((r) => r.values.serial === serial);
    assert.deepEqual(left, [], "X not created again");
    assert.deepEqual(rollbacks(events), []);
    assert.equal(row, null, "adopt refused X (\"That record is no longer on this board.\")");
  });
  test("(e5) a record a re-read found gone (vanishedIds) is not adopted; nothing stored", async () => {
    const big = await makeBoard(ws, "BigE5", BIG);
    const { model, adapter } = await tab();
    await open(model, big, ws);
    const far = (await call("GET", `/api/v1/boards/${big.id}/records?limit=1000`)).body.items.at(-1);
    const found = await adapter.locateRecord(far.id);
    adapter.vanishedIds.set(String(far.id), big.id);
    assert.equal(adapter.adoptLocatedRecord(found.record), null);
    assert.equal(adapter.records.has(far.id), false, "nothing stored");
    assert.ok(!model.rows.some((r) => r.id === far.id));
  });
  test("(e6) a located copy OLDER than the loaded-only copy held here → the newer copy is kept, shown and saved", async () => {
    const big = await makeBoard(ws, "BigE6", BIG);
    const { model, adapter } = await tab();
    await open(model, big, ws);
    const far = (await call("GET", `/api/v1/boards/${big.id}/records?limit=1000`)).body.items.at(-1);
    const found = await adapter.locateRecord(far.id); // the lookup answers with the older copy
    const newer = await colleague(far.id, { values: { note: "colleague" } });
    adapter.storeLoaded(newer); // a page read the newer copy meanwhile (loaded, not shown)
    const row = adapter.adoptLocatedRecord(found.record);
    assert.equal(row.note, "colleague", "the newer copy held here is kept");
    assert.equal(adapter.records.get(far.id).version, newer.version);
    model.mergeLoadedRecords(big.id, { records: [row], activity: null });
    model.updateCell(far.id, "serial", "Renamed after older locate");
    assert.equal(await model.lastSave, true, "saved with the current version (no conflict)");
    await settle(model);
    assert.equal(await serverNote(far.id), "colleague");
  });
  test("(e7) X located, then its delete (made here) completes before the locate goes on → X is not shown again", async () => {
    const big = await makeBoard(ws, "BigE7", BIG);
    const { model, adapter } = await tab();
    await open(model, big, ws);
    const [, x] = model.rows;
    const found = await adapter.locateRecord(x.id); // read while X still exists
    model.remove([x.id]);
    assert.equal(await model.lastSave, true, "the delete completed");
    await settle(model);
    assert.equal((await call("GET", `/api/v1/records/${x.id}`)).status, 404);
    const row = adapter.adoptLocatedRecord(found.record);
    if (row) model.mergeLoadedRecords(big.id, { records: [row], activity: null }); // as openSearchResult does when adopt answers
    assert.ok(!model.rows.some((r) => r.id === x.id), "the deleted record does not reappear");
    assert.equal(adapter.records.has(x.id), false, "nothing stored");
    assert.equal(row, null);
  });

  test("(e8) X located, its delete done on the server but the save still running (syncDeleted, not yet deletedHere) → not adopted", async () => {
    const big = await makeBoard(ws, "BigE8", BIG);
    const { model, adapter } = await tab();
    await open(model, big, ws);
    const [, x] = model.rows;
    const found = await adapter.locateRecord(x.id); // read while X still exists
    // Hold the save right after its DELETE has completed (deleteRecords returned), before the save finishes: the only window in
    // which X is in syncDeleted and not yet in deletedHere.
    // A failed real delete releases `reached` with its error, so the test fails at once instead of waiting for a timeout.
    const reached = deferred(), gate = deferred(), deleteRecords = adapter.deleteRecords;
    assert.equal(Object.hasOwn(adapter, "deleteRecords"), false, "deleteRecords is the prototype method (restored by delete)");
    adapter.deleteRecords = async (...args) => {
      let out;
      try { out = await deleteRecords.apply(adapter, args); } catch (error) { reached.release(error); throw error; }
      reached.release(null); await gate.promise; return out;
    };
    let row;
    try {
      model.remove([x.id]); const del = model.lastSave;
      const failed = await reached.promise;
      if (failed) throw failed;
      assert.equal((await call("GET", `/api/v1/records/${x.id}`)).status, 404, "the server already deleted X");
      assert.equal(adapter.syncDeleted?.has(String(x.id)), true, "X is this save's delete");
      assert.equal(adapter.deletedHere.has(String(x.id)), false, "not yet counted as deleted here");
      row = adapter.adoptLocatedRecord(found.record);
      if (row) model.mergeLoadedRecords(big.id, { records: [row], activity: null }); // as openSearchResult does when adopt answers
      gate.release();
      assert.equal(await del, true, "the delete's save succeeds");
    } finally { gate.release(); delete adapter.deleteRecords; }
    await settle(model);
    assert.equal(row, null, "adopt refused X while its delete was saving");
    assert.ok(!model.rows.some((r) => r.id === x.id), "the deleted record does not reappear");
    assert.equal(adapter.records.has(x.id), false, "nothing stored");
    assert.equal(adapter.deletedHere.has(String(x.id)), true, "counted as deleted here once the save succeeded");
  });

  test("(f) another board's first load queued behind a save, a delete on this board queued behind it → the other board keeps every record", async () => {
    const one = await makeBoard(ws, "OneF", 10), two = await makeBoard(ws, "TwoF", 25);
    const { model, events } = await tab();
    await open(model, one, ws);
    const [first, x] = model.rows;
    writes = [];
    const gate = holdPatch(first.id);
    try {
      model.updateCell(first.id, "note", "A"); const saveA = model.lastSave;
      const load = model.ensureBoardRecords(two.id); // e.g. the board was opened, its records load behind the save
      model.remove([x.id]); const del = model.lastSave; // its state: board two with no records yet
      gate.release();
      await load;
      assert.deepEqual([await saveA, await del], [true, true]);
    } finally { fault = null; }
    await settle(model);
    assert.deepEqual(deleted(), [x.id], "only X was deleted");
    assert.deepEqual(rollbacks(events), []);
    assert.equal(await serverCount(two.id), 25, "board two keeps all its records");
    assert.equal(await serverCount(one.id), 9);
  });

  test("(g) a delete made while another board's records have arrived but its history is still loading → that board keeps every record", async () => {
    const one = await makeBoard(ws, "OneG", 10), two = await makeBoard(ws, "TwoG", 25);
    const { model, events } = await tab();
    await open(model, one, ws);
    const [x] = model.rows;
    writes = [];
    const gate = deferred(); let asked = false;
    fault = (u) => (u.includes(`/boards/${two.id}/activity`) ? ((asked = true), gate.promise.then(() => fetch(u))) : null);
    try {
      const load = model.ensureBoardRecords(two.id);
      assert.ok(await until(() => asked), "board two's records are in the adapter; its history is on its way");
      model.remove([x.id]); const del = model.lastSave; // its state: board two still without records
      gate.release();
      await load;
      assert.equal(await del, true);
    } finally { fault = null; }
    await settle(model);
    assert.deepEqual(deleted(), [x.id], "only X was deleted");
    assert.deepEqual(rollbacks(events), []);
    assert.equal(await serverCount(two.id), 25, "board two keeps all its records");
  });

  test("(h) after an export of a server view (pages read, never shown on the board), a delete and an edit touch only their own record", async () => {
    const big = await makeBoard(ws, "BigH", BIG);
    const { model, events } = await tab();
    await withServerView(model, big, ws, "BigH 00");
    await settle(model);
    const shown = model.board.records.length;
    assert.ok(await model.eachMatchingPage(() => {}) > shown, "the export read more records than the board shows");
    assert.equal(model.board.records.length, shown, "the export didn't add rows to the board");
    const [x, y] = model.rows;
    writes = [];
    model.remove([x.id]); assert.equal(await model.lastSave, true, "the delete saved");
    model.updateCell(y.id, "note", "after export"); assert.equal(await model.lastSave, true, "the edit saved");
    assert.deepEqual(deleted(), [x.id], "only X was deleted");
    assert.deepEqual(rollbacks(events), []);
    assert.equal(await serverCount(big.id), BIG - 1);
  });

  test("reverse guard (records leaving the adapter during a save): a new column on a large board with two pages loaded creates no copies", async () => {
    const big = await makeBoard(ws, "BigR", BIG);
    const { model, events } = await tab();
    await open(model, big, ws);
    await model.ensureBoardRecords(big.id, { more: true }); await settle(model);
    assert.equal(model.rows.length, 2 * PAGE);
    writes = [];
    assert.notEqual(model.addColumn({ label: "Extra", type: "text" }), false);
    const ok = await model.lastSave; await settle(model);
    const creates = writes.filter((w) => w.method === "POST" && /\/records(\/batch)?$/.test(w.path));
    assert.deepEqual({ ok, creates: creates.length, deleted: deleted().length, server: await serverCount(big.id) }, { ok: true, creates: 0, deleted: 0, server: BIG }, JSON.stringify(rollbacks(events)));
  });

  test("guard: a record created here and deleted again while its create is still saving is deleted on the server", async () => {
    const small = await makeBoard(ws, "SmallG", 5);
    const { model, events } = await tab();
    await open(model, small, ws);
    writes = [];
    const gate = deferred();
    fault = (u, init) => (init?.method === "POST" && u.endsWith(`/boards/${small.id}/records`) ? gate.promise.then(() => fetch(u, init)) : null);
    try {
      const id = model.quickAdd(); const create = model.lastSave;
      model.remove([id]); const del = model.lastSave;
      gate.release();
      assert.deepEqual([await create, await del], [true, true]);
    } finally { fault = null; }
    await settle(model);
    assert.equal(deleted().length, 1, "the new record was deleted again");
    assert.deepEqual(rollbacks(events), []);
    assert.equal(await serverCount(small.id), 5);
  });

  test("guard: a record genuinely missing from the saved state (not a load) is still refused for a non-delete change", async () => {
    const small = await makeBoard(ws, "SmallH", 5);
    const { model, events } = await tab();
    await open(model, small, ws);
    writes = [];
    // A stale copy: the model loses a row without a delete (as a partly loaded copy would), then an edit is saved.
    const [lost, edited] = model.rows;
    model.board.records = model.board.records.filter((r) => r.id !== lost.id);
    model.updateCell(edited.id, "note", "edit");
    assert.equal(await model.lastSave, false, "refused");
    assert.equal(model.saveError, "INTERNAL_ERROR");
    assert.deepEqual(deleted(), []);
    assert.equal(await serverCount(small.id), 5);
    assert.ok(rollbacks(events).length >= 1);
  });

  test("guard: a delete queued behind a save that reads the board's records again (a new column) still deletes the record", async () => {
    const small = await makeBoard(ws, "SmallI", 8);
    const { model, events } = await tab();
    await open(model, small, ws);
    const [x] = model.rows;
    writes = [];
    const gate = deferred();
    fault = (u, init) => (init?.method === "POST" && u.endsWith(`/boards/${small.id}/columns`) ? gate.promise.then(() => fetch(u, init)) : null);
    try {
      model.addColumn({ label: "Extra", type: "text" }); const add = model.lastSave; // refreshBoardRecords runs inside this save
      model.remove([x.id]); const del = model.lastSave; // its state was taken before that re-read
      gate.release();
      assert.deepEqual([await add, await del], [true, true]);
    } finally { fault = null; }
    await settle(model);
    assert.deepEqual(deleted(), [x.id]);
    assert.deepEqual(rollbacks(events), []);
    assert.equal(await serverCount(small.id), 7);
  });
});

// Review follow-ups of 785b5fc (F1–F4) and two more interleavings (a move, an undo).
const colleague = async (id, set) => { const r = (await call("GET", `/api/v1/records/${id}`)).body.record; const res = await call("PATCH", `/api/v1/records/${id}`, { expectedVersion: r.version, ...set }); assert.equal(res.status, 200, JSON.stringify(res.body)); return res.body.record; };
const patchesOf = (id) => writes.filter((w) => w.method === "PATCH" && w.path.endsWith(`/records/${id}`));
const sentNote = (id) => writes.some((w) => w.method === "PATCH" && (w.path.endsWith(`/records/${id}`) ? w.body?.values && "note" in w.body.values : (w.body?.items || []).some((i) => i.id === id && i.values && "note" in i.values)));
// The position that puts a record first on the second page (between the 20th and 21st records by position).
const secondPagePosition = async (boardId) => { const items = (await call("GET", `/api/v1/boards/${boardId}/records?limit=1000`)).body.items; return (items[PAGE].position + items[PAGE - 1].position) / 2; };

describe("Follow-ups: re-reads, live structure changes and newer copies never lose or undo anything", () => {
  let ws;
  before(async () => { ws = (await call("POST", "/api/v1/workspaces", { name: "Race follow-ups" })).body.workspace.id; });

  test("F1: a page stores a shown record again while a column change re-reads the board → deleting it later still deletes it", async () => {
    const big = await makeBoard(ws, "BigF1", BIG);
    const { model, events } = await tab();
    await open(model, big, ws);
    await model.ensureBoardRecords(big.id, { more: true }); await settle(model);
    const x = model.rows[PAGE + 1]; // on the second page: the re-read reaches it only by ID
    writes = [];
    const gate = deferred(); let held = false;
    // The re-read after the new column waits; meanwhile a server-filtered page (loadFiltered, as a view page or an export reads)
    // stores the board's records again, X among them.
    fault = (u, init) => ((init?.method || "GET") === "GET" && u.includes(`/boards/${big.id}/records?limit=`) && !held ? ((held = true), gate.promise.then(() => fetch(u, init))) : null);
    try {
      assert.notEqual(model.addColumn({ label: "Extra", type: "text" }), false); const add = model.lastSave;
      assert.ok(await until(() => held), "the re-read is on its way");
      const page = await model.storage.loadFiltered(big.id, { filter: { op: "and", rules: [{ key: "serial", cmp: "startsWith", values: [x.serial] }] }, limit: 20 });
      assert.ok(page.ids.includes(x.id), "the page stored X again while the re-read waited");
      gate.release();
      assert.equal(await add, true);
    } finally { fault = null; }
    await settle(model);
    model.remove([x.id]); assert.equal(await model.lastSave, true);
    assert.deepEqual(deleted(), [x.id], "X was deleted on the server");
    assert.deepEqual(rollbacks(events), []);
    assert.equal((await call("GET", `/api/v1/records/${x.id}`)).status, 404);
  });

  test("F2: a board moved to another workspace by a colleague (live update) → its records that only an export had read can be deleted", async () => {
    const ws2 = (await call("POST", "/api/v1/workspaces", { name: "Race F2 target" })).body.workspace.id;
    const big = await makeBoard(ws, "BigF2", BIG);
    const { model, events, adapter } = await tab();
    await withServerView(model, big, ws, "BigF2 00");
    await settle(model);
    const shown = new Set(model.board.records.map((r) => r.id));
    assert.ok(await model.eachMatchingPage(() => {}) > shown.size);
    const current = (await call("GET", `/api/v1/boards/${big.id}`)).body.board;
    assert.equal((await call("POST", `/api/v1/boards/${big.id}/move`, { expectedVersion: current.version, workspaceId: ws2 })).status, 200);
    // A structure refresh of the workspace the board arrived in (no board ID: the board's records aren't read again, so it is
    // taken over with every record held here — the path of commitRemote's addBoard).
    const plan = await adapter.fetchRemote([{ action: "workspace.updated", workspaceId: ws2 }]);
    model.applyRemote(adapter.commitRemote(plan).reconcile);
    model.openBoard(big.id, ws2); await settle(model);
    const e = model.board.records.find((r) => !shown.has(r.id));
    assert.ok(e, "the moved board now shows a record only the export had read");
    writes = [];
    model.remove([e.id]); assert.equal(await model.lastSave, true);
    assert.deepEqual(deleted(), [e.id], "it was deleted on the server");
    assert.deepEqual(rollbacks(events), []);
    assert.equal((await call("GET", `/api/v1/records/${e.id}`)).status, 404);
  });

  test("F3: a colleague's new record found by a column change's re-read is neither deleted nor refused by later saves", async () => {
    const small = await makeBoard(ws, "SmallF3", 8);
    const { model, events } = await tab();
    await open(model, small, ws);
    const created = (await call("POST", `/api/v1/boards/${small.id}/records`, { values: { serial: "A colleague's record", note: "c" } })).body.record;
    assert.notEqual(model.addColumn({ label: "Extra", type: "text" }), false); assert.equal(await model.lastSave, true);
    const [x, y] = model.rows;
    writes = [];
    model.updateCell(y.id, "note", "edited"); assert.equal(await model.lastSave, true, "an edit is not refused");
    model.remove([x.id]); assert.equal(await model.lastSave, true);
    assert.deepEqual(deleted(), [x.id], "only X was deleted");
    assert.deepEqual(rollbacks(events), []);
    assert.equal((await call("GET", `/api/v1/records/${created.id}`)).status, 200, "the colleague's record is still there");
  });

  test("F3b: a record a colleague deleted, found missing by a column change's re-read, is not created again", async () => {
    const small = await makeBoard(ws, "SmallF3b", 8);
    const { model, events } = await tab();
    await open(model, small, ws);
    const r = model.rows[3], rec = (await call("GET", `/api/v1/records/${r.id}`)).body.record;
    assert.equal((await call("DELETE", `/api/v1/records/${r.id}?expectedVersion=${rec.version}`)).status, 200);
    writes = [];
    assert.notEqual(model.addColumn({ label: "Extra", type: "text" }), false); assert.equal(await model.lastSave, true);
    await settle(model);
    const creates = writes.filter((w) => w.method === "POST" && /\/records(\/batch)?$/.test(w.path));
    assert.equal(creates.length, 0, "nothing created");
    assert.equal(await serverCount(small.id), 7, "the deleted record stays deleted");
    assert.ok(!model.rows.some((row) => row.id === r.id), "the board let go of it");
    assert.deepEqual(rollbacks(events), []);
  });

  test("F4 (i): an edit queued behind Load more whose page carries a colleague's newer copy of the record → the colleague's value is kept", async () => {
    const big = await makeBoard(ws, "BigF4a", BIG);
    const { model } = await tab();
    await open(model, big, ws);
    const [first, r] = model.rows;
    await colleague(r.id, { values: { note: "colleague" }, position: await secondPagePosition(big.id) }); // moved onto page 2, edited
    writes = [];
    const gate = holdPatch(first.id);
    try {
      model.updateCell(first.id, "note", "A"); const saveA = model.lastSave;
      const more = model.ensureBoardRecords(big.id, { more: true });
      model.updateCell(r.id, "serial", "Renamed here"); const edit = model.lastSave;
      gate.release(); await more; await saveA; await edit;
    } finally { fault = null; }
    await settle(model);
    assert.equal(sentNote(r.id), false, "no PATCH sent R's stale note");
    assert.equal(await serverNote(r.id), "colleague", "the colleague's edit was not undone");
  });

  test("F4 (ii): a column change re-reads a record a colleague changed, then an edit of it → refused as a conflict, the colleague's value kept", async () => {
    const small = await makeBoard(ws, "SmallF4b", 8);
    const { model, events } = await tab();
    await open(model, small, ws);
    const r = model.rows[2];
    writes = [];
    const gate = deferred();
    fault = (u, init) => (init?.method === "POST" && u.endsWith(`/boards/${small.id}/columns`) ? gate.promise.then(() => fetch(u, init)) : null);
    try {
      model.addColumn({ label: "Extra", type: "text" }); const add = model.lastSave;
      model.updateCell(r.id, "serial", "Renamed here"); const edit = model.lastSave;
      await colleague(r.id, { values: { note: "colleague" } });
      gate.release();
      assert.equal(await add, true);
      assert.equal(await edit, false, "the edit is refused, not saved over the colleague's change");
    } finally { fault = null; }
    await settle(model);
    assert.equal(sentNote(r.id), false, "no PATCH sent R's stale note");
    assert.equal(await serverNote(r.id), "colleague");
    assert.equal(rollbacks(events).at(-1)?.code, "CONFLICT");
  });

  test("F4 (ii, ?ids= re-read): the same for a record on a large board's second page", async () => {
    const big = await makeBoard(ws, "BigF4c", BIG);
    const { model, events } = await tab();
    await open(model, big, ws);
    await model.ensureBoardRecords(big.id, { more: true }); await settle(model);
    const r = model.rows[PAGE + 2];
    writes = [];
    const gate = deferred();
    fault = (u, init) => (init?.method === "POST" && u.endsWith(`/boards/${big.id}/columns`) ? gate.promise.then(() => fetch(u, init)) : null);
    try {
      model.addColumn({ label: "Extra", type: "text" }); const add = model.lastSave;
      model.updateCell(r.id, "serial", "Renamed here"); const edit = model.lastSave;
      await colleague(r.id, { values: { note: "colleague" } });
      gate.release();
      assert.equal(await add, true);
      assert.equal(await edit, false, "the edit is refused, not saved over the colleague's change");
    } finally { fault = null; }
    await settle(model);
    assert.equal(sentNote(r.id), false, "no PATCH sent R's stale note");
    assert.equal(await serverNote(r.id), "colleague");
    assert.equal(rollbacks(events).at(-1)?.code, "CONFLICT");
  });

  test("F4 (iii): after Load more brought a colleague's newer copy of R, an unrelated edit on the board sends nothing for R", async () => {
    const big = await makeBoard(ws, "BigF4d", BIG);
    const { model, events } = await tab();
    await open(model, big, ws);
    const [s, r] = model.rows;
    await colleague(r.id, { values: { note: "colleague" }, position: await secondPagePosition(big.id) });
    await model.ensureBoardRecords(big.id, { more: true }); await settle(model);
    writes = [];
    model.updateCell(s.id, "note", "unrelated"); assert.equal(await model.lastSave, true);
    assert.deepEqual(patchesOf(r.id), [], "no PATCH for R");
    assert.equal(sentNote(r.id), false);
    assert.equal(await serverNote(r.id), "colleague");
    assert.deepEqual(rollbacks(events), []);
  });

  test("move to another board queued behind a save, a Load more page arriving → only the moved record leaves the board", async () => {
    const big = await makeBoard(ws, "BigMv", BIG), target = await makeBoard(ws, "TargetMv", 3);
    const { model, events } = await tab();
    await open(model, big, ws);
    const [first, m] = model.rows;
    writes = [];
    const gate = holdPatch(first.id);
    try {
      model.updateCell(first.id, "note", "A"); const saveA = model.lastSave;
      const more = model.ensureBoardRecords(big.id, { more: true });
      assert.equal(model.moveRecordToBoard(m.id, target.id), true); const move = model.lastSave;
      gate.release(); await more;
      assert.deepEqual([await saveA, await move], [true, true]);
    } finally { fault = null; }
    await settle(model);
    assert.deepEqual(deleted(), [m.id], "only the moved record was removed from its board");
    assert.deepEqual(rollbacks(events), []);
    assert.equal(await serverCount(big.id), BIG - 1);
    assert.equal(await serverCount(target.id), 4);
  });

  test("undo (replaceAll) queued behind a save, a Load more page arriving → nothing deleted, the edit undone", async () => {
    const big = await makeBoard(ws, "BigUndo", BIG);
    const { model, events } = await tab();
    await open(model, big, ws);
    const [first] = model.rows;
    writes = [];
    const gate = holdPatch(first.id);
    try {
      model.updateCell(first.id, "note", "A"); const saveA = model.lastSave;
      const more = model.ensureBoardRecords(big.id, { more: true });
      model.undo(); const undo = model.lastSave;
      gate.release(); await more;
      assert.deepEqual([await saveA, await undo], [true, true]);
    } finally { fault = null; }
    await settle(model);
    assert.deepEqual(deleted(), []);
    assert.deepEqual(rollbacks(events), []);
    assert.equal(await serverNote(first.id), "n");
    assert.equal(await serverCount(big.id), BIG);
  });
});

// Second review of the hotfix (R1–R6): a re-read inside a save that fails, rewritten columns, re-stored and vanished records.
const fail500 = () => Promise.resolve(new Response(JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "refused" } }), { status: 500, headers: { "Content-Type": "application/json" } }));
const creates = () => writes.filter((w) => w.method === "POST" && /\/records(\/batch)?$/.test(w.path));
const serverColumns = async (boardId) => (await call("GET", `/api/v1/boards/${boardId}`)).body.board.columns.map((c) => c.key);
// The first GET of the board's records after `armed()` is true: refused (R1) or held (gate).
// After a failed re-read the copies here still have the versions from before the column change (the server wrote new ones): the
// first edit may be refused as a conflict (which reads the latest copy); the same edit then saves. Never a silent overwrite.
async function editAfterFailedReread(model, events) {
  const id = model.rows[0].id;
  model.updateCell(id, "note", "after");
  if (!(await model.lastSave)) { assert.equal(rollbacks(events).at(-1)?.code, "CONFLICT"); model.updateCell(id, "note", "after"); assert.equal(await model.lastSave, true, "the edit saves once the latest copy is here"); }
  await settle(model);
  return id;
}
function onReread(boardId, answer) { let done = false; return (u, init) => ((init?.method || "GET") === "GET" && u.includes(`/boards/${boardId}/records?limit=`) && !done ? ((done = true), answer(u, init)) : null); }

describe("Second review: re-reads that fail, rewritten columns, re-stored and vanished records", () => {
  let ws;
  before(async () => { ws = (await call("POST", "/api/v1/workspaces", { name: "Race second review" })).body.workspace.id; });

  test("R1: the re-read after a new column fails → the save fails, the next save creates no copies of the board's records", async () => {
    const small = await makeBoard(ws, "SmallR1", 8);
    const { model, events } = await tab();
    await open(model, small, ws);
    writes = [];
    fault = onReread(small.id, fail500);
    try { model.addColumn({ label: "Extra", type: "text" }); assert.equal(await model.lastSave, false, "the save failed"); } finally { fault = null; }
    model.discardFailedSave();
    const edited = await editAfterFailedReread(model, events);
    assert.equal(creates().length, 0, "no copies created");
    assert.equal(await serverCount(small.id), 8);
    assert.equal(await serverNote(edited), "after");
  });

  test("R2b: a save that failed after its column change committed → the next save doesn't take that column away again", async () => {
    const small = await makeBoard(ws, "SmallR2b", 8);
    const { model, events } = await tab();
    await open(model, small, ws);
    writes = [];
    fault = onReread(small.id, fail500);
    let key;
    try { key = model.addColumn({ label: "Extra", type: "text" }).key; assert.equal(await model.lastSave, false); } finally { fault = null; }
    assert.ok((await serverColumns(small.id)).includes(key), "the column was added on the server");
    model.discardFailedSave();
    const edited = await editAfterFailedReread(model, events);
    assert.ok(!writes.some((w) => w.method === "DELETE" && w.path.includes("/columns/")), "no column DELETE sent");
    assert.ok((await serverColumns(small.id)).includes(key), "the column is still on the server");
    assert.ok(model.board.columns.some((c) => c.key === key), "the board shows it");
    assert.equal(await serverNote(edited), "after");
  });

  test("R2: duplicating a column whose source cell a colleague changed → the save succeeds, the new column stays on the next save", async () => {
    const small = await makeBoard(ws, "SmallR2", 8);
    const { model, events } = await tab();
    await open(model, small, ws);
    const r = model.rows[1];
    await colleague(r.id, { values: { note: "colleague" } });
    writes = [];
    model.duplicateColumn("note"); const dup = model.lastSave;
    const key = model.board.columns.find((c) => c.label === "Note copy")?.key;
    assert.ok(key);
    assert.equal(await dup, true, "the duplicate is saved (nothing sent for the colleague's record)");
    assert.deepEqual(patchesOf(r.id), [], "no PATCH for the colleague's record");
    model.updateCell(model.rows[0].id, "note", "next"); assert.equal(await model.lastSave, true);
    await settle(model);
    assert.ok((await serverColumns(small.id)).includes(key), "the new column is still on the server");
    assert.equal(await serverNote(r.id), "colleague");
    assert.deepEqual(rollbacks(events), []);
  });

  test("R3: a loaded-not-shown record shown by a page during a re-read stays shown → deleting it deletes it", async () => {
    const small = await makeBoard(ws, "SmallR3", 8);
    const { model, events } = await tab();
    await open(model, small, ws);
    const y = (await call("POST", `/api/v1/boards/${small.id}/records`, { values: { serial: "SmallR3 late", note: "y" } })).body.record;
    const filter = { op: "and", rules: [{ key: "serial", cmp: "startsWith", values: ["SmallR3 late"] }] };
    await model.storage.loadFiltered(small.id, { filter, limit: 20 }); // stored here, not shown on the board
    const gate = deferred(); let held = false;
    fault = onReread(small.id, (u, init) => ((held = true), gate.promise.then(() => fetch(u, init))));
    try {
      model.addColumn({ label: "Extra", type: "text" }); const add = model.lastSave;
      assert.ok(await until(() => held));
      model.addServerPage(small.id, await model.storage.loadFiltered(small.id, { filter, limit: 20 })); // a view page shows it now
      assert.ok(model.rows.some((r) => r.id === y.id), "shown");
      gate.release(); assert.equal(await add, true);
    } finally { fault = null; }
    await settle(model);
    writes = [];
    model.remove([y.id]); assert.equal(await model.lastSave, true);
    assert.deepEqual(deleted(), [y.id], "it was deleted on the server");
    assert.deepEqual(rollbacks(events), []);
  });

  test("R4: a record shown after the save's state was taken, deleted by a colleague, found missing by the re-read → the board lets go of it; no save or undo creates it again", async () => {
    const small = await makeBoard(ws, "SmallR4", 8);
    const { model, events, adapter } = await tab();
    await open(model, small, ws);
    const gate = deferred();
    fault = (u, init) => (init?.method === "POST" && u.endsWith(`/boards/${small.id}/columns`) ? gate.promise.then(() => fetch(u, init)) : null);
    let z;
    try {
      model.addColumn({ label: "Extra", type: "text" }); const add = model.lastSave;
      z = (await call("POST", `/api/v1/boards/${small.id}/records`, { values: { serial: "SmallR4 late", note: "z" } })).body.record;
      adapter.records.set(z.id, adapter.recordFrom(z));
      model.mergeLoadedRecords(small.id, { records: [adapter.modelRow(adapter.records.get(z.id), adapter.boards.get(small.id))] });
      assert.equal((await call("DELETE", `/api/v1/records/${z.id}?expectedVersion=${z.version}`)).status, 200);
      gate.release(); assert.equal(await add, true);
    } finally { fault = null; }
    await settle(model);
    assert.ok(!model.rows.some((r) => r.id === z.id), "the board let go of it");
    writes = [];
    model.updateCell(model.rows[0].id, "note", "after"); assert.equal(await model.lastSave, true);
    model.undo(); await model.lastSave; model.undo(); await model.lastSave; // back past the column change
    await settle(model);
    assert.equal(creates().length, 0, "nothing created again");
    assert.equal((await call("GET", `/api/v1/records/${z.id}`)).status, 404);
    assert.equal(await serverCount(small.id), 8);
    assert.deepEqual(rollbacks(events).filter((e) => e.code !== "CONFLICT"), []);
  });

  test("R5: a colleague's record found by a re-read is shown when its live update arrives", async () => {
    const small = await makeBoard(ws, "SmallR5", 8);
    const { model, adapter } = await tab();
    await open(model, small, ws);
    const c = (await call("POST", `/api/v1/boards/${small.id}/records`, { values: { serial: "SmallR5 colleague", note: "c" } })).body.record;
    model.addColumn({ label: "Extra", type: "text" }); assert.equal(await model.lastSave, true); // its re-read finds C
    const plan = await adapter.fetchRemote([{ action: "record.created", boardId: small.id, recordId: c.id, workspaceId: ws }]);
    model.applyRemote(adapter.commitRemote(plan).reconcile);
    assert.ok(model.rows.some((r) => r.id === c.id), "the live update shows it");
  });

  test("R6: the re-read by ID asks only for records the board shows (not for pages only an export read)", async () => {
    const big = await makeBoard(ws, "BigR6", BIG);
    const { model } = await tab();
    await open(model, big, ws);
    await model.ensureBoardRecords(big.id, { more: true }); await settle(model);
    const shown = new Set(model.board.records.map((r) => r.id));
    const page = await model.storage.loadFiltered(big.id, { filter: { op: "and", rules: [{ key: "serial", cmp: "startsWith", values: ["BigR6 01"] }] }, limit: 20 });
    const exportOnly = page.ids.filter((id) => !shown.has(id));
    assert.ok(exportOnly.length > 0);
    reads = [];
    model.addColumn({ label: "Extra", type: "text" }); assert.equal(await model.lastSave, true);
    const asked = reads.filter((p) => p.includes("ids=")).flatMap((p) => decodeURIComponent(new URLSearchParams(p.split("?")[1]).get("ids")).split(","));
    assert.ok(asked.length > 0, "the second page was read again by ID");
    assert.deepEqual(asked.filter((id) => exportOnly.includes(id)), [], "no export-only record asked for");
    assert.ok(asked.every((id) => shown.has(id)));
  });

  test("D1: select all reads a server view's pages while a column change's re-read runs → no copies, no deletes; a later edit saves", async () => {
    const big = await makeBoard(ws, "BigD1", BIG);
    // The view is saved before the tab opens (the tab then has the board's current version: the column change isn't refused).
    const view = (await call("PATCH", `/api/v1/boards/${big.id}`, { expectedVersion: big.version, savedViews: [{ name: "BigD1 all", state: { view: "table", filter: { op: "and", rules: [{ key: "serial", cmp: "startsWith", values: ["BigD1"] }] } } }] })).body.board.savedViews[0];
    const { model, events } = await tab();
    await open(model, big, ws);
    model.applyView(view.id); model.syncServerQuery();
    assert.ok(await until(() => model.serverView && model.serverView.total !== null), "the server view counted");
    const viewPage = (u, init) => (init?.method || "GET") === "GET" && u.includes(`/boards/${big.id}/records?`) && u.includes("orderBy="); // a view page (a re-read has no order)
    // Select all's 200-record pages become PAGE-record pages here. Its first page holds the rows already shown; the second
    // stores records not shown yet; the third waits while the column change runs.
    const gate = deferred(); let held = false, later = 0;
    fault = (u, init) => {
      if (!viewPage(u, init)) return null;
      const small = u.replace(/([?&])limit=\d+/, `$1limit=${PAGE}`);
      if (u.includes("cursor=") && (later += 1) === 2) { held = true; return gate.promise.then(() => fetch(small, init)); }
      return fetch(small, init);
    };
    let all;
    try {
      all = model.completeServerView();
      assert.ok(await until(() => held), "select all read a first page and waits for the next");
      model.addColumn({ label: "Extra", type: "text" }); assert.equal(await model.lastSave, true);
      gate.release();
      assert.equal(await all, true);
    } finally { fault = null; }
    await settle(model);
    assert.equal(model.rows.length, BIG, "every record of the view is shown");
    writes = [];
    model.updateCell(model.rows[0].id, "note", "after"); assert.equal(await model.lastSave, true);
    await settle(model);
    assert.equal(creates().length, 0, "no copies created");
    assert.deepEqual(deleted(), [], "nothing deleted");
    assert.equal(await serverCount(big.id), BIG);
    assert.equal(await serverNote(model.rows[0].id), "after");
    assert.deepEqual(rollbacks(events), []);
  });

  // A column change committed, then its re-read fails (500) while the person keeps working: Retry saves all of it.
  async function failAfterColumnChange(small, model, whileHeld) {
    const gate = deferred(); let held = false;
    fault = onReread(small.id, (u, init) => ((held = true), gate.promise.then(fail500)));
    let key, add;
    try {
      key = model.addColumn({ label: "Extra", type: "text" }).key; add = model.lastSave;
      assert.ok(await until(() => held));
      await whileHeld();
      gate.release();
      assert.equal(await add, false, "the save failed");
      await settle(model);
    } finally { fault = null; }
    assert.equal(model.saveState, "error");
    return key;
  }

  test("F1(i): a save fails after its new column committed, with a cell edit and a new row waiting → Retry saves both; the column stays", async () => {
    const small = await makeBoard(ws, "SmallF1", 8);
    const { model } = await tab();
    await open(model, small, ws);
    writes = [];
    const edited = model.rows[1].id; let added;
    const key = await failAfterColumnChange(small, model, async () => {
      model.updateCell(edited, "note", "queued");
      added = model.quickAdd(); model.updateCell(added.id ?? added, "serial", "SmallF1 new");
    });
    assert.ok(model.board.columns.some((c) => c.key === key), "the new column is shown");
    const pending = JSON.parse(model.failure.text).data.workspaces.flatMap((w) => w.boards).find((b) => b.id === small.id);
    assert.equal(pending.records.find((r) => r.id === edited)?.note, "queued", "Retry still has the edit");
    assert.ok(pending.records.some((r) => r.serial === "SmallF1 new"), "Retry still has the new row");
    assert.equal(await model.retryFailedSave(), true, "Retry saves");
    await settle(model);
    assert.equal(model.rows.find((r) => r.id === edited)?.note, "queued");
    assert.ok(model.rows.some((r) => r.serial === "SmallF1 new"));
    assert.ok(!writes.some((w) => w.method === "DELETE" && w.path.includes("/columns/")), "no column DELETE sent");
    assert.ok((await serverColumns(small.id)).includes(key), "the column is still on the server");
    assert.equal(await serverNote(edited), "queued");
    assert.equal(await serverCount(small.id), 9, "the new row once, no copies");
    assert.equal(creates().length, 1);
  });

  test("F1(ii): a save fails after its new column committed, with an unsaved view change → Retry keeps the view", async () => {
    const small = await makeBoard(ws, "SmallF1v", 8);
    const { model } = await tab();
    await open(model, small, ws);
    writes = [];
    const key = await failAfterColumnChange(small, model, async () => { model.createView("F1 view"); });
    const pending = JSON.parse(model.failure.text).data.workspaces.flatMap((w) => w.boards).find((b) => b.id === small.id);
    assert.ok(pending.savedViews.some((v) => v.name === "F1 view"), "Retry still has the view");
    assert.equal(await model.retryFailedSave(), true, "Retry saves");
    await settle(model);
    const board = (await call("GET", `/api/v1/boards/${small.id}`)).body.board;
    assert.ok(board.savedViews.some((v) => v.name === "F1 view"), "the view is saved");
    assert.ok(board.columns.some((c) => c.key === key), "the column is still on the server");
    assert.ok(!writes.some((w) => w.method === "DELETE" && w.path.includes("/columns/")), "no column DELETE sent");
  });
});

// Review of 93fdc4a (N1–N3): records only loaded here stay current; a failed save keeps a newer column edit for Retry.
const serverRecord = async (id) => (await call("GET", `/api/v1/records/${id}`)).body.record;
// A server view saved before the tab opens (the tab then has the board's current version: a column change isn't refused).
const saveView = async (board, prefix) => (await call("PATCH", `/api/v1/boards/${board.id}`, { expectedVersion: board.version, savedViews: [{ name: `${prefix} all`, state: { view: "table", filter: { op: "and", rules: [{ key: "serial", cmp: "startsWith", values: [prefix] }] } } }] })).body.board.savedViews[0];
async function applyServerView(model, board, ws, view) {
  await open(model, board, ws);
  model.applyView(view.id); model.syncServerQuery();
  assert.ok(await until(() => model.serverView && model.serverView.total !== null), "the server view counted");
  await settle(model);
}
// An edit of `id` saves with the server's current version (no refusal, nothing created or deleted).
async function editSavesCurrent(model, events, id, boardId) {
  const version = (await serverRecord(id)).version;
  writes = [];
  model.updateCell(id, "note", "edited later");
  const ok = await model.lastSave; await settle(model);
  const sent = patchesOf(id).map((w) => w.body?.expectedVersion);
  assert.deepEqual({ ok, sent, note: await serverNote(id), creates: creates().length, deleted: deleted().length, server: await serverCount(boardId) }, { ok: true, sent: [version], note: "edited later", creates: 0, deleted: 0, server: BIG }, JSON.stringify(rollbacks(events)));
}

describe("Review of 93fdc4a: loaded-only records stay current", () => {
  let ws;
  before(async () => { ws = (await call("POST", "/api/v1/workspaces", { name: "Race N review" })).body.workspace.id; });

  test("N1: an export read the view's pages, a column change rewrote the records, then select all → a row only the export had read saves with its current version", async () => {
    const big = await makeBoard(ws, "BigN1", BIG);
    const view = await saveView(big, "BigN1");
    const { model, events } = await tab();
    await applyServerView(model, big, ws, view);
    const shown = new Set(model.board.records.map((r) => r.id));
    assert.ok(await model.eachMatchingPage(() => {}) > shown.size, "the export read more than the board shows");
    assert.notEqual(model.addColumn({ label: "Extra", type: "text" }), false); assert.equal(await model.lastSave, true);
    assert.equal(await model.completeServerView(), true); await settle(model);
    assert.equal(model.rows.length, BIG);
    const x = model.rows.findLast((r) => !shown.has(r.id)), extra = model.board.columns.find((c) => c.label === "Extra").key;
    assert.ok(x && extra in x, "the row shows the new column's value (the current copy)");
    await editSavesCurrent(model, events, x.id, big.id);
  });

  test("N1 (D1): select all's pages around a column change's re-read → a row from the page read before the change saves with its current version", async () => {
    const big = await makeBoard(ws, "BigN1d", BIG);
    const view = await saveView(big, "BigN1d");
    const { model, events, adapter } = await tab();
    await applyServerView(model, big, ws, view);
    const viewPage = (u, init) => (init?.method || "GET") === "GET" && u.includes(`/boards/${big.id}/records?`) && u.includes("orderBy=");
    const gate = deferred(); let held = false, later = 0;
    fault = (u, init) => {
      if (!viewPage(u, init)) return null;
      const small = u.replace(/([?&])limit=\d+/, `$1limit=${PAGE}`);
      if (u.includes("cursor=") && (later += 1) === 2) { held = true; return gate.promise.then(() => fetch(small, init)); }
      return fetch(small, init);
    };
    let all, early;
    try {
      all = model.completeServerView();
      assert.ok(await until(() => held));
      early = [...adapter.recordAddedAt].filter(([, seq]) => seq === Infinity).map(([id]) => id); // the page read before the change
      assert.ok(early.length > 0);
      model.addColumn({ label: "Extra", type: "text" }); assert.equal(await model.lastSave, true);
      gate.release();
      assert.equal(await all, true);
    } finally { fault = null; }
    await settle(model);
    assert.equal(model.rows.length, BIG);
    await editSavesCurrent(model, events, model.rows.at(-1).id, big.id);
    await editSavesCurrent(model, events, early[early.length - 1], big.id);
  });

  test("N2: a save fails after its options change committed, a newer options edit made meanwhile → the failed state Retry saves keeps the newer edit", async () => {
    const board = (await call("POST", `/api/v1/workspaces/${ws}/boards`, { name: "SmallN2", columns: [...COLUMNS, { key: "stage", label: "Stage", type: "status", options: ["Alpha", "Beta", "Gamma"] }] })).body.board;
    assert.equal((await call("POST", `/api/v1/boards/${board.id}/records/batch`, { records: Array.from({ length: 6 }, (_, j) => ({ values: { serial: `SmallN2 ${j}`, note: "n", stage: "Alpha" } })) })).status, 201);
    const { model } = await tab();
    await open(model, board, ws);
    const first = deferred(), second = deferred(); let n = 0;
    fault = onReread(board.id, (u, init) => ((n = 1), first.promise.then(fail500)));
    const next = fault;
    fault = (u, init) => next(u, init) || ((init?.method || "GET") === "GET" && u.includes(`/boards/${board.id}/records?limit=`) ? ((n = 2), second.promise.then(() => fetch(u, init))) : null);
    let save1, save2;
    try {
      assert.ok(model.editColumnOptions("stage", [{ from: "Alpha", to: "Alpha2" }, { from: "Beta", to: "Beta" }, { from: "Gamma", to: "Gamma" }])); save1 = model.lastSave;
      assert.ok(await until(() => n === 1), "the re-read after the options change is on its way");
      assert.ok(model.editColumnOptions("stage", [{ from: "Alpha2", to: "Alpha3" }, { from: "Beta", to: "Beta" }, { from: "Gamma", to: "Gamma" }])); save2 = model.lastSave;
      first.release();
      assert.equal(await save1, false, "the first save failed");
      const pending = JSON.parse(model.failure.text).data.workspaces.flatMap((w) => w.boards).find((b) => b.id === board.id);
      assert.deepEqual(pending.columns.find((c) => c.key === "stage").options, ["Alpha3", "Beta", "Gamma"], "Retry keeps the newer options edit");
      assert.deepEqual([...model.board.columns.find((c) => c.key === "stage").options], ["Alpha2", "Beta", "Gamma"], "the board shows what the server has");
    } finally { second.release(); fault = null; await save2; await settle(model); }
  });

  test("N3: a batch edit refused as a conflict → the board gets its own rows and the latest copies, not records only an export had read", async () => {
    const big = await makeBoard(ws, "BigN3", BIG);
    const view = await saveView(big, "BigN3");
    const { model, events } = await tab();
    await applyServerView(model, big, ws, view);
    const shown = new Set(model.board.records.map((r) => r.id));
    assert.ok(await model.eachMatchingPage(() => {}) > shown.size, "the export read more than the board shows");
    const [a, b] = model.rows;
    await colleague(b.id, { values: { note: "colleague" } });
    model.bulkUpdate([a.id, b.id], "note", "bulk"); assert.equal(await model.lastSave, false, "refused as a conflict");
    await settle(model);
    assert.equal(rollbacks(events).at(-1)?.code, "CONFLICT");
    assert.deepEqual([...model.board.records.map((r) => r.id).filter((id) => !shown.has(id))], [], "no export-only record put on the board");
    assert.equal(model.board.records.find((r) => r.id === b.id)?.note, "colleague", "the latest copy is shown");
  });
});

// F5: a save refused because someone else changed or deleted the data shows the latest copy; undo steps from before it would
// silently undo that change, so they are cleared (as a live update does).
describe("A conflict / not-found refresh clears undo", () => {
  let ws;
  before(async () => { ws = (await call("POST", "/api/v1/workspaces", { name: "Race undo refresh" })).body.workspace.id; });

  test("F5 (A): a colleague changed R's note, your edit of R's name is refused (409) → Undo doesn't send the old note back", async () => {
    const small = await makeBoard(ws, "SmallF5a", 6);
    const { model, events } = await tab();
    await open(model, small, ws);
    const r = model.rows[0];
    model.updateCell(r.id, "serial", "SmallF5a first"); assert.equal(await model.lastSave, true); // an undo step holding R's note "n"
    await colleague(r.id, { values: { note: "colleague" } });
    model.updateCell(r.id, "serial", "SmallF5a second"); assert.equal(await model.lastSave, false);
    assert.equal(rollbacks(events).at(-1)?.code, "CONFLICT");
    writes = [];
    model.undo(); await model.lastSave; await settle(model);
    assert.equal(sentNote(r.id), false, "no PATCH sent the old note");
    assert.equal(await serverNote(r.id), "colleague");
    assert.equal(model.undoClearedByRemote, true, "undo was cleared");
  });

  test("F5 (B): a batch edit refused (409) brings a colleague's new record N → Undo doesn't delete N", async () => {
    const small = await makeBoard(ws, "SmallF5b", 6);
    const { model, events } = await tab();
    await open(model, small, ws);
    const [a, b] = model.rows;
    model.updateCell(a.id, "serial", "SmallF5b first"); assert.equal(await model.lastSave, true); // an undo step without N
    const n = (await call("POST", `/api/v1/boards/${small.id}/records`, { values: { serial: "SmallF5b colleague", note: "c" } })).body.record;
    await colleague(b.id, { values: { note: "colleague" } });
    model.bulkUpdate([a.id, b.id], "note", "bulk"); assert.equal(await model.lastSave, false);
    assert.equal(rollbacks(events).at(-1)?.code, "CONFLICT");
    assert.ok(model.rows.some((r) => r.id === n.id), "the refresh shows N");
    writes = [];
    model.undo(); await model.lastSave; await settle(model);
    assert.ok(!deleted().includes(n.id), "no DELETE for N");
    assert.equal((await call("GET", `/api/v1/records/${n.id}`)).status, 200);
    assert.equal(await serverCount(small.id), 7);
  });

  test("F5 (C): a colleague deleted R, your edit of R is refused (404) → Undo doesn't create R again", async () => {
    const small = await makeBoard(ws, "SmallF5c", 6);
    const { model, events } = await tab();
    await open(model, small, ws);
    const r = model.rows[0];
    model.updateCell(r.id, "serial", "SmallF5c first"); assert.equal(await model.lastSave, true); // an undo step holding R
    const rec = await serverRecord(r.id);
    assert.equal((await call("DELETE", `/api/v1/records/${r.id}?expectedVersion=${rec.version}`)).status, 200);
    model.updateCell(r.id, "note", "edit"); assert.equal(await model.lastSave, false);
    assert.equal(rollbacks(events).at(-1)?.code, "NOT_FOUND");
    assert.ok(!model.rows.some((row) => row.id === r.id), "the board let go of R");
    writes = [];
    model.undo(); await model.lastSave; await settle(model);
    assert.equal(creates().length, 0, "R not created again");
    assert.equal(await serverCount(small.id), 5);
  });
});

// Follow-up review of 548194d (G1–G4).
const failPatch = (id) => (u, init) => (isPatch(u, init, id) ? fail500() : null);
describe("Follow-up: cleared undo stays cleared; type changes kept", () => {
  let ws;
  before(async () => { ws = (await call("POST", "/api/v1/workspaces", { name: "Race G review" })).body.workspace.id; });

  test("G1: undo cleared by a conflict refresh, then an unrelated save fails (500) → Undo neither sends the old note nor deletes the colleague's record", async () => {
    const small = await makeBoard(ws, "SmallG1", 6);
    const { model, events } = await tab();
    await open(model, small, ws);
    const [a, b, c] = model.rows;
    model.updateCell(a.id, "serial", "SmallG1 first"); assert.equal(await model.lastSave, true); // an undo step without N, b's note "n"
    const n = (await call("POST", `/api/v1/boards/${small.id}/records`, { values: { serial: "SmallG1 colleague", note: "c" } })).body.record;
    await colleague(b.id, { values: { note: "colleague" } });
    model.bulkUpdate([a.id, b.id], "note", "bulk"); assert.equal(await model.lastSave, false);
    assert.equal(rollbacks(events).at(-1)?.code, "CONFLICT");
    fault = failPatch(c.id);
    try { model.updateCell(c.id, "note", "fails"); assert.equal(await model.lastSave, false, "the unrelated save failed"); } finally { fault = null; }
    model.discardFailedSave();
    writes = [];
    model.undo(); await model.lastSave; await settle(model);
    assert.equal(sentNote(b.id), false, "no PATCH sent b's old note");
    assert.ok(!deleted().includes(n.id), "no DELETE for N");
    assert.equal(await serverNote(b.id), "colleague");
    assert.equal((await call("GET", `/api/v1/records/${n.id}`)).status, 200);
  });

  test("G1 (in flight): a save running when a live update clears undo stores no history → a later failed save's rollback brings none back", async () => {
    const small = await makeBoard(ws, "SmallG1f", 6);
    const { model, adapter } = await tab();
    await open(model, small, ws);
    const [a, b, c] = model.rows;
    model.updateCell(a.id, "serial", "SmallG1f first"); assert.equal(await model.lastSave, true);
    writes = [];
    const gate = holdPatch(c.id);
    let held;
    try {
      model.updateCell(c.id, "serial", "SmallG1f held"); held = model.lastSave;
      assert.ok(await until(() => writes.some((w) => w.method === "PATCH" && w.path.endsWith(`/records/${c.id}`))));
      await colleague(b.id, { values: { note: "colleague" } });
      const plan = await adapter.fetchRemote([{ action: "record.updated", boardId: small.id, recordId: b.id, workspaceId: ws }]);
      assert.ok(model.applyRemote(adapter.commitRemote(plan).reconcile), "the live update came in");
      assert.equal(model.history.length, 0, "undo cleared");
      gate.release();
      assert.equal(await held, true);
    } finally { fault = null; }
    fault = failPatch(a.id);
    try { model.updateCell(a.id, "note", "fails"); assert.equal(await model.lastSave, false); } finally { fault = null; }
    model.discardFailedSave();
    writes = [];
    model.undo(); await model.lastSave; await settle(model);
    assert.equal(sentNote(b.id), false, "no PATCH sent b's old note");
    assert.equal(await serverNote(b.id), "colleague");
  });

  for (const type of ["dropdown", "status"]) {
    test(`G2 (${type}): a type change commits, its re-read fails, the failed save is discarded → the next save doesn't convert the column back`, async () => {
      const small = await makeBoard(ws, `SmallG2${type}`, 6);
      const { model, events } = await tab();
      await open(model, small, ws);
      writes = [];
      fault = onReread(small.id, fail500);
      try { assert.ok(model.changeColumnType("note", type)); assert.equal(await model.lastSave, false); } finally { fault = null; }
      const serverType = async () => (await call("GET", `/api/v1/boards/${small.id}`)).body.board.columns.find((c) => c.key === "note").type;
      assert.equal(await serverType(), type, "converted on the server");
      model.discardFailedSave();
      assert.equal(model.board.columns.find((c) => c.key === "note").type, type, "the board shows the new type");
      writes = [];
      const id = model.rows[0].id;
      model.updateCell(id, "serial", "after");
      if (!(await model.lastSave)) { assert.equal(rollbacks(events).at(-1)?.code, "CONFLICT"); model.updateCell(id, "serial", "after"); assert.equal(await model.lastSave, true); }
      await settle(model);
      assert.ok(!writes.some((w) => w.path.includes("/columns/")), "no column change sent");
      assert.equal(await serverType(), type);
    });
  }

  test("G3: a page answered with an older copy than one already here (not shown) keeps the newer copy", async () => {
    const big = await makeBoard(ws, "BigG3", BIG);
    const { model, adapter } = await tab();
    await open(model, big, ws);
    const far = (await call("GET", `/api/v1/boards/${big.id}/records?limit=1000`)).body.items.at(-1);
    assert.ok(!model.rows.some((r) => r.id === far.id));
    const newer = await colleague(far.id, { values: { note: "colleague" } });
    adapter.storeLoaded(newer);
    adapter.storeLoaded(far); // a page that answered before the colleague's change
    assert.equal(adapter.records.get(far.id).version, newer.version);
    assert.equal(adapter.records.get(far.id).values.note, "colleague");
  });

  // Queued saves behind the refused one are cancelled and every model copy loses R, so no ordinary path still holds R once undo is
  // cleared: a state that still has it (as an older snapshot would) is put back here to check the adapter itself refuses it.
  test("G4: R deleted by a colleague, a save of R refused (404) → a later save of a state that still has R doesn't create it again", async () => {
    const small = await makeBoard(ws, "SmallG4", 6);
    const { model } = await tab();
    await open(model, small, ws);
    const [r] = model.rows;
    const withR = model.captureState("a state that still has R");
    const rec = await serverRecord(r.id);
    assert.equal((await call("DELETE", `/api/v1/records/${r.id}?expectedVersion=${rec.version}`)).status, 200);
    model.updateCell(r.id, "note", "edit"); assert.equal(await model.lastSave, false, "refused: R is gone");
    assert.ok(!model.rows.some((row) => row.id === r.id));
    writes = [];
    model.history.push(withR); model.undo(); await model.lastSave;
    assert.equal(creates().length, 0, "R not created again");
    assert.equal(await serverCount(small.id), 5);
    assert.ok(!model.rows.some((row) => row.id === r.id));
  });
});

// Final review of 37143b6 (F1, F2).
describe("Final review: structural saves keep cleared undo cleared; equal versions clear the stale mark", () => {
  let ws;
  before(async () => { ws = (await call("POST", "/api/v1/workspaces", { name: "Race final review" })).body.workspace.id; });

  test("F1: a structural change (applyAfterSave) saving while a live update clears undo → its success doesn't bring the old history back", async () => {
    const small = await makeBoard(ws, "SmallFin1", 6);
    const { model, browser } = await tab();
    await open(model, small, ws);
    model.updateCell(model.rows[0].id, "note", "first"); assert.equal(await model.lastSave, true); // an undo step
    const gate = deferred(); let held = false;
    fault = (u, init) => (init?.method === "POST" && u.endsWith(`/boards/${small.id}/columns`) ? ((held = true), gate.promise.then(() => fetch(u, init))) : null);
    let structural;
    try {
      structural = model.applyAfterSave(() => model.addColumn({ label: "Extra", type: "text" }));
      assert.ok(await until(() => held), "the structural save is on its way");
      const nothing = new browser.window.ResourceReconcile(); nothing.replaceBoard(small.id, {}); // a live update that changed nothing here
      assert.equal(model.applyRemote(nothing), true);
      assert.equal(model.history.length, 0, "undo cleared");
      gate.release();
      assert.equal((await structural).ok, true);
    } finally { fault = null; }
    await settle(model);
    assert.equal(model.history.length, 0, "undo stays cleared");
    assert.equal(model.persisted.history.length, 0, "also in the saved state's history");
    writes = [];
    model.undo(); await model.lastSave; await settle(model);
    assert.deepEqual(writes.map((w) => `${w.method} ${w.path}`), [], "Undo sends nothing");
  });

  test("F2: records a re-read left marked stale but unchanged are read again once, not on every select all", async () => {
    const board = (await call("POST", `/api/v1/workspaces/${ws}/boards`, { name: "BigFin2", columns: [...COLUMNS, { key: "stage", label: "Stage", type: "status", options: ["Alpha", "Beta", "Gamma"] }] })).body.board;
    assert.equal((await call("POST", `/api/v1/boards/${board.id}/records/batch`, { records: Array.from({ length: BIG }, (_, j) => ({ values: { serial: `BigFin2 ${String(j).padStart(4, "0")}`, note: "n", stage: "Alpha" } })) })).status, 201);
    const fresh = (await call("GET", `/api/v1/boards/${board.id}`)).body.board;
    const view = await saveView(fresh, "BigFin2");
    const { model, adapter } = await tab();
    await applyServerView(model, fresh, ws, view);
    const shown = new Set(model.board.records.map((r) => r.id));
    assert.ok(await model.eachMatchingPage(() => {}) > shown.size, "the export read more than the board shows");
    // An option no record uses is renamed: the re-read changes no record, but leaves those only loaded here marked stale.
    assert.ok(model.editColumnOptions("stage", [{ from: "Alpha", to: "Alpha" }, { from: "Beta", to: "Beta" }, { from: "Gamma", to: "Gamma2" }])); assert.equal(await model.lastSave, true);
    const loadedOnly = [...adapter.records.values()].filter((r) => r.boardId === board.id && !shown.has(r.id)).map((r) => adapter.modelRow(r, adapter.boards.get(board.id)));
    assert.ok(loadedOnly.length > 0 && loadedOnly.some((r) => adapter.staleLoaded.has(String(r.id))), "marked stale");
    reads = [];
    await adapter.currentLoaded(board.id, loadedOnly);
    const first = reads.filter((p) => p.includes("ids=")).length;
    reads = [];
    await adapter.currentLoaded(board.id, loadedOnly);
    assert.ok(first > 0, "read again once");
    assert.equal(reads.filter((p) => p.includes("ids=")).length, 0, "not read again a second time");
  });
});

describe("Undo after this tab's own delete: its live update coming back doesn't clear undo; someone else's still does", () => {
  let ws;
  before(async () => { ws = (await call("POST", "/api/v1/workspaces", { name: "Race own delete" })).body.workspace.id; });
  // The live update the server sends every tab (this one too) after a record change, applied as AppController.processRemote does.
  const live = async (model, adapter, events) => model.applyRemote(adapter.commitRemote(await adapter.fetchRemote(events)).reconcile);
  const deletedEvent = (boardId, recordId) => ({ action: "record.deleted", boardId, recordId, workspaceId: ws });
  // The real AppController.processRemote (its class loaded without the bootstrap line) on a stand-in controller for `model`: it
  // waits while a save runs (pendingSaves > 0, retried every 300 ms), then fetches, commits and applies. Drawing is stubbed.
  const controllerFor = (model) => {
    const source = fs.readFileSync(path.resolve(__dirname, "..", "..", "site", "assets", "AppController.js"), "utf8"), bootstrap = 'try { new AppController(document.querySelector("#app")); }';
    assert.ok(source.includes(bootstrap));
    const context = vm.createContext({ window: { location: { search: "" }, addEventListener() {}, dispatchEvent() {} }, console, URL, URLSearchParams, setTimeout, clearTimeout, performance, structuredClone, document: { querySelector: () => null, querySelectorAll: () => [] } });
    vm.runInContext(`${source.slice(0, source.indexOf(bootstrap))}\nglobalThis.AppController = AppController;`, context, { filename: "AppController.js" });
    const ctrl = Object.create(context.AppController.prototype);
    // auth: a signed-in tab (FU-AUTH-POLL: processRemote fetches nothing once the session has ended).
    Object.assign(ctrl, { model, auth: { authenticated: true }, busy: false, remoteQueue: [], rendered: 0, failed: 0 });
    ctrl.renderRemote = () => { ctrl.rendered += 1; }; ctrl.afterRevalidate = () => {}; ctrl.revalidateFailed = () => { ctrl.failed += 1; };
    ctrl.drained = () => until(() => !ctrl.remoteQueue.length && !ctrl.remoteBusy, 8000);
    return ctrl;
  };

  test("U1: own delete of R, then its own record.deleted event → Undo still brings R back (as a new record)", async () => {
    const small = await makeBoard(ws, "SmallU1", 6);
    const { model, adapter } = await tab();
    await open(model, small, ws);
    const r = model.rows[0], serial = r.serial;
    model.remove([r.id]); assert.equal(await model.lastSave, true);
    assert.equal(await serverCount(small.id), 5);
    assert.equal(await live(model, adapter, [deletedEvent(small.id, r.id)]), false, "nothing of someone else's to apply");
    assert.equal(model.history.length, 1, "the deletion can still be undone");
    assert.notEqual(model.undoClearedByRemote, true);
    writes = [];
    assert.equal(model.undo(), "Record deletion undone"); assert.equal(await model.lastSave, true); await settle(model);
    assert.equal(creates().length, 1, "R created again");
    assert.equal(await serverCount(small.id), 6);
    assert.ok(model.rows.some((row) => row.serial === serial), "R is back on the board");
  });

  test("U1b: own batch delete of two records, then their record.deleted events → Undo still brings both back", async () => {
    const small = await makeBoard(ws, "SmallU1b", 6);
    const { model, adapter } = await tab();
    await open(model, small, ws);
    const [a, b] = model.rows;
    model.remove([a.id, b.id]); assert.equal(await model.lastSave, true);
    assert.equal(await serverCount(small.id), 4);
    assert.equal(await live(model, adapter, [deletedEvent(small.id, a.id), deletedEvent(small.id, b.id)]), false);
    assert.equal(model.history.length, 1);
    model.undo(); assert.equal(await model.lastSave, true); await settle(model);
    assert.equal(await serverCount(small.id), 6);
  });

  test("U2: a colleague deletes R → the live update still clears undo and takes R off the board; Undo doesn't create R again", async () => {
    const small = await makeBoard(ws, "SmallU2", 6);
    const { model, adapter } = await tab();
    await open(model, small, ws);
    const [r, s] = model.rows;
    model.updateCell(s.id, "note", "mine"); assert.equal(await model.lastSave, true); // an undo step whose state holds R
    const rec = await serverRecord(r.id);
    assert.equal((await call("DELETE", `/api/v1/records/${r.id}?expectedVersion=${rec.version}`)).status, 200);
    assert.equal(await live(model, adapter, [deletedEvent(small.id, r.id)]), true, "someone else's change applied");
    assert.equal(model.history.length, 0, "undo cleared");
    assert.equal(model.undoClearedByRemote, true);
    assert.ok(!model.rows.some((row) => row.id === r.id), "the board let go of R");
    writes = [];
    model.undo(); await model.lastSave; await settle(model);
    assert.equal(creates().length, 0, "R not created again");
    assert.equal(await serverCount(small.id), 5);
  });

  test("U2c: a colleague deleted R just before this tab's batch delete of R and S (the server skips R: alreadyDeleted) → their live update still clears undo; R isn't created again", async () => {
    const small = await makeBoard(ws, "SmallU2c", 6);
    const { model, adapter } = await tab();
    await open(model, small, ws);
    const [r, s] = model.rows;
    const rec = await serverRecord(r.id);
    assert.equal((await call("DELETE", `/api/v1/records/${r.id}?expectedVersion=${rec.version}`)).status, 200);
    model.remove([r.id, s.id]); assert.equal(await model.lastSave, true, "the batch delete succeeds (R skipped)");
    assert.equal(await serverCount(small.id), 4);
    assert.equal(await live(model, adapter, [deletedEvent(small.id, r.id), deletedEvent(small.id, s.id)]), true, "the colleague's delete is applied");
    assert.equal(model.history.length, 0, "undo cleared");
    writes = [];
    model.undo(); await model.lastSave; await settle(model);
    assert.equal(creates().length, 0, "R not created again");
    assert.equal(await serverCount(small.id), 4);
  });

  test("U4: a save deletes RA on board A, then fails (board B's delete refused, 500) and is rolled back, showing RA again → RA's live update takes the ghost row off; no later save creates it", async () => {
    const boardA = await makeBoard(ws, "SmallU4a", 4), boardB = await makeBoard(ws, "SmallU4b", 4);
    const { model } = await tab();
    await open(model, boardB, ws); await open(model, boardA, ws);
    const boards = model.workspaces.flatMap((w) => w.boards), a = boards.find((b) => b.id === boardA.id), b = boards.find((x) => x.id === boardB.id);
    const [ra] = a.records.splice(0, 1), [rb] = b.records.splice(0, 1); // one save's state with a record gone from each board
    fault = (u, init) => (init?.method === "DELETE" && u.includes(`/records/${rb.id}`) ? fail500() : null);
    try { assert.equal(await model.save({ op: "deleteRecords", boardId: boardA.id, recordIds: [ra.id] }), false, "the save fails after A's delete"); }
    finally { fault = null; }
    assert.equal((await call("GET", `/api/v1/records/${ra.id}`)).status, 404, "RA was deleted on the server");
    assert.ok(model.rows.some((row) => row.id === ra.id), "the rollback shows RA again (a ghost row)");
    model.discardFailedSave();
    const ctrl = controllerFor(model);
    ctrl.remoteQueue.push(deletedEvent(boardA.id, ra.id)); await ctrl.processRemote(); assert.ok(await ctrl.drained());
    assert.ok(!model.rows.some((row) => row.id === ra.id), "RA's live update took the ghost row off");
    writes = [];
    model.updateCell(model.rows[0].id, "note", "U4 later"); assert.equal(await model.lastSave, true); await settle(model);
    assert.equal(creates().length, 0, "RA not created again");
    assert.equal(await serverCount(boardA.id), 3);
  });

  test("U5 (a): own delete's echo arrives while its save is still running (DELETE done on the server, answer held) → processRemote waits; after the save, Undo works and no ghost row", async () => {
    const small = await makeBoard(ws, "SmallU5", 6);
    const { model } = await tab();
    await open(model, small, ws);
    const r = model.rows[0], serial = r.serial;
    const gate = deferred();
    fault = (u, init) => (init?.method === "DELETE" && u.includes(`/records/${r.id}`) ? fetch(u, init).then(async (res) => { await gate.promise; return res; }) : null);
    const ctrl = controllerFor(model);
    let saved;
    try {
      model.remove([r.id]); saved = model.lastSave;
      assert.ok(await until(async () => (await call("GET", `/api/v1/records/${r.id}`)).status === 404), "deleted on the server");
      assert.ok(model.pendingSaves > 0, "the save is still running");
      ctrl.remoteQueue.push(deletedEvent(small.id, r.id)); await ctrl.processRemote();
      assert.equal(ctrl.remoteQueue.length, 1, "the echo waits for the save");
      assert.equal(model.history.length, 1);
    } finally { gate.release(); fault = null; }
    assert.equal(await saved, true); await settle(model);
    assert.ok(await ctrl.drained(), "the echo was processed after the save");
    assert.equal(ctrl.failed, 0);
    assert.equal(model.history.length, 1, "undo kept");
    assert.ok(!model.rows.some((row) => row.id === r.id), "no ghost row");
    writes = [];
    assert.equal(model.undo(), "Record deletion undone"); assert.equal(await model.lastSave, true); await settle(model);
    assert.equal(creates().length, 1); assert.equal(await serverCount(small.id), 6);
    assert.ok(model.rows.some((row) => row.serial === serial));
  });

  test("U6 (b): own delete's echo arrives after its save completed, through processRemote → Undo works", async () => {
    const small = await makeBoard(ws, "SmallU6", 6);
    const { model } = await tab();
    await open(model, small, ws);
    const r = model.rows[0];
    model.remove([r.id]); assert.equal(await model.lastSave, true); await settle(model);
    const ctrl = controllerFor(model);
    ctrl.remoteQueue.push(deletedEvent(small.id, r.id)); await ctrl.processRemote(); assert.ok(await ctrl.drained());
    assert.equal(ctrl.rendered, 0, "nothing of someone else's to show");
    assert.equal(model.history.length, 1, "undo kept");
    writes = [];
    assert.equal(model.undo(), "Record deletion undone"); assert.equal(await model.lastSave, true); await settle(model);
    assert.equal(creates().length, 1); assert.equal(await serverCount(small.id), 6);
  });

  test("U2b: a colleague deleted R just before this tab's delete of R (its DELETE answers 404) → their live update still clears undo; R isn't created again", async () => {
    const small = await makeBoard(ws, "SmallU2b", 6);
    const { model, adapter } = await tab();
    await open(model, small, ws);
    const r = model.rows[0];
    const rec = await serverRecord(r.id);
    assert.equal((await call("DELETE", `/api/v1/records/${r.id}?expectedVersion=${rec.version}`)).status, 200);
    model.remove([r.id]); assert.equal(await model.lastSave, true, "already gone: the delete itself succeeds");
    assert.equal(model.history.length, 1);
    assert.equal(await live(model, adapter, [deletedEvent(small.id, r.id)]), true, "the colleague's delete is applied");
    assert.equal(model.history.length, 0, "undo cleared");
    writes = [];
    model.undo(); await model.lastSave; await settle(model);
    assert.equal(creates().length, 0, "R not created again");
    assert.equal(await serverCount(small.id), 5);
  });

  test("U3: own delete of R, then a colleague edits S and deletes T (one batch of live updates with R's own event) → undo cleared; nothing of theirs undone or revived", async () => {
    const small = await makeBoard(ws, "SmallU3", 6);
    const { model, adapter } = await tab();
    await open(model, small, ws);
    const [r, s, t] = model.rows;
    model.remove([r.id]); assert.equal(await model.lastSave, true);
    await colleague(s.id, { values: { note: "colleague" } });
    const tr = await serverRecord(t.id);
    assert.equal((await call("DELETE", `/api/v1/records/${t.id}?expectedVersion=${tr.version}`)).status, 200);
    assert.equal(await live(model, adapter, [deletedEvent(small.id, r.id), { action: "record.updated", boardId: small.id, recordId: s.id, workspaceId: ws }, deletedEvent(small.id, t.id)]), true);
    assert.equal(model.history.length, 0, "undo cleared by the colleague's changes");
    assert.ok(!model.rows.some((row) => row.id === t.id), "the board let go of T");
    writes = [];
    model.undo(); await model.lastSave; await settle(model);
    assert.equal(creates().length, 0, "neither R nor T created again");
    assert.equal(sentNote(s.id), false, "S's old note not sent back");
    assert.equal(await serverNote(s.id), "colleague");
    assert.equal(await serverCount(small.id), 4);
  });

  test("U3b: own delete of R, its own event applied (undo kept), then a colleague's edit of S arrives → undo cleared then", async () => {
    const small = await makeBoard(ws, "SmallU3b", 6);
    const { model, adapter } = await tab();
    await open(model, small, ws);
    const [r, s] = model.rows;
    model.remove([r.id]); assert.equal(await model.lastSave, true);
    assert.equal(await live(model, adapter, [deletedEvent(small.id, r.id)]), false);
    assert.equal(model.history.length, 1);
    await colleague(s.id, { values: { note: "colleague" } });
    assert.equal(await live(model, adapter, [{ action: "record.updated", boardId: small.id, recordId: s.id, workspaceId: ws }]), true);
    assert.equal(model.history.length, 0, "undo cleared");
    writes = [];
    model.undo(); await model.lastSave; await settle(model);
    assert.equal(creates().length, 0);
    assert.equal(await serverNote(s.id), "colleague");
  });
});
