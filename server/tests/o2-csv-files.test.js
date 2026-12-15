// O-2 regression: "CSV export leaves the Files column empty". Browser side in Node (no server, no browser): the site's
// BoardModel and AppController in a vm context, as connect-csv-restricted.test.js / mirror-csv-markers.test.js do. The CSV is
// captured by replacing the controller's download(blob, filename) and reading the Blob. Synthetic data only.
//
// O-2 (before 89be375+fix): blank. csvLine's last line exported row[field.key] for a Files column, but a record's Files cell holds
// no value — its attachments live in BoardModel.attachments (loaded per board by AppController.ensureAttachments → GET
// /boards/:id/attachments), read through BoardModel.attachmentsFor(recordId, key). So every Files cell exported "" on every
// export path (board, selection, whole view), whether or not the attachments were loaded. Reproduced on 89be375: the then
// "[current]" tests here (blank for a record with 2 files and one with none, and blank while loading / failed / never loaded)
// passed, and the desired ones failed.
//
// Owner decision (O-2): a Files cell exports the FILE NAMES ONLY, in BoardModel.copyValue's format ("a.png, b.pdf"), through
// csvCell; never an attachment ID, URL, download path, token, type or uploader. When the board's attachment list is loading,
// failed, or was never loaded (Files off, unsaved board included), every Files cell is "[not loaded]", never a silent blank. A
// completed load with no files for a record is the only blank.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");
const { memoryStorage } = require("./support/browser-model");

const ASSETS = path.resolve(__dirname, "..", "..", "site", "assets");
const read = (file) => fs.readFileSync(path.join(ASSETS, file), "utf8");
const hex = (n) => n.toString(16).padStart(24, "0");

function load() {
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
  return { context, source, overlay };
}

const { context: ctx, source: CONTROLLER_SOURCE, overlay: OVERLAY } = load();
const BOARD_ID = hex(7);
const COLUMNS = [{ key: "serial", label: "Item", type: "text" }, { key: "photos", label: "Files", type: "files" }, { key: "note", label: "Note", type: "text" }];
// Record 1 has two files, record 2 none, record 3 one file whose name starts with "=" (formula injection). Files cells hold no
// value on the record itself (as served).
const ROWS = [
  { id: hex(1), serial: "Pump A", photos: "", note: "Ana Reyes" },
  { id: hex(2), serial: "Pump B", photos: "", note: "Ben Cruz" },
  { id: hex(3), serial: "Pump C", photos: "", note: "n" }
];
// As GET /boards/:id/attachments serves them (serialize.attachmentToApi): metadata only, plus an uploader.
const att = (n, recordId, name, createdAt) => ({ id: hex(0xa00 + n), recordId, boardId: BOARD_ID, columnKey: "photos", name, type: name.endsWith(".pdf") ? "application/pdf" : "image/png", size: 1000 + n, uploadedBy: hex(0xb00 + n), uploadedByName: "Ana Reyes", createdAt });
const ATTACHMENTS = [
  att(2, hex(1), "service-report.pdf", "2026-12-02T00:00:00.000Z"),
  att(1, hex(1), "pump-photo.png", "2026-12-01T00:00:00.000Z"),
  att(3, hex(3), "=1+2.png", "2026-12-03T00:00:00.000Z")
];
const ATTACHMENT_URL = (id, { download = false } = {}) => `http://jarc.invalid/api/v1/attachments/${encodeURIComponent(id)}/content${download ? "?download=1" : ""}&token=synthetic-token`;

