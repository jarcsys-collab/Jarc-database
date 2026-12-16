// Undo of a cell that had NO stored value: a record older than the column, or migrated data (adding a column in the app fills every
// record; PATCH /boards, used here, doesn't). The adapter never sends a missing cell, so Undo used to blank the screen while the
// server kept the value until a reload brought it back.
//
// Real browser model, storage queue and resource adapter over the real resource API on fake MongoDB, Connect switched OFF as in
// production. Synthetic data only; failures are injected at fetch. After every step the same value must be on screen, stored on the
// server and shown by a newly opened tab.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { startMongoApp, api } = require("./helpers");
const { loadBrowser } = require("./support/browser-model");

const plain = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));
const until = async (check, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await new Promise((r) => setTimeout(r, 10)); } return false; };
const BASE = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "note", label: "Note", type: "text" }];
// key → [column, a value, another value, the empty value]
const CELLS = {
  text: [{ label: "Extra", type: "text" }, "typed", "typed again", ""],
  number: [{ label: "Amount", type: "number" }, "5", "0", ""],
  status: [{ label: "State", type: "status", options: ["Open", "Done"] }, "Done", "Open", ""],
  priority: [{ label: "Urgency", type: "priority", options: ["High", "Low"] }, "High", "Low", ""],
  date: [{ label: "Due", type: "date" }, "2026-01-02", "2026-02-03", ""],
  checkbox: [{ label: "Ready", type: "checkbox" }, true, true, false],
  dropdown: [{ label: "Pick", type: "dropdown", options: ["a", "b"] }, "a", "b", ""],
  dropdowns: [{ label: "Picks", type: "dropdown", multiple: true, options: ["a", "b"] }, ["a"], ["a", "b"], []],
  owner: [{ label: "People", type: "owner" }, ["Ana Reyes"], ["Ben Cruz"], []],
  email: [{ label: "Email", type: "email" }, "ana@example.invalid", "ben@example.invalid", ""],
  phone: [{ label: "Phone", type: "phone" }, "+63 2 8123 4567", "+63 2 8765 4321", ""],
  link: [{ label: "Site", type: "link" }, "https://example.invalid/a", "https://example.invalid/b", ""]
};
const EXTRA = Object.entries(CELLS).map(([key, [column]]) => ({ key, ...column }));

let app, ws;
const call = (method, p, body) => api(app.url, method, `/api/v1${p}`, body);
async function openTab(boardId) {
  const net = { fault: null, writes: [] };
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || "GET", fault = method === "GET" ? null : net.fault;
    if (method !== "GET") net.writes.push({ method, path: new URL(String(url)).pathname, body: init.body ? JSON.parse(String(init.body)) : null });
    if (!fault) return fetch(url, init);
    net.fault = null; // one write only
    if (fault === 429) return new Response(JSON.stringify({ error: { code: "RATE_LIMITED", message: "synthetic" } }), { status: 429, headers: { "Content-Type": "application/json" } });
    return new Response(JSON.stringify({ error: { code: "SERVICE_UNAVAILABLE", message: "synthetic" } }), { status: 503, headers: { "Content-Type": "application/json" } });
  };
  const browser = loadBrowser(), m = browser.newResourceModel({ baseUrl: `${app.url}/api/v1`, fetchImpl });
  await m.init(); await m.loadFeatures(); m.openBoard(boardId, ws);
  assert.ok(await until(() => !["loading", "none"].includes(m.boardLoadState(boardId).state)), "board loaded");
  const settle = async () => { for (let last = null; last !== m.lastSave;) { last = m.lastSave; await last; await m.storage.queue; } };
  await settle();
  const kept = () => browser.events.flatMap((e) => (e.type === "jarc-kept-edits" ? e.detail.entries : e.type === "jarc-rollback" ? e.detail.keptEdits || [] : []));
  return { m, net, settle, kept };
}
// Two records ("Old", "Other") older than the extra columns. required: keys of extra columns that are required.
async function world({ required = [] } = {}) {
  const board = (await call("POST", `/workspaces/${ws}/boards`, { name: `Missing ${Math.random()}`, columns: BASE })).body.board, id = board.id;
  for (const serial of ["Old", "Other"]) assert.equal((await call("POST", `/boards/${id}/records`, { values: { serial, note: "n" } })).status, 201);
  const added = await call("PATCH", `/boards/${id}`, { expectedVersion: (await call("GET", `/boards/${id}`)).body.board.version, columns: [...board.columns, ...EXTRA.map((c) => ({ ...c, required: required.includes(c.key) }))] });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const t = await openTab(id), row = (serial = "Old") => t.m.rows.find((r) => r.serial === serial);
  const stored = async (serial = "Old") => (await call("GET", `/boards/${id}/records?limit=50`)).body.items.find((r) => r.values.serial === serial).values;
  for (const key of Object.keys(CELLS)) assert.equal(Object.hasOwn(row(), key), false, `${key}: the row starts without the cell`);
  // The same value everywhere: this tab, the server, a newly opened tab.
  const everywhere = async (key, expected, label) => {
    await t.settle();
    const again = await openTab(id), reopened = again.m.rows.find((r) => r.serial === "Old")[key];
    assert.deepEqual(plain({ screen: row()[key], server: (await stored())[key], reopened }), plain({ screen: expected, server: expected, reopened: expected }), label);
    assert.equal(t.m.saveState, "saved", `${label}: status`);
  };
  return { ...t, id, row, stored, everywhere };
}

