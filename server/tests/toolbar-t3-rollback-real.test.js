// T3 (multi-level sort) rollback with the ACTUAL older code (server + its browser assets), not a simulation. For each rollback release
// (JARC_T3_ROLLBACK_REFS, default production 678a543 and 197f2d9 = 678a543 + R6 S0-B, the base of T1–T3), on ONE fake MongoDB:
//   1. this release (T3), through its real UI (Sort panel), saves a view sorted by four levels and one sorted by one level; a large
//      board (2,100 records, filtered on the server) gets a four-level view through the API; the board's manualOrder is untouched;
//   2. the older release, served from its own files on the same port, opens the views with the SAME row order (it reads orderBy),
//      not shown as changed; it hides a column and saves: the levels are kept; the large board's view loads without an error
//      (the older browser asks the server for pinned + the first three levels: the 4th applies only on T3, documented);
//   3. this release again opens every view with the same order, unchanged.
// The older release's files are read from git into node_modules/.cache (shared with the T0/T1 rollback tests), or taken from
// JARC_T3_ROLLBACK_SOURCES. Offline, synthetic values only; one headless browser. Skipped when no Chrome or Edge is installed.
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
const REFS = (process.env.JARC_T3_ROLLBACK_REFS || "678a543,197f2d9").split(",").map((s) => s.trim()).filter(Boolean);
const SOURCES = (process.env.JARC_T3_ROLLBACK_SOURCES || "").split(",").map((s) => s.trim()).filter(Boolean);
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

const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "state", label: "State", type: "status", options: ["Open", "Done"] }, { key: "prio", label: "Priority", type: "priority" }, { key: "qty", label: "Qty", type: "number" }, { key: "notes", label: "Notes", type: "text" }];
const OID = "0d0d0d0d-0000-4000-8000-000000000093";
const ROWS = Array.from({ length: 12 }, (_, i) => ({ serial: `Job ${String(i + 1).padStart(2, "0")}`, state: ["Open", "Done"][i % 2], prio: ["High", "Low"][(i >> 1) % 2], qty: [3, 1, 2][i % 3], notes: "n" }));
const FOUR = [{ key: "state", dir: "asc" }, { key: "prio", dir: "desc" }, { key: "qty", dir: "asc" }, { key: "serial", dir: "desc" }];
const ONE = [{ key: "qty", dir: "desc" }];
const collator = new Intl.Collator(undefined, { numeric: true });
const sortedBy = (levels, rows = ROWS) => [...rows].sort((a, b) => { for (const s of levels) { const c = collator.compare(String(a[s.key]), String(b[s.key])); if (c) return s.dir === "desc" ? -c : c; } return 0; }).map((r) => r.serial);

