// FU-O2-CONNECT regression (found by the O-2 reviewer): re-importing a browser-exported CSV into a board with a Connect column
// put the linked records' DISPLAY NAMES (or export markers such as "[restricted]", "[not loaded]", "[partial]",
// "[linked board deleted]", "[unavailable]") into the Connect column.
//
// Before the fix (a3df67c, reproduced by the earlier fu-o2-connect-import-repro.test.js): validateImport split the Clients text on
// , / ; into a list and the adapter sent it; the server refused it (Connect on: 400 "must be a list of record IDs"; Connect off,
// production: 400 "Connect columns are switched off") and the WHOLE import batch was lost, empty-Connect rows included. Explicit
// lower-case record IDs of the linked board were accepted as links (Connect on only).
//
// Owner decisions: (1) browser imports (CSV file, JSON list, paste-as-import) NEVER import Connect or Mirror — the cell is left
// out of the row, so nothing is sent for it, Connect on or off; the preview says which columns aren't imported; (2) pasting into
// Connect / Mirror cells is refused ("Links can't be pasted."). Explicit IDs stay writable through the session API (the link
// picker's path). Both messages name uploading, the link picker or the mirrored values only where that works now.
// Labels: [safety] = the neutral rules from the reproduction, still checked.
//
// Path driven (real code, synthetic data only):
//   export:  AppController.exportCsv / csvLine (site code in a vm, as o2-csv-files.test.js) over the REAL browser model in resource
//            mode (support/browser-model) with relations loaded from the real API (/related);
//   import:  AppController.parseCsv → BoardModel.importRows(rows, mapping) → ResourceApiAdapter record POSTs (captured at fetch);
//   server:  the real resource API on fake MongoDB, Connect ON (test default) and OFF (a second app on the same fake database with
//            features.connectBoards false — production's current setting);
//   preview: AppView.showImportPreview rendered in the vm; paste: the real AppController.onPaste / clearCells in the vm with a vm
//            BoardModel (its INVALID symbol must be the controller's), updateCells spied.
const { test, describe, before, after } = require("node:test");
const strict = require("node:assert/strict");
const plain = (x) => (x === undefined ? x : JSON.parse(JSON.stringify(x)));
const assert = Object.assign((...a) => strict(...a), strict, { deepEqual: (a, b, m) => strict.deepEqual(plain(a), plain(b), m) });
const fs = require("fs"), path = require("path"), vm = require("vm");
const { startMongoApp, api } = require("./helpers");
const { loadBrowser, memoryStorage } = require("./support/browser-model");

// ---- The site's AppController / AppView / BoardModel in one vm context (as o2-csv-files.test.js).
const ASSETS = path.resolve(__dirname, "..", "..", "site", "assets");
const read = (file) => fs.readFileSync(path.join(ASSETS, file), "utf8");
function loadController() {
  const window = { location: { search: "", origin: "http://jarc.invalid" }, localStorage: memoryStorage(), sessionStorage: memoryStorage(), dispatchEvent() {}, addEventListener() {} };
  const overlay = { innerHTML: "", querySelector: () => null };
  const context = vm.createContext({
    window, console, Intl, Date, URL, URLSearchParams, AbortController, encodeURIComponent, JSON, Map, Set, setTimeout, clearTimeout, structuredClone, crypto: globalThis.crypto, Blob,
    document: { documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: (sel) => (sel === "#overlay-root" ? overlay : null), querySelectorAll: () => [], body: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false } } },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } }
  });
  context.window = Object.assign(context, window);
  for (const file of ["ColumnTypes.js", "IconLibrary.js", "AppView.js", "ColumnSettings.js", "ResourceApiAdapter.js", "StorageService.js", "BoardModel.js"]) vm.runInContext(read(file), context, { filename: file });
  const source = read("AppController.js"), bootstrap = 'try { new AppController(document.querySelector("#app")); }';
  assert.ok(source.includes(bootstrap));
  vm.runInContext(`${source.slice(0, source.indexOf(bootstrap))}\nglobalThis.AppController = AppController;`, context, { filename: "AppController.js" });
  return { context, source };
}
const { context: ctx, source: CONTROLLER_SOURCE } = loadController();
const parseCsv = (text) => Object.create(ctx.AppController.prototype).parseCsv(text);
async function exportCsvOf(model) {
  const c = Object.create(ctx.AppController.prototype), downloads = [];
  c.model = model; c.view = { toast() {}, showMessage() {} }; c.download = (blob) => { downloads.push(blob); return true; };
  await c.exportCsv();
  assert.equal(downloads.length, 1);
  return downloads[0].text();
}
const cellsOf = (line) => { const cells = []; let cur = "", q = false; for (let i = 0; i < line.length; i++) { const ch = line[i]; if (q) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; } else if (ch === '"') q = true; else if (ch === ",") { cells.push(cur); cur = ""; } else cur += ch; } cells.push(cur); return cells; };
const csvq = (v) => `"${String(v).replaceAll('"', '""')}"`;
const csv = (rows) => ["Item,Clients,Total,Note", ...rows.map((r) => r.map(csvq).join(","))].join("\n");
const noLinks = (client) => client === undefined || client === null || client === "" || (Array.isArray(client) && !client.length);

