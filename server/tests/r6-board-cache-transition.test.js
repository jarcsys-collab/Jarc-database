// R6 pre-deployment: the browser's saved board copies (BoardCache, IndexedDB) across the S0-B deployment (SCHEMA 1 → 2) and its
// rollback, with the ACTUAL production release (JARC_R6_OLD_REF, default 678a543: its own server/src and site/, read from git
// into node_modules/.cache, or taken from the checkout JARC_R6_OLD_SOURCE) and this release, served one after the other on ONE
// fake MongoDB and ONE port, in ONE headless browser profile (the same IndexedDB, cookies and HTTP cache throughout):
//   1. old release: a member opens two boards (one with Connect / Mirror columns linking to a board she can't open); her browser
//      keeps schema-1 copies; a shared and a personal saved view with a column-header filter (T0 columnFilter) exist
//   2. an already-open tab while the server is swapped old → new: an edit made while the server is down fails with Retry
//      (rolled back on screen, kept for Retry); Retry after the new server is up saves it; an edit held in flight across the swap
//      is saved by the new server; the session survives (no sign-in screen)
//   3. new release, same profile: the schema-1 copies are never shown and are replaced by schema-2 copies of fresh, authorized
//      data; a synthetic schema-1 copy holding restricted Connect IDs (and a marker) is never shown; views and filters intact
//   4. rollback (new → old): the old release ignores and replaces the schema-2 copies; views and filters still intact
// Offline, synthetic values only; one headless browser. Skipped when no Chrome or Edge is installed.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const express = require("express");
const { FakeMongoClient } = require("./support/fake-mongo");
const { createTokenIssuer } = require("./support/entra-tokens");
const { findBrowser, launch, sleep, freePort } = require("./support/headless-browser");
const { verifyControl, checkInteractable, summary } = require("./support/interactable");

const BROWSER = findBrowser();
const OLD_REF = process.env.JARC_R6_OLD_REF || "678a543";
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const NEEDED = ["server/src", "server/package.json", "server/tests/helpers.js", "server/tests/support", "site"];
const THIS = path.join(REPO_ROOT, "server");

