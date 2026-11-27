// G4 — a REAL server restart with the board open in a headless browser (Chrome/Edge), on the local test MongoDB (loopback
// only; a throwaway database dropped at the end; synthetic data). The app runs as a child process
// (tests/support/conversion-restart-server.js: Entra sign-in in test mode, sessions in MongoDB, the conversion engine on with
// its worker). A conversion of a 3,000-record column is started from the dialog; the server process is KILLED mid-apply and
// started again on the same port and database. The open page must recover by itself: its status polling resumes, progress
// continues, the job finishes on the new process (lease taken over), no cell is applied twice (one backup per changed cell),
// the final values are correct and Undo is offered.
// Skipped without Chrome/Edge or without the local test instance. One browser at a time. Never reads server/.env.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto"), fs = require("fs"), net = require("net"), path = require("path");
const { spawn } = require("child_process");
const { MongoClient, ObjectId } = require("mongodb");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");

const BROWSER = findBrowser();
const ENV_FILE = path.resolve(__dirname, "..", "..", ".env.migration-test");
const URI = fs.existsSync(ENV_FILE) ? (/^\s*JARC_MIGRATION_TEST_MONGODB_URI\s*=\s*(\S+)/m.exec(fs.readFileSync(ENV_FILE, "utf8")) || [])[1] : null;
const portOpen = () => new Promise((resolve) => { const s = net.connect({ host: "127.0.0.1", port: 27027 }); s.once("connect", () => { s.end(); resolve(true); }); s.once("error", () => resolve(false)); setTimeout(() => { s.destroy(); resolve(false); }, 1000); });
// The test user may not dropDatabase: drop every collection (an empty database disappears).
const dropAll = async (client, name) => { if (!client) return; const d = client.db(name); for (const x of await d.listCollections({}, { nameOnly: true }).toArray().catch(() => [])) await d.collection(x.name).drop().catch(() => {}); };
const OID = "0a0a0a0a-0000-4000-8000-00000000c4b2";
const RECORDS = 3000;

