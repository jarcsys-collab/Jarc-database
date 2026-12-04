// Mirror CSV export markers (Column plan doc 43 §8.3), browser side in Node (no server, no browser): the site's BoardModel and
// AppController.csvLine in a vm context with synthetic /related answers. Four distinct states plus the value:
//   [restricted]  the reader may not see it, Connect on or off (owner decision 2026-12-04) — decided first, whatever the
//                 row's load state;
//   [unavailable] the server can't provide it (Connect / source column missing, source type, relations unavailable, off, out of scope);
//   [not loaded]  no value in this browser for this row (never drawn, pending, or its request failed);
//   blank         loaded, permitted and empty — the only blank.
// The markers disclose an incomplete export; they don't complete it. Synthetic values only.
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

describe("Mirror CSV export markers: restricted / unavailable / not loaded / blank are distinct", () => {
  const ctx = load();
  const columns = [{ key: "serial", label: "Item", type: "text" }, { key: "client", label: "Clients", type: "connect", link: { boardId: hex(9) } },
    { key: "total", label: "Total", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } },
    { key: "names", label: "Names", type: "mirror", mirror: { via: "client", column: "label", show: "list" } }];
  const rows = [{ id: hex(1), serial: "Alpha", client: [hex(100)] }, { id: hex(2), serial: "Beta", client: [hex(101)] }];
  // A model whose /related answer is `answer` (or throws when answer is an Error); `load` = the row IDs drawn on screen (asked for).
  // brokenColumns: the records page's list of broken Connect keys (Connect on); boardColumns: another board layout.
  const model = async (answer, { load: ids = [hex(1)], connectOn = false, brokenColumns = null, boardColumns = columns, mode = "resource", calls = [] } = {}) => {
    const m = Object.create(ctx.BoardModel.prototype);
    Object.defineProperties(m, { board: { value: { id: hex(7), columns: boardColumns } }, rows: { value: rows }, connectOn: { value: connectOn },
      storage: { value: { adapter: { mode }, ...(brokenColumns ? { brokenColumns: () => new Set(brokenColumns) } : {}), related: async () => { calls.push(1); if (answer instanceof Error) throw answer; return answer; } } } });
    if (ids.length) { m.relatedState().wanted = new Set(ids); await m.flushRelated(); }
    return m;
  };
  const answer = ({ values = {}, restricted = [], reasons = {}, partial = {}, extra = {} } = {}) => ({ linked: { client: { [hex(100)]: { name: "Acme", archived: false } } }, values, restricted, unavailable: Object.keys(reasons), unavailableReasons: reasons, partial, ...extra });
  const line = (m, i = 0) => { const c = Object.create(ctx.AppController.prototype); c.model = m; return c.csvLine(rows[i]); };
  const cells = (m, i = 0) => line(m, i).split(",").slice(2); // the two Mirror cells (no commas in these synthetic values)

  test("a normal value: exported as before", async () => {
    const m = await model(answer({ values: { [hex(1)]: { total: 30, names: ["North", "South"] } } }));
    assert.equal(line(m), `"Alpha","Acme","30","North, South"`);
  });

  test("confirmed blank: loaded, permitted and empty → a blank cell (the only blank)", async () => {
    const m = await model(answer({ values: { [hex(1)]: { total: null, names: [] } } }));
    assert.deepEqual(cells(m), ['""', '""']);
    const zero = await model(answer({ values: { [hex(1)]: { total: 0, names: [""] } } }));
    assert.deepEqual(cells(zero), ['"0"', '""'], "a computed 0 is a value; an empty list item is still blank");
  });

  test("not loaded: a row never drawn (no answer for it) → [not loaded], never a blank", async () => {
    const m = await model(answer({ values: { [hex(1)]: { total: 30, names: ["North"] } } }));
    assert.deepEqual(cells(m, 1), ['"[not loaded]"', '"[not loaded]"']);
  });

  test("not loaded: no answer at all for this board yet (nothing drawn) → [not loaded]", async () => {
    const m = await model(answer(), { load: [] });
    assert.deepEqual(cells(m, 0), ['"[not loaded]"', '"[not loaded]"']);
    assert.deepEqual(cells(m, 1), ['"[not loaded]"', '"[not loaded]"']);
  });

  test("not loaded: the row's request is still pending → [not loaded]", async () => {
    let release; const gate = new Promise((r) => { release = r; });
    const m = Object.create(ctx.BoardModel.prototype);
    Object.defineProperties(m, { board: { value: { id: hex(7), columns } }, rows: { value: rows }, connectOn: { value: false }, storage: { value: { adapter: { mode: "resource" }, related: async () => { await gate; return answer({ values: { [hex(1)]: { total: 1, names: [] } } }); } } } });
    m.relatedState().wanted = new Set([hex(1)]);
    const flight = m.flushRelated();
    assert.deepEqual(cells(m), ['"[not loaded]"', '"[not loaded]"']);
    release(); await flight;
    assert.deepEqual(cells(m), ['"1"', '""']);
  });

  test("not loaded: the row's request failed → [not loaded]", async () => {
    const m = await model(new Error("synthetic network failure"));
    assert.deepEqual(cells(m), ['"[not loaded]"', '"[not loaded]"']);
  });

  test("not loaded: the server returned the row without this Mirror's value (no reason) → [not loaded]", async () => {
    const m = await model(answer({ values: { [hex(1)]: { total: 5 } } }));
    assert.deepEqual(cells(m), ['"5"', '"[not loaded]"']);
  });

  test("not worked out because of a bound: [partial] (unchanged), not a blank", async () => {
    const m = await model(answer({ values: {}, partial: { _rows: "rows", client: "rows", total: "rows", names: "rows" } }));
    assert.deepEqual(cells(m), ['"[partial]"', '"[partial]"']);
  });

  for (const reason of ["source-missing", "connect-missing", "source-type", "relations-unavailable", "mirror-off", "mirror-out-of-scope"]) {
    test(`unavailable (${reason}) → [unavailable], whatever the row's load state`, async () => {
      for (const connectOn of [false, true]) {
        const m = await model(answer({ values: { [hex(1)]: {} }, reasons: { total: reason, names: reason } }), { connectOn });
        assert.deepEqual(cells(m, 0), ['"[unavailable]"', '"[unavailable]"'], `loaded row, Connect ${connectOn ? "on" : "off"}`);
        assert.deepEqual(cells(m, 1), ['"[unavailable]"', '"[unavailable]"'], `row not loaded, Connect ${connectOn ? "on" : "off"}`);
      }
    });
  }

  test("restricted: [restricted] with Connect off AND on (owner decision 2026-12-04), loaded or not", async () => {
    const off = await model(answer({ values: { [hex(1)]: {} }, restricted: ["client", "total", "names"] }));
    assert.equal(line(off, 0), `"Alpha","[restricted]","[restricted]","[restricted]"`);
    assert.equal(line(off, 1), `"Beta","[restricted]","[restricted]","[restricted]"`);
    const on = await model(answer({ values: { [hex(1)]: {} }, restricted: ["client", "total", "names"] }), { connectOn: true });
    assert.equal(line(on, 0), `"Alpha","[restricted]","[restricted]","[restricted]"`);
    assert.equal(line(on, 1), `"Beta","[restricted]","[restricted]","[restricted]"`);
  });

  test("unavailable without a request: a board with a Mirror but no Connect column (connect-missing) → [unavailable], not [not loaded]", async () => {
    const calls = [];
    const noConnect = [columns[0], { key: "total", label: "Total", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } }, { key: "names", label: "Names", type: "mirror", mirror: { via: "client", column: "label", show: "list" } }];
    const m = await model(answer(), { boardColumns: noConnect, calls });
    assert.equal(calls.length, 0, "no /related request is made on a board without a Connect column");
    const c = Object.create(ctx.AppController.prototype); c.model = m;
    assert.equal(c.csvLine(rows[0]), `"Alpha","[unavailable]","[unavailable]"`);
    const notConnect = [columns[0], { key: "client", label: "Clients", type: "text" }, columns[2], columns[3]];
    const t = await model(answer(), { boardColumns: notConnect });
    assert.equal(Object.create(ctx.AppController.prototype, { model: { value: t } }).csvLine(rows[0]).split(",").slice(2).join(","), `"[unavailable]","[unavailable]"`, "via names a column that isn't Connect");
  });

  test("unavailable: not server mode (relations aren't read in this browser) → [unavailable], not [not loaded]", async () => {
    for (const mode of ["local", "api"]) {
      const m = await model(answer(), { load: [], mode });
      assert.equal(m.relationsReadable, false);
      assert.deepEqual(cells(m), ['"[unavailable]"', '"[unavailable]"'], mode);
    }
  });

  test("linked board deleted (Connect on): unchanged", async () => {
    const m = await model(answer({ values: { [hex(1)]: {} }, reasons: { client: "broken", total: "connect-broken", names: "connect-broken" } }), { connectOn: true });
    assert.deepEqual(cells(m), ['"[linked board deleted]"', '"[linked board deleted]"']);
  });

  test("NO LEAK: a restricted reader gets identical output whether the source exists, is loaded, or has a value", async () => {
    const R = ["client", "total", "names"];
    const scenarios = {
      "source exists, has values (a faulty answer that also carries them)": answer({ restricted: R, values: { [hex(1)]: { total: 999, names: ["Secret"] } } }),
      "source exists, empty": answer({ restricted: R, values: { [hex(1)]: { total: null, names: [] } } }),
      "source deleted (a faulty answer that also carries a reason)": answer({ restricted: R, values: { [hex(1)]: {} }, reasons: { total: "source-missing", names: "source-missing" } }),
      "row loaded with nothing": answer({ restricted: R, values: { [hex(1)]: {} } }),
      "bound hit": answer({ restricted: R, values: {}, partial: { _rows: "rows", total: "rows", names: "rows" } }),
      // restricted combined with broken / connect-broken / deleted (faulty answers): relatedAccess must keep restricted first.
      "restricted + broken / connect-broken reasons": answer({ restricted: R, values: { [hex(1)]: {} }, reasons: { client: "broken", total: "connect-broken", names: "connect-broken" } }),
      "restricted + broken list": answer({ restricted: R, values: { [hex(1)]: {} }, extra: { broken: ["client"] } }),
      "restricted + deleted source": answer({ restricted: R, values: { [hex(1)]: { total: 7 } }, reasons: { total: "source-missing", names: "connect-missing" } })
    };
    for (const connectOn of [false, true]) {
      const outputs = new Map();
      for (const [name, a] of Object.entries(scenarios)) for (const load of [[hex(1)], [hex(2)], [hex(1), hex(2)]]) for (const brokenColumns of [null, ["client"]]) {
        const m = await model(a, { load, connectOn, brokenColumns });
        outputs.set(`${name} / loaded ${load.join("+").slice(-2)} / brokenColumns ${brokenColumns ? "client" : "none"}`, [line(m, 0).replace("Alpha", "X"), line(m, 1).replace("Beta", "X")]);
      }
      const distinct = new Set([...outputs.values()].map((v) => JSON.stringify(v)));
      assert.equal(distinct.size, 1, `Connect ${connectOn ? "on" : "off"}: ${JSON.stringify(Object.fromEntries(outputs))}`);
      const [only] = [...outputs.values()];
      for (const l of only) { assert.doesNotMatch(l, /999|Secret|not loaded|partial|Acme|deleted/); }
      assert.equal(only[0], `"X","[restricted]","[restricted]","[restricted]"`, "always [restricted], Connect on or off");
      assert.doesNotMatch(only.join(" | "), /unavailable/);
    }
  });
});

