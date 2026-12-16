// FU-O2-CONNECT, two further checks of the browser's own import (real site code, synthetic data only, no server):
//   1. the import preview shows column names holding HTML as text (the "Not imported: …" note, the mapping selects, the header row,
//      the sample rows and the issues list): checked on the string, and by a real HTML parser (a headless browser) when there is one;
//   2. local / demo mode (StorageService mode "local", this browser's storage): CSV file, JSON list and paste-as-import into a board
//      with Connect, Mirror and Files columns, then everything the board does with rows that have no Connect / Mirror key.
//
// This file is also run against the base a3df67c. Test names say what is expected there:
//   [both]    the same behaviour before and after the change;
//   [e0682b0] the change itself: expected to FAIL on a3df67c. Those checking a message's exact text also need the later wording
//             (advice only where it works now: no link picker and no uploads in local mode), so they fail before it too;
//   [wording] that later wording itself.
const { test, describe, before, after } = require("node:test");
const strict = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");
const { memoryStorage } = require("./support/browser-model");
const { findBrowser, launch } = require("./support/headless-browser");

// Values made inside the vm have the vm's own Object / Array: compared as plain data. A key holding undefined isn't seen by
// deepEqual, so absent keys are always checked with Object.hasOwn.
const plain = (x) => (x === undefined ? x : JSON.parse(JSON.stringify(x)));
const assert = Object.assign((...a) => strict(...a), strict, { deepEqual: (a, b, m) => strict.deepEqual(plain(a), plain(b), m) });

