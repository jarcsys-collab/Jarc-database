// Application versioning and the update notice in the REAL app, with real server swaps on ONE fake MongoDB, ONE port and ONE
// headless browser profile (same cookies, HTTP cache and sessionStorage throughout), like r6-board-cache-transition:
//   OLD  = the production release (JARC_APPVER_OLD_REF, default 197f2d9; its own server/src and site/ read from git)
//   NEW  = this release
//   NEW2 = this release with two changed files (a script and a stylesheet): the next deployment
// Scenarios: OLD -> NEW with an open tab (the first deployment of this feature: the old page can't tell, keeps working, and a
// reload gets versioned files); a fresh session; an open tab across NEW -> NEW2 with the server down in between (failed checks
// show nothing and back off, then one notice); "Later" remembered per version; Reload asks first about an open record's
// edits, an unsaved view change (filter/search) and a save in flight, and can be cancelled; reload keeps saved views; only
// the changed files get new URLs (the others come from the cache / 304); return from sleep (visibility + time jump);
// back/forward cache; signed-out (401) unaffected; two tabs ("Later" in one hides it in the other); mobile and desktop;
// rollback NEW -> OLD shows the notice; a failed save blocks Reload; a tab restored from the HTTP cache (session restore)
// runs exactly its own release's files (immutable ?v= URLs) and gets the notice; session expiry and a proxy error page
// cause no notice storm, no reload and no sign-out loop.
// Never reloads by itself. Offline, synthetic values only; one headless browser. Skipped when no Chrome or Edge is installed.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const express = require("express");
const { FakeMongoClient } = require("./support/fake-mongo");
const { createTokenIssuer } = require("./support/entra-tokens");
const { findBrowser, launch, sleep, freePort } = require("./support/headless-browser");
const { checkInteractable, verifyControl, realClick, summary } = require("./support/interactable");

const BROWSER = findBrowser();
const OLD_REF = process.env.JARC_APPVER_OLD_REF || "197f2d9";
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const NEEDED = ["server/src", "server/package.json", "server/tests/helpers.js", "server/tests/support", "site"];
const THIS = path.join(REPO_ROOT, "server");
const CHANGED = ["assets/AppView.js", "assets/column-ui.css"];

function oldSource() {
  if (process.env.JARC_APPVER_OLD_SOURCE) return path.resolve(process.env.JARC_APPVER_OLD_SOURCE);
  const dir = path.join(REPO_ROOT, "server", "node_modules", ".cache", `jarc-appver-${OLD_REF.replace(/[^0-9A-Za-z_-]/g, "")}`);
  if (fs.existsSync(path.join(dir, ".complete"))) return dir;
  const git = (args, input) => execFileSync("git", args, { cwd: REPO_ROOT, input, maxBuffer: 256 * 1024 * 1024 });
  const listing = git(["ls-tree", "-r", OLD_REF, "--", ...NEEDED]).toString("utf8").split("\n").filter(Boolean)
    .map((line) => { const [meta, file] = line.split("\t"); const [, type, sha] = meta.split(" "); return { type, sha, file }; }).filter((e) => e.type === "blob");
  const out = git(["cat-file", "--batch"], listing.map((e) => e.sha).join("\n") + "\n");
  let at = 0;
  for (const entry of listing) {
    const eol = out.indexOf(10, at), size = Number(out.subarray(at, eol).toString("utf8").split(" ")[2]);
    const target = path.join(dir, ...entry.file.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, out.subarray(eol + 1, eol + 1 + size));
    at = eol + 1 + size + 1;
  }
  fs.writeFileSync(path.join(dir, ".complete"), OLD_REF);
  return dir;
}

async function serve(serverDir, { fake, issuer, port, siteDir = null }) {
  const need = (m) => require(path.join(serverDir, "src", m));
  const { MongoConnection } = need("db/connection"), { ensureDatabase } = need("db/bootstrap"), { createDataLayer } = need("data-layer");
  const { MemoryFileStore } = need("files/file-store"), { createApp } = need("app"), { createEntraVerifier } = need("auth/entra-token");
  const { MemoryStateRepository } = need("repositories/memory-state-repository");
  const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
  await connection.connect();
  await ensureDatabase(connection.db);
  const dataLayer = createDataLayer({ connection, logger: { error() {} }, fileStore: new MemoryFileStore(), recordSearch: "off" });
  await dataLayer.searchIndex?.catchUp?.();
  const entra = { ...issuer.config, redirectUri: `http://localhost:${port}/`, appOrigin: `http://localhost:${port}` };
  const app = createApp({ repository: new MemoryStateRepository(), environment: "test", dataLayer, auth: { mode: "entra", entra, verify: createEntraVerifier({ ...entra, keySet: issuer.keySet }) }, accessPolicy: "role_based", logger: { error() {} }, ...(siteDir ? { siteDir } : {}) });
  const outer = express();
  // Test switches: a proxy error page for every API request (Railway while deploying), and an older page served for board
  // links as a browser restoring a tab from its HTTP cache would (session restore).
  outer.use((req, res, next) => {
    if (HOOKS.proxyDown && req.path.startsWith("/api/v1/")) return res.status(502).type("html").send("<html><body>Application failed to respond</body></html>");
    if (HOOKS.replay && req.method === "GET" && req.path.startsWith("/boards/")) return res.set("Cache-Control", "no-cache").type("html").send(HOOKS.replay);
    next();
  });
  outer.get("/__test/id-token", async (req, res) => res.set("Cache-Control", "no-store").json({ token: await issuer.token({ oid: String(req.query.oid), name: String(req.query.name), email: `${req.query.name}@example.invalid`, preferred_username: `${req.query.name}@example.invalid`, nonce: String(req.query.nonce || ""), roles: req.query.admin === "1" ? ["JARC.Admin"] : [] }) }));
  outer.use((req, res, next) => app(req, res, next));
  const server = await new Promise((resolve) => { const s = outer.listen(port, "127.0.0.1", () => resolve(s)); });
  return { db: connection.db, close: () => { app.locals.realtime?.closeAll(); server.closeAllConnections?.(); return new Promise((resolve) => server.close(resolve)); } };
}

