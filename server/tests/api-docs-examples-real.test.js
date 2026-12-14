// P12: the documented complete-read examples, run exactly as the pages show them, against the REAL app (createApp, as in
// tests/fabric-integration.test.js): JARC on its fake MongoDB, Entra test keys, real API tokens, Fabric on the in-memory stand-in
// (tests/support/fabric-fake.js). Synthetic data only. Checked: the board export Node.js example over a board with more than 500
// records (also with a 1 ms time limit, so it must continue from cursors), the Fabric export Node.js example over a sales dataset
// spanning about two years (many 92-day partitions) plus rows without a date, and the Python examples of both when Python with
// requests is installed (skipped otherwise). Every result: the expected number of records, no duplicates.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs"), os = require("os"), path = require("path"), vm = require("vm");
const { spawn, spawnSync } = require("child_process");
const express = require("express");
const { createApp } = require("../src/app");
const { createFabricData, fabricLimiter } = require("../src/fabric");
const { loadConfig } = require("../src/config");
const { MemoryStateRepository } = require("../src/repositories/memory-state-repository");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase } = require("../src/db/bootstrap");
const { createDataLayer } = require("../src/data-layer");
const { MemoryFileStore } = require("../src/files/file-store");
const { createEntraVerifier } = require("../src/auth/entra-token");
const { externalApiRoutes } = require("../src/routes/external-api");
const { ExportSlots } = require("../src/routes/board-export");
const { SessionClient, entraEnv } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FakeMongoClient } = require("./support/fake-mongo");
const { FabricFakeClient, row, DEFAULT_INDEXES } = require("./support/fabric-fake");

const ASSETS = path.resolve(__dirname, "..", "..", "site", "assets");
const KEY = crypto.randomBytes(32);
const TOTAL = 1150;
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
const D = (t) => new Date(`${t}T00:00:00Z`);

// ~2 years of synthetic sales (one row every day from 2024-01-01: 730 rows, so about 8 partitions of 92 days), 4 with a null
// date and 2 without the date field: 736 rows.
function salesDocs() {
  const docs = [];
  for (let i = 0; i < 730; i += 1) docs.push(row({ invoice_date: new Date(D("2024-01-01").getTime() + i * 86400000), Company: i % 2 ? "SYN-A" : "SYN-B", invoice_id: `INV-${i}` }));
  for (let i = 0; i < 4; i += 1) docs.push(row({ invoice_date: null, Company: "SYN-B", invoice_id: `INV-NULL-${i}` }));
  for (let i = 0; i < 2; i += 1) { const d = row({ Company: "SYN-B", invoice_id: `INV-NONE-${i}` }); delete d.invoice_date; docs.push(d); }
  return docs;
}
const SALES = salesDocs();

let issuer, people, env, boardToken, fabricToken, boardId, side, sideServer;

// The code of one example as the page renders it (HTML escaping undone).
function rendered(source, render, prefix, id) {
  const sandbox = { window: {} };
  vm.runInNewContext(source, sandbox);
  const html = render(sandbox);
  const m = new RegExp(`<pre id="${prefix}${id}"[^>]*><code>([\\s\\S]*?)</code></pre>`).exec(html);
  assert.ok(m, `the page shows the ${id} example`);
  return m[1].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
}
const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const boardExamples = (origin, id) => { const sandbox = { window: {} }; vm.runInNewContext(fs.readFileSync(path.join(ASSETS, "ApiTokenDocs.js"), "utf8"), sandbox); return sandbox.window.ApiTokenDocs.examples(origin, id); };
const fabricExample = (origin, id) => rendered(fs.readFileSync(path.join(ASSETS, "FabricApiDocs.js"), "utf8") + "\nwindow.FabricApiDocs = FabricApiDocs;", (s) => s.window.FabricApiDocs.html(esc, origin), "fabric-api-example-", id);

