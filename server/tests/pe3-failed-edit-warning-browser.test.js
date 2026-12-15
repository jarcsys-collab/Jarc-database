// PE-3 in the REAL app, in a headless browser (Chrome/Edge), through the Entra test server (fake MongoDB, synthetic data).
//
// A change that couldn't be saved (waiting for Retry) lives only in the page (BoardModel.failure). With Microsoft sign-in, signing
// in again after Lock reloads the page (EntraAuth.js: loginRedirect, or the frame's location.reload()), and Sign out leaves it, so
// that change is lost. Before PE-3, Lock and Sign out said nothing about it.
//   - Lock with a failed change: asks first ("Retry now" / "Lock anyway" / "Cancel"); after "Lock anyway" the sign-in screen says
//     the change will be lost; the reload that sign-in does loses it (shown here: the server still has the old value).
//   - Sign out with a failed change: the confirm names it and offers "Retry now", which saves it and keeps the person signed in.
//   - No failed change: Lock locks at once, as before.
// The sign-in reload is reproduced by opening the page again (Lock is client-only, so the server session is still valid).
// Expected to FAIL its "warns" assertions on 8655acb and 3594641, and to pass with PE-3.
// Skipped when no Chrome or Edge is installed (set JARC_TEST_BROWSER to use a specific one).
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");

const BROWSER = findBrowser();
const OID = "0c0c0c0c-0000-4000-8000-0000000000e3";
const COLUMNS = [
  { key: "serial", label: "Item", type: "text", required: true },
  { key: "status", label: "Status", type: "status", options: ["New", "Doing", "Done"] }
];
const WARNING = /couldn't be saved/i;
const DISCARDED = /the change is discarded: it is not saved and can't be recovered/;

