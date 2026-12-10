// Search navigation against the real API (fake MongoDB, in process): a locate that is cancelled or refused must leave NOTHING in the
// adapter's copy of a board that the model doesn't also have. Before the fix (04e5791), ResourceApiAdapter.locateRecord stored the
// record as soon as GET /records/:id answered; when AppController.openSearchResult then stopped (a newer selection, Back before the
// answer, the person moved on, an archived record or board, a load error), the adapter held a record the model's board didn't:
// the next edit on that board failed ("would have removed shared data") and a delete there also sent a DELETE for the located
// record. Here the browser model follows the same steps as openSearchResult (locate; adopt + merge in one step only when it goes
// ahead). Also: a located record merged into a partly loaded board is edited as an UPDATE with its version. Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { startMongoApp, api } = require("./helpers");
const { loadBrowser } = require("./support/browser-model");

const COLUMNS = [{ key: "serial", label: "Name", type: "text", required: true }, { key: "note", label: "Note", type: "text" }];
let app, log = [];
const call = (method, p, body) => api(app.url, method, p, body);
const fetchImpl = (u, init) => { log.push({ method: init?.method || "GET", url: String(u), body: init?.body ? JSON.parse(init.body) : null }); return fetch(u, init); };
const until = async (check, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await new Promise((r) => setTimeout(r, 10)); } return false; };

before(async () => { app = await startMongoApp(); });
after(async () => { await app.close(); });

