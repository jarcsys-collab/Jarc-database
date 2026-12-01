// T0 toolbar fixes, on the real browser model and markup in Node (no browser, synthetic data only):
//   - a column-header filter is kept with a saved view: it marks the view changed, "Save to this view" stores it as one
//     flat text setting the server accepts, and opening the view again restores it; views without one open as before;
//   - rollback safety: the release before T0 (ROLLBACK_REF, read from git) opens a view saved by T0 exactly as it opened it
//     before (it ignores the setting) and keeps the setting when it saves the view, so this release finds it again;
//   - the toolbar Sort button shows the number of sort levels (never a record count) and loses it when the sort is cleared;
//   - "Filter conditions…" is a plain button, not a menu item outside a menu.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");
const { execFileSync } = require("child_process");
const { loadBrowser, memoryStorage } = require("./support/browser-model");
const { viewState } = require("../src/domain/board-schema");

const ROLLBACK_REF = process.env.JARC_ROLLBACK_REF || "fc9c58a"; // production before T0
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const ASSETS = path.join(REPO_ROOT, "site", "assets");
const MODEL_FILES = ["ResourceApiAdapter.js", "StorageService.js", "BoardModel.js"];

// The rollback release's browser model, loaded the way support/browser-model.js loads this one.
function rollbackSources() {
  try { return Object.fromEntries(MODEL_FILES.map((f) => [f, execFileSync("git", ["show", `${ROLLBACK_REF}:site/assets/${f}`], { cwd: REPO_ROOT, maxBuffer: 64 * 1024 * 1024 }).toString("utf8")])); }
  catch { return null; }
}
function loadModelFrom(sources) {
  const window = { location: { search: "" }, localStorage: memoryStorage(), sessionStorage: memoryStorage(), dispatchEvent() {}, addEventListener() {} };
  const context = vm.createContext({ window, console, URLSearchParams, AbortController, setTimeout, clearTimeout, structuredClone, crypto: globalThis.crypto, CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } } });
  for (const file of MODEL_FILES) vm.runInContext(sources[file], context, { filename: `${ROLLBACK_REF}/${file}` });
  return window;
}
async function boardModel(window) {
  const m = new window.BoardModel(new window.StorageService(new window.LocalAsyncAdapter()));
  await m.init();
  m.screen = "board"; m.currentBoardId = m.workspace.boards[0].id;
  m.board.records = ["Done", "Done", "Working on it", "Stuck", ""].map((status, i) => ({ id: `r${i}`, serial: `JOB-${100 + i}`, status, notes: i % 2 ? "north site" : "south site", owner: "AR" }));
  return m;
}
const plain = (v) => JSON.parse(JSON.stringify(v));
const stateOf = (window, view) => plain(window.ResourceApiAdapter.viewState(view));
// What the server stores for a view's state (domain/board-schema.js), and the view the browser builds back from it.
const stored = (window, view) => viewState(stateOf(window, view), 0);
const reloaded = (state, view) => ({ ...plain(state), id: view.id, name: view.name });