// ---- World: board B ("Clients": Ana Reyes / Ben Cruz / Carla Diaz) and board A ("Pumps") with Connect → B and a Mirror of B.Value.
const B_COLUMNS = [{ key: "serial", label: "Name", type: "text", required: true }, { key: "value", label: "Value", type: "number" }];
const A_COLUMNS = (bId) => [
  { key: "serial", label: "Item", type: "text", required: true },
  { key: "client", label: "Clients", type: "connect", multiple: true, link: { boardId: bId } },
  { key: "total", label: "Total", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } },
  { key: "note", label: "Note", type: "text" }
];
const MARKERS = ["[restricted]", "[not loaded]", "[partial]", "[linked board deleted]", "[unavailable]"];
const HEX = /^[0-9a-f]{24}$/;
const MAPPING = { serial: "Item", client: "Clients", total: "Total", note: "Note" }; // an explicit mapping naming Connect / Mirror too
const until = async (check, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await new Promise((r) => setTimeout(r, 10)); } return false; };

let on, off, ws, B, A, b, originals;
const call = (app, method, p, body) => api(app.url, method, `/api/v1${p}`, body);
const recordsOf = async (boardId) => (await call(on, "GET", `/boards/${boardId}/records?limit=200`)).body.items;
const newBoardA = async (name) => (await call(on, "POST", `/workspaces/${ws}/boards`, { name, columns: A_COLUMNS(B.id) })).body.board;

async function tab(app, boardId) {
  const requests = [];
  const fetchImpl = async (u, init = {}) => {
    const res = await fetch(u, init);
    const p = new URL(String(u)).pathname, method = init.method || "GET";
    if (method !== "GET" && /\/(records|records\/batch|records\/[0-9a-f]{24})$/.test(p)) requests.push({ method, path: p, body: init.body ? JSON.parse(String(init.body)) : null, status: res.status, answer: await res.clone().text() });
    return res;
  };
  const browser = loadBrowser();
  const model = browser.newResourceModel({ baseUrl: `${app.url}/api/v1`, fetchImpl, timeoutMs: 5000 });
  await model.init();
  await model.loadFeatures();
  model.openBoard(boardId, ws);
  assert.ok(await until(() => !["loading", "none"].includes(model.boardLoadState(boardId).state)), "board loaded");
  await model.lastSave; await model.storage.queue;
  return { model, browser, requests };
}
async function importInto(app, boardId, rows, mapping = null) {
  const t = await tab(app, boardId);
  const before = new Set((await recordsOf(boardId)).map((r) => r.id));
  const result = t.model.importRows(rows, mapping);
  const saved = await t.model.whenSaved();
  await t.model.storage.queue;
  const created = (await recordsOf(boardId)).filter((r) => !before.has(r.id));
  const sent = t.requests.flatMap((r) => (r.body && Array.isArray(r.body.records) ? r.body.records : r.body ? [r.body] : []));
  return { result: plain(result), saved, requests: t.requests, sent, created, rollbacks: t.browser.events.filter((e) => e.type === "jarc-rollback").length };
}
// Every import now: succeeds, sends no Connect / Mirror key, stores records without links, imports Item and Note.
function assertImported(r, expected, label) {
  assert.equal(r.saved, true, `${label}: saved (${JSON.stringify(r.requests.map((q) => [q.method, q.path, q.status, q.answer.slice(0, 200)]))})`);
  assert.equal(r.rollbacks, 0, `${label}: nothing rolled back`);
  assert.ok(r.requests.length >= 1 && r.requests.every((q) => q.method === "POST" && q.status === 201), `${label}: creates only, all 201`);
  assert.equal(r.sent.length, expected.length, label);
  // Decided: an imported row leaves the Connect key ABSENT (not []), so nothing is sent for it before the browser knows the
  // Connect switch; checked on the rows validateImport returns and on every body sent.
  for (const s of r.sent) {
    assert.ok(!Object.hasOwn(s.values, "client"), `${label}: no Connect key sent, not even [] (${JSON.stringify(s.values)})`);
    assert.ok(!("total" in s.values), `${label}: no Mirror key sent`);
  }
  for (const v of r.result.valid) { assert.ok(!Object.hasOwn(v, "client"), `${label}: validateImport leaves the Connect key absent (not [])`); assert.ok(!Object.hasOwn(v, "total"), `${label}: and Mirror`); }
  const stored = Object.fromEntries(r.created.map((c) => [c.values.serial, c]));
  assert.deepEqual(Object.keys(stored).sort(), expected.map(([item]) => item).sort(), `${label}: every row stored`);
  for (const [item, note] of expected) {
    assert.equal(stored[item].values.note, note, `${label}: ${item} Note imported`);
    assert.ok(noLinks(stored[item].values.client), `${label}: ${item} stored without links (${JSON.stringify(stored[item].values.client)})`);
  }
}