// ---- The site's files in one vm context, in local mode (no ?storage=, no meta tag: LocalAsyncAdapter over ctx.localStorage).
const ASSETS = path.resolve(__dirname, "..", "..", "site", "assets");
const read = (file) => fs.readFileSync(path.join(ASSETS, file), "utf8");
function loadSite() {
  const window = { location: { search: "", origin: "http://jarc.invalid" }, localStorage: memoryStorage(), sessionStorage: memoryStorage(), dispatchEvent() {}, addEventListener() {} };
  const overlay = { innerHTML: "", querySelector: () => null };
  const context = vm.createContext({
    window, console, Intl, Date, URL, URLSearchParams, AbortController, encodeURIComponent, JSON, Map, Set, setTimeout, clearTimeout, structuredClone, crypto: globalThis.crypto, Blob,
    // A submitted form: its values are given directly (a browser would read them from the fields).
    FormData: class FormData { constructor(form) { this.list = Object.entries(form?.values || {}); } [Symbol.iterator]() { return this.list[Symbol.iterator](); } },
    document: { documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: (sel) => (sel === "#overlay-root" ? overlay : null), querySelectorAll: () => [], body: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false } } },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } }
  });
  context.window = Object.assign(context, window);
  for (const file of ["ColumnTypes.js", "IconLibrary.js", "AppView.js", "ColumnSettings.js", "ResourceApiAdapter.js", "StorageService.js", "FilterValues.js", "BoardModel.js"]) vm.runInContext(read(file), context, { filename: file });
  const source = read("AppController.js"), bootstrap = 'try { new AppController(document.querySelector("#app")); }';
  assert.ok(source.includes(bootstrap));
  vm.runInContext(`${source.slice(0, source.indexOf(bootstrap))}\nglobalThis.AppController = AppController;`, context, { filename: "AppController.js" });
  return { ctx: context, overlay };
}
const { ctx, overlay } = loadSite();
const csvq = (v) => `"${String(v).replaceAll('"', '""')}"`;
const toCsv = (headers, rows) => [headers, ...rows.map((r) => headers.map((h) => r[h] ?? ""))].map((line) => line.map(csvq).join(",")).join("\n");
const parseCsv = (text) => Object.create(ctx.AppController.prototype).parseCsv(text);
const ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&#39;": "'", "&quot;": '"' };
const decode = (html) => html.replace(/&(?:amp|lt|gt|quot|#39);/g, (e) => ENTITIES[e]);
const until = async (check, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await new Promise((r) => setTimeout(r, 5)); } return false; };

// ==== 1. Column names holding HTML ====================================================================================
const EVIL = {
  serial: `<i id="evil-item">Item</i>`,
  client: `<img src=x onerror=alert(1)>`,
  total: `</p><script>alert(2)</script>`,
  photos: `"><svg onload='alert(3)'> &amp; & 'q' &lt;b&gt;`,
  note: `<b onclick="alert(4)">Note</b> &amp; "more"`,
  qty: `Qty"><img src=y onerror=alert(5)>`
};
const EVIL_COLUMNS = [
  { key: "serial", label: EVIL.serial, type: "text", required: true },
  { key: "client", label: EVIL.client, type: "connect", multiple: true, link: { boardId: "b".repeat(24) } },
  { key: "total", label: EVIL.total, type: "mirror", mirror: { via: "client", column: "value", show: "sum" } },
  { key: "photos", label: EVIL.photos, type: "files" },
  { key: "note", label: EVIL.note, type: "text" },
  { key: "qty", label: EVIL.qty, type: "number" }
];
const EVIL_HEADERS = EVIL_COLUMNS.map((c) => c.label);
const EVIL_CELL = `<img src=z onerror=alert(6)>`;
// Row 2 is fine; row 3 has a Qty that isn't a number; row 4 has no name. Both refused rows put a column name in the issues list.
const EVIL_ROWS = [
  { [EVIL.serial]: "Pump A", [EVIL.client]: EVIL_CELL, [EVIL.total]: EVIL_CELL, [EVIL.photos]: EVIL_CELL, [EVIL.note]: EVIL_CELL, [EVIL.qty]: "1" },
  { [EVIL.serial]: "Pump B", [EVIL.client]: "Ana Reyes", [EVIL.total]: "3", [EVIL.photos]: "a.png", [EVIL.note]: "n", [EVIL.qty]: "many" },
  { [EVIL.serial]: "", [EVIL.client]: "", [EVIL.total]: "", [EVIL.photos]: "", [EVIL.note]: "no name", [EVIL.qty]: "2" }
];
const EVIL_ISSUES = [`Row 3: ${EVIL.qty} must be a number`, `Row 4: ${EVIL.serial} is required`];
// A second Connect column and its Mirror: with only one Connect column usable, the note repeats the names after "in …".
const EVIL_MORE = { client2: `"><svg onload='alert(7)'> &amp; 'q'`, total2: `</p></form><iframe onload=alert(8)></iframe> & "x"` };
const EVIL_TWO = [
  ...EVIL_COLUMNS,
  { key: "client2", label: EVIL_MORE.client2, type: "connect", multiple: true, link: { boardId: "d".repeat(24) } },
  { key: "total2", label: EVIL_MORE.total2, type: "mirror", mirror: { via: "client2", column: "value", show: "sum" } }
];
const EVIL_NAMES = `${EVIL.client}, ${EVIL.total}, ${EVIL.photos}`, EVIL_NAMES_TWO = `${EVIL_NAMES}, ${EVIL_MORE.client2}, ${EVIL_MORE.total2}`;
// The note in each case: restricted = the columns /related reported (null: local mode, nothing available).
const EVIL_CASES = [
  { label: "nothing available", columns: EVIL_COLUMNS, restricted: null, note: `Not imported: ${EVIL_NAMES}.` },
  { label: "everything usable", columns: EVIL_COLUMNS, restricted: [], note: `Not imported: ${EVIL_NAMES}. After importing, add files by uploading; link records with the link picker; mirrored values fill in from the links.` },
  { label: "only the first Connect column usable", columns: EVIL_TWO, restricted: ["client2", "total2"], note: `Not imported: ${EVIL_NAMES_TWO}. After importing, add files by uploading; link records with the link picker in ${EVIL.client}; mirrored values fill in from the links in ${EVIL.total}.` },
  { label: "only the second Connect column usable", columns: EVIL_TWO, restricted: ["client", "total"], note: `Not imported: ${EVIL_NAMES_TWO}. After importing, add files by uploading; link records with the link picker in ${EVIL_MORE.client2}; mirrored values fill in from the links in ${EVIL_MORE.total2}.` }
];
// The exact markup AppView puts in #overlay-root (its own overlay(), not replaced here).
function evilPreview({ columns, restricted } = EVIL_CASES[0]) {
  const model = Object.create(ctx.BoardModel.prototype), board = { id: "a".repeat(24), name: "Pumps", columns, records: [] };
  Object.defineProperties(model, { board: { value: board }, rows: { value: [] } });
  if (restricted) { // signed in, Connect on, and /related has answered
    Object.assign(model, { workspaces: [], features: { connectBoards: true }, storage: { adapter: { mode: "resource", uploadAttachment() {} }, related: async () => ({}) } });
    model.relatedState().access.set(board.id, { restricted: new Set(restricted), unavailable: new Set(), broken: new Set(), reasons: {}, archived: new Set() });
  }
  overlay.innerHTML = "";
  Object.create(ctx.AppView.prototype).showImportPreview(model, parseCsv(toCsv(EVIL_HEADERS, EVIL_ROWS)));
  assert.ok(overlay.innerHTML.includes("import-modal"));
  return overlay.innerHTML;
}

describe("Import preview: column names holding HTML (markup)", () => {
  for (const c of EVIL_CASES) {
    test(`[${c.restricted ? "wording" : "e0682b0"}] ${c.label}: the note holds the names escaped, also after "in …": no tag inside it, and its text is exactly the names and the advice`, () => {
      const html = evilPreview(c), found = html.match(/<p class="import-note">([\s\S]*?)<\/p>/);
      assert.ok(found, "the note is there");
      assert.doesNotMatch(found[1], /[<>"']/, "no raw markup or quote inside the note");
      assert.equal(decode(found[1]), c.note);
    });
    test(`[both] ${c.label}: no column name or cell value appears unescaped anywhere in the preview`, () => {
      const html = evilPreview(c);
      for (const raw of [...Object.values(EVIL), ...Object.values(EVIL_MORE), EVIL_CELL]) assert.ok(!html.includes(raw), `unescaped: ${raw}`);
      assert.doesNotMatch(html, /<(img|script|i|b|iframe)[\s>]/i);
    });
  }
});

const BROWSER = findBrowser();
describe("Import preview: column names holding HTML (parsed by a real browser)", { skip: BROWSER ? false : "no Chrome or Edge installed", concurrency: false }, () => {
  let b;
  before(async () => { b = await launch(BROWSER); });
  after(async () => { await b?.close(); });
  // Puts markup in #overlay-root with innerHTML, as AppView.overlay does, and reads back what the browser made of it.
  const parse = (html) => b.evaluate(`(() => {
    window.fired = []; window.alert = (n) => { window.fired.push(n); };
    document.body.innerHTML = '<div id="overlay-root"></div>';
    const root = document.querySelector("#overlay-root"); root.innerHTML = ${JSON.stringify(html)};
    const texts = (sel) => [...root.querySelectorAll(sel)].map((e) => e.textContent), all = [...root.querySelectorAll("*")];
    const note = root.querySelector(".import-note");
    return {
      injected: root.querySelectorAll("img, script, i, b, iframe, svg:not(.icon), #evil-item").length,
      handlers: all.flatMap((e) => [...e.attributes]).filter((a) => /^on/i.test(a.name)).length,
      note: note && { text: note.textContent, children: note.childElementCount, attributes: [...note.attributes].map((a) => a.name), next: note.nextElementSibling?.className || "", parent: note.parentElement?.tagName },
      selects: Object.fromEntries([...root.querySelectorAll(".import-mapping select")].map((s) => [s.name, { label: s.closest("label").firstChild.textContent, value: s.value, values: [...s.options].map((o) => o.value), shown: [...s.options].map((o) => o.textContent), attributes: [...s.attributes].map((a) => a.name) }])),
      optionAttributes: [...new Set([...root.querySelectorAll("option")].flatMap((o) => [...o.attributes].map((a) => a.name)))].sort(),
      headers: texts(".import-preview th"), firstRow: texts(".import-preview tbody tr:first-child td"), issues: texts(".import-issues p")
    };
  })()`);
  const settled = async () => { await new Promise((r) => setTimeout(r, 250)); return b.evaluate("window.fired"); }; // an <img onerror> fires a moment later

  test("[both] control: the same names unescaped DO create elements and run (so the checks below can fail)", async () => {
    const seen = await parse(`<p class="import-note">${EVIL.client}${EVIL.note}${EVIL.photos}</p>`);
    assert.ok(seen.injected >= 2 && seen.handlers >= 2, JSON.stringify(seen));
    assert.ok(await b.waitFor("window.fired.length > 0"), "an injected handler ran");
    await settled(); // late ones belong to this test, not the next
  });
  for (const c of EVIL_CASES) {
    test(`[${c.restricted ? "wording" : "e0682b0"}] ${c.label}: the note shows the Connect, Mirror and Files names as text: no element, no extra attribute, not cut short by </p>`, async () => {
      const { note } = await parse(evilPreview(c));
      assert.ok(note, "the note is there");
      assert.equal(note.text, c.note);
      assert.equal(note.children, 0);
      assert.deepEqual(note.attributes, ["class"]);
      assert.equal(note.parent, "FORM");
      assert.match(note.next, /import-preview/);
    });
    test(`[both] ${c.label}: the whole preview creates no element or event handler from a name or a value, and nothing runs`, async () => {
      const seen = await parse(evilPreview(c));
      assert.equal(seen.injected, 0);
      assert.equal(seen.handlers, 0);
      assert.deepEqual(await settled(), []);
    });
  }
  test("[both] mapping selects, header row, sample row and issues show the other columns' names exactly", async () => {
    const seen = await parse(evilPreview());
    for (const key of ["serial", "note", "qty"]) {
      const s = seen.selects[key];
      assert.ok(s, `${key} has a select`);
      assert.equal(s.label, `${EVIL[key]}${key === "serial" ? " *" : ""}`);
      assert.equal(s.value, EVIL[key], `${key} is matched to its own header`);
      assert.deepEqual(s.values, ["", ...EVIL_HEADERS]);
      assert.deepEqual(s.shown, ["Use default / skip", ...EVIL_HEADERS]);
      assert.deepEqual(s.attributes, ["name", "data-action"]);
    }
    assert.deepEqual(seen.optionAttributes, ["selected", "value"]);
    assert.deepEqual(seen.headers, EVIL_HEADERS);
    assert.deepEqual(seen.firstRow, ["Pump A", EVIL_CELL, EVIL_CELL, EVIL_CELL, EVIL_CELL, "1"]);
    assert.deepEqual(seen.issues, EVIL_ISSUES);
  });
  test("[e0682b0] Connect, Mirror and Files have no mapping select", async () => {
    assert.deepEqual(Object.keys((await parse(evilPreview())).selects), ["serial", "note", "qty"]);
  });
});

// ==== 2. Local / demo mode ============================================================================================
const APP_KEY = "jarc-database-data";
const LINK_A = "a1".repeat(12), LINK_B = "b2".repeat(12); // record IDs of a linked board (synthetic)
const LOCAL_COLUMNS = () => [
  { key: "serial", label: "Item", type: "text", required: true },
  { key: "group", label: "Group", type: "group" },
  { key: "client", label: "Clients", type: "connect", multiple: true, link: { boardId: "c3".repeat(12) } },
  { key: "total", label: "Total", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } },
  { key: "photos", label: "Files", type: "files" },
  { key: "status", label: "Status", type: "status", options: ["New", "Working", "Done"] },
  { key: "qty", label: "Qty", type: "number" },
  { key: "due", label: "Due", type: "date" },
  { key: "checked", label: "Checked", type: "checkbox" },
  { key: "team", label: "Team", type: "dropdown", multiple: true, options: ["North", "South"] },
  { key: "note", label: "Note", type: "text" }
];
const EXISTING = () => [
  { id: 1001, serial: "Old one link", group: "New", client: [LINK_A], photos: "", status: "New", qty: "1", due: "2026-01-01", checked: false, team: [], note: "old-1" },
  { id: 1002, serial: "Old two links", group: "New", client: [LINK_A, LINK_B], photos: "", status: "Done", qty: "2", due: "2026-01-02", checked: true, team: ["South"], note: "old-2" },
  { id: 1003, serial: "Old no link", group: "Done", client: [], photos: "", status: "New", qty: "3", due: "2026-01-03", checked: false, team: [], note: "old-3" }
];
const HEADERS = ["Item", "Group", "Clients", "Total", "Files", "Status", "Qty", "Due", "Checked", "Team", "Note"];
const line = (Item, Clients, Total, Files, rest = {}) => ({ Item, Group: "Working", Clients, Total, Files, Status: "Done", Qty: "5", Due: "2026-03-01", Checked: "yes", Team: "North, South", Note: `note ${Item}`, ...rest });
const IMPORT = [
  line("Imp names", "Ana Reyes, Ben Cruz", "30", "pump.png"),
  line("Imp restricted", "[restricted]", "[restricted]", "[not loaded]"),
  line("Imp markers", "[not loaded]", "[unavailable]", "x.pdf [partial]"),
  line("Imp partial", "Ana Reyes [partial]", "[partial]", ""),
  line("Imp deleted", "[linked board deleted]", "[linked board deleted]", ""),
  line("Imp IDs", `${LINK_A}, ${LINK_B}`, "15", ""),
  line("Imp blank", "", "", "", { Group: "Done", Status: "New", Qty: "", Due: "", Checked: "", Team: "", Note: "" })
];
const IMPORTED_NAMES = IMPORT.map((r) => r.Item);
// What every other column must hold after the import.
const expectedOthers = (r) => ({ serial: r.Item, group: r.Group, photos: "", status: r.Status, qty: r.Qty, due: r.Due, checked: r.Checked === "yes", team: r.Team ? ["North", "South"] : [], note: r.Note });
const others = (row) => Object.fromEntries(Object.keys(expectedOthers(IMPORT[0])).map((k) => [k, row[k]]));
const isImported = (row) => String(row.serial).startsWith("Imp");

// One browser's storage holding the board; tab() is a page load on it.
function seed() {
  ctx.localStorage = memoryStorage();
  ctx.localStorage.setItem(APP_KEY, JSON.stringify({ schemaVersion: 1, currentWorkspaceId: "w1", currentBoardId: "b1", workspaces: [{ id: "w1", name: "Demo", color: "#2f81f7", boards: [{ id: "b1", name: "Pumps", icon: "D", groups: ["New", "Working", "Done"], activity: [], records: EXISTING(), columns: LOCAL_COLUMNS() }] }] }));
}
async function tab() {
  const model = new ctx.BoardModel(new ctx.StorageService(new ctx.LocalAsyncAdapter()));
  await model.init();
  assert.equal(model.storage.adapter.mode, "local");
  assert.equal(model.serverBacked, false);
  model.openBoard("b1", "w1");
  assert.equal(await model.lastSave, true);
  const view = Object.create(ctx.AppView.prototype), toasts = [], messages = [], downloads = [];
  view.model = model;
  Object.assign(view, { toast: (t) => { toasts.push(String(t)); }, showMessage: (title, text) => { messages.push(`${title}: ${text}`); }, showDialogError: (t) => { messages.push(String(t)); }, closeOverlay() {}, clearDialogError() {}, setBusy() {} });
  const controller = Object.create(ctx.AppController.prototype);
  Object.assign(controller, { model, view, busy: false, update() {}, saveFeedback() {}, download: (blob) => { downloads.push(blob); return true; } });
  return { model, view, controller, toasts, messages, downloads };
}
const submit = (t, action, values) => t.controller.onSubmit({ preventDefault() {}, submitter: null, target: { dataset: { action }, values } });
// What the preview's own selects would submit, read from the markup it drew.
function mappingShown() {
  const out = {};
  for (const [, name, options] of overlay.innerHTML.matchAll(/<select name="([^"]*)" data-action="import-mapping">([\s\S]*?)<\/select>/g)) out[decode(name)] = decode((options.match(/<option value="([^"]*)" selected>/) || [])[1] || "");
  return out;
}
const file = (name, text) => ({ name, size: text.length, text: async () => text });
const START = {
  "CSV file": (t, rows) => t.controller.importData(file("records.csv", toCsv(HEADERS, rows))),
  "JSON list": (t, rows) => t.controller.importData(file("records.json", JSON.stringify(rows))),
  "paste-as-import": async (t, rows) => submit(t, "paste-import-form", { text: toCsv(HEADERS, rows) })
};
// The whole path: choose or paste → preview → "Import N records" with the preview's own mapping → saved.
async function importThrough(t, how, rows = IMPORT) {
  overlay.innerHTML = "";
  await START[how](t, rows);
  assert.deepEqual(t.messages, [], `${how}: accepted`);
  const preview = overlay.innerHTML, mapping = mappingShown(), said = t.toasts.length;
  submit(t, "confirm-import-form", mapping);
  assert.ok(await until(() => !t.controller.busy && (t.toasts.length > said || t.messages.length)), `${how}: finished`);
  assert.deepEqual(t.messages, [], `${how}: no error`);
  return { preview, mapping, toast: t.toasts.at(-1), imported: t.model.rows.filter(isImported) };
}
async function importedTab(how = "CSV file", rows = IMPORT) { seed(); const t = await tab(); return { ...t, ...(await importThrough(t, how, rows)) }; }
const column = (model, key) => model.board.columns.find((c) => c.key === key);
const rowNamed = (model, name) => model.rows.find((r) => r.serial === name);
const names = (rows) => Array.from(rows, (r) => r.serial);
const assertNoLinkKeys = (rows, label) => { assert.ok(rows.length, `${label}: rows`); for (const row of rows) for (const key of ["client", "total"]) assert.ok(!Object.hasOwn(row, key), `${label}: ${row.serial} has no ${key} key (${JSON.stringify(row[key])})`); };

for (const how of Object.keys(START)) {
  describe(`Local mode import: ${how}`, () => {
    test("[both] every row is imported with its other columns; existing records and their links are unchanged, also after a reload", async () => {
      const t = await importedTab(how);
      assert.match(t.preview, new RegExp(`${IMPORT.length} rows found\\. ${IMPORT.length} ready to import\\. 0 need review\\.`));
      assert.equal(t.toast, `${IMPORT.length} records imported`);
      const again = await tab();
      for (const [label, rows] of [["now", t.model.rows], ["after a reload", again.model.rows]]) {
        assert.deepEqual(Array.from(rows).filter(isImported).map(others), IMPORT.map(expectedOthers), label);
        assert.deepEqual(Array.from(rows).filter((r) => !isImported(r)), EXISTING(), `${label}: existing records`);
      }
      assert.equal(new Set(t.model.rows.map((r) => r.id)).size, EXISTING().length + IMPORT.length, "every record has its own ID");
    });
    test("[e0682b0] names, markers and explicit IDs: the Connect and Mirror keys are absent on every new row, also as stored and after a reload", async () => {
      const t = await importedTab(how);
      assertNoLinkKeys(t.imported, "now");
      const stored = JSON.parse(ctx.localStorage.getItem(APP_KEY)).workspaces[0].boards[0].records;
      assertNoLinkKeys(stored.filter(isImported), "stored");
      assertNoLinkKeys((await tab()).model.rows.filter(isImported), "after a reload");
    });
    test("[e0682b0] the preview offers no Connect / Mirror mapping and says they aren't imported", async () => {
      const t = await importedTab(how);
      assert.deepEqual(t.mapping, { serial: "Item", group: "Group", status: "Status", qty: "Qty", due: "Due", checked: "Checked", team: "Team", note: "Note" });
      assert.ok(t.preview.includes('<p class="import-note">Not imported: Clients, Total, Files.</p>'), "the names only");
      assert.doesNotMatch(t.preview, /After importing|picker|upload/i, "nothing local mode doesn't have is advised");
      for (const said of t.toasts) assert.doesNotMatch(said, /picker|upload/i);
    });
    test("[both] undo removes exactly the imported rows, redo brings them back; both are saved", async () => {
      const t = await importedTab(how);
      assert.equal(t.model.undo(), "Import undone");
      assert.equal(await t.model.lastSave, true);
      assert.deepEqual(t.model.rows, EXISTING());
      assert.deepEqual((await tab()).model.rows, EXISTING());
      t.model.redo();
      assert.equal(await t.model.lastSave, true);
      assert.deepEqual(names((await tab()).model.rows), [...names(EXISTING()), ...IMPORTED_NAMES]);
    });
    test("[e0682b0] redo brings the rows back without the Connect / Mirror keys", async () => {
      const t = await importedTab(how);
      t.model.undo(); t.model.redo();
      assert.equal(await t.model.lastSave, true);
      assertNoLinkKeys(t.model.rows.filter(isImported), "redone");
    });
  });
}

describe("Local mode import: what is refused", () => {
  test("[both] a JSON list holding Connect cells as lists is refused as nested before any preview; nothing changes", async () => {
    seed(); const t = await tab();
    overlay.innerHTML = "";
    await t.controller.importData(file("records.json", JSON.stringify([{ Item: "Imp list", Clients: [LINK_A] }])));
    assert.equal(t.messages.length, 1);
    assert.match(t.messages[0], /^Import not ready: Record 1 has a nested value in "Clients"\./);
    assert.equal(overlay.innerHTML, "");
    assert.deepEqual(t.model.rows, EXISTING());
  });
  test("[e0682b0] even a mapping naming Connect and Mirror (an explicit one, or none at all) imports no link", async () => {
    for (const mapping of [{ serial: "Item", client: "Clients", total: "Total", note: "Note" }, null]) {
      seed(); const t = await tab();
      t.model.importRows(parseCsv(toCsv(HEADERS, IMPORT)), mapping);
      assert.equal(await t.model.lastSave, true);
      assertNoLinkKeys(t.model.rows.filter(isImported), mapping ? "explicit mapping" : "no mapping");
    }
  });
});

describe("Local mode: the board after an import (reloaded from this browser's storage)", () => {
  const reloaded = async () => { await importedTab(); return tab(); };
  const visible = (model) => names(model.visibleRows).sort();
  const OLD = names(EXISTING());

  test("[both] search, filters, sort, groups and counts on the other columns include the imported rows", async () => {
    const { model } = await reloaded();
    assert.equal(model.visibleRows.length, OLD.length + IMPORT.length);
    model.query = "note imp ids"; assert.deepEqual(visible(model), ["Imp IDs"]);
    model.query = "";
    model.setViewFilter({ op: "and", rules: [{ key: "status", cmp: "in", values: ["Done"] }] });
    assert.deepEqual(visible(model), ["Old two links", ...IMPORTED_NAMES.filter((n) => n !== "Imp blank")].sort());
    model.setViewFilter(null);
    assert.equal(model.setSortLevels([{ key: "serial", dir: "asc" }]).ok, true);
    assert.deepEqual(names(model.visibleRows), [...OLD, ...IMPORTED_NAMES].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })));
    assert.deepEqual(names(model.groupRows("Working")), IMPORTED_NAMES.filter((n) => n !== "Imp blank"));
    model.groupBy = "status";
    assert.equal(model.groupValue(rowNamed(model, "Imp names"), model.groupByColumn), "Done");
    assert.equal(model.columnUsage("note"), OLD.length + IMPORT.length - 1);
  });
  test("[e0682b0] search, filters and sort on Connect / Mirror treat the imported rows as empty", async () => {
    const { model } = await reloaded();
    for (const text of ["linked record", "ana reyes", "[restricted]", "[unavailable]", LINK_A]) {
      model.query = text;
      assert.deepEqual(names(model.visibleRows).filter((n) => n.startsWith("Imp")), [], `search: ${text}`);
    }
    model.query = "";
    const empty = ["Old no link", ...IMPORTED_NAMES].sort(), linked = ["Old one link", "Old two links"];
    for (const [cmp, expected] of [["empty", empty], ["notEmpty", linked]]) { model.setViewFilter({ op: "and", rules: [{ key: "client", cmp }] }); assert.deepEqual(visible(model), expected, `view filter: ${cmp}`); }
    model.setViewFilter({ op: "and", rules: [{ key: "total", cmp: "notEmpty" }] }); assert.deepEqual(visible(model), [], "view filter: Mirror notEmpty");
    model.setViewFilter(null);
    for (const [op, expected] of [["empty", empty], ["not-empty", linked]]) { model.columnFilter = { key: "client", op, value: "" }; assert.deepEqual(visible(model), expected, `column filter: ${op}`); }
    model.columnFilter = null;
    assert.equal(model.setSortLevels([{ key: "client", dir: "asc" }]).ok, true);
    assert.deepEqual(names(model.visibleRows).slice(-2), linked, "empty cells sort before linked ones");
  });
  test("[e0682b0] columnUsage counts the existing links only; copyValue gives an empty text", async () => {
    const { model } = await reloaded();
    assert.equal(model.columnUsage("client"), 2);
    assert.equal(model.columnUsage("total"), 0);
    for (const row of model.rows.filter(isImported)) for (const key of ["client", "total"]) assert.equal(model.copyValue(row, column(model, key)), "", `${row.serial} ${key}`);
  });
  test("[both] the other cells are drawn for the imported rows; the existing links are drawn as before", async () => {
    const { model, view } = await reloaded();
    for (const row of model.rows) for (const c of model.visibleColumns) assert.match(view.cell(row, c, model), /^<td class="cell[\s\S]*<\/td>$/, `${row.serial} ${c.key}`);
    const row = rowNamed(model, "Imp names");
    assert.match(view.cell(row, column(model, "note"), model), /note Imp names/);
    assert.match(view.cell(row, column(model, "team"), model), /North[\s\S]*South/);
    assert.match(view.cell(rowNamed(model, "Old one link"), column(model, "client"), model), /relation-chips/);
  });
  test("[e0682b0] an imported row's Connect cell is drawn empty (no chip), and no imported text is left in either cell", async () => {
    const { model, view } = await reloaded();
    for (const row of model.rows.filter(isImported)) {
      const connect = view.cell(row, column(model, "client"), model), mirror = view.cell(row, column(model, "total"), model);
      assert.match(connect, /aria-label="Clients: empty"/, row.serial);
      assert.match(connect, /class="cell-empty" data-hint="Link"/, row.serial);
      assert.doesNotMatch(connect, /relation-chips|link-chip/, row.serial);
      for (const html of [connect, mirror]) assert.match(html, /data-value=""/, row.serial);
    }
  });
  test("[both] CSV export has every row, with the other columns as imported; Mirror and Files keep their markers", async () => {
    const t = await reloaded();
    await t.controller.exportCsv();
    const out = parseCsv(await t.downloads[0].text()), by = Object.fromEntries(out.map((r) => [r.Item, r]));
    assert.deepEqual(Object.keys(by).sort(), [...OLD, ...IMPORTED_NAMES].sort());
    assert.deepEqual(Object.keys(out[0]), HEADERS);
    for (const r of IMPORT) for (const h of ["Group", "Status", "Qty", "Due", "Team", "Note"]) assert.equal(by[r.Item][h], r[h], `${r.Item} ${h}`);
    for (const r of out) { assert.equal(r.Total, "[unavailable]"); assert.equal(r.Files, "[not loaded]"); }
    assert.equal(by["Old one link"].Clients, "[not loaded]");
  });
  test("[e0682b0] CSV export: the imported rows' Clients cells are blank; importing that export again still makes no link", async () => {
    const t = await reloaded();
    await t.controller.exportCsv();
    const text = await t.downloads[0].text(), out = parseCsv(text);
    for (const r of out.filter((x) => x.Item.startsWith("Imp"))) assert.equal(r.Clients, "", r.Item);
    seed(); const next = await tab();
    const res = await importThrough(next, "CSV file", out);
    assert.equal(next.model.rows.length, EXISTING().length + out.length);
    assertNoLinkKeys(next.model.rows.slice(EXISTING().length), "re-imported export");
    assert.equal(res.toast, `${out.length} records imported`);
  });
  test("[both] an imported record can be edited (cell, record form) and stays edited after a reload; the others don't change", async () => {
    const { model } = await reloaded();
    const id = rowNamed(model, "Imp names").id, rest = plain(model.rows.filter((r) => r.id !== id));
    model.updateCell(id, "note", "edited in the cell");
    assert.equal(await model.lastSave, true);
    model.upsert({ id: String(id), qty: "77" }); // the record form sends only the changed fields
    assert.equal(await model.lastSave, true);
    const again = (await tab()).model, row = again.rows.find((r) => r.id === id);
    assert.deepEqual(others(row), { ...expectedOthers(IMPORT[0]), note: "edited in the cell", qty: "77" });
    assert.deepEqual(again.rows.filter((r) => r.id !== id), rest);
  });
  test("[e0682b0] editing an imported record makes no link: the cell edit leaves the keys absent, the record form fills empty ones", async () => {
    const { model } = await reloaded();
    const id = rowNamed(model, "Imp IDs").id, row = () => model.rows.find((r) => r.id === id);
    model.updateCell(id, "note", "edited");
    assertNoLinkKeys([row()], "after a cell edit");
    model.upsert({ id: String(id), qty: "77" });
    assert.equal(model.hasValue(row().client), false, JSON.stringify(row().client));
    assert.equal(model.hasValue(row().total), false, JSON.stringify(row().total));
    assert.equal(await model.lastSave, true);
  });
  // Why the note gives no advice ("link records with the link picker", "add files by uploading") in this mode.
  test("[both] local mode has no link picker and no uploads: clicking a Connect cell only says links can't be changed", async () => {
    const t = await reloaded(), row = rowNamed(t.model, "Imp names");
    assert.equal(t.model.relationsAvailable, false);
    assert.equal(t.model.filesAvailable(), false);
    t.controller.openCell({ dataset: { id: String(row.id), field: "client" } });
    assert.equal(t.toasts.at(-1), "Connect columns are switched off for now: links can't be changed");
  });
});