// Runs a Node.js example with the real fetch; waits are shortened to 0 ms (the server's Retry-After is still honoured in order).
// requests (optional): each URL the example fetched, in order.
function runNode(code, fn, envVars, requests = []) {
  const fast = (resolve) => setTimeout(resolve, 0);
  const counted = (url, init) => { requests.push(new URL(String(url))); return fetch(url, init); };
  return new Function("process", "fetch", "URL", "setTimeout", `${code}\nreturn ${fn}();`)({ env: envVars }, counted, URL, fast);
}
// Runs a Python example (stdin), printing the ids it returns. null when Python with requests isn't installed.
const PYTHON = (() => { const r = spawnSync("python", ["-c", "import requests"], { encoding: "utf8" }); return r.status === 0 ? "python" : null; })();
// Asynchronous on purpose: the app under test runs in THIS process, so a synchronous child would stop it from answering.
function runPython(code, fn, envVars) {
  const driver = `${code}\nimport json as _json\nprint(_json.dumps([item["id"] for item in ${fn}()]))\n`;
  return new Promise((resolve, reject) => {
    const child = spawn(PYTHON, ["-"], { cwd: os.tmpdir(), env: { ...process.env, ...envVars } });
    let out = "", err = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error(`python timed out: ${err}`)); }, 120000);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (status) => {
      clearTimeout(timer);
      if (status !== 0) return reject(new Error(`python exited ${status}: ${err}`));
      resolve(JSON.parse(out.trim().split("\n").at(-1)));
    });
    child.stdin.end(driver);
  });
}
const assertAll = (items, expected, label) => {
  const ids = items.map((x) => (typeof x === "string" ? x : x.id));
  assert.equal(new Set(ids).size, ids.length, `${label}: no duplicates`);
  assert.deepEqual([...ids].sort(), [...expected].sort(), `${label}: every record`);
};

