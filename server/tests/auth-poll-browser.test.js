// FU-AUTH-POLL: once the session has ended, the tab stops its background polling (activity feed, import progress, open-board
// refresh, live updates) and shows the existing sign-in screen; polling resumes only after a successful sign-in. Before this,
// an idle tab whose session had expired kept asking for the activity feed and import progress and collected a steady trickle
// of 401s.
//   Entra (production): the server session expires → the "expired" sign-in gate, then no protected request at all.
//   Temporary sign-in (AUTH_MODE=dev): the client's own 30-minute idle lock stops the polling too; signing in resumes it.
// The page's long timers (20, 30 and 60 s) run 100× faster and its clock can be moved forward, so minutes pass in seconds.
// Local test servers on the fake MongoDB only; synthetic data. Skipped when no Chrome or Edge is installed.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");

const BROWSER = findBrowser();
const OID = "0a0a0a0a-0000-4000-8000-0000000000c3";
// Installed before any page script: the app's minute-scale timers run 100× faster (request timeouts and short timers are
// unchanged), and window.__clockOffset moves Date.now forward (the temporary sign-in's idle lock reads it).
const FAST_TIMERS = `(() => {
  const SCALED = new Set([20000, 30000, 60000]);
  const scale = (ms) => (SCALED.has(Number(ms)) ? Number(ms) / 100 : ms);
  const si = window.setInterval.bind(window), st = window.setTimeout.bind(window), now = Date.now.bind(Date);
  window.setInterval = (fn, ms, ...a) => si(fn, scale(ms), ...a);
  window.setTimeout = (fn, ms, ...a) => st(fn, scale(ms), ...a);
  Date.now = () => now() + (window.__clockOffset || 0);
})();`;

// Live updates can't use a stream (EventSource blocked, as some proxies do): the app falls back to polling, and the open
// board is refreshed by its interval (liveState isn't "live").
const NO_EVENT_SOURCE = "delete window.EventSource; window.EventSource = undefined;";

async function fastBrowser({ noEventSource = false } = {}) {
  const b = await launch(BROWSER);
  await b.send("Page.addScriptToEvaluateOnNewDocument", { source: FAST_TIMERS + (noEventSource ? NO_EVENT_SOURCE : "") });
  return b;
}
const stats = async (base) => (await fetch(`${base}/__test/stats`)).json();
// Waits (up to ms) until the server has counted at least n more requests than `from` (deterministic, no fixed sleep).
async function waitForCount(read, from, n, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if ((await read()) - from >= n) return true; await sleep(100); }
  return false;
}
// Clicks an app action the way its menu item would (the controller delegates clicks on [data-action] inside #app).
const clickAction = (b, action) => b.evaluate(`(() => { const el = document.createElement("button"); el.type = "button"; el.dataset.action = ${JSON.stringify(action)}; el.hidden = true; document.querySelector("#app").append(el); el.click(); el.remove(); })()`);
const startServer = async (script, args) => {
  const port = await freePort(), base = `http://localhost:${port}`;
  const child = spawn(process.execPath, [path.join(__dirname, "support", script), String(port), ...args], { stdio: "ignore" });
  await waitForServer(base, { child });
  return { base, child };
};