before(async () => {
  on = await startMongoApp();
  off = await startMongoApp({ fake: on.fake, app: { features: { connectBoards: false } } });
  ws = (await call(on, "POST", "/workspaces", { name: "FU-O2 Connect" })).body.workspace.id;
  B = (await call(on, "POST", `/workspaces/${ws}/boards`, { name: "Clients", columns: B_COLUMNS })).body.board;
  b = {};
  for (const [name, value] of [["Ana Reyes", 10], ["Ben Cruz", 20], ["Carla Diaz", 5]]) b[name] = (await call(on, "POST", `/boards/${B.id}/records`, { values: { serial: name, value } })).body.record.id;
  A = await newBoardA("Pumps");
  for (const [serial, client] of [["Pump A", [b["Ana Reyes"]]], ["Pump B", [b["Ana Reyes"], b["Ben Cruz"]]], ["Pump C", []]]) {
    const made = await call(on, "POST", `/boards/${A.id}/records`, { values: { serial, client, note: "n" } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
  }
  originals = Object.fromEntries((await recordsOf(A.id)).map((r) => [r.id, { serial: r.values.serial, client: r.values.client }]));
});
after(async () => { await off?.close(); await on?.close(); });

describe("FU-O2-CONNECT: the browser's own CSV export of a Connect board, re-imported", () => {
  let text;
  test("export with relations loaded: Clients holds display names (no IDs) — unchanged", async () => {
    const { model } = await tab(on, A.id);
    model.relatedState().wanted = new Set(model.rows.map((r) => r.id));
    await model.flushRelated();
    text = await exportCsvOf(model);
    const lines = text.split("\n"), byItem = Object.fromEntries(lines.slice(1).map((l) => { const c = cellsOf(l); return [c[0], c]; }));
    assert.deepEqual(cellsOf(lines[0]), ["Item", "Clients", "Total", "Note"]);
    assert.equal(byItem["Pump A"][1], "Ana Reyes");
    assert.equal(byItem["Pump B"][1], "Ana Reyes, Ben Cruz");
    assert.equal(byItem["Pump C"][1], "");
    for (const id of Object.values(b)) assert.ok(!text.includes(id), "no record ID in the export");
  });

  for (const [mode, appOf] of [["Connect on", () => on], ["Connect off", () => off]]) {
    for (const [target, mapping] of [["into the same board, no mapping", null], ["into the same board, explicit mapping", MAPPING], ["into a new copy of the board, explicit mapping", MAPPING]]) {
      test(`${mode}, re-import ${target}: succeeds; Connect and Mirror are not sent; records stored without links; Item and Note imported`, async () => {
        assert.ok(text, "export ran first");
        const boardId = target.includes("copy") ? (await newBoardA(`Pumps copy ${mode} ${Date.now()}`)).id : A.id;
        const r = await importInto(appOf(), boardId, parseCsv(text), mapping);
        assert.equal(r.result.valid.length, 3);
        assert.equal(r.result.issues.length, 0);
        assert.equal(r.requests.length, 1);
        assert.equal(r.requests[0].path, `/api/v1/boards/${boardId}/records/batch`);
        assertImported(r, [["Pump A", "n"], ["Pump B", "n"], ["Pump C", "n"]], `${mode} ${target}`);
      });
    }
  }
});

describe("FU-O2-CONNECT: one Connect cell per import (paste-import-form text → parseCsv → importRows)", () => {
  const CASES = () => [
    ["a display name", "Ana Reyes", "name"],
    ["two display names", "Ana Reyes, Ben Cruz", "name"],
    ...MARKERS.map((m) => [`the marker ${m}`, m, "marker"]),
    ["a marker with names", "Ana Reyes [partial]", "marker"],
    ["one explicit record ID of B", b["Carla Diaz"], "id"],
    ["two explicit record IDs of B", `${b["Ben Cruz"]}, ${b["Carla Diaz"]}`, "id"],
    ["an upper-case record ID", b["Carla Diaz"].toUpperCase(), "id-upper"],
    ["a 24-hex ID that is not a record of B", "0123456789abcdef01234567", "id-unknown"],
    ["an empty cell", "", "empty"]
  ];
  const paste = (cell, item) => `﻿${csv([[item, cell, "999", "n"]]).replaceAll("\n", "\r\n")}`;
  const outcomes = {};
  for (const mode of ["Connect on", "Connect off"]) {
    test(`${mode}: every case (names, markers, explicit IDs, empty) imports the record without links; nothing is sent for Connect or Mirror`, async () => {
      const app = mode === "Connect on" ? on : off;
      const boardId = (await newBoardA(`Paste ${mode} ${Date.now()}`)).id;
      const seen = {};
      for (const [label, cell, kind] of CASES()) {
        const item = `Pump ${kind} ${Object.keys(seen).length}`;
        const r = await importInto(app, boardId, parseCsv(paste(cell, item)), MAPPING);
        seen[label] = { kind, cell, sent: r.sent.map((s) => s.values), stored: r.created.map((c) => c.values.client ?? null) };
        assert.equal(r.requests.length, 1, label);
        assert.equal(r.requests[0].path, `/api/v1/boards/${boardId}/records`, `${label}: one record → the single create`);
        assertImported(r, [[item, "n"]], `${mode} / ${label}`);
      }
      outcomes[mode] = seen;
    });
  }

  test("explicit IDs are NOT imported (owner decision), but the session API still links explicit IDs (the link picker's path)", async () => {
    for (const seen of Object.values(outcomes)) for (const label of ["one explicit record ID of B", "two explicit record IDs of B"]) {
      assert.ok(seen[label], label);
      for (const v of seen[label].sent) assert.ok(!("client" in v), `${label}: not sent`);
      for (const client of seen[label].stored) assert.ok(noLinks(client), `${label}: no link stored`);
    }
    const made = await call(on, "POST", `/boards/${A.id}/records`, { values: { serial: "Pump API", client: [b["Carla Diaz"]], note: "api" } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.deepEqual(made.body.record.values.client, [b["Carla Diaz"]]);
    const stored = (await recordsOf(A.id)).find((r) => r.id === made.body.record.id);
    assert.deepEqual(stored.values.client, [b["Carla Diaz"]]);
  });

  // ---- [safety] (from the reproduction; all expected to pass now).
  for (const mode of ["Connect on", "Connect off"]) {
    test(`[safety] ${mode}: a display name or an export marker is never sent to the server as a Connect value`, async () => {
      const seen = outcomes[mode];
      assert.ok(seen, "the per-cell test ran first");
      for (const [label, o] of Object.entries(seen)) if (o.kind === "name" || o.kind === "marker") {
        for (const values of o.sent) { const v = values.client; assert.ok(v === undefined || v === "" || (Array.isArray(v) && v.every((x) => HEX.test(x))), `${label}: sent ${JSON.stringify(v)}`); }
      }
    });
    test(`[safety] ${mode}: no record is ever stored with a link made from a display name or a marker`, async () => {
      const seen = outcomes[mode];
      assert.ok(seen);
      for (const [label, o] of Object.entries(seen)) if (o.kind === "name" || o.kind === "marker") for (const client of o.stored) assert.ok(noLinks(client), `${label}: stored ${JSON.stringify(client)}`);
    });
    test(`[safety] ${mode}: an unknown or malformed ID never becomes a link`, async () => {
      const seen = outcomes[mode];
      assert.ok(seen);
      for (const label of ["an upper-case record ID", "a 24-hex ID that is not a record of B"]) for (const client of seen[label].stored) assert.ok(noLinks(client), `${label}: stored ${JSON.stringify(client)}`);
    });
  }

  test("[safety] Mirror columns are never written by an import (no request body carries the Mirror key)", async () => {
    assert.equal(Object.keys(outcomes).length, 2);
    for (const seen of Object.values(outcomes)) for (const [label, o] of Object.entries(seen)) for (const values of o.sent) assert.ok(!("total" in values), label);
  });

  test("a mixed import (empty / name / ID) is one batch and every row is stored without links (Connect on)", async () => {
    const boardId = (await newBoardA(`Mixed ${Date.now()}`)).id;
    const r = await importInto(on, boardId, parseCsv(csv([["Pump M1", "", "", "n1"], ["Pump M2", "Ana Reyes", "", "n2"], ["Pump M3", b["Carla Diaz"], "", "n3"]])), MAPPING);
    assert.equal(r.requests.length, 1);
    assert.equal(r.requests[0].path, `/api/v1/boards/${boardId}/records/batch`);
    assertImported(r, [["Pump M1", "n1"], ["Pump M2", "n2"], ["Pump M3", "n3"]], "mixed");
  });

  test("a JSON list import holding explicit Connect arrays is not imported either (Connect left out)", async () => {
    const boardId = (await newBoardA(`JSON ${Date.now()}`)).id;
    const r = await importInto(on, boardId, [{ serial: "Pump J", client: [b["Ana Reyes"]], total: 30, note: "j" }]);
    assertImported(r, [["Pump J", "j"]], "JSON list");
  });
});

describe("FU-O2-CONNECT [safety]: an import never changes the links of records that already exist", () => {
  test("after every import above (and one more import into A reusing existing names), A's original records keep their links; imports only create", async () => {
    const t = await tab(on, A.id);
    const rows = parseCsv(csv([["Pump A", "Ben Cruz", "", "same name as an existing record"], ["Pump B", "", "", "n"], ["Pump C", "Carla Diaz", "", "n"]]));
    t.model.importRows(rows, MAPPING);
    assert.equal(await t.model.whenSaved(), true);
    await t.model.storage.queue;
    assert.ok(t.requests.length && t.requests.every((q) => q.method === "POST" && /\/boards\/[0-9a-f]{24}\/records(\/batch)?$/.test(q.path)), `only creates: ${JSON.stringify(t.requests.map((q) => [q.method, q.path]))}`);
    const now = Object.fromEntries((await recordsOf(A.id)).filter((r) => originals[r.id]).map((r) => [r.id, { serial: r.values.serial, client: r.values.client }]));
    assert.deepEqual(now, originals);
  });
});

// An imported record has no Connect key in this browser until it is loaded again. Linking it with the link picker (updateCell) and
// undoing must leave screen and server without links, as on a3df67c (882dffa kept the links on the server, unseen).
describe("FU-O2-CONNECT: undo after linking a record imported in the same tab (Connect on)", () => {
  const world = async () => {
    const boardId = (await newBoardA(`Undo ${Date.now()} ${Math.random()}`)).id, t = await tab(on, boardId), m = t.model;
    const settle = async () => { for (let last = null; last !== m.lastSave;) { last = m.lastSave; await last; await m.storage.queue; } };
    m.importRows(parseCsv(csv([["Imp", "", "", "n"]])), MAPPING); // a blank cell: a3df67c imports it too, so this can be compared there
    await settle();
    const row = () => m.rows.find((r) => r.serial === "Imp");
    const both = async (client, note, label) => {
      await settle();
      const stored = (await recordsOf(boardId)).find((r) => r.values.serial === "Imp").values;
      assert.deepEqual([m.valueList(row().client), row().note], [client, note], `${label}: on screen`);
      assert.deepEqual([stored.client ?? [], stored.note], [client, note], `${label}: on the server`);
      assert.equal(t.browser.events.filter((e) => e.type === "jarc-rollback").length, 0, `${label}: nothing rolled back`);
    };
    await both([], "n", "imported");
    return { m, row, both, boardId, link: (ids) => m.updateCell(row().id, "client", ids), note: (text) => m.updateCell(row().id, "note", text) };
  };
  test("link → undo → redo → undo", async () => {
    const w = await world(), ana = [b["Ana Reyes"]];
    w.link(ana); await w.both(ana, "n", "linked");
    assert.equal(w.m.undo(), "Clients change undone"); await w.both([], "n", "undone");
    w.m.redo(); await w.both(ana, "n", "redone");
    w.m.undo(); await w.both([], "n", "undone again");
  });
  test("another edit, then link: two undos, each saved or both at once", async () => {
    for (const atOnce of [false, true]) {
      const w = await world(), ids = [b["Ana Reyes"], b["Ben Cruz"]];
      w.note("edited"); await w.both([], "edited", "edited");
      w.link(ids); await w.both(ids, "edited", "linked");
      w.m.undo(); if (!atOnce) await w.both([], "edited", "first undo");
      w.m.undo(); await w.both([], "n", `second undo (at once: ${atOnce})`);
    }
  });
  test("undoing the import itself after linking removes the record", async () => {
    const w = await world();
    w.link([b["Ana Reyes"]]); await w.both([b["Ana Reyes"]], "n", "linked");
    w.m.undo(); await w.both([], "n", "undone");
    assert.equal(w.m.undo(), "Import undone");
    assert.equal(await w.m.whenSaved(), true); await w.m.storage.queue;
    assert.deepEqual(await recordsOf(w.boardId), []);
  });
});

// ---- The import preview (AppView.showImportPreview rendered in the vm).
const vmModel = (columns, rows = []) => { const m = Object.create(ctx.BoardModel.prototype); Object.defineProperties(m, { board: { value: { id: "0".repeat(23) + "a", name: "Pumps", columns, records: rows } }, rows: { value: rows } }); m.screen = "board"; return m; };
const previewOf = (model, rows) => { const view = Object.create(ctx.AppView.prototype); let html = ""; view.overlay = (h) => { html = h; }; view.showImportPreview(model, rows); return html; };
const previewHtml = (columns, rows) => previewOf(vmModel(columns), rows); // no storage: nothing is available, as in local mode
const noteOf = (html) => (html.match(/<p class="import-note">([^<]*)<\/p>/) || [])[1];
// A signed-in browser's model (resource mode, uploads, Connect on unless features say otherwise).
//   answer: what /related answers (read by the real flushRelated), "fails", or null = not answered yet;
//   page: the restricted / broken columns the records page named; workspaces: the boards this browser knows.
const RID = "0".repeat(23) + "1";
const ANSWER = (over = {}) => ({ linked: {}, values: { [RID]: {} }, restricted: [], unavailable: [], unavailableReasons: {}, partial: {}, ...over });
async function signedIn(columns, { answer = ANSWER(), features = { connectBoards: true }, page = {}, workspaces = [], rows = [{ id: RID, serial: "Pump" }] } = {}) {
  const m = vmModel(columns, rows);
  m.features = features; m.workspaces = workspaces;
  m.storage = { adapter: { mode: "resource", uploadAttachment() {} }, related: async () => { if (answer === "fails") throw new Error("offline"); return answer; }, restrictedColumns: () => new Set(page.restricted || []), brokenColumns: () => new Set(page.broken || []) };
  if (answer) { m.relatedState().wanted = new Set([RID]); await m.flushRelated(); }
  assert.equal(m.relatedState().access.has(m.board.id), Boolean(answer) && answer !== "fails", "the /related answer was read");
  return m;
}
const mappingPart = (html) => { const start = html.indexOf('<div class="import-mapping">'); assert.ok(start >= 0); return html.slice(start, html.indexOf("</div>", start)); };

describe("FU-O2-CONNECT: the import preview", () => {
  const COLS = [...A_COLUMNS("0".repeat(23) + "b"), { key: "photos", label: "Files", type: "files" }];
  const note = noteOf;
  test("Connect + Mirror + Files board, everything usable: no selects for them; the note lists them and says what to do for each type, in order", async () => {
    const html = previewOf(await signedIn(COLS), parseCsv(csv([["Pump A", "Ana Reyes", "30", "n"]])));
    const mapping = mappingPart(html);
    assert.match(mapping, /<select name="serial"/);
    assert.match(mapping, /<select name="note"/);
    for (const key of ["client", "total", "photos"]) assert.doesNotMatch(mapping, new RegExp(`name="${key}"`), key);
    assert.equal(note(html), "Not imported: Clients, Total, Files. After importing, add files by uploading; link records with the link picker; mirrored values fill in from the links.");
    assert.match(html, /1 rows found\. 1 ready to import\. 0 need review\./);
  });
  test("Connect + Mirror board (no Files): the note has the link and mirror parts only", async () => {
    const html = previewOf(await signedIn(A_COLUMNS("0".repeat(23) + "b")), parseCsv(csv([["Pump A", "Ana Reyes", "30", "n"]])));
    assert.equal(note(html), "Not imported: Clients, Total. After importing, link records with the link picker; mirrored values fill in from the links.");
    for (const key of ["client", "total"]) assert.doesNotMatch(mappingPart(html), new RegExp(`name="${key}"`), key);
  });
  test("Files-only board: the note has the upload part only", async () => {
    const html = previewOf(await signedIn([{ key: "serial", label: "Item", type: "text", required: true }, { key: "photos", label: "Files", type: "files" }], { answer: null }), [ // no Connect column: /related is never asked
{ Item: "Pump A", Files: "pump-photo.png" }]);
    assert.equal(note(html), "Not imported: Files. After importing, add files by uploading.");
    assert.doesNotMatch(mappingPart(html), /name="photos"/);
  });
  test("a board without Connect / Mirror / Files columns shows no note", () => {
    const html = previewHtml([{ key: "serial", label: "Item", type: "text", required: true }, { key: "note", label: "Note", type: "text" }], [{ Item: "Pump A", Note: "n" }]);
    assert.doesNotMatch(html, /import-note|Not imported/);
    assert.match(mappingPart(html), /<select name="note"/);
  });
});

describe("FU-O2-CONNECT: the import note advises only what works now", () => {
  const BID = "0".repeat(23) + "b";
  const COLS = [...A_COLUMNS(BID), { key: "photos", label: "Files", type: "files" }];
  const ROWS = [{ Item: "Pump A", Clients: "Ana Reyes", Total: "30", Note: "n", Files: "a.png" }];
  const NAMES_ONLY = "Not imported: Clients, Total, Files.";
  const UPLOAD_ONLY = "Not imported: Clients, Total, Files. After importing, add files by uploading.";
  const NO_MIRROR = "Not imported: Clients, Total, Files. After importing, add files by uploading; link records with the link picker.";
  const ALL = "Not imported: Clients, Total, Files. After importing, add files by uploading; link records with the link picker; mirrored values fill in from the links.";
  const noteFor = async (options, columns = COLS) => noteOf(previewOf(await signedIn(columns, options), ROWS));

  test("local mode: the names only", () => {
    assert.equal(noteOf(previewHtml(COLS, ROWS)), NAMES_ONLY);
  });
  for (const [label, options] of [
    ["Connect off", { features: { connectBoards: false } }],
    ["features not known", { features: {} }],
    ["Connect's link index unavailable (connectStatus)", { features: { connectBoards: true, connectStatus: "unavailable" } }],
    ["Connect column restricted", { answer: ANSWER({ restricted: ["client", "total"] }) }],
    ["Connect column restricted, known from the records page only", { answer: null, page: { restricted: ["client", "total"] } }],
    ["linked board deleted", { answer: ANSWER({ broken: ["client"], unavailable: ["client", "total"], unavailableReasons: { client: "broken", total: "connect-broken" } }) }],
    ["linked board deleted, known from the records page only", { answer: null, page: { restricted: ["client", "total"], broken: ["client"] } }],
    ["linked board archived (/related)", { answer: ANSWER({ archived: ["client"] }) }],
    ["linked board archived (this browser's board list)", { workspaces: [{ id: "w", boards: [{ id: BID, archived: true }] }] }],
    ["linked board in an archived workspace", { workspaces: [{ id: "w", archived: true, boards: [{ id: BID }] }] }],
    ["Connect column unavailable", { answer: ANSWER({ status: "unavailable", unavailable: ["client", "total"], unavailableReasons: { client: "relations-unavailable", total: "relations-unavailable" } }) }]
  ]) test(`${label}: the upload advice only`, async () => { assert.equal(await noteFor(options), UPLOAD_ONLY); });

  test("the linked board open and not archived in this browser's board list: all three", async () => {
    assert.equal(await noteFor({ workspaces: [{ id: "w", boards: [{ id: BID, archived: false }] }] }), ALL);
  });
  for (const [label, options] of [
    ["no /related answer yet", { answer: null }],
    ["/related failed", { answer: "fails" }],
    ["Mirror columns switched off", { answer: ANSWER({ unavailable: ["total"], unavailableReasons: { total: "mirror-off" } }) }],
    ["Mirror columns not available for this board", { answer: ANSWER({ unavailable: ["total"], unavailableReasons: { total: "mirror-out-of-scope" } }) }],
    ["the mirrored column is gone", { answer: ANSWER({ unavailable: ["total"], unavailableReasons: { total: "source-missing" } }) }],
    ["only the Mirror is restricted", { answer: ANSWER({ restricted: ["total"] }) }]
  ]) test(`${label}: no mirrored-values advice, the link picker still named`, async () => { assert.equal(await noteFor(options), NO_MIRROR); });

  const TWO = [...COLS, { key: "site", label: "Sites", type: "connect", multiple: true, link: { boardId: "0".repeat(23) + "e" } }, { key: "area", label: "Area", type: "mirror", mirror: { via: "site", column: "value", show: "sum" } }];
  test("two Connect columns, one usable: it is named, and so is the Mirror that follows it", async () => {
    assert.equal(await noteFor({ answer: ANSWER({ restricted: ["site", "area"] }) }, TWO), "Not imported: Clients, Total, Files, Sites, Area. After importing, add files by uploading; link records with the link picker in Clients; mirrored values fill in from the links in Total.");
    assert.equal(await noteFor({ answer: ANSWER({ archived: ["client"] }) }, TWO), "Not imported: Clients, Total, Files, Sites, Area. After importing, add files by uploading; link records with the link picker in Sites; mirrored values fill in from the links in Area.");
  });
  test("two Connect columns, both usable: no column is named; one Mirror switched off: only the other Mirror is", async () => {
    assert.equal(await noteFor({}, TWO), "Not imported: Clients, Total, Files, Sites, Area. After importing, add files by uploading; link records with the link picker; mirrored values fill in from the links.");
    assert.equal(await noteFor({ answer: ANSWER({ unavailable: ["area"], unavailableReasons: { area: "mirror-off" } }) }, TWO), "Not imported: Clients, Total, Files, Sites, Area. After importing, add files by uploading; link records with the link picker; mirrored values fill in from the links in Total.");
  });
  test("a Mirror whose own Connect column takes no links isn't advised, though another Connect column is usable", async () => {
    // Archived: the server reports only the Connect column, nothing about its Mirror.
    assert.equal(await noteFor({ answer: ANSWER({ archived: ["site"] }) }, TWO.filter((c) => c.key !== "total")), "Not imported: Clients, Files, Sites, Area. After importing, add files by uploading; link records with the link picker in Clients.");
    const orphan = TWO.filter((c) => c.key !== "total" && c.key !== "site");
    assert.equal(await noteFor({ answer: ANSWER({ unavailable: ["area"], unavailableReasons: { area: "connect-missing" } }) }, orphan), "Not imported: Clients, Files, Area. After importing, add files by uploading; link records with the link picker.");
  });

  // ---- Models loaded from the real API (features, /related and the adapter are the real ones).
  const realBoard = async (name) => {
    const target = (await call(on, "POST", `/workspaces/${ws}/boards`, { name: `${name} clients`, columns: B_COLUMNS })).body.board;
    const linked = (await call(on, "POST", `/boards/${target.id}/records`, { values: { serial: "Ana Reyes", value: 10 } })).body.record.id;
    const made = await call(on, "POST", `/workspaces/${ws}/boards`, { name, columns: [...A_COLUMNS(target.id), { key: "photos", label: "Files", type: "files" }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const record = await call(on, "POST", `/boards/${made.body.board.id}/records`, { values: { serial: "Pump A", client: [linked], note: "n" } });
    assert.equal(record.status, 201, JSON.stringify(record.body));
    return { target, boardId: made.body.board.id };
  };
  const askRelated = async (model) => {
    model.relatedState().wanted = new Set(Array.from(model.rows, (r) => r.id));
    await model.flushRelated();
    assert.equal(model.relatedState().access.has(String(model.board.id)), true, "/related answered");
  };
  test("real API, Connect on: no mirrored-values advice before /related has answered, all three after", async () => {
    const { boardId } = await realBoard("Note on"), { model } = await tab(on, boardId);
    assert.equal(model.relationsAvailable, true);
    assert.equal(model.relatedState().access.size, 0);
    assert.equal(noteOf(previewOf(model, ROWS)), NO_MIRROR);
    await askRelated(model);
    assert.equal(noteOf(previewOf(model, ROWS)), ALL);
  });
  test("real API, Connect off: the upload advice only, before and after /related has answered", async () => {
    const { boardId } = await realBoard("Note off"), { model } = await tab(off, boardId);
    assert.equal(model.features.connectBoards, false);
    assert.equal(noteOf(previewOf(model, ROWS)), UPLOAD_ONLY);
    await askRelated(model);
    assert.equal(noteOf(previewOf(model, ROWS)), UPLOAD_ONLY);
  });
  test("real API, Connect on, the linked board archived: the upload advice only", async () => {
    const { target, boardId } = await realBoard("Note archived");
    const { version } = (await call(on, "GET", `/boards/${target.id}`)).body.board;
    const archived = await call(on, "PATCH", `/boards/${target.id}`, { expectedVersion: version, archived: true });
    assert.equal(archived.status, 200, JSON.stringify(archived.body));
    const { model } = await tab(on, boardId);
    await askRelated(model);
    assert.equal(model.relationsAvailable, true);
    assert.equal(noteOf(previewOf(model, ROWS)), UPLOAD_ONLY);
  });
});

// ---- Cell paste and Delete through the real AppController.onPaste / clearCells (vm; updateCells spied, so nothing is saved).
describe("FU-O2-CONNECT: pasting into Connect / Mirror cells is refused", () => {
  const BID = "0".repeat(23) + "b";
  const COLS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "note", label: "Note", type: "text" }, { key: "client", label: "Clients", type: "connect", multiple: true, link: { boardId: BID } },
    { key: "total", label: "Total", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } }, { key: "owner", label: "Owner", type: "owner" }];
  const LINKED = "0".repeat(23) + "c";
  const ROW = () => ({ id: "r1", serial: "Pump A", note: "old", client: [LINKED], owner: [] });
  // Without a model: no storage, so the link picker can't be used.
  const setup = (m = vmModel(COLS, [ROW()])) => {
    const rows = m.rows, updates = [], toasts = [];
    m.updateCells = (changes, label) => { updates.push({ changes: plain(changes), label }); return changes.length; };
    const c = Object.create(ctx.AppController.prototype);
    c.model = m; c.view = { toast: (t) => toasts.push(t), showConfirm: (...a) => toasts.push(`confirm: ${a[0]}`) }; c.update = () => {};
    c.cellRange = null;
    c.gridOrder = () => ({ rows: ["r1"], cols: COLS.map((x) => x.key) });
    c.rangeCells = (cell) => ({ rows: ["r1"], cols: [cell.field] });
    const paste = (field, text) => { const cell = { field }; c.focusedCell = () => cell; c.onPaste({ clipboardData: { getData: () => text }, preventDefault() {} }); };
    const clear = (field) => c.clearCells({ field });
    return { m, c, rows, updates, toasts, paste, clear };
  };
  const usable = (options) => signedIn(COLS, { ...options, rows: [ROW()] }).then(setup);

  for (const [label, text] of [["a display name", "Ana Reyes"], ["an explicit record ID", "0".repeat(23) + "d"], ["an empty string", ""]]) {
    test(`${label} pasted into a Connect cell changes nothing, saves nothing, and says links can't be pasted (and to use the link picker only when usable)`, async () => {
      for (const [s, toast] of [[setup(), "Links can't be pasted."], [await usable(), "Links can't be pasted. Use the link picker in the link cell."], [await usable({ features: { connectBoards: false } }), "Links can't be pasted."], [await usable({ answer: ANSWER({ restricted: ["client", "total"] }) }), "Links can't be pasted."]]) {
        s.paste("client", text);
        assert.deepEqual(s.updates, []);
        assert.deepEqual(plain(s.rows[0].client), [LINKED]);
        assert.deepEqual(s.toasts, [toast]);
      }
    });
  }
  test("pasting into a Mirror cell is refused the same way (never naming the link picker)", async () => {
    for (const s of [setup(), await usable()]) {
      s.paste("total", "30");
      assert.deepEqual(s.updates, []);
      assert.deepEqual(s.toasts, ["Mirrored values can't be pasted."]);
    }
  });
  test("link picker usable: the mixed and the nothing-pasted messages end with the picker sentence; what is pasted is the same", async () => {
    const s = await usable();
    s.paste("note", "new note\tAna Reyes\t30\tAna Reyes"); // Note, Clients, Total, Owner
    assert.equal(s.updates.length, 1);
    assert.deepEqual(s.updates[0].changes, [{ id: "r1", field: "note", value: "new note" }]);
    assert.deepEqual(plain(s.rows[0].client), [LINKED]);
    assert.deepEqual(s.toasts, ["Pasted 1 cell · 3 skipped: 1 link cell, 1 mirrored cell, 1 not valid for its column. No links were added or restored. Use the link picker in the link cell."]);
    const t = await usable();
    t.paste("client", "Ana Reyes\t\tAna Reyes");
    assert.deepEqual(t.updates, []);
    assert.deepEqual(t.toasts, ["Nothing pasted: 3 values don't fit their columns. Links and mirrored values can't be pasted. Use the link picker in the link cell."]);
  });
  test("a mixed paste (Note + Clients): the Note cell is pasted, the Connect cell skipped; the message counts the link cell", () => {
    const s = setup();
    s.paste("note", "new note\tAna Reyes");
    assert.equal(s.updates.length, 1);
    assert.deepEqual(s.updates[0].changes, [{ id: "r1", field: "note", value: "new note" }]);
    assert.deepEqual(s.toasts, ["Pasted 1 cell · 1 skipped: 1 link cell. No links were added or restored."]);
    assert.deepEqual(plain(s.rows[0].client), [LINKED]);
  });
  test("nothing pasted with link cells AND another refused cell (Clients + Total + Owner): the generic message plus what can't be pasted", () => {
    const s = setup();
    s.paste("client", "Ana Reyes\t\tAna Reyes"); // Clients, Total, Owner
    assert.deepEqual(s.updates, []);
    assert.deepEqual(s.toasts, ["Nothing pasted: 3 values don't fit their columns. Links and mirrored values can't be pasted."]);
  });
  test("no link cell involved: the generic messages are unchanged (no hint, no trailing period)", () => {
    const s = setup();
    s.paste("owner", "Ana Reyes");
    assert.deepEqual(s.toasts, ["Nothing pasted: 1 value doesn't fit its column"]);
    const t = setup();
    t.c.gridOrder = () => ({ rows: ["r1"], cols: ["note", "owner"] }); // Note then People: a non-link refusal next to a change
    t.paste("note", "new note\tAna Reyes");
    assert.equal(t.updates.length, 1);
    assert.deepEqual(t.updates[0].changes, [{ id: "r1", field: "note", value: "new note" }]);
    assert.deepEqual(t.toasts, ["Pasted 1 cell · 1 skipped (not valid for its column)"]);
  });
  test("Delete / Backspace still clears a Connect cell (an explicit action; unchanged)", () => {
    const s = setup();
    s.clear("client");
    assert.equal(s.updates.length, 1);
    assert.deepEqual(s.updates[0], { changes: [{ id: "r1", field: "client", value: [] }], label: "Clear undone" });
    assert.deepEqual(s.toasts, ["Cleared 1 cell"]);
  });
  test("pasteValue: Connect and Mirror are INVALID like People, Files and Group", () => {
    const m = vmModel(COLS);
    for (const type of ["owner", "files", "group", "connect", "mirror"]) assert.equal(m.pasteValue({ key: "x", type }, "Anything"), ctx.BoardModel.INVALID, type);
  });
});

describe("FU-O2-CONNECT harness", () => {
  test("the confirm-import-form / paste-import-form actions still go through parseCsv and model.importRows", () => {
    assert.match(CONTROLLER_SOURCE, /action==="confirm-import-form"\)\{[^\n]*this\.model\.importRows\(this\.pendingImport,data\)/);
    assert.match(CONTROLLER_SOURCE, /action==="paste-import-form"\)\{[^\n]*const rows=this\.parseCsv\(data\.text\)/);
  });
});