// state: "loaded" (attachments arrived), "incomplete" (arrived, but the server said complete: false),"loading" (request in flight), "failed" (request failed), "never" (never requested).
function setup({ state = "loaded", serverPages = null, attachments = ATTACHMENTS } = {}) {
  const m = Object.create(ctx.BoardModel.prototype);
  const board = { id: BOARD_ID, name: "Pump Registry", columns: COLUMNS, records: ROWS };
  Object.defineProperties(m, {
    board: { value: board }, rows: { value: ROWS }, visibleRows: { value: ROWS }, connectOn: { value: false },
    storage: { value: {
      adapter: { mode: "resource", resolve: (id) => id, attachmentUrl: ATTACHMENT_URL, isSavedBoard: () => true },
      loadFiltered: async (boardId, query) => { const i = query.cursor ? Number(query.cursor) : 0; return { records: serverPages[i], nextCursor: i + 1 < serverPages.length ? String(i + 1) : null }; }
    } }
  });
  m.attachments = new Map(); m.attachmentIndex = null; m.attachmentBoards = new Set(); m.attachmentLoading = new Set(); m.attachmentErrors = new Set(); m.attachmentIncomplete = new Set(); m.attachmentStamps = new Map();
  m.selected = new Set(); m.query = ""; m.serverView = null;
  if (state !== "never") m.attachmentBoards.add(BOARD_ID);
  if (state === "loaded" || state === "incomplete") m.replaceBoardAttachments(BOARD_ID, attachments, Date.now());
  if (state === "incomplete") m.attachmentIncomplete.add(BOARD_ID);
  if (state === "loading") m.attachmentLoading.add(BOARD_ID);
  if (state === "failed") m.attachmentErrors.add(BOARD_ID);
  if (serverPages) m.serverView = { total: serverPages.flat().length, query: {}, order: new Map() };
  const c = Object.create(ctx.AppController.prototype);
  const downloads = [], toasts = [];
  c.model = m;
  c.view = { toast: (t) => toasts.push(t), showMessage: (...a) => toasts.push(a.join(" ")) };
  c.download = (blob, filename) => { downloads.push({ blob, filename }); return true; };
  const csv = async () => { assert.equal(downloads.length, 1, `one download expected; toasts: ${JSON.stringify(toasts)}`); return downloads[0].blob.text(); };
  return { m, c, csv, downloads, toasts };
}

// The Files cell of each data line (second column; the synthetic values hold no commas or quotes except where noted).
const parse = (text) => text.split("\n").map((line) => { const cells = []; let cur = "", q = false; for (let i = 0; i < line.length; i++) { const ch = line[i]; if (q) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; } else if (ch === '"') q = true; else if (ch === ",") { cells.push(cur); cur = ""; } else cur += ch; } cells.push(cur); return cells; });
const filesCells = (text) => Object.fromEntries(parse(text).slice(1).map((cells) => [cells[0], cells[1]]));

// The three export paths, as the actions call them (AppController.onClick):
//   "export" (board fully loaded)         → exportCsv()                         (model.visibleRows, "Board exported")
//   "export" (server view, not complete)  → exportWholeView()                   (model.eachMatchingPage → csvLine per row)
//   "bulk-export"                         → exportCsv(rows ∩ selected, "Selection exported")
const PATHS = {
  board: async (s) => { await s.c.exportCsv(); },
  selection: async (s) => { s.m.selected = new Set([hex(1), hex(2), hex(3)]); await s.c.exportCsv(s.m.rows.filter((r) => s.m.selected.has(r.id)), "Selection exported"); },
  "whole view": async (s) => { await s.c.exportWholeView(); }
};
const run = async (pathName, state = "loaded", { attachments = ATTACHMENTS, before = null } = {}) => {
  const s = setup({ state, attachments, serverPages: pathName === "whole view" ? [ROWS.slice(0, 2), ROWS.slice(2)] : null });
  if (before) before(s);
  await PATHS[pathName](s);
  return { ...s, text: await s.csv() };
};

