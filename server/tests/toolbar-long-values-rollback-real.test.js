// Release prep (owner decision on long values): views saved by the ACTUAL older production code (default 197f2d9 and ffd2887;
// JARC_LONG_ROLLBACK_REFS) with a 500-character filter value and older text settings longer than 500 characters (person 700,
// status 600, a T0 column filter "contains" 720) open on this release with exactly the same records, in the browser and through
// the server (the large-board path), are never rewritten, cut or refused, and save again unchanged. One fake MongoDB per ref,
// the older release served from its own files (git, cached under node_modules/.cache). Synthetic values; one headless browser.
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
const REFS = (process.env.JARC_LONG_ROLLBACK_REFS || "197f2d9,ffd2887").split(",").map((s) => s.trim()).filter(Boolean);
const SOURCES = (process.env.JARC_LONG_ROLLBACK_SOURCES || "").split(",").map((s) => s.trim()).filter(Boolean);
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


const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "state", label: "State", type: "status", options: ["Open", "Done"] }, { key: "who", label: "Who", type: "owner" }, { key: "notes", label: "Notes", type: "text" }];
const OID = "0d0d0d0d-0000-4000-8000-000000000093";
const V500 = "q".repeat(500), NAME700 = `Legacy ${"n".repeat(693)}`, NOTE720 = `long ${"m".repeat(715)}`, STATUS600 = "S".repeat(600);
// Views as the older releases stored them: a filter value of 500 characters (their limit), and older text settings longer than
// 500 (person 700, status 600, a T0 column filter "contains" 720 characters), all accepted by those releases.
const VIEWS = [
  { name: "Old filter 500", state: { view: "table", filter: { op: "and", rules: [{ key: "notes", cmp: "in", values: [V500] }] } }, rows: ["Job 1"], sent: { filter: { op: "and", rules: [{ key: "notes", cmp: "in", values: [V500] }] } } },
  { name: "Old person 700", state: { view: "table", personFilter: NAME700 }, rows: ["Job 2"], sent: { also: { op: "and", rules: [{ key: "who", cmp: "in", values: [NAME700] }] } } },
  { name: "Old status 600", state: { view: "table", status: STATUS600 }, rows: [], sent: { also: { op: "and", rules: [{ key: "state", cmp: "in", values: [STATUS600] }] } } },
  { name: "Old column 720", state: { view: "table", columnFilter: JSON.stringify({ key: "notes", op: "contains", value: NOTE720 }) }, rows: ["Job 3"], sent: { also: { op: "and", rules: [{ key: "notes", cmp: "contains", values: [NOTE720] }] } } }
];

