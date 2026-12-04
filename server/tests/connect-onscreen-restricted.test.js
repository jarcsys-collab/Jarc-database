// Owner decision 2026-12-04 (on-screen wording, consistent with the CSV): a Connect or Mirror column this reader isn't authorized
// for shows "Restricted", Connect on or off, on every screen path (cell, drawer, toast, column settings), decided first from the
// server's restrictedColumns / /related answer (BoardModel.accessState), and identical whether the linked board exists, was deleted,
// is missing, was loaded or holds values. "Linked board unavailable" is kept only for an AUTHORIZED reader's availability problem.
// Browser side in Node (no server, no browser): the site's AppView, ColumnSettings, BoardModel and AppController in a vm context
// with synthetic answers. Synthetic values only.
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

describe("On screen: permission denied shows 'Restricted' everywhere, Connect on or off (owner decision 2026-12-04)", () => {
  const ctx = load();
  const view = new ctx.AppView({ innerHTML: "" });
  const settings = new ctx.ColumnSettings(view);
  const columns = [{ key: "serial", label: "Item", type: "text" }, { key: "client", label: "Clients", type: "connect", link: { boardId: hex(9) } },
    { key: "total", label: "Total", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } }];
  const strip = (html) => html.replace(/<svg[\s\S]*?<\/svg>/g, "");
  // records: the restricted keys the records page reported (null: none reported); answer: the /related answer (null: none yet;
  // an Error: the request failed); row: as the records page serves it.
  const model = async ({ connectOn, records = null, broken = [], answer = null, row }) => {
    const m = Object.create(ctx.BoardModel.prototype);
    Object.defineProperties(m, { board: { value: { id: hex(7), columns } }, rows: { value: [row] }, connectOn: { value: connectOn }, features: { value: { connectBoards: connectOn } },
      storage: { value: { adapter: { mode: "resource" }, restrictedColumns: () => (records ? new Set(records) : null), brokenColumns: () => new Set(broken),
        related: async () => { if (answer instanceof Error) throw answer; return answer; } } } });
    m.idAliases = new Map(); m.workspaces = [];
    if (answer) { m.relatedState().wanted = new Set([row.id]); await m.flushRelated(); }
    return m;
  };
  // Everything the screen shows for the two columns of this row.
  const screen = (m, row) => {
    const toasts = [];
    const c = Object.create(ctx.AppController.prototype); c.model = m; c.view = { toast: (t) => toasts.push(t) };
    const out = {};
    for (const key of ["client", "total"]) {
      const col = columns.find((x) => x.key === key);
      // (an authorized Connect click opens the link picker, which needs a real page: only the toast paths matter here)
      toasts.length = 0; c.openConnectPicker = () => toasts.push("(picker)"); c.openCell({ dataset: { id: row.id, field: key }, scrollIntoView() {} });
      out[key] = { cell: strip(view.relationDisplay(row, col, m)), drawer: strip(view.relationDisplay(row, col, m, { drawer: true })), toast: toasts.join(" | "), settings: settings.linkSection(m, col), label: key === "client" ? view.cellText(row, col) : null };
    }
    return out;
  };
  const restrictedRow = { id: hex(1), serial: "Alpha" }; // the server leaves a restricted Connect cell out
  const R = ["client", "total"];
  const answers = {
    "no /related answer yet": null,
    "/related failed": new Error("synthetic failure"),
    "/related: restricted": { linked: {}, values: { [hex(1)]: {} }, restricted: R, unavailable: [], unavailableReasons: {}, partial: {} },
    "faulty answer also carrying names / values": { linked: { client: { [hex(100)]: { name: "Hidden Name", archived: false } } }, values: { [hex(1)]: { total: 999 } }, restricted: R, unavailable: [], unavailableReasons: {}, partial: {} },
    "faulty answer also carrying deleted / missing reasons": { linked: {}, values: { [hex(1)]: {} }, restricted: R, unavailable: R, unavailableReasons: { client: "broken", total: "source-missing" }, broken: ["client"], partial: {} }
  };

  for (const connectOn of [false, true]) {
    test(`Connect ${connectOn ? "on" : "off"}: restricted is 'Restricted' on every path, identical across source / load states`, async () => {
      const seen = new Map();
      for (const [name, answer] of Object.entries(answers)) seen.set(name, JSON.stringify(screen(await model({ connectOn, records: R, answer, row: restrictedRow }), restrictedRow)));
      assert.equal(new Set(seen.values()).size, 1, JSON.stringify(Object.fromEntries(seen), null, 1));
      const s = screen(await model({ connectOn, records: R, row: restrictedRow }), restrictedRow);
      for (const key of R) {
        assert.match(s[key].cell, /class="cell-empty relation-locked" title="Restricted" aria-label="Restricted"/, key);
        assert.match(s[key].drawer, /<span class="relation-locked-text">Restricted<\/span>/, key);
        assert.match(s[key].toast, /^Restricted/, key);
        if (connectOn) assert.match(s[key].settings, /Restricted\. Its links can(&#39;|')t be shown or changed here\./, key);
        else assert.equal(s[key].settings, "", "switch off: no link section, as before");
        assert.doesNotMatch(JSON.stringify(s[key]), /unavailable|deleted|Hidden|999|can't open/i, key);
      }
      assert.equal(s.client.label, "", "no names or count in labels");
    });
  }

  test("an authorized reader with an availability problem (relations unavailable) sees 'Linked board unavailable' on the Connect cell", async () => {
    const row = { id: hex(1), serial: "Alpha", client: [hex(100)] };
    const m = await model({ connectOn: true, records: [], row, answer: { linked: {}, values: { [hex(1)]: {} }, restricted: [], unavailable: ["client", "total"], unavailableReasons: { client: "relations-unavailable", total: "relations-unavailable" }, partial: {} } });
    const s = screen(m, row);
    assert.match(s.client.cell, /title="Linked board unavailable" aria-label="Linked board unavailable"/);
    assert.match(s.client.drawer, /Linked board unavailable/);
    assert.doesNotMatch(JSON.stringify(s), /Restricted/);
  });

  test("an authorized reader of a deleted board's former context still sees 'deleted' (Connect on)", async () => {
    const m = await model({ connectOn: true, records: R, broken: ["client"], row: restrictedRow });
    const s = screen(m, restrictedRow);
    assert.match(s.client.cell, /Linked board was deleted/);
    assert.doesNotMatch(JSON.stringify(s), /Restricted/);
  });
});