describe("O-2 harness: the export paths driven here are the ones the actions use", () => {
  test("the export / bulk-export actions still call exportCsv / exportWholeView as this file drives them", () => {
    assert.match(CONTROLLER_SOURCE, /action === "bulk-export"\) \{ this\.exportCsv\(this\.model\.rows\.filter\(\(r\)=>this\.model\.selected\.has\(r\.id\)\),"Selection exported"\)/);
    assert.match(CONTROLLER_SOURCE, /action === "export"\) \{ if\(this\.model\.serverView&&!this\.model\.serverViewComplete\)this\.exportWholeView\(\);[^\n]*else this\.exportCsv\(\);/);
  });
  test("copyValue (the format the Files export reuses) gives the names in upload order, joined by \", \"", () => {
    const { m } = setup();
    assert.equal(m.copyValue(ROWS[0], COLUMNS[1]), "pump-photo.png, service-report.pdf");
    assert.equal(m.copyValue(ROWS[1], COLUMNS[1]), "");
  });
});

// (Before 89be375+fix a describe here asserted the blank export; see the header comment.)
describe("O-2: the Files column exports the file names", () => {
  for (const p of Object.keys(PATHS)) {
    test(`${p} export: names as copyValue gives them for a record with files, blank for one with none`, async () => {
      const { text, m } = await run(p);
      const cells = filesCells(text);
      assert.equal(parse(text)[0][1], "Files", "header");
      assert.equal(cells["Pump A"], "pump-photo.png, service-report.pdf");
      assert.equal(cells["Pump A"], m.copyValue(ROWS[0], COLUMNS[1]), "same text as copy");
      assert.equal(cells["Pump B"], "", "a loaded record with no files is the only blank");
      // The other columns are unchanged.
      assert.deepEqual(parse(text).slice(1).map((c) => [c[0], c[2]]), [["Pump A", "Ana Reyes"], ["Pump B", "Ben Cruz"], ["Pump C", "n"]]);
    });

    test(`${p} export: no attachment ID, uploader, URL, download path or token appears anywhere in the CSV`, async () => {
      const { text } = await run(p);
      assert.match(text, /pump-photo\.png/, "precondition: the names are exported (otherwise this check proves nothing)");
      for (const a of ATTACHMENTS) {
        assert.ok(!text.includes(a.id), `attachment id ${a.id}`);
        assert.ok(!text.includes(a.uploadedBy), "uploader id");
      }
      assert.ok(!text.includes(BOARD_ID), "board id");
      for (const bad of ["/attachments/", "/content", "download=1", "token", "http", "application/pdf", "image/png"]) assert.ok(!text.includes(bad), bad);
      // The uploader's name only appears where a text column holds it (Note of Pump A), never in the Files cells.
      for (const cell of Object.values(filesCells(text))) assert.doesNotMatch(cell, /Ana Reyes|Ben Cruz/);
    });

    test(`${p} export: a file name starting with "=" is neutralised by csvCell (leading apostrophe)`, async () => {
      const { text } = await run(p);
      assert.match(text.split("\n").find((l) => l.startsWith('"Pump C"')), /^"Pump C","'=1\+2\.png",/);
    });

    test(`${p} export: a file name holding a comma and a quote is quoted as one cell`, async () => {
      const odd = att(9, hex(2), 'pump, "north".png', "2026-12-04T00:00:00.000Z");
      const { text } = await run(p, "loaded", { attachments: [...ATTACHMENTS, odd] });
      const line = text.split("\n").find((l) => l.startsWith('"Pump B"'));
      assert.equal(line, '"Pump B","pump, ""north"".png","Ben Cruz"');
      assert.equal(filesCells(text)["Pump B"], 'pump, "north".png');
      assert.deepEqual(parse(text).map((c) => c.length), [3, 3, 3, 3], "no line gains a column");
    });

    test(`${p} export: a board whose attachment load completed with zero files exports "" (not "[not loaded]") for every record`, async () => {
      const { text } = await run(p, "loaded", { attachments: [] });
      const cells = filesCells(text);
      for (const name of ["Pump A", "Pump B", "Pump C"]) assert.equal(cells[name], "", name);
      assert.ok(!text.includes("[not loaded]"));
    });
  }

  test("whole view export: files that arrive after the board's attachment load (a newer load, an upload) are exported", async () => {
    const rowD = { id: hex(4), serial: "Pump D", photos: "", note: "d" };
    const s = setup({ state: "loaded", serverPages: [ROWS, [rowD]] });
    // A newer list for the board (as a later GET /boards/:id/attachments brings it), now holding a file on a record that is only
    // on a later server page, then an upload on Pump B.
    s.m.replaceBoardAttachments(BOARD_ID, [...ATTACHMENTS, att(4, hex(4), "valve-photo.png", "2026-12-05T00:00:00.000Z")], Date.now() + 1);
    s.m.addAttachment(att(5, hex(2), "gauge.png", "2026-12-06T00:00:00.000Z"));
    await s.c.exportWholeView();
    const text = await s.csv();
    const cells = filesCells(text);
    assert.equal(cells["Pump D"], "valve-photo.png");
    assert.equal(cells["Pump B"], "gauge.png");
    assert.equal(cells["Pump A"], "pump-photo.png, service-report.pdf");
    assert.equal(parse(text).length, 5, "header + 4 records");
  });
});

