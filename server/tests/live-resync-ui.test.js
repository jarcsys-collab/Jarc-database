// D5 (owner, plan 56 §14): the live-update caps fall back to a RESYNC, and the real app must resynchronise safely:
// no automatic page reload, no lost unsaved edit (open cell editor, open record form, save in flight), no duplicated change or row.
//
//   Server side (tested in live-release-evidence c1/c2): the 5,000 held-events cap sends "resync" ("Too many changes arrived while
//   catching up."); the 1 MiB unsent-output cap DROPS the stream, the browser reconnects with its last event ID and, more than
//   1,000 entries having been missed, the server answers "resync". Both reach the same browser handler
//   (LiveUpdates.js "resync" → AppController.resync(): refetch of the loaded boards in place).
//
//   Test 1 drives the REAL server path end to end (offline, 1,001 changes, reconnect → server "resync").
//   Tests 2–3 deliver the held-events cap's resync message on the page's own EventSource (the same listener the server reaches).
//
// Real app in a headless browser (Chrome/Edge), Entra test server, fake MongoDB, synthetic people and data. Skipped without a browser.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");

const BROWSER = findBrowser();
const OIDS = { ana: "0a0a0a0a-0000-4000-8000-0000000000a1", ben: "0b0b0b0b-0000-4000-8000-0000000000b2" };
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "notes", label: "Notes", type: "text" }];
// Installed before the app's scripts: records EventSources, resync messages received, board record-list fetches and record saves
// (optionally delaying saves to hold one "in flight").
const PROBE = `(() => {
  if (window.__probe) return; window.__probe = true;
  window.__sources = []; window.__resyncs = []; window.__listFetches = 0; window.__listLog = []; window.__patches = 0; window.__delayPatchMs = 0;
  const ES = window.EventSource;
  window.EventSource = class extends ES { constructor(u, o) { super(u, o); window.__sources.push(this); this.addEventListener("resync", (e) => { let r = null; try { r = JSON.parse(e.data).reason; } catch {} window.__resyncs.push(r); }); } };
  const f = window.fetch.bind(window);
  window.fetch = async (u, i) => { const s = String(u && u.url || u), m = (i && i.method) || "GET";
    if (m === "GET" && /\\/boards\\/[0-9a-f]{24}\\/records(\\?|$)/.test(s)) { window.__listFetches += 1; window.__listLog.push([Math.round(performance.now()), (s.match(/boards\\/([0-9a-f]{24})/) || [])[1]?.slice(-6), window.__resyncs.length, (new Error().stack || "").split("\\n").slice(2, 10).map((l) => l.trim().replace(/^at /, "").replace(/\\(?https?:[^)]*\\/assets\\/([A-Za-z]+)\\.js[^:)]*:(\\d+):\\d+\\)?/, "$1:$2")).join(" < ")]); }
    if (m === "PATCH" && /\\/records\\/[0-9a-f]{24}$/.test(s)) { window.__patches += 1; if (window.__delayPatchMs) await new Promise((r) => setTimeout(r, window.__delayPatchMs)); }
    return f(u, i); };
})();`;
const HELD_CAP_RESYNC = `window.__sources.at(-1).dispatchEvent(new MessageEvent("resync", { data: JSON.stringify({ reason: "Too many changes arrived while catching up." }) }))`;

