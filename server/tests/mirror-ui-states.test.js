// D-35-2 Mirror UI states, browser side in Node (no server, no browser): the site's BoardModel, AppView, ColumnSettings and
// AppController (CSV) in a vm context with synthetic /related answers. "mirror-off" / "mirror-out-of-scope" come only from the
// server's unavailableReasons (never inferred); restricted wins (authorization first); fixed texts that name no board, column,
// scope or workspace; CSV marks such cells [unavailable]. Synthetic values only.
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
    window, console, Intl, Date, URL, URLSearchParams, AbortController, encodeURIComponent, JSON, Map, Set, setTimeout, clearTimeout, structuredClone, crypto: globalThis.crypto,
    document: { documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: (sel) => (sel === "#overlay-root" ? overlay : null), querySelectorAll: () => [], body: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false } } },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } }
  });
  context.window = Object.assign(context, window);
  for (const file of ["ColumnTypes.js", "IconLibrary.js", "AppView.js", "ColumnSettings.js", "ResourceApiAdapter.js", "StorageService.js", "BoardModel.js"]) vm.runInContext(read(file), context, { filename: file });
  const source = read("AppController.js"), bootstrap = 'try { new AppController(document.querySelector("#app")); }';
  assert.ok(source.includes(bootstrap));
  vm.runInContext(`${source.slice(0, source.indexOf(bootstrap))}\nglobalThis.AppController = AppController;`, context, { filename: "AppController.js" });
  return context;
}