describe("G4 conversion survives a real server restart with the page open", async () => {
  const mongo = URI && await portOpen();
  if (!BROWSER || !mongo) { test(!BROWSER ? "no Chrome or Edge installed" : "local test instance not running", { skip: true }, () => {}); return; }
  const dbName = `jarc_migration_test_rst${crypto.randomBytes(5).toString("hex")}`;
  let server = null, b = null, client = null, port, base, board;
  const startServer = async () => {
    server = spawn(process.execPath, [path.join(__dirname, "support", "conversion-restart-server.js"), String(port), dbName], { stdio: "ignore" });
    await waitForServer(base, { child: server });
  };
  const signIn = () => b.evaluate(`(async () => {
    const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json();
    const { token } = await (await fetch("/__test/id-token?oid=${OID}&name=Ana%20Reyes&email=ana@example.invalid&admin=1&nonce=" + start.nonce)).json();
    await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) });
  })()`);
  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); return { status: r.status, body: await r.json() }; })()`);
  const click = (sel) => b.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.scrollIntoView({ block: "center", inline: "center" }); el.click(); return true; })()`);
  const text = (sel) => b.evaluate(`document.querySelector(${JSON.stringify(sel)})?.textContent.trim() ?? null`);
  const jobDoc = () => client.db(dbName).collection("columnConversionJobs").findOne({ boardId: new ObjectId(board.id) }, { sort: { createdAt: -1 } });

  before(async () => {
    do { port = await freePort(); } while ([4527, 9361, 9362, 9339].includes(port));
    base = `http://localhost:${port}`;
    client = new MongoClient(URI, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    await startServer();
    b = await launch(BROWSER);
    await b.open(`${base}/api/v1/health`, { width: 1440 }); await signIn();
    const ws = (await api("POST", "/workspaces", { name: "Warehouse (synthetic)" })).body.workspace;
    board = (await api("POST", `/workspaces/${ws.id}/boards`, { name: "Stock", columns: [{ key: "serial", label: "Item", type: "text", required: true }, { key: "kind", label: "Kind", type: "dropdown", options: ["a", "b", "c"] }] })).body.board;
    for (let i = 0; i < RECORDS; i += 100) assert.equal((await api("POST", `/boards/${board.id}/records/batch`, { records: Array.from({ length: 100 }, (_, k) => ({ values: { serial: `Item ${i + k + 1}`, kind: ["a", "b", "c"][(i + k) % 3] } })) })).status, 201);
  });
  after(async () => { await b?.close(); server?.kill(); await dropAll(client, dbName); await client?.close(); });

  test("kill the server mid-apply, start it again: the page's progress resumes, the job finishes once, Undo is offered", async () => {
    await b.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    await b.open(`${base}/`, { width: 1440, height: 900 });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 20000), "app shown");
    await b.evaluate("[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes('Stock'))?.click()");
    if (!await b.waitFor("!!document.querySelector('th [data-action=\"column-menu\"][data-key=\"kind\"]')", 30000)) assert.fail(`board table not loaded: ${await b.evaluate("(document.querySelector('#sidebar')?.innerText || '').slice(0, 300) + ' | ' + (document.querySelector('main')?.innerText || document.body.innerText).slice(0, 400)")}`);
    await sleep(300);
    // Start from the dialog, like a person would.
    // Dropdown → Dropdown (several values): every cell is rewritten ("a" → ["a"]), so every batch writes.
    assert.ok(await click('th [data-action="column-menu"][data-key="kind"]'), "column menu");
    assert.ok(await b.waitFor(`!!document.querySelector('.column-menu-popover [data-action="toggle-column-multiple"]')`, 5000), "Allow several values");
    await click('.column-menu-popover [data-action="toggle-column-multiple"]');
    assert.ok(await b.waitFor("!!document.querySelector('.conversion-dialog [data-action=\"conversion-start\"]')", 15000), "preview dialog with Start");
    await click('.conversion-dialog [data-action="conversion-start"]');
    assert.ok(await b.waitFor("!!document.getElementById('conversion-status')", 8000), "progress bar");
    // Wait until it is really applying (several batches written), then kill the process.
    let mid = null;
    const seen = [];
    for (let i = 0; i < 400; i += 1) { mid = await jobDoc(); seen.push(`${mid?.state}:${mid?.counts?.scanned}`); if (mid?.state === "applying" && mid.counts.scanned >= 300) break; await sleep(50); }
    assert.equal(mid.state, "applying", `states seen: ${[...new Set(seen)].join(" ")}`);
    const percentBefore = Number(await b.evaluate("document.querySelector('#conversion-status [role=progressbar]')?.getAttribute('aria-valuenow') ?? -1"));
    server.kill("SIGKILL");
    await new Promise((r) => server.once("exit", r));
    const atKill = await jobDoc();
    assert.ok(atKill.counts.scanned < RECORDS, "killed before the end");
    await sleep(2500); // the page polls a dead server meanwhile
    assert.ok(await b.evaluate("!!document.getElementById('conversion-status')"), "the bar stays while the server is down");
    await startServer();
    // The new process takes the job over (after the 4 s lease) and finishes; the page follows by itself.
    let end = null;
    for (let i = 0; i < 600; i += 1) { end = await jobDoc(); if (!end.active) break; await sleep(200); }
    assert.equal(end.state, "done", JSON.stringify({ state: end.state, lastError: end.lastError }));
    assert.ok(end.counts.takeovers >= 1, "taken over by the restarted process");
    assert.ok(await b.waitFor(`[...document.querySelectorAll('.toast')].some((t) => t.textContent.includes("is now"))`, 30000), "the open page saw it finish (polling resumed)");
    assert.ok(await b.waitFor("!document.getElementById('conversion-status')", 10000), "bar gone");
    assert.ok(percentBefore >= 0, "progress was shown before the restart");
    // Exactly once: one backup per changed cell; every value converted.
    const db = client.db(dbName);
    assert.equal(end.counts.changed, RECORDS);
    assert.equal(await db.collection("columnConversionBackups").countDocuments({ jobId: end._id }), RECORDS, "no cell applied twice");
    const wrong = await db.collection("records").countDocuments({ boardId: new ObjectId(board.id), "values.kind": { $not: { $type: "array" } } });
    assert.equal(wrong, 0, "every value converted (a list now)");
    const r100 = await db.collection("records").findOne({ boardId: new ObjectId(board.id), "values.serial": "Item 100" });
    assert.deepEqual(r100.values.kind, ["a"]);
    assert.equal(await db.collection("records").countDocuments({ boardId: new ObjectId(board.id), "values.kind": { $size: 1 }, "values.kind.0": { $type: "string" } }), RECORDS, "one string per cell: never double-wrapped");
    const status = (await api("GET", `/boards/${board.id}/conversions/${end._id.toHexString()}`)).body.conversion;
    assert.equal(status.undoAvailable, true, "Undo available");
    assert.ok(await b.evaluate(`!!document.querySelector('.toast[data-kind="conversion-done"] button')`), "Undo offered in the page");
    assert.equal(await text('.toast[data-kind="conversion-done"] button'), "Undo");
  });
});