before(async () => { app = await startMongoApp({ app: { features: { connectBoards: false } } }); ws = (await call("POST", "/workspaces", { name: "Undo missing" })).body.workspace.id; });
after(async () => { await app?.close?.(); });

for (const [key, [column, value, other, empty]] of Object.entries(CELLS)) describe(`${column.type}${column.multiple ? " (several)" : ""}: a cell without a stored value`, () => {
  test("fill, Undo, Redo, Undo", async () => {
    const w = await world();
    w.m.updateCell(w.row().id, key, value); await w.everywhere(key, value, "filled");
    assert.equal(w.m.undo(), `${column.label} change undone`); await w.everywhere(key, empty, "undone");
    w.m.redo(); await w.everywhere(key, value, "redone");
    w.m.undo(); await w.everywhere(key, empty, "undone again");
  });
  test("another edit, fill, change: three Undos at once, the first refused, Retry", async () => {
    const w = await world();
    w.m.updateCell(w.row().id, "note", "edited"); w.m.updateCell(w.row().id, key, value); w.m.updateCell(w.row().id, key, other); await w.everywhere(key, other, "filled");
    w.net.fault = true; w.m.undo(); w.m.undo(); w.m.undo(); await w.settle();
    assert.equal(w.m.saveState, "error"); assert.deepEqual(plain(w.row()[key]), other, "refused: the last saved value is shown");
    assert.equal(await w.m.retryFailedSave(), true);
    await w.everywhere(key, empty, "after Retry"); await w.everywhere("note", "n", "after Retry");
  });
});

describe("every way a missing cell is filled", () => {
  const ways = {
    "paste or clear (updateCells)": (m, id) => m.updateCells([{ id, field: "text", value: "typed" }, { id, field: "checkbox", value: true }]),
    "bulk edit": (m, id) => { m.bulkUpdate([id], "text", "typed"); },
    "board drag (moveRecord)": (m, id) => { m.moveRecord(id, { text: "typed" }); },
    "record form (also fills every other missing cell)": (m, id) => { m.upsert({ ...m.rows.find((r) => r.id === id), text: "typed", checkbox: true }); }
  };
  for (const [name, fill] of Object.entries(ways)) test(name, async () => {
    const w = await world(); fill(w.m, w.row().id);
    await w.everywhere("text", "typed", "filled");
    w.m.undo();
    for (const key of Object.keys(CELLS)) { await w.settle(); assert.equal(w.m.hasValue(w.row()[key]), false, `${key}: screen`); assert.equal(w.m.hasValue((await w.stored())[key]), false, `${key}: server`); }
    assert.equal(w.m.saveState, "saved");
  });
  test("an edit refused, then a cell filled and Retry before that save finishes", async () => {
    const w = await world();
    w.net.fault = true; w.m.updateCell(w.row().id, "note", "edited"); await w.settle(); assert.ok(w.m.failure);
    w.m.updateCell(w.row().id, "text", "typed"); assert.equal(await w.m.retryFailedSave(), true);
    await w.everywhere("text", "typed", "the newer value is kept"); await w.everywhere("note", "n", "the refused edit isn't sent over it");
    assert.deepEqual(plain(w.kept().map((e) => [e.label, e.yours])), [["Note", "edited"]], "what was typed is kept for Review");
  });
});

