// Advanced filters: the word between a group's rows ("Where", then And / Or) is written as TEXT from that group's own operator,
// and kept in step by JS when the group's all / any choice changes — it never depends on CSS :has(). No browser: the real
// AppView.js / BoardModel.js / FilterValues.js / QuickFilters.js in Node, markup read as strings, and a fake form for the change
// handler. Synthetic data only.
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
  m.board.records = [{ id: "r1", serial: "One", state: "Open", memo: "a" }, { id: "r2", serial: "Two", state: "Done", memo: "" }];
  const view = new ctx.AppView({ innerHTML: "" });
  let html = ""; view.overlay = (h) => { html = h; }; view.placeFilterPanel = () => {};
  return { ctx, m, view, render: (draft) => { view.showViewFilter(m, draft); return html; } };
}
// "path#index" → the connector word shown on that row, read from the markup alone.
const words = (html) => Object.fromEntries([...html.matchAll(/<div class="view-filter-rule" data-path="([^"]+)" data-index="(\d+)"><span class="view-filter-join"(?: data-join="1")?>([^<]*)<\/span>/g)].map((x) => [`${x[1]}#${x[2]}`, x[3]]));
const rule = (key, cmp = "notEmpty") => ({ key, cmp });

describe("connector words are rendered from each group's own operator", () => {
  test("top level: all of these → Where / And / And; any of these → Where / Or / Or", async () => {
    const { render } = await setup();
    assert.deepEqual(words(render({ op: "and", rules: [rule("serial"), rule("state"), rule("memo")] })), { "r#0": "Where", "r#1": "And", "r#2": "And" });
    assert.deepEqual(words(render({ op: "or", rules: [rule("serial"), rule("state"), rule("memo")] })), { "r#0": "Where", "r#1": "Or", "r#2": "Or" });
  });

  test("nested groups: each group's rows take that group's operator, not its parent's", async () => {
    const { render } = await setup();
    const html = render({ op: "and", rules: [rule("serial"), rule("state")], groups: [{ op: "or", rules: [rule("memo"), rule("serial"), rule("state")], groups: [{ op: "and", rules: [rule("memo"), rule("state")] }] }, { op: "or", rules: [rule("state"), rule("memo")] }] });
    assert.deepEqual(words(html), { "r#0": "Where", "r#1": "And", "r.0#0": "Where", "r.0#1": "Or", "r.0#2": "Or", "r.0.0#0": "Where", "r.0.0#1": "And", "r.1#0": "Where", "r.1#1": "Or" });
    assert.doesNotMatch(html, /join-and|join-or/, "no hidden alternatives for CSS to pick from");
  });

  test("a saved view's conditions and Quick → Advanced keep their operator", async () => {
    const { m, render, ctx } = await setup();
    // A saved view's stored filter (as JSON round-trips it) opened in Advanced filters.
    const saved = JSON.parse(JSON.stringify({ op: "or", rules: [{ key: "state", cmp: "in", values: ["Done"] }, { key: "memo", cmp: "empty" }] }));
    assert.deepEqual(words(render(saved)), { "r#0": "Where", "r#1": "Or" });
    // Quick filters write the board's one filter (two columns → all of these); Advanced opens with that same filter.
    ctx.FilterValues.setSelection(m, "state", ["Done"]); ctx.FilterValues.setSelection(m, "memo", [""]);
    const draft = JSON.parse(JSON.stringify(m.viewFilter));
    assert.equal(draft.op, "and");
    assert.deepEqual(Object.values(words(render(draft))), ["Where", "And"]);
  });
});

describe("the all / any change handler updates the words without :has()", () => {
  // A minimal form: nodes answer the two selectors syncFilterJoins uses (its op select, its own rows' connector labels).
  const fakeForm = (nodes) => ({ dataset: {}, listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; }, querySelectorAll: (sel) => (sel === ".view-filter-node" ? nodes : []) });
  const fakeNode = (op, count) => { const labels = Array.from({ length: count }, () => ({ textContent: "?" })); return { select: { name: "op", value: op }, labels, querySelector(sel) { return /\[name='op'\]/.test(sel) ? this.select : null; }, querySelectorAll(sel) { return /\.view-filter-join\[data-join\]/.test(sel) ? labels : []; } }; };

  test("filterJoinWord: or → Or, anything else → And", async () => {
    const { ctx } = await setup();
    assert.equal(ctx.AppView.filterJoinWord("or"), "Or"); assert.equal(ctx.AppView.filterJoinWord("and"), "And"); assert.equal(ctx.AppView.filterJoinWord(undefined), "And");
  });

  test("changing a group's all / any rewrites only that group's words; the handler is attached once per form", async () => {
    const { ctx } = await setup();
    const top = fakeNode("and", 2), group = fakeNode("or", 1), form = fakeForm([top, group]);
    ctx.AppView.watchFilterJoins(form); ctx.AppView.watchFilterJoins(form);
    assert.equal(form.dataset.joins, "1");
    top.select.value = "or";
    form.listeners.change({ target: top.select });
    assert.deepEqual(top.labels.map((l) => l.textContent), ["Or", "Or"]);
    assert.deepEqual(group.labels.map((l) => l.textContent), ["Or"], "the group keeps its own operator");
    group.select.value = "and";
    form.listeners.change({ target: group.select });
    assert.deepEqual(group.labels.map((l) => l.textContent), ["And"]);
    assert.deepEqual(top.labels.map((l) => l.textContent), ["Or", "Or"]);
    top.labels[0].textContent = "x"; form.listeners.change({ target: { name: "key" } });
    assert.equal(top.labels[0].textContent, "x", "other changes don't touch the words");
  });

  test("the stylesheet no longer decides the words (no :has() rule for them)", () => {
    const css = read("jarc-theme.css");
    assert.doesNotMatch(css, /join-and|join-or/);
    assert.doesNotMatch(css, /view-filter-node:has\(/);
  });
});
