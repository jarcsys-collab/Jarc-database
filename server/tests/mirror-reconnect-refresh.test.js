// c541026 pinned in Node (no server, no browser): AppController's live onState → refreshRelatedAfterReconnect → BoardModel.expireRelated.
// The site's BoardModel and AppController run in a vm context (as mirror-ui-states.test.js loads them) with a stand-in LiveUpdates
// that hands over its options, a /related double that counts requests, and patchRelationCells replaced by a draw of the rows
// (relatedFor per row, which is what the real cell rendering calls). Synthetic values only.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");
const { memoryStorage } = require("./support/browser-model");

const ASSETS = path.resolve(__dirname, "..", "..", "site", "assets");
const read = (file) => fs.readFileSync(path.join(ASSETS, file), "utf8");
const hex = (n) => n.toString(16).padStart(24, "0");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function load() {
  const window = { location: { search: "", origin: "http://jarc.invalid" }, localStorage: memoryStorage(), sessionStorage: memoryStorage(), dispatchEvent() {}, addEventListener() {} };
  const context = vm.createContext({
    window, console, Intl, Date, URL, URLSearchParams, AbortController, encodeURIComponent, JSON, Map, Set, setTimeout, clearTimeout, structuredClone, crypto: globalThis.crypto,
    // performance: production's live onState records connectAt = performance.now() (D5 coalescing, in b7f173b and every later
    // base); without it the merged onState throws on "connecting" (doc 43 §6.4). Harmless on e9362ac.
    performance: globalThis.performance,
    document: { documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: () => null, querySelectorAll: () => [], body: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false } } },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail; } }
  });
  context.window = Object.assign(context, window);
  for (const file of ["ColumnTypes.js", "IconLibrary.js", "AppView.js", "ColumnSettings.js", "ResourceApiAdapter.js", "StorageService.js", "BoardModel.js"]) vm.runInContext(read(file), context, { filename: file });
  const source = read("AppController.js"), bootstrap = 'try { new AppController(document.querySelector("#app")); }';
  assert.ok(source.includes(bootstrap));
  vm.runInContext(`${source.slice(0, source.indexOf(bootstrap))}\nglobalThis.AppController = AppController;`, context, { filename: "AppController.js" });
  return context;
}

describe("live reconnect re-asks the open board's Connect / Mirror answers (c541026)", () => {
  const ctx = load();
  const columns = [{ key: "serial", label: "Item", type: "text" }, { key: "client", label: "Clients", type: "connect", link: { boardId: hex(9) } }, { key: "total", label: "Total", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } }];
  const rows = [{ id: hex(1), serial: "Alpha", client: [hex(100)] }, { id: hex(2), serial: "Beta", client: [hex(101)] }];

  function setup({ board = true } = {}) {
    const requests = [];
    let answer = { values: { [hex(1)]: { total: 10 }, [hex(2)]: { total: 20 } }, restricted: [], unavailable: [], unavailableReasons: {}, partial: {} };
    const m = Object.create(ctx.BoardModel.prototype);
    Object.defineProperties(m, { board: { value: board ? { id: hex(7), columns } : null }, rows: { value: rows }, connectOn: { value: true },
      storage: { value: { adapter: { mode: "resource", fetchRemote() {}, http: { baseUrl: "/api/v1" } }, related: async (boardId, ids) => { requests.push([...ids]); return answer; } } } });
    let opts = null;
    ctx.LiveUpdates = class { constructor(o) { opts = o; } start() { return this; } stop() {} };
    const c = Object.create(ctx.AppController.prototype);
    const draws = [];
    Object.assign(c, { model: m, loadStartedAt: null, saveFeedback() {}, resync() {}, patchRelationCells(id) { draws.push(id); for (const r of rows) m.relatedFor(r); } });
    c.startLive();
    assert.ok(opts?.onState, "LiveUpdates received onState");
    return { m, c, state: (s) => opts.onState(s), requests, draws, setAnswer: (a) => { answer = a; } };
  }
  const seed = (m, at = Date.now()) => { for (const [id, total] of [[hex(1), 10], [hex(2), 20]]) m.relatedState().values.set(id, { at, values: { total } }); };

  test("the first live connection triggers nothing", async () => {
    const { m, state, requests, draws } = setup();
    seed(m);
    state("connecting"); state("live");
    await sleep(150);
    assert.deepEqual(draws, []);
    assert.equal(requests.length, 0);
    assert.ok([...m.relatedState().values.values()].every((h) => h.at > 0), "nothing expired");
  });

  test("live → lost → live: answers expired once, one redraw, one batched request; shown values stay until the fresh answer replaces them", async () => {
    const { m, state, requests, draws, setAnswer } = setup();
    state("live"); seed(m);
    state("reconnecting");
    assert.deepEqual(draws, [], "nothing while the connection is lost");
    setAnswer({ values: { [hex(1)]: {}, [hex(2)]: {} }, restricted: [], unavailable: ["total"], unavailableReasons: { total: "mirror-off" }, partial: {} });
    state("live");
    assert.deepEqual(draws, [hex(7)], "one redraw of the open board's relation cells");
    assert.ok([...m.relatedState().values.values()].every((h) => h.at === 0), "every answer expired");
    assert.deepEqual(m.relatedFor(rows[0]), { total: 10 }, "still displayed until the fresh answer arrives");
    assert.equal(m.relatedAccess("total"), null);
    await sleep(150);
    assert.equal(requests.length, 1, "one request");
    assert.deepEqual(requests[0].sort(), [hex(1), hex(2)], "both visible rows in it");
    assert.deepEqual(m.relatedFor(rows[0]), {}, "replaced by the fresh answer");
    assert.equal(m.relatedAccess("total"), "mirror-off");
    state("live"); await sleep(150);
    assert.equal(draws.length, 1, "live again without a gap: nothing more");
    assert.equal(requests.length, 1);
  });

  test("flapping stays bounded: one expiry and redraw per lost → live cycle; rapid cycles share one request", async () => {
    const { m, state, requests, draws } = setup();
    state("live"); seed(m);
    for (const lost of ["reconnecting", "polling", "offline", "reconnecting", "polling"]) { state(lost); state(lost); state("live"); }
    assert.equal(draws.length, 5, "one redraw per cycle, never more");
    await sleep(200);
    assert.equal(requests.length, 1, "the cycles' requests are batched into one (no storm)");
    for (let i = 0; i < 3; i += 1) { state("reconnecting"); state("live"); await sleep(150); }
    assert.equal(draws.length, 8);
    assert.equal(requests.length, 4, "spaced cycles: exactly one request each");
    assert.ok(requests.every((ids) => ids.length === 2), "each request bounded to the rows on screen");
  });

  test("no open board: a reconnect asks nothing", async () => {
    const { state, requests, draws } = setup({ board: false });
    state("live"); state("reconnecting"); state("live");
    await sleep(150);
    assert.deepEqual(draws, []);
    assert.equal(requests.length, 0);
  });
});