describe("Local mode: Ctrl+X on a Connect cell", () => {
  // The real onCut / onPaste; only the focused cell and the range are given (no DOM grid here).
  const cutTab = async () => {
    seed();
    const t = await tab(), cell = {};
    Object.assign(t.controller, { cellRange: null, focusedCell: () => cell, rangeCells: () => ({ rows: ["1002"], cols: ["client"] }), gridOrder: () => ({ rows: ["1001", "1002", "1003"], cols: LOCAL_COLUMNS().map((c) => c.key) }), clearRange() {} });
    ctx.getSelection = () => ({ toString: () => "" });
    const e = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, clipboardData: { setData: (type, text) => { t.clip = text; } } };
    t.controller.onCut(e);
    assert.equal(await t.model.lastSave, true);
    return t;
  };
  const linksOf = (model) => Array.from(model.rows, (r) => r.client);
  const START_LINKS = EXISTING().map((r) => r.client), CUT_LINKS = [[LINK_A], [], []];
  test("[both] no ID on the clipboard, only that cell is cleared, and undo restores its exact links (also after a reload)", async () => {
    const t = await cutTab();
    assert.equal(t.clip, "linked record, linked record");
    assert.deepEqual(linksOf(t.model), CUT_LINKS);
    assert.equal(t.model.undo(), "Clear undone");
    assert.equal(await t.model.lastSave, true);
    assert.deepEqual(linksOf(t.model), START_LINKS);
    assert.deepEqual(linksOf((await tab()).model), START_LINKS);
  });
  test("[e0682b0] the paste-back is refused and stores no fake link; one undo still restores the links", async () => {
    const t = await cutTab();
    t.controller.onPaste({ clipboardData: { getData: () => t.clip }, preventDefault() {} });
    assert.equal(t.toasts.at(-1), "Links can't be pasted.");
    assert.deepEqual(linksOf(t.model), CUT_LINKS);
    assert.equal(t.model.undo(), "Clear undone");
    assert.equal(await t.model.lastSave, true);
    assert.deepEqual(linksOf((await tab()).model), START_LINKS);
  });
  // Pasted into record 1002, from the given column on; the columns in the order given.
  for (const [label, cols, text, toast, note] of [
    ["into a Mirror cell", ["total"], "30", "Mirrored values can't be pasted.", "old-2"],
    ["into Connect + Mirror cells", ["client", "total"], "Ana Reyes\t30", "Links and mirrored values can't be pasted.", "old-2"],
    ["into Connect + Mirror + Files cells", ["client", "total", "photos"], "Ana Reyes\t30\ta.png", "Nothing pasted: 3 values don't fit their columns. Links and mirrored values can't be pasted.", "old-2"],
    ["into Note + Connect cells", ["note", "client"], "new\tAna Reyes", "Pasted 1 cell · 1 skipped: 1 link cell. No links were added or restored.", "new"],
    ["into Note + Mirror cells", ["note", "total"], "new\t30", "Pasted 1 cell · 1 skipped: 1 mirrored cell. Mirrored values can't be pasted.", "new"],
    ["into Note + Connect + Mirror + Files cells", ["note", "client", "total", "photos"], "new\tAna Reyes\t30\ta.png", "Pasted 1 cell · 3 skipped: 1 link cell, 1 mirrored cell, 1 not valid for its column. No links were added or restored.", "new"]
  ]) {
    test(`[wording] a paste ${label} changes no link, and its message names no link picker and no upload`, async () => {
      seed();
      const t = await tab(), cell = {};
      Object.assign(t.controller, { cellRange: null, focusedCell: () => cell, rangeCells: () => ({ rows: ["1002"], cols: [cols[0]] }), gridOrder: () => ({ rows: ["1001", "1002", "1003"], cols }) });
      t.controller.onPaste({ clipboardData: { getData: () => text }, preventDefault() {} });
      assert.deepEqual(t.toasts, [toast]);
      assert.doesNotMatch(t.toasts[0], /picker|upload/i);
      assert.equal(await t.model.lastSave, true);
      const expected = EXISTING().map((r) => (r.id === 1002 ? { ...r, note } : r));
      const pick = (rows) => Array.from(rows, (r) => Object.fromEntries(Object.keys(expected[0]).map((k) => [k, r[k]])));
      assert.deepEqual(pick(t.model.rows), expected);
      assert.deepEqual(pick((await tab()).model.rows), expected);
    });
  }
});