describe("O-2: csvCell neutralises a leading formula character (unchanged by the fix)", () => {
  test("csvCell(\"=1+2.png\") → \"'=1+2.png\"; a name inside a list is not at the cell start and is left alone", () => {
    const c = Object.create(ctx.AppController.prototype);
    assert.equal(c.csvCell("=1+2.png"), `"'=1+2.png"`);
    assert.equal(c.csvCell("@cmd.pdf, b.png"), `"'@cmd.pdf, b.png"`);
    assert.equal(c.csvCell("a.png, =b.png"), `"a.png, =b.png"`);
    assert.equal(c.csvCell('say "hi".png'), `"say ""hi"".png"`);
  });
});

describe("O-2: attachments not loaded, still loading, or failed → \"[not loaded]\", never a silent blank", () => {
  for (const state of ["loading", "failed", "never"]) for (const p of Object.keys(PATHS)) {
    test(`${p} export, attachments ${state}: every Files cell is "[not loaded]" (with or without files), and no file data leaks`, async () => {
      const { text } = await run(p, state);
      const cells = filesCells(text);
      for (const name of ["Pump A", "Pump B", "Pump C"]) assert.equal(cells[name], "[not loaded]", `${name} (${state})`);
      for (const bad of ["pump-photo", "/attachments/", "token", "http"]) assert.ok(!text.includes(bad), bad);
    });
  }
});

describe("O-2: a non-Files column is unchanged in every attachment state", () => {
  for (const state of ["loaded", "incomplete", "loading", "failed", "never"]) for (const p of Object.keys(PATHS)) {
    test(`${p} export, attachments ${state}: Item and Note export as before`, async () => {
      const { text } = await run(p, state);
      assert.deepEqual(parse(text).map((c) => [c[0], c[2]]), [["Item", "Note"], ["Pump A", "Ana Reyes"], ["Pump B", "Ben Cruz"], ["Pump C", "n"]]);
    });
  }
});

// Review MAJOR (O-2): with names in the CSV, re-importing an export must not send text into a Files column (the server refuses
// it: "can only be changed by uploading or removing files", board-schema.js). BoardModel.validateImport sets every Files cell
// to "" and AppView.showImportPreview doesn't offer Files for mapping. The import path driven here is the controller's own:
// parseCsv(text) → model.validateImport(rows, mapping) (importData / paste-import-form → showImportPreview → validateImport).
const plain = (x) => JSON.parse(JSON.stringify(x));
const importModel = (columns) => { const m = Object.create(ctx.BoardModel.prototype); Object.defineProperties(m, { board: { value: { id: BOARD_ID, name: "Pump Registry", columns, records: [] } }, rows: { value: [] } }); return m; };
const exported = async (state) => (await run("board", state)).text;
const parseImport = (text) => Object.create(ctx.AppController.prototype).parseCsv(text);
const EXPECTED_ROWS = [{ serial: "Pump A", photos: "", note: "Ana Reyes" }, { serial: "Pump B", photos: "", note: "Ben Cruz" }, { serial: "Pump C", photos: "", note: "n" }];
const MAPPINGS = { "no mapping": null, "explicit mapping (Files header mapped to the Files column)": { serial: "Item", photos: "Files", note: "Note" } };