describe("FU-AUTH-POLL: an ended session stops background polling", { skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  for (const noEventSource of [false, true]) describe(`Microsoft Entra ID: the server session expires (${noEventSource ? "no live stream: fallback polling and open-board refresh" : "live stream"})`, () => {
    let server, base, b, boardId;
    const signIn = () => b.evaluate(`(async () => {
      const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json();
      const { token } = await (await fetch("/__test/id-token?oid=${OID}&name=Poll%20Tester&email=poll@example.invalid&nonce=" + start.nonce)).json();
      await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) });
    })()`);
    const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }, body: ${body ? JSON.stringify(JSON.stringify(body)) : "undefined"} }); return { status: r.status, body: await r.json().catch(() => null) }; })()`);
    const openBoard = async () => {
      await b.open(`${base}/`, { width: 1280, height: 860 });
      assert.ok(await b.waitFor("!!document.querySelector('.app-shell')", 10000), "app shown");
      await b.evaluate("[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes('Poll board'))?.click()");
      assert.ok(await b.waitFor("!!document.querySelector('.editable-table td.cell')", 10000), "board loaded");
      // The page's clock runs a minute ahead every half second, so the import tracker's once-a-minute look at every
      // workspace (which compares Date.now) happens within the test too.
      await b.evaluate("window.__clockOffset = 0; setInterval(() => { window.__clockOffset += 60000; }, 500)");
    };
    // Protected requests the page made during ms (the test's own requests are excluded by taking none meanwhile).
    const requestsDuring = async (ms) => { const a = (await stats(base)).log.length; await sleep(ms); const s = await stats(base); return s.log.slice(a); };

    before(async () => {
      ({ base, child: server } = await startServer("entra-server.js", ["shared"]));
      b = await fastBrowser({ noEventSource });
      await b.open(`${base}/api/v1/health`, { width: 1280 }); await signIn();
      const ws = (await api("POST", "/workspaces", { name: "Poll" })).body.workspace;
      const board = (await api("POST", `/workspaces/${ws.id}/boards`, { name: "Poll board", columns: [{ key: "serial", label: "Item", type: "text", required: true }] })).body.board;
      boardId = board.id;
      await api("POST", `/boards/${board.id}/records/batch`, { records: [{ values: { serial: "P-01" } }, { values: { serial: "P-02" } }] });
    });
    after(async () => { await b?.close(); server?.kill(); });
    const logLength = async () => (await stats(base)).log.length;
    const seenSince = async (from) => (await stats(base)).log.slice(from);

    test("signed in: the activity feed and import progress are polled in the background", async () => {
      await openBoard();
      const from = await logLength();
      const imports = (r) => /^GET \/workspaces\/[^/]+\/imports$/.test(r), boardRead = (r) => r.startsWith(`GET /boards/${boardId}`);
      const want = (log) => log.includes("GET /activity") && log.some(imports) && (!noEventSource || log.some(boardRead));
      const end = Date.now() + 8000; let seen = [];
      while (Date.now() < end && !want(seen)) { await sleep(100); seen = await seenSince(from); }
      assert.ok(seen.includes("GET /activity"), `activity polled (saw: ${seen.join(", ")})`);
      assert.ok(seen.some(imports), `import progress polled (saw: ${seen.join(", ")})`);
      if (noEventSource) assert.ok(seen.some(boardRead), `open board refreshed by its interval (saw: ${seen.join(", ")})`);
    });

    test("session expired with a board refresh in flight: the sign-in gate shows once, then no request (no 401) at all", async () => {
      // The board's refresh (processRemote) starts in the same moment the session ends, and once more behind the gate.
      const revalidate = `window.dispatchEvent(new CustomEvent("jarc-board-revalidate", { detail: { boardId: ${JSON.stringify(boardId)} } }))`;
      await b.evaluate(`fetch('/__test/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expireSessions: true }) }).then(() => { ${revalidate}; })`);
      assert.ok(await b.waitFor("!!document.querySelector('.entra-login')", 15000), "expired sign-in screen shown");
      await b.evaluate(`window.__gate = document.querySelector('.entra-login'); ${revalidate}`);
      await sleep(500); // a request already on its way when the gate appeared may still land
      const from = await logLength(); await sleep(3000); // ≈ 5 minutes of the page's own polling
      const after = await seenSince(from);
      assert.deepEqual(after, [], `no protected request after the gate (saw ${after.length}: ${after.slice(0, 8).join(", ")})`);
      assert.equal(await b.evaluate("window.__gate === document.querySelector('.entra-login')"), true, "the gate isn't redrawn again and again");
    });

    test("signing in again resumes the polling", async () => {
      await b.open(`${base}/api/v1/health`, { width: 1280 }); await signIn();
      await openBoard();
      const from = await logLength();
      const end = Date.now() + 8000; let seen = [];
      while (Date.now() < end && !seen.includes("GET /activity")) { await sleep(100); seen = await seenSince(from); }
      assert.ok(seen.includes("GET /activity"), `activity feed polled again (saw: ${seen.join(", ")})`);
    });

    test("Lock: the polling stops", async () => {
      await clickAction(b, "lock-session");
      assert.ok(await b.waitFor("!document.querySelector('.app-shell')", 5000), "the app is replaced by the sign-in screen");
      await sleep(500);
      const from = await logLength(); await sleep(3000);
      const after = await seenSince(from);
      assert.deepEqual(after, [], `no protected request after Lock (saw ${after.length}: ${after.slice(0, 8).join(", ")})`);
    });
  });

  describe("temporary sign-in: the client's 30-minute idle lock", () => {
    let server, base, b;
    const count = async () => (await stats(base)).requests;
    const requestsDuring = async (ms) => { const a = await count(); await sleep(ms); return (await count()) - a; };
    const polling = async (what) => { const from = await count(); assert.ok(await waitForCount(count, from, 1), what); };
    // After the sign-in screen appears: a request already on its way may land; then none for ≈ 5 minutes of polling.
    const quiet = async (what) => { await sleep(500); assert.equal(await requestsDuring(3000), 0, what); };
    const signIn = async () => {
      assert.ok(await b.waitFor("!!document.querySelector('form[data-action=\"login-form\"] [name=\"password\"]')", 10000), "sign-in form shown");
      await b.evaluate(`(() => { const f = document.querySelector('form[data-action="login-form"]'); f.querySelector('[name="username"]').value = "medtek"; f.querySelector('[name="password"]').value = "123"; f.requestSubmit(); })()`);
      assert.ok(await b.waitFor("!!document.querySelector('.app-shell')", 10000), "signed in");
    };

    before(async () => {
      ({ base, child: server } = await startServer("resource-server.js", []));
      b = await fastBrowser();
    });
    after(async () => { await b?.close(); server?.kill(); });

    test("the idle lock stops the polling; signing in again resumes it", async () => {
      await b.open(`${base}/?storage=resource`, { width: 1280, height: 860 });
      await signIn();
      await polling("polling while signed in");
      await b.evaluate("window.__clockOffset = 31 * 60000"); // 31 minutes without a click or key press
      assert.ok(await b.waitFor("!!document.querySelector('form[data-action=\"login-form\"]')", 5000), "locked: the sign-in screen shows");
      await quiet("no background request while locked");
      await signIn();
      await polling("polling resumes after signing in");
    });

    test("Lock and Sign out stop the polling too", async () => {
      await clickAction(b, "lock-session");
      assert.ok(await b.waitFor("!!document.querySelector('form[data-action=\"login-form\"]')", 5000), "Lock: the sign-in screen shows");
      await quiet("no background request after Lock");
      await signIn();
      await polling("polling resumes after signing in");
      await clickAction(b, "confirm-logout");
      assert.ok(await b.waitFor("!!document.querySelector('form[data-action=\"login-form\"]')", 5000), "Sign out: the sign-in screen shows");
      await quiet("no background request after Sign out");
    });
  });
});