const HOOKS = { proxyDown: false, replay: null };
const OID = "0d0d0d0d-0000-4000-8000-0000000000f1";
const COLUMNS = [{ key: "serial", label: "Name", type: "text", required: true }, { key: "state", label: "State", type: "status", options: ["Open", "Done"] }, { key: "note", label: "Note", type: "text" }];
const DONE_ONLY = { op: "and", rules: [{ key: "state", cmp: "in", values: ["Done"] }] };
const NOTICE = ".build-update-notice";

describe(`Application versioning in the real app (${OLD_REF} -> this release -> next -> rollback)`, { skip: BROWSER ? false : "no Chrome or Edge installed", timeout: 180000 }, () => {
  const fake = new FakeMongoClient();
  let b, port, base, issuer, oldDir, site2, s = null, plain, probeId, firstAssets = null;
  const log = [];
  before(async () => {
    port = await freePort(); base = `http://localhost:${port}`; issuer = await createTokenIssuer(); oldDir = path.join(oldSource(), "server");
    site2 = fs.mkdtempSync(path.join(os.tmpdir(), "jarc-appver-site2-"));
    fs.cpSync(path.join(REPO_ROOT, "site"), site2, { recursive: true });
    fs.appendFileSync(path.join(site2, "assets", "AppView.js"), '\n;window.__appverBuild = "next";\n');
    fs.appendFileSync(path.join(site2, "assets", "column-ui.css"), "\n/* next deployment */\n");
    b = await launch(BROWSER);
    await b.motionPreference?.("reduce");
  });
  after(async () => { await s?.close().catch(() => {}); await b?.close(); fs.rmSync(site2, { recursive: true, force: true }); if (log.length) console.log(JSON.stringify(log, null, 1)); });

  const RELEASES = { old: () => [oldDir], now: () => [THIS], next: () => [THIS, site2] };
  let running = null;
  const swap = async (name) => { if (s) await s.close(); s = null; running = name; if (name) { const [dir, siteDir] = RELEASES[name](); s = await serve(dir, { fake, issuer, port, siteDir }); } };
  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }, ${body ? `body: ${JSON.stringify(JSON.stringify(body))},` : ""} }); return JSON.stringify({ status: r.status, body: await r.json().catch(() => null) }); })()`).then(JSON.parse);
  const signIn = async () => {
    await b.open(`${base}/api/v1/health`, { width: 1440, height: 900 });
    return b.evaluate(`(async () => { const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=${OID}&name=ada&admin=1&nonce=" + start.nonce)).json(); return (await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) })).status; })()`);
  };
  // Before every page load: a switch (sessionStorage "hold-save") holding record PATCH requests until window.__releaseSave(),
  // a page-load marker, and a controllable visibility state and clock offset (to simulate a hidden tab and a machine asleep).
  const probe = async () => {
    if (probeId) await b.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: probeId });
    probeId = (await b.send("Page.addScriptToEvaluateOnNewDocument", { source: `window.__loadId = Math.random().toString(36).slice(2);
      (() => { let vis = "visible"; Object.defineProperty(document, "visibilityState", { configurable: true, get: () => vis }); Object.defineProperty(document, "hidden", { configurable: true, get: () => vis === "hidden" });
        window.__setVisible = (v) => { vis = v ? "visible" : "hidden"; document.dispatchEvent(new Event("visibilitychange")); };
        const realNow = Date.now.bind(Date); let offset = 0; Date.now = () => realNow() + offset; window.__sleepFor = (ms) => { offset += ms; }; })();
      (() => { const real = window.fetch.bind(window), held = []; window.__versionRequests = 0; window.__noVersion = []; window.__heldSaves = () => held.length; window.__releaseSave = () => { sessionStorage.removeItem("hold-save"); held.splice(0).forEach((go) => go()); };
        window.fetch = (input, init) => { const u = String(input?.url || input), m = String(init?.method || input?.method || "GET").toUpperCase(); if (u.includes("/api/v1/version") && !u.includes("probe=1")) { window.__versionRequests += 1; (window.__versionWhy ||= []).push(String(new Error().stack).slice(0, 600)); } if (sessionStorage.getItem("fail-save") === "fail" && m === "PATCH" && /\\/records\\/[0-9a-f]{24}/.test(u)) return Promise.resolve(new Response(JSON.stringify({ error: { code: "INTERNAL", message: "test failure" } }), { status: 500, headers: { "Content-Type": "application/json" } })); if (sessionStorage.getItem("hold-save") === "hold" && m === "PATCH" && /\\/records\\/[0-9a-f]{24}/.test(u)) return new Promise((resolve, reject) => held.push(() => real(input, init).then(resolve, reject))); return real(input, init).then((r) => { if (u.includes("/api/v1/") && r.ok && !r.headers.get("X-JARC-Version")) window.__noVersion.push(m + " " + new URL(u, location.href).pathname); return r; }); }; })();` })).result?.identifier;
  };
  const cell = (serial, key) => `tr:has([aria-label="Name: ${serial}"]) td[data-column-key="${key}"]`;
  // Real data finished loading: the board's own rows in its group tables, no skeleton/loading table, the server's copy.
  const loaded = () => b.waitFor(`(document.querySelector(".board-title-input")?.value ?? document.querySelector(".board-head h1")?.textContent) === "Plain" && document.querySelectorAll("tr[data-record-context]").length > 0 && !document.querySelector('.skeleton-region[aria-busy="true"]') && (document.querySelector(".board-surface")?.dataset.boardFreshness ?? "current") === "current"`, 25000);
  const openBoard = async (width = 1440, height = 900) => { await b.open(`${base}/boards/${plain.id}`, { width, height }); assert.ok(await loaded(), "board data loaded"); };
  const notices = () => b.evaluate(`document.querySelectorAll(${JSON.stringify(NOTICE)}).length`);
  const state = () => b.evaluate("window.JarcBuildCheck ? JSON.stringify(JarcBuildCheck.state()) : 'null'").then(JSON.parse);
  const assets = () => b.evaluate(`JSON.stringify([...document.querySelectorAll("script[src], link[rel=stylesheet]")].map((e) => e.getAttribute("src") || e.getAttribute("href")))`).then(JSON.parse);
  const serverVersion = () => b.evaluate(`fetch("/api/v1/version?probe=1", { cache: "no-store" }).then((r) => r.ok ? r.json().then((j) => j.version) : "status " + r.status)`);
  const edit = async (serial, key, value) => {
    await b.evaluate(`document.querySelector(${JSON.stringify(cell(serial, key) + " .cell-display")}).click()`); await sleep(150);
    await b.evaluate(`(() => { const i = document.querySelector('.cell-input'); i.value = ${JSON.stringify(value)}; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
  };
  const stored = async (serial) => { const board = await s.db.collection("boards").findOne({ name: "Plain" }); return s.db.collection("records").findOne({ boardId: board._id, "values.serial": serial }); };
  const waitStored = async (serial, key, value, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if ((await stored(serial))?.values?.[key] === value) return true; await sleep(150); } return false; };
  const sharedViews = async () => ((await s.db.collection("boards").findOne({ name: "Plain" }))?.savedViews || []).map((v) => v.name).sort();
  const click = async (selector, options = {}) => { const r = await checkInteractable(b, selector, { scroll: false, ...options }); assert.equal(r.ok, true, `${selector} usable ${JSON.stringify(summary(r))}`); await realClick(b, r.center.x, r.center.y); return r; };

  test(`1. ${OLD_REF} (production) -> this release with a tab open: the old page keeps working; a reload gets versioned files`, async () => {
    await swap("old");
    assert.equal(await signIn(), 201);
    const ws = (await api("POST", "/workspaces", { name: "Versioning space" })).body.workspace;
    plain = (await api("POST", `/workspaces/${ws.id}/boards`, { name: "Plain", columns: COLUMNS })).body.board;
    assert.equal((await api("POST", `/boards/${plain.id}/records/batch`, { records: Array.from({ length: 6 }, (_, n) => ({ values: { serial: `Job ${n + 1}`, state: n % 2 ? "Open" : "Done", note: `note ${n + 1}` } })) })).status, 201);
    const board = (await api("GET", `/boards/${plain.id}`)).body.board;
    assert.equal((await api("PATCH", `/boards/${plain.id}`, { expectedVersion: board.version, savedViews: [{ name: "Yard work", state: { view: "table", filter: DONE_ONLY } }] })).status, 200);
    await probe();
    await openBoard();
    assert.equal(await b.evaluate("typeof window.JarcBuildCheck"), "undefined", `${OLD_REF} has no version check`);
    assert.ok((await assets()).every((u) => !u.includes("?v=")), "old release: unversioned asset URLs");
    const loadId = await b.evaluate("window.__loadId");
    await swap("now");
    await edit("Job 1", "note", "saved by the old page on the new server");
    assert.ok(await waitStored("Job 1", "note", "saved by the old page on the new server"), "the open old page keeps working against the new server");
    assert.equal(await b.evaluate("window.__loadId"), loadId, "never reloaded by itself");
    await openBoard();
    const urls = await assets();
    assert.ok(urls.length > 60 && urls.every((u) => /\?v=[0-9a-f]{10}$/.test(u)), "after a reload: every script and stylesheet versioned");
    assert.equal(await b.evaluate("typeof JarcBuildCheck.state"), "function", "the new code runs (not a cached old copy)");
    assert.equal(await notices(), 0);
  });

  test("2. fresh session: no notice, the page's version = the server's, every loaded script/stylesheet versioned, no extra checks", async () => {
    await openBoard();
    const own = await b.evaluate("JarcBuildCheck.version");
    assert.match(own, /^[0-9a-f]{12}$/);
    assert.equal(await serverVersion(), own);
    assert.equal(await b.evaluate(`document.querySelector('meta[name="jarc-version"]').content`), own);
    const loadedAssets = await b.evaluate(`JSON.stringify(performance.getEntriesByType("resource").map((e) => new URL(e.name)).filter((u) => /^\\/assets\\/.*\\.(js|css)$/.test(u.pathname)).map((u) => u.pathname + u.search))`).then(JSON.parse);
    assert.ok(loadedAssets.length > 60 && loadedAssets.every((u) => /\?v=[0-9a-f]{10}$/.test(u)), `every script/stylesheet fetched with ?v= (${loadedAssets.filter((u) => !u.includes("?v=")).join(", ")})`);
    await sleep(1500);
    assert.equal(await b.evaluate("window.__versionRequests"), 0, `a fresh load makes no version request (API responses carry it); without the header: ${await b.evaluate("JSON.stringify(window.__noVersion)")}; why: ${await b.evaluate("JSON.stringify(window.__versionWhy || [])")}`);
    assert.equal(await notices(), 0);
    firstAssets = await assets();
  });

  test("3. open tab across a deployment (now -> next) with the server down in between: no notice spam, retry later, then one notice", async () => {
    await openBoard();
    const loadId = await b.evaluate("window.__loadId"), own = await b.evaluate("JarcBuildCheck.version");
    await swap(null);
    // Returning after a long absence: a check at once, which fails (server down) -> nothing shown, retried later.
    await b.evaluate("__setVisible(false)"); await b.evaluate(`__sleepFor(${10 * 60 * 1000})`); await b.evaluate("__setVisible(true)");
    assert.ok(await b.waitFor("JarcBuildCheck.state().failures === 1", 8000), "the check failed");
    let st = await state();
    assert.ok(st.retryInMs > 0 && st.retryInMs <= 30000, `retry scheduled with backoff (${st.retryInMs} ms)`);
    const requests = await b.evaluate("window.__versionRequests");
    await b.evaluate("__setVisible(false)"); await b.evaluate("__setVisible(true)"); await sleep(300);
    assert.equal(await b.evaluate("window.__versionRequests"), requests, "visible again within a minute: no extra request");
    assert.equal(await notices(), 0, "no notice while the server can't be reached");
    await swap("next");
    // Nothing is called by the test: the app's own triggers (live updates reconnecting, API responses) find the new version.
    assert.ok(await b.waitFor(`document.querySelectorAll(${JSON.stringify(NOTICE)}).length === 1`, 45000), "the notice appears by itself");
    st = await state();
    assert.notEqual(st.latest, own);
    assert.equal(st.latest, await serverVersion());
    assert.equal(st.failures, 0, "reachable again: failures reset");
    log.push({ step: "notice after deploy", versionRequests: await b.evaluate("window.__versionRequests"), st });
    assert.equal(await b.evaluate("window.__loadId"), loadId, "never reloaded by itself");
    assert.equal(await b.evaluate("window.__appverBuild ?? null"), null, "the tab still runs the code it loaded");
    for (let i = 0; i < 3; i += 1) await b.evaluate("JarcBuildCheck.check()");
    assert.equal(await notices(), 1, "one notice, however many checks");
  });

  test("4. Later hides it for that version (remembered in this browser); another version shows it again", async () => {
    await click(`${NOTICE} [data-action="build-later"]`);
    assert.equal(await notices(), 0);
    const next = await serverVersion();
    assert.equal(await b.evaluate(`localStorage.getItem("jarc-update-dismissed")`), next);
    await b.evaluate("JarcBuildCheck.check()"); await sleep(400);
    await b.evaluate(`JarcBuildCheck.observe(${JSON.stringify(next)}, true)`);
    await b.evaluate("__setVisible(false)"); await b.evaluate(`__sleepFor(${10 * 60 * 1000})`); await b.evaluate("__setVisible(true)"); await sleep(400);
    assert.equal(await notices(), 0, "the same version: not shown again");
    await b.evaluate(`JarcBuildCheck.observe("abcdefabcdef", true)`);
    assert.equal(await notices(), 1, "a different version: shown again");
    await click(`${NOTICE} [data-action="build-later"]`);
    await b.evaluate(`localStorage.removeItem("jarc-update-dismissed")`);
    await b.evaluate("JarcBuildCheck.check()");
    assert.ok(await b.waitFor(`!!document.querySelector(${JSON.stringify(NOTICE)})`, 5000));
  });

  test("5. Reload asks first (record edits, unsaved view/filter change); a save in flight is waited for, never cut off", async () => {
    const loadId = await b.evaluate("window.__loadId");
    const reloadAsks = async (pattern, label) => {
      await click(`${NOTICE} [data-action="build-reload"]`);
      assert.ok(await b.waitFor(`document.querySelector(${JSON.stringify(NOTICE)})?.dataset.mode === "confirm"`, 3000), `${label}: asks first`);
      const text = await b.evaluate(`document.querySelector(${JSON.stringify(NOTICE)}).textContent`);
      assert.match(text, pattern, `${label}: says what would be lost`);
      await click(`${NOTICE} [data-action="build-reload-cancel"]`);
      assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(NOTICE)})?.dataset.mode`), "notice", `${label}: Cancel goes back to the notice`);
      assert.equal(await b.evaluate("window.__loadId"), loadId, `${label}: not reloaded`);
    };
    // (a) the open record form with an edit
    await b.evaluate(`document.querySelector(${JSON.stringify('tr:has([aria-label="Name: Job 2"]) [data-action="edit"]')}).click()`);
    assert.ok(await b.waitFor("!!document.querySelector('form.record-drawer [name=note]')", 5000), "record form open");
    await b.evaluate("(() => { const i = document.querySelector('form.record-drawer [name=note]'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); })()");
    await b.send("Input.insertText", { text: " typed" });
    await reloadAsks(/open record has unsaved edits/, "record form");
    assert.equal(await b.evaluate("document.querySelector('form.record-drawer [name=note]')?.value"), "note 2 typed", "the typed edit is still there");
    await b.evaluate("(() => { const i = document.querySelector('form.record-drawer [name=note]'); i.value = 'note 2'; i.dispatchEvent(new Event('input', { bubbles: true })); i.blur(); })()");
    await b.key("Escape");
    assert.ok(await b.waitFor("!document.querySelector('form.record-drawer')", 4000), "form closed");
    // (b) an unsaved change to the open saved view (its search/filter)
    await b.evaluate(`[...document.querySelectorAll('.view-tabs [role=tab]')].find((x) => x.textContent.includes("Yard work"))?.click()`);
    assert.ok(await b.waitFor(`document.querySelector('.view-tab.active')?.textContent.includes("Yard work") && document.querySelectorAll('tr[data-record-context]').length === 3`, 6000), "saved view open (3 Done)");
    await b.evaluate("document.querySelector('#board-search').focus()");
    await b.send("Input.insertText", { text: "Job 3" });
    assert.ok(await b.waitFor("document.querySelectorAll('tr[data-record-context]').length === 1", 5000), "the search filters the view");
    await b.evaluate("document.querySelector('#board-search').blur()");
    await reloadAsks(/view “Yard work” has unsaved changes/, "view change");
    await b.evaluate("(() => { const i = document.querySelector('#board-search'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); i.blur(); })()");
    assert.ok(await b.waitFor("document.querySelectorAll('tr[data-record-context]').length === 3", 5000), "search cleared");
    // (c) a save still in flight: Reload waits (no "Reload anyway"); Cancel stops waiting; it reloads only once the save is done
    await b.evaluate(`sessionStorage.setItem("hold-save", "hold")`);
    await edit("Job 3", "note", "in flight");
    assert.ok(await b.waitFor("window.__heldSaves() === 1", 5000), "a save is in flight");
    await click(`${NOTICE} [data-action="build-reload"]`);
    assert.ok(await b.waitFor(`document.querySelector(${JSON.stringify(NOTICE)})?.dataset.mode === "waiting"`, 3000), "save in flight: waits");
    assert.match(await b.evaluate(`document.querySelector(${JSON.stringify(NOTICE)}).textContent`), /still being saved.*reload when they are saved/);
    assert.equal(await b.evaluate(`!!document.querySelector('${NOTICE} [data-action="build-reload-confirm"]')`), false, "no way to reload over a running save");
    await click(`${NOTICE} [data-action="build-reload-cancel"]`);
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(NOTICE)})?.dataset.mode`), "notice", "Cancel stops waiting");
    await click(`${NOTICE} [data-action="build-reload"]`);
    assert.ok(await b.waitFor(`document.querySelector(${JSON.stringify(NOTICE)})?.dataset.mode === "waiting"`, 3000));
    await sleep(1500);
    assert.equal(await b.evaluate("window.__loadId"), loadId, "still waiting: not reloaded while the save runs");
    // (d) the save finishes: the reload the person asked for happens; the save is on the server; the next release's code runs
    const viewsBefore = await sharedViews();
    await b.evaluate("window.__releaseSave()");
    assert.ok(await b.waitFor(`window.__loadId !== ${JSON.stringify(loadId)}`, 15000), "reloaded after the save finished");
    assert.equal((await stored("Job 3"))?.values?.note, "in flight", "the save was not lost");
    assert.ok(await loaded(), "board data loaded after reload");
    assert.equal(await b.evaluate("window.__appverBuild"), "next", "the next release's code runs");
    assert.equal(await b.evaluate("JarcBuildCheck.version"), await serverVersion());
    assert.equal(await notices(), 0);
    assert.deepEqual(await sharedViews(), viewsBefore, "saved views unchanged");
    assert.ok(await b.waitFor(`[...document.querySelectorAll('.view-tabs [role=tab]')].some((x) => x.textContent.includes("Yard work"))`, 5000), "the saved view is still offered");
  });

  test("6. cached assets: only the changed files got new URLs and were downloaded; the others came from the cache or a 304", async () => {
    const now = await assets();
    const changed = now.filter((u) => !firstAssets.includes(u)).map((u) => u.replace(/^\//, "").split("?")[0]);
    assert.deepEqual(changed.sort(), [...CHANGED].sort(), "only the two changed files have new ?v=");
    const entries = await b.evaluate(`JSON.stringify(performance.getEntriesByType("resource").filter((e) => /\\/assets\\/.*\\.(js|css)\\?v=/.test(e.name)).map((e) => ({ path: new URL(e.name).pathname.slice(1), transfer: e.transferSize, body: e.encodedBodySize })))`).then(JSON.parse);
    const downloaded = entries.filter((e) => e.body > 0 && e.transfer >= e.body).map((e) => e.path);
    log.push({ step: "cached assets", downloaded, entries: entries.length, cachedOr304: entries.filter((e) => e.transfer < e.body || e.transfer === 0).length });
    for (const file of CHANGED) assert.ok(downloaded.includes(file), `${file} downloaded fresh`);
    const refetched = entries.filter((e) => !CHANGED.includes(e.path) && e.body >= 2048 && e.transfer >= e.body).map((e) => e.path);
    assert.deepEqual(refetched, [], "unchanged files: from the cache or revalidated (304), not downloaded again");
  });

  test("7. return from sleep: visible again within a minute -> no request; after a long time jump -> one check; rollback-style difference shown", async () => {
    await b.evaluate("__setVisible(false)"); await b.evaluate("__setVisible(true)");
    await b.waitFor("window.__versionRequests >= 1", 3000);
    const first = await b.evaluate("window.__versionRequests");
    await b.evaluate("__setVisible(false)"); await b.evaluate("__setVisible(true)"); await sleep(300);
    assert.equal(await b.evaluate("window.__versionRequests"), first, "rate-limited (at most once a minute)");
    await b.evaluate("__setVisible(false)"); await b.evaluate(`__sleepFor(${2 * 60 * 60 * 1000})`); await b.evaluate("__setVisible(true)");
    assert.ok(await b.waitFor(`window.__versionRequests === ${first + 1}`, 3000), "after a long absence (time jump): one check at once");
    assert.equal(await notices(), 0, "same version: nothing");
    await b.evaluate("__setVisible(false)");
    await swap("now"); // a different version (the earlier build) while the machine "sleeps"
    await b.evaluate(`__sleepFor(${2 * 60 * 60 * 1000})`);
    await b.evaluate("__setVisible(true)");
    assert.ok(await b.waitFor(`!!document.querySelector(${JSON.stringify(NOTICE)})`, 8000), "after waking: the notice (any differing version counts)");
  });

  test("8. back/forward cache (restored tab): a page restored while the server changed checks at once", async () => {
    await openBoard(); // the "now" release, current
    assert.equal(await notices(), 0);
    const loadId = await b.evaluate("window.__loadId");
    await b.evaluate(`location.href = ${JSON.stringify(`${base}/api/v1/health`)}`);
    await b.waitFor(`location.pathname === "/api/v1/health" && document.readyState === "complete"`, 8000);
    await swap("next");
    await b.evaluate("history.back()");
    await b.waitFor(`location.pathname.startsWith("/boards/") && document.readyState === "complete" && !!window.JarcBuildCheck`, 15000);
    const restored = (await b.evaluate("window.__loadId")) === loadId;
    log.push({ step: "bfcache", restoredFromBfcache: restored });
    if (restored) {
      assert.ok(await b.waitFor(`!!document.querySelector(${JSON.stringify(NOTICE)})`, 8000), "restored page: notice at once");
    } else {
      // The browser didn't keep it (e.g. the open live-updates connection): the page was loaded again, so it is current.
      assert.ok(await loaded());
      assert.equal(await b.evaluate("JarcBuildCheck.version"), await serverVersion(), "reloaded page is current");
      assert.equal(await notices(), 0);
      // The restored-page path itself (pageshow with persisted) against a different server version.
      await swap("now");
      await b.evaluate("window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))");
      assert.ok(await b.waitFor(`!!document.querySelector(${JSON.stringify(NOTICE)})`, 8000), "pageshow (persisted): notice at once");
    }
  });

  test("9. signed out (401) is handled as before; the version check needs no sign-in and shows nothing for the same version", async () => {
    await openBoard();
    assert.equal(await notices(), 0);
    await b.send("Network.clearBrowserCookies");
    await b.evaluate("JarcBuildCheck.check()"); await sleep(500);
    assert.equal(await notices(), 0, "same version: nothing");
    assert.equal((await state()).failures, 0, "the version check works signed out");
    await b.open(`${base}/boards/${plain.id}`, { width: 1440, height: 900 });
    assert.ok(await b.waitFor(`!!document.querySelector('[data-action="entra-sign-in"]')`, 15000), "the sign-in screen, as before");
    await sleep(500);
    assert.equal(await notices(), 0, "no update notice on the sign-in screen (same version)");
    assert.equal(await signIn(), 201);
  });

  test("10. two open tabs: each gets the notice once; Later in one hides it in the other too (no repeat across tabs)", async () => {
    await openBoard();
    const other = running === "next" ? "now" : "next";
    await b.send("Runtime.evaluate", { expression: `window.__w2 = window.open(${JSON.stringify(`${base}/boards/${plain.id}`)}, "_blank"); true`, userGesture: true, returnByValue: true });
    assert.ok(await b.waitFor(`!!window.__w2?.JarcBuildCheck && window.__w2.document.querySelectorAll("tr[data-record-context]").length > 0`, 25000), "second tab loaded the board");
    await swap(other);
    await b.evaluate("JarcBuildCheck.check()");
    const second = await b.evaluate(`(async () => { const w = window.__w2; await w.JarcBuildCheck.check(); return w.document.visibilityState; })()`);
    assert.ok(await b.waitFor(`!!document.querySelector(${JSON.stringify(NOTICE)}) && !!window.__w2.document.querySelector(${JSON.stringify(NOTICE)})`, 8000), `both tabs show the notice (second tab ${second})`);
    for (let i = 0; i < 3; i += 1) { await b.evaluate("JarcBuildCheck.check()"); await b.evaluate("window.__w2.JarcBuildCheck.check()"); }
    assert.equal(await notices(), 1, "tab 1: one notice");
    assert.equal(await b.evaluate(`window.__w2.document.querySelectorAll(${JSON.stringify(NOTICE)}).length`), 1, "tab 2: one notice");
    await click(`${NOTICE} [data-action="build-later"]`);
    assert.equal(await notices(), 0);
    assert.ok(await b.waitFor(`window.__w2.document.querySelectorAll(${JSON.stringify(NOTICE)}).length === 0`, 3000), "Later in one tab hides the same version's notice in the other");
    await b.evaluate("window.__w2.JarcBuildCheck.check()"); await sleep(400);
    assert.equal(await b.evaluate(`window.__w2.document.querySelectorAll(${JSON.stringify(NOTICE)}).length`), 0, "and it isn't shown there again");
    await b.evaluate(`window.__w2.JarcBuildCheck.observe("abcdefabcdef", true)`);
    assert.equal(await b.evaluate(`window.__w2.document.querySelectorAll(${JSON.stringify(NOTICE)}).length`), 1, "a different version: shown again");
    await b.evaluate("window.__w2.close()");
    await b.evaluate(`localStorage.removeItem("jarc-update-dismissed")`);
  });

  test("11. mobile and desktop: the notice is visible, inside the viewport, and its buttons are really usable", async () => {
    // Any second tab left by test 10 is closed first (one page at a time).
    const { result } = await b.send("Target.getTargets");
    const self = (await b.send("Target.getTargetInfo")).result?.targetInfo?.targetId;
    for (const t of result?.targetInfos || []) if (t.type === "page" && t.targetId !== self) await b.send("Target.closeTarget", { targetId: t.targetId });
    for (const [width, height] of [[390, 844], [768, 1024], [1440, 900]]) {
      await openBoard(width, height);
      await swap(running === "next" ? "now" : "next"); // a real deployment while the tab is open
      await b.evaluate("JarcBuildCheck.check()");
      assert.ok(await b.waitFor(`!!document.querySelector(${JSON.stringify(NOTICE)})`, 3000));
      const box = await b.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(NOTICE)}).getBoundingClientRect(); return JSON.stringify({ l: r.left, r: r.right, t: r.top, b: r.bottom, w: innerWidth, h: innerHeight, sw: document.documentElement.scrollWidth }); })()`).then(JSON.parse);
      assert.ok(box.l >= 0 && box.r <= box.w && box.t >= 0 && box.b <= box.h, `${width}: inside the viewport ${JSON.stringify(box)}`);
      assert.ok(box.sw <= box.w, `${width}: no horizontal page scroll`);
      for (const action of ["build-reload", "build-later"]) {
        const r = await checkInteractable(b, `${NOTICE} [data-action="${action}"]`, { scroll: false, minWidth: 24, minHeight: 24 });
        assert.equal(r.ok, true, `${width}: ${action} usable ${JSON.stringify(summary(r))}`);
      }
      const later = await verifyControl(b, `${NOTICE} [data-action="build-later"]`, { scroll: false, click: width < 768 ? "touch" : true, expect: `!document.querySelector(${JSON.stringify(NOTICE)})`, closeWith: null });
      assert.ok(later.ok, `${width}: Later by ${width < 768 ? "tap" : "click"} ${JSON.stringify(summary(later))}`);
      await b.evaluate(`localStorage.removeItem("jarc-update-dismissed")`);
    }
  });

  test(`12. rollback this release -> ${OLD_REF}: the open tab shows the notice; Reload gets the old release; saved views kept`, async () => {
    await openBoard();
    assert.equal(await notices(), 0);
    const viewsBefore = await sharedViews();
    await swap("old");
    // The old server sends no version: the app's next API response (or a check) finds a server without versions.
    await b.evaluate("JarcBuildCheck.check()");
    assert.ok(await b.waitFor(`!!document.querySelector(${JSON.stringify(NOTICE)})`, 8000), "rollback detected as a version change");
    assert.equal((await state()).latest, "unversioned");
    await click(`${NOTICE} [data-action="build-reload"]`);
    assert.ok(await b.waitFor(`typeof window.JarcBuildCheck === "undefined" && document.readyState === "complete"`, 15000), "the old release's page");
    assert.ok(await loaded(), "board data loaded on the old release");
    assert.ok((await assets()).every((u) => !u.includes("?v=")), "old release: unversioned");
    assert.deepEqual(await sharedViews(), viewsBefore, "saved views unchanged");
    assert.ok(await b.waitFor(`[...document.querySelectorAll('.view-tabs [role=tab]')].some((x) => x.textContent.includes("Yard work"))`, 5000), "saved view still offered");
  });

  // An open tab on this release with the notice shown (the server now runs another build).
  const outdatedTab = async () => {
    await swap("now"); await openBoard(); assert.equal(await notices(), 0);
    await swap("next"); await b.evaluate("JarcBuildCheck.check()");
    assert.ok(await b.waitFor(`!!document.querySelector(${JSON.stringify(NOTICE)})`, 8000), "notice shown");
  };

  test("13. a save that failed blocks Reload (no way to discard it from the notice); nothing reloads", async () => {
    await outdatedTab();
    const loadId = await b.evaluate("window.__loadId");
    await b.evaluate(`sessionStorage.setItem("fail-save", "fail")`);
    await edit("Job 4", "note", "will fail");
    await sleep(1500);
    await click(`${NOTICE} [data-action="build-reload"]`);
    assert.ok(await b.waitFor(`document.querySelector(${JSON.stringify(NOTICE)})?.dataset.mode === "blocked"`, 3000), "blocked");
    assert.match(await b.evaluate(`document.querySelector(${JSON.stringify(NOTICE)}).textContent`), /Can't reload yet: A change couldn't be saved yet/);
    assert.equal(await b.evaluate(`!!document.querySelector('${NOTICE} [data-action="build-reload-confirm"]')`), false, "no Reload anyway");
    await click(`${NOTICE} [data-action="build-reload-cancel"]`);
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(NOTICE)})?.dataset.mode`), "notice");
    await sleep(1000);
    assert.equal(await b.evaluate("window.__loadId"), loadId, "not reloaded");
    await b.evaluate(`sessionStorage.removeItem("fail-save")`);
  });

  test("14. a tab restored from the HTTP cache (session restore): its own release's files only (immutable ?v=), then the notice", async () => {
    await swap("now");
    await openBoard();
    const own = await b.evaluate("JarcBuildCheck.version");
    const html = await b.evaluate("fetch(location.href, { cache: 'no-store' }).then((r) => r.text())");
    const appView = (await assets()).find((u) => u.includes("assets/AppView.js"));
    await b.evaluate(`location.href = ${JSON.stringify(`${base}/api/v1/health`)}`);
    await b.waitFor(`location.pathname === "/api/v1/health" && document.readyState === "complete"`, 8000);
    await swap("next");
    const next = await serverVersion();
    assert.notEqual(next, own);
    HOOKS.replay = html; // the browser shows the page it kept, as session restore does
    try {
      await b.open(`${base}/boards/${plain.id}`, { width: 1440, height: 900 });
      assert.ok(await loaded(), "the restored page works");
      assert.equal(await b.evaluate("JarcBuildCheck.version"), own, "it is the earlier page");
      assert.equal(await b.evaluate("window.__appverBuild ?? null"), null, "its own AppView.js ran, not the next release's");
      const entry = await b.evaluate(`JSON.stringify(performance.getEntriesByType("resource").filter((e) => e.name.endsWith(${JSON.stringify(appView)})).map((e) => ({ transfer: e.transferSize, body: e.encodedBodySize })))`).then(JSON.parse);
      assert.ok(entry.length === 1 && entry[0].transfer === 0, `${appView} came from the cache without asking the server (immutable): ${JSON.stringify(entry)}`);
      const loadId = await b.evaluate("window.__loadId");
      assert.ok(await b.waitFor(`!!document.querySelector(${JSON.stringify(NOTICE)})`, 10000), "the notice appears by itself (API responses carry the new version)");
      await sleep(2000);
      assert.equal(await notices(), 1);
      assert.equal(await b.evaluate("window.__loadId"), loadId, "never reloaded by itself");
    } finally { HOOKS.replay = null; }
    await click(`${NOTICE} [data-action="build-reload"]`);
    assert.ok(await b.waitFor(`window.__appverBuild === "next" && JarcBuildCheck.version === ${JSON.stringify(next)}`, 15000), "Reload gives the current release");
    assert.ok(await loaded());
  });

  test("15. session expiry and a proxy error page during a deployment: no notice storm, no reload, no sign-out loop", async () => {
    await outdatedTab();
    await click(`${NOTICE} [data-action="build-later"]`);
    await b.evaluate(`localStorage.removeItem("jarc-update-dismissed")`);
    await swap("now"); await openBoard();
    const loadId = await b.evaluate("window.__loadId"), base0 = await b.evaluate("window.__versionRequests");
    // (a) a proxy error page for every API request: checks fail quietly and back off
    HOOKS.proxyDown = true;
    try {
      for (let i = 0; i < 5; i += 1) await b.evaluate("JarcBuildCheck.check()");
      await b.evaluate("__setVisible(false)"); await b.evaluate(`__sleepFor(${10 * 60 * 1000})`); await b.evaluate("__setVisible(true)");
      await sleep(3000);
      assert.equal(await notices(), 0, "no notice for an error page");
      const st = await state();
      assert.ok(st.failures >= 1 && st.failures <= 7, `failed checks counted ${JSON.stringify(st)}`);
      const during = await b.evaluate("window.__versionRequests");
      assert.ok(during - base0 <= 7, `bounded requests (${during - base0})`);
      await sleep(4000);
      assert.equal(await b.evaluate("window.__versionRequests"), during, "no retry storm: the next retry waits (backoff >= 30 s)");
    } finally { HOOKS.proxyDown = false; }
    // (b) the session expires (cookies gone) and the server changes: one notice at most; the page doesn't reload or loop
    await b.send("Network.clearBrowserCookies");
    await swap("next");
    const before = await b.evaluate("window.__versionRequests");
    await b.evaluate("JarcBuildCheck.check()");
    await sleep(8000);
    assert.ok((await notices()) <= 1, "at most one notice");
    assert.equal(await b.evaluate("window.__loadId"), loadId, "no reload (no sign-out/reload loop)");
    const after1 = await b.evaluate("window.__versionRequests");
    await sleep(5000);
    assert.equal(await b.evaluate("window.__loadId"), loadId);
    assert.ok((await b.evaluate("window.__versionRequests")) - after1 <= 1, `no request storm (${before} -> ${after1} -> ${await b.evaluate("window.__versionRequests")})`);
    assert.ok((await notices()) <= 1);
    log.push({ step: "expiry", notices: await notices(), versionRequests: await b.evaluate("window.__versionRequests") - before, signIn: await b.evaluate(`!!document.querySelector('[data-action="entra-sign-in"]')`) });
    assert.equal(await signIn(), 201);
  });
});