describe("O-2 review: re-importing an exported CSV never writes the Files column", () => {
  for (const state of ["loaded", "loading"]) for (const [label, mapping] of Object.entries(MAPPINGS)) {
    const what = state === "loaded" ? "file names" : '"[not loaded]"';
    test(`round trip of the ${what} CSV, ${label}: Files is "" on every valid row, no issue mentions Files, Item/Note carried over`, async () => {
      const text = await exported(state);
      assert.match(text, state === "loaded" ? /pump-photo\.png/ : /\[not loaded\]/, "precondition: the CSV holds Files text");
      const rows = parseImport(text);
      assert.equal(plain(rows)[0].Files, state === "loaded" ? "pump-photo.png, service-report.pdf" : "[not loaded]", "precondition: parseCsv reads the Files cell");
      const result = plain(importModel(COLUMNS).validateImport(rows, mapping));
      assert.deepEqual(result.issues, []);
      assert.deepEqual(result.valid, EXPECTED_ROWS);
      for (const row of result.valid) assert.equal(row.photos, "");
      for (const issue of result.issues) assert.doesNotMatch(issue.reason, /Files/);
    });
  }

  test("a required Files column doesn't make import rows invalid; other required columns still do", async () => {
    const columns = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "photos", label: "Files", type: "files", required: true }, { key: "note", label: "Note", type: "text" }];
    const m = importModel(columns);
    for (const state of ["loaded", "loading"]) for (const mapping of Object.values(MAPPINGS)) {
      const result = plain(m.validateImport(parseImport(await exported(state)), mapping));
      assert.deepEqual(result.issues, [], `${state} / ${mapping ? "mapped" : "unmapped"}`);
      assert.deepEqual(result.valid, EXPECTED_ROWS);
    }
    // A row with an empty Item and an empty Files cell: only Item is reported.
    const result = plain(m.validateImport([{ Item: "", Files: "", Note: "x" }, { Item: "Pump E", Files: "", Note: "y" }]));
    assert.deepEqual(result.issues, [{ row: 2, reason: "Item is required" }]);
    assert.deepEqual(result.valid, [{ serial: "Pump E", photos: "", note: "y" }]);
  });

  test("the import preview (AppView.showImportPreview, rendered in the vm) offers no Files mapping but does offer Item and Note", async () => {
    const view = Object.create(ctx.AppView.prototype);
    let html = "";
    view.overlay = (h) => { html = h; };
    const rows = parseImport(await exported("loaded"));
    view.showImportPreview(importModel(COLUMNS), rows);
    const start = html.indexOf('<div class="import-mapping">');
    assert.ok(start >= 0, "mapping section rendered");
    const mapping = html.slice(start, html.indexOf('<div class="import-preview', start));
    assert.match(mapping, /<select name="serial"/);
    assert.match(mapping, /<select name="note"/);
    assert.doesNotMatch(mapping, /name="photos"/);
    assert.doesNotMatch(mapping, /<label>Files/, "no Files label in the mapping list (the CSV header \"Files\" may still be an option)");
    assert.match(html, /3 rows found\. 3 ready to import\. 0 need review\./);
  });
});

