// The application version costs MongoDB nothing: on the local test MongoDB (127.0.0.1:27027, a throwaway database) with the
// driver's command monitoring on, GET /api/v1/version, the X-JARC-Version header on signed-out (401) and unknown-path API
// responses, the pages and the versioned assets send ZERO database commands, however often they are requested. Skipped (and
// says so) when the local test instance isn't running. Synthetic data only; never anything but this machine.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const net = require("net");
const path = require("path");
const crypto = require("crypto");
const { MongoClient } = require("mongodb");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase } = require("../src/db/bootstrap");
const { createDataLayer } = require("../src/data-layer");
const { MemoryFileStore } = require("../src/files/file-store");
const { createEntraVerifier } = require("../src/auth/entra-token");
const { startApp } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");

const ENV_FILE = path.resolve(__dirname, "..", "..", ".env.migration-test");
function localUri() {
  if (process.env.JARC_MIGRATION_TEST_MONGODB_URI) return process.env.JARC_MIGRATION_TEST_MONGODB_URI;
  if (!fs.existsSync(ENV_FILE)) return null;
  const match = /^\s*JARC_MIGRATION_TEST_MONGODB_URI\s*=\s*(\S+)/m.exec(fs.readFileSync(ENV_FILE, "utf8"));
  return match ? match[1] : null;
}
const portOpen = () => new Promise((resolve) => { const s = net.connect({ host: "127.0.0.1", port: 27027 }); s.once("connect", () => { s.end(); resolve(true); }); s.once("error", () => resolve(false)); setTimeout(() => { s.destroy(); resolve(false); }, 1000); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe("Application version: no MongoDB commands (local test MongoDB, command monitoring)", { concurrency: false }, async () => {
  const uri = localUri();
  if (!uri || !(await portOpen())) { test("local test instance not running (scripts/migration-test-db.js start): SKIPPED, nothing proven here", { skip: true }, () => {}); return; }
  assert.match(uri, /^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//, "never anything but this machine");
  const dbName = `jarc_migration_test_t${crypto.randomBytes(6).toString("hex")}`;
  const commands = [];
  let client, app, lastCommandAt = Date.now();
  before(async () => {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, monitorCommands: true });
    client.on("commandStarted", (e) => { lastCommandAt = Date.now(); if (e.databaseName === dbName || e.databaseName === "admin") commands.push(`${e.databaseName}.${e.commandName}`); });
    await client.connect();
    const connection = new MongoConnection({ uri: "mongodb://127.0.0.1:27027", dbName: "jarc_database", monitor: null, createClient: () => ({ connect: async () => {}, close: async () => {}, db: () => client.db(dbName), startSession: (...a) => client.startSession(...a) }) });
    await connection.connect();
    await ensureDatabase(connection.db);
    const dataLayer = createDataLayer({ connection, logger: { error() {} }, fileStore: new MemoryFileStore(), recordSearch: "off", environment: "test" });
    const issuer = await createTokenIssuer();
    const verify = createEntraVerifier({ ...issuer.config, keySet: issuer.keySet });
    app = await startApp({ dataLayer, auth: { mode: "entra", entra: issuer.config, verify }, logger: { error() {} } });
  });
  after(async () => { await app?.close(); await client?.db(dbName).dropDatabase().catch(() => {}); await client?.close(); });

  // Start-up work (index creation etc.) has settled: no command for 1.5 s (at most 20 s).
  const quiet = async () => { const end = Date.now() + 20000; while (Date.now() < end && Date.now() - lastCommandAt < 1500) await sleep(200); assert.ok(Date.now() - lastCommandAt >= 1500, "the database went quiet before measuring"); };

  test("GET /api/v1/version x50, X-JARC-Version on 401/404 API responses, pages and versioned assets: 0 commands", async () => {
    await quiet();
    commands.length = 0;
    const page = await fetch(app.url + "/");
    const version = page.headers.get("x-jarc-version");
    assert.match(version, /^[0-9a-f]{12}$/);
    const html = await page.text();
    const asset = /src="(assets\/AppView\.js\?v=[0-9a-f]{10})"/.exec(html)[1];
    for (let i = 0; i < 50; i += 1) {
      const r = await fetch(app.url + "/api/v1/version");
      assert.equal(r.status, 200);
      assert.equal((await r.json()).version, version);
    }
    for (const [p, status] of [["/api/v1/boards", 401], ["/api/v1/no-such-thing", null], ["/api/v1/auth/session", null]]) {
      const r = await fetch(app.url + p);
      await r.arrayBuffer();
      if (status) assert.equal(r.status, status, p);
      assert.equal(r.headers.get("x-jarc-version"), version, `${p} carries the version`);
    }
    for (const p of ["/index.html", "/boards/0123456789abcdef01234567", `/${asset}`, "/assets/AppView.js"]) { const r = await fetch(app.url + p); await r.arrayBuffer(); assert.equal(r.status, 200, p); }
    await sleep(500);
    assert.deepEqual(commands, [], `no MongoDB commands for the version endpoint, header, pages or assets (saw: ${commands.join(", ")})`);
  });

  test("control: the monitor does see commands (a database read through the same client)", async () => {
    commands.length = 0;
    await client.db(dbName).collection("boards").countDocuments({});
    assert.ok(commands.some((c) => c.endsWith(".aggregate") || c.endsWith(".count")), `monitor works (${commands.join(", ")})`);
  });
});
