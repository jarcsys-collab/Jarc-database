// Owner decision 2026-12-04 (supersedes the Connect-on "[unavailable]" wording of 2026-12-01): a Connect or Mirror column this
// reader isn't authorized for exports "[restricted]", Connect on or off, decided FIRST, and identically whether the linked board
// exists, was deleted or is missing, whether the row was loaded, and whether the source holds values. Browser side in Node (no
// server, no browser): the site's BoardModel and AppController.csvLine in a vm context with synthetic /related answers. The server
// side (a deleted board is `restricted`, never `broken`, for a reader not authorized for its former context; restricted cells,
// names, counts and values are never sent) is covered by the relation-guard / related-service tests. Synthetic values only.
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

describe("CSV: permission denied is always [restricted] (owner decision 2026-12-04), whatever the source's state", () => {
  const ctx = load();
  const columns = [{ key: "serial", label: "Item", type: "text" }, { key: "client", label: "Clients", type: "connect", link: { boardId: hex(9) } },
    { key: "total", label: "Total", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } }];
  const rows = [{ id: hex(1), serial: "Alpha", client: [hex(100)] }, { id: hex(2), serial: "Beta", client: [] }];
  const model = async (answer, { load: ids, connectOn, brokenColumns = null }) => {
    const m = Object.create(ctx.BoardModel.prototype);
    Object.defineProperties(m, { board: { value: { id: hex(7), columns } }, rows: { value: rows }, connectOn: { value: connectOn },
      storage: { value: { adapter: { mode: "resource" }, ...(brokenColumns ? { brokenColumns: () => new Set(brokenColumns) } : {}), related: async () => answer } } });
    if (ids.length) { m.relatedState().wanted = new Set(ids); await m.flushRelated(); }
    return m;
  };
  const line = (m, i) => { const c = Object.create(ctx.AppController.prototype); c.model = m; return c.csvLine(rows[i]); };
  const R = ["client", "total"];
  const base = { linked: {}, values: {}, restricted: R, unavailable: [], unavailableReasons: {}, partial: {} };
  // What a restricted reader's answer may look like for each state of the source. The server sends the first shape for all of
  // them; the others are faulty answers that also carry state, to show that restricted still wins on the client.
  const states = {
    "exists, not viewable": base,
    "exists, loaded with values (faulty answer also carrying names and values)": { ...base, linked: { client: { [hex(100)]: { name: "Hidden Name", archived: false } } }, values: { [hex(1)]: { total: 999 } }, counts: { [hex(1)]: { total: { linkedRecords: 3, nonEmptyValues: 2 } } } },
    "exists, empty": { ...base, values: { [hex(1)]: { total: null }, [hex(2)]: { total: null } } },
    "deleted (faulty answer also carrying broken reasons)": { ...base, unavailable: ["client", "total"], unavailableReasons: { client: "broken", total: "connect-broken" }, broken: ["client"] },
    "missing source column (faulty answer also carrying a reason)": { ...base, unavailable: ["total"], unavailableReasons: { total: "source-missing" } },
    "bound hit": { ...base, partial: { _rows: "rows", client: "cell-limit", total: "cell-limit" } }
  };

  for (const connectOn of [false, true]) {
    test(`Connect ${connectOn ? "on" : "off"}: identical "[restricted]" across exists / deleted / missing / loaded / valued / bound`, async () => {
      const outputs = new Map();
      // Rows loaded: only Alpha, only Beta (Alpha not loaded), or both.
      for (const [name, answer] of Object.entries(states)) for (const ids of [[hex(1)], [hex(2)], [hex(1), hex(2)]]) for (const brokenColumns of [null, ["client"]]) {
        const m = await model(answer, { load: ids, connectOn, brokenColumns });
        outputs.set(`${name} / loaded ${ids.map((x) => x.slice(-1)).join("+")} / brokenColumns ${brokenColumns ? "yes" : "no"}`, [0, 1].map((i) => line(m, i).replace(/^"(Alpha|Beta)"/, '"X"')));
      }
      const distinct = new Set([...outputs.values()].map((v) => JSON.stringify(v)));
      assert.equal(distinct.size, 1, JSON.stringify(Object.fromEntries(outputs), null, 1));
      assert.deepEqual([...outputs.values()][0], ['"X","[restricted]","[restricted]"', '"X","[restricted]","[restricted]"']);
      for (const v of outputs.values()) for (const l of v) assert.doesNotMatch(l, /unavailable|deleted|Hidden|999|partial|[0-9a-f]{24}/);
    });
  }

  test("an authorized reader still learns the states it is allowed to see (Connect on): deleted board, values", async () => {
    const deleted = await model({ linked: {}, values: { [hex(1)]: {} }, restricted: [], unavailable: ["client", "total"], unavailableReasons: { client: "broken", total: "connect-broken" }, broken: ["client"], partial: {} }, { load: [hex(1)], connectOn: true });
    assert.equal(line(deleted, 0), '"Alpha","[linked board deleted]","[linked board deleted]"');
    const fine = await model({ linked: { client: { [hex(100)]: { name: "Acme", archived: false } } }, values: { [hex(1)]: { total: 30 } }, restricted: [], unavailable: [], unavailableReasons: {}, partial: {} }, { load: [hex(1)], connectOn: true });
    assert.equal(line(fine, 0), '"Alpha","Acme","30"');
  });
});

