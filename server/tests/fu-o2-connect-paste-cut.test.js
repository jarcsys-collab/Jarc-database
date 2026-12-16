// FU-O2-CONNECT, gaps left by fu-o2-connect-import.test.js: (1) one value pasted over a selected range holding Connect / Mirror
// cells, (2) the "Replace N filled cells?" confirmation with link cells in the paste, (3) Ctrl+X on Connect / Mirror cells, then
// paste-back and undo.
//
// Nothing is spied except the drawing: the REAL AppController (onCut / onCopy / onPaste / applyPaste / clearCells / undoRedo /
// onClick), AppView.showConfirm / closeOverlay and BoardModel (updateCells, undo, rollback) run in one vm context over the REAL
// ResourceApiAdapter and StorageService, against the real API on fake MongoDB: Connect ON, and Connect OFF (production's setting;
// a second app on the same fake database). Only the DOM the code reads is a stub: the grid's rows / cells, the focused cell, the
// overlay's innerHTML and the clipboard. update() (redraw) does nothing and toast() records its text. Synthetic data only.
//
// Section 4: the paste messages per state of the Connect column (the link picker is named only where it can be used).
//
// Names: [both] must hold on a3df67c AND e0682b0; [e0682b0] is the candidate only (its message texts are those of the later
// message-only change); [messages] is that change only; [compare] prints what was observed.
const { test, describe, before, after } = require("node:test");
const strict = require("node:assert/strict");
const plain = (x) => (x === undefined ? x : JSON.parse(JSON.stringify(x)));
const assert = Object.assign((...a) => strict(...a), strict, { deepEqual: (a, b, m) => strict.deepEqual(plain(a), plain(b), m) });
const fs = require("fs"), path = require("path"), vm = require("vm");
const { ObjectId } = require("mongodb");
const { RecordLinkStatus } = require("../src/relations/record-links");
const { startMongoApp, api } = require("./helpers");
const { memoryStorage } = require("./support/browser-model");

const ASSETS = path.resolve(__dirname, "..", "..", "site", "assets");
const read = (file) => fs.readFileSync(path.join(ASSETS, file), "utf8");
const events = [];
const overlay = { innerHTML: "", dataset: {}, children: [], querySelector: () => null };
const doc = {
  activeElement: null, documentElement: { dataset: {}, style: { setProperty() {} } },
  querySelector: (sel) => (sel === "#overlay-root" ? overlay : null), querySelectorAll: () => [],
  body: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false } }
};
const localStorage = memoryStorage();
const ctx = (() => {
  const context = vm.createContext({
    console, Intl, Date, URL, URLSearchParams, AbortController, setTimeout, clearTimeout, structuredClone, crypto: globalThis.crypto, Blob, document: doc,
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
    location: { search: "", origin: "http://jarc.invalid", pathname: "/" }, localStorage, sessionStorage: memoryStorage(),
    dispatchEvent: (e) => { events.push(e); }, addEventListener() {}, getSelection: () => ({ toString: () => "" })
  });
  context.window = context;
  for (const file of ["ColumnTypes.js", "IconLibrary.js", "AppView.js", "ColumnSettings.js", "ResourceApiAdapter.js", "StorageService.js", "FilterValues.js", "BoardModel.js"]) vm.runInContext(read(file), context, { filename: file });
  const source = read("AppController.js"), bootstrap = 'try { new AppController(document.querySelector("#app")); }';
  assert.ok(source.includes(bootstrap));
  vm.runInContext(`${source.slice(0, source.indexOf(bootstrap))}\nglobalThis.AppController = AppController;`, context, { filename: "AppController.js" });
  return context;
})();

// ---- World: board Clients, and a fresh board Pumps per test.
const COLUMNS = (bId) => [ // in the grid's order
  { key: "serial", label: "Item", type: "text", required: true },
  { key: "note", label: "Note", type: "text" },
  { key: "client", label: "Clients", type: "connect", multiple: true, link: { boardId: bId } },
  { key: "lead", label: "Lead", type: "connect", link: { boardId: bId } },
  { key: "total", label: "Total", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } },
  { key: "place", label: "Place", type: "text" }
];
const ROWS = ["P1", "P2", "P3"];
let on, off, notReady, ws, B, ANA, BEN, CARLA, names; // notReady: Connect ON, the record link index failed its start-up check
const appOf = (mode) => ({ ON: on, OFF: off, "NOT READY": notReady })[mode];
const call = (method, p, body) => api(on.url, method, `/api/v1${p}`, body);
const cellsOf = (v) => ({ note: v.note ?? "", client: v.client ?? [], lead: v.lead ?? [], place: v.place ?? "" });
const START = () => ({
  P1: { note: "n1", client: [ANA], lead: [BEN], place: "p1" },
  P2: { note: "", client: [ANA, BEN], lead: [], place: "p2" },
  P3: { note: "", client: [], lead: [CARLA], place: "" }
});
const withCells = (changes) => { const s = START(); for (const [item, v] of Object.entries(changes)) Object.assign(s[item], v); return s; };
const named = (value) => (Array.isArray(value) ? value.map((v) => names[v] || `NOT A LINK: ${v}`) : value);

