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

  test("date \"is not\" (a saved or older condition) gets the date control and date checks, as \"is\" does", async () => {
    const { ctx, render } = await setup();
    assert.match(valueCell(render([{ key: "due", cmp: "notIn", values: ["2026-01-02"] }])), /name="value" type="date" value="2026-01-02"/);
    assert.match(valueCell(render([{ key: "due", cmp: "notIn", values: [] }])), /type="date"/);
    const several = valueCell(render([{ key: "due", cmp: "notIn", values: ["2026-01-02", "2026-02-03"] }]));
    assert.match(several, /data-fvp="date"/, "several saved dates stay as chips (none dropped)");
    assert.deepEqual(hidden(several), ["2026-01-02", "2026-02-03"]);
    assert.match(valueCell(render([{ key: "due", cmp: "in", values: [""] }])), /data-fvp="date"/, "a saved \"is (empty)\" keeps its chip");
    const commit = (text) => { const self = { source: "date", values: [], input: { value: text }, text() { return this.input.value; }, has: () => false, save() {}, drawChips() {} }; return ctx.FilterValuePicker.prototype.commitTyped.call(self); };
    assert.equal(commit("2026-02-30").ok, false, "not a real date");
    assert.equal(commit("next week").ok, false);
    assert.equal(commit("2026-02-28").ok, true);
    assert.deepEqual({ ...commit("   ") }, { ok: false, error: "Only spaces typed: clear the box or enter a value." });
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

  test("People: a value that isn't a user ID shows as it is; an unknown user ID never shows its raw ID", async () => {
    const { ctx } = await setup();
    const label = (v) => ctx.FilterValuePicker.prototype.label.call({ source: "people", model: { people: new Map([["user:0123456789abcdef01234567", { displayName: "Pat" }]]), peopleLoaded: true } }, v);
    assert.equal(label("Legacy Name"), "Legacy Name");
    assert.equal(label("user:0123456789abcdef01234567"), "Pat");
    assert.equal(label("user:ffffffffffffffffffffffff"), "Unknown person");
    assert.equal(label("@me"), "Me (whoever is viewing)");
  });

  test("cache: answers go on that board's live changes, everything on access changes, other boards' on mount", async () => {
    const { ctx } = await setup();
    const P = ctx.FilterValuePicker, put = (k, boardId) => P.cache.set(k, { at: Date.now(), boardId, facet: { values: [], more: false } });
    put("a", "b1"); put("b", "b2");
    P.forgetChanges([{ action: "record.updated", boardId: "b1" }]);
    assert.deepEqual([...P.cache.keys()], ["b"]);
    put("a", "b1"); P.forgetChanges([{ action: "member.removed", workspaceId: "w1" }]);
    assert.equal(P.cache.size, 0, "a membership change forgets everything");
    put("a", "b1"); put("b", "b2"); P.forgetChanges([{ action: "board.moved", boardId: "b1" }]);
    assert.equal(P.cache.size, 0, "a moved board may change who can read it");
    put("a", "b1"); put("b", "b2"); P.mountAll(null, { board: { id: "b2" } });
    assert.deepEqual([...P.cache.keys()], ["b"], "another board's answers are let go");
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
  test("an aborted search takes no budget token and gives up its place in line at once", async () => {
    const ctx = load();
    let release; const calls = [];
    const adapter = new ctx.ResourceApiAdapter({ baseUrl: "http://jarc.invalid/api/v1", fetch: async () => { throw new Error("unused"); }, timeoutMs: 1000 });
    adapter.boards.set("b1", { id: "b1", groups: [], columns: [] });
    adapter.background = (p) => { calls.push(p); return new Promise((r) => { release = () => r({ total: 0, facets: {} }); }); };
    const first = adapter.facets("b1", { keys: ["serial"] });                                  // holds the one facets slot
    const c = new AbortController();
    const waiting = adapter.facets("b1", { keys: ["serial"], search: "x", signal: c.signal }); // waits in line
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(adapter.inFlight.facets.line.length, 1);
    c.abort();
    await assert.rejects(waiting, (e) => e.name === "AbortError");
    assert.equal(adapter.inFlight.facets.line.length, 0, "left the line");
    release(); await first;
    assert.equal(calls.length, 1, "the aborted search was never sent");
    assert.equal(adapter.budgetTimes.facets.length, 1, "and took no budget token");
    assert.equal(adapter.inFlight.facets.n, 0, "the slot is free");
  });
  test("a search already sent keeps the one facets slot until its answer settles, even when aborted", async () => {
    const ctx = load();
    const pending = []; const calls = [];
    const adapter = new ctx.ResourceApiAdapter({ baseUrl: "http://jarc.invalid/api/v1", fetch: async () => { throw new Error("unused"); }, timeoutMs: 1000 });
    adapter.boards.set("b1", { id: "b1", groups: [], columns: [] });
    adapter.background = (p) => { calls.push(p); return new Promise((r) => pending.push(() => r({ total: 0, facets: {} }))); };
    const c = new AbortController();
    const first = adapter.facets("b1", { keys: ["serial"], search: "a", signal: c.signal });
    await new Promise((r) => setTimeout(r, 5));
    c.abort();
    const second = adapter.facets("b1", { keys: ["serial"], search: "ab" });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls.length, 1, "the second waits: the server may still be running the first");
    assert.equal(adapter.inFlight.facets.n, 1);
    pending.shift()(); await first;
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(calls.length, 2, "sent once the first settled");
    pending.shift()(); await second;
    assert.equal(adapter.inFlight.facets.n, 0);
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
