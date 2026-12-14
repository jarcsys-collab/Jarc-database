// PE-1 / PE-2: saves whose outcome the browser can't confirm, and getting back online by itself.
//
// PE-1. A write the browser gave up waiting for (its 15 s timeout) or whose connection broke after it was sent may still have
// been done by the server. Such an outcome is UNCONFIRMED: it is never reported as "wasn't saved" / "Nothing was changed",
// a column change is checked against the server before it's reported, and a create the server may already have done is never
// sent again by Retry. A write the browser provably never sent (the browser was offline) is a CONFIRMED failure, as before.
// PE-2. After a connection failure the app checks the server by itself (GET /api/v1/health/ready, with backoff) and comes back
// online only once that check succeeds; the browser's "online" event only makes it check sooner.
//
// The unchanged browser model (StorageService.js, ResourceApiAdapter.js, BoardModel.js) in resource mode against the real API on
// the fake MongoDB. The slow server is simulated in the fetch the adapter uses: the request really reaches the server, but its
// answer is held past the client's timeout (and, for "late" cases, the request itself is held until released). Synthetic data only.
const { test, describe, before, after, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm"), http = require("http");
const { startMongoApp, api } = require("./helpers");
const { loadBrowser } = require("./support/browser-model");

const COLUMNS = [{ key: "serial", label: "Name", type: "text", required: true }, { key: "note", label: "Note", type: "text" }];
const TIMEOUT = 400; // the client's timeout in these tests (15 s in the app)
let app, fault = null, writes = [], pings = 0;
const call = (method, p, body) => api(app.url, method, p, body);
const fetchImpl = (u, init = {}) => {
  const url = new URL(String(u)), method = init.method || "GET";
  if (method !== "GET") writes.push(`${method} ${url.pathname}`);
  if (url.pathname.endsWith("/health/ready")) pings += 1;
  return fault?.(String(u), init) || fetch(u, init);
};
// Counts one tab's connectivity checks (other tabs of earlier tests may still be checking too).
const countPings = (adapter) => { const c = { n: 0 }, ping = adapter.ping.bind(adapter); adapter.ping = () => { c.n += 1; return ping(); }; return c; };
const deferred = () => { let release; const promise = new Promise((r) => { release = r; }); return { promise, release }; };
const until = async (check, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await new Promise((r) => setTimeout(r, 10)); } return false; };
const abortError = () => { const e = new Error("The operation was aborted."); e.name = "AbortError"; return e; };
// The request reaches the server (after `gate`, if given) and is done there, but its answer never reaches the page: the page's
// own timeout aborts first. done.promise resolves once the server has answered.
function lateAnswer(match, { gate = null } = {}) {
  const done = deferred();
  fault = (u, init) => {
    if (!match(u, init)) return null;
    fault = null; // only the first matching request
    const { signal, ...rest } = init;
    const aborted = new Promise((_, reject) => { if (signal?.aborted) reject(abortError()); signal?.addEventListener("abort", () => reject(abortError()), { once: true }); });
    const sent = (gate ? gate.promise : Promise.resolve()).then(() => fetch(u, rest)).then((r) => r.text()).then(() => done.release(), () => done.release());
    void sent;
    return aborted; // the answer is never handed to the page
  };
  return done;
}
const isColumnsPost = (u, init) => init?.method === "POST" && /\/boards\/[^/]+\/columns$/.test(new URL(u).pathname);
const isRecordsPost = (u, init) => init?.method === "POST" && /\/boards\/[^/]+\/records(\/batch)?$/.test(new URL(u).pathname);
const isRecordPatch = (u, init) => init?.method === "PATCH" && /\/records\/[^/]+$/.test(new URL(u).pathname);

