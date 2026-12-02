// Advanced filters → the Value control suits the column and the comparison (FilterValuePicker.js): no generic multi-line text
// box; list conditions get a value list (chips, exact values kept in a hidden input), "contains" keeps one typed line, Blank /
// Not blank have no control. No browser: the real AppView.js / FilterValuePicker.js / adapters in Node, markup read as strings.
// The interaction (server suggestions on a large board, chips, keyboard, viewport) is in filter-value-picker-ui.test.js.
// Synthetic data only.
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
  for (const file of ["ColumnTypes.js", "IconLibrary.js", "FilterValuePicker.js", "AppView.js", "ResourceApiAdapter.js", "StorageService.js", "FilterValues.js", "BoardModel.js"]) vm.runInContext(read(file), context, { filename: file });
  vm.runInContext("globalThis.FilterValuePicker = FilterValuePicker;", context);
  return context;
}
const COLUMNS = [
  { key: "serial", label: "Name", type: "text", required: true }, { key: "state", label: "State", type: "status", options: ["Open", "Done"] },
  { key: "who", label: "Owner", type: "owner" }, { key: "due", label: "Due", type: "date" }, { key: "qty", label: "Qty", type: "number" },
  { key: "done", label: "Done", type: "checkbox" }, { key: "kind", label: "Kind", type: "dropdown", options: ["A", "B"] }, { key: "mail", label: "Mail", type: "email" }
];
async function setup() {
  const ctx = load();
  const m = new ctx.BoardModel(new ctx.StorageService(new ctx.LocalAsyncAdapter()));
  await m.init();
  m.screen = "board"; m.currentBoardId = m.workspace.boards[0].id;
  m.board.columns = COLUMNS.map((c) => ({ ...c }));
  const view = new ctx.AppView({ innerHTML: "" });
  let html = ""; view.overlay = (h) => { html = h; }; view.placeFilterPanel = () => {};
  return { ctx, m, view, render: (rules) => { view.showViewFilter(m, { op: "and", rules }); return html; } };
}
// The markup of the one condition's Value cell.
const valueCell = (html) => (html.match(/<span class="view-filter-value">([\s\S]*?)<\/span><button type="button" class="icon-button" data-action="view-filter-remove"/) || [])[1];
const hidden = (cell) => { const m = cell.match(/name="values-json" value="([^"]*)"/); return m ? JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")) : null; };