// The record form, imports and other dialogs save first and show after (applyAfterSave).
describe("an earlier failed save, then a form or an import is saved, then Retry", () => {
  const form = (w, values) => w.m.applyAfterSave(() => { w.m.upsert({ id: String(w.row("Other").id), ...values }); });
  for (const before of [undefined, "before"]) test(`the form's value stays (${before ? "over another value" : "no stored value before"})`, async () => {
    const w = await world(); if (before) { w.m.updateCell(w.row("Other").id, "text", before); await w.settle(); }
    w.net.fault = true; w.m.updateCell(w.row().id, "note", "refused"); await w.settle(); assert.ok(w.m.failure);
    assert.equal((await form(w, { text: "from the form" })).ok, true);
    assert.equal(w.m.saveState, "saved"); assert.equal(w.m.failure, null);
    assert.deepEqual(plain(w.kept().map((e) => [e.label, e.yours])), [["Note", "refused"]], "what was typed is kept for Review");
    await w.m.retryFailedSave(); await w.settle();
    assert.equal(w.row("Other").text, "from the form"); assert.equal((await w.stored("Other")).text, "from the form"); await w.everywhere("note", "n", "after Retry");
  });
  test("a refused Undo, an import saved, Retry: the imported record stays", async () => {
    const w = await world(); w.m.updateCell(w.row().id, "note", "edited"); await w.settle(); w.net.fault = true; w.m.undo(); await w.settle();
    assert.equal((await w.m.applyAfterSave(() => { w.m.importRows([{ Item: "Imported" }], { serial: "Item" }); })).ok, true);
    await w.m.retryFailedSave(); await w.settle(); assert.ok(w.row("Imported")); assert.ok(await w.stored("Imported")); assert.equal(w.m.saveState, "saved");
  });
  test("a refused Undo, a new record, Retry before its first save finishes: the new record stays", async () => {
    const w = await world(); w.m.updateCell(w.row().id, "note", "edited"); await w.settle(); w.net.fault = true; w.m.undo(); await w.settle();
    const id = w.m.quickAdd(), name = w.m.rows.find((r) => r.id === id).serial; assert.equal(await w.m.retryFailedSave(), true); await w.settle();
    assert.ok(w.row(name)); assert.equal((await w.stored(name)).serial, name); assert.equal(w.m.saveState, "saved");
  });
  test("a form the server refuses leaves the earlier failure, and Retry saves it", async () => {
    const w = await world(); w.net.fault = true; w.m.updateCell(w.row().id, "note", "refused"); await w.settle();
    w.net.fault = true; assert.equal((await form(w, { text: "x" })).ok, false);
    assert.equal(await w.m.retryFailedSave(), true); await w.everywhere("note", "refused", "Retry");
  });
  test("an import sent while a new record's first save runs: every record once, on screen and on the server", async () => {
    const w = await world(), id = w.m.quickAdd(), name = w.m.rows.find((r) => r.id === id).serial;
    assert.equal((await w.m.applyAfterSave(() => { w.m.importRows([{ Item: "Imported" }], { serial: "Item" }); })).ok, true); await w.settle();
    const names = async () => (await call("GET", `/boards/${w.id}/records?limit=50`)).body.items.map((r) => r.values.serial).sort(), all = ["Imported", "Old", "Other", name].sort();
    assert.deepEqual(plain(w.m.rows.map((r) => r.serial).sort()), all); assert.deepEqual(await names(), all);
    w.m.updateCell(w.row("Imported").id, "note", "later"); await w.settle(); assert.equal((await w.stored("Imported")).note, "later"); assert.equal(w.m.saveState, "saved");
  });
});
describe("a new record the server refused, and then a newer change is saved", () => {
  const refused = async () => { const w = await world(); w.net.fault = 429; w.m.upsert({ serial: "Fresh", text: "typed" }); await w.settle(); assert.ok(w.m.failure); assert.equal(w.m.saveState, "error"); return w; };
  const ways = {
    "a cell edit": async (w) => { w.m.updateCell(w.row().id, "note", "newer"); await w.settle(); },
    "a form": async (w) => { assert.equal((await w.m.applyAfterSave(() => { w.m.upsert({ id: String(w.row().id), note: "newer" }); })).ok, true); },
    "Retry pressed while a cell edit is saving": async (w) => { w.m.updateCell(w.row().id, "note", "newer"); await w.m.retryFailedSave(); }
  };
  for (const [name, act] of Object.entries(ways)) test(`${name}: what was filled in is kept for Review, nothing is stored twice`, async () => {
    const w = await refused(); await act(w); await w.everywhere("note", "newer", name);
    assert.deepEqual(plain(w.kept().map((e) => [e.recordName, e.label, e.yours, e.unconfirmed])), [["Fresh", "New record", "Item: Fresh\nExtra: typed", false]]);
    assert.equal(w.row("Fresh"), undefined); assert.equal((await call("GET", `/boards/${w.id}/records?limit=50`)).body.items.length, 2);
  });
  test("Retry without a newer change stores it once, and nothing is kept", async () => {
    const w = await refused(); assert.equal(await w.m.retryFailedSave(), true); await w.settle();
    assert.equal((await w.stored("Fresh")).text, "typed"); assert.ok(w.row("Fresh")); assert.deepEqual(plain(w.kept()), []);
  });
  test("a second change refused too: the new record is kept for Review, the second is offered by Retry", async () => {
    const w = await refused(); w.net.fault = true; w.m.updateCell(w.row().id, "note", "second"); await w.settle();
    assert.deepEqual(plain(w.kept().map((e) => e.recordName)), ["Fresh"]); assert.equal(await w.m.retryFailedSave(), true); await w.everywhere("note", "second", "Retry");
  });
});
test("an edit refused, then a form refused: the status says not saved, not saving", async () => {
  const w = await world(); w.net.fault = true; w.m.updateCell(w.row().id, "note", "mine"); await w.settle();
  w.net.fault = true; assert.equal((await w.m.applyAfterSave(() => { w.m.upsert({ id: String(w.row("Other").id), note: "x" }); })).ok, false);
  assert.equal(w.m.saveState, "error"); assert.equal(w.m.pendingSummary().value, "mine");
  assert.equal(await w.m.retryFailedSave(), true); await w.everywhere("note", "mine", "Retry");
});
test("a conflict with another save waiting: the status ends as saved, and what was typed is kept", async () => {
  const w = await world(), other = await openTab(w.id), row = other.m.rows.find((r) => r.serial === "Old");
  other.m.updateCell(row.id, "note", "colleague"); await other.settle();
  w.m.updateCell(w.row().id, "note", "mine"); w.m.updateCell(w.row("Other").id, "note", "waiting"); await w.settle();
  await w.everywhere("note", "colleague", "the colleague's value is shown"); assert.deepEqual(plain(w.kept().map((e) => e.yours).sort()), ["mine", "waiting"]);
});