// T1 (one filter model): the column header's Filter… now writes a condition into the board's one filter (`filter`), so
// "Save to this view" stores it with the view's other conditions. A view saved by T0 (the flat `columnFilter` text setting)
// still opens with the same records: the setting is read as a rule, and is kept, unchanged, until the view is saved again.
const colFilter = (m, f) => m.setColumnRule(f.key, m.constructor.ruleFromColumnFilter(f));
describe("T0 → T1: column-header filters are saved with views", () => {
  test("setting one marks the view changed; Save keeps it (in filter); reopening the view (or a reload) restores it", async () => {
    const { window } = loadBrowser();
    const m = await boardModel(window);
    const view = m.createView("Done work");
    assert.equal(m.viewChanged, false);
    assert.equal(colFilter(m, { key: "status", op: "in", value: ["Done"] }), "");
    assert.equal(m.viewChanged, true, "Save to this view is offered");
    assert.equal(m.isColumnFiltered("status"), true, "the header shows the column as filtered");
    assert.equal(m.visibleRows.length, 2);
    assert.equal(m.saveActiveView(), true);
    assert.equal(m.viewChanged, false);
    assert.equal("columnFilter" in view, false, "no separate setting any more");
    const state = stored(window, view);
    assert.deepEqual(state.filter, { op: "and", rules: [{ key: "status", cmp: "in", values: ["Done"] }] }, "the server accepts and keeps it");
    m.openMainTable();
    assert.equal(m.viewFilter, null, "Main Table has no column filter");
    assert.equal(m.visibleRows.length, 5);
    m.applyView(view.id);
    assert.equal(m.visibleRows.length, 2);
    assert.equal(m.viewChanged, false);
    // A reload: the board comes back from the server as { ...state, id, name }.
    const fresh = await boardModel(loadBrowser().window);
    fresh.board.savedViews = [reloaded(state, view)];
    fresh.applyView(view.id);
    assert.equal(fresh.visibleRows.length, 2);
    assert.equal(fresh.viewChanged, false);
    // Changing it or clearing it marks the view changed again; saving a cleared filter removes the conditions.
    colFilter(fresh, { key: "notes", op: "contains", value: "north" });
    assert.equal(fresh.viewChanged, true);
    fresh.setColumnRule("status", null); fresh.setColumnRule("notes", null);
    assert.equal(fresh.viewFilter, null);
    assert.equal(fresh.viewChanged, true);
    fresh.saveActiveView();
    assert.equal("filter" in fresh.activeView, false);
    assert.equal("filter" in stored(window, fresh.activeView), false);
    assert.equal(fresh.viewChanged, false);
  });

  test("every T0 column-filter operator opens with the same records as T0 showed; saved again it round-trips; duplicates keep it; a deleted column's condition drops out", async () => {
    const { window } = loadBrowser();
    const m = await boardModel(window);
    m.board.records[0].received = "2026-11-01"; m.board.records[2].received = "2026-11-02"; m.board.records[3].received = "2026-11-05";
    const view = m.createView("Ops");
    for (const f of [{ key: "status", op: "in", value: ["Done", "Stuck"] }, { key: "notes", op: "contains", value: "north" }, { key: "notes", op: "equals", value: "south site" }, { key: "received", op: "on", value: "2026-11-02" }, { key: "received", op: "before", value: "2026-11-02" }, { key: "received", op: "after", value: "2026-11-02" }, { key: "notes", op: "empty", value: "" }, { key: "notes", op: "not-empty", value: "" }]) {
      // What T0 showed: its own column filter (still supported as a live setting).
      m.openMainTable(); m.columnFilter = f; const t0 = plain(m.visibleRows.map((r) => r.id)); m.columnFilter = null;
      // A view T0 saved: the flat text setting.
      view.columnFilter = window.BoardModel.columnFilterText(f); delete view.filter;
      m.applyView(view.id);
      assert.deepEqual(plain(m.columnFilter), plain(f), `${f.op}: kept as its own setting (owner decision: production matching on each path)`); assert.equal(m.viewFilter, null);
      assert.deepEqual(plain(m.visibleRows.map((r) => r.id)), t0, `${f.op}: the same records as T0`);
      assert.equal(m.viewChanged, false, `${f.op}: not shown as changed`);
      assert.equal(view.columnFilter, window.BoardModel.columnFilterText(f), `${f.op}: kept as stored until saved`);
      m.saveActiveView(); m.applyView(view.id);
      assert.equal(view.columnFilter, window.BoardModel.columnFilterText(f), `${f.op}: saved again as it was`); assert.equal(stored(window, view).filter ?? null, null);
      assert.deepEqual(plain(m.visibleRows.map((r) => r.id)), t0, `${f.op}: the same records after saving`);
    }
    const copy = m.duplicateView(view.id);
    assert.deepEqual(plain(m.columnFilter), { key: "notes", op: "not-empty", value: "" }, "a duplicate opens with it");
    assert.equal(m.activeView, copy);
    m.board.columns = m.board.columns.filter((c) => c.key !== "notes");
    assert.equal(m.viewChanged, false, "a condition on a deleted column is neither applied nor a change");
    assert.equal(m.visibleRows.length, 5);
  });

  test("views without one (all existing views) open exactly as before; malformed settings are ignored", async () => {
    const { window } = loadBrowser();
    const m = await boardModel(window);
    m.board.savedViews = [{ id: 1, name: "Legacy", status: "Done", sortKey: "serial", sortDirection: "asc", view: "table", hiddenColumns: ["notes"] }];
    m.columnFilter = { key: "notes", op: "contains", value: "x" };
    m.applyView(1);
    assert.equal(m.columnFilter, null);
    assert.equal(m.viewChanged, false);
    assert.deepEqual(plain(m.visibleRows.map((r) => r.serial)), ["JOB-100", "JOB-101"]);
    assert.equal("columnFilter" in m.viewSnapshot(), false);
    assert.deepEqual(plain(m.viewFilter), { op: "and", rules: [{ key: "status", cmp: "in", values: ["Done"] }] }, "the status setting is read as a rule");
    assert.equal(m.board.savedViews[0].status, "Done", "and kept, unchanged, in the stored view");
    for (const bad of ["{", "null", '"text"', JSON.stringify({ key: "status", op: "regex", value: "x" }), JSON.stringify({ key: "status", op: "in", value: [{ $gt: "" }] }), JSON.stringify({ key: "", op: "empty", value: "" }), 42]) {
      m.board.savedViews = [{ id: 2, name: "Bad", view: "table", columnFilter: bad }];
      m.applyView(2);
      assert.equal(m.columnFilter, null, String(bad));
      assert.equal(m.viewFilter, null, String(bad));
      assert.equal(m.visibleRows.length, 5);
    }
  });

  test("a column filter beyond the server's limits (100 values) is refused before it is applied", async () => {
    const { window } = loadBrowser();
    const m = await boardModel(window);
    const many = Array.from({ length: 101 }, (_, i) => `Label ${i}`);
    assert.match(colFilter(m, { key: "status", op: "in", value: many }), /at most 100 values/);
    assert.ok(!m.viewFilter, "nothing applied");
    assert.equal(colFilter(m, { key: "status", op: "in", value: many.slice(0, 100) }), "");
    const src = fs.readFileSync(path.join(ASSETS, "AppController.js"), "utf8");
    assert.match(src, /error=this\.model\.setColumnRule\(key,rule\)/, "the column-filter dialog writes the one filter");
  });

  test("a filter too long for the server (6,000 characters) is refused before it is applied", async () => {
    const { window } = loadBrowser();
    const m = await boardModel(window);
    const many = Array.from({ length: 80 }, (_, i) => `A long status label number ${i} `.padEnd(80, "x"));
    assert.ok(JSON.stringify({ op: "and", rules: [{ key: "status", cmp: "in", values: many }] }).length > window.BoardModel.FILTER_LIMITS.text);
    assert.match(colFilter(m, { key: "status", op: "in", value: many }), /too long/, "the server's limit the browser mirrors");
    assert.ok(!m.viewFilter, "nothing applied");
    assert.equal(window.BoardModel.FILTER_LIMITS.text, require("../src/domain/record-filter").MAX.text, "the same limit as the server");
    assert.equal(colFilter(m, { key: "status", op: "in", value: many.slice(0, 40) }), "", "a shorter list still applies");
  });

  test("I4: the browser refuses exactly the filters the list, count and facets validators refuse for their length", () => {
    const { window } = loadBrowser();
    const validate = require("../src/validation/resources");
    const labels = Array.from({ length: 100 }, (_, i) => `Supplier category label ${i}`);
    const board = { _id: "b", columns: [{ key: "serial", type: "text" }, { key: "owner", type: "owner", multiple: true }, { key: "state", type: "dropdown", options: labels, multiple: true }], groups: [] };
    for (const n of [40, 100]) {
      const people = Array.from({ length: n }, (_, i) => `user:${(i + 1).toString(16).padStart(24, "0")}`);
      const filter = { op: "and", rules: [{ key: "owner", cmp: "in", values: people }, { key: "state", cmp: "in", values: labels }] };
      const browser = window.BoardModel.filterLimitError(filter);
      for (const fn of ["recordListQuery", "recordCountQuery", "recordFacetQuery"]) {
        let server = "";
        try { validate[fn]({ filter: JSON.stringify(filter), ...(fn === "recordFacetQuery" ? { keys: "state" } : {}), ...(fn === "recordListQuery" ? { orderBy: JSON.stringify([{ key: "position", dir: "asc" }]) } : {}) }, board); }
        catch (e) { server = e.message; }
        assert.equal(Boolean(browser), Boolean(server), `${fn}, ${n} people: browser "${browser}" vs server "${server}"`);
      }
      if (n === 100) assert.match(browser, /too long/, "the probe's filter (6,188 characters) is now refused in the browser too");
    }
  });

  const sources = rollbackSources();
  test(`rollback: ${ROLLBACK_REF} opens a view saved by T1 with the same records, and keeps its conditions when it saves it`, { skip: sources ? false : `git can't read ${ROLLBACK_REF}` }, async () => {
    const now = loadBrowser().window;
    const m = await boardModel(now);
    const view = m.createView("Done work");
    m.setQuickStatus("Done"); colFilter(m, { key: "notes", op: "contains", value: "south" });
    assert.deepEqual(plain(m.visibleRows.map((r) => r.serial)), ["JOB-100"]);
    m.saveActiveView();
    const state = stored(now, view);
    const oldWindow = loadModelFrom(sources);
    assert.equal(typeof oldWindow.BoardModel.columnFilterText, "undefined", "really the release before T0");
    const old = await boardModel(oldWindow);
    old.board.savedViews = [reloaded(state, view)];
    old.applyView(view.id);
    assert.deepEqual(plain(old.visibleRows.map((r) => r.serial)), ["JOB-100"], "the older release shows the same records (it reads `filter`)");
    assert.equal(old.viewChanged, false, "the view isn't shown as changed");
    // Saving there (a sort change) keeps the conditions, and the server still accepts the state.
    old.sortKey = "serial"; old.sortDirection = "asc";
    assert.equal(old.viewChanged, true);
    old.saveActiveView();
    const again = stored(oldWindow, old.activeView);
    assert.deepEqual(again.filter, state.filter);
    assert.equal(again.sortKey, "serial");
    // Back on this release: the same.
    const back = await boardModel(loadBrowser().window);
    back.board.savedViews = [reloaded(again, view)];
    back.applyView(view.id);
    assert.deepEqual(plain(back.visibleRows.map((r) => r.serial)), ["JOB-100"]);
    assert.equal(back.viewChanged, false);
  });
});