describe("T3 rollback on the real older releases (headless browser)", { skip: BROWSER ? false : "no Chrome or Edge installed", timeout: 600000 }, () => {
  let b, port, base;
  before(async () => { port = await freePort(); base = `http://localhost:${port}`; b = await launch(BROWSER); });
  after(async () => { await b?.close(); });

  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }, ${body ? `body: ${JSON.stringify(JSON.stringify(body))},` : ""} }); return { status: r.status, body: await r.json() }; })()`);
  const click = (sel) => b.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);
  const items = () => b.evaluate("[...document.querySelectorAll('tr[data-record-context] td[data-column-key=serial]')].map((td) => td.textContent.trim())");
  const signIn = async () => {
    await b.open(`${base}/api/v1/health`, { width: 1440, height: 800 });
    await b.evaluate(`(async () => { const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=${OID}&nonce=" + start.nonce)).json(); await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) }); })()`);
  };
  const openBoard = async (name, count) => {
    await b.open(`${base}/`, { width: 1440, height: 800 });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 20000), "app shown");
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes(${JSON.stringify(name)}))?.click()`);
    assert.ok(await b.waitFor(count === null ? "document.querySelectorAll('tr[data-record-context]').length >= 6" : `document.querySelectorAll('tr[data-record-context]').length === ${count}`, 30000), `${name} rows`);
    await sleep(250);
  };
  const openView = async (name) => {
    await b.evaluate(`[...document.querySelectorAll('.view-tabs [role=tab]')].find((x) => x.textContent.includes(${JSON.stringify(name)}))?.click()`);
    assert.ok(await b.waitFor(`document.querySelector('.view-tab.active')?.textContent.includes(${JSON.stringify(name)})`, 5000), `view ${name} open`);
    await sleep(500);
  };
  const board = async (db, name) => db.collection("boards").findOne({ name });
  const storedView = async (db, name) => (await board(db, "Rollback sort")).savedViews.find((v) => v.name === name);
  const waitStored = async (db, name, ok, what) => { let v = null; for (let i = 0; i < 80; i += 1) { v = await storedView(db, name); if (v && ok(v)) return v; await sleep(100); } assert.fail(`${what}: ${JSON.stringify(v)}`); };
  const notChanged = async (what) => assert.equal(await b.evaluate("!!document.querySelector('[data-action=save-active-view]')"), false, `${what}: not shown as changed`);
  const noError = async (what) => assert.equal(await b.evaluate("!!document.querySelector('[data-action=view-retry], .view-error, .load-error')"), false, `${what}: no loading error`);

  REFS.forEach((ref, i) => {
    describe(`rollback to ${ref}`, () => {
      const fake = new FakeMongoClient();
      let issuer, oldDir;
      before(async () => { issuer = await createTokenIssuer(); oldDir = path.join(sourceFor(ref, i), "server"); });

      test("1. T3 (real Sort panel): a view sorted by four levels and one by one level are saved; manualOrder untouched", async () => {
        const s = await serve(THIS, { fake, issuer, port });
        try {
          await signIn();
          const ws = (await api("POST", "/workspaces", { name: "Rollback" })).body.workspace;
          let bd = (await api("POST", `/workspaces/${ws.id}/boards`, { name: "Rollback sort", columns: COLUMNS })).body.board;
          assert.equal((await api("POST", `/boards/${bd.id}/records/batch`, { records: ROWS.map((values) => ({ values })) })).status, 201);
          bd = (await api("GET", `/boards/${bd.id}`)).body.board;
          assert.equal((await api("PATCH", `/boards/${bd.id}`, { expectedVersion: bd.version, manualOrder: true, savedViews: [{ name: "Four levels", state: { view: "table" } }, { name: "One level", state: { view: "table" } }] })).status, 200);
          // A large board (loads in steps; filtered and sorted on the server) with a four-level view.
          let big = (await api("POST", `/workspaces/${ws.id}/boards`, { name: "Rollback large", columns: COLUMNS, groups: [{ name: "Main" }] })).body.board;
          const many = Array.from({ length: 2100 }, (_, n) => ({ values: { serial: `L${String(n).padStart(4, "0")}`, state: ["Open", "Done"][n % 2], prio: ["High", "Low"][(n >> 1) % 2], qty: n % 3, notes: "n" }, groupId: big.groups[0].id }));
          assert.equal((await api("POST", `/boards/${big.id}/records/batch`, { records: many })).status, 201);
          big = (await api("GET", `/boards/${big.id}`)).body.board;
          assert.equal((await api("PATCH", `/boards/${big.id}`, { expectedVersion: big.version, savedViews: [{ name: "Big four", state: { view: "table", sortKey: "state", sortDirection: "asc", orderBy: FOUR } }] })).status, 200);

          await openBoard("Rollback sort", 12);
          for (const [name, levels] of [["Four levels", FOUR], ["One level", ONE]]) {
            await openView(name);
            assert.equal(await click('.board-tools [data-action="sort"]'), true);
            assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .sort-panel .sort-level')", 3000), "the Sort panel");
            for (let n = 1; n < levels.length; n += 1) await click('#overlay-root [data-action="sort-add-level"]');
            await b.evaluate(`(() => { const L = ${JSON.stringify(levels)}; document.querySelectorAll('#overlay-root .sort-level').forEach((row, i) => { const [k, d] = row.querySelectorAll('select'); k.value = L[i].key; d.value = L[i].dir; }); })()`);
            assert.equal(await click('#overlay-root [data-action="sort-save"]'), true, "Save to this view");
            assert.deepEqual(await items(), sortedBy(levels), `${name}: sorted`);
          }
          const four = await waitStored(s.db, "Four levels", (v) => v.state?.orderBy?.length === 4, "four levels stored");
          assert.deepEqual([four.state.orderBy, four.state.sortKey, four.state.sortDirection], [FOUR, "state", "asc"]);
          const one = await waitStored(s.db, "One level", (v) => v.state?.sortKey === "qty", "one level stored");
          assert.equal("orderBy" in one.state, false, "one level: sortKey / sortDirection only (every release reads it)");
          assert.equal((await board(s.db, "Rollback sort")).manualOrder, true, "the board's manualOrder is untouched");
          await openBoard("Rollback large", null);
          await openView("Big four"); await noError("T3, large board");
        } finally { await s.close(); }
      });

      test(`2. ${ref} (real server + its browser assets): the same order, not changed; hiding a column and saving keeps the levels; the large board loads`, async () => {
        const s = await serve(oldDir, { fake, issuer, port });
        try {
          const served = await (await fetch(`${base}/assets/BoardModel.js`)).text();
          assert.equal(served.includes("SORT_LEVELS"), false, `${ref} serves its own (pre-T3) browser code`);
          await signIn();
          await openBoard("Rollback sort", 12);
          assert.equal(await b.evaluate("typeof BoardModel.SORT_LEVELS"), "undefined", `the page runs ${ref}'s browser code`);
          await openView("Four levels");
          assert.deepEqual(await items(), sortedBy(FOUR), `${ref}: the same order (all four levels)`); await notChanged(ref);
          await openView("One level");
          assert.deepEqual(await items(), sortedBy(ONE), `${ref}: one level`); await notChanged(ref);
          await openView("Four levels");
          await b.evaluate("document.querySelector('th[data-column-key=notes] [data-action=column-menu]').click()"); await sleep(150);
          assert.equal(await click("[data-action=hide-column]"), true, "hide Notes"); await sleep(250);
          assert.ok(await b.waitFor("!!document.querySelector('[data-action=save-active-view]')", 3000), "changed");
          await click("[data-action=save-active-view]");
          const v = await waitStored(s.db, "Four levels", (x) => (x.state?.hiddenColumns || []).includes("notes"), `${ref} saved the view`);
          assert.deepEqual(v.state.orderBy, FOUR, `${ref} keeps the four levels`);
          assert.equal((await board(s.db, "Rollback sort")).manualOrder, true);
          await openBoard("Rollback large", null);
          await openView("Big four"); await noError(`${ref}, large board`);
          const first = await items();
          assert.ok(first.length >= 6, "rows shown");
          // The older browser asks for pinned + the first three levels (it cut the list at four entries), so on a large board
          // state asc, prio desc, qty asc order the rows; the 4th level (Item desc) applies only from T3.
          const many = Array.from({ length: 2100 }, (_, n) => ({ serial: `L${String(n).padStart(4, "0")}`, state: ["Open", "Done"][n % 2], prio: ["High", "Low"][(n >> 1) % 2], qty: n % 3 }));
          const keyOf = (r) => FOUR.slice(0, 3).map((s) => r[s.key]).join("|");
          const byName = new Map(many.map((r) => [r.serial, r]));
          assert.deepEqual(first.slice(0, 6).map((n) => keyOf(byName.get(n))), sortedBy(FOUR, many).slice(0, 6).map((n) => keyOf(byName.get(n))), `${ref}: the first three levels order the large board`);
        } finally { await s.close(); }
      });

      test(`3. T3 again (redeployed): every view opens with the same order, unchanged, on top of ${ref}'s edits`, async () => {
        const s = await serve(THIS, { fake, issuer, port });
        try {
          await signIn();
          await openBoard("Rollback sort", 12);
          assert.equal(await b.evaluate("BoardModel.SORT_LEVELS"), 4, "the page runs T3's browser code again");
          await openView("Four levels");
          assert.deepEqual(await items(), sortedBy(FOUR)); await notChanged("T3");
          assert.equal(await b.evaluate("document.querySelector('.board-tools [data-action=sort] .tool-count')?.textContent"), "4");
          assert.equal(await b.evaluate("!!document.querySelector('th[data-column-key=notes]')"), false, "Notes still hidden");
          await openView("One level");
          assert.deepEqual(await items(), sortedBy(ONE)); await notChanged("T3");
          await openBoard("Rollback large", null);
          await openView("Big four"); await noError("T3 again, large board");
          const first = await items(), many = new Map(Array.from({ length: 2100 }, (_, n) => [`L${String(n).padStart(4, "0")}`, n]));
          assert.deepEqual(first.slice(0, 6), sortedBy(FOUR, [...many.keys()].map((serial) => { const n = many.get(serial); return { serial, state: ["Open", "Done"][n % 2], prio: ["High", "Low"][(n >> 1) % 2], qty: n % 3 }; })).slice(0, 6), "T3: all four levels on the server");
        } finally { await s.close(); }
      });
    });
  });
});
