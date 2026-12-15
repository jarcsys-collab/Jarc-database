// O-1 / O-3 (model level): which typed cell values a failed save holds ("pending cells", BoardModel.failure.cells), and the
// copies BoardModel hands to the controller when they stop being pending without being saved (jarc-kept-edits, or
// jarc-rollback detail.keptEdits). The unchanged browser model (resource mode) against the real API on the fake MongoDB, with
// failures injected at fetch. Synthetic data only. The UI around it (marker, save status, Review) is covered by
// o1-pending-edit-repro-browser.test.js and o3-conflict-repro-browser.test.js.
// Rules checked: copies only — nothing is re-sent, retried or applied by itself; version checks untouched; a value the newer save
// stored itself (Retry) is not copied.
const { test, describe, before, after } = require("node:test");
const strict = require("node:assert/strict");
// The browser model's objects and arrays come from another vm realm: deepEqual compares them as plain JSON (a strict deep
// comparison would also compare their prototypes, which never match across realms).
const plain = (x) => (x === undefined ? x : JSON.parse(JSON.stringify(x)));
const assert = Object.assign((...a) => strict(...a), strict, { deepEqual: (a, b, m) => strict.deepEqual(plain(a), plain(b), m) });
const fs = require("fs"), path = require("path"), vm = require("vm");
const { startMongoApp, api } = require("./helpers");
const { loadBrowser } = require("./support/browser-model");

const COLUMNS = [{ key: "serial", label: "Name", type: "text", required: true }, { key: "note", label: "Note", type: "text" }];
let app, fault = null, ws;
const call = (method, p, body) => api(app.url, method, p, body);
const fetchImpl = (u, init) => fault?.(String(u), init) || fetch(u, init);
const json = (status, code) => Promise.resolve(new Response(JSON.stringify({ error: { code, message: "refused" } }), { status, headers: { "Content-Type": "application/json" } }));
const isPatch = (u, init) => init?.method === "PATCH" && /\/records(\/[^/?]+)?$/.test(new URL(u).pathname);
const until = async (check, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await new Promise((r) => setTimeout(r, 10)); } return false; };
const sent = []; // every record PATCH body a model sent (or tried to send)
const watch = (answer = null) => { fault = (u, init) => { if (!isPatch(u, init)) return null; sent.push(String(init.body || "")); return answer ? answer() : null; }; };

async function makeBoard(name) {
  const board = (await call("POST", `/api/v1/workspaces/${ws}/boards`, { name, columns: COLUMNS })).body.board;
  assert.equal((await call("POST", `/api/v1/boards/${board.id}/records/batch`, { records: Array.from({ length: 4 }, (_, i) => ({ values: { serial: `${name} R-${i}`, note: "n" } })) })).status, 201);
  return board;
}
async function tab(name) {
  const board = await makeBoard(name);
  const browser = loadBrowser();
  const model = browser.newResourceModel({ baseUrl: `${app.url}/api/v1`, fetchImpl, timeoutMs: 5000 });
  await model.init();
  model.openBoard(board.id, ws);
  assert.ok(await until(() => !["loading", "none"].includes(model.boardLoadState(board.id).state)));
  await model.lastSave; await model.storage.queue;
  watch();
  return { model, browser, events: browser.events, board, rows: model.rows.slice().sort((a, b) => String(a.serial).localeCompare(String(b.serial))) };
}
const kept = (events) => events.filter((e) => e.type === "jarc-kept-edits").flatMap((e) => e.detail.entries);
const lastRollback = (events) => events.filter((e) => e.type === "jarc-rollback").at(-1)?.detail;
const serverRecord = async (id) => (await call("GET", `/api/v1/records/${id}`)).body.record;
const sentWith = (value) => sent.filter((b) => b.includes(value)).length;
const pick = (e) => ({ yours: e.yours, now: e.now, deleted: e.deleted, conflict: e.conflict, reason: e.reason, label: e.label, recordName: e.recordName });

before(async () => { app = await startMongoApp(); ws = (await call("POST", "/api/v1/workspaces", { name: "Kept edits" })).body.workspace.id; });
after(async () => { fault = null; await app.close(); });

