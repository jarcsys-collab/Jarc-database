// O-3 REGRESSION TESTS in the REAL app: two windows edit the same record cell; B saves first, A's stale edit is refused (409).
// Recorded follow-up (JARC-Render-Migration/05-HOTFIX-REHEARSAL-PACKAGE.md ~l.91; 06-RAILWAY-HOTFIX-RELEASE-PACKAGE.md H5):
// "A's value is silently replaced by B's value with no message". Written as a reproduction on 10df542; converted to regression
// tests for the O-1/O-3 fix (kept unsaved values, conflict save status). The server side is unchanged: version checks, 409/404,
// the all-or-nothing batch, no automatic overwrite or retry.
//
// Two headless browsers (Chrome/Edge) on the Entra test server (ACCESS_POLICY=development_shared, fake MongoDB): window A is
// "Ana Reyes", window B is "Ben Cruz". Synthetic data only; never production, never server/.env.
//
// Making the order deterministic (no timing races):
//   - A's live updates are HELD: an init script wraps EventSource so "change" events are queued while window.__holdLive is
//     true (the stream itself stays open, so A still shows "Saved · Live"). A therefore never learns of B's save before its own
//     save reaches the server. window.__releaseLive() delivers the held events afterwards.
//   - A's record PATCH is held in the page (window.fetch wrapper): mode "request" holds it BEFORE it is sent (A shows
//     "Saving…"), mode "response" sends it at once but holds the server's answer. B's save is confirmed on the server (read
//     back through the API) before A's request is released, so B's save always lands first.
//
// What each test checks. [kept] = unchanged from the 10df542 reproduction; [CHANGED] = the reproduction pinned the defect there
// and now asserts the fixed behaviour; [desired] = the reproduction's "desired" test, now matching the final UI exactly.
//   O-3 current: core — 409; the server keeps B's value; A's cell shows B's value                          [kept]
//   O-3 current: core — one conflict toast (role=status, polite) naming A's value, "Review your value", 8 s [CHANGED: was 3.5 s, generic, no action]
//   O-3 current: core — A's typed value is kept (message, Review dialog), not in the cell, never stored; no Retry [CHANGED: was discarded]
//   O-3 current: core — save status ends at "Changed by someone else · Review" (conflict)                    [CHANGED: was "Saved · Live"]
//   O-3 current: Undo after the 409 — "Nothing to undo"; B's value and A's earlier edit stay               [kept]
//   O-3 current: deleted record (404 NOT_FOUND) — row leaves; conflict "deleted"; A's value kept            [CHANGED: was "Saved · Live", value discarded]
//   O-3 current: paste of 2 cells — whole batch 409 (all-or-nothing, unchanged); both pasted values kept    [CHANGED: was both lost]
//   O-3 current: live update reaches A before A edits — A is not stale; A's save is a 200                  [kept]
//   O-3 current: live update arrives while A's stale save is in flight — same 409 path, conflict toast      [CHANGED: message text only]
//   O-3 desired: the 409 is reported as a CONFLICT, not as Saved / Error / Saving                           [desired]
//   O-3 desired: the conflict stays discoverable (status "conflict" at +9 s) and is announced               [desired]
//   O-3 desired: A's typed value is offered (save status → Review → Copy your value), never auto-applied   [desired]
//   O-3 desired: server keeps B's value; one PATCH only (no forced retry); version-checked                  [desired; already true]
//   O-3 desired: deleted record — told it was deleted; A's typed value offered                              [desired]
//   O-3 desired: paste — the conflict names how many values weren't saved; values offered                   [desired]
// The editor-open case (B's live update arrives WHILE A's cell editor is open) already has a conflict dialog with "Keep mine":
// see live-ui.test.js "CONFLICT"; it is not repeated here.
//
// Code paths: ResourceApiAdapter.commitState → recover() reads the server copy; BoardModel.rollback treats CONFLICT/NOT_FOUND
// with a reconcile as "stale": the failure is dropped (no Retry), undo is cleared, and the refused cells' typed values are copied
// (BoardModel.keptCellsOf → jarc-rollback detail.keptEdits). AppController.onRollback keeps them (keepEdits: in memory, this
// signed-in session only, cleared by stopReconnect), flashes the cell (save-refused-flash, 4 s) and toasts keptEditsMessage
// with "Review your value" (AppView.toast: 8 s with an action); the save status shows "conflict" until Review or Forget.
// Skipped when no Chrome or Edge is installed (set JARC_TEST_BROWSER to use a specific one).
const { test, describe, before, after, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");

const BROWSER = findBrowser();
const OIDS = { ana: "0a0a0a0a-0000-4000-8000-0000000003a1", ben: "0b0b0b0b-0000-4000-8000-0000000003b2" };
const COLUMNS = [
  { key: "serial", label: "Item", type: "text", required: true },
  { key: "status", label: "Status", type: "status", options: ["New", "Doing", "Done"] },
  { key: "qty", label: "Qty", type: "number" },
  { key: "notes", label: "Notes", type: "text" }
];
// AppController.keptEditsMessage (a stale cell change) and the save status label of the "conflict" state.
const CONFLICT = (serial, typed) => `Conflict: someone else changed ${serial} first, so JARC shows their version. Your value for Notes (“${typed}”) is kept in this tab until you lock or sign out.`;
const DELETED = (serial, typed) => `Conflict: someone else deleted ${serial} first. Your value for Notes (“${typed}”) is kept in this tab until you lock or sign out.`;
const CONFLICT_MANY = (n) => `Conflict: someone else changed one or more of these records first, so JARC shows their version. Your ${n} unsaved values are kept in this tab until you lock or sign out.`;
const CONFLICT_STATUS = "Changed by someone else · Review";

// Window A only: "change" events of the live stream are queued while window.__holdLive is true (installed on every new document).
const HOLD_LIVE = `(() => {
  const Real = window.EventSource; if (!Real) return;
  window.__holdLive = false; window.__liveHeld = [];
  window.__releaseLive = () => { window.__holdLive = false; for (const run of window.__liveHeld.splice(0)) run(); };
  window.EventSource = class extends Real {
    addEventListener(type, fn, options) {
      if (type !== "change") return super.addEventListener(type, fn, options);
      return super.addEventListener(type, (event) => { if (window.__holdLive) window.__liveHeld.push(() => fn.call(this, event)); else fn.call(this, event); }, options);
    }
  };
})();`;

describe("O-3: a stale cell edit after another window saved first (real app, two headless browsers)", { skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, ana, ben, ws, board;
  const signIn = (b, who, name) => b.evaluate(`(async () => {
    const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json();
    const { token } = await (await fetch("/__test/id-token?oid=${OIDS[who]}&name=${encodeURIComponent(name)}&email=${who}.o3@example.invalid&nonce=" + start.nonce)).json();
    await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) });
  })()`);
  const api = (b, method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); return { status: r.status, body: r.status === 204 ? null : await r.json() }; })()`);
  const cellSel = (serial, key) => `tr:has([aria-label="Item: ${serial}"]) td[data-column-key="${key}"]`;
  const cellText = (b, serial, key) => b.evaluate(`document.querySelector(${JSON.stringify(cellSel(serial, key) + " .cell-display")})?.textContent.trim() ?? null`);
  const record = async (serial) => (await api(ben, "GET", `/boards/${board.id}/records?limit=200`)).body.items.find((r) => r.values.serial === serial) || null;
  const waitServer = async (serial, check, ms = 8000) => { const end = Date.now() + ms; let r = null; while (Date.now() < end) { r = await record(serial); if (check(r)) return r; await sleep(150); } return r; };
  const saveState = (b) => b.evaluate("(() => { const s = document.querySelector('.save-state'); return { state: s?.dataset.state ?? null, text: (s?.textContent || '').trim(), label: s?.getAttribute('aria-label') || '' }; })()");
  const openBoard = async (b) => {
    await b.motionPreference("no-preference"); // toasts leave after their normal time (reduced motion only skips the fade)
    await b.open(`${base}/`, { width: 1440, height: 900 });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000), "app shown");
    await b.evaluate("[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes('O3 board'))?.click()");
    assert.ok(await b.waitFor("!!document.querySelector('.editable-table tbody tr td.cell')", 15000), "board loaded");
    assert.ok(await b.waitFor("document.querySelector('.save-state')?.dataset.state === 'live'", 8000), "live updates connected");
    await sleep(800); // the board's own revalidation (saved copy) is over before anything changes
  };
  // A text cell edited the way a person does it: click, type, Enter.
  const editText = async (b, serial, key, value) => {
    await b.evaluate(`document.querySelector(${JSON.stringify(cellSel(serial, key) + " .cell-display")}).click()`);
    assert.ok(await b.waitFor("!!document.querySelector('td.is-editing .cell-input')", 3000), `editor open on ${serial} ${key}`);
    await b.evaluate(`(() => { const i = document.querySelector('td.is-editing .cell-input'); i.value = ${JSON.stringify(value)}; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
  };
  // Record PATCHes (one record: PATCH /records/:id; several: PATCH /boards/:id/records) are logged in window.__patches.
  // mode "request": held before being sent; "response": sent, the answer held; "observe": only logged.
  const watchPatches = (b, mode) => b.evaluate(`(() => {
    window.__realFetch = window.__realFetch || window.fetch;
    window.__patches = []; let release; const gate = new Promise((r) => { release = r; }); window.__releasePatch = () => release();
    window.fetch = (u, i) => {
      const p = new URL(String(u), location.href).pathname;
      if (i?.method === "PATCH" && /\\/records(\\/[0-9a-f]{24})?$/.test(p)) {
        const entry = { path: p, body: (() => { try { return JSON.parse(i.body); } catch { return null; } })(), serverStatus: null, status: null, at: null };
        window.__patches.push(entry);
        const sent = ${mode === "request" ? "gate.then(() => window.__realFetch(u, i))" : "window.__realFetch(u, i)"};
        return sent.then((r) => { entry.serverStatus = r.status; return ${mode === "response" ? "gate.then(() => r)" : "r"}; }).then((r) => { entry.status = r.status; entry.at = performance.now(); return r; });
      }
      return window.__realFetch(u, i);
    };
  })()`);
  const patches = (b) => b.evaluate("window.__patches || []");
  // Samples the save status and every toast (text, role, aria-live of its region, buttons, when added / removed) every 25 ms.
  const startObserver = (b) => b.evaluate(`(() => {
    clearInterval(window.__obsTimer);
    document.querySelectorAll('#toast-region .toast').forEach((t) => t.remove());
    const obs = window.__obs = { states: [], toasts: [] }; const seen = new Map();
    const tick = () => {
      const s = document.querySelector('.save-state'), state = s?.dataset.state ?? null, last = obs.states[obs.states.length - 1];
      if (!last || last.state !== state) obs.states.push({ state, text: (s?.textContent || '').trim(), label: s?.getAttribute('aria-label') || '', at: performance.now() });
      for (const el of document.querySelectorAll('#toast-region .toast')) if (!seen.has(el)) {
        const e = { text: (el.firstChild?.nodeType === 3 ? el.firstChild.textContent : el.textContent).trim(), role: el.getAttribute('role'), live: el.closest('[aria-live]')?.getAttribute('aria-live') || null, kind: el.dataset.kind || null, buttons: [...el.querySelectorAll('button')].map((x) => x.textContent.trim()), added: performance.now(), removed: null };
        seen.set(el, e); obs.toasts.push(e);
      }
      for (const [el, e] of seen) { if (e.kind === null && el.dataset.kind) e.kind = el.dataset.kind; if (!el.isConnected && e.removed === null) e.removed = performance.now(); }
    };
    tick(); window.__obsTimer = setInterval(tick, 25);
  })()`);
  const observed = (b) => b.evaluate("window.__obs");
  const now = (b) => b.evaluate("performance.now()");
  // Where a typed value could still be found by the person: visible text, any input, titles / labels; and (reported only) storage.
  const valueFound = (b, v) => b.evaluate(`(() => { const v = ${JSON.stringify(v)};
    return { text: document.body.innerText.includes(v), inputs: [...document.querySelectorAll('input, textarea')].some((i) => String(i.value).includes(v)),
      labels: [...document.querySelectorAll('[title],[aria-label]')].some((e) => ((e.getAttribute('title') || '') + ' ' + (e.getAttribute('aria-label') || '')).includes(v)),
      storage: (() => { try { return JSON.stringify({ ...localStorage }).includes(v) || JSON.stringify({ ...sessionStorage }).includes(v); } catch { return false; } })() }; })()`);
  const retryOffered = (b) => b.evaluate("[...document.querySelectorAll('#toast-region button, #overlay-root button')].some((x) => /retry/i.test(x.textContent)) || document.querySelector('.save-state')?.dataset.state === 'error'");
  // The notice the 409 produced: the save-error toast shown after it (else the first toast after it, other than paste/undo notes).
  const noticeOf = (obs, at) => { const after = obs.toasts.filter((t) => t.added >= at - 50); return after.find((t) => t.kind === "save-error") || after.find((t) => !/^Pasted |^Nothing to undo/.test(t.text)) || null; };
  const statesAfter = (obs, at) => obs.states.filter((s) => s.at >= at - 50).map((s) => s.state);

  // Waits until `lateMs` after the 409 (the observer keeps sampling meanwhile) and returns A's save status then.
  const late = async (at, lateMs) => {
    await ana.waitFor(`performance.now() >= ${at + lateMs}`, lateMs + 2000);
    const elapsed = (await now(ana)) - at;
    return { elapsed, ...(await saveState(ana)) };
  };

  // THE CORE SCENARIO: A types a value in a text cell; A's request is held (A shows "Saving…"); B types another value in the
  // same cell and B's save is confirmed on the server; A's request is released → 409 → what A sees.
  async function staleCellEdit({ serial, aValue, bValue, beforeEdit = null, lateMs = 9000 }) {
    await openBoard(ana); await openBoard(ben);
    if (beforeEdit) await beforeEdit();
    const r0 = await record(serial);
    await ana.evaluate("window.__holdLive = true");
    await startObserver(ana);
    await watchPatches(ana, "request");
    await editText(ana, serial, "notes", aValue);
    assert.ok(await ana.waitFor("(window.__patches || []).length === 1", 5000), "A's save was made (held before sending)");
    const pending = await saveState(ana);
    await editText(ben, serial, "notes", bValue);
    const rB = await waitServer(serial, (r) => r?.values.notes === bValue);
    assert.equal(rB?.values.notes, bValue, "precondition: B's save is on the server first");
    assert.equal(rB.version, r0.version + 1, "precondition: B's save is the only write so far");
    await ana.evaluate("window.__releasePatch()");
    assert.ok(await ana.waitFor("window.__patches[0].status !== null", 8000), "A's stale save was answered");
    const at = (await patches(ana))[0].at;
    const flashed = await ana.waitFor(`!!document.querySelector(${JSON.stringify(cellSel(serial, "notes"))})?.classList.contains('save-refused-flash')`, 2000);
    await ana.waitFor("document.querySelector('.save-state')?.dataset.state !== 'saving' && document.querySelectorAll('#toast-region .toast').length > 0", 6000);
    await sleep(300);
    const settled = { cell: await cellText(ana, serial, "notes"), ...(await saveState(ana)), found: await valueFound(ana, aValue), retry: await retryOffered(ana), overlay: await ana.evaluate("document.querySelector('#overlay-root')?.innerText.trim() || ''") };
    // B's live update (held until now) reaches A.
    await ana.evaluate("window.__releaseLive()"); await sleep(1500);
    const afterLive = { cell: await cellText(ana, serial, "notes"), found: await valueFound(ana, aValue) };
    const lateState = await late(at, lateMs);
    return { r0, rB, pending, at, flashed, settled, afterLive, late: lateState, obs: await observed(ana), patches: await patches(ana), server: await record(serial), aValue, bValue, serial };
  }
  let coreRun = null;
  const core = () => (coreRun ||= staleCellEdit({ serial: "R-01", aValue: "A-typed-0101", bValue: "B-saved-0101" }));

  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port), "shared"], { stdio: "ignore" });
    await waitForServer(base, { child: server });
    ana = await launch(BROWSER); ben = await launch(BROWSER);
    await ana.send("Page.addScriptToEvaluateOnNewDocument", { source: HOLD_LIVE });
    await ana.open(`${base}/api/v1/health`, { width: 1440 }); await signIn(ana, "ana", "Ana Reyes");
    await ben.open(`${base}/api/v1/health`, { width: 1440 }); await signIn(ben, "ben", "Ben Cruz");
    ws = (await api(ana, "POST", "/workspaces", { name: "O3 conflicts" })).body.workspace;
    board = (await api(ana, "POST", `/workspaces/${ws.id}/boards`, { name: "O3 board", columns: COLUMNS })).body.board;
    await api(ana, "POST", `/boards/${board.id}/records/batch`, { records: Array.from({ length: 30 }, (_, i) => ({ values: { serial: `R-${String(i).padStart(2, "0")}`, status: "New", qty: String(i) } })) });
  });
  after(async () => { await ana?.close(); await ben?.close(); server?.kill(); });
  afterEach(async () => {
    for (const b of [ana, ben]) { if (!b) continue; try { await b.evaluate("(() => { window.__releasePatch?.(); window.__releaseLive?.(); if (window.__realFetch) window.fetch = window.__realFetch; })()"); } catch { /* page gone */ } }
  });

  // ---------------------------------------------------------------------------------------------------------------------
  // "current" behaviour: what was already correct on 10df542 [kept], and the fixed behaviour where 10df542 had the defect [CHANGED]
  // ---------------------------------------------------------------------------------------------------------------------

  test("O-3 current: core — A's stale save is refused (409); the server keeps B's value; A's cell shows B's value", async (t) => {
    const c = await core();
    assert.equal(c.patches.length, 1, "A sent one save");
    assert.equal(c.patches[0].status, 409, "A's stale save was refused with 409");
    assert.equal(c.patches[0].body?.expectedVersion, c.r0.version, "A's save carried the version A had read (stale)");
    assert.equal(c.server.values.notes, c.bValue, "the server keeps B's value");
    assert.equal(c.server.version, c.r0.version + 1, "nothing written after B's save");
    assert.equal(c.pending.state, "saving", "while A's save was on its way, A saw Saving…");
    assert.equal(c.settled.cell, c.bValue, "A's cell now shows B's value");
    assert.equal(c.afterLive.cell, c.bValue, "and still does once B's live update arrives");
    assert.ok(c.flashed, "A's cell is marked (save-refused-flash) for a few seconds");
    t.diagnostic(`A's cell: typed "${c.aValue}" → shows "${c.settled.cell}"; server "${c.server.values.notes}" v${c.server.version}`);
  });

  // [CHANGED] 10df542: a generic "changed by another user" toast, 3.5 s, no action, the word "conflict" never used.
  test("O-3 current: core — one conflict toast (role=status, polite) naming A's value, with 'Review your value', shown 8 s", async (t) => {
    const c = await core();
    const notice = noticeOf(c.obs, c.at);
    assert.ok(notice, "a message is shown");
    t.diagnostic(`notice: "${notice.text}" role=${notice.role} aria-live=${notice.live} kind=${notice.kind} buttons=${JSON.stringify(notice.buttons)} visible ${notice.removed === null ? "still" : Math.round(notice.removed - notice.added) + " ms"}`);
    assert.equal(notice.text, CONFLICT(c.serial, c.aValue));
    assert.equal(notice.role, "status", "role=status (announced politely)");
    assert.equal(notice.live, "polite", "inside the aria-live=polite toast region");
    assert.equal(notice.kind, "save-error");
    assert.deepEqual(notice.buttons, ["Review your value"], "Review only: no Retry, no Undo, no 'apply mine'");
    assert.equal(c.obs.toasts.filter((x) => x.added >= c.at - 50 && x.kind === "save-error").length, 1, "one message");
    assert.ok(notice.removed !== null, "the toast leaves by itself (the save status keeps the conflict)");
    const shown = notice.removed - notice.added;
    assert.ok(shown >= 7500 && shown <= 10000, `shown ${Math.round(shown)} ms (AppView.toast with an action: 8 s + fade)`);
    assert.doesNotMatch(notice.text, /couldn't save|wasn't saved/i, "a conflict, not a failed save");
  });

  // [CHANGED] 10df542: A's typed value was discarded (nowhere on the page, no copy).
  test("O-3 current: core — A's typed value is kept (named in the message), never in the cell or browser storage; no Retry", async (t) => {
    const c = await core();
    t.diagnostic(`A's value found after the 409: ${JSON.stringify(c.settled.found)}; after B's live update: ${JSON.stringify(c.afterLive.found)}; overlay: ${JSON.stringify(c.settled.overlay)}`);
    assert.equal(c.settled.found.text, true, "named in the conflict message");
    assert.equal(c.settled.found.inputs, false, "not put into any input");
    assert.equal(c.settled.found.storage, false, "never stored in the browser (localStorage / sessionStorage)");
    assert.equal(c.settled.cell, c.bValue, "the cell shows B's (the server's) value");
    assert.equal(c.afterLive.cell, c.bValue, "also after B's live update");
    assert.equal(c.afterLive.found.storage, false);
    assert.equal(c.settled.retry, false, "no Retry offered (BoardModel.rollback drops the failed attempt)");
    assert.equal(c.settled.overlay, "", "no dialog opens by itself");
  });

  // [CHANGED] 10df542: the status went Saving… → "Saved · Live".
  test("O-3 current: core — the save status goes Saving… → 'Changed by someone else · Review' (conflict) and stays (never Saved, Error or Unconfirmed)", async (t) => {
    const c = await core();
    const after409 = statesAfter(c.obs, c.at);
    t.diagnostic(`save status: ${JSON.stringify(c.obs.states.map((s) => s.state))}; after the 409: ${JSON.stringify(after409)} ("${c.settled.text}"); at +${Math.round(c.late.elapsed)} ms: ${c.late.state}`);
    assert.ok(c.obs.states.some((s) => s.state === "saving" && s.at < c.at), "Saving… while A's save was on its way");
    assert.equal(c.settled.state, "conflict");
    assert.equal(c.settled.text, CONFLICT_STATUS);
    assert.match(c.settled.label, /Someone else changed or deleted a record before your change was saved/);
    assert.equal(c.late.state, "conflict", "still shown 9 s later (until Review or Forget)");
    for (const bad of ["error", "unconfirmed", "live", "saved"]) assert.ok(!after409.includes(bad), `never '${bad}'`);
  });

  test("O-3 current: Undo after the 409 says 'Nothing to undo'; B's value stays, and A's earlier saved edit is no longer undoable", async (t) => {
    const c = await staleCellEdit({
      serial: "R-05", aValue: "A-typed-0505", bValue: "B-saved-0505", lateMs: 1000,
      // A first makes an ordinary, saved edit (Qty of R-06), so Undo had something before the conflict.
      beforeEdit: async () => { await editText(ana, "R-06", "qty", "606"); assert.equal((await waitServer("R-06", (r) => r?.values.qty === "606"))?.values.qty, "606", "A's earlier edit saved"); await sleep(400); }
    });
    assert.equal(c.patches[0].status, 409);
    await ana.evaluate("document.activeElement?.blur()");
    await ana.evaluate("document.querySelectorAll('#toast-region .toast').forEach((t) => t.remove())");
    await ana.evaluate("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true }))");
    assert.ok(await ana.waitFor("[...document.querySelectorAll('#toast-region .toast')].some((t) => t.textContent.includes('Nothing to undo'))", 3000), "Ctrl+Z: Nothing to undo");
    await sleep(800);
    assert.equal(await cellText(ana, "R-05", "notes"), c.bValue, "A's cell still shows B's value");
    assert.equal((await record("R-05")).values.notes, c.bValue, "the server keeps B's value");
    assert.equal(await cellText(ana, "R-06", "qty"), "606", "A's earlier edit is not undone");
    assert.equal((await record("R-06")).values.qty, "606");
    assert.equal((await patches(ana)).length, 1, "Undo sent nothing");
    t.diagnostic("undo history was cleared by the conflict (BoardModel.rollback → clearUndoForRemote), including A's earlier, unrelated edit");
  });

  // [CHANGED] 10df542: "deleted by another user", status "Saved · Live", A's typed value discarded.
  test("O-3 current: B deleted the record first — A's edit gets 404; the row leaves A's board; conflict 'deleted'; A's value kept; nothing recreated", async (t) => {
    await openBoard(ana); await openBoard(ben);
    const r = await record("R-15");
    await ana.evaluate("window.__holdLive = true");
    await startObserver(ana); await watchPatches(ana, "observe");
    assert.ok([200, 204].includes((await api(ben, "DELETE", `/records/${r.id}?expectedVersion=${r.version}`)).status), "B deleted it");
    await editText(ana, "R-15", "notes", "A-typed-1515");
    assert.ok(await ana.waitFor("window.__patches.length === 1 && window.__patches[0].status !== null", 8000), "A's save answered");
    const p = (await patches(ana))[0];
    assert.equal(p.status, 404, "NOT_FOUND");
    assert.ok(await ana.waitFor("!document.querySelector('[aria-label=\"Item: R-15\"]')", 5000), "the row left A's board");
    await ana.waitFor("document.querySelectorAll('#toast-region .toast').length > 0", 4000); await sleep(300);
    const obs = await observed(ana), notice = noticeOf(obs, p.at), found = await valueFound(ana, "A-typed-1515"), state = await saveState(ana);
    t.diagnostic(`notice: ${JSON.stringify(notice)}; save status: ${state.state}; A's value found: ${JSON.stringify(found)}`);
    assert.equal(notice?.text, DELETED("R-15", "A-typed-1515"));
    assert.deepEqual(notice?.buttons, ["Review your value"]);
    assert.equal(state.state, "conflict");
    assert.equal(state.text, CONFLICT_STATUS);
    assert.equal(found.text, true, "A's typed value is named in the message");
    assert.equal(found.storage, false, "never stored in the browser");
    await ana.evaluate("window.__releaseLive()"); await sleep(2000);
    assert.equal(await record("R-15"), null, "never created again");
    assert.equal((await patches(ana)).length, 1, "nothing re-sent");
  });

  // [CHANGED] 10df542: both pasted values were lost (the non-conflicting one too). The batch stays all-or-nothing on the server.
  test("O-3 current: paste of two cells while B changed one — the whole batch is refused (409); both pasted values are kept and offered", async (t) => {
    await openBoard(ana); await openBoard(ben);
    // The row below R-10 in A's table: the paste's second line goes there.
    const second = await ana.evaluate(`(() => { const trs = [...document.querySelectorAll('.editable-table tbody tr[data-record-context]')]; const i = trs.findIndex((tr) => tr.querySelector('[aria-label="Item: R-10"]')); return trs[i + 1]?.querySelector('[aria-label^="Item: "]')?.getAttribute('aria-label').slice(6) || null; })()`);
    assert.ok(second, "a row below R-10");
    const [r10, r2] = [await record("R-10"), await record(second)];
    await ana.evaluate("window.__holdLive = true");
    await startObserver(ana); await watchPatches(ana, "request");
    await ana.evaluate(`document.querySelector(${JSON.stringify(cellSel("R-10", "notes") + " .cell-display")}).focus()`);
    await ana.evaluate(`(() => { const dt = new DataTransfer(); dt.setData("text/plain", "A-paste-1010\\nA-paste-next"); document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })); })()`);
    assert.ok(await ana.waitFor("(window.__patches || []).length === 1", 5000), "A's paste was saved as one request (held)");
    await editText(ben, second, "notes", "B-saved-next");
    assert.equal((await waitServer(second, (r) => r?.values.notes === "B-saved-next"))?.values.notes, "B-saved-next", "B saved first");
    await ana.evaluate("window.__releasePatch()");
    assert.ok(await ana.waitFor("window.__patches[0].status !== null", 8000));
    const p = (await patches(ana))[0];
    await ana.waitFor("document.querySelector('.save-state')?.dataset.state !== 'saving' && document.querySelectorAll('#toast-region .toast[data-kind=\"save-error\"]').length > 0", 6000); await sleep(400);
    const obs = await observed(ana), notice = noticeOf(obs, p.at);
    const shown = [await cellText(ana, "R-10", "notes"), await cellText(ana, second, "notes")];
    const found = [await valueFound(ana, "A-paste-1010"), await valueFound(ana, "A-paste-next")];
    t.diagnostic(`batch PATCH ${p.path} → ${p.status} (${p.body?.items?.length} items); notice: ${JSON.stringify(notice)}; A's cells: ${JSON.stringify(shown)}; pasted values found: ${JSON.stringify(found)}; save status: ${(await saveState(ana)).state}`);
    assert.match(p.path, /\/boards\/[0-9a-f]{24}\/records$/, "one batch request");
    assert.equal(p.status, 409);
    assert.equal(notice?.text, CONFLICT_MANY(2), "a conflict, with how many values weren't saved");
    assert.deepEqual(notice?.buttons, ["Review your values"]);
    assert.ok(!String(shown[0]).includes("A-paste"), "A's table: R-10 shows its saved (empty) value — nothing is applied by itself");
    assert.equal(shown[1], "B-saved-next", "the conflicting cell shows B's value");
    assert.equal(found[0].storage || found[1].storage, false, "never stored in the browser");
    // Review lists both pasted values (yours) with what the board has now.
    await ana.evaluate(`[...document.querySelectorAll('#toast-region .toast[data-kind="save-error"] button')].find((x) => x.textContent.trim() === "Review your values")?.click()`);
    assert.ok(await ana.waitFor("!!document.querySelector('#overlay-root .kept-edits')", 3000), "the Review dialog opened");
    const review = await ana.evaluate("document.querySelector('#overlay-root .kept-edits').innerText");
    t.diagnostic(`Review: ${JSON.stringify(review)}`);
    for (const v of ["A-paste-1010", "A-paste-next", "B-saved-next"]) assert.ok(review.includes(v), `Review shows ${v}`);
    assert.equal(await ana.evaluate("document.querySelectorAll('#overlay-root .kept-edit').length"), 2, "one entry per refused cell");
    assert.equal((await saveState(ana)).state, "kept", "after Review: the values stay offered ('kept'), the conflict is acknowledged");
    await ana.evaluate("document.querySelector('#overlay-root [data-action=\"close-overlay\"]')?.click()");
    await ana.evaluate("window.__releaseLive()"); await sleep(1500);
    const [s10, s2] = [await record("R-10"), await record(second)];
    assert.ok(!s10.values.notes, "the server has nothing from A's paste for R-10 (the batch is all-or-nothing)");
    assert.equal(s10.version, r10.version, "R-10 untouched");
    assert.equal(s2.values.notes, "B-saved-next", "B's value kept");
    assert.equal(s2.version, r2.version + 1);
    assert.equal((await patches(ana)).length, 1, "nothing re-sent");
  });

  test("O-3 current: when B's live update reaches A BEFORE A edits, A is not stale — A sees B's value, and A's own edit saves (200)", async (t) => {
    await openBoard(ana); await openBoard(ben);
    await editText(ben, "R-20", "notes", "B-saved-2020");
    assert.ok(await ana.waitFor(`document.querySelector(${JSON.stringify(cellSel("R-20", "notes"))})?.textContent.trim() === "B-saved-2020"`, 8000), "A sees B's value (live update)");
    const rB = await record("R-20");
    await startObserver(ana); await watchPatches(ana, "observe");
    await editText(ana, "R-20", "notes", "A-typed-2020");
    assert.ok(await ana.waitFor("window.__patches.length === 1 && window.__patches[0].status !== null", 8000));
    const p = (await patches(ana))[0];
    assert.equal(p.status, 200, "no conflict: A's save was based on B's version");
    assert.equal(p.body?.expectedVersion, rB.version);
    assert.equal((await record("R-20")).values.notes, "A-typed-2020", "A overwrote B's value knowingly (A had seen it)");
    await sleep(500);
    assert.equal((await observed(ana)).toasts.filter((x) => x.kind === "save-error").length, 0, "no error message");
    t.diagnostic("the 'B arrives while A's editor is open' case shows the existing conflict dialog (live-ui.test.js CONFLICT)");
  });

  // [CHANGED] message text only (10df542: "changed by another user").
  test("O-3 current: B's live update arriving while A's stale save is in flight does not preempt it — the same 409 path", async (t) => {
    await openBoard(ana); await openBoard(ben);
    const r0 = await record("R-25");
    await ana.evaluate("window.__holdLive = true");
    await editText(ben, "R-25", "notes", "B-saved-2525");
    assert.equal((await waitServer("R-25", (r) => r?.values.notes === "B-saved-2525"))?.values.notes, "B-saved-2525", "B saved first");
    await startObserver(ana); await watchPatches(ana, "response");
    await editText(ana, "R-25", "notes", "A-typed-2525");
    assert.ok(await ana.waitFor("window.__patches.length === 1 && window.__patches[0].serverStatus !== null", 8000), "the server answered A (answer held)");
    assert.equal((await patches(ana))[0].serverStatus, 409);
    // B's live update reaches A now, before A's app sees the 409.
    await ana.evaluate("window.__releaseLive()"); await sleep(1500);
    const mid = { cell: await cellText(ana, "R-25", "notes"), state: (await saveState(ana)).state, toasts: (await observed(ana)).toasts.length };
    t.diagnostic(`with the 409 held and B's live update delivered: A's cell "${mid.cell}", status ${mid.state}, toasts ${mid.toasts} (AppController.processRemote waits while a save is pending)`);
    await ana.evaluate("window.__releasePatch()");
    assert.ok(await ana.waitFor("window.__patches[0].status !== null", 5000));
    const at = (await patches(ana))[0].at;
    await ana.waitFor("document.querySelector('.save-state')?.dataset.state !== 'saving' && document.querySelectorAll('#toast-region .toast').length > 0", 6000); await sleep(1200);
    const notice = noticeOf(await observed(ana), at);
    t.diagnostic(`after the 409: notice ${JSON.stringify(notice?.text)}, A's cell "${await cellText(ana, "R-25", "notes")}"`);
    assert.equal(notice?.text, CONFLICT("R-25", "A-typed-2525"));
    assert.equal((await saveState(ana)).state, "conflict");
    assert.equal(await cellText(ana, "R-25", "notes"), "B-saved-2525");
    const s = await record("R-25");
    assert.equal(s.values.notes, "B-saved-2525", "the server keeps B's value");
    assert.equal(s.version, r0.version + 1);
  });

  // ---------------------------------------------------------------------------------------------------------------------
  // DESIRED behaviour (failed on 10df542; now matched to the final UI exactly)
  // ---------------------------------------------------------------------------------------------------------------------

  test("O-3 desired: the 409 is reported as a CONFLICT — distinct from a confirmed save, a failed save and a pending save", async (t) => {
    const c = await core();
    const notice = noticeOf(c.obs, c.at), after409 = statesAfter(c.obs, c.at);
    t.diagnostic(`notice ${JSON.stringify(notice?.text)}; save status after the 409: ${JSON.stringify(after409)} ("${c.settled.text}")`);
    assert.ok(notice && after409.includes("conflict"), "a message and the save status");
    assert.match(notice.text, /^Conflict: /, "the message names a conflict");
    assert.equal(c.settled.state, "conflict"); assert.equal(c.settled.text, CONFLICT_STATUS, "the save status names it too");
    assert.ok(!["live", "saved", "polling", "reconnecting"].includes(c.settled.state), `not shown as a confirmed save (status is '${c.settled.state}': "${c.settled.text}")`);
    assert.notEqual(c.settled.state, "saving", "not pending");
    assert.ok(!after409.includes("error") && !/couldn't save|wasn't saved/i.test(notice?.text || ""), "not a failed save (nothing was lost on the server: B's value stands)");
  });

  test("O-3 desired: the conflict notice stays discoverable (≥ 8 s or until dismissed) and is announced", async (t) => {
    const c = await core();
    const notice = noticeOf(c.obs, c.at);
    const lasted = notice ? (notice.removed === null ? Infinity : notice.removed - notice.added) : 0;
    t.diagnostic(`notice lasted ${lasted === Infinity ? "until now" : Math.round(lasted) + " ms"}; save status at +${Math.round(c.late.elapsed)} ms: ${c.late.state}`);
    assert.ok(notice && (["status", "alert"].includes(notice.role) || notice.live), "announced (role=status/alert or a live region)");
    assert.ok(lasted >= 7500, `the toast (with its action) stays about 8 s (${Math.round(lasted)} ms)`);
    assert.equal(c.late.state, "conflict", `still discoverable after the toast left: the save status at +${Math.round(c.late.elapsed)} ms`);
    assert.equal(c.late.text, CONFLICT_STATUS);
    assert.equal(await ana.evaluate("document.querySelector('.save-state')?.getAttribute('aria-live')"), "polite", "the save status is a polite live region");
  });

  test("O-3 desired: A's typed value is kept and offered ('show' / 'copy your value'), and never auto-applied", async (t) => {
    // Its own run (the shared core run's page was replaced by later tests): the kept list lives only in that page.
    const c = await staleCellEdit({ serial: "R-08", aValue: "A-typed-0808", bValue: "B-saved-0808" });
    // Shown directly (in the message, a dialog, the save status)? Otherwise a control that offers it.
    let found = await valueFound(ana, c.aValue), control = null;
    if (!found.text && !found.inputs && !found.labels) {
      await ana.evaluate(`(() => { window.__copied = []; try { navigator.clipboard.writeText = (x) => { window.__copied.push(String(x)); return Promise.resolve(); }; } catch { /* none */ } document.addEventListener('copy', () => window.__copied.push(String(window.getSelection())), { once: true }); })()`);
      control = await ana.evaluate(`(() => { const re = /(your|my) (value|change|edit|text|version)|copy|review|compare/i; const el = [...document.querySelectorAll('#toast-region button, #toast-region a, #overlay-root button, #overlay-root a, .save-state')].find((x) => re.test([x.textContent, x.getAttribute('aria-label'), x.getAttribute('title')].join(' '))); if (!el) return null; const text = (el.textContent || el.getAttribute('aria-label') || '').trim(); el.click(); return text; })()`); // read before the click: opening Review ends the "conflict" status (asserted below)
      await sleep(600);
      found = await valueFound(ana, c.aValue);
    }
    t.diagnostic(`control: ${JSON.stringify(control)}; found: ${JSON.stringify(found)}`);
    // The toast has left by now (core: +9 s): the save status is the way in. Review shows "your value" and "now", and copies it.
    assert.equal(control, CONFLICT_STATUS, "offered from the save status");
    assert.ok(found.text, `A's typed value "${c.aValue}" is shown in Review`);
    const review = await ana.evaluate("document.querySelector('#overlay-root .kept-edits')?.innerText || ''");
    assert.match(review, /Values JARC didn't save/);
    assert.ok(review.includes(c.aValue) && review.includes(c.bValue), `Review shows A's value and B's (now): ${JSON.stringify(review)}`);
    await ana.evaluate("document.querySelector('#overlay-root [data-action=\"kept-edit-copy\"]')?.click()");
    await sleep(400);
    const copied = await ana.evaluate("window.__copied || []"), shownAfterCopy = await ana.evaluate("document.querySelector('#overlay-root')?.innerText || ''");
    t.diagnostic(`copied: ${JSON.stringify(copied)}`);
    assert.ok(copied.includes(c.aValue) || shownAfterCopy.includes(c.aValue), "Copy your value copies exactly the typed value (or shows it when the clipboard is unavailable)");
    assert.equal((await saveState(ana)).state, "kept", "Review acknowledged the conflict; the value stays offered until Forget");
    await ana.evaluate("document.querySelector('#overlay-root [data-action=\"close-overlay\"]')?.click()");
    await sleep(500);
    const s = await record(c.serial);
    assert.equal(s.values.notes, c.bValue, "never auto-applied: the server keeps B's value");
    assert.equal(s.version, c.r0.version + 1, "no write");
    assert.equal(await cellText(ana, c.serial, "notes"), c.bValue, "A's cell shows the server's (B's) value until A chooses");
  });

  test("O-3 desired: the server keeps B's value — no automatic overwrite, no forced retry, version checks intact (already true)", async (t) => {
    const c = await core();
    const s = await record(c.serial);
    t.diagnostic(`PATCHes from A: ${c.patches.length}; expectedVersion ${c.patches[0]?.body?.expectedVersion} (read v${c.r0.version}); server v${s.version}`);
    assert.equal(s.values.notes, c.bValue);
    assert.equal(s.version, c.r0.version + 1, "only B's write");
    assert.equal(c.patches.length, 1, "A's change was sent once, never again by itself (≈ 11 s observed)");
    assert.equal(c.patches[0].body?.expectedVersion, c.r0.version, "A's write carried its version and was checked");
    assert.equal(c.patches[0].status, 409);
  });

  test("O-3 desired: deleted record — A is told it was deleted and A's typed value is offered (never re-created)", async (t) => {
    await openBoard(ana); await openBoard(ben);
    const r = await record("R-16");
    await ana.evaluate("window.__holdLive = true");
    await startObserver(ana); await watchPatches(ana, "observe");
    await api(ben, "DELETE", `/records/${r.id}?expectedVersion=${r.version}`);
    await editText(ana, "R-16", "notes", "A-typed-1616");
    assert.ok(await ana.waitFor("window.__patches.length === 1 && window.__patches[0].status !== null", 8000));
    await ana.waitFor("document.querySelectorAll('#toast-region .toast').length > 0", 4000); await sleep(300);
    const notice = noticeOf(await observed(ana), (await patches(ana))[0].at);
    const found = await valueFound(ana, "A-typed-1616");
    t.diagnostic(`notice ${JSON.stringify(notice)}; A's value found ${JSON.stringify(found)}`);
    assert.equal(notice?.text, DELETED("R-16", "A-typed-1616"), "says it was deleted, and names A's value");
    assert.ok(found.text, "A's typed value is shown");
    assert.deepEqual(notice?.buttons, ["Review your value"], "and offered (Review → Copy your value)");
    assert.equal((await saveState(ana)).state, "conflict");
    await sleep(1000);
    assert.equal(await record("R-16"), null, "never re-created");
    assert.equal((await patches(ana)).length, 1, "nothing re-sent");
  });

  test("O-3 desired: paste conflict — the message names the conflict and how many pasted cells weren't saved; the pasted values are offered", async (t) => {
    await openBoard(ana); await openBoard(ben);
    const second = await ana.evaluate(`(() => { const trs = [...document.querySelectorAll('.editable-table tbody tr[data-record-context]')]; const i = trs.findIndex((tr) => tr.querySelector('[aria-label="Item: R-12"]')); return trs[i + 1]?.querySelector('[aria-label^="Item: "]')?.getAttribute('aria-label').slice(6) || null; })()`);
    assert.ok(second);
    await ana.evaluate("window.__holdLive = true");
    await startObserver(ana); await watchPatches(ana, "request");
    await ana.evaluate(`document.querySelector(${JSON.stringify(cellSel("R-12", "notes") + " .cell-display")}).focus()`);
    await ana.evaluate(`(() => { const dt = new DataTransfer(); dt.setData("text/plain", "A-paste-1212\\nA-paste-1212b"); document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })); })()`);
    assert.ok(await ana.waitFor("(window.__patches || []).length === 1", 5000));
    await editText(ben, second, "notes", "B-saved-1212b");
    await waitServer(second, (r) => r?.values.notes === "B-saved-1212b");
    await ana.evaluate("window.__releasePatch()");
    assert.ok(await ana.waitFor("window.__patches[0].status !== null", 8000));
    await ana.waitFor("document.querySelectorAll('#toast-region .toast[data-kind=\"save-error\"]').length > 0", 6000); await sleep(400);
    const notice = noticeOf(await observed(ana), (await patches(ana))[0].at);
    const found = [await valueFound(ana, "A-paste-1212"), await valueFound(ana, "A-paste-1212b")];
    t.diagnostic(`notice ${JSON.stringify(notice)}; pasted values found ${JSON.stringify(found)}`);
    assert.equal(notice?.text, CONFLICT_MANY(2), "names the conflict and how many pasted values weren't saved");
    assert.deepEqual(notice?.buttons, ["Review your values"], "the pasted values are offered (Review)");
    assert.equal(found.some((f) => f.storage), false, "never stored in the browser");
    assert.equal((await record(second)).values.notes, "B-saved-1212b", "B's value kept");
  });
});