before(async () => {
  on = await startMongoApp();
  off = await startMongoApp({ fake: on.fake, app: { features: { connectBoards: false } } });
  notReady = await startMongoApp({ fake: on.fake, app: { relations: new RecordLinkStatus({ ok: false, reason: "index-missing:to_record" }) } });
  ws = (await call("POST", "/workspaces", { name: "FU-O2 paste and cut" })).body.workspace.id;
  B = (await call("POST", `/workspaces/${ws}/boards`, { name: "Clients", columns: [{ key: "serial", label: "Name", type: "text", required: true }, { key: "value", label: "Value", type: "number" }] })).body.board;
  const add = async (serial, value) => (await call("POST", `/boards/${B.id}/records`, { values: { serial, value } })).body.record.id;
  ANA = await add("Ana Reyes", 10); BEN = await add("Ben Cruz", 20); CARLA = await add("Carla Diaz", 5);
  names = { [ANA]: "Ana", [BEN]: "Ben", [CARLA]: "Carla" };
});
after(async () => { await notReady?.close(); await off?.close(); await on?.close(); });

// A new Pumps board opened in a "browser tab" on the Connect ON / OFF / NOT READY app. columns / start: another board layout and
// its cells (Ana is linked somewhere on it when loadNames). beforeOpen: a change on the server before the browser reads anything;
// seen: what the API then returns, when that differs from start.
async function open(mode, { loadNames = true, columns = COLUMNS(B.id), start = START(), beforeOpen = null, seen = start } = {}) {
  const made = await call("POST", `/workspaces/${ws}/boards`, { name: "Pumps", columns });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const board = made.body.board, ids = {}, cols = columns.map((c) => c.key);
  for (const item of ROWS) {
    const r = await call("POST", `/boards/${board.id}/records`, { values: { serial: item, ...start[item] } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    ids[item] = r.body.record.id;
  }
  await beforeOpen?.();
  localStorage.store.clear(); events.length = 0; overlay.innerHTML = ""; doc.activeElement = null;
  const requests = [];
  const fetchImpl = async (u, init = {}) => {
    const res = await fetch(u, init), method = init.method || "GET";
    if (method !== "GET") requests.push({ method, path: new URL(String(u)).pathname, body: init.body ? JSON.parse(String(init.body)) : null, status: res.status, answer: await res.clone().text() });
    return res;
  };
  const m = new ctx.BoardModel(new ctx.StorageService(new ctx.ResourceApiAdapter({ baseUrl: `${appOf(mode).url}/api/v1`, fetch: fetchImpl, timeoutMs: 5000 })));
  await m.init();
  await m.loadFeatures();
  assert.equal(m.features.connectBoards === true, mode !== "OFF", "the browser knows the Connect switch");
  assert.equal(m.features.connectStatus, mode === "NOT READY" ? "unavailable" : undefined, "and whether Connect is ready");
  m.openBoard(board.id, ws);
  for (const end = Date.now() + 5000; ["loading", "none"].includes(m.boardLoadState(board.id).state) && Date.now() < end;) await new Promise((r) => setTimeout(r, 10));
  assert.equal(m.rows.length, 3, "records loaded");

  const toasts = [];
  const view = Object.create(ctx.AppView.prototype); view.toast = (text) => { toasts.push(text); };
  const trs = ROWS.map((item) => ({ dataset: { recordContext: ids[item] }, querySelectorAll: (sel) => (sel === ".cell-display" ? cols.map((field) => ({ dataset: { id: ids[item], field } })) : []) }));
  const c = Object.create(ctx.AppController.prototype);
  c.model = m; c.view = view; c.auth = { authenticated: true }; c.cellRange = null; c.pendingPaste = null; c.update = () => {};
  c.root = { contains: () => true, querySelector: () => null, querySelectorAll: (sel) => (sel === ".editable-table tbody tr[data-record-context]" ? trs : []) };

  const s = { c, m, ids, boardId: board.id, requests, toasts, clip: null };
  s.settle = async () => { for (let last = null; last !== m.lastSave;) { last = m.lastSave; await last; await m.storage.queue; } };
  // from / to: "P1.note"; with `to` the range is selected as Shift + arrows does (cellRange.anchor / .focus).
  const select = (from, to) => {
    const at = (cell) => { const [item, field] = cell.split("."); return { id: ids[item], field }; };
    doc.activeElement = { dataset: at(from), classList: { contains: (x) => x === "cell-display" } };
    c.cellRange = to ? { anchor: at(from), focus: at(to) } : null;
  };
  s.cut = (from, to) => { select(from, to); s.clip = null; const e = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, clipboardData: { setData: (type, text) => { if (type === "text/plain") s.clip = text; } } }; c.onCut(e); return s.clip; };
  s.paste = (text, from, to) => { select(from, to); c.onPaste({ clipboardData: { getData: () => text }, preventDefault() {} }); };
  s.undo = () => { c.undoRedo(); return toasts.at(-1); };
  // A click on a button of the dialog on screen, through the real onClick.
  s.click = (action) => {
    assert.ok(overlay.innerHTML.includes(`data-action="${action}"`), `the dialog has ${action}`);
    const target = { dataset: { action, payload: "" }, tagName: "BUTTON", isConnected: true, matches: () => false, querySelector: () => null, closest(sel) { return sel === "[data-action]" || sel === "button" ? target : null; } };
    c.onClick({ target, preventDefault() {} });
  };
  s.screen = () => Object.fromEntries(ROWS.map((item) => [item, cellsOf(m.rows.find((r) => r.id === ids[item]))]));
  s.server = async () => { const items = (await call("GET", `/boards/${board.id}/records?limit=200`)).body.items; return Object.fromEntries(ROWS.map((item) => [item, cellsOf(items.find((r) => r.id === ids[item]).values)])); };
  s.rollbacks = () => events.filter((e) => e.type === "jarc-rollback").map((e) => e.detail.code);
  // Screen and server both hold `expected`.
  s.expect = async (expected, label) => { await s.settle(); assert.deepEqual(s.screen(), expected, `${label}: on screen`); assert.deepEqual(await s.server(), expected, `${label}: on the server`); };
  // Asks the server for the linked names and the state of the Connect / Mirror columns again (GET …/related), as a redraw does.
  s.related = async () => { m.relatedState().wanted = new Set(Object.values(ids)); await m.flushRelated(); };
  // Every value as stored in the database, also the links the API leaves out (deleted or restricted linked board).
  s.stored = async () => { const docs = await on.db.collection("records").find({ boardId: new ObjectId(board.id) }).toArray(); return Object.fromEntries(ROWS.map((item) => [item, docs.find((d) => String(d._id) === ids[item]).values])); };
  if (loadNames) { await s.related(); assert.equal(m.linkedName(ANA)?.name, "Ana Reyes", "linked names loaded"); }
  assert.equal(m.history.length, 0);
  await s.expect(Object.fromEntries(ROWS.map((item) => [item, cellsOf(seen[item])])), "start");
  requests.length = 0; // opening a board writes nothing to it; only what the test does counts
  return s;
}
// Expected texts, written out per mode (every Connect column of the default board can be used while Connect is ON).
const LINKS_REFUSED = { ON: "Links can't be pasted. Use the link picker in the link cell.", OFF: "Links can't be pasted." };
const LINKS_MIRROR_REFUSED = { ON: "Links and mirrored values can't be pasted. Use the link picker in the link cell.", OFF: "Links and mirrored values can't be pasted." };
const NO_LINKS = { ON: "No links were added or restored. Use the link picker in the link cell.", OFF: "No links were added or restored." };
const dialogText = () => overlay.innerHTML;

// ---- 1. One value over a selected range.
for (const mode of ["ON", "OFF"]) describe(`FU-O2-CONNECT fill a range with one value, Connect ${mode}`, () => {
  test("[e0682b0] a mixed range: ordinary cells get the value and are saved; links and Mirror untouched; exact toast; one undo restores everything", async () => {
    const s = await open(mode);
    s.paste("Ana Reyes", "P2.note", "P3.place"); // 2 rows × Note, Clients, Lead, Total, Place (one of them filled: P2 Place)
    assert.equal(dialogText(), "", "one filled cell: no confirmation");
    assert.deepEqual(s.toasts, [`Pasted 4 cells · 6 skipped: 4 link cells, 2 mirrored cells. ${NO_LINKS[mode]}`]);
    assert.equal(s.m.history.length, 1, "one undo step");
    await s.expect(withCells({ P2: { note: "Ana Reyes", place: "Ana Reyes" }, P3: { note: "Ana Reyes", place: "Ana Reyes" } }), "after the fill");
    for (const item of ["P2", "P3"]) assert.ok(!Object.hasOwn(s.m.rows.find((r) => r.id === s.ids[item]), "total"), "nothing written into the Mirror cell");
    assert.deepEqual(s.rollbacks(), []);
    for (const key of ["client", "lead", "total"]) assert.ok(!JSON.stringify(s.requests.map((r) => r.body)).includes(`"${key}"`), `${key} is never sent`);
    assert.equal(s.undo(), "Paste undone");
    await s.expect(START(), "after one undo");
    assert.equal(s.m.history.length, 0);
  });

  for (const [what, text] of [["a display name", () => "Ana Reyes"], ["an explicit record ID", () => CARLA], ["an empty value", () => ""]]) {
    test(`[e0682b0] a range of only Connect and Mirror cells, ${what}: refused, nothing saved, no undo step, no confirmation`, async () => {
      const s = await open(mode);
      s.paste(text(), "P1.client", "P3.total");
      assert.deepEqual(s.toasts, [LINKS_MIRROR_REFUSED[mode]]);
      assert.equal(dialogText(), "");
      assert.equal(s.m.history.length, 0);
      await s.expect(START(), "after the refused fill");
      assert.deepEqual(s.requests, []);
      assert.equal(s.undo(), "Nothing to undo");
      await s.expect(START(), "after undo");
    });
  }

  test("[e0682b0] an empty value over a mixed range empties the ordinary cells only; one undo restores them", async () => {
    const s = await open(mode);
    s.paste("", "P2.note", "P3.place"); // only P2 Place is filled
    assert.deepEqual(s.toasts, [`Pasted 1 cell · 6 skipped: 4 link cells, 2 mirrored cells. ${NO_LINKS[mode]}`]);
    await s.expect(withCells({ P2: { place: "" } }), "after the empty fill");
    assert.deepEqual(s.rollbacks(), []);
    assert.equal(s.undo(), "Paste undone");
    await s.expect(START(), "after one undo");
  });

  test("[e0682b0] an empty value over links next to ordinary cells that are already empty: refused, nothing saved", async () => {
    const s = await open(mode);
    s.paste("", "P3.note", "P3.total");
    assert.deepEqual(s.toasts, [LINKS_MIRROR_REFUSED[mode]]);
    assert.equal(s.m.history.length, 0);
    await s.expect(START(), "after the empty fill");
    assert.deepEqual(s.requests, []);
  });
});

// ---- 2. "Replace N filled cells?"
const PASTES = [
  ["one value over a range", (s) => s.paste("Same", "P1.note", "P3.place"), { filled: 3, changes: 6, skipped: "9 skipped: 6 link cells, 3 mirrored cells" },
    { P1: { note: "Same", place: "Same" }, P2: { note: "Same", place: "Same" }, P3: { note: "Same", place: "Same" } }],
  ["a block of cells", (s) => s.paste("a1\tCarla Diaz\tCarla Diaz\t99\tb1\na2\tCarla Diaz\tCarla Diaz\t99\tb2", "P1.note"), { filled: 3, changes: 4, skipped: "6 skipped: 4 link cells, 2 mirrored cells" },
    { P1: { note: "a1", place: "b1" }, P2: { note: "a2", place: "b2" } }]
];
for (const mode of ["ON", "OFF"]) describe(`FU-O2-CONNECT "Replace N filled cells?" with link cells in the paste, Connect ${mode}`, () => {
  for (const [what, paste, n, result] of PASTES) {
    test(`[e0682b0] ${what}: the counts leave link cells out; nothing happens before Replace; Replace applies ordinary cells only; undo restores`, async () => {
      const s = await open(mode);
      paste(s);
      assert.match(dialogText(), new RegExp(`<h2>Replace ${n.filled} filled cells\\?</h2>`));
      assert.ok(dialogText().includes(`Pasting changes ${n.changes} cells, including ${n.filled} that already have values. Undo is available afterwards.`), dialogText());
      assert.deepEqual(s.toasts, []);
      assert.equal(s.m.history.length, 0);
      await s.expect(START(), "before confirming");
      assert.deepEqual(s.requests, []);
      s.click("confirm-paste");
      assert.equal(dialogText(), "", "the dialog closed");
      assert.deepEqual(s.toasts, [`Pasted ${n.changes} cells · ${n.skipped}. ${NO_LINKS[mode]}`]);
      await s.expect(withCells(result), "after Replace");
      assert.deepEqual(s.rollbacks(), []);
      assert.equal(s.undo(), "Paste undone");
      await s.expect(START(), "after one undo");
      assert.equal(s.m.history.length, 0);
    });
  }

  test("[both] Cancel changes nothing, saves nothing and leaves no undo step", async () => {
    const s = await open(mode);
    PASTES[0][1](s);
    assert.match(dialogText(), /<h2>Replace \d+ filled cells\?<\/h2>/);
    s.click("close-overlay");
    assert.equal(dialogText(), "");
    await s.expect(START(), "after Cancel");
    assert.deepEqual(s.requests, []);
    assert.deepEqual(s.toasts, []);
    assert.equal(s.m.history.length, 0);
  });

  test("[e0682b0] filled link cells alone never ask; with ONE filled ordinary cell the paste applies without asking", async () => {
    const s = await open(mode);
    s.paste("Carla Diaz", "P1.client", "P2.lead"); // three filled link cells
    assert.equal(dialogText(), "", "only links: no confirmation");
    assert.deepEqual(s.toasts, [LINKS_REFUSED[mode]]);
    s.paste("Carla Diaz", "P1.note", "P1.total"); // Note, Clients and Lead filled
    assert.equal(dialogText(), "", "one filled ordinary cell: no confirmation");
    assert.equal(s.toasts.at(-1), `Pasted 1 cell · 3 skipped: 2 link cells, 1 mirrored cell. ${NO_LINKS[mode]}`);
    await s.expect(withCells({ P1: { note: "Carla Diaz" } }), "after the paste");
    assert.equal(s.undo(), "Paste undone");
    await s.expect(START(), "after undo");
  });
});

// ---- 3. Ctrl+X.
const LINK_CELLS = [
  ["a single-link cell", "P1.lead", "Ben Cruz", { P1: { lead: [] } }],
  ["a several-links cell holding one link", "P1.client", "Ana Reyes", { P1: { client: [] } }],
  ["a several-links cell holding two links", "P2.client", "Ana Reyes, Ben Cruz", { P2: { client: [] } }]
];
const MIXED_CLIP = "n1\tAna Reyes\tBen Cruz\t\tp1\n\tAna Reyes, Ben Cruz\t\t\tp2";
const MIXED_CUT = { P1: { note: "", client: [], lead: [], place: "" }, P2: { client: [], place: "" } };

describe("FU-O2-CONNECT Ctrl+X on link cells, Connect ON", () => {
  for (const [what, cell, text, cleared] of LINK_CELLS) {
    test(`[both] ${what}: the clipboard holds names, the cell is emptied and saved, one undo restores the exact links`, async () => {
      const s = await open("ON");
      assert.equal(s.cut(cell), text);
      assert.deepEqual(s.toasts, ["Copied", "Cleared 1 cell"]);
      await s.expect(withCells(cleared), "after the cut");
      assert.equal(s.undo(), "Clear undone");
      await s.expect(START(), "after undo");
      assert.deepEqual(s.rollbacks(), []);
    });
    test(`[both] ${what}: cut, paste back, and (once saved or refused) one undo restores the exact links`, async () => {
      const s = await open("ON");
      const clip = s.cut(cell);
      await s.settle();
      s.paste(clip, cell);
      await s.expect(withCells(cleared), "after the paste-back: no link was made from a name");
      assert.equal(s.undo(), "Clear undone");
      await s.expect(START(), "after undo");
    });
    test(`[e0682b0] ${what}: the paste-back is refused in the browser (nothing sent, no save error); undo works without waiting`, async () => {
      const s = await open("ON");
      const clip = s.cut(cell);
      await s.settle();
      const sent = s.requests.length;
      s.paste(clip, cell);
      assert.equal(s.toasts.at(-1), "Links can't be pasted. Use the link picker in the link cell.");
      assert.equal(s.m.history.length, 1, "only the cut can be undone");
      await s.expect(withCells(cleared), "after the refused paste-back");
      assert.equal(s.requests.length, sent);
      assert.equal(s.undo(), "Clear undone");
      await s.expect(START(), "after undo");
      s.cut(cell); s.paste(clip, cell); s.undo(); // all three at once, before any save is answered
      await s.expect(START(), "after a quick cut, paste, undo");
      assert.deepEqual(s.rollbacks(), []);
    });
  }

  test("[both] names not loaded yet: the clipboard says \"linked record\" for each link, never an ID; undo restores the links", async () => {
    const s = await open("ON", { loadNames: false });
    assert.equal(s.cut("P2.client"), "linked record, linked record");
    await s.expect(withCells({ P2: { client: [] } }), "after the cut");
    assert.equal(s.undo(), "Clear undone");
    await s.expect(START(), "after undo");
  });

  test("[both] a mixed range: names and text on the clipboard (a Mirror cell is blank), everything that can be emptied is, one undo restores all", async () => {
    const s = await open("ON");
    const clip = s.cut("P1.note", "P2.place");
    assert.equal(clip, MIXED_CLIP);
    assert.doesNotMatch(clip, /[0-9a-f]{24}/i, "no record ID");
    assert.deepEqual(s.toasts, ["Copied 10 cells", "Cleared 6 cells"]);
    assert.equal(s.m.history.length, 1);
    await s.expect(withCells(MIXED_CUT), "after the cut");
    assert.equal(s.undo(), "Clear undone");
    await s.expect(START(), "after undo");
  });

  test("[e0682b0] a mixed range pasted back: text returns, links are refused; the first undo takes the paste back, the second restores the links", async () => {
    const s = await open("ON");
    const clip = s.cut("P1.note", "P2.place");
    await s.settle();
    s.paste(clip, "P1.note");
    assert.equal(s.toasts.at(-1), "Pasted 3 cells · 6 skipped: 4 link cells, 2 mirrored cells. No links were added or restored. Use the link picker in the link cell.");
    await s.expect(withCells({ P1: { client: [], lead: [] }, P2: { client: [] } }), "after the paste-back");
    assert.equal(s.undo(), "Paste undone");
    await s.expect(withCells(MIXED_CUT), "after the first undo: the links are still cleared");
    assert.equal(s.undo(), "Clear undone");
    await s.expect(START(), "after the second undo: the exact links are back");
    assert.equal(s.m.history.length, 0);
    assert.deepEqual(s.rollbacks(), []);
  });
});

describe("FU-O2-CONNECT Ctrl+X on link cells, Connect OFF (production)", () => {
  // The server refuses every write naming a Connect cell that holds links, so the cut is rolled back.
  for (const [what, cell, text] of LINK_CELLS) {
    test(`[both] ${what}: names are copied; the server refuses the cut and the links come back; paste-back and undo leave them as they were`, async () => {
      const s = await open("OFF");
      const clip = s.cut(cell);
      assert.equal(clip, text);
      assert.deepEqual(s.toasts, ["Copied", "Cleared 1 cell"], "said before the server answers");
      await s.expect(START(), "after the refused cut");
      assert.equal(s.requests.length, 1);
      assert.equal(s.requests[0].status, 400);
      assert.match(s.requests[0].answer, /Connect columns are switched off: links can't be changed\./);
      assert.deepEqual(s.rollbacks(), ["VALIDATION_ERROR"]);
      s.paste(clip, cell);
      await s.expect(START(), "after the paste-back");
      assert.equal(s.undo(), "Nothing to undo", "the refused cut leaves no undo step");
      await s.expect(START(), "after undo");
    });
    test(`[e0682b0] ${what}: the paste-back is refused in the browser (nothing more is sent)`, async () => {
      const s = await open("OFF");
      const clip = s.cut(cell);
      await s.settle();
      s.paste(clip, cell);
      assert.equal(s.toasts.at(-1), "Links can't be pasted.");
      await s.expect(START(), "after the paste-back");
      assert.equal(s.requests.length, 1, "only the cut was sent");
      assert.equal(s.rollbacks().length, 1);
    });
  }

  test("[both] a mixed range: the whole cut is refused and rolled back, its ordinary cells included", async () => {
    const s = await open("OFF");
    assert.equal(s.cut("P1.note", "P2.place"), MIXED_CLIP);
    assert.deepEqual(s.toasts, ["Copied 10 cells", "Cleared 6 cells"]);
    await s.expect(START(), "after the refused cut");
    assert.deepEqual(s.rollbacks(), ["VALIDATION_ERROR"]);
    assert.equal(s.undo(), "Nothing to undo");
    await s.expect(START(), "after undo");
  });

  test("[e0682b0] a mixed row cut (refused) and pasted onto another row: the text is copied there, the source keeps everything, links are untouched; one undo", async () => {
    const s = await open("OFF");
    const clip = s.cut("P1.note", "P1.place");
    await s.expect(START(), "after the refused cut");
    s.paste(clip, "P3.note");
    assert.equal(s.toasts.at(-1), "Pasted 2 cells · 3 skipped: 2 link cells, 1 mirrored cell. No links were added or restored.");
    await s.expect(withCells({ P3: { note: "n1", place: "p1" } }), "after the paste onto P3");
    assert.equal(s.undo(), "Paste undone");
    await s.expect(START(), "after undo");
  });

  test("[both] after a refused cut, undo takes back the EARLIER edit (the cut left no undo step); links are untouched", async () => {
    const s = await open("OFF");
    s.m.updateCell(s.ids.P1, "note", "edited");
    await s.expect(withCells({ P1: { note: "edited" } }), "after the edit");
    s.cut("P1.client");
    await s.expect(withCells({ P1: { note: "edited" } }), "after the refused cut");
    assert.equal(s.undo(), "Note change undone");
    await s.expect(START(), "after undo");
  });
});

for (const mode of ["ON", "OFF"]) describe(`FU-O2-CONNECT Ctrl+X on Mirror cells, Connect ${mode}`, () => {
  test("[both] a Mirror cell (or only Mirror cells): blank text is put on the clipboard and said to be copied; nothing is cleared, saved or undoable", async () => {
    const s = await open(mode);
    assert.equal(s.cut("P1.total"), "");
    assert.deepEqual(s.toasts, ["Copied"]);
    assert.equal(s.cut("P1.total", "P2.total"), "\n");
    assert.deepEqual(s.toasts, ["Copied", "Copied 2 cells"]);
    assert.equal(s.m.history.length, 0);
    await s.expect(START(), "after the cuts");
    assert.deepEqual(s.requests, []);
  });
});

// ---- 4. What the messages say about the link picker, per state of the Connect column.
// Clients links to a board of its own (T), whose state the test changes; Lead links to B, which stays usable. A real server change
// where the test actor can cause one; the actor is a system administrator, so "restricted" (and "unavailable" for one column only)
// is put where the browser keeps the server's answer.
const PICKER = " Use the link picker in the link cell.", IN_LEAD = " Use the link picker in Lead.", NONE = "";
const boardNow = async (id) => (await call("GET", `/boards/${id}`)).body.board;
const ok = (r) => assert.equal(r.status, 200, JSON.stringify(r.body));
const deleteBoard = async (T) => ok(await call("DELETE", `/boards/${T.id}?expectedVersion=${(await boardNow(T.id)).version}`));
const archiveBoard = async (T) => ok(await call("PATCH", `/boards/${T.id}`, { expectedVersion: (await boardNow(T.id)).version, archived: true }));
const listed = (s, T) => s.m.workspaces.flatMap((w) => w.boards).find((b) => s.m.serverId(b.id) === T.id); // T in the browser's board list
// before: on the server, before the browser opens; after: once the board is open. access / archived: the state of Clients the
// test must have reached; one / both: the hint for a paste into Clients only / into Clients and Lead.
const STATES = [
  { what: "usable", mode: "ON", access: null, archived: false, one: PICKER, both: PICKER },
  { what: "linked board restricted", mode: "ON", access: "restricted", archived: false, one: NONE, both: IN_LEAD,
    after: async (s) => { s.m.storage.adapter.noteRestricted(s.boardId, { restrictedColumns: ["client", "total"] }); } },
  { what: "linked board deleted", mode: "ON", access: "broken", archived: false, one: NONE, both: IN_LEAD, before: deleteBoard, hidden: true },
  { what: "column unavailable", mode: "ON", access: "unavailable", archived: false, one: NONE, both: IN_LEAD,
    after: async (s) => { s.m.relatedState().access.get(s.boardId).unavailable.add("client"); } },
  { what: "linked board archived while the board is open (said by the server)", mode: "ON", access: null, archived: true, one: NONE, both: IN_LEAD,
    after: async (s, T) => { await archiveBoard(T); await s.related(); assert.equal(listed(s, T).archived, false, "the board list doesn't know yet"); } },
  { what: "linked board archived before (known from the board list only)", mode: "ON", access: null, archived: true, one: NONE, both: IN_LEAD, before: archiveBoard, loadNames: false,
    after: async (s, T) => { assert.equal(listed(s, T).archived, true); assert.equal(s.m.relatedState().access.has(s.boardId), false, "the server hasn't answered for the links yet"); } },
  { what: "connectStatus unavailable", mode: "NOT READY", access: null, archived: false, one: NONE, both: NONE, loadNames: false },
  { what: "connectStatus unavailable, and the server said so for the columns", mode: "NOT READY", access: "unavailable", archived: false, one: NONE, both: NONE, loadNames: false, after: (s) => s.related() },
  { what: "Connect off", mode: "OFF", access: null, archived: false, one: NONE, both: NONE }
];
describe("FU-O2-CONNECT the link picker is named only for the Connect columns where it can be used", () => {
  for (const { what, mode, access, archived, one, both, before: change = null, after: then = null, hidden = false, loadNames = true } of STATES) {
    test(`[messages] ${what}: links only, two Connect columns, and a mixed paste; links stay as stored, ordinary cells and undo work`, async () => {
      const T = (await call("POST", `/workspaces/${ws}/boards`, { name: "Sites", columns: [{ key: "serial", label: "Name", type: "text", required: true }, { key: "value", label: "Value", type: "number" }] })).body.board;
      const SITE = (await call("POST", `/boards/${T.id}/records`, { values: { serial: "Site 1", value: 7 } })).body.record.id;
      const columns = COLUMNS(B.id).map((c) => (c.key === "client" ? { ...c, link: { boardId: T.id } } : c));
      const start = { P1: { note: "n1", client: [SITE], lead: [BEN], place: "p1" }, P2: { note: "", client: [SITE], lead: [ANA], place: "p2" }, P3: { note: "", client: [], lead: [], place: "" } };
      const seen = hidden ? { ...start, P1: { ...start.P1, client: [] }, P2: { ...start.P2, client: [] } } : start; // the API leaves links to a deleted board out
      const s = await open(mode, { columns, start, seen, loadNames, beforeOpen: change && (() => change(T)) });
      await then?.(s, T);
      assert.equal(s.m.accessState("client"), access, "the state of Clients");
      assert.equal(s.m.linkedBoardArchived("client"), archived);
      if (mode !== "NOT READY") { assert.equal(s.m.accessState("lead"), null); assert.equal(s.m.linkedBoardArchived("lead"), false); }
      const before = await s.stored();
      assert.deepEqual([before.P2.client, before.P2.lead], [[SITE], [ANA]]);

      s.paste("Site 1", "P2.client");
      assert.equal(s.toasts.at(-1), `Links can't be pasted.${one}`);
      s.paste("Site 1", "P1.client", "P2.lead");
      assert.equal(s.toasts.at(-1), `Links can't be pasted.${both}`);
      s.paste("Site 1", "P2.client", "P2.total");
      assert.equal(s.toasts.at(-1), `Links and mirrored values can't be pasted.${both}`);
      s.paste("Site 1", "P2.total");
      assert.equal(s.toasts.at(-1), "Mirrored values can't be pasted.");
      await s.settle();
      assert.equal(s.m.history.length, 0);
      assert.deepEqual(s.requests, []);

      s.paste("same", "P2.note", "P2.place");
      assert.equal(s.toasts.at(-1), `Pasted 2 cells · 3 skipped: 2 link cells, 1 mirrored cell. No links were added or restored.${both}`);
      await s.settle();
      assert.deepEqual(await s.stored(), { ...before, P2: { ...before.P2, note: "same", place: "same" } });
      assert.equal(s.toasts.length, 5, "one message per paste");
      assert.equal(s.undo(), "Paste undone");
      await s.settle();
      assert.deepEqual(await s.stored(), before);
      assert.equal(s.m.history.length, 0);
      for (const key of ["client", "lead", "total"]) assert.ok(!JSON.stringify(s.requests.map((r) => r.body)).includes(`"${key}"`), `${key} is never sent`);
      assert.deepEqual(s.rollbacks(), []);
    });
  }
});

for (const mode of ["ON", "OFF"]) describe(`FU-O2-CONNECT messages for Mirror cells and for other refused cells, Connect ${mode}`, () => {
  test("[messages] Mirror cells only: refused without naming links or the picker; nothing saved", async () => {
    const s = await open(mode);
    s.paste("5", "P1.total");
    s.paste("5", "P1.total", "P3.total");
    assert.deepEqual(s.toasts, ["Mirrored values can't be pasted.", "Mirrored values can't be pasted."]);
    assert.equal(s.m.history.length, 0);
    await s.expect(START(), "after the refused pastes");
    assert.deepEqual(s.requests, []);
  });

  test("[messages] Mirror and ordinary cells: the ordinary ones are pasted; the message counts the Mirror cells and says nothing of links", async () => {
    const s = await open(mode);
    s.paste("x", "P3.total", "P3.place");
    assert.deepEqual(s.toasts, ["Pasted 1 cell · 1 skipped: 1 mirrored cell. Mirrored values can't be pasted."]);
    await s.expect(withCells({ P3: { place: "x" } }), "after the paste");
    assert.equal(s.undo(), "Paste undone");
    await s.expect(START(), "after undo");
    s.paste("y", "P2.total", "P3.place");
    assert.equal(s.toasts.at(-1), "Pasted 2 cells · 2 skipped: 2 mirrored cells. Mirrored values can't be pasted.");
    await s.expect(withCells({ P2: { place: "y" }, P3: { place: "y" } }), "after the second paste");
    assert.equal(s.undo(), "Paste undone");
    await s.expect(START(), "after the second undo");
  });

  // Note, Clients, Qty (number), Person (People), Total (Mirror), Place; row P3 is empty.
  const openWide = async () => {
    const base = Object.fromEntries(COLUMNS(B.id).map((c) => [c.key, c]));
    const columns = [base.serial, base.note, base.client, { key: "qty", label: "Qty", type: "number" }, { key: "person", label: "Person", type: "owner" }, base.total, base.place];
    const start = { P1: { note: "n1", client: [ANA], qty: "1", person: [], place: "p1" }, P2: { note: "", client: [BEN], qty: "2", person: [], place: "p2" }, P3: { note: "", client: [], qty: "", person: [], place: "" } };
    const s = await open(mode, { columns, start });
    return { s, before: await s.stored() };
  };
  for (const [what, text, message, saved] of [
    ["one invalid number", "hello\tAna Reyes\tabc", `Pasted 1 cell · 2 skipped: 1 link cell, 1 not valid for its column. ${NO_LINKS[mode]}`, { note: "hello" }],
    ["an invalid number and a People cell", "hello\tAna Reyes\tabc\tSomeone\t9\tthere", `Pasted 2 cells · 4 skipped: 1 link cell, 1 mirrored cell, 2 not valid for those columns. ${NO_LINKS[mode]}`, { note: "hello", place: "there" }]
  ]) test(`[messages] link cells and ${what}: each kind is counted; only the valid cells are saved; one undo`, async () => {
    const { s, before } = await openWide();
    s.paste(text, "P3.note");
    assert.deepEqual(s.toasts, [message]);
    await s.settle();
    assert.deepEqual(await s.stored(), { ...before, P3: { ...before.P3, ...saved } });
    assert.deepEqual(s.rollbacks(), []);
    assert.equal(s.undo(), "Paste undone");
    await s.settle();
    assert.deepEqual(await s.stored(), before);
    assert.equal(s.m.history.length, 0);
  });

  test("[messages] a link cell and an invalid number, nothing to paste: both are said; nothing saved", async () => {
    const { s, before } = await openWide();
    s.paste("Ana Reyes\tabc", "P3.client");
    assert.deepEqual(s.toasts, [`Nothing pasted: 2 values don't fit their columns. ${LINKS_REFUSED[mode]}`]);
    await s.settle();
    assert.deepEqual(await s.stored(), before);
    assert.deepEqual(s.requests, []);
    assert.equal(s.m.history.length, 0);
  });

  test("[both] pastes that touch no Connect or Mirror cell keep their messages", async () => {
    const { s, before } = await openWide();
    s.paste("abc\tSomeone", "P3.qty");
    s.paste("abc", "P3.qty");
    s.paste("", "P3.note");
    assert.deepEqual(s.toasts, ["Nothing pasted: 2 values don't fit their columns", "Nothing pasted: 1 value doesn't fit its column", "Nothing to change"]);
    await s.settle();
    assert.deepEqual(s.requests, []);
    s.paste("5\tSomeone", "P3.qty");
    assert.equal(s.toasts.at(-1), "Pasted 1 cell · 1 skipped (not valid for its column)");
    await s.settle();
    assert.equal(String((await s.stored()).P3.qty), "5");
    assert.equal(s.undo(), "Paste undone");
    await s.settle();
    assert.deepEqual(await s.stored(), before);
    s.paste("plain", "P3.note");
    assert.equal(s.toasts.at(-1), "Pasted 1 cell");
    await s.settle();
    assert.equal((await s.stored()).P3.note, "plain");
  });
});

// ---- Comparison of the two versions: only the safety facts that hold in both are asserted; the rest is printed.
test("[compare] cut → paste-back → undo: what is stored, said and rolled back", async () => {
  const out = {}, ORIGINAL = new Set([ANA, BEN, CARLA]);
  const record = async (s) => {
    const server = await s.server(), screen = s.screen(), log = [];
    for (const item of ROWS) for (const key of ["client", "lead"]) {
      assert.ok(Array.isArray(server[item][key]) && server[item][key].every((id) => ORIGINAL.has(id) && START()[item][key].includes(id)), `${item}.${key}: only original links are ever stored (${JSON.stringify(server[item][key])})`);
    }
    for (const item of ROWS) for (const key of Object.keys(server[item])) if (JSON.stringify(server[item][key]) !== JSON.stringify(START()[item][key])) log.push(`${item}.${key}=${JSON.stringify(named(server[item][key]))}`);
    return { serverDiffersFromStart: log, screenEqualsServer: JSON.stringify(screen) === JSON.stringify(server) };
  };
  const step = async (s, act) => {
    const t = s.toasts.length, r = s.requests.length, b = s.rollbacks().length;
    act(); await s.settle();
    const codes = s.rollbacks().slice(b);
    return { ...(await record(s)), toasts: s.toasts.slice(t), statuses: s.requests.slice(r).map((q) => q.status), rollbacks: codes, errors: codes.map((code) => ctx.StorageError.describe(code).message), asked: (dialogText().match(/<h2>([^<]*)<\/h2>/) || [])[1] || null };
  };
  for (const mode of ["ON", "OFF"]) {
    out[mode] = {};
    for (const [what, from, to, pasteAt] of [["single-link", "P1.lead"], ["multi-link, one", "P1.client"], ["multi-link, two", "P2.client"], ["mixed range", "P1.note", "P2.place"]]) {
      const s = await open(mode), r = {};
      r.cut = await step(s, () => s.cut(from, to));
      r.clip = s.clip;
      assert.doesNotMatch(s.clip, /[0-9a-f]{24}/i, "no record ID on the clipboard");
      r.pasteBack = await step(s, () => s.paste(s.clip, pasteAt || from));
      if (r.pasteBack.asked) r.confirmed = await step(s, () => s.click("confirm-paste"));
      r.undo = await step(s, () => s.undo());
      if (s.m.history.length) r.undo2 = await step(s, () => s.undo());
      assert.deepEqual(await s.server(), START(), `${mode} ${what}: once everything is undone the server holds the original values`);
      assert.deepEqual(s.screen(), START(), `${mode} ${what}: and so does the screen`);
      out[mode][what] = r;
    }
  }
  { // Cut, paste back and undo at once, before any save is answered.
    const s = await open("ON"), r = {};
    r.once = await step(s, () => { const clip = s.cut("P2.client"); s.paste(clip, "P2.client"); s.undo(); });
    if (s.m.history.length) r.undoAgain = await step(s, () => s.undo());
    out.quick = r;
  }
  console.log(`[compare] ${JSON.stringify(out)}`);
});