// The real AppView markup for the board screen, as the page renders it (mobile-layout.test.js does the same).
function markup(m) {
  const document = { documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: () => null };
  const context = vm.createContext({ window: {}, document, console, Intl, Date, URL, URLSearchParams, encodeURIComponent, decodeURIComponent, setTimeout: () => 0, clearTimeout() {} });
  for (const file of ["AppView.js", "IconLibrary.js", "Appearance.js", "BoardGroups.js", "CommentsPanel.js"]) vm.runInContext(fs.readFileSync(path.join(ASSETS, file), "utf8"), context);
  const root = { innerHTML: "" };
  new context.window.AppView(root).render(m);
  return root.innerHTML;
}
const sortButton = (html) => html.match(/<button[^>]*data-action="sort"[^>]*>[\s\S]*?<\/button>/)?.[0] || "";

describe("T0: toolbar state", () => {
  test("Sort shows the number of sort levels while a sort is on, and nothing once it is cleared", async () => {
    const m = await boardModel(loadBrowser().window);
    let button = sortButton(markup(m));
    assert.ok(button, "the Sort button is there");
    // T3: the Sort button always has a name (aria-label "Sort"): its label can collapse to an icon on narrow screens.
    assert.doesNotMatch(button, /tool-count|class="[^"]*\bactive\b|aria-label="Sort, /, "no sort: no badge");
    assert.match(button, /aria-label="Sort"/);
    m.sortKey = "serial"; m.sortDirection = "asc"; m.manualSort = false;
    button = sortButton(markup(m));
    assert.match(button, /class="tool-button sort-button active"/);
    assert.match(button, /aria-label="Sort, 1 active"/);
    assert.match(button, /<small class="tool-count" aria-hidden="true">1<\/small>/);
    m.viewOrderBy = [{ key: "status", dir: "asc" }, { key: "serial", dir: "desc" }];
    button = sortButton(markup(m));
    assert.match(button, /aria-label="Sort, 2 active"/);
    assert.match(button, />2<\/small>/, "the number of levels, never a record count");
    m.viewOrderBy = null; m.sortKey = ""; m.manualSort = true;
    button = sortButton(markup(m));
    assert.doesNotMatch(button, /tool-count|active/, "cleared");
  });

  test('"Filter conditions…" is a plain button that opens a dialog, not a menu item outside a menu', async () => {
    const html = markup(await boardModel(loadBrowser().window));
    const button = html.match(/<button[^>]*data-action="view-filter"[^>]*>/)?.[0];
    assert.ok(button);
    assert.doesNotMatch(button, /role=/);
    assert.match(button, /type="button"/);
    assert.match(button, /aria-haspopup="dialog"/);
  });
});