describe("Mirror UI states (D-35-2)", () => {
  const ctx = load();
  const columns = [{ key: "serial", label: "Item", type: "text" }, { key: "client", label: "Clients", type: "connect", link: { boardId: hex(9) } },
    { key: "total", label: "Total", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } }, { key: "n", label: "N", type: "mirror", mirror: { via: "client", column: "value", show: "count" } }];
  const rows = [{ id: hex(1), serial: "Alpha", client: [hex(100)] }];
  const col = (k) => columns.find((c) => c.key === k);
  const view = new ctx.AppView({ innerHTML: "" });
  const settings = new ctx.ColumnSettings(view);
  // Anything else a response might carry (names, IDs, a scope list): must never reach the screen or the CSV.
  const LEAKS = ["Secret Board", "Hidden Workspace", hex(9), hex(77), "value"];
  const model = async (answer) => {
    const m = Object.create(ctx.BoardModel.prototype);
    Object.defineProperties(m, { board: { value: { id: hex(7), columns } }, rows: { value: rows }, connectOn: { value: true }, storage: { value: { adapter: { mode: "resource" }, related: async () => answer } } });
    m.relatedState().wanted = new Set([hex(1)]);
    await m.flushRelated();
    return m;
  };
  const answer = (reasons, { restricted = [], values = {}, extra = {} } = {}) => ({ linked: { client: { [hex(100)]: { name: "Acme", archived: false } } }, values: { [hex(1)]: values }, restricted, unavailable: Object.keys(reasons), unavailableReasons: reasons, partial: {}, ...extra });
  const csv = (m) => { const c = Object.create(ctx.AppController.prototype); c.model = m; return c.csvLine(rows[0]); };
  const strip = (html) => html.replace(/<svg[\s\S]*?<\/svg>/g, "");

  test("mapping and precedence: restricted → broken / connect-broken → mirror-off / mirror-out-of-scope → generic unavailable", async () => {
    let m = await model(answer({ total: "mirror-off", n: "mirror-out-of-scope" }));
    assert.equal(m.relatedAccess("total"), "mirror-off");
    assert.equal(m.relatedAccess("n"), "mirror-out-of-scope");
    assert.equal(m.relatedAccess("client"), null, "Connect unaffected");
    m = await model(answer({ total: "mirror-off" }, { restricted: ["client", "total", "n"] }));
    assert.equal(m.relatedAccess("total"), "restricted", "restricted wins");
    m = await model(answer({ total: "connect-broken", n: "source-type" }));
    assert.equal(m.relatedAccess("total"), "connect-broken");
    assert.equal(m.relatedAccess("n"), "unavailable", "other reasons stay generic");
    // Never inferred: a reason without the key in `unavailable` is ignored; an unknown reason is generic.
    m = await model({ ...answer({}), unavailableReasons: { total: "mirror-off" } });
    assert.equal(m.relatedAccess("total"), null);
    m = await model(answer({ total: "mirror-something" }));
    assert.equal(m.relatedAccess("total"), "unavailable");
  });

  test("cell and drawer text: fixed wording, nothing else from the response", async () => {
    const m = await model(answer({ total: "mirror-off", n: "mirror-out-of-scope" }, { extra: { scope: "Hidden Workspace", workspaceIds: [hex(77)], boardName: "Secret Board" } }));
    for (const [key, text] of [["total", "Mirror columns are switched off"], ["n", "Mirror columns aren't available for this board yet"]]) {
      const cell = view.relationDisplay(rows[0], col(key), m), drawer = view.relationDisplay(rows[0], col(key), m, { drawer: true });
      assert.match(cell, new RegExp(`title="${text}"`)); assert.doesNotMatch(cell, /relation-mirror-state-text/);
      assert.match(drawer, new RegExp(`<span class="relation-mirror-state-text">${text}</span>`));
      for (const s of LEAKS) { assert.ok(!strip(cell).includes(s), `${key} cell: ${s}`); assert.ok(!strip(drawer).includes(s), `${key} drawer: ${s}`); }
      assert.doesNotMatch(cell, /can't be shown \(it points/, "not the generic text");
    }
    // Restricted readers see "Restricted" (owner decision 2026-12-04; they never learn the mode).
    const locked = await model(answer({}, { restricted: ["client", "total", "n"] }));
    assert.match(view.relationDisplay(rows[0], col("total"), locked, { drawer: true }), /<span class="relation-locked-text">Restricted<\/span>/);
    assert.doesNotMatch(view.relationDisplay(rows[0], col("total"), locked, { drawer: true }), /Linked board unavailable|Mirror columns/);
    // Generic unavailable keeps its text.
    const generic = await model(answer({ total: "source-type" }));
    assert.match(view.relationDisplay(rows[0], col("total"), generic), /This mirror can't be shown/);
  });

  test("column settings: fixed explanations for both states; restricted unchanged", async () => {
    const m = await model(answer({ total: "mirror-off", n: "mirror-out-of-scope" }, { extra: { boardName: "Secret Board" } }));
    Object.defineProperty(m, "linkableBoards", { value: [{ id: hex(9), name: "Secret Board", workspace: "Hidden Workspace" }] });
    const off = settings.linkSection(m, col("total")), scope = settings.linkSection(m, col("n"));
    assert.match(off, /Mirror columns are switched off, so this column shows no values for now\. Its settings are kept\./);
    assert.match(scope, /Mirror columns aren&#39;t available for this board yet|Mirror columns aren't available for this board yet/);
    for (const s of ["Secret Board", "Hidden Workspace", hex(9), hex(77)]) { assert.ok(!off.includes(s), s); assert.ok(!scope.includes(s), s); }
    const locked = await model(answer({}, { restricted: ["client", "total", "n"] }));
    assert.match(settings.linkSection(locked, col("total")), /Restricted\. Its links can(&#39;|')t be shown/);
  });

  test("clicking a Mirror cell: the toast uses the same fixed texts; restricted keeps its text (the mode is never revealed)", async () => {
    const toast = (m, key) => { const said = []; if (!Object.hasOwn(m, "idOf")) Object.defineProperty(m, "idOf", { value: (v) => v }); /* row IDs as the screen holds them */ const c = Object.create(ctx.AppController.prototype); c.model = m; c.view = { toast: (t) => said.push(t) }; c.openCell({ dataset: { id: rows[0].id, field: key }, scrollIntoView() {} }); return said; };
    const m = await model(answer({ total: "mirror-off", n: "mirror-out-of-scope" }));
    assert.deepEqual(toast(m, "total"), ["Mirror columns are switched off"]);
    assert.deepEqual(toast(m, "n"), ["Mirror columns aren't available for this board yet"]);
    const locked = await model(answer({ total: "mirror-off", n: "mirror-out-of-scope" }, { restricted: ["client", "total", "n"] }));
    assert.deepEqual(toast(locked, "total"), ["Restricted"]);
    assert.deepEqual(toast(locked, "n"), ["Restricted"]);
    const fine = await model(answer({}, { values: { total: 30, n: 1 } }));
    assert.deepEqual(toast(fine, "total"), ["Mirrored from a linked board: edit it there"], "unchanged otherwise");
  });

  test("CSV: an unavailable Mirror exports [unavailable] (both new states and generic); restricted and broken unchanged; values unchanged", async () => {
    const both = await model(answer({ total: "mirror-off", n: "mirror-out-of-scope" }));
    assert.equal(csv(both), `"Alpha","Acme","[unavailable]","[unavailable]"`);
    const generic = await model(answer({ total: "source-type" }, { values: { n: 1 } }));
    assert.equal(csv(generic), `"Alpha","Acme","[unavailable]","1"`);
    const locked = await model(answer({}, { restricted: ["client", "total", "n"] }));
    assert.equal(csv(locked), `"Alpha","[restricted]","[restricted]","[restricted]"`, "owner decision 2026-12-04: always [restricted]");
    const broken = await model(answer({ client: "broken", total: "connect-broken", n: "connect-broken" }));
    assert.equal(csv(broken), `"Alpha","[linked board deleted]","[linked board deleted]","[linked board deleted]"`);
    const fine = await model(answer({}, { values: { total: 30, n: 1 } }));
    assert.equal(csv(fine), `"Alpha","Acme","30","1"`);
    // Formula safety kept: a mirrored value that starts like a formula is still prefixed.
    const formula = await model(answer({}, { values: { total: "=1+1", n: 1 } }));
    assert.equal(csv(formula), `"Alpha","Acme","'=1+1","1"`);
  });
});