async function makeBoard(ws, name, count = 3) {
  const board = (await call("POST", `/api/v1/workspaces/${ws}/boards`, { name, columns: COLUMNS })).body.board;
  if (count) assert.equal((await call("POST", `/api/v1/boards/${board.id}/records/batch`, { records: Array.from({ length: count }, (_, j) => ({ values: { serial: `${name} ${j}`, note: "n" } })) })).status, 201);
  return board;
}
const serverBoard = async (id) => (await call("GET", `/api/v1/boards/${id}`)).body.board;
const serverRecords = async (id) => (await call("GET", `/api/v1/boards/${id}/records?limit=1000`)).body.items;
async function tab({ timeoutMs = TIMEOUT } = {}) {
  const browser = loadBrowser();
  const model = browser.newResourceModel({ baseUrl: `${app.url}/api/v1`, fetchImpl, timeoutMs: 10000 });
  await model.init();
  model.storage.adapter.timeoutMs = timeoutMs;
  return { model, storage: model.storage, adapter: model.storage.adapter, browser, window: browser.window, events: browser.events };
}
const settle = async (model) => { await model.lastSave; await model.storage.queue; };
async function open(model, board, ws) {
  model.openBoard(board.id, ws);
  assert.ok(await until(() => !["loading", "none"].includes(model.boardLoadState(board.id).state)), "board loaded");
  await settle(model);
}
const modelColumns = (model, label) => model.board.columns.filter((c) => c.label === label);
const NOT_SAVED = /wasn't saved|was not saved|Nothing was changed|not been changed/i;

before(async () => { app = await startMongoApp(); });
after(async () => { fault = null; await app.close(); });
afterEach(() => { fault = null; });

