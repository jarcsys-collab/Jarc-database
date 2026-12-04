// Members-only workspaces in the REAL app in a headless browser (owner decision C, EM plan 53 §10): a workspace that an employee
// could see under shared access is listed (a RESTART of the test server on the same data and sessions). Past visibility can't be
// undone, but every FUTURE access must be refused:
//   - the tab that has the board open: the live stream reconnects to the new instance and receives nothing of it; its next
//     request is answered 404
//   - a reload / the board link: "could not be found", the copy saved in this browser (IndexedDB BoardCache) is never shown and is
//     deleted; the sidebar and Command Center don't list it
// Test Entra server, fake MongoDB, synthetic data only. Skipped without Chrome or Edge.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, freePort, waitForServer, sleep } = require("./support/headless-browser");

const BROWSER = findBrowser();
const VIEW = { width: 1440, height: 900 };
const OWNER = "0e7e7e7e-0000-4000-8000-0000000000d1", ANA = "0e7e7e7e-0000-4000-8000-0000000000d2";
const COLUMNS = [{ key: "serial", label: "Name", type: "text", required: true }];

function tools(b, base) {
  const t = {
    signIn: (oid, name) => b.evaluate(`(async () => { const s = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=${oid}&name=${encodeURIComponent(name)}&email=${oid}@example.invalid&admin=0&nonce=" + encodeURIComponent(s.nonce))).json(); return (await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) })).status; })()`),
    api: (method, url, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch(${JSON.stringify(url)}, { method: ${JSON.stringify(method)}, headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }, ${body ? `body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); return JSON.stringify({ status: r.status, body: await r.json().catch(() => null) }); })()`).then(JSON.parse),
    wait: (expr, ms = 15000) => b.waitFor(expr, ms),
    async open(p) { await b.open(`${base}${p}`, VIEW); assert.ok(await t.wait("!!document.querySelector('.app-shell')", 20000), `app at ${p}`); },
    loaded: (name) => t.wait(`document.querySelector(".board-head h1")?.textContent === ${JSON.stringify(name)} && !!document.querySelector("tr[data-record-context]") && !document.querySelector('.skeleton-region[aria-busy="true"]')`),
    text: () => b.evaluate("document.body.textContent"),
    snapshot: (boardId) => b.evaluate(`(async () => { const dbs = await indexedDB.databases(); if (!dbs.some((d) => d.name === "jarc-board-cache")) return "null"; return await new Promise((resolve) => { const req = indexedDB.open("jarc-board-cache"); req.onsuccess = () => { const db = req.result; if (!db.objectStoreNames.contains("snapshots")) { db.close(); resolve("null"); return; } const g = db.transaction("snapshots").objectStore("snapshots").getAll(); g.onsuccess = () => { db.close(); resolve(JSON.stringify(g.result.find((s) => s.boardId === ${JSON.stringify(boardId)}) || null)); }; }; req.onerror = () => resolve("null"); }); })()`).then(JSON.parse),
    async waitSnapshot(boardId, present = true, ms = 10000) { const end = Date.now() + ms; while (Date.now() < end) { if (Boolean(await t.snapshot(boardId)) === present) return true; await sleep(200); } return false; },
    async probe() { await b.send("Page.addScriptToEvaluateOnNewDocument", { source: `window.__sawCopy = false; new MutationObserver(() => { if (document.body && document.body.textContent.includes("Confidential MO row")) window.__sawCopy = true; }).observe(document, { childList: true, subtree: true, characterData: true });` }); }
  };
  return t;
}

describe("Members-only listing seen from an employee's browser (shared access, restart)", { skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let srv, port, server, b, o, t, owner, ws, board, openBoard;
  before(async () => {
    port = await freePort(); srv = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port), "shared"], { stdio: "ignore", env: { ...process.env } });
    await waitForServer(srv, { child: server });
    o = await launch(BROWSER); owner = tools(o, srv);
    b = await launch(BROWSER); t = tools(b, srv);
    await o.open(`${srv}/api/v1/health`, VIEW); await b.open(`${srv}/api/v1/health`, VIEW);
    assert.equal(await owner.signIn(OWNER, "Olga Owner"), 201);
    assert.equal(await t.signIn(ANA, "Ana Employee"), 201);
    ws = (await owner.api("POST", "/api/v1/workspaces", { name: "MOB Restricted" })).body.workspace.id;
    board = (await owner.api("POST", `/api/v1/workspaces/${ws}/boards`, { name: "MOB Board", columns: COLUMNS })).body.board;
    assert.equal((await owner.api("POST", `/api/v1/boards/${board.id}/records/batch`, { records: [{ values: { serial: "Confidential MO row" } }] })).status, 201);
    const openWs = (await owner.api("POST", "/api/v1/workspaces", { name: "MOB Open" })).body.workspace.id;
    openBoard = (await owner.api("POST", `/api/v1/workspaces/${openWs}/boards`, { name: "MOB Open Board", columns: COLUMNS })).body.board;
    await owner.api("POST", `/api/v1/boards/${openBoard.id}/records/batch`, { records: [{ values: { serial: "Open row" } }] });
    await t.probe();
  });
  after(async () => { await b?.close(); await o?.close(); server?.kill(); });

  test("before listing: shared access shows the board and saves a copy in the browser (today)", async () => {
    await t.open(`/boards/${board.id}`);
    assert.ok(await t.loaded("MOB Board"));
    assert.ok(await t.waitSnapshot(board.id, true), "saved while visible");
  });

  test("after listing: the open tab gets nothing new, its next request is 404; a reload shows 'not found', never the copy, which is deleted", async () => {
    const streams = async () => (await fetch(`${srv}/__test/stats`).then((r) => r.json())).log.filter((l) => l === "GET /events").length;
    const before = await streams();
    const restart = await fetch(`${srv}/__test/members-only`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ workspaceIds: [ws] }) }).then((r) => r.json());
    assert.deepEqual(restart, { ok: true, enforcement: "MO1" }, "the new instance passed its self-check");
    // The existing tab: its live stream was ended by the restart and reconnects to the new instance.
    await sleep(4000);
    assert.ok(await streams() > before, "the tab reconnected its live stream to the new instance");
    assert.equal((await owner.api("POST", `/api/v1/boards/${board.id}/records`, { values: { serial: "After listing row" } })).status, 201);
    await sleep(3000);
    assert.ok(!(await t.text()).includes("After listing row"), "no live update of the listed workspace reaches the tab");
    assert.equal((await t.api("GET", `/api/v1/boards/${board.id}`)).status, 404, "next request: denied");
    assert.equal((await t.api("GET", `/api/v1/boards/${board.id}/records?limit=50`)).status, 404);
    // Reload / link: never the saved copy; it's deleted.
    await t.open(`/boards/${board.id}`);
    assert.ok(await t.wait(`document.querySelector(".board-link-problem h2")?.textContent === "This board could not be found."`));
    assert.equal(await b.evaluate("window.__sawCopy"), false, "the saved copy was never shown");
    assert.ok(await t.waitSnapshot(board.id, false), "its saved copy is deleted");
    // Sidebar, Command Center and search: nothing of it; the unlisted workspace is unchanged.
    await t.open(`/boards/${openBoard.id}`);
    assert.ok(await t.loaded("MOB Open Board"));
    const page = await t.text();
    assert.ok(!page.includes("MOB Restricted") && !page.includes("MOB Board ") && !page.includes("Confidential MO row"));
    const cc = await t.api("GET", `/api/v1/search/global?q=${encodeURIComponent("MOB")}`);
    assert.ok(!JSON.stringify(cc.body).includes(board.id) && !JSON.stringify(cc.body).includes(ws));
    assert.equal((await t.api("GET", `/api/v1/search?q=${encodeURIComponent("Confidential")}`)).body.items.length, 0);
    assert.equal((await owner.api("GET", `/api/v1/boards/${board.id}`)).status, 200, "its member (the creator) keeps it");
  });
});
