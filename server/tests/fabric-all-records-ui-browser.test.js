// Fabric Data "All records" + the editable rows per page in the REAL app (createApp with Fabric on, Microsoft Entra test keys,
// JARC on its fake MongoDB, the real src/fabric backend over tests/support/fabric-fake.js) in a headless Chrome/Edge: what the
// vm tests (fabric-all-records-ui.test.js) can't see. Real typing, Enter, leaving the field and Escape in the toolbar field;
// the preference saved on the server and kept per person; a page assembled from several bounded requests; the windowed list
// while scrolling. Synthetic data only. Skipped without Chrome or Edge.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { createApp } = require("../src/app");
const { createFabricData, fabricLimiter } = require("../src/fabric");
const { loadConfig } = require("../src/config");
const { MemoryStateRepository } = require("../src/repositories/memory-state-repository");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase } = require("../src/db/bootstrap");
const { createDataLayer } = require("../src/data-layer");
const { MemoryFileStore } = require("../src/files/file-store");
const { createEntraVerifier } = require("../src/auth/entra-token");
const { entraEnv } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FakeMongoClient } = require("./support/fake-mongo");
const { FabricFakeClient, inventoryRows } = require("./support/fabric-fake");
const { findBrowser, launch, freePort } = require("./support/headless-browser");

const BROWSER = findBrowser();
const DESKTOP = { width: 1440, height: 900 };
const ROWS = 1300;
// Every /api/v1/fabric request the page makes (URL, method, status, and the body of a write), and console / uncaught errors.
const PROBE = `(() => {
  window.__errors = []; window.__calls = [];
  const oe = console.error.bind(console);
  console.error = (...a) => { window.__errors.push(a.map((x) => (x && x.stack) || String(x)).join(" ")); oe(...a); };
  addEventListener("error", (e) => window.__errors.push("uncaught: " + (e.message || e.type)));
  addEventListener("unhandledrejection", (e) => window.__errors.push("rejection: " + ((e.reason && e.reason.message) || e.reason)));
  const of = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    const res = await of(input, init);
    if (url.includes("/api/v1/fabric")) window.__calls.push({ url: url.replace(/^https?:\\/\\/[^/]+/, ""), status: res.status, method: String((init && init.method) || "GET").toUpperCase(), body: init && typeof init.body === "string" ? init.body : null });
    return res;
  };
})();`;

