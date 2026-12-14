// Connect switched off (JARC_FEATURE_CONNECT_BOARDS "false", production): Column settings and the API documentation render
// exactly as on 3da5a98 (the R4 integration before Connect merged) — the Connect additions appear only with the switch on.
// The 3da5a98 files are read from git (skipped when that commit isn't available). vm context, synthetic boards only.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { execFileSync } = require("child_process");

const ASSETS = path.resolve(__dirname, "..", "..", "site", "assets");
const BASE = "3da5a98";
// API documentation baseline: production 6b9fc20 (R5, merged here; it added the COLUMN_CHANGED / COLUMN_CONVERTING text on top of
// 00a3352's API UI fix). "As before Connect" means "as in production"; 3da5a98 lacks the fix's G1/G3 text.
const DOCS_BASE = "6b9fc20";
const lf = (s) => s.split(String.fromCharCode(13, 10)).join(String.fromCharCode(10));
const atBase = (file, at = BASE) => { try { return lf(execFileSync("git", ["show", `${at}:site/assets/${file}`], { cwd: ASSETS, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })); } catch { return null; } };
// Checkouts may use CRLF (core.autocrlf) while git show gives LF: compared with LF line ends (template text spans lines).
const current = (file) => lf(fs.readFileSync(path.join(ASSETS, file), "utf8"));

function settingsView(source) {
  const overlay = { innerHTML: "", querySelector: () => null };
  const document = { documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: (sel) => (sel === "#overlay-root" ? overlay : null), body: { classList: { add() {}, remove() {}, contains: () => false } } };
  const context = vm.createContext({ document, console, Intl, Date, URL, encodeURIComponent, JSON, Map, Set });
  context.window = context;
  context.localStorage = null;
  for (const file of ["ColumnTypes.js", "AppView.js", "IconLibrary.js", "ColumnPicker.js", "ColumnMenu.js"]) vm.runInContext(current(file), context, { filename: file });
  vm.runInContext(source, context, { filename: "ColumnSettings.js" });
  return new context.AppView({ innerHTML: "" }).columnSettings;
}
const TYPES = ["text", "number", "status", "dropdown", "checkbox", "priority", "owner", "date", "email", "phone", "link", "group", "files", "connect", "mirror"];
function model({ connectOn, access, role = "WORKSPACE_ADMIN" }) {
  const cols = [
    { key: "serial", label: "Item", type: "text", required: true },
    { key: "client", label: "Client", type: "connect", multiple: true, link: { boardId: "0123456789abcdef01234567" } },
    { key: "total", label: "Total", type: "mirror", mirror: { via: "client", column: "serial", show: "count" } }
  ];
  return {
    me: "user:0123456789abcdef01234567", profile: {}, settings: { stickyFirstColumn: false }, features: { connectBoards: connectOn }, connectOn,
    workspace: { role }, board: { columns: cols, groups: ["New"], source: null, savedViews: [] }, activeView: null, rows: [], sortKey: "", manualSort: false, columnFilter: null, groupBy: "", relationsAvailable: connectOn,
    linkableBoards: [{ id: "0123456789abcdef01234567", name: "Synthetic Clients", workspace: "Synthetic Space" }], relatedAccess: () => access,
    columnTypes: TYPES.map((type) => ({ type, label: type })), columnType(t) { return this.columnTypes.find((x) => x.type === t); },
    get orderedColumns() { return this.board.columns; }, get groupByColumns() { return []; },
    filesAvailable: () => true, effectiveOptions: (c) => [...(c.options || [])], valueList: (v) => (Array.isArray(v) ? v : v ? [v] : []), optionColor: () => "",
    uniqueColumnLabel: (b) => b
  };
}
const docsOf = (source) => { const c = { window: {} }; vm.createContext(c); vm.runInContext(`${source};window.ApiTokenDocs = ApiTokenDocs;`, c); return c.window.ApiTokenDocs; };
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

