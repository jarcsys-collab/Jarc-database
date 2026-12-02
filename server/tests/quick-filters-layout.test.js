// Quick / Advanced filter panels, compact layout (no browser): the real QuickFilters.js, AppView.js and BoardModel.js in Node with
// a synthetic board. Header (title, Showing X of Y, Show as a compact control, Clear all, the saved-view action), "All columns",
// compact columns with colour / neutral dots and ‹ › steps, footer switch links (the existing actions, so the conditions carry
// over), viewport-safe placement, and the Advanced rows (Where / And|Or, New filter / New group). Synthetic data only.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");
const { memoryStorage } = require("./support/browser-model");

const ASSETS = path.resolve(__dirname, "..", "..", "site", "assets");
const read = (file) => fs.readFileSync(path.join(ASSETS, file), "utf8");

function load() {
  const window = { location: { search: "", origin: "http://jarc.invalid" }, localStorage: memoryStorage(), sessionStorage: memoryStorage(), dispatchEvent() {}, addEventListener() {}, removeEventListener() {} };
  const overlay = { innerHTML: "", querySelector: () => null };
  const context = vm.createContext({
    window, console, Intl, Date, URL, URLSearchParams, AbortController, encodeURIComponent, JSON, Map, Set, setTimeout, clearTimeout, structuredClone, crypto: globalThis.crypto,
    document: { documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: (sel) => (sel === "#overlay-root" ? overlay : null), querySelectorAll: () => [], body: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false } } },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } }
  });
  context.window = Object.assign(context, window);
  for (const file of ["ColumnTypes.js", "IconLibrary.js", "AppView.js", "ResourceApiAdapter.js", "StorageService.js", "FilterValues.js", "BoardModel.js", "QuickFilters.js"]) vm.runInContext(read(file), context, { filename: file });
  return context;
}

async function setup() {
  const ctx = load();
  const m = new ctx.BoardModel(new ctx.StorageService(new ctx.LocalAsyncAdapter()));
  await m.init();
  m.screen = "board"; m.currentBoardId = m.workspace.boards[0].id;
  m.board.columns = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "state", label: "State", type: "status", options: ["Open", "Done"] }, { key: "memo", label: "Memo", type: "text" }];
  m.board.records = [{ id: "r1", serial: "One", state: "Open", memo: "alpha" }, { id: "r2", serial: "Two", state: "Done", memo: "beta" }, { id: "r3", serial: "Three", state: "Done", memo: "" }];
  const view = new ctx.AppView({ innerHTML: "" });
  const qf = new ctx.QuickFilters({ model: m, view, update() {}, root: null });
  qf.result = { sig: "x", source: "local", total: 3, facets: {}, today: null };
  return { ctx, m, view, qf };
}
const panelOf = (qf) => qf.html();