before(async () => {
  issuer = await createTokenIssuer();
  people = { fabAdmin: issuer.person("Fay FabricAdmin"), boardAdmin: issuer.person("Jay BoardAdmin", { admin: true }) };
  const config = loadConfig(entraEnv({
    JARC_FEATURE_FABRIC_DATA: "true", FABRIC_MONGODB_URI: "mongodb://fabric.invalid", FABRIC_MONGODB_DB_NAME: "FabricTestDb",
    FABRIC_DATA_READER_OIDS: people.fabAdmin.oid, FABRIC_API_ADMIN_OIDS: people.fabAdmin.oid
  })).fabricData;
  const fake = new FakeMongoClient();
  const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
  await connection.connect();
  await ensureDatabase(connection.db);
  const logger = { error() {}, warn() {} };
  const dataLayer = createDataLayer({ connection, logger, fileStore: new MemoryFileStore(), environment: "test" });
  const fabricClient = new FabricFakeClient({ docs: SALES, indexes: DEFAULT_INDEXES });
  const stack = createFabricData({ config, logger, createClient: () => fabricClient });
  const app = createApp({
    repository: new MemoryStateRepository(), environment: "test", logger, dataLayer,
    auth: { mode: "entra", entra: issuer.config, verify: createEntraVerifier({ ...issuer.config, keySet: issuer.keySet }) },
    accessPolicy: "development_shared", betaOpenEditing: true,
    apiTokens: { key: KEY, adminObjectIds: [people.boardAdmin.oid.toLowerCase()], issuePerHour: 1000, maxActive: 1000 },
    fabricData: { config, service: stack.service, limiter: fabricLimiter({ perWindow: 100000 }) }
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const clients = new Map();
  const as = async (person, method, p, body) => {
    if (!clients.has(person.name)) { const c = new SessionClient(url, issuer.config.appOrigin); assert.equal((await c.signIn(person)).status, 201); clients.set(person.name, c); }
    return clients.get(person.name).request(method, p, body);
  };
  env = { url, as, dataLayer, close: async () => { app.locals.realtime?.closeAll(); await new Promise((r) => server.close(r)); await stack.close(); } };

  const ws = (await as(people.boardAdmin, "POST", "/api/v1/workspaces", { name: "Examples synthetic" })).body.workspace;
  const board = (await as(people.boardAdmin, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Big", columns: [{ key: "serial", label: "Item", type: "text" }, { key: "amount", label: "Amount", type: "number" }] })).body.board;
  boardId = board.id;
  const created = await as(people.boardAdmin, "POST", `/api/v1/boards/${boardId}/records/batch`, { records: Array.from({ length: TOTAL }, (_, i) => ({ values: { serial: `S-${i}`, amount: i } })) });
  assert.equal(created.status, 201, created.text);
  const issued = await as(people.boardAdmin, "POST", "/api/v1/me/api-tokens", { name: "Examples", workspaceId: ws.id, boardIds: [boardId], scopes: ["read"], expiresAt: inDays(30) });
  assert.equal(issued.status, 201, issued.text);
  boardToken = issued.body.secret;
  const fab = await as(people.fabAdmin, "POST", "/api/v1/fabric/api-tokens", { name: "Examples BI", scopes: ["fabric.sales.read"], expiresAt: inDays(30) });
  assert.equal(fab.status, 201, fab.text);
  fabricToken = fab.body.secret;
  // The same board API with a 1 ms time limit, mounted at the same path, so every export response stops after one batch.
  side = express();
  side.use("/api/v1/external", externalApiRoutes({ tokens: dataLayer.services.apiTokens, repos: dataLayer.repos, exportLimits: { maxMs: 1 }, exportSlots: new ExportSlots({ perCaller: 1, global: 4 }) }));
  sideServer = await new Promise((resolve) => { const s = side.listen(0, "127.0.0.1", () => resolve(s)); });
  side.url = `http://127.0.0.1:${sideServer.address().port}`;
});
after(async () => { await new Promise((r) => sideServer.close(r)); await env.close(); });

describe("Board export examples against the real app", async () => {
  let expected;
  before(async () => {
    expected = [];
    let cursor = null;
    do {
      const res = await fetch(`${env.url}/api/v1/external/boards/${boardId}/records?limit=500${cursor ? `&cursor=${cursor}` : ""}`, { headers: { Authorization: `Bearer ${boardToken}` } });
      const body = await res.json();
      expected.push(...body.items.map((r) => r.id));
      cursor = body.pagination.nextCursor;
    } while (cursor);
    assert.equal(expected.length, TOTAL);
  });

  test("Node.js export example: every record of a board with more than 500 records, once", async () => {
    const records = await runNode(boardExamples(env.url, boardId).jsExport, "exportAllRecords", { JARC_API_TOKEN: boardToken });
    assertAll(records, expected, "Node.js export");
    assert.ok(records.every((r) => r.boardId === boardId && r.values && "serial" in r.values), "records in the /records shape");
  });

  test("Node.js export example: continues from the cursors when every response stops at the time limit", async () => {
    const requests = [];
    const records = await runNode(boardExamples(side.url, boardId).jsExport, "exportAllRecords", { JARC_API_TOKEN: boardToken }, requests);
    assertAll(records, expected, "Node.js export, continued");
    assert.ok(requests.length >= 2 && requests.slice(1).every((u) => u.searchParams.get("cursor")), "a time-limited response was continued with the cursor it ended with");
  });

  test("Python export example (requests): every record, also continued", { skip: !PYTHON && "Python with requests is not installed" }, async () => {
    assertAll(await runPython(boardExamples(env.url, boardId).python, "export_all_records", { JARC_API_TOKEN: boardToken }), expected, "Python export");
    assertAll(await runPython(boardExamples(side.url, boardId).python, "export_all_records", { JARC_API_TOKEN: boardToken }), expected, "Python export, continued");
  });
});

describe("Fabric export examples against the real app", async () => {
  const expected = SALES.map((d) => d._id.toHexString());

  test("/status reports the rows without a date (undated: true)", async () => {
    const res = await fetch(`${env.url}/api/v1/external/fabric/status`, { headers: { Authorization: `Bearer ${fabricToken}` } });
    const body = await res.json();
    assert.equal(body.datasets.sales.undated, true);
  });

  test("Node.js export example: the full history (more than 92 days, undated rows too), every row once", async () => {
    const rows = await runNode(fabricExample(env.url, "js"), "exportAllRows", { FABRIC_API_KEY: fabricToken });
    assertAll(rows, expected, "Fabric Node.js export");
  });

  test("Python export example (requests): the full history, every row once", { skip: !PYTHON && "Python with requests is not installed" }, async () => {
    assertAll(await runPython(fabricExample(env.url, "python"), "export_all_rows", { FABRIC_API_KEY: fabricToken }), expected, "Fabric Python export");
  });
});
