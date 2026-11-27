// T1 (one filter model) rollback with the ACTUAL older production code (server + its browser assets), not a simulation. For
// each rollback release (JARC_T1_ROLLBACK_REFS, default production 678a543 and the pre-T0 fc9c58a): on ONE fake MongoDB,
//   1. this release (T1), through its real UI, adds a column-header filter and a quick Status choice to a saved view, checks the
//      Advanced filters panel (anchored under Filter ▾) shows them, and saves: the view stores them in `filter` only;
//   2. the older release, served from its own files on the same port, opens the view in a headless browser with the SAME
//      records (it reads `filter`), then renames it, changes its sort, hides a column, changes a condition, saves, duplicates;
//   3. the stored view (and the copy) keep every condition next to the older release's edits;
//   4. this release again opens both with the same records, unchanged.
// The older release's files are read from git (server/src, server/tests/helpers.js + support, site) into
// node_modules/.cache, or taken from JARC_T1_ROLLBACK_SOURCES (comma-separated checkouts, one per ref, same order).
// Offline, synthetic values only; one headless browser for the whole file. Skipped when no Chrome or Edge is installed.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const express = require("express");
const { FakeMongoClient } = require("./support/fake-mongo");
const { createTokenIssuer } = require("./support/entra-tokens");
const { findBrowser, launch, sleep, freePort } = require("./support/headless-browser");

const BROWSER = findBrowser();
const REFS = (process.env.JARC_T1_ROLLBACK_REFS || "678a543,fc9c58a").split(",").map((s) => s.trim()).filter(Boolean);
const SOURCES = (process.env.JARC_T1_ROLLBACK_SOURCES || "").split(",").map((s) => s.trim()).filter(Boolean);
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const NEEDED = ["server/src", "server/package.json", "server/tests/helpers.js", "server/tests/support", "site"];
const THIS = path.join(REPO_ROOT, "server");

function sourceFor(ref, i) {
  if (SOURCES[i]) return path.resolve(SOURCES[i]);
  const dir = path.join(REPO_ROOT, "server", "node_modules", ".cache", `jarc-t0-rollback-${ref.replace(/[^0-9A-Za-z_-]/g, "")}`);
  if (fs.existsSync(path.join(dir, ".complete"))) return dir;
  const git = (args, input) => execFileSync("git", args, { cwd: REPO_ROOT, input, maxBuffer: 256 * 1024 * 1024 });
  const listing = git(["ls-tree", "-r", ref, "--", ...NEEDED]).toString("utf8").split("\n").filter(Boolean)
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
  fs.writeFileSync(path.join(dir, ".complete"), ref);
  return dir;
}

// One release's real app (its own src/ and site/) on the shared fake MongoDB, at http://localhost:<port>, with the test
// sign-in route of tests/support/entra-server.js.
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
  outer.get("/__test/id-token", async (req, res) => res.set("Cache-Control", "no-store").json({ token: await issuer.token({ oid: String(req.query.oid), name: "tara", email: "tara@example.invalid", preferred_username: "tara@example.invalid", nonce: String(req.query.nonce || ""), roles: ["JARC.Admin"] }) }));
  outer.use((req, res, next) => app(req, res, next));
  const server = await new Promise((resolve) => { const s = outer.listen(port, "127.0.0.1", () => resolve(s)); });
  return { db: connection.db, close: () => { app.locals.realtime?.closeAll(); server.closeAllConnections?.(); return new Promise((resolve) => server.close(resolve)); } };
}

const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "state", label: "State", type: "status", options: ["Open", "Done"] }, { key: "notes", label: "Notes", type: "text" }];
const OID = "0d0d0d0d-0000-4000-8000-000000000092";
const NORTH = { key: "notes", cmp: "contains", values: ["north"] };
// The view's own condition: nothing yet (Main Table-like); T1 adds State is Done (quick panel) and Notes contains north (header).
const SAVED_BY_T1 = { op: "and", rules: [{ key: "state", cmp: "in", values: ["Done"] }, NORTH] };