describe("Quick filters layout", () => {
  test("header: title, Showing all of / X of Y, the Show control (not a column), Clear all, saved-view action; All columns; steps; footer", async () => {
    const { ctx, m, qf } = await setup();
    let html = panelOf(qf);
    assert.match(html, /<strong>Quick filters<\/strong><small class="quick-filter-count"[^>]*>Showing all of 3 records<\/small>/);
    assert.match(html, /<div class="quick-show quick-col-show" role="radiogroup" aria-label="Show">/);
    assert.ok(!/class="quick-col[ "][^>]*data-key=""/.test(html), "no Show column");
    for (const k of [...html.matchAll(/<section class="quick-col" data-key="([^"]*)"/g)].map((x) => x[1])) assert.ok(k, "every column has a real key");
    assert.match(html, /data-action="qf-clear-all" disabled/, "nothing to clear yet");
    assert.match(html, /<div class="quick-section-head"><strong>All columns<\/strong><button type="button" class="link-button" data-action="qf-columns"/);
    assert.equal([...html.matchAll(/data-action="qf-step"/g)].length, 2);
    assert.match(html, /<div class="quick-filter-foot"><button type="button" class="link-button quick-switch" data-action="view-filter">Switch to advanced filters<\/button><\/div>/);
    ctx.FilterValues.setSelection(m, "state", ["Done"]);
    html = panelOf(qf);
    assert.match(html, /Showing 2 of 3 records/);
    assert.doesNotMatch(html, /data-action="qf-clear-all" disabled/);
    // The saved-view action: on a view this person may change; disabled until there is something to save.
    Object.defineProperty(m, "activeView", { value: { id: "v1", name: "View" }, configurable: true }); m.canManageView = () => true; // own properties over the model's getters
    Object.defineProperty(m, "viewChanged", { value: false, configurable: true });
    assert.match(panelOf(qf), /data-action="save-active-view" disabled/);
    Object.defineProperty(m, "viewChanged", { value: true, configurable: true });
    assert.doesNotMatch(panelOf(qf), /data-action="save-active-view" disabled/);
  });

  test("values: colour dots for labels, neutral dots otherwise, the full text as tooltip; a failed column says Couldn't load · Try again", async () => {
    const { qf, m } = await setup();
    qf.result = { sig: "x", source: "server", total: 3, facets: { state: { values: [{ value: "Done", count: 2 }], more: false }, memo: { failed: true, reason: "timeout", values: [], more: false } }, today: null };
    const state = qf.columnHtml(m.board.columns.find((c) => c.key === "state"), true), memo = qf.columnHtml(m.board.columns.find((c) => c.key === "memo"), true);
    assert.match(state, /<span class="quick-dot" data-tone="[a-z]+" aria-hidden="true"><\/span><span class="quick-text">Done<\/span>/);
    assert.match(state, /title="Done"/);
    assert.match(state, /<span class="quick-dot is-neutral" aria-hidden="true"><\/span><span class="quick-blank">Blank<\/span>/);
    assert.match(memo, /Couldn't load · <button type="button" class="link-button" data-action="qf-retry-col" data-key="memo">Try again<\/button>/);
  });

  test("placement: inside the viewport at 1536×730 and full width minus margins at 390×800", async () => {
    const { ctx, qf } = await setup();
    const g = ctx.BoardModel.constructor("return this")();
    const panel = { offsetWidth: 860, offsetHeight: 560, style: {} };
    qf.anchor = () => ({ getBoundingClientRect: () => ({ left: 1400, bottom: 160 }) });
    Object.assign(g, { innerWidth: 1536, innerHeight: 730 });
    qf.place(panel);
    assert.equal(panel.style.left, `${1536 - 860 - 12}px`, "shifted left to stay on screen");
    assert.ok(parseFloat(panel.style.top) + 560 <= 730 - 12, `bottom inside: top ${panel.style.top}`);
    Object.assign(g, { innerWidth: 390, innerHeight: 800 });
    const narrow = { offsetWidth: 366, offsetHeight: 500, style: {} };
    qf.anchor = () => ({ getBoundingClientRect: () => ({ left: 200, bottom: 120 }) });
    qf.place(narrow);
    assert.deepEqual([narrow.style.left, narrow.style.right, narrow.style.width], ["12px", "12px", "auto"]);
    assert.ok(parseFloat(narrow.style.top) + 500 <= 800 - 12);
    const css = read("jarc-theme.css");
    assert.match(css, /\.toolbar-menu-popover\.quick-filter-panel \{ width: min\(860px, calc\(100vw - 24px\)\); max-width: calc\(100vw - 24px\); max-height: min\(560px, calc\(100vh - 24px\)\)/);
    assert.match(css, /\.quick-filter-panel \.quick-col \{ flex: 0 0 156px; width: 156px;/);
    assert.match(css, /\.quick-filter-panel \.quick-values \{ flex: 0 1 auto; max-height: 216px;/);
  });

  test("while the board is still loading the header says Loading records…, never \"all of 0\" (Quick and Advanced)", async () => {
    const { m, qf, view } = await setup();
    m.board.records = [];
    m.boardLoadState = () => ({ state: "loading" });
    qf.result = { sig: "x", source: "pending", total: null, facets: {}, today: null };
    const quick = qf.html();
    assert.match(quick, /<small class="quick-filter-count"[^>]*>Loading records…<\/small>/);
    assert.doesNotMatch(quick, /of 0 records/);
    let advanced = ""; view.overlay = (h) => { advanced = h; }; view.placeFilterPanel = () => {};
    view.showViewFilter(m, { op: "and", rules: [] });
    assert.match(advanced, /<small class="quick-filter-count" role="status">Loading records…<\/small>/);
    // Loaded: the real count again.
    m.boardLoadState = () => ({ state: "full" });
    assert.match(qf.html(), /Showing all of 0 records|Showing all of/);
  });
});

describe("Advanced filters layout", () => {
  const render = async (draft, extra = {}) => {
    const { view, m } = await setup();
    Object.assign(m, extra);
    let html = ""; view.overlay = (h) => { html = h; }; view.placeFilterPanel = () => {};
    view.showViewFilter(m, draft);
    return html;
  };
  test("header with Showing; rows Where / And|Or, Column, Condition, Value; New filter / New group; footer switch link", async () => {
    const html = await render({ op: "and", rules: [{ key: "state", cmp: "in", values: ["Done"] }, { key: "memo", cmp: "contains", values: ["a"] }], groups: [{ op: "or", rules: [{ key: "memo", cmp: "empty" }, { key: "serial", cmp: "contains", values: ["T"] }] }] });
    assert.match(html, /<strong>Advanced filters<\/strong><small class="quick-filter-count" role="status">Showing all of 3 records<\/small>/);
    assert.match(html, /data-action="view-filter-clear"/);
    assert.match(html, /<div class="view-filter-rule" data-path="r" data-index="0"><span class="view-filter-join">Where<\/span><select name="key"/);
    assert.match(html, /<div class="view-filter-rule" data-path="r" data-index="1"><span class="view-filter-join"><span class="join-and">And<\/span><span class="join-or">Or<\/span><\/span>/);
    assert.match(html, /class="field view-filter-match">Records must match<select name="op"/, "the all / any choice is where readFilterDraft reads it");
    assert.match(html, /class="view-filter-node view-filter-group" data-path="r.0"/);
    assert.match(html, /data-action="view-filter-add" data-path="r"[^>]*><svg[\s\S]*?<\/svg> New filter<\/button>|data-action="view-filter-add" data-path="r"[^>]*>[^<]*New filter/);
    assert.match(html, /New group<\/button>/);
    assert.match(html, /<button type="button" class="link-button quick-switch" data-action="view-filter-quick" >Switch to quick filters<\/button><\/div>/);
    assert.match(html, /data-action="close-overlay">Cancel<\/button><button class="button primary" type="submit">Apply<\/button>/);
  });
  test("conditions joined by any of these (more than one) can't switch to quick filters: the link is disabled with the reason", async () => {
    const html = await render({ op: "or", rules: [{ key: "state", cmp: "in", values: ["Done"] }, { key: "memo", cmp: "empty" }] });
    assert.match(html, /data-action="view-filter-quick" disabled title="Conditions joined by “any of these” can only be edited here">Switch to quick filters/);
  });
});