describe("O-1 / O-3: pending cells and kept copies (BoardModel)", () => {
  test("a failed cell edit names its cell (marker, summary); a newer successful save keeps a copy of the typed value, never re-sent", async () => {
    const { model, events, rows: [r0, r1] } = await tab("K1");
    watch(() => json(500, "INTERNAL_ERROR"));
    model.updateCell(r0.id, "note", "Typed-K1"); assert.equal(await model.lastSave, false);
    watch();
    assert.equal(model.saveState, "error");
    assert.deepEqual(model.failure.cells.map((c) => [String(c.recordId), c.field, c.value]), [[String(r0.id), "note", "Typed-K1"]]);
    assert.deepEqual({ ...model.pendingMark(r0.id, "note") }, { text: "Typed-K1", unconfirmed: false });
    assert.equal(model.pendingMark(r1.id, "note"), null, "only the refused cell is marked");
    assert.equal(model.pendingMark(r0.id, "serial"), null);
    assert.deepEqual({ ...model.pendingSummary() }, { count: 1, label: "Note", record: r0.serial, value: "Typed-K1", unconfirmed: false });
    assert.equal(model.rows.find((r) => r.id === r0.id).note, "n", "the cell still shows the saved value");
    model.updateCell(r1.id, "note", "Other-K1"); assert.equal(await model.lastSave, true);
    assert.equal(model.failure, null, "Retry is no longer offered (unchanged)");
    assert.equal(model.pendingMark(r0.id, "note"), null, "the marker goes");
    assert.deepEqual(kept(events).map(pick), [{ yours: "Typed-K1", now: "n", deleted: false, conflict: false, reason: "superseded", label: "Note", recordName: r0.serial }]);
    assert.equal((await serverRecord(r0.id)).values.note, "n", "never saved by itself");
    assert.equal(sentWith("Typed-K1"), 1, "sent once (the failed attempt), never again");
  });

  test("typing the same cell again (saved) replaces the pending value on purpose: nothing is copied", async () => {
    const { model, events, rows: [r0] } = await tab("K9");
    watch(() => json(500, "INTERNAL_ERROR"));
    model.updateCell(r0.id, "note", "Typed-K9"); assert.equal(await model.lastSave, false);
    watch();
    model.updateCell(r0.id, "note", "Retyped-K9"); assert.equal(await model.lastSave, true);
    assert.equal(model.failure, null);
    assert.deepEqual(kept(events), []);
    assert.equal((await serverRecord(r0.id)).values.note, "Retyped-K9");
  });

  test("Retry that succeeds keeps nothing: the newer save stored the pending value itself", async () => {
    const { model, events, rows: [r0] } = await tab("K2");
    watch(() => json(500, "INTERNAL_ERROR"));
    model.updateCell(r0.id, "note", "Typed-K2"); assert.equal(await model.lastSave, false);
    watch();
    assert.equal(await model.retryFailedSave(), true);
    assert.equal(model.failure, null);
    assert.deepEqual(kept(events), [], "nothing copied");
    assert.equal((await serverRecord(r0.id)).values.note, "Typed-K2");
  });

  test("a second failure replaces the first: the first typed value is copied (reason replaced); Retry sends only the latest attempt (unchanged)", async () => {
    const { model, events, rows: [r0, r1] } = await tab("K3");
    watch(() => json(500, "INTERNAL_ERROR"));
    model.updateCell(r0.id, "note", "Typed-K3"); assert.equal(await model.lastSave, false);
    model.updateCell(r1.id, "note", "Other-K3"); assert.equal(await model.lastSave, false);
    watch();
    const detail = lastRollback(events);
    assert.deepEqual((detail.keptEdits || []).map(pick), [{ yours: "Typed-K3", now: "n", deleted: false, conflict: false, reason: "replaced", label: "Note", recordName: r0.serial }]);
    assert.deepEqual(model.failure.cells.map((c) => c.value), ["Other-K3"], "the new failure names only its own cell");
    assert.equal(model.pendingMark(r0.id, "note"), null);
    assert.equal(await model.retryFailedSave(), true);
    assert.equal((await serverRecord(r1.id)).values.note, "Other-K3");
    assert.equal((await serverRecord(r0.id)).values.note, "n", "what Retry sends is unchanged: only the latest attempt");
  });

  test("Undo while a failed edit waits: the undo is saved and the typed value is copied (reason undo)", async () => {
    const { model, events, rows: [r0, r1] } = await tab("K4");
    model.updateCell(r1.id, "note", "Earlier-K4"); assert.equal(await model.lastSave, true);
    watch(() => json(500, "INTERNAL_ERROR"));
    model.updateCell(r0.id, "note", "Typed-K4"); assert.equal(await model.lastSave, false);
    watch();
    model.undo(); assert.equal(await model.lastSave, true);
    assert.equal((await serverRecord(r1.id)).values.note, "n", "Undo reverted the earlier, saved edit (unchanged)");
    assert.deepEqual(kept(events).map((e) => [e.yours, e.reason, e.conflict]), [["Typed-K4", "undo", false]]);
    assert.equal((await serverRecord(r0.id)).values.note, "n");
  });

  test("O-3: a stale edit (409) — the server keeps their value, one PATCH only; the typed value is copied as a conflict with their value", async () => {
    const { model, events, rows: [r0] } = await tab("K5");
    const before = await serverRecord(r0.id);
    assert.equal((await call("PATCH", `/api/v1/records/${r0.id}`, { expectedVersion: before.version, values: { note: "Theirs-K5" } })).status, 200);
    sent.length = 0;
    model.updateCell(r0.id, "note", "Typed-K5"); assert.equal(await model.lastSave, false);
    const detail = lastRollback(events);
    assert.equal(detail.code, "CONFLICT"); assert.equal(detail.refreshed, true);
    assert.deepEqual((detail.keptEdits || []).map(pick), [{ yours: "Typed-K5", now: "Theirs-K5", deleted: false, conflict: true, reason: "conflict", label: "Note", recordName: r0.serial }]);
    assert.equal(model.failure, null, "nothing pending, no Retry (unchanged)");
    assert.equal(model.saveState, "saved");
    assert.equal(model.rows.find((r) => r.id === r0.id).note, "Theirs-K5", "their version is shown");
    const after = await serverRecord(r0.id);
    assert.equal(after.values.note, "Theirs-K5"); assert.equal(after.version, before.version + 1, "never overwritten");
    assert.equal(sentWith("Typed-K5"), 1, "sent once, version-checked, never again");
  });

  test("O-3: the record was deleted (404) — the typed value is copied as deleted; nothing is re-created", async () => {
    const { model, events, rows: [r0] } = await tab("K6");
    const before = await serverRecord(r0.id);
    assert.ok([200, 204].includes((await call("DELETE", `/api/v1/records/${r0.id}?expectedVersion=${before.version}`)).status));
    model.updateCell(r0.id, "note", "Typed-K6"); assert.equal(await model.lastSave, false);
    const detail = lastRollback(events);
    assert.equal(detail.code, "NOT_FOUND");
    assert.deepEqual((detail.keptEdits || []).map((e) => [e.yours, e.now, e.deleted, e.conflict]), [["Typed-K6", null, true, true]]);
    assert.equal(model.failure, null);
    assert.equal(model.rows.some((r) => r.id === r0.id), false);
  });

  test("O-1: a Retry that ends in a 409 copies the typed value as a conflict; no automatic re-send", async () => {
    const { model, events, rows: [r0] } = await tab("K7");
    watch(() => json(500, "INTERNAL_ERROR"));
    model.updateCell(r0.id, "note", "Typed-K7"); assert.equal(await model.lastSave, false);
    watch();
    const before = await serverRecord(r0.id);
    assert.equal((await call("PATCH", `/api/v1/records/${r0.id}`, { expectedVersion: before.version, values: { note: "Theirs-K7" } })).status, 200);
    assert.equal(await model.retryFailedSave(), false);
    assert.deepEqual((lastRollback(events).keptEdits || []).map((e) => [e.yours, e.now, e.conflict]), [["Typed-K7", "Theirs-K7", true]]);
    assert.equal(model.failure, null);
    assert.equal((await serverRecord(r0.id)).values.note, "Theirs-K7");
    assert.equal(sentWith("Typed-K7"), 2, "the failed attempt and the one manual Retry");
  });

  test("O-1: an unconfirmed save (non-JSON 5xx) marks its cell as unconfirmed, distinct from a failed one", async () => {
    const { model, rows: [r0] } = await tab("K8");
    watch(() => Promise.resolve(new Response("<html>Internal Server Error</html>", { status: 500, headers: { "Content-Type": "text/html" } })));
    model.updateCell(r0.id, "note", "Typed-K8"); assert.equal(await model.lastSave, false);
    watch();
    assert.equal(model.saveState, "error");
    assert.deepEqual({ ...model.pendingMark(r0.id, "note") }, { text: "Typed-K8", unconfirmed: true });
    assert.equal(model.pendingSummary().unconfirmed, true);
  });

  // Review round 2, M1: the failure holds everything Retry would send, not only the failed change's cells. Here X fails while Y
  // (another record) waits behind it; Y is cancelled (StorageService.commit) and stays in the failed state. A colleague's live
  // update then replaces X's record: X is copied as a conflict, but the failure and Retry stay for Y, and the status names Y.
  test("M1: X fails, Y queued and cancelled; a live update replaces X — Retry is still offered and still sends Y; the status names Y", async () => {
    const { model, browser, events, board, rows: [r0, r1] } = await tab("K10");
    let release; const gate = new Promise((r) => { release = r; });
    watch(() => gate.then(() => new Response(JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "refused" } }), { status: 500, headers: { "Content-Type": "application/json" } })));
    model.updateCell(r0.id, "note", "Typed-X-K10"); const x = model.lastSave;
    assert.ok(await until(() => sent.some((b) => b.includes("Typed-X-K10"))), "X is on its way");
    model.updateCell(r1.id, "note", "Typed-Y-K10"); const y = model.lastSave;
    release();
    assert.equal(await x, false); assert.equal(await y, false, "Y was cancelled behind X");
    watch();
    assert.equal(sentWith("Typed-Y-K10"), 0, "Y was never sent");
    assert.deepEqual(model.failure.cells.map((c) => [String(c.recordId), c.value]), [[String(r0.id), "Typed-X-K10"], [String(r1.id), "Typed-Y-K10"]], "both cells Retry would send, X (the failed change) first");
    assert.equal(model.pendingSummary().count, 2);
    // A colleague changes X's record; its live update reaches this tab.
    const before = await serverRecord(r0.id);
    assert.equal((await call("PATCH", `/api/v1/records/${r0.id}`, { expectedVersion: before.version, values: { note: "Theirs-K10" } })).status, 200);
    const adapter = model.storage.adapter;
    assert.equal(model.applyRemote(adapter.commitRemote(await adapter.fetchRemote([{ action: "record.updated", boardId: board.id, recordId: r0.id, workspaceId: ws }])).reconcile), true);
    assert.notEqual(model.failure, null, "the failure stays: Y is still waiting for Retry");
    assert.equal(model.saveState, "error");
    assert.deepEqual(model.failure.cells.map((c) => [String(c.recordId), c.value]), [[String(r1.id), "Typed-Y-K10"]]);
    assert.deepEqual({ ...model.pendingSummary() }, { count: 1, label: "Note", record: r1.serial, value: "Typed-Y-K10", unconfirmed: false }, "the status names what Retry will send");
    assert.equal(model.pendingMark(r0.id, "note"), null, "X is no longer marked");
    assert.equal(model.pendingMark(r1.id, "note").text, "Typed-Y-K10");
    assert.deepEqual(kept(events).map((e) => [e.yours, e.now, e.conflict, e.reason]), [["Typed-X-K10", "Theirs-K10", true, "live"]]);
    assert.equal(await model.retryFailedSave(), true, "one manual Retry");
    assert.equal((await serverRecord(r1.id)).values.note, "Typed-Y-K10", "Retry still sends Y");
    assert.equal((await serverRecord(r0.id)).values.note, "Theirs-K10", "the colleague's value is never overwritten");
    assert.equal(sentWith("Typed-X-K10"), 1, "X is never sent again");
    // Kept values are in memory only: nothing of them in this browser's storage (the board cache isn't used in this harness).
    const stored = [...browser.localStorage.store.values(), ...browser.window.sessionStorage.store.values()].join("\n");
    assert.equal(stored.includes("Typed-X-K10"), false, "the kept value is not in localStorage or sessionStorage");
    assert.equal(model.storage.adapter.cache ?? null, null);
  });

  // Review round 3: record order is a difference too (Retry sends it as positions, ResourceApiAdapter.syncRecords).
  test("M1: a reorder queued behind a failed cell edit (cancelled), then a live update replaces that cell — Retry stays and sends the order", async () => {
    const { model, events, board } = await tab("K14");
    model.manualSort = true;
    assert.ok(model.reorderRecord(model.rows[3].id, model.rows[0].id, "before")); assert.equal(await model.lastSave, true, "manual order saved first");
    const [rX, , rB, rC] = model.rows.slice();
    let release; const gate = new Promise((r) => { release = r; });
    watch(() => gate.then(() => new Response(JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "refused" } }), { status: 500, headers: { "Content-Type": "application/json" } })));
    model.updateCell(rX.id, "note", "Typed-X-K14"); const x = model.lastSave;
    assert.ok(await until(() => sent.some((b) => b.includes("Typed-X-K14"))), "X is on its way");
    assert.ok(model.reorderRecord(rC.id, rB.id, "before")); const y = model.lastSave;
    const wanted = model.rows.map((r) => String(r.id));
    release();
    assert.equal(await x, false); assert.equal(await y, false, "the reorder was cancelled behind X");
    watch();
    assert.deepEqual(model.failure.cells.map((c) => c.value), ["Typed-X-K14"]);
    assert.equal(model.failure.other, 1, "the order counts as a difference");
    const before = await serverRecord(rX.id);
    assert.equal((await call("PATCH", `/api/v1/records/${rX.id}`, { expectedVersion: before.version, values: { note: "Theirs-K14" } })).status, 200);
    const adapter = model.storage.adapter;
    model.applyRemote(adapter.commitRemote(await adapter.fetchRemote([{ action: "record.updated", boardId: board.id, recordId: rX.id, workspaceId: ws }])).reconcile);
    assert.notEqual(model.failure, null, "the failure stays: the reorder still waits for Retry");
    assert.equal(model.saveState, "error");
    assert.deepEqual(model.failure.cells, []);
    assert.deepEqual(kept(events).map((e) => [e.yours, e.now, e.conflict, e.reason]), [["Typed-X-K14", "Theirs-K14", true, "live"]]);
    sent.length = 0;
    assert.equal(await model.retryFailedSave(), true, "one manual Retry");
    assert.ok(sent.some((b) => b.includes("position")), "Retry sends positions");
    assert.equal(sentWith("Typed-X-K14"), 0, "X is never sent again");
    assert.equal((await serverRecord(rX.id)).values.note, "Theirs-K14");
    const fresh = loadBrowser().newResourceModel({ baseUrl: `${app.url}/api/v1`, fetchImpl: fetch, timeoutMs: 5000 });
    await fresh.init(); fresh.openBoard(board.id, ws);
    assert.ok(await until(() => !["loading", "none"].includes(fresh.boardLoadState(board.id).state)));
    fresh.manualSort = true;
    assert.deepEqual(fresh.rows.map((r) => String(r.id)), wanted, "the order survives on the server");
  });

  test("M1: a live update that replaces the only pending cell (nothing else differs) ends the failure: no Retry left", async () => {
    const { model, events, board, rows: [r0] } = await tab("K12");
    watch(() => json(500, "INTERNAL_ERROR"));
    model.updateCell(r0.id, "note", "Typed-K12"); assert.equal(await model.lastSave, false);
    watch();
    const before = await serverRecord(r0.id);
    assert.equal((await call("PATCH", `/api/v1/records/${r0.id}`, { expectedVersion: before.version, values: { note: "Theirs-K12" } })).status, 200);
    const adapter = model.storage.adapter;
    model.applyRemote(adapter.commitRemote(await adapter.fetchRemote([{ action: "record.updated", boardId: board.id, recordId: r0.id, workspaceId: ws }])).reconcile);
    assert.equal(model.failure, null);
    assert.equal(model.saveState, "saved");
    assert.deepEqual(kept(events).map((e) => [e.yours, e.now, e.conflict, e.reason]), [["Typed-K12", "Theirs-K12", true, "live"]]);
  });

  // Review round 2, M2 (PE-1): a value from a save JARC couldn't confirm is copied with unconfirmed: true (the wording is the
  // controller's, checked below).
  test("M2: an unconfirmed failure superseded by a newer save: its copy is marked unconfirmed", async () => {
    const { model, events, rows: [r0, r1] } = await tab("K11");
    watch(() => Promise.resolve(new Response("<html>Internal Server Error</html>", { status: 500, headers: { "Content-Type": "text/html" } })));
    model.updateCell(r0.id, "note", "Typed-K11"); assert.equal(await model.lastSave, false);
    watch();
    model.updateCell(r1.id, "note", "Other-K11"); assert.equal(await model.lastSave, true);
    assert.deepEqual(kept(events).map((e) => [e.yours, e.reason, e.conflict, e.unconfirmed]), [["Typed-K11", "superseded", false, true]]);
  });

  test("Redo saves are labelled redo (the kept copy's reason), Undo saves undo", async () => {
    const { model, rows: [r1] } = await tab("K13");
    const reasons = [], commit = model.storage.commit.bind(model.storage);
    model.storage.commit = (change, state) => { reasons.push(change.reason ?? null); return commit(change, state); };
    model.updateCell(r1.id, "note", "Earlier-K13"); assert.equal(await model.lastSave, true);
    model.undo(); assert.equal(await model.lastSave, true);
    model.redo(); assert.equal(await model.lastSave, true);
    assert.deepEqual(reasons.filter(Boolean), ["undo", "redo"]);
    assert.equal((await serverRecord(r1.id)).values.note, "Earlier-K13");
  });
});