function oldSource() {
  if (process.env.JARC_R6_OLD_SOURCE) return path.resolve(process.env.JARC_R6_OLD_SOURCE);
  const dir = path.join(REPO_ROOT, "server", "node_modules", ".cache", `jarc-r6-cache-${OLD_REF.replace(/[^0-9A-Za-z_-]/g, "")}`);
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

// One release's real app (its own src/ and site/) on the shared fake MongoDB at http://localhost:<port>; test sign-in route
// with an admin flag (roles JARC.Admin only when admin=1), as tests/support/entra-server.js.
async function serve(serverDir, { fake, issuer, port }) {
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
  const app = createApp({ repository: new MemoryStateRepository(), environment: "test", dataLayer, auth: { mode: "entra", entra, verify: createEntraVerifier({ ...entra, keySet: issuer.keySet }) }, accessPolicy: "role_based", logger: { error() {} } });
  const outer = express();
  outer.get("/__test/id-token", async (req, res) => res.set("Cache-Control", "no-store").json({ token: await issuer.token({ oid: String(req.query.oid), name: String(req.query.name), email: `${req.query.name}@example.invalid`, preferred_username: `${req.query.name}@example.invalid`, nonce: String(req.query.nonce || ""), roles: req.query.admin === "1" ? ["JARC.Admin"] : [] }) }));
  outer.use((req, res, next) => app(req, res, next));
  const server = await new Promise((resolve) => { const s = outer.listen(port, "127.0.0.1", () => resolve(s)); });
  return { db: connection.db, close: () => { app.locals.realtime?.closeAll(); server.closeAllConnections?.(); return new Promise((resolve) => server.close(resolve)); } };
}

const OIDS = { admin: "0d0d0d0d-0000-4000-8000-0000000000e1", mia: "0d0d0d0d-0000-4000-8000-0000000000e2" };
const COLUMNS = [{ key: "serial", label: "Name", type: "text", required: true }, { key: "state", label: "State", type: "status", options: ["Open", "Done"] }, { key: "note", label: "Note", type: "text" }];
const COLUMN_FILTER = { key: "note", op: "contains", value: "north" };
const DONE_ONLY = { op: "and", rules: [{ key: "state", cmp: "in", values: ["Done"] }] };
const MARKER = "Cached marker 7f3a"; // synthetic text planted in a schema-1 copy: must never reach the screen on the new release

describe(`R6 BoardCache SCHEMA 1 → 2 across a real deployment and rollback (${OLD_REF} ⇄ this release)`, { skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  const fake = new FakeMongoClient();
  let b, port, base, issuer, oldDir, s = null, plain, projects, clients, clientIds, viewIds, miaId, probeId;
  const log = [];
  before(async () => {
    port = await freePort(); base = `http://localhost:${port}`; issuer = await createTokenIssuer(); oldDir = path.join(oldSource(), "server");
    b = await launch(BROWSER);
    await b.motionPreference?.("reduce");
  });
  after(async () => { await s?.close().catch(() => {}); await b?.close(); if (log.length) console.log(JSON.stringify(log, null, 1)); });

  const swap = async (dir) => { if (s) await s.close(); s = dir ? await serve(dir, { fake, issuer, port }) : null; };
  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }, ${body ? `body: ${JSON.stringify(JSON.stringify(body))},` : ""} }); return JSON.stringify({ status: r.status, body: await r.json().catch(() => null) }); })()`).then(JSON.parse);
  const signIn = async (who, admin = false) => {
    await b.open(`${base}/api/v1/health`, { width: 1440, height: 900 });
    return b.evaluate(`(async () => { const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=${OIDS[who]}&name=${who}&admin=${admin ? 1 : 0}&nonce=" + start.nonce)).json(); return (await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) })).status; })()`);
  };
  const idb = () => b.evaluate(`(async () => { const dbs = await indexedDB.databases(); if (!dbs.some((d) => d.name === "jarc-board-cache")) return "null"; return await new Promise((resolve) => { const req = indexedDB.open("jarc-board-cache"); req.onsuccess = () => { const db = req.result; if (!db.objectStoreNames.contains("snapshots")) { db.close(); resolve("null"); return; } const tx = db.transaction(["snapshots", "meta"]), s = tx.objectStore("snapshots").getAll(), m = tx.objectStore("meta").getAll(); tx.oncomplete = () => { db.close(); resolve(JSON.stringify({ snapshots: s.result, meta: m.result })); }; }; req.onerror = () => resolve("null"); }); })()`).then(JSON.parse);
  const snapshot = async (boardId) => (await idb())?.snapshots.find((x) => x.boardId === boardId) || null;
  const waitSnapshot = async (boardId, ok, ms = 10000) => { const end = Date.now() + ms; let v = null; while (Date.now() < end) { v = await snapshot(boardId); if (v && ok(v)) return v; await sleep(150); } return null; };
  const putSnapshot = (entry) => b.evaluate(`new Promise((resolve) => { const req = indexedDB.open("jarc-board-cache"); req.onsuccess = () => { const db = req.result, tx = db.transaction(["snapshots", "meta"], "readwrite"), e = ${JSON.stringify(entry)}; tx.objectStore("snapshots").put(e); tx.objectStore("meta").put({ key: e.key, schema: e.schema, scope: e.scope, boardId: e.boardId, savedAt: e.savedAt, usedAt: e.savedAt, bytes: 500 }); tx.oncomplete = () => { db.close(); resolve(true); }; }; })`);
  // Before every page load: was a saved copy ever on screen, did the marker ever appear, did a sign-in screen ever show; and a
  // switch (sessionStorage "hold-save") that holds record PATCH requests in the page until window.__releaseSave().
  const probe = async () => {
    if (probeId) await b.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: probeId });
    probeId = (await b.send("Page.addScriptToEvaluateOnNewDocument", { source: `window.__sawCopy = false; window.__sawMarker = false; window.__sawSignIn = false;
      new MutationObserver(() => { if (document.querySelector('[data-board-freshness="cached"] tr[data-record-context]')) window.__sawCopy = true; if ((document.body?.textContent || "").includes(${JSON.stringify(MARKER)})) window.__sawMarker = true; if (document.querySelector('[data-action="entra-sign-in"]')) window.__sawSignIn = true; }).observe(document, { childList: true, subtree: true, characterData: true });
      (() => { const real = window.fetch.bind(window), held = []; window.__heldSaves = () => held.length; window.__releaseSave = () => { sessionStorage.removeItem("hold-save"); held.splice(0).forEach((go) => go()); };
        window.fetch = (input, init) => { const u = String(input?.url || input), m = String(init?.method || input?.method || "GET").toUpperCase(); if (sessionStorage.getItem("hold-save") === "hold" && m === "PATCH" && /\\/records\\/[0-9a-f]{24}/.test(u)) return new Promise((resolve, reject) => held.push(() => real(input, init).then(resolve, reject))); return real(input, init); }; })();` })).result?.identifier;
  };
  const rows = () => b.evaluate(`JSON.stringify([...document.querySelectorAll("tr[data-record-context] td[data-column-key='serial'] [aria-label^='Name: ']")].map((e) => e.getAttribute("aria-label").slice(6)))`).then(JSON.parse);
  const cell = (serial, key) => `tr:has([aria-label="Name: ${serial}"]) td[data-column-key="${key}"]`;
  const loaded = (name) => b.waitFor(`(document.querySelector(".board-title-input")?.value ?? document.querySelector(".board-head h1")?.textContent) === ${JSON.stringify(name)} && !!document.querySelector("tr[data-record-context]") && !document.querySelector('.skeleton-region[aria-busy="true"]')`, 20000);
  const current = () => b.waitFor(`document.querySelector(".board-surface")?.dataset.boardFreshness === "current"`, 15000);
  const openBoard = async (board) => { await b.open(`${base}/boards/${board.id}`, { width: 1440, height: 900 }); assert.ok(await loaded(board.name), `${board.name} shown`); assert.ok(await current(), `${board.name}: the server's copy`); };
  const openView = async (name, count) => {
    await b.evaluate(`[...document.querySelectorAll('.view-tabs [role=tab]')].find((x) => x.textContent.includes(${JSON.stringify(name)}))?.click()`);
    assert.ok(await b.waitFor(`document.querySelector('.view-tab.active')?.textContent.includes(${JSON.stringify(name)})`, 5000), `view ${name} open`);
    assert.ok(await b.waitFor(`document.querySelectorAll('tr[data-record-context]').length === ${count}`, 5000), `${name}: ${count} rows (has ${(await rows()).length})`);
  };
  const storedViews = async () => {
    const board = await s.db.collection("boards").findOne({ name: "Plain" });
    const personal = await s.db.collection("personalViews").find({}).toArray().catch(() => []);
    return { shared: board.savedViews || [], personal: personal.flatMap((p) => p.views || []) };
  };
  const edit = async (serial, key, value) => {
    await b.evaluate(`document.querySelector(${JSON.stringify(cell(serial, key) + " .cell-display")}).click()`); await sleep(150);
    await b.evaluate(`(() => { const i = document.querySelector('.cell-input'); i.value = ${JSON.stringify(value)}; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
  };
  const stored = async (boardName, serial) => { const board = await s.db.collection("boards").findOne({ name: boardName }); return s.db.collection("records").findOne({ boardId: board._id, "values.serial": serial }); };
  const waitStored = async (serial, key, value, ms = 8000) => { const end = Date.now() + ms; let r; while (Date.now() < end) { r = await stored("Plain", serial); if (r?.values?.[key] === value) return true; await sleep(150); } return false; };
  const schema = () => b.evaluate("window.BoardCache ? BoardCache.SCHEMA : null");

  test(`1. ${OLD_REF} (production): data, views with column filters; Mia's browser keeps schema-1 copies`, async () => {
    await swap(oldDir);
    assert.equal(await signIn("admin", true), 201);
    const wsA = (await api("POST", "/workspaces", { name: "Projects space" })).body.workspace, wsB = (await api("POST", "/workspaces", { name: "Clients space" })).body.workspace;
    clients = (await api("POST", `/workspaces/${wsB.id}/boards`, { name: "Clients", columns: [{ key: "serial", label: "Client", type: "text", required: true }, { key: "value", label: "Value", type: "number" }] })).body.board;
    clientIds = (await api("POST", `/boards/${clients.id}/records/batch`, { records: [["Acme", 100], ["Globex", 50]].map(([serial, value]) => ({ values: { serial, value } })) })).body.items.map((r) => r.id);
    projects = (await api("POST", `/workspaces/${wsA.id}/boards`, { name: "Projects", columns: [{ key: "serial", label: "Name", type: "text", required: true }, { key: "client", label: "Clients", type: "connect", link: { boardId: clients.id }, multiple: true }, { key: "total", label: "Total value", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } }] })).body.board;
    assert.ok(projects?.id, "board with Connect and Mirror columns");
    assert.equal((await api("POST", `/boards/${projects.id}/records/batch`, { records: [{ values: { serial: "Alpha", client: clientIds } }, { values: { serial: "Beta" } }] })).status, 201);
    plain = (await api("POST", `/workspaces/${wsA.id}/boards`, { name: "Plain", columns: COLUMNS })).body.board;
    assert.equal((await api("POST", `/boards/${plain.id}/records/batch`, { records: Array.from({ length: 6 }, (_, n) => ({ values: { serial: `Job ${n + 1}`, state: n % 2 ? "Open" : "Done", note: n < 2 ? "north yard" : "south yard" } })) })).status, 201);
    // Mia: a member of Projects space only (she can't open Clients).
    assert.equal(await signIn("mia"), 201);
    miaId = (await api("GET", "/me")).body.user.id;
    assert.equal(await signIn("admin", true), 201);
    assert.equal((await api("POST", `/workspaces/${wsA.id}/members`, { userId: miaId, role: "MEMBER" })).status, 201);
    assert.equal(await signIn("mia"), 201);
    let board = (await api("GET", `/boards/${plain.id}`)).body.board;
    const views = [{ name: "Yard work", state: { view: "table", filter: DONE_ONLY, columnFilter: JSON.stringify(COLUMN_FILTER) } }, { name: "My north", personal: true, state: { view: "table", columnFilter: JSON.stringify(COLUMN_FILTER) } }];
    const patched = await api("PATCH", `/boards/${plain.id}`, { expectedVersion: board.version, savedViews: views });
    assert.equal(patched.status, 200, JSON.stringify(patched.body).slice(0, 300));
    viewIds = Object.fromEntries(patched.body.board.savedViews.map((v) => [v.name, v.id]));
    assert.ok(viewIds["Yard work"] && viewIds["My north"], JSON.stringify(patched.body.board.savedViews));
    // The old release's records list for Mia (before S0-B): what her schema-1 copy holds for the Connect column.
    const oldList = (await api("GET", `/boards/${projects.id}/records?limit=1000`)).body.items;
    log.push({ step: "old release records list for Mia (Projects)", clientValueOfAlpha: oldList.find((r) => r.values.serial === "Alpha")?.values.client ?? "(left out)" });
    await probe();
    await openBoard(plain);
    assert.equal(await schema(), 1, `${OLD_REF}'s browser code (SCHEMA 1)`);
    await openView("Yard work", 1); // Done AND north
    await openView("My north", 2);
    const q1 = await waitSnapshot(plain.id, (x) => x.schema === 1 && x.records.length === 6);
    await openBoard(projects);
    assert.ok(await b.waitFor("!!document.querySelector('td[data-column-key=client] .relation-locked')", 8000), "old release: Mia sees a lock");
    const p1 = await waitSnapshot(projects.id, (x) => x.schema === 1 && x.records.length === 2);
    assert.ok(p1 && q1, `schema-1 copies of both boards saved by the old release: ${JSON.stringify((await idb())?.snapshots.map((x) => ({ board: x.boardId === plain.id ? "Plain" : x.boardId === projects.id ? "Projects" : x.boardId, schema: x.schema, n: x.records.length })))}`);
    log.push({ step: "schema-1 copy (old release) of Projects/Alpha", client: p1.records.find((r) => r.values.serial === "Alpha")?.values.client ?? "(none)" });
    // Synthetic restricted value in the schema-1 copy (as a pre-S0-B copy could hold): Connect IDs of the Clients board and a
    // marker, at the board's CURRENT version so only the schema decides whether it is used.
    const live = (await api("GET", `/boards/${projects.id}`)).body.board;
    const poisoned = { ...p1, boardVersion: live.version, savedAt: Date.now(), records: p1.records.map((r) => (r.values.serial === "Alpha" ? { ...r, values: { ...r.values, serial: MARKER, client: clientIds } } : r)) };
    await putSnapshot(poisoned);
    assert.equal((await snapshot(projects.id)).records.some((r) => r.values.serial === MARKER), true);
  });

  test("2. open tab during the deployment: server swapped old → new while the page stays open", async () => {
    await openBoard(plain);
    assert.equal(await schema(), 1);
    // (i) an edit while the server is down (between old stopped and new started)
    await swap(null);
    await edit("Job 3", "note", "Edited while down");
    const failed = await b.waitFor(`document.querySelector('.toast[data-kind="save-error"] button')?.textContent === "Retry"`, 15000);
    const shownAfterFail = await b.evaluate(`document.querySelector(${JSON.stringify(cell("Job 3", "note"))})?.textContent.trim()`);
    const toastText = await b.evaluate(`document.querySelector('.toast[data-kind="save-error"]')?.firstChild?.textContent || null`);
    log.push({ step: "edit while server down", retryToast: failed, toastText, cellShows: shownAfterFail, saveButtonError: await b.evaluate("!!document.querySelector('.save-error')") });
    assert.ok(failed, "the failure is surfaced with Retry");
    await swap(THIS);
    // Retry (a real click on the toast's Retry button) → the OLD browser code saves to the NEW server.
    const retry = await verifyControl(b, '.toast[data-kind="save-error"] button', { click: true, expect: "!document.querySelector('.toast[data-kind=\"save-error\"]')", closeWith: null, minWidth: 20, minHeight: 16 });
    log.push({ step: "Retry control", ...summary(retry) });
    assert.ok(retry.ok, JSON.stringify(summary(retry)));
    assert.ok(await waitStored("Job 3", "note", "Edited while down"), "Retry saved the edit on the new server");
    // (ii) an edit in flight across a server restart: the PATCH is held in the page while the server stops and starts again,
    // then sent (old browser code, new server)
    await b.evaluate(`sessionStorage.setItem("hold-save", "hold")`);
    await edit("Job 4", "note", "In flight across swap");
    assert.ok(await b.waitFor("window.__heldSaves() === 1", 5000), "the PATCH is in flight (held in the page)");
    await swap(null); await sleep(300); await swap(THIS);
    await b.evaluate("window.__releaseSave()");
    const inflight = await waitStored("Job 4", "note", "In flight across swap");
    log.push({ step: "in-flight edit released after a restart", savedByNewServer: inflight, toast: await b.evaluate(`document.querySelector('.toast[data-kind="save-error"]')?.firstChild?.textContent || null`) });
    assert.ok(inflight, "the in-flight edit was saved by the new server");
    // (iii) next edit and fetches simply work; the session survived (old browser code, new server)
    await edit("Job 5", "note", "After deploy");
    assert.ok(await waitStored("Job 5", "note", "After deploy"), "a plain edit after the swap saves");
    const session = await b.evaluate(`(async () => (await fetch("/api/v1/auth/session")).status)()`);
    log.push({ step: "open tab after swap", sessionStatus: session, sawSignIn: await b.evaluate("window.__sawSignIn"), schemaInTab: await schema() });
    assert.equal(session, 200);
    assert.equal(await b.evaluate("window.__sawSignIn"), false, "never sent to the sign-in screen");
    // The still-open old tab writes copies with ITS schema (1), now of the new server's (S0-B filtered) data.
    log.push({ step: "copy written by the old tab after the swap", plainSchema: (await snapshot(plain.id))?.schema });
  });

  test("3. new release in the same browser profile: schema-1 copies discarded, fresh authorized data, views intact", async () => {
    await b.send("Page.reload", {}); // a normal reload: the browser revalidates its HTTP cache
    assert.ok(await loaded("Plain"));
    assert.equal(await schema(), 2, "the reload runs the new browser code (SCHEMA 2), not a cached old copy");
    assert.equal(await b.evaluate("window.__sawSignIn"), false, "(d) no sign-in screen after the deployment");
    assert.ok(await current());
    assert.equal(await b.evaluate("window.__sawCopy"), false, "(a) the schema-1 copy of Plain was never shown");
    const perf = await b.evaluate("JSON.stringify(window.jarcPerf?.entries || [])").then(JSON.parse);
    assert.equal(perf.find((e) => e.name === "board-open")?.source, "server", "(a) loaded from the server");
    assert.ok(await waitSnapshot(plain.id, (x) => x.schema === 2 && x.records.length === 6), "(a) replaced by a schema-2 copy");
    assert.match(await b.evaluate(`document.querySelector(${JSON.stringify(cell("Job 3", "note"))})?.textContent`), /Edited while down/, "the edits saved during the swap are there");
    // (b) views and filter settings
    const v = await storedViews();
    const shared = v.shared.find((x) => String(x.id) === String(viewIds["Yard work"])), mine = v.personal.find((x) => String(x.id) === String(viewIds["My north"]));
    assert.deepEqual(JSON.parse(shared.state.columnFilter), COLUMN_FILTER); assert.deepEqual(shared.state.filter, DONE_ONLY);
    assert.ok(mine, "personal view kept"); assert.deepEqual(JSON.parse(mine.state.columnFilter), COLUMN_FILTER);
    await openView("Yard work", 1);
    assert.deepEqual(await rows(), ["Job 1"], "Done AND north (column filter applied)");
    await openView("My north", 2);
    // (e) Projects: the poisoned schema-1 copy (restricted Connect IDs, marker) is never used
    await openBoard(projects);
    assert.equal(await b.evaluate("window.__sawCopy"), false, "(e) no saved copy shown");
    assert.equal(await b.evaluate("window.__sawMarker"), false, "(e) the marker from the schema-1 copy never reached the screen");
    assert.ok(await b.waitFor("!!document.querySelector('td[data-column-key=client] .relation-locked')", 8000), "a lock only");
    assert.equal(await b.evaluate("[...document.querySelectorAll('td[data-column-key=client]')].some((e) => /\\d/.test(e.textContent))"), false, "no count");
    const page = await b.evaluate("document.body.innerHTML");
    for (const id of clientIds) assert.equal(page.includes(id), false, "no restricted record ID in the page");
    const p2 = await waitSnapshot(projects.id, (x) => x.schema === 2);
    assert.ok(p2, "replaced by a schema-2 copy");
    assert.equal(JSON.stringify(p2).includes(MARKER), false);
    assert.equal(p2.records.some((r) => r.values.client !== undefined), false, "(e) the new copy holds no restricted Connect value");
    const lock = await checkInteractable(b, "td[data-column-key=client] .relation-locked", { focus: false });
    log.push({ step: "new release Projects", lockVisible: lock.visible ?? lock.ok, copySchemas: (await idb()).snapshots.map((x) => x.schema) });
  });

  test(`4. rollback new → ${OLD_REF}: the old release ignores schema-2 copies and loads from the server`, async () => {
    const before = (await idb()).snapshots.map((x) => x.schema);
    assert.deepEqual([...new Set(before)], [2]);
    await swap(oldDir);
    await b.open(`${base}/boards/${plain.id}`, { width: 1440, height: 900 });
    assert.ok(await loaded("Plain"));
    assert.equal(await schema(), 1, "old browser code again");
    assert.ok(await current());
    assert.equal(await b.evaluate("window.__sawCopy"), false, "(f) the schema-2 copy was not shown by the old release");
    assert.equal(await b.evaluate("window.__sawSignIn"), false, "(d) no sign-in screen after the rollback");
    assert.ok(await waitSnapshot(plain.id, (x) => x.schema === 1), "(f) replaced by the old release's schema-1 copy");
    await openView("Yard work", 1);
    await openView("My north", 2);
    await b.open(`${base}/boards/${projects.id}`, { width: 1440, height: 900 });
    assert.ok(await loaded("Projects")); assert.ok(await current());
    assert.equal(await b.evaluate("window.__sawCopy"), false, "(f) Projects: schema-2 copy not shown");
    const errors = await b.evaluate("document.querySelectorAll('[data-action=retry-board-load]').length");
    assert.equal(errors, 0, "no load failure");
    log.push({ step: "rollback", copySchemas: (await idb()).snapshots.map((x) => x.schema) });
  });
});
