// PE-3, second part, in the REAL app in a headless browser (Chrome/Edge), on the test servers (fake MongoDB, synthetic data).
//
// The manual Lock / Sign out warning also covers:
//   - what was typed into a new record JARC couldn't confirm (MINOR-1 "kept" values): kept only in the tab and cleared by Lock and
//     Sign out in every sign-in mode, and it may already have been created ("may already be on the server", never "not saved");
//   - a Retry that is checking the connection (nothing sent yet: after Lock nothing is sent, and no new retry starts);
//   - a Retry whose save is already on its way (Lock doesn't cancel it; the server may still accept it; no second retry starts).
// The idle lock and an ended session never ask (they lock at once), and the kept values are cleared whenever the session changes.
// Negative controls: on 0bbb240 the kept-values, checking and sending tests fail (no warning; a manual retry continues after Lock).
// Skipped when no Chrome or Edge is installed (set JARC_TEST_BROWSER to use a specific one).
const { test, describe, before, after, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");

const BROWSER = findBrowser();
const OID = "0c0c0c0c-0000-4000-8000-0000000000e4";
const COLUMNS = [
  { key: "serial", label: "Item", type: "text", required: true },
  { key: "status", label: "Status", type: "status", options: ["New", "Doing", "Done"] }
];

// Speeds up the dev sign-in's idle timers (as auth-poll-browser does): window.__clockOffset moves Date.now forward.
const FAST_TIMERS = `(() => {
  const SCALED = new Set([20000, 30000, 60000]);
  const scale = (ms) => (SCALED.has(Number(ms)) ? Number(ms) / 100 : ms);
  const si = window.setInterval.bind(window), st = window.setTimeout.bind(window), now = Date.now.bind(Date);
  window.setInterval = (fn, ms, ...a) => si(fn, scale(ms), ...a);
  window.setTimeout = (fn, ms, ...a) => st(fn, scale(ms), ...a);
  Date.now = () => now() + (window.__clockOffset || 0);
})();`;

function harness(b) {
  const h = {
    clickAction: (action) => b.evaluate(`(() => { const el = document.createElement("button"); el.type = "button"; el.dataset.action = ${JSON.stringify(action)}; el.hidden = true; document.querySelector("#app").append(el); el.click(); el.remove(); })()`),
    click: (sel) => b.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`),
    chip: () => b.evaluate("document.querySelector('.save-state')?.dataset.state || null"),
    // The open confirm dialog: title, text, the plain Retry now button, the Review values button (data-state="kept"), the confirm label.
    dialog: () => b.evaluate(`(() => { const m = document.querySelector("#overlay-root .confirm-modal"); if (!m) return null; return { title: m.querySelector("h2")?.textContent.trim(), text: m.querySelector("p")?.textContent || "", retry: !!m.querySelector('[data-action="retry-save"]:not([data-state])'), review: !!m.querySelector('[data-action="retry-save"][data-state="kept"]'), confirm: m.querySelector(".danger-button")?.textContent.trim() }; })()`),
    toasts: () => b.evaluate("document.querySelector('#toast-region')?.textContent || ''"),
    cellSel: (serial, key) => `tr:has([aria-label="Item: ${serial}"]) td[data-column-key="${key}"]`,
    // A quick-created record whose create the server never confirms (the app's own JSON 503: it may or may not have been made).
    // After the manual Retry (it never re-sends the create) the save chip offers Review: what was typed is kept in the tab.
    async makeKept(name) {
      await b.evaluate("StorageService.CHECK_DELAYS = [300, 300]");
      await b.evaluate(`(() => {
        window.__realFetch = window.__realFetch || window.fetch;
        window.fetch = (u, i) => {
          const p = new URL(String(u), location.href).pathname;
          if (i?.method === "POST" && /\\/boards\\/[^/]+\\/records(\\/batch)?$/.test(p)) return Promise.resolve(new Response(JSON.stringify({ error: { code: "SERVICE_UNAVAILABLE", message: "x" } }), { status: 503, headers: { "Content-Type": "application/json" } }));
          return window.__realFetch(u, i);
        };
      })()`);
      try {
        assert.ok(await h.click('.quick-add-row [data-action="inline-add"]'), "quick create");
        assert.ok(await b.waitFor("!!document.querySelector('[data-action=draft-input]')", 3000), "draft input");
        await b.evaluate(`(() => { const i = document.querySelector('[data-action=draft-input]'); i.value = ${JSON.stringify(name)}; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
        assert.ok(await b.waitFor("/kept in this tab until you lock or sign out/.test(document.querySelector('#toast-region')?.textContent || '')", 8000), "the notice says the values are kept until Lock or Sign out");
        await b.key("Escape"); await sleep(200);
        assert.ok(await b.waitFor("document.querySelector('.save-state')?.dataset.state === 'unconfirmed'", 8000), "unconfirmed");
        await h.click(".save-state"); // the manual Retry: checks the server, sends no create, reloads the board
        assert.ok(await b.waitFor("document.querySelector('.save-state')?.dataset.state === 'kept'", 8000), "the save status offers Review");
      } finally {
        await b.evaluate("if (window.__realFetch) window.fetch = window.__realFetch").catch(() => {});
      }
    }
  };
  return h;
}

describe("PE-3 pending work, Microsoft sign-in (real app, headless browser)", { skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b, ws, h;
  const signIn = () => b.evaluate(`(async () => {
    const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json();
    const { token } = await (await fetch("/__test/id-token?oid=${OID}&name=Kim%20Ode&email=kim.pe3@example.invalid&nonce=" + start.nonce)).json();
    await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) });
  })()`);
  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); return { status: r.status, body: r.status === 204 ? null : await r.json() }; })()`);
  const network = (offline) => b.send("Network.emulateNetworkConditions", { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  const statusOnServer = async (boardId) => (await api("GET", `/boards/${boardId}/records?limit=50`)).body.items.find((r) => r.values.serial === "R-2")?.values.status;
  const gateState = () => b.evaluate("document.querySelector('main.entra-login')?.dataset.state || null");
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
  // Record writes (anything but GET/HEAD under /records) are counted in window.__writes. mode "fail": rejected like a dropped
  // connection (the app goes Offline); "hold": sent to the server only after window.__releaseWrites(); "pass": sent at once.
  // Health pings are held while window.__holdPings is set, until window.__releasePings().
  const installStubs = () => b.evaluate(`(() => {
    window.__realFetch = window.__realFetch || window.fetch; window.__writes = 0; window.__writeMode = "pass"; window.__holdPings = false;
    let releaseW; const wGate = new Promise((r) => { releaseW = r; }); window.__releaseWrites = () => releaseW();
    let releaseP; const pGate = new Promise((r) => { releaseP = r; }); window.__releasePings = () => releaseP();
    window.fetch = (u, i) => {
      const p = new URL(String(u), location.href).pathname, m = String(i?.method || "GET").toUpperCase();
      if (p.endsWith("/health/ready") && window.__holdPings) return pGate.then(() => window.__realFetch(u, i));
      if (m !== "GET" && m !== "HEAD" && /\\/records(\\/|$)/.test(p)) {
        window.__writes++;
        if (window.__writeMode === "fail") return Promise.reject(new TypeError("Failed to fetch"));
        if (window.__writeMode === "hold") return wGate.then(() => window.__realFetch(u, i));
      }
      return window.__realFetch(u, i);
    };
  })()`);
  const editStatus = async (serial, value) => {
    await b.evaluate(`document.querySelector(${JSON.stringify(h.cellSel(serial, "status") + " .cell-display")}).click()`); await sleep(200);
    await b.evaluate(`document.querySelector('.cell-option[data-value="${value}"]').click()`);
  };

  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port), "shared"], { stdio: "ignore" });
    await waitForServer(base, { child: server });
    b = await launch(BROWSER); h = harness(b);
    await b.open(`${base}/api/v1/health`, { width: 1440 }); await signIn();
    ws = (await api("POST", "/workspaces", { name: "PE3 pending" })).body.workspace;
    await b.send("Network.enable");
  });
  after(async () => { await b?.close(); server?.kill(); });
  // After every test, passed or failed: held pings and writes are released and the real fetch is back, so a failure can't leave a
  // write held for the next test's setup (which writes through the same page) and hang it. Runs only after the assertions.
  afterEach(async () => {
    await b?.evaluate("(() => { window.__holdPings = false; window.__writeMode = 'pass'; window.__releaseWrites?.(); window.__releasePings?.(); if (window.__realFetch) window.fetch = window.__realFetch; })()").catch(() => {});
    await b?.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }).catch(() => {});
  });

  test("values of an unconfirmed new record: Lock and Sign out warn (may already be created, cleared if you go ahead) and offer Review", async () => {
    await makeBoard("PE3 kept");
    await openBoard("PE3 kept");
    await h.makeKept("Kept Customer 1");
    await h.clickAction("lock-session");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000), "Lock asks first");
    let asked = await h.dialog();
    assert.equal(asked.title, "Lock and clear values JARC couldn't confirm?");
    assert.match(asked.text, /what you typed into a new record it couldn't confirm\. It may already have been created on the server\. These values are kept only in this tab and are cleared if you lock anyway/);
    assert.doesNotMatch(asked.text, /not saved/, "a create that may have happened is never called 'not saved'");
    assert.equal(asked.review, true, "Review values offered");
    assert.equal(asked.retry, false, "no Retry now: nothing waits for a retry");
    assert.equal(asked.confirm, "Lock anyway");
    await h.click('#overlay-root .confirm-modal [data-action="retry-save"][data-state="kept"]');
    assert.ok(await b.waitFor("/Kept Customer 1/.test(document.querySelector('#overlay-root .unsaved-creates')?.textContent || '')", 3000), "Review lists the kept values");
    assert.match(await b.evaluate("document.querySelector('#overlay-root .unsaved-creates').textContent"), /kept in this tab until you lock or sign out/);
    await h.clickAction("close-overlay");
    await h.clickAction("request-logout");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000), "Sign out asks");
    asked = await h.dialog();
    assert.equal(asked.title, "Sign out of Jarc?");
    assert.match(asked.text, /cleared if you sign out anyway/);
    assert.equal(asked.review, true);
    assert.equal(asked.confirm, "Sign out anyway");
    await h.clickAction("close-overlay");
    assert.equal(await h.chip(), "kept", "Cancel keeps everything");
    await h.clickAction("lock-session");
    await b.evaluate(`document.querySelector("#overlay-root .confirm-modal .danger-button").click()`);
    assert.equal(await gateState(), "signed-out", "Lock anyway locks");
  });

  test("a Retry checking the connection: Lock says it isn't sent; after Lock anyway nothing is sent and no new retry starts", async () => {
    const board = await makeBoard("PE3 checking");
    await openBoard("PE3 checking");
    await b.evaluate("StorageService.CHECK_DELAYS = [300, 300, 300]");
    await installStubs();
    await b.evaluate("window.__holdPings = true; window.__writeMode = 'fail'");
    await editStatus("R-2", "Done");
    assert.ok(await b.waitFor("['offline', 'error'].includes(document.querySelector('.save-state')?.dataset.state)", 8000), "the save failed and waits");
    const before = await b.evaluate("(window.__writeMode = 'pass', window.__writes)"); // from now on a write would reach the server
    await h.click(".save-state"); // manual Retry: its connection check is held
    assert.ok(await b.waitFor("document.querySelector('.save-state')?.dataset.state === 'checking'", 5000), "the Retry is checking");
    await h.clickAction("lock-session");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000), "Lock asks first");
    const asked = await h.dialog();
    // A write dropped by the connection may have reached the server (PE-1: unconfirmed), so it is never called "not saved".
    assert.equal(asked.title, "Lock with a change not confirmed?");
    assert.match(asked.text, /the change is discarded from this page and can't be recovered: it may or may not have reached the server/);
    assert.doesNotMatch(asked.text, /it is not saved/);
    assert.match(asked.text, /JARC is checking the connection before retrying it\. If you lock now, it isn't sent\./);
    assert.equal(asked.retry, false, "no second Retry offered while one is running");
    await b.evaluate(`document.querySelector("#overlay-root .confirm-modal .danger-button").click()`);
    assert.equal(await gateState(), "signed-out", "locked");
    await b.evaluate("window.__releasePings()"); // the held check now succeeds: the app is back online behind the lock
    await sleep(3000);
    assert.equal(await b.evaluate("window.__writes"), before, "no record write after Lock: the checking Retry stopped and no automatic retry started");
    assert.equal(await statusOnServer(board.id), "New", "nothing reached the server");
  });

  test("a Retry already sent: a second Retry sends nothing; Lock says it doesn't cancel it; the server still accepts it", async () => {
    const board = await makeBoard("PE3 sending");
    await openBoard("PE3 sending");
    await b.evaluate("StorageService.CHECK_DELAYS = [300, 300, 300]");
    await installStubs();
    await b.evaluate("window.__writeMode = 'fail'");
    await editStatus("R-2", "Done");
    assert.ok(await b.waitFor("['offline', 'error'].includes(document.querySelector('.save-state')?.dataset.state)", 8000), "the save failed and waits");
    const failedWrites = await b.evaluate("(window.__writeMode = 'hold', window.__writes)"); // one step: no write slips between
    // The retry (the automatic one once a check succeeds, or this click) sends the save, which the stub holds.
    await h.click(".save-state");
    assert.ok(await b.waitFor(`window.__writes === ${failedWrites + 1}`, 10000), "one retry is on its way");
    await sleep(300);
    await h.clickAction("retry-save"); // a second Retry while the first is on its way
    assert.ok(await b.waitFor("/already retrying this change/.test(document.querySelector('#toast-region')?.textContent || '')", 3000), "it says a retry is already running");
    await sleep(1500);
    assert.equal(await b.evaluate("window.__writes"), failedWrites + 1, "no duplicate retry");
    await h.clickAction("lock-session");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000), "Lock asks first");
    const asked = await h.dialog();
    assert.equal(asked.title, "Lock while a change is being saved?");
    assert.match(asked.text, /A retry of a change is on its way to the server\. Locking doesn't cancel it: if the server accepts it, it is saved\. If it fails, it is discarded; if no answer comes back, it may or may not have been saved, so check the board after signing in again\./);
    assert.doesNotMatch(asked.text, /it is not saved and can't be recovered/, "it never says a save on its way is lost");
    assert.equal(asked.retry, false);
    await b.evaluate(`document.querySelector("#overlay-root .confirm-modal .danger-button").click()`);
    assert.equal(await gateState(), "signed-out", "locked");
    await b.evaluate("window.__releaseWrites()");
    let saved = false;
    for (let i = 0; i < 40 && !saved; i++) { saved = (await statusOnServer(board.id)) === "Done"; if (!saved) await sleep(250); }
    assert.ok(saved, "the save already sent was accepted: Lock didn't cancel it");
    await sleep(2000);
    assert.equal(await b.evaluate("window.__writes"), failedWrites + 1, "no new retry after Lock");
  });

  // Runs last: it ends the test's only session.
  test("the session ends while the kept-values warning is open: the expired screen at once, nothing asked, values gone", async () => {
    const board = await makeBoard("PE3 kept expiry");
    await openBoard("PE3 kept expiry");
    await h.makeKept("Kept Customer 2");
    await h.clickAction("lock-session");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000), "the warning is open");
    await fetch(`${base}/__test/config`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expireSessions: true }) });
    // A background board refresh (as a live update starts) is the next request: 401.
    await b.evaluate(`window.dispatchEvent(new CustomEvent("jarc-board-revalidate", { detail: { boardId: ${JSON.stringify(board.id)} } }))`);
    assert.ok(await b.waitFor("document.querySelector('main.entra-login')?.dataset.state === 'expired'", 20000), "the expired sign-in screen, without any answer to the warning");
    assert.equal(await h.dialog(), null, "the warning is gone with the page");
    assert.equal(await b.evaluate("document.querySelector('.unsaved-creates')"), null);
  });
});

describe("PE-3 pending work, temporary sign-in (no reload): the kept values are cleared on every session change", { skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b, h, board;
  const devApi = async (method, p, body) => { const r = await fetch(`${base}/api/v1${p}`, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }); return r.json(); };
  const signIn = async () => {
    assert.ok(await b.waitFor("!!document.querySelector('form[data-action=\"login-form\"] [name=\"password\"]')", 10000), "sign-in form shown");
    await b.evaluate(`(() => { const f = document.querySelector('form[data-action="login-form"]'); f.querySelector('[name="username"]').value = "medtek"; f.querySelector('[name="password"]').value = "123"; f.requestSubmit(); })()`);
    assert.ok(await b.waitFor("!!document.querySelector('.app-shell')", 10000), "signed in");
  };
  const openBoard = async () => {
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes("PE3 dev"))?.click()`);
    assert.ok(await b.waitFor("!!document.querySelector('.editable-table tbody tr td.cell')", 15000), "board loaded");
    await sleep(400);
  };
  const lockForm = () => b.evaluate("!!document.querySelector('form[data-action=\"login-form\"]')");
  // After signing in again in the same page: no Review offered, and a forced Review shows nothing.
  const assertCleared = async (what) => {
    await openBoard();
    assert.notEqual(await h.chip(), "kept", `${what}: the save status no longer offers Review`);
    await b.evaluate(`(() => { const el = document.createElement("button"); el.dataset.action = "retry-save"; el.dataset.state = "kept"; el.hidden = true; document.querySelector("#app").append(el); el.click(); el.remove(); })()`);
    await sleep(300);
    assert.equal(await b.evaluate("document.querySelector('#overlay-root .unsaved-creates')"), null, `${what}: no kept values remain`);
  };

  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "resource-server.js"), String(port)], { stdio: "ignore" });
    await waitForServer(base, { child: server });
    const ws = (await devApi("POST", "/workspaces", { name: "PE3 dev ws" })).workspace;
    board = (await devApi("POST", `/workspaces/${ws.id}/boards`, { name: "PE3 dev", columns: COLUMNS })).board;
    await devApi("POST", `/boards/${board.id}/records/batch`, { records: Array.from({ length: 3 }, (_, i) => ({ values: { serial: `R-${i}`, status: "New" } })) });
    b = await launch(BROWSER); h = harness(b);
    await b.send("Page.addScriptToEvaluateOnNewDocument", { source: FAST_TIMERS });
    await b.open(`${base}/?storage=resource`, { width: 1440, height: 900 });
    await signIn();
  });
  after(async () => { await b?.close(); server?.kill(); });

  test("manual Lock warns about the kept values (they are cleared in this sign-in mode too); after Lock anyway and signing in again they are gone", async () => {
    await openBoard();
    await h.makeKept("Dev Kept 1");
    await h.clickAction("lock-session");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000), "Lock asks first");
    const asked = await h.dialog();
    assert.equal(asked.title, "Lock and clear values JARC couldn't confirm?");
    assert.equal(asked.review, true);
    await b.evaluate(`document.querySelector("#overlay-root .confirm-modal .danger-button").click()`);
    assert.ok(await b.waitFor("!!document.querySelector('form[data-action=\"login-form\"]')", 5000), "locked");
    await signIn();
    await assertCleared("Lock");
  });

  test("the idle lock is immediate with kept values (no question) and clears them", async () => {
    await h.makeKept("Dev Kept 2");
    await b.evaluate("window.__clockOffset = (window.__clockOffset || 0) + 31 * 60000"); // 31 minutes without activity
    assert.ok(await b.waitFor("!!document.querySelector('form[data-action=\"login-form\"]')", 5000), "the idle lock shows the sign-in screen at once");
    assert.equal(await h.dialog(), null, "nothing asked");
    assert.equal(await lockForm(), true);
    await signIn();
    await assertCleared("idle lock");
  });

  test("Sign out with kept values asks; after Sign out anyway and signing in again they are gone", async () => {
    await h.makeKept("Dev Kept 3");
    await h.clickAction("request-logout");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000), "Sign out asks");
    const asked = await h.dialog();
    assert.match(asked.text, /cleared if you sign out anyway/);
    assert.match(asked.text, /Your local board data will remain on this browser\./, "the dev sign-out text stays");
    assert.equal(asked.confirm, "Sign out anyway");
    await b.evaluate(`document.querySelector("#overlay-root .confirm-modal .danger-button").click()`);
    assert.ok(await b.waitFor("!!document.querySelector('form[data-action=\"login-form\"]')", 5000), "signed out");
    await signIn();
    await assertCleared("Sign out");
  });

  test("no pending work: Lock and Sign out behave as before", async () => {
    await h.clickAction("lock-session");
    assert.ok(await b.waitFor("!!document.querySelector('form[data-action=\"login-form\"]')", 5000), "Lock locks at once");
    assert.equal(await h.dialog(), null, "nothing asked");
    await signIn();
    await h.clickAction("request-logout");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000));
    const asked = await h.dialog();
    assert.equal(asked.confirm, "Confirm", "the usual sign-out confirm");
    assert.equal(asked.review || asked.retry, false);
    assert.doesNotMatch(asked.text, /couldn't/);
  });
});