describe("Advanced filters: the Value control for each column type and comparison", () => {
  test("no generic multi-line text box for any column and comparison the editor offers", async () => {
    const { ctx, render } = await setup();
    for (const c of COLUMNS) for (const cmp of ctx.AppView.filterCmpsFor(c.type)) {
      const html = render([{ key: c.key, cmp, values: [] }]);
      assert.doesNotMatch(html, /<textarea|One value per line/, `${c.type} ${cmp}`);
    }
  });

  test("Name → is: a searchable value list from the board's values; saved values kept exactly (spaces) as chips", async () => {
    const { render } = await setup();
    const cell = valueCell(render([{ key: "serial", cmp: "in", values: ["  Spaced  value  ", "Ghost not on board"] }]));
    assert.match(cell, /class="fvp" data-fvp="values" data-key="serial" data-cmp="in"/);
    assert.match(cell, /role="combobox"/); assert.match(cell, /role="listbox" aria-multiselectable="true"/);
    assert.deepEqual(hidden(cell), ["  Spaced  value  ", "Ghost not on board"], "exact values, nothing trimmed or dropped");
    for (const cmp of ["notIn", "anyToken", "noToken"]) assert.match(valueCell(render([{ key: "serial", cmp, values: ["x"] }])), /data-fvp="values"/, cmp);
    assert.match(valueCell(render([{ key: "mail", cmp: "in", values: [] }])), /data-fvp="values"/, "text-like columns too");
  });

  test("status / dropdown: their labels; People: the directory; group: the board's groups", async () => {
    const { render } = await setup();
    assert.match(valueCell(render([{ key: "state", cmp: "in", values: ["Open"] }])), /data-fvp="options"/);
    assert.match(valueCell(render([{ key: "kind", cmp: "anyToken", values: [] }])), /data-fvp="options"/);
    const people = valueCell(render([{ key: "who", cmp: "in", values: ["@me"] }]));
    assert.match(people, /data-fvp="people"/); assert.deepEqual(hidden(people), ["@me"]);
  });

  test("dates, numbers and typed comparisons keep their own inputs; Blank / Not blank / checkbox have none", async () => {
    const { render } = await setup();
    assert.match(valueCell(render([{ key: "due", cmp: "datePreset", values: ["thisWeek"] }])), /<select name="preset"/);
    assert.match(valueCell(render([{ key: "due", cmp: "in", values: ["2026-01-02"] }])), /type="date"/);
    assert.match(valueCell(render([{ key: "due", cmp: "dateRange", values: ["2026-01-01", "2026-01-31"] }])), /name="from" type="date"[\s\S]*name="to" type="date"/);
    assert.match(valueCell(render([{ key: "qty", cmp: "gt", values: ["3"] }])), /type="number"/);
    for (const cmp of ["contains", "notContains", "startsWith", "endsWith", "equalsText"]) {
      const cell = valueCell(render([{ key: "serial", cmp, values: ["abc"] }]));
      assert.match(cell, /<input name="value" type="text"/, cmp); assert.doesNotMatch(cell, /data-fvp/, `${cmp} is typed, not a list`);
    }
    // A saved "contains" with several texts (older editor) keeps every one as a chip.
    assert.deepEqual(hidden(valueCell(render([{ key: "serial", cmp: "contains", values: ["a", "b"] }]))), ["a", "b"]);
    for (const [key, cmp] of [["serial", "empty"], ["serial", "notEmpty"], ["done", "checked"], ["done", "unchecked"]]) assert.equal(valueCell(render([{ key, cmp }])), "", `${key} ${cmp}: no control`);
  });

  test("values are escaped in the markup (never markup themselves)", async () => {
    const { render } = await setup();
    const evil = `"><img src=x onerror="window.__xss=1"><script>x</script>`;
    const html = render([{ key: "serial", cmp: "in", values: [evil] }]);
    assert.doesNotMatch(html, /<img|<script/);
    assert.deepEqual(hidden(valueCell(html)), [evil]);
  });

  test("sourceFor: which suggestions each column type gets", async () => {
    const { ctx } = await setup();
    const P = ctx.FilterValuePicker;
    assert.equal(P.sourceFor({ type: "text" }, "in"), "values");
    assert.equal(P.sourceFor({ type: "status" }, "notIn"), "options");
    assert.equal(P.sourceFor({ type: "owner" }, "anyToken"), "people");
    assert.equal(P.sourceFor({ type: "group" }, "in"), "group");
    assert.equal(P.sourceFor({ type: "text" }, "contains"), null);
    assert.equal(P.sourceFor({ type: "number" }, "gt"), null);
    assert.deepEqual([...P.parse('["a"," b ",3,null]')], ["a", " b "]); assert.deepEqual([...P.parse("not json")], []);
  });
});

describe("value requests can be cancelled (an obsolete search is never sent or used)", () => {
  test("facets with an aborted signal: no request, an AbortError", async () => {
    const ctx = load();
    let calls = 0;
    const adapter = new ctx.ResourceApiAdapter({ baseUrl: "http://jarc.invalid/api/v1", fetch: async () => { calls += 1; throw new Error("not expected"); }, timeoutMs: 1000 });
    adapter.boards.set("b1", { id: "b1", groups: [], columns: [] });
    const c = new AbortController(); c.abort();
    await assert.rejects(adapter.facets("b1", { keys: ["serial"], search: "x", limit: 50, signal: c.signal }), (e) => e.name === "AbortError");
    assert.equal(calls, 0);
  });
  test("a request in flight is aborted when its signal is: AbortError, not an offline / time-out error", async () => {
    const ctx = load();
    const adapter = new ctx.ApiAdapter({ baseUrl: "http://jarc.invalid/api/v1", timeoutMs: 5000, fetch: (url, init) => new Promise((resolve, reject) => { init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))); }) });
    const c = new AbortController();
    const pending = adapter.request("GET", "/boards/b1/records/facets?keys=serial", undefined, { background: true, signal: c.signal });
    c.abort();
    await assert.rejects(pending, (e) => e.name === "AbortError");
  });
});
