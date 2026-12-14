// P12: the documented complete-read examples, run exactly as the pages show them, against the REAL app (createApp, as in
// tests/fabric-integration.test.js): JARC on its fake MongoDB, Entra test keys, real API tokens, Fabric on the in-memory stand-in
// (tests/support/fabric-fake.js). Synthetic data only. Checked: the board export Node.js example over a board with more than 500
// records (also with a 1 ms time limit, so it must continue from cursors), the Fabric export Node.js example over a sales dataset
// spanning about two years (many 92-day partitions) plus rows without a date, and the Python examples of both when Python with
// requests is installed (skipped otherwise). Every result: the expected number of records, no duplicates.
// P12 docs (export first): the PRIMARY examples (the first ones the pages and Connect an application show) are the export
// scripts; the Node.js and Python ones also run as real scripts (a child process, exactly as copied), exit 0 with the records
// as JSON on stdout, and against a server whose stream is cut off before the final {"type":"end","complete":true} line they
// exit NON-ZERO after a bounded number of attempts, never with a partial result.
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

let issuer, people, env, boardToken, fabricToken, boardId, side, sideServer, cutter;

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
const PYTHON = (() => { const r = spawnSync("python", ["-c", "import requests"], { encoding: "utf8" }); return r.status === 0 ? "python" : null; })();
const SH = spawnSync("sh", ["-c", "exit 0"]).status === 0;
// Runs an example as a script, exactly as copied (its own "As a script" part): { status, out, err }. Asynchronous on purpose:
// the app under test runs in THIS process, so a synchronous child would stop it from answering.
const SCRIPTS = fs.mkdtempSync(path.join(os.tmpdir(), "jarc-doc-examples-"));
let scriptCount = 0;
function runScript(command, extension, code, envVars) {
  const file = path.join(SCRIPTS, `example-${(scriptCount += 1)}${extension}`);
  fs.writeFileSync(file, code);
  return new Promise((resolve, reject) => {
    const child = spawn(command, [file], { cwd: SCRIPTS, env: { ...process.env, ...envVars } });
    let out = "", err = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${command} timed out: ${err}`)); }, 120000);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("close", (status) => { clearTimeout(timer); resolve({ status, out, err }); });
  });
}
// A successful script run: exit code 0, the records (JSON) on stdout, COMPLETE on stderr.
async function scriptRecords(command, extension, code, envVars) {
  const r = await runScript(command, extension, code, envVars);
  assert.equal(r.status, 0, `${command} exited ${r.status}: ${r.err}`);
  assert.match(r.err, /COMPLETE: \d+ /);
  return JSON.parse(r.out);
}
const runPython = (code, envVars) => scriptRecords(PYTHON, ".py", code, envVars);

// A server whose export responses are always cut off: a start line, records, a checkpoint (always the same position) and half a
// line, never an end line. requests: how many export requests it answered.
function truncatingServer() {
  const app = express(), state = { requests: 0 };
  const cut = (lines) => (req, res) => {
    state.requests += 1;
    res.status(200).set("Content-Type", "application/x-ndjson");
    res.write(lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
    res.end('{"type":"record","record":{"id":"cut-o');
  };
  const rec = (id) => ({ type: "record", record: { id, values: {} } });
  app.get("/api/v1/external/boards/:boardId/records/export", cut([{ type: "start", boardId: "BOARD", complete: false }, rec("r1"), rec("r2"), { type: "checkpoint", cursor: "k1", count: 2 }, rec("r3")]));
  app.get("/api/v1/external/fabric/sales/export", cut([{ type: "start", dataset: "sales", fullHistory: true, complete: false }, rec("f1"), rec("f2"), { type: "checkpoint", resumeFrom: "2024-01-01", cursor: "k1", count: 2 }, rec("f3")]));
  return new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve({ state, url: `http://127.0.0.1:${s.address().port}`, close: () => new Promise((r) => s.close(r)) })); });
}
// A cut-off stream must end in a failure: a non-zero exit code, FAILED and "no end line" on stderr, no records on stdout, and a
// bounded number of attempts (the first, one more after the checkpoint, then at most two retries without progress).
async function assertFailsWithoutEndLine(command, extension, code, envVars, cutter) {
  const before = cutter.state.requests;
  const r = await runScript(command, extension, code, envVars);
  assert.notEqual(r.status, 0, `${command} must exit non-zero without the final complete line (stderr: ${r.err})`);
  assert.match(r.err, /FAILED: .*incomplete \(no end line\)/);
  assert.equal(r.out.trim(), "", "nothing on stdout: no partial result is ever passed on");
  const attempts = cutter.state.requests - before;
  assert.ok(attempts >= 2 && attempts <= 4, `bounded retries from the last checkpoint (${attempts} requests)`);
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
  cutter = await truncatingServer();
});
after(async () => { await cutter.close(); await new Promise((r) => sideServer.close(r)); await env.close(); });

describe("The primary examples are the export ones", () => {
  test("Developer → Documentation: the export section and examples come before the paged ones, which are labelled Advanced", () => {
    const sandbox = { window: {} };
    vm.runInNewContext(fs.readFileSync(path.join(ASSETS, "ApiTokenDocs.js"), "utf8"), sandbox);
    const html = sandbox.window.ApiTokenDocs.html(esc, "https://jarc.example.test");
    const at = (s) => { const i = html.indexOf(s); assert.ok(i >= 0, s); return i; };
    assert.ok(at("<h3>Reading all records (primary)</h3>") < at("<h3>Advanced: page through /records (Pagination)</h3>"));
    assert.ok(at("Reading all records (primary)") < html.search(/<h3>[^<]*Advanced/), "the primary section before any Advanced section");
    // No paged /records address is shown before the export (single-record /records/RECORD_ID addresses aren't paged).
    const firstPaged = html.search(/\/boards\/[^\s"<]*\/records(?![\w/])/), firstExport = html.search(/\/boards\/[^\s"<]*\/records\/export/);
    assert.ok(firstExport >= 0 && firstExport < firstPaged, "the export address comes before any paged /records address");
    assert.ok(at("GET /boards/:boardId/records/export</code>: there is no single request") > 0, "One key for several boards: the export address");
    assert.ok(at('id="apitok-example-curl-export"') < at("<h3>Advanced: page through /records"));
    assert.ok(at("<h4>Primary: Node.js 18+") < at("<h4>Primary: Python") && at("<h4>Primary: Python") < at("<h4>Primary: Power BI") && at("<h4>Primary: Power BI") < at("<h4>Advanced: JavaScript fetch"));
    for (const h of ["Power Automate", "n8n", "Google Apps Script", "Postman"]) assert.match(html, new RegExp(`<h4>Advanced: ${h}`), h);
    // cURL only detects an incomplete export (it doesn't continue): labelled Quick check, never Primary.
    assert.match(html, /<span>Quick check with cURL[^<]*<\/span><button[^>]*data-example="curl-export"/);
    assert.doesNotMatch(html, /Primary[^<]*cURL|cURL[^<]*Primary/);
    // Power Automate and n8n say how their retries relate to a 60-second Retry-After.
    assert.match(html, /can(&#39;|')t be set to read <code>Retry-After<\/code>/);
    assert.match(html, /Wait node \(Resume: After Time Interval, 60 seconds\)/);
    // The export section separates total data from the limits, with the server's own numbers.
    const { PAGE, RATE } = require("../src/routes/external-api");
    const { EXPORT_DEFAULTS } = require("../src/routes/board-export");
    const limits = html.slice(at("<h4>Total data and limits</h4>"), at("<h3>Example request and response</h3>"));
    assert.ok(limits.includes(`${PAGE.defaultLimit} records by default, at most ${PAGE.maxLimit}`));
    assert.ok(limits.includes(`${RATE.perWindow} requests a minute per key`) && RATE.windowMs === 60000);
    assert.equal(EXPORT_DEFAULTS.perCaller, 1); assert.ok(limits.includes("One export at a time per key") && limits.includes("429 EXPORT_IN_PROGRESS"));
    assert.ok(limits.includes(`at most ${EXPORT_DEFAULTS.maxMs / 60000} minutes`) && limits.includes(esc('"complete":false,"reason":"time_limit"')));
    // Nothing paged or windowed is called all data / complete history.
    assert.doesNotMatch(html, /reads <strong>all<\/strong> of a board's records and checks|Every example reads <strong>all<\/strong>/);
  });

  test("Fabric documentation: the export section, limits and examples come first; window examples are Advanced", () => {
    const s = { window: {} };
    vm.runInNewContext(fs.readFileSync(path.join(ASSETS, "FabricApiDocs.js"), "utf8") + "\nwindow.FabricApiDocs = FabricApiDocs;", s);
    const html = s.window.FabricApiDocs.html(esc, "https://jarc.example.test");
    const at = (s) => { const i = html.indexOf(s); assert.ok(i >= 0, s); return i; };
    assert.ok(at('id="fabric-api-example-python"') < at('id="fabric-api-example-automate"') && at('id="fabric-api-example-js"') < at('id="fabric-api-example-automate"'));
    assert.ok(at("<h3>Complete export (primary)</h3>") < at("<h3>Total data and limits</h3>"));
    // The primary material comes before the Advanced paging (and the /records response shapes); then the rate limits.
    assert.ok(at("<h3>Total data and limits</h3>") < at("<h3>Responses</h3>") && at("<h3>Responses</h3>") < at("<h3>Identifiers and paging (Advanced") && at("<h3>Identifiers and paging (Advanced") < at("<h3>Rate limits</h3>"));
    assert.ok(at("<h3>Complete export (primary)</h3>") < html.search(/<h3>[^<]*Advanced/), "Complete export (primary) before any Advanced section");
    assert.ok(at("https://jarc.example.test/api/v1/external/fabric/sales/export") < html.search(/\/(\{dataset\}|sales|inventory|customerLedger)\/records/), "Getting started shows the export first");
    const { LIMITS } = require("../src/fabric/validation");
    const { FABRIC_RATE } = require("../src/routes/external-fabric");
    const { FABRIC_EXPORT_CAPS } = require("../src/fabric/export");
    const { EXPORT_DEFAULTS } = require("../src/routes/board-export");
    const limits = html.slice(at("<h3>Total data and limits</h3>"), at("<h3>Rate limits</h3>"));
    assert.ok(limits.includes(`${LIMITS.recordPageDefault} rows by default, at most ${LIMITS.recordPageMax}`) && limits.includes(`at most ${LIMITS.maxDays} days per request`));
    assert.ok(limits.includes(`${FABRIC_RATE.perWindow} requests per minute per key`));
    assert.equal(FABRIC_EXPORT_CAPS.perCaller, 1); assert.ok(limits.includes(`at most ${FABRIC_EXPORT_CAPS.global} at once on the server`));
    assert.ok(limits.includes(`at most ${EXPORT_DEFAULTS.maxMs / 60000} minutes`) && limits.includes("future-dated rows included") && limits.includes("rows without a date"));
    for (const id of ["automate", "n8n", "apps"]) assert.match(html, new RegExp(`<span>Advanced: [^<]*</span><button[^>]*data-example="${id}"`), id);
    for (const id of ["python", "js", "m"]) assert.match(html, new RegExp(`<span>Primary: [^<]*</span><button[^>]*data-example="${id}"`), id);
    assert.match(html, /<span>Quick check with curl[^<]*<\/span><button[^>]*data-example="curl"/);
    assert.ok(at('id="fabric-api-example-m"') < at('id="fabric-api-example-curl"'), "the quick check comes after the Primary examples");
    assert.match(html, /Wait node \(Resume: After Time Interval, 60 seconds\)/);
    // The end-line-only export error codes are documented, with the status the code gives them.
    for (const [status, code] of [["500", "EXPORT_POSITION_TOO_LONG"], ["501", "FABRIC_UNDATED_UNSUPPORTED"]]) {
      assert.ok(s.window.FabricApiDocs.ERRORS.some(([st, codes, meaning]) => st === status && codes.includes(code) && /end line only/i.test(meaning)), code);
      assert.match(fs.readFileSync(path.join(__dirname, "..", "src", "fabric", "export.js"), "utf8"), new RegExp(`new ApiError\\(${status}, "${code}"`));
    }
  });
});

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

  test("Python export example (requests), run as a script: every record, also continued; exit code 0", { skip: !PYTHON && "Python with requests is not installed" }, async () => {
    assertAll(await runPython(boardExamples(env.url, boardId).python, { JARC_API_TOKEN: boardToken }), expected, "Python export");
    assertAll(await runPython(boardExamples(side.url, boardId).python, { JARC_API_TOKEN: boardToken }), expected, "Python export, continued");
  });

  test("Node.js export example, run as a script (node file.js): every record on stdout, exit code 0", async () => {
    const records = await scriptRecords(process.execPath, ".js", boardExamples(side.url, boardId).jsExport, { JARC_API_TOKEN: boardToken });
    assertAll(records, expected, "Node.js export script, continued");
  });

  test("Node.js export example: a stream cut off before the end line is a FAILURE (thrown in-process, exit code 1 as a script)", async () => {
    await assert.rejects(runNode(boardExamples(cutter.url, boardId).jsExport, "exportAllRecords", { JARC_API_TOKEN: "placeholder-not-a-key" }), /Export incomplete \(no end line\)/);
    await assertFailsWithoutEndLine(process.execPath, ".js", boardExamples(cutter.url, boardId).jsExport, { JARC_API_TOKEN: "placeholder-not-a-key" }, cutter);
  });

  test("Python export example: a stream cut off before the end line exits non-zero", { skip: !PYTHON && "Python with requests is not installed" }, async () => {
    await assertFailsWithoutEndLine(PYTHON, ".py", boardExamples(cutter.url, boardId).python, { JARC_API_TOKEN: "placeholder-not-a-key" }, cutter);
  });

  test("the cURL export example's check fails without the final complete line", { skip: !SH && "no POSIX shell (sh) installed" }, () => {
    const check = boardExamples(env.url, boardId).curlExport.split("\n").filter((l) => /^tail|^\s+\|\|/.test(l)).join("\n");
    assert.match(check, /grep -q/);
    const run = (lines) => { fs.writeFileSync(path.join(SCRIPTS, "board.ndjson"), lines); return spawnSync("sh", ["-c", check], { cwd: SCRIPTS, encoding: "utf8" }); };
    assert.equal(run(`${JSON.stringify({ type: "start" })}\n${JSON.stringify({ type: "end", complete: true, count: 0 })}\n`).status, 0, "complete");
    assert.notEqual(run(`${JSON.stringify({ type: "start" })}\n${JSON.stringify({ type: "record", record: { id: "x" } })}\n`).status, 0, "no end line");
    assert.notEqual(run(`${JSON.stringify({ type: "end", complete: false, reason: "time_limit", cursor: "k" })}\n`).status, 0, "complete:false");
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

  test("Python export example (requests), run as a script: the full history, every row once; exit code 0", { skip: !PYTHON && "Python with requests is not installed" }, async () => {
    assertAll(await runPython(fabricExample(env.url, "python"), { FABRIC_API_KEY: fabricToken }), expected, "Fabric Python export");
  });

  test("Node.js export example: a stream cut off before the end line is a FAILURE (thrown in-process, exit code 1 as a script)", async () => {
    await assert.rejects(runNode(fabricExample(cutter.url, "js"), "exportAllRows", { FABRIC_API_KEY: "placeholder-not-a-key" }), /Fabric export incomplete \(no end line\)/);
    await assertFailsWithoutEndLine(process.execPath, ".js", fabricExample(cutter.url, "js"), { FABRIC_API_KEY: "placeholder-not-a-key" }, cutter);
  });

  test("Python export example: a stream cut off before the end line exits non-zero", { skip: !PYTHON && "Python with requests is not installed" }, async () => {
    await assertFailsWithoutEndLine(PYTHON, ".py", fabricExample(cutter.url, "python"), { FABRIC_API_KEY: "placeholder-not-a-key" }, cutter);
  });
});