describe("long values: views saved by the older releases open with exactly the same records (headless browser)", { skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let b, port, base;
  before(async () => { port = await freePort(); base = `http://localhost:${port}`; b = await launch(BROWSER); });
  after(async () => { await b?.close(); });
  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }, ${body ? `body: ${JSON.stringify(JSON.stringify(body))},` : ""} }); return { status: r.status, body: await r.json() }; })()`);
  const signIn = async () => {
    await b.open(`${base}/api/v1/health`, { width: 1440, height: 800 });
    await b.evaluate(`(async () => { const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=${OID}&nonce=" + start.nonce)).json(); await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) }); })()`);
  };
  const rowNames = () => b.evaluate("[...document.querySelectorAll('tr[data-record-context]')].map((t) => (t.querySelector('td[data-column-key=serial]') || t).textContent.trim().match(/Job \\d/)?.[0] || '?').sort()");
  const openBoard = async () => {
    await b.open(`${base}/`, { width: 1440, height: 800 });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 20000), "app shown");
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes("Long board"))?.click()`);
    assert.ok(await b.waitFor("document.querySelectorAll('tr[data-record-context]').length === 5", 20000), "board rows (5)");
    await sleep(200);
  };
  const openView = async (name, expected) => {
    await b.evaluate(`[...document.querySelectorAll('.view-tabs [role=tab]')].find((x) => x.textContent.includes(${JSON.stringify(name)}))?.click()`);
    assert.ok(await b.waitFor(`document.querySelector('.view-tab.active')?.textContent.includes(${JSON.stringify(name)})`, 5000), `view ${name} open`);
    assert.ok(await b.waitFor(`document.querySelectorAll('tr[data-record-context]').length === ${expected.length}`, 8000), `${name}: ${expected.length} rows (has ${await b.evaluate("document.querySelectorAll('tr[data-record-context]').length")})`);
    await sleep(300);
    assert.deepEqual(await rowNames(), expected, name);
  };
  const stored = async (db) => (await db.collection("boards").findOne({ name: "Long board" })).savedViews.map((v) => ({ name: v.name, state: v.state }));

  REFS.forEach((ref, i) => {
    describe(`views saved on ${ref}`, () => {
      const fake = new FakeMongoClient();
      let issuer, oldDir, boardId, saved;
      before(async () => { issuer = await createTokenIssuer(); oldDir = path.join(sourceFor(ref, i), "server"); });

      test(`1. ${ref} (real server + browser): saves the views and shows their records`, async () => {
        const s = await serve(oldDir, { fake, issuer, port });
        try {
          await signIn();
          const ws = (await api("POST", "/workspaces", { name: "Long" })).body.workspace;
          let board = (await api("POST", `/workspaces/${ws.id}/boards`, { name: "Long board", columns: COLUMNS })).body.board;
          boardId = board.id;
          const records = [{ serial: "Job 1", notes: V500 }, { serial: "Job 2", who: NAME700, notes: `${V500}x` }, { serial: "Job 3", notes: `${NOTE720} end` }, { serial: "Job 4", notes: NOTE720.slice(0, 500) }, { serial: "Job 5", notes: "short", state: "Done" }].map((values) => ({ values }));
          const added = await api("POST", `/boards/${board.id}/records/batch`, { records });
          assert.equal(added.status, 201, JSON.stringify(added.body).slice(0, 200));
          board = (await api("GET", `/boards/${board.id}`)).body.board;
          const patched = await api("PATCH", `/boards/${board.id}`, { expectedVersion: board.version, savedViews: VIEWS.map(({ name, state }) => ({ name, state })) });
          assert.equal(patched.status, 200, `${ref} accepts these views: ${JSON.stringify(patched.body).slice(0, 200)}`);
          saved = await stored(s.db);
          await openBoard();
          assert.equal(await b.evaluate("typeof BoardModel.prototype.liftLegacy"), "undefined", `the page runs ${ref}'s browser code`);
          for (const v of VIEWS) await openView(v.name, v.rows);
        } finally { await s.close(); }
      });

      test("2. this release (real server + browser): the same records for every view; nothing rewritten, cut or refused", async () => {
        const s = await serve(THIS, { fake, issuer, port });
        try {
          await signIn();
          await openBoard();
          assert.equal(await b.evaluate("typeof BoardModel.prototype.liftLegacy"), "function", "this release's browser code");
          for (const v of VIEWS) await openView(v.name, v.rows);
          assert.deepEqual(await stored(s.db), saved, "opening never rewrites a stored view");
          // The large-board path: the condition this release sends for each view (BoardModel.serverQuery) counts exactly its records.
          for (const v of VIEWS) {
            const params = new URLSearchParams(Object.fromEntries(Object.entries(v.sent).map(([k, x]) => [k, JSON.stringify(x)])));
            const c = await api("GET", `/boards/${boardId}/records/count?${params}`);
            assert.equal(c.status, 200, `${v.name}: server count accepted`); assert.equal(c.body.total, v.rows.length, `${v.name}: server count exact`);
            const l = await api("GET", `/boards/${boardId}/records?${params}&limit=50`);
            assert.equal(l.status, 200); assert.deepEqual(l.body.items.map((r) => r.values.serial).sort(), v.rows, `${v.name}: server list exact`);
          }
          // Saving the views again unchanged is accepted (no 400 for a view the older release stored).
          const board = (await api("GET", `/boards/${boardId}`)).body.board;
          const again = await api("PATCH", `/boards/${boardId}`, { expectedVersion: board.version, savedViews: board.savedViews.map((v) => ({ id: v.id, name: v.name, state: v.state })) });
          assert.equal(again.status, 200, JSON.stringify(again.body).slice(0, 200));
          assert.deepEqual(await stored(s.db), saved, "re-saved unchanged");
        } finally { await s.close(); }
      });
    });
  });
});
