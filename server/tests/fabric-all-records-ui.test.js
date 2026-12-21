// Fabric Data, "All records" and the editable rows per page (site/assets/FabricExplorer.js with options.allRecords, switched
// on by FabricDataPanel): no automatic date window, the signed-in person's own page size kept by the server, pages assembled
// from bounded requests, a separate total, and windowed drawing of long pages. The unchanged browser files run in a vm against
// a fake backend that speaks the contract (support/fabric-all-records-ui.js): no server, no network, synthetic data only.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { settle, until, load, backend, panelOn, ready, idOf, fakeClock } = require("./support/fabric-all-records-ui");

const plain = (v) => JSON.parse(JSON.stringify(v));
const range = (html) => (/<span class="fx-gridfoot__range"[^>]*>([\s\S]*?)<\/span><span class="fx-gridfoot__ctx">/.exec(html) || [])[1]?.replace(/<[^>]+>/g, "") ?? "";
const windowText = (html) => (/<span class="fabric-window">([^<]*)<\/span>/.exec(html) || [])[1] ?? "";
const field = (html, ds = "inventory") => (new RegExp(`<input id="fabric-${ds}-limit"[^>]*>`).exec(html) || [])[0] || "";
const valueOf = (html, ds) => (/ value="([^"]*)"/.exec(field(html, ds)) || [])[1];
const rowsMsg = (html) => ((/<span class="fx-rows__msg[^"]*"[^>]*>([^<]*)<\/span>/.exec(html) || [])[1] ?? "").replace(/&#39;|&#x27;|&apos;/g, "'");
const input = (ds, value) => ({ dataset: { action: "fabric-x-rows", ds }, value });
const key = (ds, k, value) => ({ key: k, target: input(ds, value), preventDefault() { this.prevented = true; } });
const ids = (x) => Array.from(x.items, (i) => i.id);
const expectIds = (from, to) => Array.from({ length: to - from }, (_, i) => idOf(from + i));

describe("Fabric Data: All records by default", () => {
  test("opening a dataset asks for window=all with no dates and 200 rows; the footer says All records", async () => {
    const env = load(), be = backend();
    const { x } = await ready(env, be);
    const q = be.records()[0];
    assert.equal(q.get("window"), "all"); assert.equal(q.get("dateFrom"), null); assert.equal(q.get("dateTo"), null);
    assert.equal(q.get("limit"), "200"); assert.equal(q.get("cursor"), null);
    const html = x.html();
    assert.equal(windowText(html), "All records");
    assert.match(range(html), /^Page 1 · Rows 1–200 of 450 · up to 200 per page · more available$/);
    assert.doesNotMatch(html, /\(default\)|most recent 30 days|default window|latest 30 days/i);
    assert.match(html, /<span class="fx-gridfoot__filters">No filters<\/span>/);
    assert.doesNotMatch(html, /data-action="fabric-x-clear"/, "nothing applied: no Clear filters");
  });

  test("a required-window schema (Sales) no longer shows a locked default chip or default-window wording", async () => {
    const env = load(), be = backend({ advanced: true, required: true });
    const { x } = await ready(env, be, { view: "sales" });
    assert.equal(be.records("sales")[0].get("window"), "all");
    assert.equal(x.windowRequired(), false);
    assert.deepEqual(plain(x.activeFilters()), [], "no date chip unless dates were chosen");
    x.onAction("fabric-x-filters", { dataset: { ds: "sales" } });
    const html = x.html();
    assert.match(html, /Up to 92 days\. Leave both empty for all records: dates limit the rows only when you choose them\./);
    assert.doesNotMatch(html, /default window|fx-fb__req|Use the default window|\(default\)/);
    assert.match(html, /data-action="fabric-f-default-window"[^>]*>All dates</);
  });

  test("explicit dates are sent as chosen and never with window=all; their chip is removable; clearing returns to All records", async () => {
    const env = load(), be = backend({ advanced: true, required: true });
    const { x } = await ready(env, be, { view: "sales" });
    x.setQuery({ dateFrom: "2030-12-01", dateTo: "2030-12-31" }); await settle(30);
    let q = be.records("sales").at(-1);
    assert.deepEqual([q.get("dateFrom"), q.get("dateTo"), q.get("window")], ["2030-12-01", "2030-12-31", null]);
    const chip = plain(x.activeFilters()).find((c) => c.key === "dates");
    assert.equal(chip.text, "2030-12-01 – 2030-12-31"); assert.equal(Boolean(chip.locked), false);
    assert.match(windowText(x.html()), /^Showing .*2030.* – .*2030.* \(UTC\)$/);
    assert.match(x.html(), /data-action="fabric-x-clear"/);
    // The count follows the same filter (dates), never window=all.
    const c = new URLSearchParams(be.of("/fabric/sales/count").at(-1)[1].split("?")[1]);
    assert.deepEqual([c.get("dateFrom"), c.get("dateTo"), c.get("window"), c.get("limit"), c.get("cursor"), c.get("fields")], ["2030-12-01", "2030-12-31", null, null, null, null]);
    assert.equal(x.removeFilter("dates"), true); await settle(30);
    q = be.records("sales").at(-1);
    assert.deepEqual([q.get("dateFrom"), q.get("window")], [null, "all"]);
    x.setQuery({ dateFrom: "2030-12-01", dateTo: "2030-12-31", q: "ITEM" }); await settle(30);
    x.onAction("fabric-x-clear", { dataset: { ds: "sales" } }); await settle(30);
    q = be.records("sales").at(-1);
    assert.deepEqual([q.get("dateFrom"), q.get("dateTo"), q.get("q"), q.get("window")], [null, null, null, "all"]);
    assert.equal(windowText(x.html()), "All records");
    // A range over the limit is still refused before any request, with the same message as before.
    const before = be.records("sales").length;
    x.onAction("fabric-x-filters", { dataset: { ds: "sales" } });
    x.fb.dates = { dateFrom: "2030-01-01", dateTo: "2030-12-31" };
    assert.equal(env.get("FabricFilterBuilder").apply(x), false);
    assert.match(x.html(), /The date window can be at most 92 days \(this one is 365\)\./);
    assert.equal(be.records("sales").length, before);
  });

  test("with a search but no dates the footer says Showing all dates (a filter is applied), still window=all", async () => {
    const env = load(), be = backend();
    const { x } = await ready(env, be);
    x.setQuery({ q: "ITEM" }); await settle(30);
    assert.equal(be.records().at(-1).get("window"), "all");
    assert.equal(windowText(x.html()), "Showing all dates");
  });

  test("saved views and bookmarked addresses: dates are kept as saved; without dates they mean All records", async () => {
    const env = load(), be = backend({ advanced: true, required: true });
    const { x, panel } = await ready(env, be, { view: "sales" });
    x.setState({ filter: null, dateFrom: "2030-11-01", dateTo: "2030-11-30", datePreset: null, q: "", orderBy: [], columns: [] }); await settle(30);
    let q = be.records("sales").at(-1);
    assert.deepEqual([q.get("dateFrom"), q.get("dateTo"), q.get("window")], ["2030-11-01", "2030-11-30", null]);
    assert.deepEqual([x.getState().dateFrom, x.getState().dateTo, x.getState().datePreset], ["2030-11-01", "2030-11-30", null]);
    x.setState({ filter: { v: 1, op: "and", items: [{ field: "Company", op: "eq", value: "CO_1" }] }, dateFrom: null, dateTo: null, datePreset: null, q: "", orderBy: [], columns: [] }); await settle(30);
    q = be.records("sales").at(-1);
    assert.deepEqual([q.get("dateFrom"), q.get("window")], [null, "all"]); assert.ok(q.get("filter"));
    assert.deepEqual([x.getState().dateFrom, x.getState().dateTo], [null, null], "nothing invented when the view is saved again");
    // A bookmarked address: its dates stay, its old limit= is ignored without an error and never returns to the address.
    panel.applyRoute(env.FabricDataPanel.parsePath("/fabric/sales", "?dateFrom=2030-10-01&dateTo=2030-10-31&limit=50")); panel.ensure(); await settle(30);
    q = be.records("sales").at(-1);
    assert.deepEqual([q.get("dateFrom"), q.get("dateTo"), q.get("window"), q.get("limit")], ["2030-10-01", "2030-10-31", null, "200"]);
    assert.equal(panel.urlFor().search, "?dateFrom=2030-10-01&dateTo=2030-10-31");
    panel.applyRoute(env.FabricDataPanel.parsePath("/fabric/sales", "?limit=50")); panel.ensure(); await settle(30);
    assert.equal(be.records("sales").at(-1).get("window"), "all");
    assert.equal(panel.urlFor().search, "");
  });

  test("an address with limit= never overrides the person's page size", async () => {
    const env = load(), be = backend({ prefs: new Map([["u1", 300]]) });
    const t = panelOn(env, be);
    t.panel.applyRoute(env.FabricDataPanel.parsePath("/fabric/inventory", "?limit=50&q=ITEM")); t.panel.ensure(); await settle(40);
    assert.deepEqual(be.records().map((q) => q.get("limit")), ["200", "100"], "300 rows: 200 + 100, not 50");
    assert.equal(t.x.query.q, "ITEM"); assert.equal(t.panel.urlFor().search, "?q=ITEM");
    assert.equal(valueOf(t.x.html()), "300");
  });

  test("future, placeholder and undated rows are part of All records and labelled; the latest source date is information only", async () => {
    const env = load(), be = backend({ totals: { inventory: 5, sales: 5 } });
    const { x } = await ready(env, be);
    const html = x.html();
    assert.match(html, /2031/, "a future-dated row is listed like any other");
    assert.match(html, /Placeholder date \(unknown\)/); assert.match(html, /No date/);
    assert.match(range(html), /^Page 1 · Rows 1–5 of 5 · up to 200 per page · end of the results$/);
    assert.match(html, /<span class="fabric-freshness" data-latest-date>Latest source date: [^<]*2031[^<]* \(UTC\)<\/span>/);
    assert.equal(be.records()[0].get("dateTo"), null, "the latest date is never sent as a filter");
    assert.equal(x.freshnessText(), "", "the dataset's own freshness line is unchanged (none for Inventory)");
  });

  test("a search or filter refused across all records: the explanation, and one explicit action that sets visible dates", async () => {
    const env = load(), be = backend({ refuse: (p) => (p.includes("window=all") && p.includes("q=") ? Object.assign(new Error("x"), { code: "FABRIC_RANGE_TOO_LARGE", cause: { status: 422, serverCode: "FABRIC_RANGE_TOO_LARGE" } }) : null) });
    env.FabricDataPanel.now = () => new Date("2031-02-01T12:00:00Z"); // "today" for the test: after the latest source date
    const { x } = await ready(env, be);
    x.setQuery({ q: "ITEM" }); await settle(30);
    const html = x.html();
    assert.match(html, /This search or filter can&#39;t run across all records|This search or filter can't run across all records/);
    assert.match(html, /Choose a date range \(up to 92 days\) or an exact company \(Company equals\), then try again\./);
    assert.match(html, /data-action="fabric-x-latest-window"[^>]*title="Sets the dates to 2030-10-02 – 2031-01-01 \(UTC\)[^"]*"[^>]*>Use the 92 days up to the latest source date</);
    assert.equal(x.query.dateFrom, "", "nothing is chosen for the person");
    x.onAction("fabric-x-latest-window", { dataset: { ds: "inventory" } }); await settle(30);
    const q = be.records().at(-1);
    assert.deepEqual([q.get("dateFrom"), q.get("dateTo"), q.get("window"), q.get("q")], ["2030-10-02", "2031-01-01", null, "ITEM"]);
    assert.ok(plain(x.activeFilters()).some((c) => c.key === "dates" && c.text === "2030-10-02 – 2031-01-01"), "the dates are a visible, removable chip");
    assert.doesNotMatch(x.html(), /fabric-x-latest-window/);
  });

  test("a server that answers with a window nobody chose is never labelled All records", async () => {
    const env = load(), be = backend();
    const { x } = await ready(env, be);
    x.records.data.window = { field: "Posting_Date", dateFrom: "2030-12-03", dateTo: "2031-01-01", defaulted: true };
    assert.match(windowText(x.html()), /^Showing only .* \(UTC\): the server limited this view, so this is not all records$/);
  });
});

describe("Fabric Data: total, rows on the page and page size", () => {
  const kinds = [[{ kind: "exact", total: 1234 }, "of 1,234"], [{ kind: "estimate", total: 3000000 }, "of about 3,000,000 (source estimate)"], [{ kind: "atLeast", total: 50000 }, "of more than 50,000"], [{ kind: "unavailable", total: null }, "total not available (Refresh to ask again)"], [{ kind: "exact", total: "12" }, "total not available (Refresh to ask again)"], [{ kind: "surprise", total: 3 }, "total not available (Refresh to ask again)"]];
  for (const [count, text] of kinds) test(`count ${JSON.stringify(count)} → "${text}"`, async () => {
    const env = load(), be = backend({ count });
    const { x } = await ready(env, be);
    assert.equal(range(x.html()), `Page 1 · Rows 1–200 ${text} · up to 200 per page · more available`);
  });

  test("the count is asked separately, after the first rows, never blocks them; a failed count says so, and Refresh counts again", async () => {
    const env = load(); let release; const gate = new Promise((r) => { release = r; });
    const be = backend({ count: () => null });
    const real = be.adapter.request;
    let failing = true;
    be.adapter.request = async (m, p, b) => { if (p.includes("/count") && failing) { be.calls.push([m, p, b]); await gate; throw be.error("FABRIC_TIMEOUT", 503); } return real(m, p, b); };
    const { x, panel } = await ready(env, be);
    assert.equal(x.items.length, 200, "rows are shown while the count is still running");
    assert.equal(range(x.html()), "Page 1 · Rows 1–200 counting the total… · up to 200 per page · more available");
    const order = be.calls.map(([, p]) => p.split("?")[0]).filter((p) => /records|count/.test(p));
    assert.deepEqual(order, ["/fabric/inventory/records", "/fabric/inventory/count"]);
    release(); await settle(20);
    assert.equal(range(x.html()), "Page 1 · Rows 1–200 total not available (Refresh to ask again) · up to 200 per page · more available");
    assert.equal(be.of("/fabric/inventory/count").length, 1, "a timeout is not asked again by itself");
    // Refresh does what the label says: the rows again, and the total again (not stuck as unavailable for this filter).
    failing = false; const rows = be.records().length;
    panel.refresh(); await settle(40);
    assert.equal(be.records().length, rows + 1); assert.equal(be.of("/fabric/inventory/count").length, 2);
    assert.equal(range(x.html()), "Page 1 · Rows 1–200 of 450 · up to 200 per page · more available");
  });

  test("a count refused as rate-limited is asked once more after the server's wait; refused again, it is 'not available' until Refresh", async () => {
    const env = load(); let refusals = 1;
    const be = backend({ count: () => (refusals-- > 0 ? be.error("RATE_LIMITED", 429, { retryAfter: 0 }) : null) });
    const { x } = await ready(env, be); await settle(40);
    assert.equal(be.of("/fabric/inventory/count").length, 2, "asked again once");
    assert.match(range(x.html()), /Rows 1–200 of 450 /);
    refusals = 5; const be2 = backend({ count: () => be.error("FABRIC_BUSY", 503, { retryAfter: 0 }) });
    const t = await ready(load(), be2); await settle(40);
    assert.equal(be2.of("/fabric/inventory/count").length, 2, "never a loop");
    assert.match(range(t.x.html()), /total not available \(Refresh to ask again\)/);
  });

  test("a total is never shown for another filter: it is dropped when the filter changes, kept across pages of the same filter", async () => {
    const env = load(), be = backend({ count: (p) => ({ kind: "exact", total: p.includes("q=") ? 7 : 450 }) });
    const { x } = await ready(env, be);
    assert.match(range(x.html()), /of 450/);
    x.movePage("next"); await settle(30);
    assert.match(range(x.html()), /^Page 2 · Rows 201–400 of 450 /);
    assert.equal(be.of("/fabric/inventory/count").length, 1, "the same filter is counted once");
    be.adapter.request = ((real) => async (m, p, b) => { if (p.includes("/count") && p.includes("q=")) await settle(60); return real(m, p, b); })(be.adapter.request);
    x.setQuery({ q: "ITEM" }); await settle(30);
    assert.doesNotMatch(range(x.html()), /450/, "the old total is gone before the new one arrives");
    assert.match(range(x.html()), /counting the total…/);
    await settle(80);
    assert.match(range(x.html()), /of 7 /);
  });

  test("the last page is called the end only when the server says complete", async () => {
    const env = load(), be = backend({ totals: { inventory: 250, sales: 1 } });
    const { x } = await ready(env, be);
    x.movePage("next"); await settle(30);
    assert.equal(range(x.html()), "Page 2 · Rows 201–250 of 250 · up to 200 per page · end of the results");
    assert.match(x.html(), /data-dir="next" data-focus-key="next" disabled/);
    x.records.data.pagination.complete = false;
    assert.match(range(x.html()), /· no more rows were returned \(the server didn't confirm the end\)$/);
    x.records.data.pagination.blocked = true;
    assert.match(range(x.html()), /more rows exist, but the server can't continue from here$/);
  });
});

describe("Fabric Data: Rows per page is an editable field", () => {
  test("validation matrix: blank, zero, negative, fractional, text, exponent, over the maximum are refused; valid numbers pass", () => {
    const { FabricExplorer: X } = load();
    const bad = ["", "   ", "0", "000", "-5", "2.5", "abc", "1e3", "1,000", "5001", "٣٠٠", "12 34", "+5", "1234567890123"];
    for (const t of bad) { const r = X.parseRows(t, 5000); assert.equal(r.ok, false, JSON.stringify(t)); assert.ok(r.message.length > 10); assert.equal(Object.hasOwn(r, "value"), false, `${JSON.stringify(t)}: no number is substituted`); }
    assert.match(X.parseRows("", 5000).message, /empty\. Enter a whole number from 1 to 5,000\./);
    assert.match(X.parseRows("0", 5000).message, /can't be zero/);
    assert.match(X.parseRows("-5", 5000).message, /can't be negative/);
    assert.match(X.parseRows("2.5", 5000).message, /digits only \(no decimals, separators or letters\)/);
    assert.equal(X.parseRows("5001", 5000).message, "Rows per page can be at most 5,000 for now (you entered 5,001).", "the current limit, not an impossibility");
    // A long paste is judged whole (never cut to a shorter number that would pass).
    assert.equal(X.parseRows("1234567890123456", 5000).ok, false); assert.match(X.parseRows("500000000000", 5000).message, /too large/);
    for (const [t, n] of [["5000", 5000], ["1", 1], ["200", 200], [" 300 ", 300], ["0300", 300]]) assert.deepEqual(plain(X.parseRows(t, 5000)), { ok: true, value: n }, t);
    // The maximum is the server's, not a number written in the page.
    assert.equal(X.parseRows("301", 300).ok, false); assert.match(X.parseRows("301", 300).message, /at most 300/);
    assert.deepEqual(plain(X.parseRows("750000", null)), { ok: true, value: 750000 }, "unknown maximum: the server decides when saving");
  });

  test("the control: a text field with a label, numeric keyboard, help and no dropdown; 200 by default; no Reset while on the default", async () => {
    const env = load(), be = backend();
    const { x } = await ready(env, be);
    const html = x.html(), f = field(html);
    assert.match(html, /<label for="fabric-inventory-limit">Rows per page<\/label><input id="fabric-inventory-limit"/);
    assert.match(f, /type="text" inputmode="numeric"/); assert.match(f, /data-action="fabric-x-rows"/); assert.match(f, / value="200"/);
    assert.match(f, /aria-describedby="fabric-inventory-limit-help"/);
    assert.match(html, /<span class="sr-only" id="fabric-inventory-limit-help">Type a whole number from 1 to 5,000 \(the limit for now\), then press Enter or leave the field\. It is saved as your own default for every Fabric dataset\. Escape keeps 200\.<\/span>/);
    assert.doesNotMatch(f, /maxlength/, "a paste is never cut before it is checked");
    assert.doesNotMatch(html, /<select id="fabric-inventory-limit"|fabric-x-limit/);
    assert.doesNotMatch(html, /fabric-x-rows-reset/);
    assert.deepEqual(be.of("/fabric/preferences").map(([m]) => m), ["GET"], "asked once");
    assert.ok(be.calls.findIndex(([, p]) => p === "/fabric/preferences") < be.calls.findIndex(([, p]) => p.includes("/records?")), "before the first rows");
  });

  test("Enter applies: saved on the server first, then used; dataset, sort and filter stay; pagination starts again", async () => {
    const env = load(), be = backend();
    const { x, panel } = await ready(env, be);
    x.setQuery({ q: "ITEM", dir: "asc" }); await settle(30);
    x.movePage("next"); await settle(30);
    assert.equal(x.page.stack.length, 1);
    const ev = key("inventory", "Enter", "50");
    x.onKeydown(ev); await settle(40);
    assert.equal(ev.prevented, true);
    assert.deepEqual(be.of("/fabric/preferences").filter(([m]) => m === "PUT").map(([, , b]) => plain(b)), [{ rowsPerPage: 50 }]);
    assert.equal(be.prefs.get("u1"), 50);
    const q = be.records().at(-1);
    assert.deepEqual([q.get("limit"), q.get("cursor"), q.get("q"), q.get("dir"), q.get("window")], ["50", null, "ITEM", "asc", "all"]);
    assert.equal(x.page.stack.length, 0); assert.equal(panel.route.view, "inventory");
    const html = x.html();
    assert.equal(valueOf(html), "50");
    assert.equal(rowsMsg(html), "Saved: 50 rows per page is your default for every Fabric dataset.");
    assert.match(html, /data-action="fabric-x-rows-reset"[^>]*>Reset to 200</);
    assert.match(range(html), /^Page 1 · Rows 1–50 of 450 · up to 50 per page · more available$/);
    assert.equal(panel.urlFor().search, "?q=ITEM&dir=asc", "the page size is never in the address");
  });

  test("leaving the field applies (change), typing alone doesn't; Escape puts the number in use back", async () => {
    const env = load(), be = backend();
    const { x } = await ready(env, be);
    const n = be.records().length;
    x.onInput(input("inventory", "35")); await settle(20);
    assert.equal(be.records().length, n, "nothing happens while typing"); assert.equal(be.of("/fabric/preferences").length, 1);
    assert.equal(valueOf(x.html()), "35", "a redraw keeps what is being typed");
    const esc = key("inventory", "Escape", "35"); x.onKeydown(esc); await settle(20);
    assert.equal(esc.target.value, "200"); assert.equal(valueOf(x.html()), "200"); assert.equal(be.of("/fabric/preferences").length, 1);
    x.onInput(input("inventory", "35")); x.onChange(input("inventory", "35")); await settle(40);
    assert.equal(be.prefs.get("u1"), 35); assert.equal(be.records().at(-1).get("limit"), "35");
    // Escape after an invalid entry clears the message too.
    x.onChange(input("inventory", "abc")); await settle(10);
    assert.match(field(x.html()), /aria-invalid="true"/);
    x.onKeydown(key("inventory", "Escape", "abc")); await settle(10);
    assert.doesNotMatch(field(x.html()), /aria-invalid/); assert.equal(valueOf(x.html()), "35"); assert.equal(rowsMsg(x.html()), "");
  });

  test("invalid entries: a clear message, nothing saved, nothing loaded, the last valid size stays", async () => {
    const env = load(), be = backend({ prefs: new Map([["u1", 300]]) });
    const { x, panel } = await ready(env, be);
    const n = be.records().length;
    for (const [t, re] of [["", /is empty/], ["0", /can't be zero/], ["-5", /can't be negative/], ["2.5", /digits only/], ["abc", /digits only/], ["1e3", /digits only/], ["5001", /at most 5,000 for now \(you entered 5,001\)/], ["12345678901234567890", /too large/]]) {
      x.onKeydown(key("inventory", "Enter", t)); await settle(10);
      const html = x.html();
      assert.match(rowsMsg(html), re, t); assert.match(rowsMsg(html), /Nothing was changed: still 300 per page\.$/, t);
      // Read out once, through the panel's live region (asserted below): the message itself has no live role of its own.
      assert.match(html, /<span class="fx-rows__msg is-error" id="fabric-inventory-limit-msg">/);
      assert.doesNotMatch(html, /fx-rows__msg[^>]*role=/);
      assert.match(field(html), /aria-invalid="true"/); assert.match(field(html), /aria-describedby="fabric-inventory-limit-help fabric-inventory-limit-msg"/);
      assert.equal(x.pageSize, 300, t); assert.equal(panel.announced, rowsMsg(html));
    }
    assert.equal(be.of("/fabric/preferences").filter(([m]) => m === "PUT").length, 0);
    assert.equal(be.records().length, n); assert.equal(be.prefs.get("u1"), 300);
    // A valid value with spaces around it is taken as that number.
    x.onKeydown(key("inventory", "Enter", " 250 ")); await settle(40);
    assert.equal(be.prefs.get("u1"), 250); assert.equal(valueOf(x.html()), "250");
  });

  test("the maximum comes from the server's preferences answer; above it is refused, never clamped", async () => {
    const env = load(), be = backend({ max: 1200 });
    const { x } = await ready(env, be);
    x.onKeydown(key("inventory", "Enter", "1201")); await settle(20);
    assert.match(rowsMsg(x.html()), /at most 1,200 for now \(you entered 1,201\)\. Nothing was changed: still 200 per page\./);
    assert.equal(be.of("/fabric/preferences").filter(([m]) => m === "PUT").length, 0);
    x.onKeydown(key("inventory", "Enter", "1200")); await settle(60);
    assert.equal(x.pageSize, 1200); assert.equal(be.prefs.get("u1"), 1200);
  });

  test("the save fails: said so, the previous size stays in use and stays the saved one; Enter tries again", async () => {
    const env = load(); let failing = true;
    const be = backend({ prefs: new Map([["u1", 300]]), putFail: null });
    const real = be.adapter.request;
    be.adapter.request = async (m, p, b) => { if (m === "PUT" && failing) { be.calls.push([m, p, b]); throw be.error("SERVICE_UNAVAILABLE", 503); } return real(m, p, b); };
    const { x } = await ready(env, be);
    const n = be.records().length;
    x.onKeydown(key("inventory", "Enter", "400")); await settle(30);
    const html = x.html();
    assert.match(rowsMsg(html), /^Couldn(&#39;|')t save 400 rows per page as your default: .* Nothing was changed: still 300 per page\.$/);
    // (Was: aria-invalid="true". 400 is a valid entry; the server failing to save it doesn't make the entry invalid. The
    // message is still the field's description.)
    assert.doesNotMatch(field(html), /aria-invalid/); assert.match(field(html), /aria-describedby="fabric-inventory-limit-help fabric-inventory-limit-msg"/);
    assert.equal(valueOf(html), "400", "the entry stays in the field, to try again");
    assert.equal(x.pageSize, 300); assert.equal(be.prefs.get("u1"), 300); assert.equal(be.records().length, n, "no page was loaded with the unsaved size");
    assert.match(range(html), /· up to 300 per page ·/);
    failing = false;
    x.onKeydown(key("inventory", "Enter", "400")); await settle(40);
    assert.equal(x.pageSize, 400); assert.equal(be.prefs.get("u1"), 400);
    // The server refuses the number (400): nothing changes either.
    const be2 = backend({ max: 5000, putFail: () => be.error("VALIDATION_ERROR", 400) });
    const t2 = await ready(load(), be2);
    t2.x.onKeydown(key("inventory", "Enter", "700")); await settle(30);
    assert.match(rowsMsg(t2.x.html()), /the server didn(&#39;|')t accept that number\. Nothing was changed: still 200 per page\./);
    assert.equal(t2.x.pageSize, 200);
  });

  test("a server that saves another number than the one entered is reported, never passed off as the entry", async () => {
    const env = load(), be = backend();
    const real = be.adapter.request;
    be.adapter.request = async (m, p, b) => (m === "PUT" ? { rowsPerPage: 500, defaultRowsPerPage: 200, maxRowsPerPage: 5000 } : real(m, p, b));
    const { x } = await ready(env, be);
    x.onKeydown(key("inventory", "Enter", "700")); await settle(40);
    assert.equal(rowsMsg(x.html()), "The server saved 500 rows per page, not 700.");
    assert.equal(x.pageSize, 500);
  });

  test("Reset to 200 sends null, returns to the default and disappears", async () => {
    const env = load(), be = backend({ prefs: new Map([["u1", 75]]) });
    const { x } = await ready(env, be);
    assert.equal(be.records()[0].get("limit"), "75");
    assert.match(x.html(), /data-action="fabric-x-rows-reset"[^>]*>Reset to 200</);
    x.onAction("fabric-x-rows-reset", { dataset: { ds: "inventory" } }); await settle(40);
    assert.deepEqual(be.of("/fabric/preferences").filter(([m]) => m === "PUT").map(([, , b]) => plain(b)), [{ rowsPerPage: null }]);
    assert.equal(be.prefs.has("u1"), false); assert.equal(x.pageSize, 200); assert.equal(be.records().at(-1).get("limit"), "200");
    assert.doesNotMatch(x.html(), /fabric-x-rows-reset/);
    assert.equal(rowsMsg(x.html()), "Back to the default: 200 rows per page.");
  });

  test("the setting is the person's: every Fabric dataset and a later visit use it; another person gets 200; nothing in browser storage", async () => {
    const env = load(), prefs = new Map(); let who = "u1";
    const be = backend({ prefs, user: () => who });
    const a = await ready(env, be);
    a.x.onKeydown(key("inventory", "Enter", "60")); await settle(40);
    // Another dataset, same person, same page.
    a.panel.route = { view: "sales", company: null, invoiceNo: "" }; a.panel.ensure(); await settle(30);
    assert.equal(be.records("sales")[0].get("limit"), "60");
    assert.equal(valueOf(a.panel.explorers.sales.html(), "sales"), "60");
    // A later visit (a new page), same person: the server's value.
    const later = await ready(load(), be);
    assert.equal(later.x.pageSize, 60); assert.equal(be.records().at(-1).get("limit"), "60");
    // The same browser, the session ends and someone else signs in: their own setting (none: 200), not the first person's.
    a.panel.forget(); who = "u2"; a.controller.model.me = "user:u2";
    a.panel.route = { view: "inventory", company: null, invoiceNo: "" }; a.panel.ensure(); await settle(30);
    assert.equal(a.x.pageSize, 200); assert.equal(be.records().at(-1).get("limit"), "200"); assert.equal(valueOf(a.x.html()), "200");
    a.x.onKeydown(key("inventory", "Enter", "90")); await settle(40);
    assert.deepEqual([...prefs.entries()], [["u1", 60], ["u2", 90]], "one person's change never touches another's");
    // Even without the session-end event: a different signed-in id never reuses what was loaded for the previous one.
    who = "u1"; a.controller.model.me = "user:u1";
    assert.equal(a.x.prefs().state, "new", "asked again for this person");
    a.panel.ensure(); await settle(30);
    assert.equal(a.x.pageSize, 60);
    // Browser storage holds column names only: no page size, no row, no id of a row.
    const stored = [...env.storage.entries()].map(([k, v]) => `${k}=${v}`).join("\n");
    assert.doesNotMatch(stored, /rows|limit|page|60|90|ITEM-/i);
    for (const k of env.storage.keys()) assert.match(k, /^jarc\.fabric\.columns\./);
  });

  test("the setting can't be read: 200 is used and the toolbar says so; a number can still be saved", async () => {
    const env = load(), be = backend({ prefsFail: true });
    const { x } = await ready(env, be);
    assert.equal(be.records()[0].get("limit"), "200");
    assert.equal(rowsMsg(x.html()), "Your saved rows per page couldn't be loaded, so 200 rows per page (the default) is used for now. Choose Refresh to try again.");
    x.onKeydown(key("inventory", "Enter", "120")); await settle(40);
    assert.equal(be.prefs.get("u1"), 120); assert.equal(x.pageSize, 120);
  });
});

describe("Fabric Data: a page is assembled from bounded requests", () => {
  const cases = [[50, 450, ["50"], [null], 50], [200, 450, ["200"], [null], 200], [450, 1000, ["200", "200", "50"], [null, "c200", "c400"], 450], [1000, 1000, ["200", "200", "200", "200", "200"], [null, "c200", "c400", "c600", "c800"], 1000], [1000, 450, ["200", "200", "200"], [null, "c200", "c400"], 450], [450, 450, ["200", "200", "50"], [null, "c200", "c400"], 450]];
  for (const [size, total, limits, cursors, shown] of cases) test(`page size ${size}, ${total} rows: requests ${limits.join(" + ")}`, async () => {
    const env = load(), be = backend({ totals: { inventory: total, sales: 1 }, prefs: new Map([["u1", size]]) });
    const { x } = await ready(env, be);
    await until(() => !x.records.loading);
    const reqs = be.records();
    assert.deepEqual(reqs.map((q) => q.get("limit")), limits);
    assert.deepEqual(reqs.map((q) => q.get("cursor")), cursors, "each request continues from the previous one's nextCursor");
    assert.ok(reqs.every((q) => q.get("window") === "all" && Number(q.get("limit")) <= 200));
    assert.deepEqual(ids(x), expectIds(0, shown), "every row once, in the server's order");
    assert.equal(new Set(ids(x)).size, shown);
    const more = shown < total;
    assert.equal(range(x.html()), `Page 1 · Rows 1–${shown.toLocaleString()} of ${total.toLocaleString()} · up to ${size.toLocaleString()} per page · ${more ? "more available" : "end of the results"}`);
    assert.equal(be.of("/fabric/inventory/count").length, 1);
  });

  test("Previous and Next move by assembled pages: cursors, row numbers, no row skipped or repeated", async () => {
    const env = load(), be = backend({ totals: { inventory: 1000, sales: 1 }, prefs: new Map([["u1", 450]]) });
    const { x } = await ready(env, be);
    assert.match(x.html(), /data-dir="prev" data-focus-key="prev" disabled/);
    const all = [...ids(x)];
    x.onAction("fabric-x-page", { dataset: { dir: "next" } }); await settle(40);
    assert.deepEqual(ids(x), expectIds(450, 900)); all.push(...ids(x));
    assert.match(range(x.html()), /^Page 2 · Rows 451–900 of 1,000 · up to 450 per page · more available$/);
    assert.deepEqual(be.records().slice(3).map((q) => [q.get("limit"), q.get("cursor")]), [["200", "c450"], ["200", "c650"], ["50", "c850"]]);
    x.onAction("fabric-x-page", { dataset: { dir: "next" } }); await settle(40);
    assert.deepEqual(ids(x), expectIds(900, 1000)); all.push(...ids(x));
    assert.match(range(x.html()), /^Page 3 · Rows 901–1,000 of 1,000 · up to 450 per page · end of the results$/);
    assert.match(x.html(), /data-dir="next" data-focus-key="next" disabled/);
    assert.deepEqual(all, expectIds(0, 1000), "the three pages together are the whole dataset: nothing omitted, nothing twice");
    x.onAction("fabric-x-page", { dataset: { dir: "prev" } }); await settle(40);
    assert.deepEqual(ids(x), expectIds(450, 900)); assert.match(range(x.html()), /^Page 2 · Rows 451–900 /);
    x.onAction("fabric-x-page", { dataset: { dir: "prev" } }); await settle(40);
    assert.deepEqual(ids(x), expectIds(0, 450)); assert.equal(x.page.stack.length, 0);
    assert.equal(be.of("/fabric/inventory/count").length, 1, "paging doesn't count again");
  });

  // (Replaces "…the first requests are not paced but later ones are": the fixed pause before each request from the fourth on
  // is gone; requests now leave through the person's shared budget. Same subject, under a clock the test moves.)
  test("progress while loading; a page's requests leave one at a time and wait for the shared request budget, saying so", async () => {
    const env = load(), clock = fakeClock(), B = env.FabricRequestBudget;
    B.CLOCK = clock; B.PER_WINDOW = 6; // this test's budget: 6 requests in any 10.5 s (the real number is 24)
    const be = backend({ totals: { inventory: 1400, sales: 1 }, prefs: new Map([["u1", 1400]]), hold: true });
    const { x, panel } = await ready(env, be);
    assert.equal(x.progressText(), "Loading 0 of 1,400…");
    assert.match(x.html(), /<p class="fabric-help fx-progress" data-fx-progress>Loading 0 of 1,400…<\/p>/);
    assert.equal(panel.announced, "Loading up to 1,400 Inventory rows…");
    be.release(); await until(() => be.pending.length === 1); be.release(); await until(() => be.pending.length === 1);
    assert.equal(x.progressText(), "Loading 400 of 1,400…");
    assert.equal(be.pending.length, 1, "one request of the page at a time");
    // status, schema, three requests for rows and the total are six: the fourth request for rows has to wait for the window.
    be.release(); await settle(20);
    assert.equal(be.records().length, 3); assert.equal(be.of("/fabric/inventory/count").length, 1); assert.equal(be.pending.length, 0, "nothing more is sent yet");
    assert.equal(x.budget().sent.length, 6); assert.equal(clock.nextIn(), 10500);
    assert.equal(x.progressText(), "Loading 600 of 1,400… Keeping within the server's request limit: continuing in 11 s.");
    await clock.advance(10499); assert.equal(be.records().length, 3, "not a millisecond early");
    await clock.advance(1); await until(() => be.pending.length === 1);
    assert.equal(be.records().length, 4);
    for (let i = 0; i < 4; i += 1) { be.release(); await until(() => be.pending.length === 1 || !x.records.loading); }
    await until(() => !x.records.loading);
    assert.equal(x.items.length, 1400); assert.equal(x.progress, null); assert.deepEqual(ids(x), expectIds(0, 1400));
  });

  // (Replaces the assertions on FabricExplorer.retryDelay / RETRY_WAITS, which no longer exist: the wait is the server's
  // Retry-After, read by FabricRequestBudget.refusal; there are no fixed 3/5/10 s steps.)
  test("a later request refused as busy / rate-limited is asked again after a wait (Retry-After when the adapter gives it)", async () => {
    const env = load(); let n = 0;
    const be = backend({ totals: { inventory: 600, sales: 1 }, prefs: new Map([["u1", 600]]), refuse: (p, nth) => (nth === 2 && (n += 1) ? Object.assign(new Error("x"), { code: "RATE_LIMITED", cause: { status: 429, serverCode: "RATE_LIMITED" } }) : null) });
    const B = env.FabricRequestBudget, refusal = (e) => { const r = B.refusal(e); return r ? { ...r } : null; };
    assert.deepEqual(refusal({ code: "RATE_LIMITED", cause: { status: 429, retryAfter: 7 } }), { kind: "limited", given: true, waitMs: 7000 });
    assert.deepEqual(refusal({ code: "FABRIC_BUSY", cause: { status: 503, serverCode: "FABRIC_BUSY", retryAfter: 2 } }), { kind: "busy", given: true, waitMs: 2000 });
    assert.deepEqual(refusal({ code: "FABRIC_BUSY" }), { kind: "busy", given: false, waitMs: B.BUSY_WAIT_MS }, "no Retry-After: the stand-in for it");
    // (Replaces "an absurd Retry-After is not used", which expected { given: false, waitMs: LIMITED_WAIT_MS }: a wait LONGER
    // than 120 s was dropped and the request asked again after the 10 s stand-in, earlier than the server said. Now it is kept
    // as "longer than the cap": the budget pauses for 120 s and the page stops as paused; fabric-all-records-ui-fixes.test.js.)
    assert.deepEqual(refusal({ code: "RATE_LIMITED", cause: { retryAfter: 500 } }), { kind: "limited", given: true, over: true, waitMs: 120000 }, "a Retry-After above the cap is never replaced by a shorter wait");
    assert.deepEqual(refusal({ code: "RATE_LIMITED", cause: { status: 429, retryAfterOver: true } }), { kind: "limited", given: true, over: true, waitMs: 120000 });
    assert.deepEqual(refusal({ code: "FABRIC_BUSY", cause: { status: 503, serverCode: "FABRIC_BUSY", retryAfterOver: true } }), { kind: "busy", given: true, over: true, waitMs: 120000 });
    assert.deepEqual(refusal({ code: "RATE_LIMITED", cause: { retryAfter: 120 } }), { kind: "limited", given: true, waitMs: 120000 }, "exactly the cap: an ordinary wait");
    for (const garbage of [-1, NaN, Infinity, "7", null]) assert.deepEqual(refusal({ code: "RATE_LIMITED", cause: { retryAfter: garbage } }), { kind: "limited", given: false, waitMs: B.LIMITED_WAIT_MS }, `not a wait: ${String(garbage)}`);
    assert.equal(refusal({ code: "FABRIC_TIMEOUT" }), null); assert.equal(refusal({ code: "SERVICE_UNAVAILABLE", cause: { status: 503 } }), null, "any other failure is not a request to slow down");
    assert.equal(env.FabricExplorer.RETRY_WAITS, undefined); assert.equal(env.FabricExplorer.PACE_MS, undefined);
    const { x } = await ready(env, be);
    await until(() => !x.records.loading);
    assert.equal(n, 1); assert.deepEqual(be.records().map((q) => q.get("cursor")), [null, "c200", "c200", "c400"], "the refused request again, then on");
    assert.deepEqual(ids(x), expectIds(0, 600));
  });

  test("rate-limited on a page's first request (rapid changes): it waits and loads, it doesn't fail the page; busy on a first request is the usual error", async () => {
    const env = load(); let n = 0;
    const be = backend({ refuse: (p, nth) => (nth <= 2 && (n += 1) ? Object.assign(new Error("x"), { code: "RATE_LIMITED", cause: { status: 429, serverCode: "RATE_LIMITED" } }) : null) });
    const { x } = await ready(env, be); await until(() => !x.records.loading);
    assert.equal(n, 2); assert.equal(x.records.error, null); assert.equal(x.items.length, 200);
    const busy = backend({ refuse: () => Object.assign(new Error("x"), { code: "FABRIC_BUSY", cause: { status: 503, serverCode: "FABRIC_BUSY" } }) });
    const t = await ready(load(), busy);
    assert.equal(t.x.records.error.code, "FABRIC_BUSY"); assert.equal(busy.records().length, 1);
    // Refused every time: after the waits the page stops and says it is paused, with Try again (never an endless loop).
    const always = backend({ refuse: () => Object.assign(new Error("x"), { code: "RATE_LIMITED", cause: { status: 429, serverCode: "RATE_LIMITED" } }) });
    const u = await ready(load(), always); await until(() => !u.x.records.loading);
    assert.equal(u.x.records.error.code, "RATE_LIMITED"); assert.equal(always.records().length, 3);
    assert.equal(u.x.records.error.kind, "paused");
    assert.match(u.x.html(), /Paused: the server asked to slow down[^<]*\. Nothing more is requested until you choose Try again; it then continues as soon as the server allows\./);
    assert.match(u.x.html(), /data-action="fabric-x-retry"/);
    await settle(40); assert.equal(always.records().length, 3, "nothing more is asked while paused");
  });

  test("a request fails part-way: the rows loaded stay, labelled incomplete; Retry continues from where it stopped", async () => {
    const env = load(); let broken = true;
    const be = backend({ totals: { inventory: 5000, sales: 1 }, prefs: new Map([["u1", 1000]]), fail: (p) => broken && p.includes("cursor=c400") });
    const { x, panel } = await ready(env, be);
    await until(() => !x.records.loading);
    assert.equal(x.items.length, 400);
    const html = x.html();
    assert.match(html, /<strong>Loaded 400 of 1,000 requested — incomplete\.<\/strong>/);
    assert.match(html, /The rows below are only part of this page\./);
    assert.match(html, /data-action="fabric-x-resume"[^>]*>[\s\S]*?Retry/);
    assert.equal(range(html), "Page 1 · Loaded 400 of 1,000 requested — incomplete · up to 1,000 per page");
    assert.doesNotMatch(range(html), /Rows 1–|end of the results|more available/, "never presented as the page or the dataset");
    assert.match(html, /data-dir="next" data-focus-key="next" disabled/, "no Next from a page that isn't whole");
    assert.match(panel.announced, /^Loaded 400 of 1,000 requested Inventory rows: incomplete\./);
    const n = be.records().length; broken = false;
    x.onAction("fabric-x-resume", { dataset: { ds: "inventory" } });
    await until(() => !x.records.loading && x.items.length === 1000);
    assert.deepEqual(be.records().slice(n).map((q) => q.get("cursor")), ["c400", "c600", "c800"], "continues, without asking again for what it has");
    assert.deepEqual(ids(x), expectIds(0, 1000));
    assert.doesNotMatch(x.html(), /incomplete/);
    assert.match(range(x.html()), /^Page 1 · Rows 1–1,000 of 5,000 · up to 1,000 per page · more available$/);
  });

  test("a failure on a page's first request is the usual error with Try again, not a partial page", async () => {
    const env = load(); let broken = true;
    const be = backend({ fail: () => broken });
    const { x } = await ready(env, be);
    assert.equal(x.records.data, null); assert.ok(x.records.error);
    assert.match(x.html(), /data-action="fabric-x-retry"/); assert.doesNotMatch(x.html(), /incomplete/);
    assert.equal(be.of("/fabric/inventory/count").length, 0, "no total for rows that didn't load");
    broken = false; x.onAction("fabric-x-retry", { dataset: { ds: "inventory" } }); await settle(40);
    assert.equal(x.items.length, 200);
  });

  test("an answer with more rows than asked for is refused, never trimmed (rows would go missing)", async () => {
    const env = load(), be = backend();
    const real = be.adapter.request;
    be.adapter.request = async (m, p, b) => { const r = await real(m, p, b); if (p.includes("/records?")) r.items.push({ id: idOf(9999), values: {} }); return r; };
    const { x } = await ready(env, be);
    assert.equal(x.records.error.code, "FABRIC_BAD_ANSWER"); assert.equal(x.items.length, 0);
  });
});

describe("Fabric Data: rapid changes cancel the previous load", () => {
  test("page size, then a filter, then another dataset while requests are pending: only the last run is shown", async () => {
    const env = load(), be = backend({ totals: { inventory: 1000, sales: 30 }, prefs: new Map([["u1", 600]]), hold: true });
    const { x, panel } = await ready(env, be);
    assert.equal(be.pending.length, 1); // run 1: inventory, 600 rows, first request pending
    const first = be.pending[0];
    x.setQuery({ q: "A" }); await settle(10); // run 2
    x.setQuery({ q: "AB" }); await settle(10); // run 3
    assert.equal(be.pending.length, 3);
    // The late answers of runs 1 and 2 arrive (in reverse order): nothing of them is shown, and they start no further request.
    be.pending[1].resolve(); first.resolve(); be.pending.splice(0, 2); await settle(20);
    assert.equal(x.records.data, null); assert.equal(x.records.loading, true);
    assert.equal(be.pending.length, 1, "an abandoned run asks for nothing more");
    assert.equal(new URLSearchParams(be.pending[0].path.split("?")[1]).get("q"), "AB");
    // Run 3 goes on: every further request carries the last filter.
    be.release(); await until(() => be.pending.length === 1); be.release(); await until(() => be.pending.length === 1); be.release();
    await until(() => !x.records.loading);
    assert.equal(x.items.length, 600); assert.deepEqual(ids(x), expectIds(0, 600), "no rows of another run in between");
    const mine = be.records().slice(3);
    assert.ok(mine.every((q) => q.get("q") === "AB"));
    assert.equal(x.query.q, "AB");
    // Now a page-size change while a filter change is pending, then a dataset switch while that is pending.
    x.setQuery({ q: "" }); await settle(10);
    x.onKeydown(key("inventory", "Enter", "250")); await until(() => be.pending.length === 2);
    panel.route = { view: "sales", company: null, invoiceNo: "" }; panel.ensure(); await until(() => be.pending.some((r) => r.path.startsWith("/fabric/sales/records")));
    assert.equal(x.records.loading, false, "the dataset left behind stops loading");
    assert.equal(x.records.key, null, "and loads again when it is opened");
    be.release(); await until(() => !panel.explorers.sales.records.loading);
    await settle(20);
    assert.equal(panel.explorers.sales.items.length, 30);
    assert.equal(x.records.data, null, "late inventory answers were not kept");
    assert.equal(be.records("sales").at(-1).get("limit"), "200", "250 rows: one request of 200 was enough for 30 rows");
    assert.equal(be.records("sales")[0].get("limit"), "200");
    // Back to inventory: a fresh load with the saved size and the cleared filter.
    panel.route = { view: "inventory", company: null, invoiceNo: "" }; panel.ensure(); await until(() => be.pending.length === 1);
    be.release(); await until(() => be.pending.length === 1); be.release(); await until(() => !x.records.loading);
    assert.equal(x.items.length, 250); assert.deepEqual(ids(x), expectIds(0, 250));
  });

  test("a new run aborts the previous run's signal (the HTTP request itself, when the adapter can cancel)", async () => {
    const env = load(), be = backend({ hold: true }), signals = [];
    be.adapter.fabricGet = (p, { signal } = {}) => { if (p.includes("/records?")) signals.push(signal); return be.adapter.request("GET", p); };
    const { x } = await ready(env, be);
    assert.equal(signals.length, 1); assert.equal(signals[0].aborted, false);
    x.setQuery({ q: "A" }); await settle(10);
    assert.equal(signals[0].aborted, true); assert.equal(signals[1].aborted, false);
    x.forget();
    assert.equal(signals[1].aborted, true, "signing out / leaving drops the run");
    be.release();
  });
});

describe("Fabric Data: a long page is drawn as a window", () => {
  test("windowRange: the rows around the scroll position, an odd start so the striping matches the whole list", () => {
    const { FabricExplorer: X } = load();
    assert.deepEqual(plain(X.windowRange(0, 560, 28, 5000)), { start: 0, end: 41, first: 0, visible: 21 });
    const mid = X.windowRange(28 * 1000, 560, 28, 5000);
    assert.deepEqual([mid.first, mid.start, mid.end], [1000, 979, 1041]);
    assert.equal(mid.start % 2, 1);
    assert.deepEqual([X.windowRange(28 * 4990, 560, 28, 5000).end, X.windowRange(1e9, 560, 28, 5000).end], [5000, 5000]);
    assert.deepEqual(plain(X.windowRange(0, 560, 28, 0)), { start: 0, end: 0, first: 0, visible: 21 });
  });

  test("more than 500 rows: a first window in the HTML, the real row count for assistive technology, the rest as a spacer", async () => {
    const env = load(), be = backend({ totals: { inventory: 1000, sales: 1 }, prefs: new Map([["u1", 1000]]) });
    const { x } = await ready(env, be); await until(() => !x.records.loading);
    const html = x.html(), X = env.FabricExplorer;
    assert.match(html, /<table class="fx-grid__table fabric-explorer-table" aria-rowcount="1001">/);
    assert.match(html, /aria-label="Inventory rows, 1,000 on this page"/);
    assert.match(html, /<thead><tr aria-rowindex="1">/);
    assert.equal((html.match(/<tr aria-rowindex="\d+" data-action="fabric-x-select"/g) || []).length, X.VIRTUAL_FIRST);
    assert.match(html, /<tbody data-fx-virtual><tr aria-rowindex="2" data-action="fabric-x-select" data-ds="inventory" data-id="000000000000000000000000">/);
    assert.match(html, new RegExp(`<tr class="fx-vrow" aria-hidden="true" data-fx-spacer><td colspan="5" style="height:${(1000 - X.VIRTUAL_FIRST) * X.ROW_HEIGHT}px"></td></tr></tbody>`));
    assert.match(range(html), /^Page 1 · Rows 1–1,000 of 1,000 · up to 1,000 per page · end of the results$/, "the footer counts the page's rows, not the drawn ones");
    assert.equal(x.items.length, 1000, "the record view and the menus still see the whole page");
  });

  test("scrolling draws the right rows, with their place in the page; nothing redrawn while the window still covers the view", async () => {
    const env = load(), be = backend({ totals: { inventory: 1000, sales: 1 }, prefs: new Map([["u1", 1000]]) });
    const { x } = await ready(env, be); await until(() => !x.records.loading);
    const d = x.records.data, meta = x.columnMeta(x.columns);
    const grid = { scrollTop: 0, clientHeight: 560, querySelectorAll: () => [], focus() {} }, body = { isConnected: true, innerHTML: "", contains: () => false, querySelector: () => null };
    env.document.activeElement = null;
    x.vs = { body, grid, d, meta, start: 0, end: 60, rowHeight: 28, frame: 0, widths: [] };
    const drawn = () => (body.innerHTML.match(/<tr aria-rowindex="(\d+)"/g) || []).map((t) => Number(/\d+/.exec(t)[0]) - 2);
    x.drawWindow(true);
    assert.deepEqual([drawn()[0], drawn().at(-1)], [0, 40]);
    assert.doesNotMatch(body.innerHTML.slice(0, 40), /fx-vrow/, "no spacer above the first rows");
    assert.match(body.innerHTML, new RegExp(`<td colspan="5" style="height:${(1000 - 41) * 28}px"></td></tr>$`));
    grid.scrollTop = 28 * 500; x.drawWindow();
    const rowsNow = drawn();
    assert.deepEqual([rowsNow[0], rowsNow.at(-1)], [479, 540]);
    assert.match(body.innerHTML, new RegExp(`^<tr class="fx-vrow" aria-hidden="true" data-fx-spacer><td colspan="5" style="height:${479 * 28}px"></td></tr><tr aria-rowindex="481" data-action="fabric-x-select" data-ds="inventory" data-id="${idOf(479)}"`));
    assert.match(body.innerHTML, new RegExp(`ITEM-00501`), "row 501 (index 500) is on screen");
    assert.equal(479 * 28 + rowsNow.length * 28 + (1000 - 541) * 28, 1000 * 28, "spacers + rows are the height of the whole page");
    const before = body.innerHTML; grid.scrollTop = 28 * 505; x.drawWindow();
    assert.equal(body.innerHTML, before, "a small scroll inside the drawn margin redraws nothing");
    grid.scrollTop = 28 * 990; x.drawWindow();
    assert.deepEqual([drawn()[0], drawn().at(-1)], [969, 999]);
    assert.doesNotMatch(body.innerHTML.slice(-80), /fx-vrow/, "no spacer under the last rows");
    // The selected row is marked when it is drawn again.
    x.selectedId = idOf(995); x.drawWindow(true);
    assert.match(body.innerHTML, new RegExp(`data-id="${idOf(995)}" class="is-selected" aria-selected="true"`));
  });

  test("500 rows or fewer are drawn whole, exactly as before (no window, no extra attributes)", async () => {
    const env = load(), be = backend({ totals: { inventory: 1000, sales: 1 }, prefs: new Map([["u1", 500]]) });
    const { x } = await ready(env, be); await until(() => !x.records.loading);
    const html = x.html();
    assert.equal((html.match(/<tr data-action="fabric-x-select"/g) || []).length, 500);
    assert.doesNotMatch(html, /aria-rowcount|aria-rowindex|fx-vrow|data-fx-virtual|data-fx-cards/);
    assert.match(html, /<table class="fx-grid__table fabric-explorer-table"><thead><tr><th scope="col"/);
  });

  test("phone cards: the first batch in the HTML, the rest appended in batches", async () => {
    const env = load(), be = backend({ totals: { inventory: 700, sales: 1 }, prefs: new Map([["u1", 700]]) });
    env.context.window.matchMedia = () => ({ matches: true });
    const { x } = await ready(env, be); await until(() => !x.records.loading);
    const html = x.html();
    assert.match(html, /<tbody data-fx-cards>/); assert.doesNotMatch(html, /fx-vrow/);
    assert.equal((html.match(/<tr aria-rowindex="\d+" data-action="fabric-x-select"/g) || []).length, 200);
    const added = [], body = { isConnected: true, hasAttribute: (n) => n === "data-fx-cards", insertAdjacentHTML: (where, h) => added.push([where, (h.match(/<tr /g) || []).length]) };
    const grid = { querySelector: () => body };
    env.document.querySelector = (sel) => (sel.includes("data-grid") ? grid : null);
    x.mountGrid(); await until(() => added.length === 3, 2000);
    assert.deepEqual(added, [["beforeend", 200], ["beforeend", 200], ["beforeend", 100]]);
  });
});

describe("Fabric Data: the option is off for anything else that uses the explorer", () => {
  test("an explorer without allRecords: the old request, the old dropdown, no preferences and no count", async () => {
    const env = load(), be = backend();
    const t = panelOn(env, be);
    const old = new env.FabricExplorer(t.panel, "inventory", {});
    assert.equal(old.all, false); assert.equal(env.FabricExplorer.defaultOptions().allRecords, false);
    old.ensure(); await settle(30);
    const p = be.calls.map(([, path]) => path);
    assert.ok(p.includes("/fabric/inventory/schema"));
    assert.equal(p.some((x) => x.includes("/preferences") || x.includes("/count")), false);
    const q = new URLSearchParams(p.find((x) => x.includes("/records?")).split("?")[1]);
    assert.deepEqual([q.get("window"), q.get("limit")], [null, "100"]);
    const html = old.html();
    assert.match(html, /Rows per page<select id="fabric-inventory-limit" data-action="fabric-x-limit" data-ds="inventory"><option value="50" >50<\/option><option value="100" selected>100<\/option><option value="200" >200<\/option><\/select><\/label>/);
    assert.doesNotMatch(html, /fabric-x-rows|aria-rowcount|data-fx-/);
    assert.match(html, /<span class="fx-gridfoot__range" role="status">Page 1 · Rows 1–100 · more available<\/span>/);
    assert.match(html, /<span class="fabric-window">Showing all dates<\/span>/);
    old.onChange({ dataset: { action: "fabric-x-limit" }, value: "200" }); await settle(30);
    assert.equal(old.query.limit, 200); assert.equal(env.FabricExplorer.formatQuery(old.query), "?limit=200");
    assert.equal(old.applyRows("300"), false); assert.equal(old.query.limit, 200);
    old.pause(); old.resume();
    assert.equal(be.calls.some(([m]) => m === "PUT"), false);
  });

  test("EmployeesPanel creates its explorers without the option", () => {
    const src = require("./support/fabric-all-records-ui").read("EmployeesPanel.js");
    assert.doesNotMatch(src, /allRecords/);
    assert.match(require("./support/fabric-all-records-ui").read("FabricDataPanel.js"), /new FabricExplorer\(this, ds, \{ allRecords: true \}\)/);
  });
});