describe("Connect switched off: Column settings and API docs as on 3da5a98", () => {
  const baseSettings = atBase("ColumnSettings.js"), baseDocs = atBase("ApiTokenDocs.js", DOCS_BASE);

  test("Column settings of Connect / Mirror columns: identical HTML with the switch off (every access state, editor and viewer)", { skip: !baseSettings && `${BASE} not available` }, () => {
    const now = settingsView(current("ColumnSettings.js")), before = settingsView(baseSettings);
    for (const access of [undefined, "ok", "restricted", "broken", "connect-broken"]) for (const role of ["WORKSPACE_ADMIN", "VIEWER"]) for (const key of ["client", "total", "serial"]) {
      const m = model({ connectOn: false, access, role });
      assert.equal(now.html(m, key), before.html(m, key), `${key} / ${access} / ${role}`);
    }
    assert.doesNotMatch(now.html(model({ connectOn: false, access: "restricted" }), "client"), /column-link-info|Linked board/);
  });

  test("Column settings with the switch ON show the link section (names only for a board this person can open)", () => {
    const now = settingsView(current("ColumnSettings.js"));
    assert.match(now.html(model({ connectOn: true, access: "ok" }), "client"), /column-link-info[\s\S]*Links records of Synthetic Clients/);
    assert.match(now.html(model({ connectOn: true, access: "restricted" }), "client"), /Restricted\. Its links can(&#39;|')t be shown or changed here\./, "owner decision 2026-12-04");
    assert.doesNotMatch(now.html(model({ connectOn: true, access: "restricted" }), "client"), /Synthetic Clients/);
    assert.match(now.html(model({ connectOn: true, access: "broken" }), "client"), /is-broken[\s\S]*was deleted/);
  });

  test("API documentation: identical with the switch off; the deleted-board sentence only with it on", { skip: !baseDocs && `${BASE} not available` }, () => {
    const now = docsOf(current("ApiTokenDocs.js")), before = docsOf(baseDocs);
    // P12 (complete retrieval, 2026-12-14) deliberately rewrote the sections below (export endpoint, pagination.complete,
    // complete-read examples); none holds Connect text. Every other section must still be identical to the baseline.
    // P12 docs (export first, 2026-12-14): "Pagination" became "Advanced: page through /records (Pagination)" and a new
    // "Reading all records (primary)" section follows Endpoints; neither holds Connect text.
    // "One key for several boards and workspaces": its example address became the export (no /records URL before the export).
    const P12_CHANGED = new Set(["One key for several boards and workspaces", "Endpoints", "Example request and response", "Pagination", "Common errors", "Integration examples"]);
    const P12_RENAMED = new Map([["Advanced: page through /records (Pagination)", "Pagination"]]);
    const P12_ADDED = new Set(["Reading all records (primary)"]);
    const sections = (html) => new Map(html.split("<h3>").map((s) => [s.slice(0, s.indexOf("</h3>")), s]));
    for (const options of [undefined, { connectOn: false }]) {
      const a = sections(now.html(esc, "https://jarc.example.test", options)), b = sections(before.html(esc, "https://jarc.example.test"));
      const keys = [...a.keys()].filter((k) => !P12_ADDED.has(k)).map((k) => P12_RENAMED.get(k) || k);
      assert.deepEqual(keys, [...b.keys()], "the same sections, in the same order (besides the P12 additions)");
      for (const [title, text] of b) if (!P12_CHANGED.has(title)) assert.equal(a.get(title), text, title);
    }
    for (const added of P12_ADDED) assert.doesNotMatch(sections(now.html(esc, "https://jarc.example.test")).get(added), /Connect|Mirror/, added);
    assert.doesNotMatch(now.html(esc, "https://jarc.example.test"), /never tells a deleted board from one this key can't read/);
    assert.match(now.html(esc, "https://jarc.example.test", { connectOn: true }), /never tells a deleted board from one this key can't read/);
    assert.match(current("ApiTokensPanel.js"), /ApiTokenDocs\.html\(\(v\) => this\.esc\(v\), window\.location\.origin, \{ connectOn: this\.c\.model\.features\?\.connectBoards === true \}\)/);
  });
});