// The controller side of the kept values (no server, no browser): AppController with AppView in a vm context, a stand-in model
// and a stand-in save-status button. Synthetic values only.
describe("O-1 / O-3: kept values in the controller — wording (M2), cap, and clearing when the session ends", () => {
  const ASSETS = path.resolve(__dirname, "..", "..", "site", "assets");
  const load = () => {
    const window = { location: { search: "", origin: "http://jarc.invalid" }, localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} }, dispatchEvent() {}, addEventListener() {} };
    const context = vm.createContext({
      window, console, Intl, Date, URL, URLSearchParams, AbortController, encodeURIComponent, JSON, Map, Set, setTimeout, clearTimeout, structuredClone, crypto: globalThis.crypto, navigator: { onLine: true },
      document: { documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: () => null, querySelectorAll: () => [], body: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false } } },
      CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } }
    });
    context.window = Object.assign(context, window);
    for (const file of ["ColumnTypes.js", "IconLibrary.js", "AppView.js", "ResourceApiAdapter.js", "StorageService.js", "BoardModel.js"]) vm.runInContext(fs.readFileSync(path.join(ASSETS, file), "utf8"), context, { filename: file });
    const source = fs.readFileSync(path.join(ASSETS, "AppController.js"), "utf8"), bootstrap = 'try { new AppController(document.querySelector("#app")); }';
    strict.ok(source.includes(bootstrap));
    vm.runInContext(`${source.slice(0, source.indexOf(bootstrap))}\nglobalThis.AppController = AppController;`, context, { filename: "AppController.js" });
    return context;
  };
  const ctx = load();
  const controller = () => {
    const c = Object.create(ctx.AppController.prototype);
    const button = { dataset: {}, classList: { toggle() {} }, innerHTML: "", title: "", setAttribute(k, v) { this[k] = v; } };
    const view = new ctx.AppView({ innerHTML: "" });
    view.overlay = (html) => { c.overlayHtml = html; }; view.toast = (text) => { c.toasts.push(text); return null; }; view.play = () => {};
    Object.assign(c, { button, view, toasts: [], ready: true, busy: false, auth: { authenticated: true }, entraGate: null, entra: null,
      root: { querySelector: (s) => (s === ".save-state" ? button : null), querySelectorAll: () => [] },
      model: { saveState: "saved", storage: { adapter: { mode: "resource" }, stopChecks() {} }, pendingSummary: () => null, pendingMark: () => null, idOf: (x) => x } });
    return c;
  };
  const entry = (n, extra = {}) => ({ id: `b1|r${n}|note`, boardId: "b1", boardName: "Synthetic board", recordId: `r${n}`, recordName: `Synthetic R-${n}`, field: "note", label: "Note", yours: `Typed-${n}`, now: "n", deleted: false, conflict: false, reason: "superseded", ...extra });
  const NOT_SAVED = /wasn['’]t saved|weren['’]t saved|not saved|didn['’]t save/i;

  test("M2: values from a save JARC couldn't confirm are never called 'not saved' (message, reason, status, Review, Lock warning)", () => {
    const c = controller();
    c.onKeptEdits({ entries: [entry(1, { unconfirmed: true })] });
    const message = c.toasts.at(-1);
    strict.match(message, /couldn't confirm whether your earlier change to Note on Synthetic R-1 \(“Typed-1”\) was saved — check the board/);
    strict.doesNotMatch(message, NOT_SAVED);
    strict.equal(c.keptEditReason(c.keptEdits[0]).startsWith("JARC couldn't confirm whether this was saved — check the board."), true);
    strict.doesNotMatch(c.keptEditReason(c.keptEdits[0]), NOT_SAVED);
    strict.equal(c.button.dataset.state, "kept");
    strict.match(c.button.innerHTML, /Unconfirmed change kept · Review/);
    strict.match(c.button.title, /couldn't confirm whether a value you typed was saved \(check the board\)/);
    strict.doesNotMatch(`${c.button.innerHTML} ${c.button.title}`, NOT_SAVED);
    c.showUnsavedCreates();
    strict.match(c.overlayHtml, /<h2>Values JARC couldn't confirm<\/h2>/);
    strict.match(c.overlayHtml, /JARC couldn't confirm whether these values were saved — check the board/);
    strict.doesNotMatch(c.overlayHtml, NOT_SAVED);
    const w = c.pendingWarning("lock");
    strict.equal(w.title, "Lock and clear values JARC couldn't confirm?");
    strict.match(w.text, /a value you typed that JARC couldn't confirm was saved \(check the board\)/);
    strict.doesNotMatch(w.text, NOT_SAVED);
    // A conflict on an unconfirmed value says so too.
    strict.match(c.keptEditsMessage([entry(2, { unconfirmed: true, conflict: true, reason: "live" })]), /JARC couldn't confirm whether your change was saved — check the board\./);
  });

  test("a value from a refused save keeps the plain wording (unchanged)", () => {
    const c = controller();
    c.onKeptEdits({ entries: [entry(3)] });
    strict.match(c.toasts.at(-1), /Your earlier change to Note on Synthetic R-3 \(“Typed-3”\) wasn't saved and is no longer waiting for Retry/);
    strict.match(c.button.innerHTML, /Unsaved change kept · Review/);
    strict.equal(c.pendingWarning("lock").title, "Lock and clear values that weren't saved?");
    strict.equal(c.keptEditReason(entry(4, { reason: "redo" })), "Redo saved another state while this change was waiting for Retry.");
  });

  test("the cap: the oldest values go first and the person is told how many", () => {
    const c = controller(), max = ctx.AppController.KEPT_EDITS_MAX;
    c.onKeptEdits({ entries: Array.from({ length: max + 5 }, (_, i) => entry(i)) });
    strict.equal(c.keptEdits.length, max);
    strict.equal(c.keptEdits[0].id, "b1|r5|note", "the 5 oldest were dropped");
    strict.match(c.toasts.at(-1), new RegExp(`JARC keeps the latest ${max} values: 5 older ones were dropped\\.`));
    c.showUnsavedCreates();
    strict.match(c.overlayHtml, /5 older ones were dropped/);
  });

  // Lock, Sign out, the idle lock and the session-expired gate all end in stopBackground (Lock / Sign out / idle lock through
  // update() → syncBackground once signed out; the gate through showEntraGate), which clears the kept values (stopReconnect).
  test("kept values are cleared when the session ends, and nothing is kept while signed out", () => {
    const c = controller();
    c.onKeptEdits({ entries: [entry(6), entry(7, { conflict: true, reason: "live" })] });
    strict.equal(c.keptEdits.length, 2); strict.equal(c.keptConflict, true);
    c.auth.authenticated = false; // Lock, Sign out or the idle lock
    c.syncBackground();
    strict.deepEqual(plain(c.keptEdits), []); strict.equal(c.keptConflict, false);
    strict.notEqual(c.button.dataset.state, "kept");
    strict.deepEqual(plain(c.keepEdits([entry(8)])), [], "nothing is kept while signed out");
    c.auth.authenticated = true; c.entraGate = "expired"; // the session-expired gate
    strict.deepEqual(plain(c.keepEdits([entry(9)])), [], "nor behind the sign-in gate");
    c.entraGate = null;
    c.onKeptEdits({ entries: [entry(10)] });
    strict.equal(c.keptEdits.length, 1);
    c.stopBackground(); // what showEntraGate runs
    strict.deepEqual(plain(c.keptEdits), []);
  });
});
