// PE-1 / PE-2 in the REAL app, in a headless browser (Chrome/Edge), through the Entra test server (fake MongoDB, synthetic data).
//
// PE-1. Add column on a slow server: the browser stops waiting (its timeout, shortened here) while the server still adds the column.
//   - the server finished before the browser checked: the column is confirmed by reading the board and shown once ("added");
//   - the server finishes later: the dialog says the outcome is unknown (never "Nothing was changed"), the board is read again
//     before the dialog can be used again, and the server ends up with one column.
// PE-2. The network drops while a cell is saved: "Offline" is shown; once the network is back the app checks the server by itself,
//   comes back online and saves the change (with its version check) without any click.
// Skipped when no Chrome or Edge is installed (set JARC_TEST_BROWSER to use a specific one).
const { test, describe, before, after, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");

const BROWSER = findBrowser();
const OID = "0c0c0c0c-0000-4000-8000-0000000000c3";
const COLUMNS = [
  { key: "serial", label: "Item", type: "text", required: true },
  { key: "status", label: "Status", type: "status", options: ["New", "Doing", "Done"] },
  { key: "notes", label: "Notes", type: "text" }
];
const NOT_SAVED = /Nothing was changed|wasn't saved|was not saved/;

describe("PE-1 / PE-2: unconfirmed saves and automatic reconnect (real app, headless browser)", { skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b, ws;
  const signIn = () => b.evaluate(`(async () => {
    const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json();
    const { token } = await (await fetch("/__test/id-token?oid=${OID}&name=Pat%20Lee&email=pat.pe@example.invalid&nonce=" + start.nonce)).json();
    await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) });
  })()`);
  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); return { status: r.status, body: r.status === 204 ? null : await r.json() }; })()`);
  const click = (sel) => b.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.scrollIntoView({ block: "nearest", inline: "nearest" }); el.click(); return true; })()`);
  const cellSel = (serial, key) => `tr:has([aria-label="Item: ${serial}"]) td[data-column-key="${key}"]`;
  const pageText = () => b.evaluate("document.body.innerText");
  async function makeBoard(name) {
    const board = (await api("POST", `/workspaces/${ws.id}/boards`, { name, columns: COLUMNS })).body.board;
    await api("POST", `/boards/${board.id}/records/batch`, { records: Array.from({ length: 6 }, (_, i) => ({ values: { serial: `R-${i}`, status: "New" } })) });
    return board;
  }
  const openBoard = async (name) => {
    await b.open(`${base}/`, { width: 1440, height: 900 });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000), "app shown");
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes(${JSON.stringify(name)}))?.click()`);
    assert.ok(await b.waitFor("!!document.querySelector('.editable-table tbody tr td.cell')", 15000), "board loaded");
    await sleep(400);
  };
  // POST /boards/:id/columns reaches the server (after window.__release() when held), but its answer never reaches the app:
  // the app's own timeout (1.5 s here) aborts first. window.__serverDone turns true once the server answered.
  const slowColumns = ({ hold = false } = {}) => b.evaluate(`(() => {
    jarcStorage.adapter.timeoutMs = 1500;
    window.__serverDone = false; window.__held = false;
    let release; const gate = ${hold ? "new Promise((r) => { release = r; })" : "Promise.resolve()"}; window.__release = () => release && release();
    window.__realFetch = window.__realFetch || window.fetch;
    window.fetch = (u, i) => {
      const p = new URL(String(u), location.href).pathname;
      if (!window.__held && i?.method === "POST" && /\\/boards\\/[^/]+\\/columns$/.test(p)) {
        window.__held = true;
        const { signal, ...rest } = i;
        gate.then(() => window.__realFetch(u, rest)).then((r) => r.text()).then(() => { window.__serverDone = true; });
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
      }
      return window.__realFetch(u, i);
    };
  })()`);
  const restoreFetch = () => b.evaluate("if (window.__realFetch) window.fetch = window.__realFetch; jarcStorage.adapter.timeoutMs = 15000");
  const addCheckboxColumn = async () => {
    assert.ok(await click(".editable-table thead .add-column-button"), "+ button");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .column-picker .column-picker-option')", 5000), "picker open");
    await sleep(120);
    assert.ok(await click('.column-picker-option[data-type="checkbox"]'), "checkbox type chosen");
  };
  const checkboxColumns = async (boardId) => (await api("GET", `/boards/${boardId}`)).body.board.columns.filter((c) => c.type === "checkbox");
  const shownCheckboxHeaders = (ids) => b.evaluate(`${JSON.stringify(ids)}.map((k) => document.querySelectorAll('.editable-table thead th[data-column-key="' + k + '"]').length)`);

  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port), "shared"], { stdio: "ignore" });
    await waitForServer(base, { child: server });
    b = await launch(BROWSER);
    await b.open(`${base}/api/v1/health`, { width: 1440 }); await signIn();
    ws = (await api("POST", "/workspaces", { name: "PE" })).body.workspace;
  });
  after(async () => { await b?.close(); server?.kill(); });
  // After every test, passed or failed: the network is back and the page's fetch / held checks are restored, so one failure
  // can't make the next tests fail ("Failed to fetch"). Network emulation outlives a page load; the stubs don't, but are reset too.
  afterEach(async () => {
    if (!b) return;
    try { await b.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }); } catch { /* never enabled */ }
    try { await b.evaluate("(() => { window.__releasePings?.(); window.__release?.(); if (window.__realFetch) window.fetch = window.__realFetch; if (window.jarcStorage?.adapter) jarcStorage.adapter.timeoutMs = 15000; })()"); } catch { /* page gone */ }
  });

  test("PE-1 add column, the server finished: confirmed from the board, reported as added, shown once — never 'Nothing was changed'", async () => {
    const board = await makeBoard("PE slow add");
    await openBoard("PE slow add");
    await slowColumns();
    await addCheckboxColumn();
    assert.ok(await b.waitFor("window.__serverDone === true", 8000), "the server added it");
    assert.ok(await b.waitFor("!document.querySelector('.column-picker') || !!document.querySelector('#overlay-root .dialog-error')", 8000), "the attempt ended");
    await sleep(300);
    assert.doesNotMatch(await pageText(), NOT_SAVED);
    const cols = await checkboxColumns(board.id);
    assert.equal(cols.length, 1, "one column on the server");
    assert.equal(await b.evaluate("!!document.querySelector('#overlay-root .dialog-error')"), false, "no error: the column was confirmed");
    assert.deepEqual(await shownCheckboxHeaders(cols.map((c) => c.key)), [1], "shown once");
    await restoreFetch();
  });

  test("PE-1 add column, the server finishes later: 'couldn't confirm', the board is read again, one column in the end", async () => {
    const board = await makeBoard("PE late add");
    await openBoard("PE late add");
    await slowColumns({ hold: true });
    await addCheckboxColumn();
    assert.ok(await b.waitFor("/couldn't confirm/i.test(document.querySelector('#overlay-root .dialog-error')?.textContent || '')", 8000), "the outcome is reported as unknown");
    assert.doesNotMatch(await pageText(), NOT_SAVED);
    assert.ok(await b.waitFor("/read the board again|can't reach the server/i.test(document.querySelector('#overlay-root .dialog-error')?.textContent || '')", 8000), "the server was checked before anything else");
    await b.evaluate("window.__release()");
    assert.ok(await b.waitFor("window.__serverDone === true", 8000), "the server added it");
    const cols = await checkboxColumns(board.id);
    assert.equal(cols.length, 1, "one column on the server");
    await restoreFetch();
    await b.key("Escape"); await sleep(200);
    // The column the server added reaches the board (live update), once.
    assert.ok(await b.waitFor(`document.querySelectorAll('.editable-table thead th[data-column-key="${cols[0].key}"]').length === 1`, 8000), "shown once");
  });

  test("PE-2 the network drops while a cell saves: Offline, then back by itself and the change is saved — no click", async () => {
    const board = await makeBoard("PE offline");
    await openBoard("PE offline");
    await b.evaluate("StorageService.CHECK_DELAYS = [500, 1000, 2000]");
    await b.send("Network.enable");
    await b.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await b.evaluate(`document.querySelector(${JSON.stringify(cellSel("R-2", "status") + " .cell-display")}).click()`); await sleep(200);
    await b.evaluate(`document.querySelector('.cell-option[data-value="Done"]').click()`);
    assert.ok(await b.waitFor("document.querySelector('.save-state')?.dataset.state === 'offline'", 8000), "Offline shown");
    await sleep(1500);
    assert.equal(await b.evaluate("document.querySelector('.save-state').dataset.state"), "offline", "stays offline while the network is down");
    await b.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    assert.ok(await b.waitFor("!['offline', 'checking'].includes(document.querySelector('.save-state')?.dataset.state) && jarcStorage.connection === 'online'", 15000), "back online by itself");
    const record = async () => (await api("GET", `/boards/${board.id}/records?limit=50`)).body.items.find((r) => r.values.serial === "R-2");
    let saved = false;
    for (let i = 0; i < 60 && !saved; i++) { saved = (await record())?.values.status === "Done"; if (!saved) await sleep(250); }
    assert.ok(saved, "the change made while offline was saved without a click");
    assert.ok(await b.waitFor(`document.querySelector(${JSON.stringify(cellSel("R-2", "status"))})?.textContent.trim() === "Done"`, 6000), "the board shows it");
    assert.equal((await record()).version, 2, "saved once");
  });

  test("RC4 MINOR-2 an open cell editor survives the automatic retry: same editor, text and caret; the change is saved", async () => {
    const board = await makeBoard("PE typing");
    await openBoard("PE typing");
    await b.evaluate("StorageService.CHECK_DELAYS = [500, 1000, 2000]");
    await b.send("Network.enable");
    await b.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await editStatus("R-3", "Done");
    assert.ok(await b.waitFor("document.querySelector('.save-state')?.dataset.state === 'offline'", 8000), "Offline shown");
    // While the app says Offline it opens no editor (AppController onClick: cell-open is refused offline, by design), so the
    // person starts typing in the moment between "back online" and the automatic retry: the retry's own server check
    // (StorageService.confirmReachable, a health ping sent while the app is already online) is held until they have typed.
    await b.evaluate(`(() => {
      let release; const gate = new Promise((r) => { release = r; }); window.__releasePings = () => release();
      window.__realFetch = window.__realFetch || window.fetch;
      window.fetch = (u, i) => {
        const p = new URL(String(u), location.href).pathname;
        if (p.endsWith("/health/ready") && jarcStorage.connection === "online") return gate.then(() => window.__realFetch(u, i));
        return window.__realFetch(u, i);
      };
    })()`);
    await b.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    assert.ok(await b.waitFor("jarcStorage.connection === 'online' && document.querySelector('.save-state')?.dataset.state === 'checking'", 15000), "back online; the automatic retry is checking the server");
    await b.evaluate(`document.querySelector(${JSON.stringify(cellSel("R-4", "notes") + " .cell-display")}).click()`);
    assert.ok(await b.waitFor("!!document.querySelector('td.is-editing .cell-input')", 3000), "cell editor open");
    assert.ok(await b.evaluate("(() => { const i = document.querySelector('td.is-editing .cell-input'); i.focus(); i.value = 'Half-typed note'; i.setSelectionRange(4, 4); i.__mine = true; return document.activeElement === i; })()"), "typing in it");
    assert.notEqual(await statusOf(board.id, "R-3"), "Done", "the automatic retry hasn't sent anything yet");
    await b.evaluate("window.__releasePings()");
    let saved = false;
    for (let i = 0; i < 60 && !saved; i++) { saved = (await statusOf(board.id, "R-3")) === "Done"; if (!saved) await sleep(250); }
    assert.ok(saved, "the automatic retry saved the offline change");
    await sleep(500);
    assert.deepEqual(await b.evaluate("[document.activeElement?.__mine === true, document.activeElement?.value, document.activeElement?.selectionStart]"), [true, "Half-typed note", 4], "editor, text and caret untouched");
    await b.key("Escape"); await sleep(200);
    assert.ok(await b.waitFor(`document.querySelector(${JSON.stringify(cellSel("R-3", "status"))})?.textContent.trim() === "Done"`, 6000), "the board shows it once the editor is closed");
  });

  test("MINOR-1 a new record the server didn't confirm: never re-sent; what was typed is kept, reviewable, and created again only by the person", async () => {
    const board = await makeBoard("PE kept");
    await openBoard("PE kept");
    await b.evaluate("StorageService.CHECK_DELAYS = [300, 300]");
    // Every record create is answered by the app's own JSON 503 (the server made nothing): the outcome is unknown to the app.
    await b.evaluate(`(() => {
      window.__creates = 0; window.__realFetch = window.__realFetch || window.fetch;
      window.fetch = (u, i) => {
        const p = new URL(String(u), location.href).pathname;
        if (i?.method === "POST" && /\\/boards\\/[^/]+\\/records(\\/batch)?$/.test(p)) { window.__creates++; return Promise.resolve(new Response(JSON.stringify({ error: { code: "SERVICE_UNAVAILABLE", message: "x" } }), { status: 503, headers: { "Content-Type": "application/json" } })); }
        return window.__realFetch(u, i);
      };
    })()`);
    assert.ok(await click('.quick-add-row [data-action="inline-add"]'), "quick create");
    assert.ok(await b.waitFor("!!document.querySelector('[data-action=draft-input]')", 3000));
    await b.evaluate("(() => { const i = document.querySelector('[data-action=draft-input]'); i.value = 'Kept Customer 9'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()");
    assert.ok(await b.waitFor("/kept in this tab/.test(document.querySelector('#toast-region')?.textContent || '')", 8000), "the failure notice says the values are kept");
    await b.key("Escape"); await sleep(200);
    assert.ok(await b.waitFor("document.querySelector('.save-state')?.dataset.state === 'unconfirmed'", 8000), "unconfirmed, Retry offered");
    await click(".save-state"); // the manual Retry: checks the server, sends no create, reloads the board
    assert.ok(await b.waitFor("document.querySelector('.save-state')?.dataset.state === 'kept'", 8000), "the save status offers Review");
    assert.equal(await b.evaluate("window.__creates"), 1, "never sent again");
    assert.equal((await api("GET", `/boards/${board.id}/records?limit=50`)).body.items.some((r) => r.values.serial === "Kept Customer 9"), false);
    await click(".save-state");
    assert.ok(await b.waitFor("/Kept Customer 9/.test(document.querySelector('#overlay-root .unsaved-creates')?.textContent || '')", 4000), "Review shows what was typed");
    await b.evaluate("if (window.__realFetch) window.fetch = window.__realFetch");
    await click('#overlay-root [data-action="unsaved-create"]');
    assert.ok(await b.waitFor("document.querySelector('#overlay-root form[data-action=\"record-form\"]')?.elements.serial?.value === 'Kept Customer 9'", 4000), "a NEW record form, filled with the kept values");
    assert.equal(await b.evaluate("window.__creates"), 1, "nothing is created until the person saves the form");
    await b.evaluate("(() => { const f = document.querySelector('#overlay-root form[data-action=\"record-form\"]'); const s = [...f.querySelectorAll('button')].find((x) => x.type === 'submit'); f.requestSubmit(s || undefined); })()");
    let found = [];
    for (let i = 0; i < 40 && found.length === 0; i++) { found = (await api("GET", `/boards/${board.id}/records?limit=50`)).body.items.filter((r) => r.values.serial === "Kept Customer 9"); if (!found.length) await sleep(250); }
    assert.equal(found.length, 1, "created once, by the person");
    assert.ok(await b.waitFor("document.querySelector('.save-state')?.dataset.state !== 'kept'", 6000), "the kept values go once it is saved");
  });

  // Counts (and optionally answers) requests in the page: health checks, and PATCHes of a record.
  const countRequests = (patchAnswer = null) => b.evaluate(`(() => {
    window.__pings = 0; window.__patches = 0;
    window.__realFetch = window.__realFetch || window.fetch;
    window.fetch = (u, i) => {
      const p = new URL(String(u), location.href).pathname;
      if (p.endsWith("/health/ready")) window.__pings++;
      if (i?.method === "PATCH" && /\\/records\\/[^/]+$/.test(p)) { window.__patches++; ${patchAnswer ? `return Promise.resolve(new Response(${JSON.stringify(patchAnswer.body)}, { status: ${patchAnswer.status}, headers: { "Content-Type": "text/html" } }));` : ""} }
      return window.__realFetch(u, i);
    };
  })()`);
  const editStatus = async (serial, value) => {
    await b.evaluate(`document.querySelector(${JSON.stringify(cellSel(serial, "status") + " .cell-display")}).click()`); await sleep(200);
    await b.evaluate(`document.querySelector('.cell-option[data-value="${value}"]').click()`);
  };
  const statusOf = async (boardId, serial) => (await api("GET", `/boards/${boardId}/records?limit=50`)).body.items.find((r) => r.values.serial === serial)?.values.status;

  test("R1 an earlier failed edit waits for Retry: a timed-out add column the server finished says 'couldn't confirm', never 'Nothing was changed'", async () => {
    const board = await makeBoard("PE pending");
    await openBoard("PE pending");
    // A confirmed failure stays pending (the app's own JSON 500: no automatic retry).
    await countRequests({ status: 500, body: JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "x" } }) });
    await editStatus("R-5", "Done");
    assert.ok(await b.waitFor("document.querySelector('.save-state')?.dataset.state === 'error'", 8000), "the edit failed and waits for Retry");
    await restoreFetch();
    await slowColumns({ hold: true });
    await addCheckboxColumn();
    assert.ok(await b.waitFor("/couldn't confirm/i.test(document.querySelector('#overlay-root .dialog-error')?.textContent || '')", 8000), "the outcome is reported as unknown");
    assert.doesNotMatch(await b.evaluate("document.querySelector('#overlay-root .dialog-error')?.textContent || ''"), /Nothing was changed/);
    await b.evaluate("window.__release()");
    assert.ok(await b.waitFor("window.__serverDone === true", 8000), "the server added it");
    assert.equal((await checkboxColumns(board.id)).length, 1, "one column on the server");
    await restoreFetch();
    await b.key("Escape"); await sleep(200);
  });

  test("M1 a write that keeps failing (proxy 503 while the server looks healthy): at most 3 automatic retries, then a manual Retry", async () => {
    const board = await makeBoard("PE cap");
    await openBoard("PE cap");
    await b.evaluate("StorageService.CHECK_DELAYS = [300, 300]");
    await countRequests({ status: 503, body: "<html>Service Unavailable</html>" });
    await editStatus("R-1", "Done");
    assert.ok(await b.waitFor("window.__patches >= 4", 15000), "the automatic retries ran");
    await sleep(4000);
    assert.equal(await b.evaluate("window.__patches"), 4, "the first attempt + 3 automatic retries, then it stops");
    assert.equal(await b.evaluate("jarcStorage.connection"), "online");
    assert.ok(["unconfirmed", "error"].includes(await b.evaluate("document.querySelector('.save-state').dataset.state")), "Retry is offered");
    assert.notEqual(await statusOf(board.id, "R-1"), "Done", "nothing reached the server");
    await restoreFetch();
    await click(".save-state"); // the manual Retry
    let saved = false;
    for (let i = 0; i < 40 && !saved; i++) { saved = (await statusOf(board.id, "R-1")) === "Done"; if (!saved) await sleep(250); }
    assert.ok(saved, "the manual Retry saved it");
  });

  test("M3 hidden tab: no checks while hidden; visible again → a check, back online, the change is saved", async () => {
    const board = await makeBoard("PE hidden");
    await openBoard("PE hidden");
    await b.evaluate("StorageService.CHECK_DELAYS = [300, 300]");
    await countRequests();
    await b.send("Network.enable");
    await b.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await editStatus("R-3", "Doing");
    assert.ok(await b.waitFor("jarcStorage.connection === 'offline'", 8000), "offline");
    await b.evaluate("Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange'))");
    await b.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await b.evaluate("window.__pings = 0");
    await sleep(2000);
    assert.equal(await b.evaluate("window.__pings"), 0, "no checks while hidden");
    assert.equal(await b.evaluate("jarcStorage.connection"), "offline");
    await b.evaluate("delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange'))");
    assert.ok(await b.waitFor("jarcStorage.connection === 'online'", 8000), "back online after the check on becoming visible");
    let saved = false;
    for (let i = 0; i < 40 && !saved; i++) { saved = (await statusOf(board.id, "R-3")) === "Doing"; if (!saved) await sleep(250); }
    assert.ok(saved, "the change was saved automatically");
    await restoreFetch();
  });

  test("M3 signed out / locked (sign-in gate): no checks and no automatic retry while the gate is shown", async () => {
    const board = await makeBoard("PE gate");
    await openBoard("PE gate");
    await b.evaluate("StorageService.CHECK_DELAYS = [300, 300]");
    await countRequests();
    await b.send("Network.enable");
    await b.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await editStatus("R-4", "Done");
    assert.ok(await b.waitFor("jarcStorage.connection === 'offline'", 8000), "offline");
    await b.evaluate("window.dispatchEvent(new CustomEvent('jarc-session-expired'))");
    assert.ok(await b.waitFor("!!document.querySelector('.entra-login')", 8000), "sign-in gate shown");
    const patches = await b.evaluate("window.__patches");
    await b.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await b.evaluate("window.__pings = 0; window.dispatchEvent(new Event('online'))");
    await sleep(2500);
    assert.equal(await b.evaluate("window.__pings"), 0, "no connectivity checks behind the gate");
    assert.equal(await b.evaluate("window.__patches"), patches, "nothing sent by itself behind the gate");
    assert.notEqual(await statusOf(board.id, "R-4"), "Done");
    await restoreFetch();
  });
});