describe("A cancelled or refused locate leaves no orphan; a merged record saves as an update", () => {
  let ws, board, archivedBoard;
  before(async () => {
    ws = (await call("POST", "/api/v1/workspaces", { name: "Locate" })).body.workspace.id;
    board = (await call("POST", `/api/v1/workspaces/${ws}/boards`, { name: "Paged", columns: COLUMNS })).body.board;
    assert.equal((await call("POST", `/api/v1/boards/${board.id}/records/batch`, { records: Array.from({ length: 300 }, (_, i) => ({ values: { serial: `Paged ${String(i).padStart(3, "0")}`, note: "n" } })) })).status, 201);
    archivedBoard = (await call("POST", `/api/v1/workspaces/${ws}/boards`, { name: "Shelved", columns: COLUMNS })).body.board;
    assert.equal((await call("POST", `/api/v1/boards/${archivedBoard.id}/records`, { values: { serial: "Shelved 1" } })).status, 201);
    const shelf = (await call("GET", `/api/v1/boards/${archivedBoard.id}`)).body.board;
    assert.equal((await call("PATCH", `/api/v1/boards/${archivedBoard.id}`, { expectedVersion: shelf.version, archived: true })).status, 200);
  });
  // One browser tab with the board open and only its first page (100 of 300) loaded.
  async function tab() {
    const browser = loadBrowser();
    browser.window.ResourceApiAdapter.FULL_LOAD_LIMIT = 100; browser.window.ResourceApiAdapter.PAGE_SIZE = 100;
    const model = browser.newResourceModel({ baseUrl: `${app.url}/api/v1`, fetchImpl, timeoutMs: 5000 });
    await model.init();
    model.openBoard(board.id, ws);
    assert.ok(await until(() => !["loading", "none"].includes(model.boardLoadState(board.id).state)));
    await model.lastSave; await model.storage.queue;
    assert.equal(model.boardLoadState(board.id).state, "partial");
    assert.equal(model.rows.length, 100);
    return { model, adapter: model.storage.adapter, window: browser.window };
  }
  const items = async () => (await call("GET", `/api/v1/boards/${board.id}/records?limit=500`)).body.items;
  const unloaded = async (model, n) => { const here = new Set(model.rows.map((r) => String(r.id))); return (await items()).filter((r) => !here.has(r.id)).slice(0, n); };
  // After the cancelled / refused locate: an unrelated edit on the same board saves, and a delete sends exactly one DELETE.
  async function editAndDeleteStillWork(model, located) {
    const [edit, gone] = model.rows.filter((r) => !located.includes(String(r.id)));
    log = [];
    model.updateCell(edit.id, "note", `edited ${Date.now()}`);
    assert.equal(await model.lastSave, true, `an unrelated edit saves (${model.saveError?.message || model.failure?.error?.message || ""})`);
    assert.equal(model.saveState === "error", false);
    log = [];
    model.remove([gone.id]);
    assert.equal(await model.lastSave, true, "the delete saves");
    const deletes = log.filter((r) => r.method === "DELETE");
    assert.equal(deletes.length, 1, `exactly one DELETE (${JSON.stringify(deletes.map((d) => d.url))})`);
    assert.match(deletes[0].url, new RegExp(`/records/${gone.id}(\\?|$)`));
    for (const id of located) assert.equal((await call("GET", `/api/v1/records/${id}`)).status, 200, "the located record is untouched on the server");
  }

  test("abandoned (Back before the answer, or the person moved on): located, never merged", async () => {
    const { model, adapter } = await tab();
    const [target] = await unloaded(model, 1);
    const found = await adapter.locateRecord(target.id); // openSearchResult stops here (place changed / !live())
    assert.equal((found.record || found.row).id, target.id);
    await editAndDeleteStillWork(model, [target.id]); // the consequence first: this is what failed before the fix
    assert.equal(adapter.records.has(target.id), false, "nothing stored for a locate that didn't go ahead");
  });
  test("rapid A then B: A's answer arrives after B started (ignored); B merged", async () => {
    const { model, adapter } = await tab();
    const [a, b] = await unloaded(model, 2);
    const [foundA, foundB] = await Promise.all([adapter.locateRecord(a.id), adapter.locateRecord(b.id)]);
    assert.ok(foundA.record);
    const row = adapter.adoptLocatedRecord(foundB.record); model.mergeLoadedRecords(board.id, { records: [row], activity: null }); // B only
    assert.equal(adapter.records.has(a.id), false, "A left nothing behind");
    assert.ok(model.rows.some((r) => r.id === b.id) && adapter.records.has(b.id), "B in both copies");
    await editAndDeleteStillWork(model, [a.id, b.id]);
  });
  test("an archived record on the partly loaded board: refused (archived message), nothing merged", async () => {
    const { model, adapter } = await tab();
    const [target] = await unloaded(model, 1);
    const current = (await call("GET", `/api/v1/records/${target.id}`)).body.record;
    assert.equal((await call("PATCH", `/api/v1/records/${target.id}`, { expectedVersion: current.version, archived: true })).status, 200);
    const found = await adapter.locateRecord(target.id);
    assert.equal(found.archived, true);
    await editAndDeleteStillWork(model, [target.id]); // openSearchResult stops at the archived message: nothing merged
    assert.equal(adapter.records.has(target.id), false);
    assert.equal(adapter.adoptLocatedRecord(found.record), null, "an archived record is never adopted");
  });
  test("a record on an archived board: refused before merging, nothing stored", async () => {
    const { model, adapter } = await tab();
    const shelved = (await call("GET", `/api/v1/boards/${archivedBoard.id}/records?limit=5`)).body.items[0];
    const found = await adapter.locateRecord(shelved.id); // openSearchResult: "That board is no longer available." once archived
    await editAndDeleteStillWork(model, [shelved.id]);
    assert.equal(adapter.records.has(shelved.id), false);
    assert.equal(found.archived, false);
  });
  test("a located record merged into the partly loaded board is edited as an update with its version", async () => {
    const { model, adapter } = await tab();
    const [target] = await unloaded(model, 1);
    const found = await adapter.locateRecord(target.id);
    const row = adapter.adoptLocatedRecord(found.record);
    model.mergeLoadedRecords(board.id, { records: [row], activity: null });
    const count = (await items()).length;
    log = [];
    model.updateCell(target.id, "note", "edited after locate");
    assert.equal(await model.lastSave, true);
    const writes = log.filter((r) => r.method !== "GET");
    assert.equal(writes.length, 1, `one write (${JSON.stringify(writes.map((w) => `${w.method} ${w.url}`))})`);
    assert.equal(writes[0].method, "PATCH"); assert.match(writes[0].url, new RegExp(`/records/${target.id}$`));
    assert.equal(writes[0].body.expectedVersion, found.record.version, "expectedVersion = the located record's version");
    assert.equal((await call("GET", `/api/v1/records/${target.id}`)).body.record.values.note, "edited after locate");
    assert.equal((await items()).length, count, "nothing removed");
  });
});