describe("what Undo must not change", () => {
  test("an unrelated edit undone sends only that cell; missing cells stay missing, on every record", async () => {
    const w = await world();
    w.m.updateCell(w.row().id, "note", "edited"); await w.settle(); w.net.writes.length = 0;
    w.m.undo(); await w.everywhere("note", "n", "undone");
    assert.deepEqual(w.net.writes.map((x) => x.body.values), [{ note: "n" }]);
    for (const s of ["Old", "Other"]) assert.deepEqual(Object.keys(await w.stored(s)).sort(), ["note", "serial"]);
  });
  test("a fill the server refused leaves nothing to clear", async () => {
    const w = await world();
    w.m.updateCell(w.row().id, "note", "edited"); await w.settle();
    w.net.fault = true; w.m.updateCell(w.row().id, "text", "typed"); await w.settle(); w.net.writes.length = 0;
    w.m.undo(); await w.everywhere("note", "n", "undone");
    assert.deepEqual(w.net.writes.map((x) => x.body.values), [{ note: "n" }]);
  });
  test("a required cell can't be emptied: its value stays on screen and on the server, and Undo says so", async () => {
    const w = await world({ required: ["text"] });
    w.m.updateCell(w.row().id, "text", "typed"); await w.everywhere("text", "typed", "filled");
    assert.equal(w.m.undo(), "Extra change undone. Extra can't be empty, so its value stays.");
    await w.everywhere("text", "typed", "after Undo");
    w.m.updateCell(w.row().id, "note", "later"); await w.everywhere("note", "later", "later edits still save");
    assert.equal(w.m.undo(), "Note change undone"); await w.everywhere("note", "n", "and are undone as usual");
  });
});