// Round 3 (owner: an incomplete file list must never look complete). The server lists at most 20,000 ready files per board and
// says `complete: false` when it cut the list off; ResourceApiAdapter.loadAttachments marks such an array `incomplete`;
// AppController.ensureAttachments records the board in model.attachmentIncomplete. CSV: the names it has, then "[partial]".
describe("O-2 round 3: a cut-off board file list exports \"[partial]\"", () => {
  for (const p of Object.keys(PATHS)) {
    test(`${p} export, incomplete list: names then " [partial]", "[partial]" for a record with no listed files`, async () => {
      const { text } = await run(p, "incomplete");
      const cells = filesCells(text);
      assert.equal(cells["Pump A"], "pump-photo.png, service-report.pdf [partial]");
      assert.equal(cells["Pump B"], "[partial]");
      assert.equal(cells["Pump C"], "'=1+2.png [partial]", "still neutralised");
      for (const bad of ["/attachments/", "token", "http", "[not loaded]"]) assert.ok(!text.includes(bad), bad);
    });
    test(`${p} export, complete list: no "[partial]" anywhere`, async () => {
      const { text } = await run(p, "loaded");
      assert.ok(!text.includes("[partial]"));
    });
  }

  test("ResourceApiAdapter.loadAttachments marks the array incomplete only when the server says complete: false", async () => {
    const items = (n) => ATTACHMENTS.slice(0, n).map((a) => ({ ...a }));
    for (const [body, expected] of [[{ items: items(2), complete: false }, true], [{ items: items(2), complete: true }, false], [{ items: items(2) }, false]]) {
      const a = Object.create(ctx.ResourceApiAdapter.prototype), paths = [];
      a.resolve = (id) => id; a.background = async (p) => { paths.push(p); return body; };
      const got = await a.loadAttachments(BOARD_ID);
      assert.deepEqual(paths, [`/boards/${BOARD_ID}/attachments`]);
      assert.equal(Boolean(got.incomplete), expected, JSON.stringify(Object.keys(body)));
      assert.equal(got.length, 2);
    }
  });
});

// The REAL AppController.ensureAttachments (and the retry-attachments action's own source line) with a controllable load.
describe("O-2 round 3: CSV through ensureAttachments' load states (loading → loaded / failed → retry; incomplete → complete)", () => {
  const RETRY_LINE = CONTROLLER_SOURCE.split("\n").find((l) => l.includes('action === "retry-attachments"'));
  const retry = vm.runInContext(`(function(action, target, event){ ${RETRY_LINE} })`, ctx);
  const live = () => {
    const s = setup({ state: "never" }), gates = [];
    Object.assign(s.m.storage.adapter, { loadAttachments: (id) => new Promise((resolve, reject) => gates.push({ id, resolve, reject })), uploadAttachment: () => {} });
    s.m.screen = "board"; s.c.ready = true; s.c.refreshFilesCells = () => {};
    const exportNow = async () => { s.downloads.length = 0; await s.c.exportCsv(); assert.equal(s.downloads.length, 1); return filesCells(await s.downloads[0].blob.text()); };
    const pending = () => s.c.attachmentLoads.get(BOARD_ID);
    return { ...s, gates, exportNow, pending, retry: () => retry.call(s.c, "retry-attachments", {}, {}) };
  };
  const NAMES = { "Pump A": "pump-photo.png, service-report.pdf", "Pump B": "", "Pump C": "'=1+2.png" };
  const NOT_LOADED = { "Pump A": "[not loaded]", "Pump B": "[not loaded]", "Pump C": "[not loaded]" };

  test("harness: the retry-attachments action line was found", () => { assert.match(RETRY_LINE, /this\.ensureAttachments\(\)/); });

  test("before the load resolves: [not loaded]; after it resolves: the names", async () => {
    const s = live();
    assert.deepEqual(await s.exportNow(), NOT_LOADED, "never requested");
    s.c.ensureAttachments();
    assert.equal(s.gates.length, 1); assert.equal(s.gates[0].id, BOARD_ID);
    const load = s.pending();
    assert.deepEqual(await s.exportNow(), NOT_LOADED, "loading");
    s.gates[0].resolve(ATTACHMENTS.map((a) => ({ ...a })));
    await load;
    assert.deepEqual(await s.exportNow(), NAMES);
  });

  test("a rejected load: [not loaded]; retry-attachments → loading ([not loaded]) → names", async () => {
    const s = live();
    s.c.ensureAttachments();
    let load = s.pending();
    s.gates[0].reject(new Error("synthetic load failure"));
    await load;
    assert.ok(s.m.attachmentErrors.has(BOARD_ID));
    assert.deepEqual(await s.exportNow(), NOT_LOADED, "failed");
    s.retry();
    assert.equal(s.gates.length, 2, "retry asked again");
    load = s.pending();
    assert.deepEqual(await s.exportNow(), NOT_LOADED, "loading again");
    s.gates[1].resolve(ATTACHMENTS.map((a) => ({ ...a })));
    await load;
    assert.deepEqual(await s.exportNow(), NAMES);
  });

  test("an incomplete answer gives [partial]; a later complete answer (retry) clears it", async () => {
    const s = live();
    s.c.ensureAttachments();
    let load = s.pending();
    s.gates[0].resolve(Object.assign(ATTACHMENTS.map((a) => ({ ...a })), { incomplete: true }));
    await load;
    assert.ok(s.m.attachmentIncomplete.has(BOARD_ID));
    assert.deepEqual(await s.exportNow(), { "Pump A": "pump-photo.png, service-report.pdf [partial]", "Pump B": "[partial]", "Pump C": "'=1+2.png [partial]" });
    s.retry();
    load = s.pending();
    assert.deepEqual(await s.exportNow(), NOT_LOADED, "loading again");
    s.gates[1].resolve(ATTACHMENTS.map((a) => ({ ...a })));
    await load;
    assert.equal(s.m.attachmentIncomplete.has(BOARD_ID), false);
    assert.deepEqual(await s.exportNow(), NAMES);
  });
});