describe("D5: live-update cap fallback (resync) in the real app", { skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, ana, ben, ws, board, bulk, bulkRows;
  const signIn = (b, who, name) => b.evaluate(`(async () => {
    const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json();
    const { token } = await (await fetch("/__test/id-token?oid=${OIDS[who]}&name=${encodeURIComponent(name)}&email=${who}@example.invalid&nonce=" + start.nonce)).json();
    await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) });
  })()`);
  const api = (b, method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }, body: ${body === undefined ? "undefined" : JSON.stringify(JSON.stringify(body))} }); return { status: r.status, body: await r.json().catch(() => null) }; })()`);
  const cellSel = (serial, key) => `tr:has([aria-label="Item: ${serial}"]) td[data-column-key="${key}"]`;
  const record = async (serial) => (await api(ana, "GET", `/boards/${board.id}/records?limit=200&q=${encodeURIComponent(serial)}`)).body.items.find((r) => r.values.serial === serial);
  const live = (b) => b.waitFor("document.querySelector('.save-state')?.dataset.state === 'live'", 10000);
  const openBoard = async (b) => {
    await b.send("Page.addScriptToEvaluateOnNewDocument", { source: PROBE });
    await b.open(`${base}/`, { width: 1280, height: 860 });
    await b.waitFor("!!document.querySelector('.app-shell')", 8000);
    await b.evaluate("[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes('Resync board'))?.click()");
    assert.ok(await b.waitFor("!!document.querySelector('.editable-table td.cell')", 8000), "board loaded");
    assert.ok(await live(b), "live updates connected");
    await b.evaluate("window.__noReload = true");
    assert.deepEqual(await b.evaluate("[typeof window.__resyncs, window.__sources?.length > 0]"), ["object", true], "probe installed and the live EventSource captured");
  };
  const notReloaded = (b) => b.evaluate("window.__noReload === true");
  // Rows of the open board by their Item label (one per rendered row): how many, and how many are duplicated.
  const rowStats = (b) => b.evaluate(`(() => { const rows = [...document.querySelectorAll(".editable-table tbody tr")].map((tr) => tr.querySelector('[aria-label^="Item: "]')?.getAttribute("aria-label")).filter(Boolean); return { rows: rows.length, duplicated: rows.length - new Set(rows).size }; })()`);
  const duplicateRowIds = async (b) => (await rowStats(b)).duplicated;
  const search = async (b, text) => { await b.evaluate(`(() => { const i = document.querySelector("#board-search"); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event("input", { bubbles: true })); })()`); await sleep(500); };
  const rowsFor = (b, serial) => b.evaluate(`document.querySelectorAll(${JSON.stringify(`.editable-table tr:has([aria-label="Item: ${serial}"])`)}).length`);

  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port), "shared"], { stdio: "ignore" });
    await waitForServer(base, { child: server });
    ana = await launch(BROWSER); ben = await launch(BROWSER);
    await ana.open(`${base}/api/v1/health`, { width: 1280 }); await signIn(ana, "ana", "Ana Reyes");
    await ben.open(`${base}/api/v1/health`, { width: 1280 }); await signIn(ben, "ben", "Ben Cruz");
    ws = (await api(ana, "POST", "/workspaces", { name: "Resync" })).body.workspace;
    board = (await api(ana, "POST", `/workspaces/${ws.id}/boards`, { name: "Resync board", columns: COLUMNS })).body.board;
    await api(ana, "POST", `/boards/${board.id}/records/batch`, { records: Array.from({ length: 30 }, (_, i) => ({ values: { serial: `R-${String(i).padStart(2, "0")}` } })) });
    // A second board Ben never opens: 1,001 records whose batch UPDATE writes 1,001 activity entries (batch create writes one).
    bulk = (await api(ana, "POST", `/workspaces/${ws.id}/boards`, { name: "Bulk board", columns: COLUMNS })).body.board;
    bulkRows = (await api(ana, "POST", `/boards/${bulk.id}/records/batch`, { records: Array.from({ length: 1001 }, (_, i) => ({ values: { serial: `BULK-${String(i).padStart(4, "0")}` } })) })).body.items;
    assert.equal(bulkRows.length, 1001);
  });
  after(async () => { await ana?.close(); await ben?.close(); server?.kill(); });

  test("REAL SERVER RESYNC (offline, 1,001 changes missed, reconnect): no reload; the open cell editor keeps its text and caret; the new rows arrive once; Ben's edit saves once", async () => {
    await openBoard(ben);
    await ben.evaluate(`document.querySelector(${JSON.stringify(cellSel("R-10", "notes") + " .cell-display")}).click()`); await sleep(150);
    await ben.evaluate("(() => { const i = document.querySelector('.cell-input'); i.value = 'Half-typed note'; i.setSelectionRange(4, 4); })()");
    const r10 = await record("R-10");
    await ben.send("Network.enable");
    await ben.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    try {
    await ben.evaluate("window.dispatchEvent(new Event('offline'))");
    assert.ok(await ben.waitFor("['offline', 'reconnecting'].includes(document.querySelector('.save-state').dataset.state)", 6000));
    // While Ben is offline: 1,001 changes on the other board (more than the 1,000 a replay may carry) and 2 new rows on his board.
    const upd = await api(ana, "PATCH", `/boards/${bulk.id}/records`, { items: bulkRows.map((r) => ({ id: r.id, expectedVersion: r.version, values: { notes: "bulk edit" } })) });
    assert.ok(upd.status < 300, `1,001 updates (${upd.status} ${JSON.stringify(upd.body).slice(0, 200)})`);
    for (const serial of ["NEW-1", "NEW-2"]) await api(ana, "POST", `/boards/${board.id}/records`, { values: { serial } });
    // Force the second resync trigger deterministically: a board check that fails while offline (the app's own revalidation event)
    // leaves needsResync set, so going live asks for a resync AGAIN right after the server's own one. Before the coalescing fix this
    // fetched the board twice, ~300 ms apart (the intermittent double fetch seen on df26a92).
    const attemptsBefore = await ben.evaluate("window.__listLog.length");
    await ben.evaluate(`window.dispatchEvent(new CustomEvent("jarc-board-revalidate", { detail: { boardId: ${JSON.stringify(board.id)} } }))`);
    assert.ok(await ben.waitFor(`window.__listLog.length > ${attemptsBefore}`, 3000), "the board check was attempted while offline (and failed)");
    const fetchesBefore = await ben.evaluate("window.__listFetches");
    await ben.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await ben.evaluate("window.dispatchEvent(new Event('online'))");
    assert.ok(await live(ben), "reconnected");
    const gotResync = await ben.waitFor("window.__resyncs.length >= 1", 15000);
    if (!gotResync) console.log(`[D5] diag: ${JSON.stringify(await ben.evaluate("({ resyncs: window.__resyncs, sources: window.__sources.length, urls: window.__sources.map((s) => s.url.split('/events')[1]), state: document.querySelector('.save-state')?.dataset.state })"))}`);
    assert.ok(gotResync, "the server answered the reconnect with resync (more than 1,000 missed)");
    assert.equal(await ben.evaluate("window.__resyncs[0]"), "Some changes couldn't be replayed.");
    await sleep(1500);
    assert.equal(await notReloaded(ben), true, "no page reload");
    assert.deepEqual(await ben.evaluate("[document.activeElement?.classList.contains('cell-input'), document.activeElement?.value, document.activeElement?.selectionStart]"), [true, "Half-typed note", 4], "editor, text and caret untouched");
    const refetches = (await ben.evaluate("window.__listFetches")) - fetchesBefore;
    console.log(`[D5] real resync: board record-list requests after the resync: ${refetches}; log [ms, query, resyncs seen]: ${JSON.stringify(await ben.evaluate("window.__listLog"))}`);
    // Ben finishes his edit: saved exactly once, on top of the refreshed data.
    await ben.key("Enter"); await sleep(1200);
    const after10 = await record("R-10");
    assert.deepEqual([after10.values.notes, after10.version], ["Half-typed note", r10.version + 1], "saved once (one version step)");
    assert.equal(await ben.evaluate("window.__patches"), 1, "one save request");
    assert.ok(await ben.waitFor(`document.querySelectorAll(${JSON.stringify('.editable-table tr:has([aria-label="Item: NEW-1"])')}).length === 1`, 8000), "a row added while offline is present once");
    assert.equal(await rowsFor(ben, "NEW-2"), 1);
    assert.deepEqual(await rowStats(ben), { rows: 32, duplicated: 0 }, "30 + 2 rows rendered, none duplicated");
    assert.equal(await duplicateRowIds(ben), 0, "no duplicate rows rendered");
    // Exactly ONE full fetch of Ben's board starts after the server's resync arrived, whatever the order of the races (the failed
    // check's retry may land before the resync — it is then not counted — or after it, when it covers the resync and the
    // later requests are skipped). Without the coalescing: two (the server resync + needsResync's).
    const boardKey = board.id.slice(-6);
    const afterResync = (await ben.evaluate("window.__listLog")).filter(([, b, resyncs]) => b === boardKey && resyncs >= 1);
    assert.equal(afterResync.length, 1, `one full fetch of the open board after the resync (${JSON.stringify(afterResync.map(([t]) => t))})`);
    assert.ok(refetches >= 1, "the loaded board was refetched");
    } finally { await ben.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }); await ben.evaluate("window.dispatchEvent(new Event('online'))").catch(() => {}); }
  });

  test("HELD-EVENTS CAP RESYNC with a SAVE IN FLIGHT: the refresh waits for the save; the save lands once; the cell keeps Ben's value; no reload", async () => {
    await openBoard(ben);
    const r11 = await record("R-11");
    await ben.evaluate("window.__delayPatchMs = 2000");
    await ben.evaluate(`document.querySelector(${JSON.stringify(cellSel("R-11", "notes") + " .cell-display")}).click()`); await sleep(150);
    await ben.evaluate("(() => { const i = document.querySelector('.cell-input'); i.value = 'Saved during resync'; })()");
    await ben.key("Enter"); await sleep(200);
    const fetchesBefore = await ben.evaluate("window.__listFetches");
    await ben.evaluate(HELD_CAP_RESYNC);
    await sleep(800);
    assert.equal((await ben.evaluate("window.__listFetches")) - fetchesBefore, 0, "no refetch while the save is in flight");
    await sleep(2500);
    const refetches = (await ben.evaluate("window.__listFetches")) - fetchesBefore;
    console.log(`[D5] held-cap resync with a save in flight: record-list requests after the save: ${refetches}`);
    assert.ok(refetches >= 1, "refetched after the save");
    const after11 = await record("R-11");
    assert.deepEqual([after11.values.notes, after11.version], ["Saved during resync", r11.version + 1], "saved once");
    assert.equal(await ben.evaluate("window.__patches"), 1, "one save request");
    assert.equal(await ben.evaluate(`document.querySelector(${JSON.stringify(cellSel("R-11", "notes") + " .cell-display")})?.textContent.trim()`), "Saved during resync");
    assert.equal(await notReloaded(ben), true);
    assert.equal(await duplicateRowIds(ben), 0);
    await ben.evaluate("window.__delayPatchMs = 0");
  });

  test("HELD-EVENTS CAP RESYNC with the RECORD FORM open and edited: the form stays open with Ben's text; no reload", async () => {
    await openBoard(ben);
    await ben.evaluate(`document.querySelector(${JSON.stringify(`tr:has([aria-label="Item: R-15"]) [data-action="edit"]`)}).click()`); await sleep(300);
    await ben.evaluate("(() => { const f = document.querySelector('form.record-drawer'); f.querySelector('[name=notes]').value = 'Typed in the form'; })()");
    const r15 = await record("R-15");
    await api(ana, "PATCH", `/records/${r15.id}`, { expectedVersion: r15.version, values: { serial: "R-15" } }); // a real change on the server too
    await ben.evaluate(HELD_CAP_RESYNC);
    await sleep(2000);
    assert.equal(await notReloaded(ben), true);
    assert.equal(await ben.evaluate("document.querySelector('form.record-drawer [name=notes]')?.value ?? null"), "Typed in the form", "form open, edit kept");
    assert.equal(await ben.evaluate("window.__patches"), 0, "nothing saved by itself");
    assert.equal(await duplicateRowIds(ben), 0);
  });
});
