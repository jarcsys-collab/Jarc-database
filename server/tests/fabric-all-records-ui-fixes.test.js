// Fabric Data "All records", review fixes (site/assets/FabricExplorer.js, FabricDataPanel.js, StorageService.js): the page
// size and the rows on screen always agree (a save that ends after a dataset switch), recovery when the setting can't be read,
// a save whose outcome isn't known, the server's Retry-After, and the one request budget every Fabric Data request shares.
// The unchanged browser files run in a vm against a fake backend (support/fabric-all-records-ui.js); the budget's time is a
// clock the test moves. No server, no network, no browser, synthetic data only.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");
const { settle, until, load, backend, ready, panelOn, idOf, fakeClock, ASSETS } = require("./support/fabric-all-records-ui");

const plain = (v) => JSON.parse(JSON.stringify(v));
const range = (html) => (/<span class="fx-gridfoot__range"[^>]*>([\s\S]*?)<\/span><span class="fx-gridfoot__ctx">/.exec(html) || [])[1]?.replace(/<[^>]+>/g, "") ?? "";
const field = (html, ds = "inventory") => (new RegExp(`<input id="fabric-${ds}-limit"[^>]*>`).exec(html) || [])[0] || "";
const valueOf = (html, ds) => (/ value="([^"]*)"/.exec(field(html, ds)) || [])[1];
const rowsMsg = (html) => ((/<span class="fx-rows__msg[^"]*"[^>]*>([^<]*)<\/span>/.exec(html) || [])[1] ?? "").replace(/&#39;|&#x27;|&apos;/g, "'");
const input = (ds, value) => ({ dataset: { action: "fabric-x-rows", ds }, value });
const key = (ds, k, value, extra = {}) => ({ key: k, target: input(ds, value), preventDefault() { this.prevented = true; }, ...extra });
const ids = (x) => Array.from(x.items, (i) => i.id);
const expectIds = (from, to) => Array.from({ length: to - from }, (_, i) => idOf(from + i));
const show = (panel, view) => { panel.route = { view, company: null, invoiceNo: "" }; panel.ensure(); };
const puts = (be) => be.of("/fabric/preferences").filter(([m]) => m === "PUT");
const gets = (be) => be.of("/fabric/preferences").filter(([m]) => m === "GET");
// A backend whose PUT /preferences waits for the test: held.ok() lets the server save and answer, held.fail(error) refuses.
function heldSave(options) {
  const be = backend(options), real = be.adapter.request, held = { put: null };
  be.adapter.request = (m, p, b) => (m !== "PUT" ? real(m, p, b) : new Promise((resolve, reject) => {
    held.put = { ok: () => resolve(real(m, p, b)), fail: (error) => { be.calls.push([m, p, b]); reject(error); } };
  }));
  return { be, held };
}
const refused = (code, status, extra = {}) => Object.assign(new Error("x"), { code: status === 429 ? "RATE_LIMITED" : code, cause: { status, serverCode: code, ...extra } });

describe("Fabric Data fixes: the rows on screen and the page-size label always agree", () => {
  test("a save that ends after the person moved to another dataset: that dataset shows the new size, the hidden one loads nothing", async () => {
    const { be, held } = heldSave({ totals: { inventory: 1000, sales: 1000 }, prefs: new Map([["u1", 300]]) });
    const { x, panel } = await ready(load(), be); const sales = panel.explorers.sales;
    x.onKeydown(key("inventory", "Enter", "400")); await settle(10);
    assert.ok(held.put, "the save is on its way");
    const inventory = be.records().length;
    show(panel, "sales"); await settle(40);
    assert.equal(sales.items.length, 300); assert.match(range(sales.html()), /^Page 1 · Rows 1–300 of 1,000 · up to 300 per page · more available$/, "not saved yet: still 300, rows and label alike");
    held.put.ok(); await until(() => sales.items.length === 400 && !sales.records.loading);
    const html = sales.html();
    assert.match(range(html), /^Page 1 · Rows 1–400 of 1,000 · up to 400 per page · more available$/);
    assert.equal(valueOf(html, "sales"), "400"); assert.deepEqual(ids(sales), expectIds(0, 400));
    assert.equal(rowsMsg(html), "Saved: 400 rows per page is your default for every Fabric dataset.", "said on the dataset the person is looking at");
    assert.equal(be.records().length, inventory, "the dataset left behind asked for nothing");
    assert.equal(x.records.loading, false); assert.equal(x.rows.note, ""); assert.equal(x.rows.error, "");
    // Shown again, it loads with the size of that moment: its rows and its label agree there too.
    show(panel, "inventory"); await until(() => x.items.length === 400 && !x.records.loading);
    assert.match(range(x.html()), /^Page 1 · Rows 1–400 of 1,000 · up to 400 per page · more available$/); assert.equal(valueOf(x.html()), "400");
    assert.deepEqual(be.records().slice(inventory).map((q) => q.get("limit")), ["200", "200"]);
  });

  test("a save that fails after the switch: said on the dataset on screen, which keeps its rows and its size; nothing is loaded", async () => {
    const { be, held } = heldSave({ totals: { inventory: 1000, sales: 1000 }, prefs: new Map([["u1", 300]]) });
    const { x, panel } = await ready(load(), be); const sales = panel.explorers.sales;
    x.onKeydown(key("inventory", "Enter", "400")); await settle(10);
    show(panel, "sales"); await settle(40);
    const before = be.calls.length;
    held.put.fail(be.error("SERVICE_UNAVAILABLE", 503)); await settle(40);
    const html = sales.html();
    assert.match(rowsMsg(html), /^Couldn't save 400 rows per page as your default: .* Nothing was changed: still 300 per page\.$/, "a confirmed refusal (the server's own 503)");
    assert.match(range(html), /^Page 1 · Rows 1–300 of 1,000 · up to 300 per page · more available$/); assert.equal(sales.items.length, 300);
    assert.equal(sales.pageSize, 300); assert.equal(be.prefs.get("u1"), 300);
    assert.equal(be.calls.length, before + 1, "only the refused save itself: no rows, no total, no setting asked again");
    assert.equal(x.rows.error, ""); assert.equal(x.rows.note, "", "the dataset left behind keeps no stale 'Saving…'");
    show(panel, "inventory"); await settle(40);
    assert.match(range(x.html()), /· up to 300 per page ·/); assert.equal(x.items.length, 300); assert.equal(rowsMsg(x.html()), "");
  });

  test("a dataset that isn't on screen never loads: its search timer, its column timer and a late answer wait until it is shown", async () => {
    const be = backend({ totals: { inventory: 450, sales: 30 } });
    const { x, panel } = await ready(load(), be);
    const n = be.records().length, counts = be.of("/fabric/inventory/count").length;
    x.onInput({ dataset: { action: "fabric-x-search", ds: "inventory" }, value: "ITEM-0001" }); // commits after 300 ms
    x.toggleColumn("Quantity", false); x.queueColumns();                                         // asks after 300 ms
    show(panel, "sales"); await settle(450);
    assert.equal(be.records().length, n, "no inventory rows were asked for while Sales is on screen");
    assert.equal(be.of("/fabric/inventory/count").length, counts);
    assert.equal(x.records.loading, false); assert.equal(panel.explorers.sales.items.length, 30);
    // Shown again: one load, with the search and the columns of that moment.
    show(panel, "inventory"); await until(() => be.records().length === n + 1 && !x.records.loading);
    const q = be.records().at(-1);
    assert.equal(q.get("q"), "ITEM-0001"); assert.doesNotMatch(q.get("fields"), /Quantity/); assert.equal(q.get("limit"), "200");
  });
});

describe("Fabric Data fixes: when the saved rows per page can't be read", () => {
  test("Refresh asks the setting again, then loads the rows and the total with it; the notice goes", async () => {
    let down = true;
    const be = backend({ prefs: new Map([["u1", 350]]), count: () => (down ? be.error("SERVICE_UNAVAILABLE", 503) : null) });
    const real = be.adapter.request;
    be.adapter.request = async (m, p, b) => { if (down && m === "GET" && p === "/fabric/preferences") { be.calls.push([m, p, b]); throw be.error("SERVICE_UNAVAILABLE", 503); } return real(m, p, b); };
    const { x, panel } = await ready(load(), be);
    assert.equal(be.records()[0].get("limit"), "200");
    assert.equal(rowsMsg(x.html()), "Your saved rows per page couldn't be loaded, so 200 rows per page (the default) is used for now. Choose Refresh to try again.");
    assert.equal(range(x.html()), "Page 1 · Rows 1–200 total not available (Refresh to ask again) · up to 200 per page · more available");
    // Still down: Refresh asks all three again, and says the same (once: it isn't announced a second time).
    panel.announced = "";
    x.refresh(); await settle(60);
    assert.equal(gets(be).length, 2); assert.equal(be.records().length, 2); assert.equal(be.of("/fabric/inventory/count").length, 2);
    assert.match(rowsMsg(x.html()), /couldn't be loaded, so 200 rows per page \(the default\) is used for now\. Choose Refresh to try again\.$/);
    assert.match(range(x.html()), /Rows 1–200 total not available \(Refresh to ask again\) · up to 200 per page/);
    assert.doesNotMatch(String(panel.announced), /couldn't be loaded/);
    // Back: Refresh reads the saved 350, loads the rows with it and counts them.
    down = false;
    x.refresh(); await until(() => x.items.length === 350 && !x.records.loading); await settle(20);
    assert.equal(gets(be).length, 3); assert.equal(x.prefs().state, "ready");
    const html = x.html();
    assert.equal(range(html), "Page 1 · Rows 1–350 of 450 · up to 350 per page · more available");
    assert.equal(valueOf(html), "350"); assert.equal(rowsMsg(html), ""); assert.deepEqual(ids(x), expectIds(0, 350));
    assert.deepEqual(be.records().slice(2).map((q) => [q.get("limit"), q.get("cursor")]), [["200", null], ["150", "c200"]]);
    assert.equal(be.of("/fabric/inventory/count").length, 3);
    // Refresh with everything fine asks the rows and the total again, not the setting.
    x.refresh(); await until(() => !x.records.loading); await settle(20);
    assert.equal(gets(be).length, 3); assert.equal(be.of("/fabric/inventory/count").length, 4); assert.equal(be.records().length, 6);
  });

  test("a load that ends after a newer one started (or after the page was left) never clears the newer load's progress", async () => {
    const be = backend({ totals: { inventory: 1000, sales: 1 }, prefs: new Map([["u1", 600]]), hold: true });
    const { x, panel } = await ready(load(), be);
    const first = x.progress; assert.ok(first);
    x.setQuery({ q: "A" }); await settle(10);
    const second = x.progress; assert.ok(second && second !== first, "the newer load has its own progress");
    be.pending.shift().resolve(); await settle(20); // the abandoned load's answer arrives now
    assert.equal(x.progress, second); assert.equal(x.progressText(), "Loading 0 of 600…"); assert.equal(x.records.loading, true);
    // Signed out while a load waits: the explorer is reset; the late answer is dropped without touching the new state.
    panel.forget(); be.release(); await settle(30);
    assert.equal(x.progress, null); assert.equal(x.records.loading, false); assert.equal(x.records.data, null);
  });
});

describe("Fabric Data fixes: a save whose outcome isn't known is never reported as 'nothing was changed'", () => {
  // The browser's timeout / a broken connection (StorageService marks error.unconfirmed) and a gateway's 504.
  const TIMEOUT = () => Object.assign(new Error("late"), { code: "SERVICE_UNAVAILABLE", unconfirmed: true, cause: {} });
  const GATEWAY = () => Object.assign(new Error("gateway"), { code: "SERVICE_UNAVAILABLE", cause: { status: 504, serverCode: null } });

  test("the server did save it: the setting is read once, and that is what is said and used", async () => {
    for (const failure of [TIMEOUT, GATEWAY]) {
      const { be, held } = heldSave({ totals: { inventory: 1000, sales: 1 }, prefs: new Map([["u1", 300]]) });
      const { x } = await ready(load(), be);
      x.onKeydown(key("inventory", "Enter", "400")); await settle(10);
      be.prefs.set("u1", 400); held.put.fail(failure()); await until(() => x.items.length === 400 && !x.records.loading);
      const html = x.html();
      assert.equal(gets(be).length, 2, "read once more");
      assert.equal(rowsMsg(html), "Saved: 400 rows per page is your default for every Fabric dataset.");
      assert.match(range(html), /^Page 1 · Rows 1–400 of 1,000 · up to 400 per page · more available$/); assert.equal(valueOf(html), "400");
      assert.doesNotMatch(html, /Nothing was changed/);
    }
  });

  test("the server did not save it: said as read (it still holds the old number), which stays in use; Enter tries again", async () => {
    const { be, held } = heldSave({ totals: { inventory: 1000, sales: 1 }, prefs: new Map([["u1", 300]]) });
    const { x } = await ready(load(), be);
    const n = be.records().length;
    x.onKeydown(key("inventory", "Enter", "400")); await settle(10);
    held.put.fail(TIMEOUT()); await settle(40);
    let html = x.html();
    assert.equal(rowsMsg(html), "The save of 400 rows per page wasn't confirmed, and the server still holds 300: this page keeps 300 per page. Press Enter in the field to try again.");
    assert.doesNotMatch(html, /Nothing was changed/);
    assert.match(range(html), /· up to 300 per page ·/); assert.equal(x.pageSize, 300); assert.equal(be.records().length, n, "nothing reloaded");
    // (Was: aria-invalid="true". 400 is a valid entry; a save that wasn't confirmed doesn't make it invalid.)
    assert.equal(valueOf(html), "400", "the entry stays in the field, to try again"); assert.doesNotMatch(field(html), /aria-invalid/);
    assert.equal(x.prefs().unconfirmed, true, "the outcome is still not confirmed: Refresh reads the setting again");
    x.onKeydown(key("inventory", "Enter", "400")); await settle(10); held.put.ok(); await until(() => x.items.length === 400 && !x.records.loading);
    html = x.html();
    assert.match(range(html), /· up to 400 per page ·/); assert.equal(be.prefs.get("u1"), 400); assert.equal(valueOf(html), "400");
  });

  test("the setting can't be read either: 'may or may not have been saved', this page keeps its size; Refresh shows what was saved", async () => {
    const { be, held } = heldSave({ totals: { inventory: 1000, sales: 1 }, prefs: new Map([["u1", 300]]) });
    let down = false; const real = be.adapter.request;
    be.adapter.request = async (m, p, b) => { if (down && m === "GET" && p === "/fabric/preferences") { be.calls.push([m, p, b]); throw be.error("SERVICE_UNAVAILABLE", 503); } return real(m, p, b); };
    const { x, panel } = await ready(load(), be);
    const n = be.records().length;
    x.onKeydown(key("inventory", "Enter", "400")); await settle(10);
    down = true; be.prefs.set("u1", 400); // the server saved it, but nothing gets through for now
    held.put.fail(TIMEOUT()); await settle(40);
    let html = x.html();
    const said = "Couldn't confirm whether 400 rows per page was saved: the server didn't answer in time. It may or may not have been saved. This page still uses 300 per page; choose Refresh to see the saved value.";
    assert.equal(rowsMsg(html), said); assert.equal(panel.announced, said);
    assert.doesNotMatch(html, /Nothing was changed/);
    // Field, label and rows agree: all three are the size in use.
    assert.equal(valueOf(html), "300"); assert.match(range(html), /^Page 1 · Rows 1–300 of 1,000 · up to 300 per page · more available$/); assert.equal(x.items.length, 300);
    assert.doesNotMatch(field(html), /aria-invalid/); assert.equal(be.records().length, n);
    assert.equal(x.prefs().saving, false, "the field is usable again");
    // Refresh while it is still down: the same size stays in use (rows and label still agree), and the rows load again.
    x.refresh(); await until(() => be.records().length === n + 2 && !x.records.loading); await settle(20);
    assert.equal(x.pageSize, 300); assert.match(range(x.html()), /· up to 300 per page ·/); assert.equal(x.prefs().unconfirmed, true);
    // Refresh once the server answers: the saved value (400) is read, and the rows are loaded with it.
    down = false;
    x.refresh(); await until(() => x.items.length === 400 && !x.records.loading); await settle(20);
    html = x.html();
    assert.equal(valueOf(html), "400"); assert.match(range(html), /^Page 1 · Rows 1–400 of 1,000 · up to 400 per page · more available$/); assert.equal(rowsMsg(html), "");
    assert.equal(x.prefs().unconfirmed, false);
    // Once confirmed, Refresh no longer asks the setting.
    const asked = gets(be).length; x.refresh(); await until(() => !x.records.loading); await settle(20);
    assert.equal(gets(be).length, asked);
  });

  test("the same number entered again after an unconfirmed save is sent again (it is not known to be saved)", async () => {
    const { be, held } = heldSave({ prefs: new Map([["u1", 300]]) });
    let down = false; const real = be.adapter.request;
    be.adapter.request = async (m, p, b) => { if (down && m === "GET" && p === "/fabric/preferences") throw be.error("SERVICE_UNAVAILABLE", 503); return real(m, p, b); };
    const { x } = await ready(load(), be);
    x.onKeydown(key("inventory", "Enter", "400")); await settle(10);
    down = true; held.put.fail(TIMEOUT()); await settle(40); down = false; held.put = null;
    x.onKeydown(key("inventory", "Enter", "300")); await settle(10);
    assert.ok(held.put, "300 is the size in use, but whether 400 was saved isn't known: 300 is saved again");
    held.put.ok(); await settle(40);
    assert.equal(be.prefs.get("u1"), 300); assert.equal(x.prefs().unconfirmed, false); assert.equal(rowsMsg(x.html()), "Saved: 300 rows per page is your default for every Fabric dataset.");
  });
});

describe("Fabric Data fixes: the server's refusal details and its Retry-After (StorageService)", () => {
  function storage() {
    const window = { location: { search: "", origin: "https://jarc.example.test" } };
    const context = vm.createContext({ window, console, URL, URLSearchParams, AbortController, setTimeout, clearTimeout, Date, CustomEvent: class CustomEvent {} });
    vm.runInContext(fs.readFileSync(path.join(ASSETS, "StorageService.js"), "utf8"), context);
    return window;
  }
  const answer = (status, body, headers = {}) => ({ ok: false, status, headers: { get: (k) => headers[Object.keys(headers).find((h) => h.toLowerCase() === String(k).toLowerCase())] ?? null }, json: async () => body });
  const fails = async (adapter, method, p, body) => { try { await adapter.request(method, p, body); } catch (error) { return error; } throw new Error("expected a failure"); };

  test("Retry-After: seconds or an HTTP date, only 0–120 s; anything else is not used", () => {
    const { StorageError } = storage(), now = Date.parse("2031-01-01T00:00:00Z");
    assert.equal(StorageError.retryAfter("7"), 7); assert.equal(StorageError.retryAfter(" 2 "), 2); assert.equal(StorageError.retryAfter("0"), 0); assert.equal(StorageError.retryAfter("1.5"), 1.5); assert.equal(StorageError.retryAfter("120"), 120);
    assert.equal(StorageError.retryAfter("Wed, 01 Jan 2031 00:00:09 GMT", now), 9); assert.equal(StorageError.retryAfter("Wed, 01 Jan 2031 00:00:00 GMT", now + 5000), 0, "a date already past: no wait");
    for (const bad of ["121", "86400", "-1", "", "soon", "1e3", "NaN", "Infinity", "7; drop", "<b>7</b>", "9".repeat(80), null, undefined, 7, {}, "Thu, 01 Jan 2032 00:00:00 GMT"]) assert.equal(StorageError.retryAfter(bad, now), null, String(bad));
  });

  test("details: only all, rows, max, min, path and reason, each checked; never the server's text", () => {
    const { StorageError } = storage(), d = (raw) => { const r = StorageError.fabricDetails(raw); return r === null ? null : plain(r); };
    assert.deepEqual(d({ path: "$", reason: "bounded", all: true }), { all: true, path: "$", reason: "bounded" });
    assert.deepEqual(d({ rows: 120000, max: 50000, all: true }), { all: true, rows: 120000, max: 50000 });
    assert.deepEqual(d({ min: 1, max: 5000, path: "rowsPerPage", reason: "range" }), { max: 5000, min: 1, path: "rowsPerPage", reason: "range" });
    assert.deepEqual(d({ all: "true", rows: "12", max: 1.5, min: -1, path: "<img src=x>", reason: "not a code!", message: "raw text", stack: "at x", field: "Cost", query: { a: 1 } }), null, "nothing usable: nothing kept");
    assert.deepEqual(d({ all: true, message: "secret", path: "a".repeat(101), reason: "<script>" }), { all: true });
    for (const bad of [null, undefined, "x", 5, [], [{ all: true }]]) assert.equal(d(bad), null);
  });

  test("a Fabric refusal carries cause.retryAfter and cause.details; code, status, serverCode and message are as before", async () => {
    const { ApiAdapter } = storage(); let next = null;
    const adapter = new ApiAdapter({ baseUrl: "https://jarc.example.test/api/v1", fetch: async () => next, device: { keys: {} } });
    next = answer(429, { error: { code: "RATE_LIMITED", message: "Too many requests from 10.0.0.7", details: { reason: "rate", note: "<b>x</b>" } } }, { "Retry-After": "7" });
    let e = await fails(adapter, "GET", "/fabric/inventory/records?window=all");
    assert.equal(e.code, "RATE_LIMITED"); assert.deepEqual(plain(e.cause), { status: 429, serverCode: "RATE_LIMITED", retryAfter: 7, details: { reason: "rate" } });
    assert.doesNotMatch(`${e.message} ${JSON.stringify(e.cause)} ${JSON.stringify(e.details ?? null)}`, /10\.0\.0\.7|<b>/, "the server's text is never kept");
    next = answer(503, { error: { code: "FABRIC_BUSY", message: "busy" } }, { "retry-after": "2" });
    e = await fails(adapter, "GET", "/fabric/sales/count?window=all");
    assert.equal(e.code, "SERVICE_UNAVAILABLE"); assert.deepEqual(plain(e.cause), { status: 503, serverCode: "FABRIC_BUSY", retryAfter: 2 });
    next = answer(422, { error: { code: "FABRIC_RANGE_TOO_LARGE", message: "x", details: { rows: 120000, max: 50000, all: true } } });
    e = await fails(adapter, "GET", "/fabric/sales/records?window=all&q=A");
    assert.equal(e.code, "VALIDATION_ERROR"); assert.deepEqual(plain(e.cause), { status: 422, serverCode: "FABRIC_RANGE_TOO_LARGE", details: { all: true, rows: 120000, max: 50000 } });
    next = answer(400, { error: { code: "VALIDATION_ERROR", message: "x", details: { path: "$", reason: "bounded", all: true } } });
    e = await fails(adapter, "GET", "/fabric/sales/records?window=all&filter=abc");
    assert.deepEqual(plain(e.cause), { status: 400, serverCode: "VALIDATION_ERROR", details: { all: true, path: "$", reason: "bounded" } }); assert.equal(e.details, undefined);
    // Outside Fabric Data nothing is added but the wait (when the server names one); an unusable header adds nothing.
    next = answer(429, { error: { code: "RATE_LIMITED", details: { all: true, rows: 5 } } }, { "Retry-After": "600" });
    e = await fails(adapter, "GET", "/boards");
    assert.deepEqual(plain(e.cause), { status: 429, serverCode: "RATE_LIMITED" });
    next = answer(503, { error: { code: "SERVICE_UNAVAILABLE" } }, { "Retry-After": "30" });
    e = await fails(adapter, "PUT", "/fabric/preferences", "{}");
    assert.deepEqual(plain(e.cause), { status: 503, serverCode: "SERVICE_UNAVAILABLE", retryAfter: 30 }); assert.equal(e.unconfirmed, undefined, "the app's own 503 stays a confirmed failure");
  });
});

describe("Fabric Data fixes: waits follow the server's Retry-After", () => {
  const paced = (options) => { const env = load(), clock = fakeClock(), B = env.FabricRequestBudget; B.CLOCK = clock; B.JITTER_MS = [100, 400]; return { env, clock, B, be: backend(options) }; };

  test("a refused request is asked again only after the server's wait plus jitter; meanwhile nothing else is sent either", async () => {
    const { env, clock, be } = paced({ totals: { inventory: 600, sales: 1 }, prefs: new Map([["u1", 600]]), refuse: (p, nth) => (nth === 2 ? refused("RATE_LIMITED", 429, { retryAfter: 7 }) : null) });
    const { x } = await ready(env, be); await settle(20);
    assert.equal(be.records().length, 2); assert.equal(x.budget().pausedFor(), 7250, "7 s from the server + 250 ms of jitter (the clock's random is 0.5)");
    assert.equal(x.progressText(), "Loading 200 of 600… The server asked to slow down: continuing in 8 s.");
    // Anyone's request waits for the same pause: here a value list asked for meanwhile.
    const schemas = be.of("/fabric/inventory/schema").length; let other = "waiting";
    x.getJson("/fabric/inventory/schema").then(() => { other = "answered"; });
    await clock.advance(7249);
    assert.equal(be.records().length, 2, "not one millisecond earlier than the server said"); assert.equal(be.of("/fabric/inventory/schema").length, schemas); assert.equal(other, "waiting");
    await clock.advance(1); await until(() => !x.records.loading);
    assert.deepEqual(be.records().map((q) => q.get("cursor")), [null, "c200", "c200", "c400"], "the refused request again, then on");
    assert.deepEqual(ids(x), expectIds(0, 600)); assert.equal(other, "answered"); assert.equal(x.progress, null);
  });

  test("the server keeps refusing: after the waits it asked for, the page stops as 'paused' with what it has; Retry goes on when the server allows", async () => {
    let refusing = true;
    const { env, clock, be } = paced({ totals: { inventory: 600, sales: 1 }, prefs: new Map([["u1", 600]]), refuse: (p, nth) => (refusing && nth >= 2 ? refused("RATE_LIMITED", 429, { retryAfter: 20 }) : null) });
    const { x, panel } = await ready(env, be); await settle(20);
    assert.equal(be.records().length, 2);
    await clock.advance(20249); assert.equal(be.records().length, 2); await clock.advance(1); await until(() => !x.records.loading);
    // Two waits of 20.25 s would be more than 30 s of waiting for one page: it stops instead, and says so.
    assert.equal(be.records().length, 3); assert.equal(x.items.length, 200);
    const html = x.html();
    assert.match(html, /<strong>Loaded 200 of 600 requested — incomplete\.<\/strong>/);
    assert.match(html, /Paused: the server asked to slow down \(it asked to wait about 21 s\)\. Nothing more is requested until you choose Retry; it then continues as soon as the server allows\./);
    assert.match(String(panel.announced), /Paused: the server asked to slow down/);
    assert.doesNotMatch(html, /try again in 3|in 5 s|in 10 s/i, "no fixed waits");
    await clock.advance(60000); assert.equal(be.records().length, 3, "nothing is asked on its own while paused");
    // Retry right after another refusal: the request waits in the budget until the server's time has passed.
    refusing = true; x.onAction("fabric-x-resume", { dataset: { ds: "inventory" } }); await settle(20);
    assert.equal(be.records().length, 4); assert.equal(x.budget().pausedFor(), 20250);
    refusing = false;
    await clock.advance(20249); assert.equal(be.records().length, 4); await clock.advance(1); await until(() => !x.records.loading && x.items.length === 600);
    assert.deepEqual(be.records().slice(4).map((q) => q.get("cursor")), ["c200", "c400"]); assert.deepEqual(ids(x), expectIds(0, 600));
    assert.doesNotMatch(x.html(), /Paused|incomplete/);
  });

  test("refused on a page's first request every time: 'Loading is paused' with Try again, which waits for the server's time too", async () => {
    let refusing = true;
    const { env, clock, be } = paced({ refuse: () => (refusing ? refused("RATE_LIMITED", 429, { retryAfter: 4 }) : null) });
    const { x } = await ready(env, be); await settle(20);
    for (let i = 0; i < 2; i += 1) { await clock.advance(4250); await settle(20); }
    await until(() => !x.records.loading);
    assert.equal(be.records().length, 3); assert.equal(x.records.error.kind, "paused"); assert.equal(x.records.error.code, "RATE_LIMITED");
    const html = x.html();
    assert.match(html, /Loading is paused/); assert.match(html, /Paused: the server asked to slow down \(it asked to wait about 5 s\)\. Nothing more is requested until you choose Try again; it then continues as soon as the server allows\./);
    assert.match(html, /data-action="fabric-x-retry"/);
    refusing = false; x.onAction("fabric-x-retry", { dataset: { ds: "inventory" } }); await settle(20);
    assert.equal(be.records().length, 3, "Try again pressed at once still waits for the server's time");
    await clock.advance(4250); await until(() => !x.records.loading && x.items.length === 200);
    assert.equal(be.records().length, 4); assert.equal(x.records.error, null);
  });

  test("'needs a narrower range' is said only when the server says so (details.all); any other refused filter keeps the usual message", async () => {
    const env = load(); let details;
    const be = backend({ refuse: (p) => (p.includes("q=") ? refused(details.code, details.status, details.extra) : null) });
    env.FabricDataPanel.now = () => new Date("2031-02-01T12:00:00Z");
    const { x } = await ready(env, be);
    const ask = async (d, q) => { details = d; x.setQuery({ q }); await settle(30); return x.html(); };
    let html = await ask({ code: "VALIDATION_ERROR", status: 400, extra: { details: { path: "$", reason: "bounded", all: true } } }, "A");
    assert.match(html, /This search or filter needs a narrower range: it can(&#39;|')t run across all records\. Choose a date range \(up to 92 days\) or an exact company \(Company equals\), then try again\./);
    assert.match(html, /data-action="fabric-x-latest-window"[^>]*>Use the 92 days up to the latest source date</);
    html = await ask({ code: "VALIDATION_ERROR", status: 400, extra: {} }, "AB");
    assert.doesNotMatch(html, /narrower range|across all records|fabric-x-latest-window/); assert.notEqual(x.records.error.all, true); assert.equal(x.records.error.code, "VALIDATION_ERROR");
    assert.match(html, /data-action="fabric-x-retry"/, "the usual error, with Try again");
    html = await ask({ code: "VALIDATION_ERROR", status: 400, extra: { details: { path: "filter.items[0].value", reason: "type" } } }, "ABC");
    assert.doesNotMatch(html, /narrower range|across all records|fabric-x-latest-window/, "a refusal about something else is not turned into a range problem");
    html = await ask({ code: "FABRIC_RANGE_TOO_LARGE", status: 422, extra: { details: { rows: 120000, max: 50000, all: true } } }, "ABCD");
    assert.match(html, /This search or filter can(&#39;|')t run across all records: more than 50,000 rows would have to be read\. Choose /);
    html = await ask({ code: "FABRIC_RANGE_TOO_LARGE", status: 422, extra: {} }, "ABCDE");
    assert.match(html, /can(&#39;|')t run across all records: too many rows would have to be read\./);
  });
});

describe("Fabric Data fixes: one request budget for everything the page asks", () => {
  const defer = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
  function budget(env) { const clock = fakeClock(); return { clock, b: new env.FabricRequestBudget(clock) }; }

  test("the numbers: 2 at once and 24 in any 10.5 s, below the server's 3 and 30 in 10 s (which are not changed here)", () => {
    const B = load().FabricRequestBudget; // read before the harness shortens the waits: the pacing numbers are never touched
    assert.deepEqual([B.MAX_IN_FLIGHT, B.PER_WINDOW, B.WINDOW_MS, B.MARGIN_MS], [2, 24, 10000, 500]);
  });

  test("throttling: never more than 2 running, never more than 24 started in any 10.5 s, in the order asked", async () => {
    const env = load(), { clock, b } = budget(env), started = [], open = [];
    const results = Array.from({ length: 60 }, (_, i) => b.run(() => { started.push([i, clock.now()]); const d = defer(); open.push(d); return d.promise; }));
    await settle(0);
    assert.equal(started.length, 2, "two at once");
    const answerAll = async () => { while (open.length) { open.shift().resolve("ok"); await settle(0); } };
    await answerAll();
    assert.equal(started.length, 24, "the 25th waits for the window, however fast the answers come"); assert.equal(clock.nextIn(), 10500);
    await clock.advance(10499); assert.equal(started.length, 24);
    await clock.advance(1); await answerAll(); assert.equal(started.length, 48);
    await clock.advance(10500); await answerAll(); assert.equal(started.length, 60);
    assert.deepEqual(await Promise.all(results), Array(60).fill("ok"));
    assert.deepEqual(started.map(([i]) => i), Array.from({ length: 60 }, (_, i) => i), "first asked, first sent");
    // Any 10.5 s holds at most 24 starts (and so any 10 s the server measures holds fewer than its 30).
    const times = started.map(([, t]) => t);
    for (let i = 0; i < times.length; i += 1) assert.ok(times.filter((t) => t >= times[i] && t < times[i] + 10500).length <= 24);
    // Slow answers: a third request waits for a free place, not for time.
    const slow = budget(env), running = [];
    for (let i = 0; i < 3; i += 1) slow.b.run(() => { const d = defer(); running.push(d); return d.promise; });
    await settle(0); assert.equal(running.length, 2); assert.equal(slow.clock.pending(), 0, "no timer: it starts when a place is free");
    running[0].resolve(); await settle(0); assert.equal(running.length, 3); assert.equal(slow.b.inFlight, 2);
  });

  test("cancellation: a waiting request is never sent and uses nothing; a running one gives its place back at once", async () => {
    const env = load(), { clock, b } = budget(env), sent = [], open = [];
    const ask = (name, signal) => b.run(() => { sent.push(name); const d = defer(); open.push(d); return d.promise; }, { signal }).then((v) => `${name}:${v}`, (e) => `${name}:${e.name}`);
    const c1 = new AbortController(), c3 = new AbortController(), c4 = new AbortController();
    const a = ask("a", c1.signal), bb = ask("b"), c = ask("c", c3.signal), d = ask("d", c4.signal), e = ask("e");
    await settle(0); assert.deepEqual(sent, ["a", "b"]);
    c3.abort(); assert.equal(await c, "c:AbortError"); // waiting: dropped
    c1.abort(); assert.equal(await a, "a:AbortError"); // running: its place is free for the next in line
    await settle(0);
    assert.deepEqual(sent, ["a", "b", "d"], "c was never sent"); assert.equal(b.inFlight, 2); assert.equal(b.sent.length, 3, "a cancelled wait is not counted against the rate");
    open[0].resolve("late"); await settle(0); // the aborted request's own answer arriving later changes nothing
    assert.equal(b.inFlight, 2); assert.deepEqual(sent, ["a", "b", "d"]);
    open[1].resolve("ok"); assert.equal(await bb, "b:ok"); await settle(0); assert.deepEqual(sent, ["a", "b", "d", "e"]);
    c4.abort(); assert.equal(await d, "d:AbortError"); open[3].resolve("ok"); assert.equal(await e, "e:ok");
    assert.equal(b.inFlight, 0); assert.equal(b.queue.length, 0); assert.equal(clock.pending(), 0);
    const gone = new AbortController(); gone.abort();
    assert.equal(await ask("f", gone.signal), "f:AbortError"); assert.deepEqual(sent, ["a", "b", "d", "e"], "already cancelled: never queued");
  });

  test("a 429 or a busy 503 pauses the whole budget for the server's Retry-After plus jitter; other failures don't", async () => {
    const env = load(), B = env.FabricRequestBudget; B.JITTER_MS = [100, 400];
    const { clock, b } = budget(env), sent = [];
    const ask = (name, outcome) => b.run(() => { sent.push(name); return outcome ? Promise.reject(outcome) : Promise.resolve(name); }).catch((e) => e.code);
    assert.equal(await ask("a", refused("RATE_LIMITED", 429, { retryAfter: 3 })), "RATE_LIMITED");
    assert.equal(b.pausedFor(), 3250);
    const waits = []; const later = b.run(() => { sent.push("b"); return Promise.resolve("b"); }, { onWait: (ms) => waits.push(ms) }); ask("c");
    await settle(0); assert.deepEqual(sent, ["a"]); assert.ok(waits.length >= 1 && waits.every((ms) => ms === 3250), "the caller is told how long");
    await clock.advance(3249); assert.deepEqual(sent, ["a"]);
    await clock.advance(1); assert.equal(await later, "b"); assert.deepEqual(sent, ["a", "b", "c"]);
    assert.equal(await ask("d", refused("FABRIC_BUSY", 503, { retryAfter: 2 })), "FABRIC_BUSY"); assert.equal(b.pausedFor(), 2250);
    await clock.advance(2250);
    assert.equal(await ask("e", refused("SERVICE_UNAVAILABLE", 503)), "SERVICE_UNAVAILABLE"); assert.equal(b.pausedFor(), 0, "an ordinary failure is not a request to slow down");
    // Without a usable Retry-After: a whole window for 429 (never earlier than the server could accept), 2 s for busy.
    const plainB = load().FabricRequestBudget; assert.deepEqual([plainB.LIMITED_WAIT_MS, plainB.BUSY_WAIT_MS], [1, 1], "(shortened by the test harness)");
    const src = fs.readFileSync(path.join(ASSETS, "FabricExplorer.js"), "utf8");
    assert.match(src, /static LIMITED_WAIT_MS = 10000;/); assert.match(src, /static BUSY_WAIT_MS = 2000;/); assert.match(src, /static JITTER_MS = \[100, 400\];/);
    assert.doesNotMatch(src, /RETRY_WAITS|PACE_MS|PACE_FREE/, "no fixed 3/5/10 s waits remain");
  });

  test("rows, total, schema and status of every dataset go through the person's one budget; the setting is asked once and is not part of it", async () => {
    const env = load(), be = backend({ totals: { inventory: 450, sales: 30 } });
    const { x, panel } = await ready(env, be); const sales = panel.explorers.sales;
    assert.equal(sales.budget(), x.budget(), "two datasets, one budget"); assert.equal(env.FabricExplorer.budget(panel), x.budget());
    const data = () => be.calls.filter(([, p]) => !p.startsWith("/fabric/preferences") && !p.startsWith("/fabric/saved-filters")).length;
    assert.equal(x.budget().sent.length, data()); assert.equal(data(), 4, "status, schema, rows, total");
    show(panel, "sales"); await settle(40);
    assert.equal(x.budget().sent.length, data()); assert.equal(data(), 7, "+ the other dataset's schema, rows and total");
    assert.equal(gets(be).length, 1, "the page size is asked once for the page, not per dataset");
    // The value picker's requests too (the explorer's get hook).
    await sales.get("/fabric/sales/schema"); assert.equal(x.budget().sent.length, data());
    // Another person signed in on the same page: their own budget (the server's limit is per person).
    const mine = x.budget(); panel.c.model.me = "user:u2";
    assert.notEqual(x.budget(), mine); assert.equal(x.budget().sent.length, 0);
  });

  test("rapid page-size, filter and dataset changes under a tight budget: only the last one loads; nothing of an abandoned load is sent later", async () => {
    const env = load(), clock = fakeClock(), B = env.FabricRequestBudget;
    B.CLOCK = clock; B.PER_WINDOW = 3; // this test's budget: 3 requests in any 10.5 s
    const be = backend({ totals: { inventory: 1000, sales: 250 }, prefs: new Map([["u1", 600]]) });
    const { x, panel } = await ready(env, be); const sales = panel.explorers.sales; await settle(20);
    // status, schema and the first 200 rows used the window: the next rows and the total wait in the budget.
    assert.equal(be.records().length, 1); assert.equal(be.of("/fabric/inventory/count").length, 0); assert.equal(x.budget().queue.length, 2);
    x.setQuery({ q: "A" }); await settle(10);                                   // a filter…
    x.onKeydown(key("inventory", "Enter", "250")); await settle(20);            // …a page size (saved at once: not part of the budget)…
    assert.equal(be.prefs.get("u1"), 250);
    x.setQuery({ q: "AB" }); await settle(10);                                  // …another filter…
    assert.equal(x.budget().queue.length, 1, "each change cancelled what the one before had waiting");
    show(panel, "sales"); await settle(20);                                     // …and another dataset.
    assert.equal(x.budget().queue.length, 1); assert.equal(x.records.loading, false);
    const sentBefore = be.calls.length;
    for (let i = 0; i < 4 && (sales.records.loading || !sales.items.length || !sales.total); i += 1) { await clock.advance(10500); await settle(20); }
    await until(() => !sales.records.loading && sales.items.length === 250);
    const later = be.calls.slice(sentBefore).map(([m, p]) => `${m} ${p.split("?")[0]}`);
    assert.deepEqual(later, ["GET /fabric/sales/schema", "GET /fabric/sales/records", "GET /fabric/sales/records", "GET /fabric/sales/count"], "only the dataset on screen, in order");
    assert.equal(be.records("inventory").length, 1, "no inventory request of an abandoned load was ever sent"); assert.equal(be.of("/fabric/inventory/count").length, 0);
    assert.deepEqual(be.records("sales").map((q) => [q.get("limit"), q.get("cursor")]), [["200", null], ["50", "c200"]]);
    assert.match(range(sales.html()), /^Page 1 · Rows 1–250 of 250 · up to 250 per page · end of the results$/);
    assert.equal(x.budget().queue.length, 0); assert.equal(x.budget().inFlight, 0);
  });
});

describe("Fabric Data fixes: the Rows per page field", () => {
  test("Enter while an input method is composing is not an entry; the same key afterwards is", async () => {
    const be = backend(); const { x } = await ready(load(), be);
    for (const extra of [{ isComposing: true }, { keyCode: 229 }]) { const e = key("inventory", "Enter", "400", extra); x.onKeydown(e); await settle(20); assert.equal(puts(be).length, 0); assert.notEqual(e.prevented, true); }
    x.onKeydown(key("inventory", "Enter", "400")); await settle(40);
    assert.equal(puts(be).length, 1); assert.equal(x.pageSize, 400);
  });

  test("leaving the field by pressing a button: the entry waits for the click, then is applied once (the button isn't replaced under the pointer)", async () => {
    const be = backend(); const { x } = await ready(load(), be);
    x.onInput(input("inventory", "350"));
    x.pointerDown = true;                       // pointerdown on a toolbar button: the field loses focus (change) before the click
    assert.equal(x.applyRowsSoon("350"), false); await settle(20);
    assert.equal(puts(be).length, 0, "nothing is saved (and nothing redrawn) between the press and the release");
    assert.equal(x.pendingRows, "350");
    x.pointerDown = false; x.flushRows(); await settle(40); // right after the click
    assert.deepEqual(puts(be).map(([, , b]) => plain(b)), [{ rowsPerPage: 350 }]); assert.equal(x.pageSize, 350); assert.equal(x.pendingRows, null);
    x.flushRows(); await settle(20); assert.equal(puts(be).length, 1, "applied once");
    // The click was Reset (it dealt with the field itself): the waiting entry is dropped, not applied on top of it.
    x.onInput(input("inventory", "120")); x.pointerDown = true; x.applyRowsSoon("120");
    x.onAction("fabric-x-rows-reset", { dataset: { ds: "inventory" } }); x.pointerDown = false; x.flushRows(); await settle(40);
    assert.deepEqual(puts(be).map(([, , b]) => plain(b)), [{ rowsPerPage: 350 }, { rowsPerPage: null }]); assert.equal(x.pageSize, 200);
  });

  test("messages are in the page's one live region: the field's message has no role of its own, and is said once", async () => {
    const be = backend(); const { x, panel } = await ready(load(), be);
    const said = []; const announce = panel.announce.bind(panel); panel.announce = (t) => { said.push(t); return announce(t); };
    x.onKeydown(key("inventory", "Enter", "0")); await settle(20);
    x.onChange(input("inventory", "0")); await settle(20); // Enter, then leaving the field with the same entry
    const html = x.html();
    assert.match(html, /<span class="fx-rows__msg is-error" id="fabric-inventory-limit-msg">[^<]+<\/span>/);
    assert.doesNotMatch(html, /fx-rows__msg[^>]*role=/);
    assert.equal(said.filter((t) => /Nothing was changed/.test(t)).length, 1, "announced once, not once per event");
  });

  test("aria-invalid marks a refused ENTRY only: also when the server says the number itself is not acceptable; never a failed or unconfirmed save", async () => {
    let failure = null;
    const be = backend({ prefs: new Map([["u1", 300]]), putFail: () => failure });
    const { x } = await ready(load(), be);
    failure = be.error("VALIDATION_ERROR", 400);
    x.onKeydown(key("inventory", "Enter", "400")); await settle(30);
    assert.match(rowsMsg(x.html()), /the server didn't accept that number\. Nothing was changed: still 300 per page\.$/); assert.match(field(x.html()), /aria-invalid="true"/);
    failure = be.error("SERVICE_UNAVAILABLE", 503);
    x.onKeydown(key("inventory", "Enter", "450")); await settle(30);
    assert.match(rowsMsg(x.html()), /^Couldn't save 450 rows per page/); assert.equal(valueOf(x.html()), "450"); assert.doesNotMatch(field(x.html()), /aria-invalid/);
    x.onKeydown(key("inventory", "Enter", "abc")); await settle(10);
    assert.match(field(x.html()), /aria-invalid="true"/);
  });

  test("the 'pointer is down' flag can't stay stuck: a cancelled pointer, the window losing focus and the next key press clear it, and a waiting entry is applied", async () => {
    const env = load(), be = backend(), onDocument = [], onWindow = [];
    env.document.addEventListener = (name, fn) => { onDocument.push([name, fn]); };
    env.get("window").addEventListener = (name, fn) => { onWindow.push([name, fn]); };
    const { x } = await ready(env, be);
    const quiet = { key: "Shift", target: { closest: () => null, dataset: {} } };
    const fire = (list, name) => { for (const [n, fn] of list) if (n === name) fn(quiet); };
    for (const [list, name] of [[onDocument, "pointercancel"], [onWindow, "blur"], [onDocument, "keydown"]]) {
      assert.ok(list.some(([n]) => n === name), `listens to ${name}`);
      fire(onDocument, "pointerdown"); assert.equal(x.pointerDown, true);
      fire(list, name); await settle(20);
      assert.equal(x.pointerDown, false, `${name} clears it`);
    }
    // An entry that was waiting for a release that never came is applied by the next key press (once).
    x.onInput(input("inventory", "350")); fire(onDocument, "pointerdown");
    assert.equal(x.applyRowsSoon("350"), false); await settle(20); assert.equal(puts(be).length, 0);
    fire(onDocument, "keydown"); await settle(40);
    assert.deepEqual(puts(be).map(([, , b]) => plain(b)), [{ rowsPerPage: 350 }]); assert.equal(x.pageSize, 350); assert.equal(x.pointerDown, false);
  });
});

describe("Fabric Data fixes: a Retry-After longer than this page waits on its own is never cut short", () => {
  const paced = (options) => { const env = load(), clock = fakeClock(), B = env.FabricRequestBudget; B.CLOCK = clock; B.JITTER_MS = [100, 400]; B.LIMITED_WAIT_MS = 10000; B.BUSY_WAIT_MS = 2000; return { env, clock, B, be: backend(options) }; };
  function storage() {
    const window = { location: { search: "", origin: "https://jarc.example.test" } };
    const context = vm.createContext({ window, console, URL, URLSearchParams, AbortController, setTimeout, clearTimeout, Date, CustomEvent: class CustomEvent {} });
    vm.runInContext(fs.readFileSync(path.join(ASSETS, "StorageService.js"), "utf8"), context);
    return window;
  }

  test("StorageService: '121', '300' or a date more than 120 s ahead is marked as longer than the cap (Fabric Data only); negative and garbage values are still ignored", async () => {
    const { StorageError, ApiAdapter } = storage(), now = Date.parse("2031-01-01T00:00:00Z");
    for (const over of ["121", "300", "86400", "120.5", " 600 ", "Wed, 01 Jan 2031 00:02:01 GMT", "Thu, 01 Jan 2032 00:00:00 GMT"]) assert.equal(StorageError.retryAfterOver(over, now), true, over);
    for (const not of ["120", "7", "0", "-1", "-300", "", "soon", "1e3", "NaN", "Infinity", "7; drop", "<b>300</b>", "9".repeat(80), null, undefined, 300, {}, "Wed, 01 Jan 2031 00:02:00 GMT", "Wed, 01 Jan 2031 00:00:09 GMT"]) assert.equal(StorageError.retryAfterOver(not, now), false, String(not));
    // retryAfter() itself is unchanged: a number only up to 120 s.
    assert.equal(StorageError.retryAfter("121", now), null); assert.equal(StorageError.retryAfter("120", now), 120);
    const answer = (status, body, headers = {}) => ({ ok: false, status, headers: { get: (k) => headers[Object.keys(headers).find((h) => h.toLowerCase() === String(k).toLowerCase())] ?? null }, json: async () => body });
    let next = null; const adapter = new ApiAdapter({ baseUrl: "https://jarc.example.test/api/v1", fetch: async () => next, device: { keys: {} } });
    const cause = async (p) => { try { await adapter.request("GET", p); } catch (error) { return plain(error.cause); } throw new Error("expected a failure"); };
    next = answer(429, { error: { code: "RATE_LIMITED" } }, { "Retry-After": "300" });
    assert.deepEqual(await cause("/fabric/inventory/records?window=all"), { status: 429, serverCode: "RATE_LIMITED", retryAfterOver: true });
    assert.deepEqual(await cause("/boards"), { status: 429, serverCode: "RATE_LIMITED" }, "outside Fabric Data nothing is added");
    next = answer(503, { error: { code: "FABRIC_BUSY" } }, { "retry-after": "121" });
    assert.deepEqual(await cause("/fabric/sales/count?window=all"), { status: 503, serverCode: "FABRIC_BUSY", retryAfterOver: true });
    for (const header of ["-300", "soon", "1e9"]) { next = answer(429, { error: { code: "RATE_LIMITED" } }, { "Retry-After": header }); assert.deepEqual(await cause("/fabric/inventory/records?window=all"), { status: 429, serverCode: "RATE_LIMITED" }, header); }
    next = answer(429, { error: { code: "RATE_LIMITED" } }, { "Retry-After": "120" });
    assert.deepEqual(await cause("/fabric/inventory/records?window=all"), { status: 429, serverCode: "RATE_LIMITED", retryAfter: 120 });
  });

  test("a later request refused with a wait above the cap: the page stops as paused AT ONCE with what it has; nothing is asked again on its own; Retry is the person's", async () => {
    let refusing = true;
    const { env, clock, be } = paced({ totals: { inventory: 600, sales: 1 }, prefs: new Map([["u1", 600]]), refuse: (p, nth) => (refusing && nth >= 2 ? refused("RATE_LIMITED", 429, { retryAfterOver: true }) : null) });
    const { x, panel } = await ready(env, be); await until(() => !x.records.loading);
    assert.equal(be.records().length, 2, "the refused request was not asked a second time"); assert.equal(x.items.length, 200);
    assert.equal(x.budget().pausedFor(), 120250, "everything waits at least the cap (120 s + jitter), never the 10 s stand-in");
    const html = x.html();
    assert.match(html, /<strong>Loaded 200 of 600 requested — incomplete\.<\/strong>/);
    assert.match(html, /Paused: the server asked to slow down \(it asked to wait more than 2 minutes\)\. Nothing more is requested until you choose Retry; wait a few minutes first, or the server may refuse again\./);
    assert.match(String(panel.announced), /Paused: the server asked to slow down/);
    await clock.advance(10 * 60 * 1000); await settle(20);
    assert.equal(be.records().length, 2, "ten minutes later: still nothing was asked without the person");
    refusing = false; x.onAction("fabric-x-resume", { dataset: { ds: "inventory" } }); await until(() => !x.records.loading && x.items.length === 600);
    assert.deepEqual(be.records().slice(2).map((q) => q.get("cursor")), ["c200", "c400"]); assert.doesNotMatch(x.html(), /Paused|incomplete/);
  });

  test("the first request of a page, and the total, refused with a wait above the cap: 'Loading is paused' with Try again; the total is not asked a second time", async () => {
    let refusing = true, counts = 0;
    const { env, clock, be } = paced({ refuse: () => (refusing ? refused("FABRIC_BUSY", 503, { retryAfter: 300 }) : null), count: () => { counts += 1; return refused("RATE_LIMITED", 429, { retryAfterOver: true }); } });
    const { x } = await ready(env, be); await until(() => !x.records.loading);
    assert.equal(be.records().length, 1); assert.equal(x.records.error.kind, "paused");
    assert.match(x.html(), /Loading is paused/); assert.match(x.html(), /it asked to wait more than 2 minutes\)\. Nothing more is requested until you choose Try again;/);
    await clock.advance(10 * 60 * 1000); await settle(20); assert.equal(be.records().length, 1);
    refusing = false; x.onAction("fabric-x-retry", { dataset: { ds: "inventory" } }); await until(() => !x.records.loading && x.items.length === 200);
    await clock.advance(10 * 60 * 1000); await settle(20);
    assert.equal(counts, 1, "the total was asked once and not again on its own"); assert.match(range(x.html()), /total not available \(Refresh to ask again\)/);
  });
});

describe("Fabric Data fixes: the request budget's clock only moves forward", () => {
  test("the computer's clock set back an hour doesn't stall the queue: the window and the pauses are measured with performance.now()", async () => {
    const env = load(), B = env.FabricRequestBudget; let perf = 50000;
    env.context.performance = { now: () => perf };
    assert.equal(B.CLOCK.now(), 50000, "the default clock is the monotonic one when the browser has it");
    B.PER_WINDOW = 1;
    const b = new B(), sent = [], realNow = Date.now;
    b.run(() => { sent.push("a"); return Promise.resolve(); }); await settle(0);
    b.note(refused("RATE_LIMITED", 429, { retryAfter: 3 }));
    try {
      Date.now = () => realNow() - 3600000; // the system clock steps back an hour
      perf += 10501;                        // 10.5 s really passed: the window is free again and the pause is over
      assert.equal(b.delay(), 0); assert.equal(b.pausedFor(), 0);
      b.run(() => { sent.push("b"); return Promise.resolve(); });
      assert.deepEqual(sent, ["a", "b"], "sent at once, not an hour later");
    } finally { Date.now = realNow; }
    // Without performance (an old browser, these tests' vm): the system clock, as before.
    delete env.context.performance;
    assert.ok(Math.abs(B.CLOCK.now() - Date.now()) < 1000);
  });
});

describe("Fabric Data fixes: an unconfirmed save that lands later", () => {
  test("the save times out, the setting read back is still the old one, the save then lands: Refresh reads it again and the page uses it (rows, field and label agree)", async () => {
    const TIMEOUT = () => Object.assign(new Error("late"), { code: "SERVICE_UNAVAILABLE", unconfirmed: true, cause: {} });
    const { be, held } = heldSave({ totals: { inventory: 1000, sales: 1 }, prefs: new Map([["u1", 300]]) });
    const { x } = await ready(load(), be);
    x.onKeydown(key("inventory", "Enter", "400")); await settle(10);
    held.put.fail(TIMEOUT()); await settle(40);
    assert.match(rowsMsg(x.html()), /wasn't confirmed, and the server still holds 300: this page keeps 300 per page\./);
    assert.equal(x.prefs().unconfirmed, true); assert.equal(x.pageSize, 300); assert.equal(gets(be).length, 2);
    be.prefs.set("u1", 400); // the request reaches the server after the page read the setting back
    x.refresh(); await until(() => x.items.length === 400 && !x.records.loading); await settle(20);
    const html = x.html();
    assert.equal(gets(be).length, 3, "Refresh read the setting again");
    assert.equal(valueOf(html), "400"); assert.match(range(html), /^Page 1 · Rows 1–400 of 1,000 · up to 400 per page · more available$/); assert.deepEqual(ids(x), expectIds(0, 400));
    assert.equal(rowsMsg(html), ""); assert.doesNotMatch(field(html), /aria-invalid/); assert.equal(x.prefs().unconfirmed, false);
    const asked = gets(be).length; x.refresh(); await until(() => !x.records.loading); await settle(20);
    assert.equal(gets(be).length, asked, "confirmed now: Refresh no longer asks the setting");
  });
});

describe("Fabric Data fixes: a saved number above the server's current limit", () => {
  test("storedOutOfRange: said once next to the field (and read out once); the default is used; typing a number clears it", async () => {
    const be = backend(), real = be.adapter.request;
    be.adapter.request = async (m, p, b) => { const data = await real(m, p, b); return m === "GET" && p === "/fabric/preferences" ? { ...data, storedOutOfRange: true } : data; };
    const { x, panel } = panelOn(load(), be); const sales = panel.explorers.sales;
    const heard = [], announce = panel.announce.bind(panel); panel.announce = (t) => { heard.push(t); return announce(t); };
    panel.ensure(); await settle(40);
    const said = "Your saved rows per page is above the current limit of 5,000, so 200 (the default) is used. Enter a number to save a new one.";
    assert.equal(rowsMsg(x.html()), said); assert.equal(heard.filter((t) => t === said).length, 1, "read out once");
    assert.doesNotMatch(x.html(), /fx-rows__msg is-error/); assert.doesNotMatch(field(x.html()), /aria-invalid/);
    assert.equal(x.pageSize, 200); assert.equal(valueOf(x.html()), "200"); assert.equal(be.records()[0].get("limit"), "200");
    show(panel, "sales"); await settle(40);
    assert.equal(rowsMsg(sales.html()), "", "once: not again on the next dataset");
    show(panel, "inventory"); await settle(20);
    assert.equal(heard.filter((t) => t === said).length, 1);
    x.onInput(input("inventory", "350")); assert.equal(rowsMsg(x.html()), "", "it goes when the person types");
    x.onKeydown(key("inventory", "Enter", "350")); await settle(40);
    assert.equal(rowsMsg(x.html()), "Saved: 350 rows per page is your default for every Fabric dataset."); assert.equal(be.prefs.get("u1"), 350);
    // An answer without the flag (or with a number in use) says nothing.
    const plainBe = backend({ prefs: new Map([["u1", 300]]) }); const t = await ready(load(), plainBe);
    assert.equal(rowsMsg(t.x.html()), ""); assert.equal(load().FabricExplorer.readPrefs({ rowsPerPage: 300, defaultRowsPerPage: 200, maxRowsPerPage: 5000, storedOutOfRange: true }).outOfRange, false);
  });
});

describe("Fabric Data fixes: leaving the Fabric Data screen", () => {
  // The app shows another screen (boards, home…): controller.model.screen is no longer "fabric".
  function gated(options) {
    const be = backend(options), real = be.adapter.request, gate = { on: false, waiting: [], asked: 0 };
    be.adapter.request = (m, p, b) => { if (!p.includes("/records?")) return real(m, p, b); gate.asked += 1; return gate.on ? new Promise((resolve) => gate.waiting.push(() => resolve(real(m, p, b)))) : real(m, p, b); };
    gate.open = () => { gate.on = false; for (const go of gate.waiting.splice(0)) go(); };
    return { be, gate };
  }
  const back = (panel, controller) => { controller.model.screen = "fabric"; panel.ensure(); };

  test("idle() is true for every dataset while another screen is shown; the search timer, the column timer and Refresh ask for nothing; coming back loads the dataset with the settings of that moment", async () => {
    const be = backend({ totals: { inventory: 450, sales: 30 } });
    const { x, panel, controller } = await ready(load(), be);
    assert.equal(x.idle(), false); assert.equal(panel.leftScreen(), false, "on Fabric Data: nothing to stop");
    const sent = be.calls.length;
    x.onInput({ dataset: { action: "fabric-x-search", ds: "inventory" }, value: "ITEM-0001" }); // commits after 300 ms
    x.toggleColumn("Quantity", false); x.queueColumns();                                         // asks after 300 ms
    controller.model.screen = "home";
    assert.equal(x.idle(), true); assert.equal(panel.explorers.sales.idle(), true); assert.equal(x.shownExplorer(), null);
    await settle(450);
    x.ensure(); panel.ensure(); await settle(40);
    assert.equal(be.calls.length, sent, "nothing at all was asked while the person was on another screen");
    assert.equal(x.records.loading, false);
    back(panel, controller); await until(() => be.records().length === 2 && !x.records.loading);
    const q = be.records().at(-1);
    assert.equal(q.get("q"), "ITEM-0001"); assert.doesNotMatch(q.get("fields"), /Quantity/); assert.equal(q.get("limit"), "200"); assert.equal(q.get("window"), "all");
    assert.equal(x.idle(), false);
  });

  test("a save that ends after the person left: it is saved, nothing is loaded; back on Fabric Data the dataset loads at the new size and its label agrees", async () => {
    const { be, held } = heldSave({ totals: { inventory: 1000, sales: 1000 }, prefs: new Map([["u1", 300]]) });
    const { x, panel, controller } = await ready(load(), be);
    x.onKeydown(key("inventory", "Enter", "400")); await settle(10);
    const rows = be.records().length, counts = be.of("/fabric/inventory/count").length;
    controller.model.screen = "home";
    held.put.ok(); await settle(60);
    assert.equal(be.prefs.get("u1"), 400); assert.equal(x.prefs().saving, false); assert.equal(x.pageSize, 400);
    assert.equal(be.records().length, rows, "no rows were loaded for a screen that isn't shown"); assert.equal(be.of("/fabric/inventory/count").length, counts);
    assert.equal(x.records.loading, false); assert.equal(x.rows.note, "", "no stale 'Saving…'");
    back(panel, controller); await until(() => x.items.length === 400 && !x.records.loading);
    const html = x.html();
    assert.match(range(html), /^Page 1 · Rows 1–400 of 1,000 · up to 400 per page · more available$/); assert.equal(valueOf(html), "400"); assert.deepEqual(ids(x), expectIds(0, 400));
  });

  test("a long page still loading when the person leaves: no further request is sent, the budget is free again; back on Fabric Data the page loads whole", async () => {
    const { be, gate } = gated({ totals: { inventory: 1000, sales: 1 }, prefs: new Map([["u1", 600]]) });
    const { x, panel, controller } = await ready(load(), be); await until(() => x.items.length === 600 && !x.records.loading);
    gate.on = true; const asked = gate.asked;
    x.setQuery({ q: "A" }); await settle(20);
    assert.equal(gate.asked, asked + 1); assert.equal(x.records.loading, true); assert.equal(x.budget().inFlight, 1);
    controller.model.screen = "home"; // the panel was not told (no click, key or Back reached it): the load notices by itself
    gate.open(); await settle(60);
    assert.equal(gate.asked, asked + 1, "the request already under way was the last one"); assert.equal(x.records.loading, false); assert.equal(x.progress, null);
    assert.equal(x.budget().inFlight, 0); assert.equal(x.budget().queue.length, 0); assert.equal(x.records.error, null);
    back(panel, controller); await until(() => x.items.length === 600 && !x.records.loading);
    assert.deepEqual(be.records().slice(-3).map((q) => [q.get("q"), q.get("limit"), q.get("cursor")]), [["A", "200", null], ["A", "200", "c200"], ["A", "200", "c400"]]);
    assert.deepEqual(ids(x), expectIds(0, 600)); assert.match(range(x.html()), /^Page 1 · Rows 1–600 of 1,000 · up to 600 per page · more available$/);
  });

  test("leftScreen(): the load is cancelled at once and its place in the budget given back; a request waiting in the budget is never sent", async () => {
    const env = load(), clock = fakeClock(), B = env.FabricRequestBudget; B.CLOCK = clock; B.PER_WINDOW = 3;
    const { be, gate } = gated({ totals: { inventory: 1000, sales: 1 }, prefs: new Map([["u1", 600]]) });
    const { x, panel, controller } = await ready(env, be); await settle(20);
    // status, schema and the first 200 rows used this test's window of 3: the next rows and the total wait in the budget.
    assert.equal(gate.asked, 1); assert.equal(x.budget().queue.length, 2); assert.equal(x.records.loading, true);
    controller.model.screen = "home";
    assert.equal(panel.leftScreen(), true);
    assert.equal(x.records.loading, false); assert.equal(x.progress, null);
    assert.ok(x.budget().queue.length <= 1, "the rows request that was waiting is gone (the total may still wait)");
    await clock.advance(60000); await settle(20);
    assert.equal(gate.asked, 1, "no rows request of the abandoned load was ever sent"); assert.equal(x.budget().inFlight, 0);
    // In flight when the person leaves: its place is free at once.
    back(panel, controller); gate.on = true; await clock.advance(10500); await settle(20);
    assert.equal(x.records.loading, true); assert.equal(gate.waiting.length, 1); const running = x.budget().inFlight; assert.ok(running >= 1);
    controller.model.screen = "home"; panel.leftScreen();
    assert.equal(x.budget().inFlight, running - 1, "given back at once"); assert.equal(x.records.loading, false);
    gate.open(); await settle(20); const after = gate.asked;
    await clock.advance(60000); await settle(20); assert.equal(gate.asked, after, "the late answer starts nothing");
    back(panel, controller);
    for (let i = 0; i < 6 && (x.records.loading || x.items.length !== 600); i += 1) { await clock.advance(10500); await settle(20); }
    assert.deepEqual(ids(x), expectIds(0, 600)); assert.equal(x.records.loading, false);
  });
});