// Review of 5788b06 / 9bd4ba2: before the board's first /related answer, or after a failed one, the records page's server-supplied
// restrictedColumns decide first; an authorized reader's Mirror is "[not loaded]" in that window (never a blank).
describe("Mirror CSV before any /related answer and after a failed one", () => {
  const ctx = load();
  const columns = [{ key: "serial", label: "Item", type: "text" }, { key: "client", label: "Clients", type: "connect", link: { boardId: hex(9) } },
    { key: "total", label: "Total", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } }];
  const restrictedRow = { id: hex(1), serial: "Alpha" }, authorizedRow = { id: hex(1), serial: "Alpha", client: [hex(100)] };
  const model = async ({ connectOn, restricted = [], fail = false }) => {
    const m = Object.create(ctx.BoardModel.prototype);
    Object.defineProperties(m, { board: { value: { id: hex(7), columns } }, rows: { value: [authorizedRow] }, connectOn: { value: connectOn },
      storage: { value: { adapter: { mode: "resource" }, restrictedColumns: () => new Set(restricted), brokenColumns: () => new Set(), related: async () => { throw new Error("synthetic failure"); } } } });
    if (fail) { m.relatedState().wanted = new Set([hex(1)]); await m.flushRelated(); }
    return m;
  };
  const line = (m, row) => { const c = Object.create(ctx.AppController.prototype); c.model = m; return c.csvLine(row); };
  for (const connectOn of [false, true]) for (const fail of [false, true]) {
    test(`Connect ${connectOn ? "on" : "off"}, ${fail ? "after a failed /related" : "before any answer"}: restricted → [restricted]; authorized Mirror → [not loaded]`, async () => {
      assert.equal(line(await model({ connectOn, fail, restricted: ["client", "total"] }), restrictedRow), '"Alpha","[restricted]","[restricted]"');
      assert.equal(line(await model({ connectOn, fail }), authorizedRow), '"Alpha","linked record","[not loaded]"');
    });
  }
});