describe("O-2 round 3: delete confirmations treat a cut-off file list as unknown", () => {
  test("deleteFileInfo: unknown:true for an incomplete board, false for a complete one (file count from the list either way)", async () => {
    const complete = setup({ state: "loaded" }), incomplete = setup({ state: "incomplete" });
    assert.deepEqual(plain(await complete.c.deleteFileInfo([hex(1), hex(2)])), { files: 2, unknown: false });
    assert.deepEqual(plain(await incomplete.c.deleteFileInfo([hex(1), hex(2)])), { files: 2, unknown: true });
    assert.deepEqual(plain(await setup({ state: "failed" }).c.deleteFileInfo([hex(1)])), { files: 0, unknown: true }, "failed: unknown as before");
  });
});

describe("O-2 round 3: the Files panel says when the board's list was cut off", () => {
  const render = (state) => {
    const { m } = setup({ state });
    m.storage.adapter.uploadAttachment = () => {};
    const view = Object.create(ctx.AppView.prototype);
    OVERLAY.innerHTML = "";
    view.showFilesPanel(m, ROWS[0], COLUMNS[1]);
    return OVERLAY.innerHTML;
  };
  const NOTICE = /<p class="popover-copy file-notice file-list-partial" role="status">This board has more than 20,000 files, so JARC may not list all of this record&#39;s files\.<\/p>|<p class="popover-copy file-notice file-list-partial" role="status">This board has more than 20,000 files, so JARC may not list all of this record's files\.<\/p>/;
  test("incomplete board: the notice is shown (with the files it has)", () => {
    const html = render("incomplete");
    assert.match(html, NOTICE);
    assert.match(html, /pump-photo\.png/);
  });
  test("complete board: no notice", () => {
    const html = render("loaded");
    assert.match(html, /files-popover/, "panel rendered");
    assert.doesNotMatch(html, /file-list-partial|more than 20,000 files/);
  });
  test("a failed load: the error with Try again, not the notice (even if an earlier list was incomplete)", () => {
    const { m } = setup({ state: "incomplete" });
    m.attachmentErrors.add(BOARD_ID); m.storage.adapter.uploadAttachment = () => {};
    OVERLAY.innerHTML = "";
    Object.create(ctx.AppView.prototype).showFilesPanel(m, ROWS[0], COLUMNS[1]);
    assert.match(OVERLAY.innerHTML, /data-action="retry-attachments"/);
    assert.doesNotMatch(OVERLAY.innerHTML, /file-list-partial|more than 20,000 files/);
  });
});