describe("T1 rollback on the real older releases (headless browser)", { skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let b, port, base;
  before(async () => { port = await freePort(); base = `http://localhost:${port}`; b = await launch(BROWSER); });
  after(async () => { await b?.close(); });

  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }, ${body ? `body: ${JSON.stringify(JSON.stringify(body))},` : ""} }); return { status: r.status, body: await r.json() }; })()`);
  const click = (sel) => b.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);
  const rows = () => b.evaluate("document.querySelectorAll('tr[data-record-context]').length");
  const rowNames = () => b.evaluate("[...document.querySelectorAll('tr[data-record-context]')].map((t) => (t.querySelector('td[data-column-key=serial]') || t).textContent.trim().match(/Job \\d/)?.[0] || '?')");
  const signIn = async () => {
    await b.open(`${base}/api/v1/health`, { width: 1440, height: 800 });
    await b.evaluate(`(async () => { const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=${OID}&nonce=" + start.nonce)).json(); await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) }); })()`);
  };
  const openBoard = async (count) => {
    await b.open(`${base}/`, { width: 1440, height: 800 });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 20000), "app shown");
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes("Rollback board"))?.click()`);
    assert.ok(await b.waitFor(`document.querySelectorAll('tr[data-record-context]').length === ${count}`, 20000), `board rows (${count})`);
    await sleep(200);
  };
  const openView = async (name, count) => {
    await b.evaluate(`[...document.querySelectorAll('.view-tabs [role=tab]')].find((x) => x.textContent.includes(${JSON.stringify(name)}))?.click()`);
    assert.ok(await b.waitFor(`document.querySelector('.view-tab.active')?.textContent.includes(${JSON.stringify(name)})`, 5000), `view ${name} open`);
    assert.ok(await b.waitFor(`document.querySelectorAll('tr[data-record-context]').length === ${count}`, 5000), `${name}: ${count} rows (has ${await rows()})`);
    await sleep(200);
  };
  const storedView = async (db, id) => (await db.collection("boards").findOne({ name: "Rollback board" })).savedViews.find((v) => String(v.id) === String(id));
  const waitStored = async (db, id, ok, what) => { let v = null; for (let i = 0; i < 80; i += 1) { v = await storedView(db, id); if (v && ok(v)) return v; await sleep(100); } assert.fail(`${what}: ${JSON.stringify(v)}`); };

  REFS.forEach((ref, i) => {
    describe(`rollback to ${ref}`, () => {
      const fake = new FakeMongoClient();
      let issuer, viewId, boardId, oldDir;
      before(async () => { issuer = await createTokenIssuer(); oldDir = path.join(sourceFor(ref, i), "server"); });

      test(`1. T1 (real UI): quick Status + column-header filter on a saved view, shown in the anchored Advanced panel, saved in filter`, async () => {
        const s = await serve(THIS, { fake, issuer, port });
        try {
          await signIn();
          const ws = (await api("POST", "/workspaces", { name: "Rollback" })).body.workspace;
          let board = (await api("POST", `/workspaces/${ws.id}/boards`, { name: "Rollback board", columns: COLUMNS })).body.board;
          boardId = board.id;
          const records = Array.from({ length: 6 }, (_, n) => ({ values: { serial: `Job ${n + 1}`, state: n % 2 ? "Open" : "Done", notes: n < 2 ? "north yard" : "south yard" } }));
          assert.equal((await api("POST", `/boards/${board.id}/records/batch`, { records })).status, 201);
          board = (await api("GET", `/boards/${board.id}`)).body.board;
          // Also a view saved by T0 (its flat columnFilter setting) and an older status setting: this release opens it filtered.
          const patched = await api("PATCH", `/boards/${board.id}`, { expectedVersion: board.version, savedViews: [{ name: "Yard work", state: { view: "table" } }, { name: "T0 north", state: { view: "table", status: "Done", columnFilter: JSON.stringify({ key: "notes", op: "contains", value: "north" }) } }] });
          assert.equal(patched.status, 200, JSON.stringify(patched.body).slice(0, 300));
          viewId = patched.body.board.savedViews.find((v) => v.name === "Yard work").id;
          await openBoard(6);
          await openView("T0 north", 1);
          assert.equal(await b.evaluate("!!document.querySelector('[data-action=save-active-view]')"), false, "a T0 view opens unchanged");
          await openView("Yard work", 6);
          // Quick panel (Filter): Status Done.
          assert.equal(await click('.board-tools [data-action="toolbar-menu"][data-menu="filter"]'), true);
          assert.ok(await b.waitFor("!!document.querySelector('.quick-filter-panel')", 3000), "quick filters open");
          assert.equal(await click('.quick-filter-panel [data-action=qf-value][data-value="Done"], .quick-filter-panel [data-menu=status][data-value="Done"]'), true); // T2 panel, or T1's
          assert.ok(await b.waitFor("document.querySelectorAll('tr[data-record-context]').length === 3", 5000), "Done: 3 rows");
          // Column header Filter…: Notes contains north (the same filter).
          await b.evaluate("document.querySelector('th[data-column-key=notes] [data-action=column-menu]').click()"); await sleep(150);
          assert.equal(await click("[data-action=filter-column][data-key=notes]"), true, "Filter… in the column menu");
          assert.ok(await b.waitFor("!!document.querySelector('form[data-action=column-filter-form]')", 3000));
          await b.evaluate("(() => { const f = document.querySelector('form[data-action=column-filter-form]'); f.querySelector('[name=op]').value = 'contains'; f.querySelector('[name=value]').value = 'north'; f.requestSubmit(); })()");
          assert.ok(await b.waitFor("document.querySelectorAll('tr[data-record-context]').length === 1", 5000), "Done AND north: Job 1");
          assert.equal(await b.evaluate("document.querySelector('[data-menu=filter] .tool-count')?.textContent"), "2", "Filter badge: 2 conditions");
          // Advanced (▾): both conditions, anchored under the button.
          assert.equal(await click(".board-tools [data-action=view-filter]"), true, "Filter ▾");
          assert.ok(await b.waitFor("!!document.querySelector('form.view-filter-panel')", 3000), "advanced panel");
          assert.equal(await b.evaluate("document.querySelectorAll('form.view-filter-panel .view-filter-rule').length"), 2);
          const below = await b.evaluate("(() => { const p = document.querySelector('form.view-filter-panel').getBoundingClientRect(), a = document.querySelector('.board-tools [data-action=view-filter]').getBoundingClientRect(); return p.top >= a.bottom - 1 && p.left <= a.right; })()");
          assert.equal(below, true, "anchored under Filter ▾");
          await click("form.view-filter-panel [data-action=close-overlay]");
          assert.ok(await b.waitFor("!document.querySelector('form.view-filter-panel')", 3000));
          assert.ok(await b.waitFor("!!document.querySelector('[data-action=save-active-view]')", 3000));
          await click("[data-action=save-active-view]");
          const v = await waitStored(s.db, viewId, (x) => x.state?.filter?.rules?.length === 2, "T1 stored the conditions");
          assert.deepEqual(v.state.filter, SAVED_BY_T1);
          assert.equal("columnFilter" in v.state, false, "no separate column filter setting");
          assert.equal(v.state.status, "All", "the old status setting is left at its default");
        } finally { await s.close(); }
      });

      test(`2. ${ref} (real server + its browser assets): opens the view with the same records, edits it, saves and duplicates; every condition is kept`, async () => {
        const s = await serve(oldDir, { fake, issuer, port });
        try {
          const served = await (await fetch(`${base}/assets/BoardModel.js`)).text();
          assert.equal(served.includes("liftLegacy"), false, `${ref} serves its own (pre-T1) browser code`);
          await signIn();
          await openBoard(6);
          assert.equal(await b.evaluate("typeof BoardModel.prototype.liftLegacy"), "undefined", `the page runs ${ref}'s browser code (not a cached T1 copy)`);
          await openView("Yard work", 1);
          assert.deepEqual(await rowNames(), ["Job 1"], "the same records as on T1 (it reads `filter`)");
          assert.equal(await b.evaluate("!!document.querySelector('[data-action=save-active-view]')"), false, "not shown as changed on opening");
          // Rename (view menu → Rename view).
          assert.equal(await click(".view-tab.active [data-action=view-menu]"), true, "view menu"); await sleep(150);
          assert.equal(await click("[data-action=rename-view]"), true, "Rename view"); await sleep(150);
          await b.evaluate("(() => { const f = document.querySelector('form[data-action=rename-view-form]'); f.querySelector('[name=name]').value = 'Yard work (old)'; f.requestSubmit(); })()");
          await waitStored(s.db, viewId, (x) => x.name === "Yard work (old)", "renamed");
          assert.deepEqual((await storedView(s.db, viewId)).state.filter, SAVED_BY_T1, "rename keeps the conditions");
          // Sort (Notes A→Z), hide State, change a condition (State in Done → Done or Open).
          await b.evaluate("document.querySelector('th[data-column-key=notes] [data-action=column-menu]').click()"); await sleep(150);
          assert.equal(await click("[data-action=sort-column][data-direction=asc]"), true, "sort A→Z"); await sleep(200);
          await b.evaluate("document.querySelector('th[data-column-key=state] [data-action=column-menu]').click()"); await sleep(150);
          assert.equal(await click("[data-action=hide-column]"), true, "hide State"); await sleep(200);
          assert.equal(await click(".view-filter-note [data-action=view-filter]"), true, "Edit conditions");
          assert.ok(await b.waitFor("!!document.querySelector('form[data-action=view-filter-form] select[name=values]')", 3000), "condition editor");
          await b.evaluate("(() => { const f = document.querySelector('form[data-action=view-filter-form]'); for (const o of f.querySelector('select[name=values]').options) o.selected = o.value === 'Done' || o.value === 'Open'; f.requestSubmit(); })()");
          assert.ok(await b.waitFor("document.querySelectorAll('tr[data-record-context]').length === 2", 5000), `Done or Open, north: 2 rows on ${ref}`);
          assert.ok(await b.waitFor("!!document.querySelector('[data-action=save-active-view]')", 3000), "changed");
          await click("[data-action=save-active-view]");
          const v = await waitStored(s.db, viewId, (x) => x.state?.sortKey === "notes" && (x.state?.filter?.rules?.[0]?.values || []).length === 2, `${ref} saved the view`);
          assert.equal(v.name, "Yard work (old)");
          assert.deepEqual(v.state.hiddenColumns, ["state"]);
          assert.deepEqual(v.state.filter.rules[0].values.sort(), ["Done", "Open"]);
          assert.deepEqual(v.state.filter.rules[1], NORTH, `${ref} kept the column-header condition after "Save to this view"`);
          // Duplicate on the older release: the copy has every condition too (no T0-style loss).
          assert.equal(await click(".view-tab.active [data-action=view-menu]"), true, "view menu"); await sleep(150);
          assert.equal(await click("[data-action=duplicate-view]"), true, "Duplicate view");
          let copy = null;
          for (let n = 0; n < 80 && !copy; n += 1) { copy = (await s.db.collection("boards").findOne({ name: "Rollback board" })).savedViews.find((x) => x.name === "Yard work (old) copy"); if (!copy) await sleep(100); }
          assert.ok(copy, "copy stored");
          assert.deepEqual(copy.state.filter.rules[1], NORTH, "the older release's copy keeps the condition");
          await openBoard(6);
          await openView("Yard work (old)", 2);
        } finally { await s.close(); }
      });

      test(`3. T1 again (redeployed): the view and its copy open with the same records on top of ${ref}'s edits`, async () => {
        const s = await serve(THIS, { fake, issuer, port });
        try {
          await signIn();
          await openBoard(6);
          assert.equal(await b.evaluate("typeof BoardModel.prototype.liftLegacy"), "function", "the page runs T1's browser code again");
          await openView("Yard work (old)", 2);
          assert.deepEqual((await rowNames()).sort(), ["Job 1", "Job 2"], "north only (Done or Open)");
          assert.equal(await b.evaluate("!!document.querySelector('th[data-column-key=state]')"), false, "State still hidden");
          assert.equal(await b.evaluate("!!document.querySelector('[data-action=save-active-view]')"), false, "unchanged");
          await openView("Yard work (old) copy", 2);
          await openView("T0 north", 1);
          assert.ok(boardId);
        } finally { await s.close(); }
      });
    });
  });
});