describe("PE-1: the browser's request layer tells an unconfirmed outcome from a confirmed failure", () => {
  // The unchanged StorageService.js with a controllable navigator.onLine.
  function storageContext({ online = true } = {}) {
    const window = { location: { search: "" }, addEventListener() {}, dispatchEvent() {} };
    const navigator = { onLine: online };
    const context = vm.createContext({ window, navigator, console, URLSearchParams, AbortController, setTimeout, clearTimeout, CustomEvent: class CustomEvent { constructor(t, i) { this.type = t; this.detail = i?.detail; } } });
    vm.runInContext(fs.readFileSync(path.resolve(__dirname, "..", "..", "site", "assets", "StorageService.js"), "utf8"), context);
    return { window, navigator };
  }
  let stub;
  before(async () => {
    const server = http.createServer(() => { /* never answers */ });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    stub = { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
  });
  after(() => stub.close());

  test("a write that times out after it was sent is UNCONFIRMED; its message never says it wasn't saved", async () => {
    const { window } = storageContext();
    const adapter = new window.ApiAdapter({ baseUrl: stub.url, fetch: (...a) => fetch(...a), timeoutMs: 300 });
    const error = await adapter.request("POST", "/boards/x/columns", "{}").then(() => null, (e) => e);
    assert.ok(error instanceof window.StorageError);
    assert.equal(error.unconfirmed, true, "the server may have done it");
    assert.doesNotMatch(error.message, NOT_SAVED);
    assert.doesNotMatch(window.StorageError.describeUnconfirmed(error.code).message, NOT_SAVED);
    // A read that times out changes nothing on the server: no unconfirmed outcome.
    const read = await adapter.request("GET", "/boards/x").then(() => null, (e) => e);
    assert.equal(read.code, "SERVICE_UNAVAILABLE");
    assert.notEqual(read.unconfirmed, true);
  });

  test("a write the browser couldn't send because it was offline is a CONFIRMED failure (OFFLINE)", async () => {
    const { window } = storageContext({ online: false });
    const refuse = async () => { throw new TypeError("Failed to fetch"); };
    const error = await new window.ApiAdapter({ baseUrl: stub.url, fetch: refuse }).request("POST", "/x", "{}").then(() => null, (e) => e);
    assert.equal(error.code, "OFFLINE");
    assert.notEqual(error.unconfirmed, true);
    // The same network error while the browser thinks it is online: the request may have left, so the outcome is unknown.
    const online = storageContext({ online: true }).window;
    const unknown = await new online.ApiAdapter({ baseUrl: stub.url, fetch: refuse }).request("POST", "/x", "{}").then(() => null, (e) => e);
    assert.equal(unknown.code, "OFFLINE");
    assert.equal(unknown.unconfirmed, true);
  });
});

describe("PE-1: structural saves (add column) that the server finishes after the browser stopped waiting", () => {
  let ws;
  before(async () => { ws = (await call("POST", "/api/v1/workspaces", { name: "PE1" })).body.workspace.id; });

  test("the server finished: the column is confirmed by reading the board, reported as added, and shown once", async () => {
    const board = await makeBoard(ws, "Slow add");
    const { model, adapter } = await tab();
    await open(model, board, ws);
    const done = lateAnswer(isColumnsPost);
    const outcome = await model.applyAfterSave(() => model.addColumn({ label: "Qty", type: "number" }));
    await done.promise;
    const onServer = (await serverBoard(board.id)).columns.filter((c) => c.label === "Qty");
    assert.equal(onServer.length, 1, "the server added it once");
    assert.equal(outcome.ok, true, `reported as added (got ${outcome.code})`);
    assert.equal(modelColumns(model, "Qty").length, 1, "shown once");
    assert.equal(adapter.boards.get(board.id).version, (await serverBoard(board.id)).version, "the browser has the board's new version");
    // The records were rewritten on the server (filled for the new column): the next cell edit saves without a false conflict.
    const row = model.board.records[0];
    model.updateCell(row.id, "note", "after");
    await settle(model);
    assert.equal(model.saveState, "saved", `cell edit saved (${model.saveError})`);
    assert.equal((await serverRecords(board.id)).find((r) => r.id === row.id).values.note, "after");
  });

  test("the server finishes only after the browser's check: reported as unconfirmed, the re-check then shows it once; a second attempt can't add a duplicate", async () => {
    const board = await makeBoard(ws, "Later add");
    const { model, storage } = await tab();
    await open(model, board, ws);
    const gate = deferred();
    const done = lateAnswer(isColumnsPost, { gate });
    const outcome = await model.applyAfterSave(() => model.addColumn({ label: "Qty", type: "number" }));
    assert.equal(outcome.ok, false);
    assert.ok(storage.unconfirmed, `the outcome is kept as unconfirmed (got ${outcome.code})`);
    assert.equal(storage.unconfirmed.boardId, board.id);
    gate.release(); await done.promise;
    // Re-check: the board is read again (as a live update reads it) and shows the column the server added, once.
    const checked = await storage.reconcileUnconfirmed();
    assert.ok(checked?.reconcile, "the board was read again");
    model.applyRemote(checked.reconcile);
    assert.equal(modelColumns(model, "Qty").length, 1, "the column is shown once after the re-check");
    assert.equal(storage.unconfirmed, null, "nothing left unconfirmed");
    assert.equal((await serverBoard(board.id)).columns.filter((c) => c.label === "Qty").length, 1, "one column on the server");
    // The next cell edit saves (the records the column change rewrote were read again with the board).
    const row = model.board.records[0];
    model.updateCell(row.id, "note", "later");
    await settle(model);
    assert.equal(model.saveState, "saved", `cell edit saved (${model.saveError})`);
  });

  test("a second attempt made before anything is known can't add a duplicate (the board version refuses it)", async () => {
    const board = await makeBoard(ws, "Twice");
    const { model, storage } = await tab();
    await open(model, board, ws);
    const gate = deferred();
    const done = lateAnswer(isColumnsPost, { gate });
    await model.applyAfterSave(() => model.addColumn({ label: "Qty", type: "number" }));
    assert.ok(storage.unconfirmed);
    gate.release(); await done.promise;
    const again = await model.applyAfterSave(() => model.addColumn({ label: "Qty", type: "number" }));
    assert.equal(again.ok, false, "the second attempt is refused");
    assert.equal(again.code, "CONFLICT");
    assert.equal((await serverBoard(board.id)).columns.filter((c) => c.label === "Qty").length, 1, "only one column on the server");
    assert.equal(modelColumns(model, "Qty").length, 1, "the refusal loaded the board: the column the server added is shown once");
  });
});

describe("PE-1: an optimistic record create with an unconfirmed outcome is never sent twice by Retry", () => {
  let ws;
  before(async () => { ws = (await call("POST", "/api/v1/workspaces", { name: "PE1 create" })).body.workspace.id; });

  test("quick add times out after the server created it; Retry doesn't create a second record", async () => {
    const board = await makeBoard(ws, "Create");
    const { model, storage } = await tab();
    await open(model, board, ws);
    const before = (await serverRecords(board.id)).length;
    const done = lateAnswer(isRecordsPost);
    model.quickAdd();
    await settle(model); await done.promise;
    assert.equal(model.saveState, "error");
    assert.equal((await serverRecords(board.id)).length, before + 1, "the server created it");
    writes = [];
    await model.retryFailedSave(); await settle(model);
    assert.equal((await serverRecords(board.id)).length, before + 1, "still one new record on the server");
    assert.equal(writes.filter((w) => /\/records(\/batch)?$/.test(w) && w.startsWith("POST")).length, 0, "no second create was sent");
    assert.equal(model.board.records.filter((r) => /^New item/.test(r.serial)).length <= 1, true, "the board never shows it twice");
  });

  test("a record edit (PATCH with its version) that the server applied: Retry can't apply it twice or overwrite anything", async () => {
    const board = await makeBoard(ws, "Edit");
    const { model } = await tab();
    await open(model, board, ws);
    const row = model.board.records[0];
    const done = lateAnswer(isRecordPatch);
    model.updateCell(row.id, "note", "mine");
    await settle(model); await done.promise;
    const onServer = (await serverRecords(board.id)).find((r) => r.id === row.id);
    assert.equal(onServer.values.note, "mine", "the server applied it");
    await model.retryFailedSave(); await settle(model);
    const after = (await serverRecords(board.id)).find((r) => r.id === row.id);
    assert.equal(after.values.note, "mine");
    assert.equal(after.version, onServer.version, "not applied a second time");
    assert.equal(model.board.records.find((r) => String(r.id) === String(row.id)).note, "mine", "the board shows the saved value");
  });
});

describe("PE-2: back online by itself after a confirmed check", () => {
  let ws;
  before(async () => { ws = (await call("POST", "/api/v1/workspaces", { name: "PE2" })).body.workspace.id; });

  test("after a network failure the app checks the server with backoff and goes back online once the check succeeds", async () => {
    const board = await makeBoard(ws, "Offline");
    const { model, storage, window, adapter } = await tab({ timeoutMs: 2000 });
    window.StorageService.CHECK_DELAYS = [150, 300, 600, 1200];
    const checks = countPings(adapter);
    await open(model, board, ws);
    let down = true;
    fault = () => (down ? Promise.reject(new TypeError("Failed to fetch")) : null);
    const row = model.board.records[0];
    model.updateCell(row.id, "note", "offline edit");
    await settle(model);
    assert.equal(storage.connection, "offline");
    checks.n = 0;
    await new Promise((r) => setTimeout(r, 1000));
    assert.equal(storage.connection, "offline", "still offline while the server can't be reached");
    assert.ok(checks.n >= 2 && checks.n <= 4, `checks back off (${checks.n} in 1 s)`);
    down = false; fault = null;
    assert.ok(await until(() => storage.connection === "online", 4000), "back online after a successful check, without any click");
    const seen = checks.n;
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(checks.n, seen, "no more checks once online");
    // The failed edit is still there for Retry (never dropped), and saves with its version check.
    assert.ok(model.failure, "the unsaved edit is kept");
    await model.retryFailedSave(); await settle(model);
    assert.equal((await serverRecords(board.id)).find((r) => r.id === row.id).values.note, "offline edit");
  });

  test("the browser's online event alone doesn't bring the app back: it only triggers a check, which must succeed", async () => {
    const board = await makeBoard(ws, "Online event");
    const { model, storage, window, adapter } = await tab({ timeoutMs: 2000 });
    window.StorageService.CHECK_DELAYS = [60000];
    const checks = countPings(adapter);
    const listeners = {};
    window.addEventListener = (type, fn) => { (listeners[type] ||= []).push(fn); };
    await open(model, board, ws);
    let down = true;
    fault = () => (down ? Promise.reject(new TypeError("Failed to fetch")) : null);
    const row = model.board.records[0];
    model.updateCell(row.id, "note", "x");
    await settle(model);
    assert.equal(storage.connection, "offline");
    assert.equal(checks.n, 0, "no check yet (the first is a minute away here)");
    for (const fn of listeners.online || []) fn();
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(checks.n >= 1, "the online event made it check");
    assert.equal(storage.connection, "offline", "the check failed, so it stays offline");
    down = false; fault = null;
    for (const fn of listeners.online || []) fn();
    assert.ok(await until(() => storage.connection === "online", 2000), "the next check succeeded");
  });

  test("M3: no check while the app says it may not (signed out / locked); resumeChecks starts again once it may", async () => {
    const board = await makeBoard(ws, "Gate");
    const { model, storage, window, adapter } = await tab({ timeoutMs: 2000 });
    window.StorageService.CHECK_DELAYS = [100, 100];
    const checks = countPings(adapter);
    let allowed = true;
    storage.checkAllowed = () => allowed;
    await open(model, board, ws);
    let down = true;
    fault = () => (down ? Promise.reject(new TypeError("Failed to fetch")) : null);
    allowed = false; // e.g. the idle lock came on
    model.updateCell(model.board.records[0].id, "note", "locked");
    await settle(model);
    assert.equal(storage.connection, "offline");
    down = false; fault = null;
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(checks.n, 0, "no check while not allowed");
    assert.equal(storage.connection, "offline", "stays offline: nothing confirmed it");
    allowed = true;
    storage.resumeChecks();
    assert.ok(await until(() => storage.connection === "online", 2000), "back online once allowed again");
  });
});

// The request reaches the server and is done there, but the proxy answers with an error page instead of the app's answer.
function gatewayAnswer(match, status) {
  const done = deferred();
  fault = (u, init) => {
    if (!match(u, init)) return null;
    fault = null;
    return fetch(u, init).then((r) => r.text()).then(() => { done.release(); return new Response("<html>Bad gateway</html>", { status, headers: { "Content-Type": "text/html" } }); });
  };
  return done;
}
const isBoardsPost = (u, init) => init?.method === "POST" && /\/workspaces\/[^/]+\/boards$/.test(new URL(u).pathname);
const isWorkspacesPost = (u, init) => init?.method === "POST" && /\/workspaces$/.test(new URL(u).pathname);

describe("Review B1: an unconfirmed board or workspace create is never sent again (Retry or automatic retry)", () => {
  let ws;
  before(async () => { ws = (await call("POST", "/api/v1/workspaces", { name: "B1" })).body.workspace.id; });
  const boardsIn = async (id) => (await call("GET", `/api/v1/workspaces/${id}/boards`)).body.items;

  test("duplicate board times out after the server made it: Retry sends no second board; re-reading the workspace shows it once", async () => {
    const board = await makeBoard(ws, "Source");
    const { model, storage, adapter } = await tab();
    await open(model, board, ws);
    const before = (await boardsIn(ws)).length;
    const done = lateAnswer(isBoardsPost);
    model.duplicateBoard(board.id);
    await settle(model); await done.promise;
    assert.equal(model.saveState, "error");
    assert.equal((await boardsIn(ws)).length, before + 1, "the server made the copy");
    assert.equal(storage.unconfirmed?.create, true);
    assert.equal(storage.unconfirmed?.kind, "board");
    writes = [];
    await model.retryFailedSave(); await settle(model);
    assert.equal(writes.filter((w) => /^POST .*\/workspaces\/[^/]+\/boards$/.test(w)).length, 0, "no second board create");
    assert.equal(writes.filter((w) => /^POST .*\/records(\/batch)?$/.test(w)).length, 0, "no records copied again");
    assert.equal((await boardsIn(ws)).length, before + 1, "still one copy on the server");
    const copies = () => model.workspaces.find((w) => String(w.id) === String(ws)).boards.filter((b) => b.name === "Source copy");
    assert.equal(copies().length, 0, "the unconfirmed copy left the board list");
    // The reconcile (AppController.reloadAfterUncertainCreate reads the workspace lists the same way): the server's copy, once.
    model.applyRemote(adapter.commitRemote(await adapter.fetchRemote([{ action: "workspace.updated", workspaceId: ws, boardId: null }])).reconcile);
    assert.equal(copies().length, 1, "the server's copy is shown once");
  });

  test("new workspace answered by a 502 after the server made it: unconfirmed, and Retry sends no second workspace", async () => {
    const { model, storage } = await tab();
    const count = async () => (await call("GET", "/api/v1/workspaces")).body.items.filter((w) => w.name === "Gateway WS").length;
    const done = gatewayAnswer(isWorkspacesPost, 502);
    model.createWorkspace({ name: "Gateway WS" });
    await settle(model); await done.promise;
    assert.equal(model.saveState, "error");
    assert.equal(await count(), 1, "the server made it");
    assert.equal(storage.unconfirmed?.kind, "workspace", "a 502 on a write is unconfirmed");
    writes = [];
    await model.retryFailedSave(); await settle(model);
    assert.equal(writes.filter((w) => /^POST .*\/workspaces$/.test(w)).length, 0, "no second workspace create");
    assert.equal(await count(), 1);
  });
});

describe("Review M2: 502 / 504 / non-JSON 5xx on a write are unconfirmed; the app's own JSON 503 stays confirmed", () => {
  function storageWindow() {
    const window = { location: { search: "" }, addEventListener() {}, dispatchEvent() {} };
    const context = vm.createContext({ window, navigator: { onLine: true }, console, URLSearchParams, AbortController, setTimeout, clearTimeout, Response, CustomEvent: class CustomEvent { constructor(t, i) { this.type = t; this.detail = i?.detail; } } });
    vm.runInContext(fs.readFileSync(path.resolve(__dirname, "..", "..", "site", "assets", "StorageService.js"), "utf8"), context);
    return window;
  }
  const answer = (status, body, type) => async () => new Response(body, { status, headers: { "Content-Type": type } });
  const outcome = (window, method, fetchImpl) => new window.ApiAdapter({ baseUrl: "http://127.0.0.1:9", fetch: fetchImpl }).request(method, "/x", method === "GET" ? undefined : "{}").then(() => null, (e) => e);

  test("classification by status and body", async () => {
    const window = storageWindow();
    const html = (s) => answer(s, "<html>proxy</html>", "text/html");
    for (const s of [502, 504]) {
      const e = await outcome(window, "POST", html(s));
      assert.equal(e.code, "SERVICE_UNAVAILABLE"); assert.equal(e.unconfirmed, true, `${s} on a write`); assert.doesNotMatch(e.message, NOT_SAVED);
    }
    assert.equal((await outcome(window, "PATCH", answer(504, JSON.stringify({ error: { code: "SERVICE_UNAVAILABLE" } }), "application/json"))).unconfirmed, true, "504 even with a JSON body");
    assert.equal((await outcome(window, "POST", html(503))).unconfirmed, true, "a 503 without the app's JSON error");
    assert.equal((await outcome(window, "POST", html(500))).unconfirmed, true, "a 500 without the app's JSON error");
    const own = await outcome(window, "POST", answer(503, JSON.stringify({ error: { code: "SERVICE_UNAVAILABLE", message: "x" } }), "application/json"));
    assert.equal(own.code, "SERVICE_UNAVAILABLE"); assert.notEqual(own.unconfirmed, true, "the app's own 503 is confirmed");
    assert.notEqual((await outcome(window, "POST", answer(500, JSON.stringify({ error: { code: "INTERNAL_ERROR" } }), "application/json"))).unconfirmed, true, "the app's own 500 is confirmed");
    assert.notEqual((await outcome(window, "GET", html(502))).unconfirmed, true, "reads are never unconfirmed");
  });

  test("a quick add answered by a 504 after the server created it: Retry creates no second record", async () => {
    const ws = (await call("POST", "/api/v1/workspaces", { name: "M2" })).body.workspace.id;
    const board = await makeBoard(ws, "Gateway");
    const { model, storage } = await tab();
    await open(model, board, ws);
    const before = (await serverRecords(board.id)).length;
    const done = gatewayAnswer(isRecordsPost, 504);
    model.quickAdd();
    await settle(model); await done.promise;
    assert.equal(storage.unconfirmed?.kind, "record");
    await model.retryFailedSave(); await settle(model);
    assert.equal((await serverRecords(board.id)).length, before + 1, "one new record on the server");
    assert.equal(model.board.records.length, before, "the board dropped its unconfirmed copy (the server's comes with the next read)");
  });
});

// The app's own JSON error (as server/src/middleware/errors.js sends it). forward: the request is done on the server first
// (a database error after the write committed), else it never reaches the server.
function appError(match, status, { forward = true } = {}) {
  const done = deferred();
  fault = (u, init) => {
    if (!match(u, init)) return null;
    fault = null;
    const body = JSON.stringify({ error: { code: status === 503 ? "SERVICE_UNAVAILABLE" : "INTERNAL_ERROR", message: "x" } });
    const reply = () => { done.release(); return new Response(body, { status, headers: { "Content-Type": "application/json" } }); };
    return forward ? fetch(u, init).then((r) => r.text()).then(reply) : Promise.resolve(reply());
  };
  return done;
}

describe("Review m7: a CREATE answered by any 5xx, also the app's own JSON 503 / 500, is unconfirmed and never retried by itself", () => {
  let ws;
  before(async () => { ws = (await call("POST", "/api/v1/workspaces", { name: "m7" })).body.workspace.id; });

  test("quick add answered by the app's JSON 503 after the database wrote it: unconfirmed create, no automatic retry, Retry sends nothing", async () => {
    const board = await makeBoard(ws, "Json503");
    const { model, storage } = await tab();
    await open(model, board, ws);
    const before = (await serverRecords(board.id)).length;
    const done = appError(isRecordsPost, 503);
    model.quickAdd();
    await settle(model); await done.promise;
    assert.equal(storage.unconfirmed?.create, true, "unconfirmed");
    assert.equal(storage.unconfirmed?.noAuto, true, "never retried by itself (AppController.afterReconnect)");
    writes = [];
    await model.retryFailedSave(); await settle(model);
    assert.equal(writes.filter((w) => /^POST .*\/records(\/batch)?$/.test(w)).length, 0, "not sent again");
    assert.equal((await serverRecords(board.id)).length, before + 1);
  });

  test("new column answered by the app's JSON 500 after the server added it: the board shows it was done (reconciled, not re-sent)", async () => {
    const board = await makeBoard(ws, "Json500 add");
    const { model } = await tab();
    await open(model, board, ws);
    const done = appError(isColumnsPost, 500);
    const outcome = await model.applyAfterSave(() => model.addColumn({ label: "Flag", type: "checkbox" }));
    await done.promise;
    assert.equal(outcome.ok, true, `confirmed from the board (got ${outcome.code})`);
    assert.equal((await serverBoard(board.id)).columns.filter((c) => c.label === "Flag").length, 1);
    assert.equal(modelColumns(model, "Flag").length, 1);
  });

  test("new column answered by the app's JSON 503 without being done: unconfirmed 'column', no automatic retry", async () => {
    const board = await makeBoard(ws, "Json503 add");
    const { model, storage } = await tab();
    await open(model, board, ws);
    appError(isColumnsPost, 503, { forward: false });
    const outcome = await model.applyAfterSave(() => model.addColumn({ label: "Flag", type: "checkbox" }));
    assert.equal(outcome.ok, false);
    assert.equal(storage.unconfirmed?.kind, "column");
    assert.equal(storage.unconfirmed?.noAuto, true);
    assert.equal((await serverBoard(board.id)).columns.filter((c) => c.label === "Flag").length, 0);
  });

  test("a record edit answered by the app's JSON 503 stays a confirmed failure (its version protects a re-send)", async () => {
    const board = await makeBoard(ws, "Json503 edit");
    const { model, storage } = await tab();
    await open(model, board, ws);
    appError(isRecordPatch, 503, { forward: false });
    model.updateCell(model.board.records[0].id, "note", "x");
    await settle(model);
    assert.equal(model.saveState, "error");
    assert.equal(storage.unconfirmed, null, "confirmed: may be retried automatically as before");
  });
});

// MINOR-1: AppController's keep / clear methods, run on the real model (the class only, never started: no DOM needed).
function controllerClass() {
  const source = fs.readFileSync(path.resolve(__dirname, "..", "..", "site", "assets", "AppController.js"), "utf8");
  const bootstrap = 'try { new AppController(document.querySelector("#app")); }';
  const context = vm.createContext({ window: { addEventListener() {} }, console });
  vm.runInContext(`${source.slice(0, source.indexOf(bootstrap))}\nthis.AppController = AppController;`, context, { filename: "AppController.js" });
  return context.AppController;
}

describe("MINOR-1: what was typed into an unconfirmed new record is kept in memory for this session, never re-sent", () => {
  let ws, AppController;
  before(async () => { ws = (await call("POST", "/api/v1/workspaces", { name: "minor1" })).body.workspace.id; AppController = controllerClass(); });

  test("kept after the failure, through Retry and a later save; never created again; not stored; cleared when the session ends", async () => {
    const board = await makeBoard(ws, "Kept values");
    const { model, storage, browser } = await tab();
    await open(model, board, ws);
    const before = (await serverRecords(board.id)).length;
    // Counts stopChecks calls and still stops the timer. StorageService calls it too, each time the connection goes back online
    // (setConnection, StorageService.js:327), so only the call stopReconnect makes is measured below.
    let checksStopped = 0; const stopChecks = storage.stopChecks.bind(storage); storage.stopChecks = () => { checksStopped += 1; stopChecks(); };
    const ctrl = { model, signedIn: true, saveFeedback() {} };
    const keep = () => AppController.prototype.keepUnsavedCreates.call(ctrl);
    // The server never made it, but answered with its own JSON 503: the outcome is unknown to the browser.
    appError(isRecordsPost, 503, { forward: false });
    model.upsert({ serial: "Typed name 7", note: "Typed note 7" });
    await settle(model);
    assert.equal(storage.unconfirmed?.create, true);
    assert.equal(model.board.records.some((r) => r.serial === "Typed name 7"), false, "the board let go of it (rolled back)");
    assert.equal(keep(), true, "kept when the save is rolled back (AppController.onRollback)");
    assert.equal(ctrl.unsavedCreates.length, 1);
    const [entry] = ctrl.unsavedCreates;
    assert.equal(entry.prefill.serial, "Typed name 7"); assert.equal(entry.prefill.note, "Typed note 7");
    // Arrays made in the vm sandbox have another realm's prototype: copied into this realm before deepEqual.
    assert.deepEqual(Array.from(entry.lines).filter((l) => ["Name", "Note"].includes(l.label)).map((l) => `${l.label}: ${l.value}`), ["Name: Typed name 7", "Note: Typed note 7"]);
    assert.equal(String(entry.boardId), String(model.board.id), "Check board / Create again open this board");
    assert.equal(keep(), false, "not kept twice");
    // Retry: never sent again (B1 / m7), and the kept values stay.
    writes = [];
    await model.retryFailedSave(); await settle(model);
    assert.equal(writes.filter((w) => /^POST .*\/records(\/batch)?$/.test(w)).length, 0, "Retry sends no create");
    assert.equal((await serverRecords(board.id)).length, before, "nothing created");
    assert.equal(ctrl.unsavedCreates.length, 1, "still kept after Retry");
    // A later, successful save supersedes the failure: the kept values don't depend on it.
    model.updateCell(model.board.records[0].id, "note", "other edit"); await settle(model);
    assert.equal(model.saveState, "saved"); assert.equal(model.failure, null);
    assert.equal(ctrl.unsavedCreates.length, 1, "still kept after a later save");
    // In memory only: nothing in this browser's storage, nothing on the server.
    const stored = [...browser.window.localStorage.store.values(), ...browser.window.sessionStorage.store.values()].join("\n");
    assert.doesNotMatch(stored, /Typed note 7/, "never written to browser storage");
    assert.equal((await serverRecords(board.id)).some((r) => r.values.note === "Typed note 7"), false);
    // Forget one; and the session ending (stopBackground → stopReconnect) clears them all.
    AppController.prototype.dropUnsaved.call(ctrl, entry.id);
    assert.equal(ctrl.unsavedCreates.length, 0, "Forget");
    ctrl.unsavedCreates = [entry];
    const stoppedBefore = checksStopped;
    AppController.prototype.stopReconnect.call(ctrl);
    assert.equal(checksStopped, stoppedBefore + 1, "stopReconnect stops the checks"); assert.deepEqual(Array.from(ctrl.unsavedCreates), [], "cleared on sign-out / Lock / session end");
    // Security review LOW: a rollback that arrives after the session ended (gate / Lock) keeps nothing.
    ctrl.signedIn = false;
    appError(isRecordsPost, 503, { forward: false });
    model.upsert({ serial: "Typed name 8", note: "Typed note 8" });
    await settle(model);
    assert.equal(storage.unconfirmed?.create, true);
    assert.equal(keep(), false, "nothing kept while signed out or locked");
    assert.deepEqual(Array.from(ctrl.unsavedCreates), [], "stays cleared");
  });

  test("a CONFIRMED failure of an edit keeps nothing (only unconfirmed creates are kept)", async () => {
    const board = await makeBoard(ws, "Nothing kept");
    const { model } = await tab();
    await open(model, board, ws);
    const ctrl = { model, signedIn: true, saveFeedback() {} };
    appError(isRecordPatch, 503, { forward: false });
    model.updateCell(model.board.records[0].id, "note", "x"); await settle(model);
    assert.equal(AppController.prototype.keepUnsavedCreates.call(ctrl), false);
    assert.equal(ctrl.unsavedCreates, undefined);
  });
});