// Review of 5788b06 / 9bd4ba2 (MAJOR): the records page's server-supplied restrictedColumns are checked FIRST, so a restricted
// column is "[restricted]" before the board's first /related answer and after a failed one too (Connect on and off).
describe("CSV before any /related answer, and after a failed one: the records page's restrictedColumns decide first", () => {
  const ctx = load();
  const columns = [{ key: "serial", label: "Item", type: "text" }, { key: "client", label: "Clients", type: "connect", link: { boardId: hex(9) } },
    { key: "total", label: "Total", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } }];
  // As the records page serves them: a restricted Connect cell is left out; an authorized one holds the linked record IDs.
  const restrictedRow = { id: hex(1), serial: "Alpha" }, authorizedRows = [{ id: hex(1), serial: "Alpha", client: [hex(100), hex(101)] }, { id: hex(2), serial: "Beta", client: [] }];
  // restricted / broken: what the server's records page said (ResourceApiAdapter.noteRestricted); fail: /related throws.
  const model = async ({ connectOn, restricted = [], broken = [], fail = false }) => {
    const m = Object.create(ctx.BoardModel.prototype);
    Object.defineProperties(m, { board: { value: { id: hex(7), columns } }, rows: { value: [restrictedRow, ...authorizedRows] }, connectOn: { value: connectOn },
      storage: { value: { adapter: { mode: "resource" }, restrictedColumns: () => new Set(restricted), brokenColumns: () => new Set(broken),
        related: async () => { throw new Error("synthetic /related failure"); } } } });
    if (fail) { m.relatedState().wanted = new Set([hex(1), hex(2)]); await m.flushRelated(); }
    return m;
  };
  const line = (m, row) => { const c = Object.create(ctx.AppController.prototype); c.model = m; return c.csvLine(row); };

  for (const connectOn of [false, true]) for (const fail of [false, true]) {
    const when = `Connect ${connectOn ? "on" : "off"}, ${fail ? "after a failed /related" : "before any /related answer"}`;
    test(`${when}: restricted Connect and Mirror cells → [restricted]`, async () => {
      const m = await model({ connectOn, fail, restricted: ["client", "total"] });
      assert.equal(line(m, restrictedRow), '"Alpha","[restricted]","[restricted]"');
    });
    test(`${when}: an authorized Connect cell whose names aren't loaded gives [not loaded] (never "linked record"), an empty one a blank`, async () => {
      const m = await model({ connectOn, fail });
      assert.match(line(m, authorizedRows[0]), /^"Alpha","\[not loaded\]",/, "the stored links are known, their names aren't loaded");
      assert.doesNotMatch(line(m, authorizedRows[0]), /linked record/);
      assert.match(line(m, authorizedRows[1]), /^"Beta","",/, "a stored empty Connect cell is a confirmed empty value");
    });
  }

  test("Connect on: a reader authorized for a deleted board's former context gets [linked board deleted] before /related too", async () => {
    const m = await model({ connectOn: true, restricted: ["client", "total"], broken: ["client"] });
    assert.equal(line(m, restrictedRow), '"Alpha","[linked board deleted]","[linked board deleted]"');
  });
});