describe("Fabric Data: All records and rows per page in the real app (headless browser)", { skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let issuer, people, server, base, b, stack, app;

  before(async () => {
    issuer = await createTokenIssuer();
    people = { ada: issuer.person("Ada Reader"), ben: issuer.person("Ben Reader") };
    const port = await freePort();
    base = `http://localhost:${port}`;
    const entra = { ...issuer.config, redirectUri: `${base}/`, appOrigin: base };
    const oids = [people.ada.oid, people.ben.oid].join(",");
    const env = entraEnv({ JARC_FEATURE_FABRIC_DATA: "true", FABRIC_MONGODB_URI: "mongodb://fabric.invalid", FABRIC_MONGODB_DB_NAME: "FabricTestDb", FABRIC_UNINDEXED_SCAN_MAX: "5000", FABRIC_DATA_READER_OIDS: oids });
    const config = loadConfig(env).fabricData;
    const fabricClient = new FabricFakeClient({ docs: [], inventory: { docs: inventoryRows(ROWS) } });
    stack = createFabricData({ config, logger: { warn() {}, error() {} }, createClient: () => fabricClient });
    const fake = new FakeMongoClient();
    const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
    await connection.connect();
    await ensureDatabase(connection.db);
    const dataLayer = createDataLayer({ connection, logger: { error() {} }, fileStore: new MemoryFileStore(), environment: "test" });
    app = createApp({
      repository: new MemoryStateRepository(), environment: "test", logger: { error() {}, warn() {} }, dataLayer,
      auth: { mode: "entra", entra, verify: createEntraVerifier({ ...entra, keySet: issuer.keySet }) },
      accessPolicy: "development_shared", betaOpenEditing: true,
      apiTokens: { key: crypto.randomBytes(32), adminObjectIds: [], issuePerHour: 1000, maxActive: 1000 },
      // The real limits of the session routes (30 requests in 10 s, 3 at once): the page must stay inside them on its own.
      fabricData: { config, service: stack.service, values: stack.values, limiter: fabricLimiter() }
    });
    server = await new Promise((resolve) => { const s = app.listen(port, "127.0.0.1", () => resolve(s)); });
    b = await launch(BROWSER);
    await b.motionPreference("reduce");
    await b.send("Page.addScriptToEvaluateOnNewDocument", { source: PROBE });
  });
  after(async () => { await b?.close(); app?.locals.realtime?.closeAll(); await new Promise((r) => (server ? server.close(r) : r())); await stack?.close(); });

  const wait = (expr, ms = 15000) => b.waitFor(expr, ms);
  const text = (sel) => b.evaluate(`document.querySelector(${JSON.stringify(sel)})?.textContent || ""`);
  const json = async (expr) => JSON.parse(await b.evaluate(`JSON.stringify(${expr})`));
  const calls = () => json("window.__calls || []");
  const records = async () => (await calls()).filter((c) => c.url.startsWith("/api/v1/fabric/inventory/records?")).map((c) => ({ ...c, q: Object.fromEntries(new URLSearchParams(c.url.split("?")[1])) }));
  const puts = async () => (await calls()).filter((c) => c.method === "PUT" && c.url === "/api/v1/fabric/preferences");
  const noErrors = async (label) => assert.deepEqual(await json("window.__errors || []"), [], `${label}: console errors`);
  const FIELD = "#fabric-inventory-limit", GRID = '[data-grid="inventory"]', LIST = ".fabric-explorer-table tbody tr[data-action]";
  const pager = async () => (await text(".fx-gridfoot__range")).replace(/\s+/g, " ").trim();
  const idle = `!document.querySelector('#fabric-root [aria-busy="true"]') && document.querySelectorAll(${JSON.stringify(LIST)}).length > 0`;
  let current = null;
  const signIn = async (person) => {
    if (current === person) return;
    await b.open(`${base}/api/v1/health`, DESKTOP);
    const nonce = await b.evaluate(`fetch("/api/v1/auth/sign-in/start", { method: "POST" }).then((r) => r.json()).then((s) => s.nonce)`);
    const idToken = await person.idToken(nonce);
    assert.equal(await b.evaluate(`fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: ${JSON.stringify(idToken)} }) }).then((r) => r.status)`), 201, `sign-in ${person.name}`);
    current = person;
  };
  const openList = async () => {
    await b.open(`${base}/fabric/inventory`, DESKTOP);
    assert.ok(await wait("!!document.querySelector('.app-shell')", 20000), "app loaded");
    assert.ok(await wait(idle, 30000), "inventory rows");
  };
  // Really types into the field: focus, select what is there, insert the text (input events, as a keyboard would).
  const type = async (value) => {
    assert.equal(await b.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(FIELD)}); if (!el) return false; el.focus(); el.select(); return document.activeElement === el; })()`), true, "the field takes focus");
    // (Emptying the field: the selection is deleted the way the Delete key does it, with its input event.)
    if (value === "") await b.evaluate(`document.execCommand("delete")`); else await b.send("Input.insertText", { text: value });
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(FIELD)}).value`), value);
  };

  test("1. default: All records, 200 rows, the total beside the rows on the page; type a size + Enter: saved, assembled, windowed", async () => {
    await signIn(people.ada);
    await openList();
    let recs = await records();
    assert.deepEqual([recs[0].q.window, recs[0].q.limit, recs[0].q.dateFrom, recs[0].q.cursor], ["all", "200", undefined, undefined]);
    assert.ok((await calls()).findIndex((c) => c.url === "/api/v1/fabric/preferences") < (await calls()).findIndex((c) => c.url.startsWith("/api/v1/fabric/inventory/records?")), "the setting is read before the first rows");
    assert.equal(await b.evaluate(`document.querySelectorAll(${JSON.stringify(LIST)}).length`), 200);
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(FIELD)}).value`), "200");
    assert.equal(await b.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(FIELD)}); return el.tagName + ":" + el.type + ":" + el.labels[0].textContent; })()`), "INPUT:text:Rows per page", "an editable, labelled field");
    assert.equal(await text(".fabric-window"), "All records");
    assert.ok(await wait(`/of about 1,300 .source estimate./.test(document.querySelector(".fx-gridfoot__range")?.textContent || "")`), `the total arrives: ${await pager()}`);
    // The whole dataset's total is the source's own estimate here (no filter): it is labelled as one, never as an exact count.
    assert.equal(await pager(), "Page 1 · Rows 1–200 of about 1,300 (source estimate) · up to 200 per page · more available");
    assert.equal(await b.evaluate(`!!document.querySelector('[data-action="fabric-x-rows-reset"]')`), false, "no Reset on the default");
    assert.equal(await b.evaluate(`document.querySelector(".fabric-explorer-table").hasAttribute("aria-rowcount")`), false, "200 rows are drawn whole");

    // 650 + Enter: saved for this person, then 200 + 200 + 200 + 50 following the cursor, one request at a time.
    const n = recs.length;
    await type("650");
    await b.key("Enter");
    assert.ok(await wait(`(window.__calls || []).some((c) => c.method === "PUT" && c.url === "/api/v1/fabric/preferences" && c.status === 200)`), "saved");
    assert.deepEqual((await puts()).map((c) => [c.status, c.body]), [[200, '{"rowsPerPage":650}']]);
    assert.ok(await wait(`/Rows 1–650 of about 1,300 .source estimate./.test(document.querySelector(".fx-gridfoot__range")?.textContent || "")`, 30000), `650 rows: ${await pager()}`);
    recs = (await records()).slice(n);
    assert.deepEqual(recs.map((c) => c.q.limit), ["200", "200", "200", "50"]);
    assert.deepEqual(recs.map((c) => c.status), [200, 200, 200, 200]);
    assert.ok(recs.every((c, i) => (i === 0 ? c.q.cursor === undefined : Boolean(c.q.cursor)) && c.q.window === "all"), "each request continues from the previous one");
    assert.equal(new Set(recs.map((c) => c.q.cursor)).size, 4, "four different positions");
    assert.equal(await pager(), "Page 1 · Rows 1–650 of about 1,300 (source estimate) · up to 650 per page · more available");
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(FIELD)}).value`), "650");
    assert.match(await text(".fx-rows__msg"), /^Saved: 650 rows per page is your default for every Fabric dataset\.$/);
    assert.equal(await text('[data-action="fabric-x-rows-reset"]'), "Reset to 200");
    assert.doesNotMatch(await b.evaluate("location.search"), /limit/, "the page size is not in the address");
    assert.equal((await calls()).filter((c) => c.status === 429 || c.status === 503).length, 0, "inside the server's limits");

    // More than 500 rows: a window over the list. Assistive technology is told the real size; scrolling shows the right rows.
    assert.equal(await b.evaluate(`document.querySelector(".fabric-explorer-table").getAttribute("aria-rowcount")`), "651");
    const drawn = () => json(`(() => { const rows = [...document.querySelectorAll(${JSON.stringify(LIST)})], g = document.querySelector(${JSON.stringify(GRID)}).getBoundingClientRect(); const seen = rows.filter((r) => { const b = r.getBoundingClientRect(); return b.bottom > g.top + 40 && b.top < g.bottom; }); return { count: rows.length, first: Number(rows[0].getAttribute("aria-rowindex")), last: Number(rows.at(-1).getAttribute("aria-rowindex")), seenFirst: Number(seen[0]?.getAttribute("aria-rowindex")), seenLast: Number(seen.at(-1)?.getAttribute("aria-rowindex")), ids: rows.map((r) => r.dataset.id), height: document.querySelector(${JSON.stringify(GRID)}).scrollHeight }; })()`);
    const top = await drawn();
    assert.ok(top.count < 200 && top.first === 2, `only a window is in the page: ${JSON.stringify({ ...top, ids: 0 })}`);
    const all = new Map();
    const note = (d) => d.ids.forEach((id, i) => { const at = d.first + i; assert.ok(!all.has(at) || all.get(at) === id, `row ${at} is always the same record`); all.set(at, id); });
    note(top);
    // Step down the whole list: every position is drawn at some point, each with one record; the height never jumps.
    for (let y = 0; ; y += 600) {
      const done = await b.evaluate(`(() => { const g = document.querySelector(${JSON.stringify(GRID)}); g.scrollTop = ${y}; return g.scrollTop + g.clientHeight >= g.scrollHeight - 1; })()`);
      await b.waitFor("false", 80);
      const d = await drawn();
      assert.ok(d.seenFirst >= d.first && d.seenLast <= d.last && d.seenLast > d.seenFirst, `rows on screen are drawn rows at ${y}: ${JSON.stringify({ ...d, ids: 0 })}`);
      assert.ok(Math.abs(d.height - top.height) <= 2 * 650, `the list keeps its height at ${y}: ${d.height} vs ${top.height}`);
      note(d);
      if (done) { assert.equal(d.last, 651, "the last row of the page is reached"); break; }
      assert.ok(y < 200000, "the list ends");
    }
    assert.equal(all.size, 650, "all 650 positions were drawn");
    assert.equal(new Set(all.values()).size, 650, "650 different records: none repeated, none missing");
    await noErrors("650 rows");
  });

  test("2. Next / Previous across assembled pages; invalid entries; Escape; leaving the field applies", async () => {
    await signIn(people.ada);
    await openList();
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(FIELD)}).value`), "650", "a later visit: the saved size");
    assert.equal((await records())[0].q.limit, "200"); assert.equal((await records()).length, 4, "650 rows again: four requests");
    await b.evaluate(`document.querySelector('[data-action="fabric-x-page"][data-dir="next"]').click()`);
    assert.ok(await wait(`/Page 2 · Rows 651–1,300 of about 1,300 .source estimate./.test(document.querySelector(".fx-gridfoot__range")?.textContent || "")`, 30000), `page 2: ${await pager()}`);
    assert.equal(await pager(), "Page 2 · Rows 651–1,300 of about 1,300 (source estimate) · up to 650 per page · end of the results");
    assert.equal(await b.evaluate(`document.querySelector('[data-action="fabric-x-page"][data-dir="next"]').disabled`), true);
    await b.evaluate(`document.querySelector('[data-action="fabric-x-page"][data-dir="prev"]').click()`);
    assert.ok(await wait(`/Page 1 · Rows 1–650 of/.test(document.querySelector(".fx-gridfoot__range")?.textContent || "")`, 30000), `page 1 again: ${await pager()}`);

    // Invalid entries: an alert, nothing saved, nothing loaded, the size in use stays.
    const before = (await records()).length;
    for (const [value, re] of [["2.5", /digits only/], ["0", /can't be zero/], ["-5", /can't be negative/], ["abc", /digits only/], ["5001", /at most 5,000 for now \(you entered 5,001\)/], ["", /is empty/]]) {
      await type(value);
      await b.key("Enter");
      assert.ok(await wait(`document.querySelector(${JSON.stringify(FIELD)})?.getAttribute("aria-invalid") === "true" && !!document.querySelector('.fx-rows__msg.is-error:not([role])')`), `${JSON.stringify(value)} is refused`);
      const msg = await text(".fx-rows__msg");
      assert.match(msg, re, value); assert.match(msg, /Nothing was changed: still 650 per page\.$/, value);
      assert.equal(await b.evaluate(`document.activeElement === document.querySelector(${JSON.stringify(FIELD)})`), true, "focus stays in the field to correct it");
      assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(FIELD)}).getAttribute("aria-describedby").includes("fabric-inventory-limit-msg")`), true);
    }
    assert.equal((await puts()).length, 0, "nothing was sent to be saved");
    assert.equal((await records()).length, before, "nothing was loaded");
    // Escape: the number in use comes back, the message goes.
    await type("77");
    await b.key("Escape");
    assert.ok(await wait(`document.querySelector(${JSON.stringify(FIELD)})?.value === "650" && !document.querySelector(".fx-rows__msg.is-error")`), "Escape restores 650");
    assert.equal((await puts()).length, 0);
    // Leaving the field applies what was typed.
    await type("300");
    await b.evaluate(`document.querySelector("#fabric-inventory-q").focus()`);
    assert.ok(await wait(`(window.__calls || []).some((c) => c.method === "PUT" && c.status === 200)`), "saved on leaving the field");
    assert.deepEqual((await puts()).map((c) => c.body), ['{"rowsPerPage":300}'], "saved once");
    assert.ok(await wait(`/Rows 1–300 of about 1,300 .source estimate. · up to 300 per page/.test(document.querySelector(".fx-gridfoot__range")?.textContent || "")`, 30000), `300 rows: ${await pager()}`);
    assert.deepEqual((await records()).slice(before).map((c) => c.q.limit), ["200", "100"]);
    assert.equal(await b.evaluate(`document.querySelectorAll(${JSON.stringify(LIST)}).length`), 300, "300 rows are drawn whole (no window)");
    await noErrors("field");
  });

  test("3. the setting is the person's: another person in the same browser gets 200; nothing about it in browser storage; Reset to 200", async () => {
    const stored = async () => JSON.stringify(await json("[Object.entries(localStorage), Object.entries(sessionStorage)]"));
    assert.doesNotMatch(await stored(), /rowsPerPage|"300"|limit/i, "the page size is not kept in the browser");
    await signIn(people.ben);
    await openList();
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(FIELD)}).value`), "200", "the second person starts at the default");
    assert.deepEqual((await records()).map((c) => c.q.limit), ["200"]);
    assert.match(await pager(), /^Page 1 · Rows 1–200 of about 1,300 .source estimate. · up to 200 per page · more available$|^Page 1 · Rows 1–200 counting the total… · up to 200 per page · more available$/);
    await type("40"); await b.key("Enter");
    assert.ok(await wait(`/Rows 1–40 .*up to 40 per page/.test(document.querySelector(".fx-gridfoot__range")?.textContent || "")`, 30000), await pager());
    await signIn(people.ada);
    await openList();
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(FIELD)}).value`), "300", "the first person's own setting, untouched by the second's");
    // Reset to 200.
    await b.evaluate(`document.querySelector('[data-action="fabric-x-rows-reset"]').click()`);
    assert.ok(await wait(`(window.__calls || []).some((c) => c.method === "PUT" && c.status === 200)`), "reset saved");
    assert.deepEqual((await puts()).map((c) => c.body), ['{"rowsPerPage":null}']);
    assert.ok(await wait(`/Rows 1–200 of about 1,300 .source estimate. · up to 200 per page/.test(document.querySelector(".fx-gridfoot__range")?.textContent || "") && !document.querySelector('[data-action="fabric-x-rows-reset"]')`, 30000), await pager());
    assert.match(await text(".fx-rows__msg"), /^Back to the default: 200 rows per page\.$/);
    await noErrors("people");
  });

  test("4. chosen dates are sent as chosen, never with window=all; Clear filters returns to All records", async () => {
    await signIn(people.ada);
    await b.open(`${base}/fabric/inventory?dateFrom=2000-01-01&dateTo=2000-01-31&limit=50`, DESKTOP);
    assert.ok(await wait(`(window.__calls || []).some((c) => c.url.startsWith("/api/v1/fabric/inventory/records?"))`, 30000));
    assert.ok(await wait(`!document.querySelector('#fabric-root [aria-busy="true"]') && !!document.querySelector('[data-action="fabric-x-clear"]')`, 30000), "the chosen dates are a filter that can be cleared");
    let q = (await records()).at(-1).q;
    assert.deepEqual([q.dateFrom, q.dateTo, q.window, q.limit], ["2000-01-01", "2000-01-31", undefined, "200"], "the address's dates are kept; its old limit= is ignored");
    assert.match(await text(".fx-filterbar"), /2000-01-01 – 2000-01-31/);
    await b.evaluate(`document.querySelector('[data-action="fabric-x-clear"]').click()`);
    assert.ok(await wait(idle, 30000), "rows again");
    q = (await records()).at(-1).q;
    assert.deepEqual([q.dateFrom, q.dateTo, q.window], [undefined, undefined, "all"]);
    assert.equal(await text(".fabric-window"), "All records");
    assert.equal(await b.evaluate("location.search"), "");
    await noErrors("dates");
  });
});