describe("PE-3: Lock and Sign out warn about a change that couldn't be saved (real app, headless browser)", { skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b, ws;
  const signIn = () => b.evaluate(`(async () => {
    const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json();
    const { token } = await (await fetch("/__test/id-token?oid=${OID}&name=Sam%20Ray&email=sam.pe3@example.invalid&nonce=" + start.nonce)).json();
    await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) });
  })()`);
  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); return { status: r.status, body: r.status === 204 ? null : await r.json() }; })()`);
  const cellSel = (serial, key) => `tr:has([aria-label="Item: ${serial}"]) td[data-column-key="${key}"]`;
  // Clicks an app action the way its menu item would (the controller delegates clicks on [data-action] inside #app).
  const clickAction = (action) => b.evaluate(`(() => { const el = document.createElement("button"); el.type = "button"; el.dataset.action = ${JSON.stringify(action)}; el.hidden = true; document.querySelector("#app").append(el); el.click(); el.remove(); })()`);
  const network = (offline) => b.send("Network.emulateNetworkConditions", { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  const dialog = () => b.evaluate(`(() => { const m = document.querySelector("#overlay-root .confirm-modal"); return m ? { title: m.querySelector("h2")?.textContent.trim(), text: m.textContent, retry: !!m.querySelector('[data-action="retry-save"]'), confirm: m.querySelector(".danger-button")?.textContent.trim() } : null; })()`);
  const gateShown = () => b.evaluate("!!document.querySelector('main.entra-login')");
  const statusOnServer = async (boardId) => (await api("GET", `/boards/${boardId}/records?limit=50`)).body.items.find((r) => r.values.serial === "R-2")?.values.status;
  async function makeBoard(name) {
    const board = (await api("POST", `/workspaces/${ws.id}/boards`, { name, columns: COLUMNS })).body.board;
    await api("POST", `/boards/${board.id}/records/batch`, { records: Array.from({ length: 4 }, (_, i) => ({ values: { serial: `R-${i}`, status: "New" } })) });
    return board;
  }
  const openBoard = async (name) => {
    await b.open(`${base}/`, { width: 1440, height: 900 });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000), "app shown");
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes(${JSON.stringify(name)}))?.click()`);
    assert.ok(await b.waitFor("!!document.querySelector('.editable-table tbody tr td.cell')", 15000), "board loaded");
    await sleep(400);
  };
  // R-2's status is set to Done while the network is down: the save fails and waits for Retry (only in the page).
  const failedEdit = async () => {
    await network(true);
    await b.evaluate(`document.querySelector(${JSON.stringify(cellSel("R-2", "status") + " .cell-display")}).click()`); await sleep(200);
    await b.evaluate(`document.querySelector('.cell-option[data-value="Done"]').click()`);
    assert.ok(await b.waitFor("['offline', 'error'].includes(document.querySelector('.save-state')?.dataset.state)", 8000), "the save failed and waits");
  };

  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port), "shared"], { stdio: "ignore" });
    await waitForServer(base, { child: server });
    b = await launch(BROWSER);
    await b.open(`${base}/api/v1/health`, { width: 1440 }); await signIn();
    ws = (await api("POST", "/workspaces", { name: "PE3" })).body.workspace;
    await b.send("Network.enable");
  });
  after(async () => { await b?.close(); server?.kill(); });

  test("no failed change: Lock locks at once, with no question (unchanged)", async () => {
    await makeBoard("PE3 plain");
    await openBoard("PE3 plain");
    await clickAction("lock-session");
    assert.ok(await b.waitFor("!!document.querySelector('main.entra-login')", 5000), "the sign-in screen shows");
    assert.equal(await dialog(), null, "nothing asked");
  });

  test("Lock with a failed change: warns first; after 'Lock anyway' the sign-in reload loses it", async () => {
    const board = await makeBoard("PE3 lock");
    await openBoard("PE3 lock");
    await failedEdit();
    await clickAction("lock-session");
    await sleep(400);
    const asked = await dialog();
    const warned = Boolean(asked && WARNING.test(asked.text) && asked.retry);
    if (warned) {
      assert.equal(asked.confirm, "Lock anyway");
      assert.equal(asked.title, "Lock with a change not saved?");
      assert.match(asked.text, DISCARDED, "the warning says locking anyway discards the change");
      assert.equal(await gateShown(), false, "not locked before the answer");
      await b.evaluate(`document.querySelector("#overlay-root .confirm-modal .danger-button").click()`);
      assert.ok(await b.waitFor("!!document.querySelector('main.entra-login')", 5000), "locked after 'Lock anyway'");
      assert.match(await b.evaluate("document.querySelector('main.entra-login .entra-text').textContent"), /will be lost when you sign in/, "the sign-in screen says so");
    }
    const lockedAtOnce = !warned && await gateShown();
    // Sign in again: Microsoft sign-in reloads the page (the server session is still valid after a client-side Lock).
    await network(false);
    await openBoard("PE3 lock");
    await sleep(800);
    const lost = (await statusOnServer(board.id)) === "New";
    assert.ok(lost, "the change isn't on the server (it was only in the page)");
    assert.notEqual(await b.evaluate("document.querySelector('.save-state')?.dataset.state"), "error", "nothing waits for Retry any more: it is gone");
    assert.ok(warned, `Lock must warn before a failed change is lost (locked at once: ${lockedAtOnce}, change lost after sign-in: ${lost})`);
  });

  test("Sign out with a failed change: the confirm names it and offers 'Retry now', which saves it and stays signed in", async () => {
    const board = await makeBoard("PE3 sign out");
    await openBoard("PE3 sign out");
    await failedEdit();
    await clickAction("request-logout");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000), "the sign-out confirm shows");
    const asked = await dialog();
    assert.ok(WARNING.test(asked.text) && asked.retry, `Sign out must name the failed change and offer Retry now (dialog: ${JSON.stringify(asked.text)})`);
    assert.equal(asked.confirm, "Sign out anyway");
    assert.match(asked.text, DISCARDED, "the warning says signing out anyway discards the change");
    await network(false);
    await b.evaluate(`document.querySelector('#overlay-root .confirm-modal [data-action="retry-save"]').click()`);
    assert.ok(await b.waitFor("!document.querySelector('#overlay-root .confirm-modal')", 3000), "the dialog closes");
    let saved = false;
    for (let i = 0; i < 60 && !saved; i++) { saved = (await statusOnServer(board.id)) === "Done"; if (!saved) await sleep(250); }
    assert.ok(saved, "Retry now saved the change");
    assert.equal(await gateShown(), false, "still signed in");
  });

  // PE-1 + PE-3: an edit answered by a non-JSON 502 is UNCONFIRMED (it may already be on the server). The warning and the
  // sign-in note must not call it "not saved": they say it may or may not have reached the server, and to check the board.
  test("an unconfirmed change: the warning says it is discarded from this page but may already be saved", async () => {
    await makeBoard("PE3 unconfirmed");
    await openBoard("PE3 unconfirmed");
    await b.evaluate(`(() => {
      window.__realFetch = window.__realFetch || window.fetch;
      window.fetch = (u, i) => {
        const p = new URL(String(u), location.href).pathname, m = String(i?.method || "GET").toUpperCase();
        if (m !== "GET" && m !== "HEAD" && /\\/records(\\/|$)/.test(p)) return Promise.resolve(new Response("<html>Bad Gateway</html>", { status: 502, headers: { "Content-Type": "text/html" } }));
        return window.__realFetch(u, i);
      };
    })()`);
    // The 502 stays on for record writes until the sign-in note is read: PE-2's automatic retry (after the connection check)
    // gets a 502 too, so the save can't succeed behind the test's back on a slow machine. Restored in finally.
    try {
      await b.evaluate(`document.querySelector(${JSON.stringify(cellSel("R-2", "status") + " .cell-display")}).click()`); await sleep(200);
      await b.evaluate(`document.querySelector('.cell-option[data-value="Done"]').click()`);
      const unconfirmed = await b.waitFor("!!window.jarcStorage?.unconfirmed && ['unconfirmed', 'error', 'offline'].includes(document.querySelector('.save-state')?.dataset.state)", 8000);
      assert.ok(unconfirmed, `the save is unconfirmed (${JSON.stringify(await b.evaluate("({ state: document.querySelector('.save-state')?.dataset.state, unconfirmed: !!window.jarcStorage?.unconfirmed })"))})`);
      await clickAction("lock-session");
      assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000), "Lock asks first");
      const asked = await dialog();
      assert.equal(asked.title, "Lock with a change not confirmed?", "the title doesn't call it 'not saved' either");
      assert.match(asked.text, /couldn't confirm whether a change was saved/);
      assert.match(asked.text, /the change is discarded from this page and can't be recovered: it may or may not have reached the server/);
      assert.doesNotMatch(asked.text, /it is not saved/, "an unconfirmed change is never called 'not saved'");
      assert.ok(asked.retry);
      assert.equal(asked.confirm, "Lock anyway");
      await b.evaluate(`document.querySelector("#overlay-root .confirm-modal .danger-button").click()`);
      assert.ok(await b.waitFor("!!document.querySelector('main.entra-login')", 5000), "locked after 'Lock anyway'");
      const note = await b.evaluate("document.querySelector('main.entra-login .entra-text').textContent");
      assert.match(note, /couldn't confirm whether a change you made was saved\. It will be lost from this page when you sign in: check the board/);
      assert.doesNotMatch(note, /discarded, not saved/);
    } finally {
      await b.evaluate("if (window.__realFetch) window.fetch = window.__realFetch").catch(() => {});
    }
  });

  // The warning is only for the person's own Lock / Sign out: it never holds back a mandatory lock. Here the warning is open
  // when the server ends every session (as idle or absolute expiry does); the next request gets 401 and the expired sign-in
  // screen replaces the page, dialog included, with nothing asked. Runs last: it ends the test's only session.
  test("a session that ends while the warning is open locks at once: the warning never delays it", async () => {
    await makeBoard("PE3 expiry");
    await openBoard("PE3 expiry");
    await failedEdit();
    await clickAction("lock-session");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000), "the Lock warning is open");
    await fetch(`${base}/__test/config`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expireSessions: true }) });
    await network(false); // back online: the automatic retry reaches the server, which refuses the ended session (401)
    assert.ok(await b.waitFor("!!document.querySelector('main.entra-login')", 20000), "the sign-in screen shows without any answer to the warning");
    assert.equal(await b.evaluate("document.querySelector('main.entra-login').dataset.state"), "expired", "it is the session-expired screen (the server ended it), not a Lock");
    assert.equal(await dialog(), null, "the warning is gone with the page; nothing is asked");
  });
});
