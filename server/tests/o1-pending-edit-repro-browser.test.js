// O-1 REGRESSION TESTS in the REAL app, in headless browsers (Chrome/Edge), through the Entra test server (fake MongoDB,
// ACCESS_POLICY=development_shared, synthetic data only — never production, never server/.env).
//
// O-1 (JARC-Render-Migration/05-HOTFIX-REHEARSAL-PACKAGE.md): while a failed edit waits for Retry, the cell shows the OLD value,
// although Retry later saves the value that was typed. The person can't see what is pending. Written as a reproduction on
// 10df542; converted to regression tests for the O-1/O-3 fix:
//   - a failed / unconfirmed cell change keeps a persistent mark on its cell (td.cell-pending.is-failed / .is-unconfirmed, a
//     .cell-pending-mark whose title and aria-label are "Not saved yet: <value> — Retry from the save status" /
//     "Not confirmed yet: <value> — Check from the save status"); the cell still shows the saved value;
//   - the save status names it: "Couldn't save Notes on R-2 · Retry" / "Couldn't confirm Notes on R-2 · Check";
//   - a pending value that would be dropped (a newer save succeeds, a second failure replaces it, Undo, a colleague's live update,
//     a Retry that ends in 409) is copied to the kept list, told once (toast with "Review your value"), and offered through the
//     save status ("Unsaved change kept · Review", or "Changed by someone else · Review" for a conflict). Never re-sent or
//     applied by itself; what Retry sends is unchanged.
// Tests marked [CHANGED] below pinned the defect on 10df542 and now assert the fixed behaviour; [kept] are unchanged in intent.
//
// Failures are injected at the page's fetch (the pattern of pe-save-browser.test.js): a record PATCH (a cell edit) is answered by
//   json500  the app's own JSON 500 INTERNAL_ERROR      → a confirmed failure, Retry offered, never retried by itself ("error")
//   json503  the app's own JSON 503 SERVICE_UNAVAILABLE → a confirmed failure that counts as "can't reach": the app goes Offline
//            (StorageService.commit → setConnection) and retries by itself once a check succeeds (PE-2)
//   html500  a non-JSON 500 (no app error code)          → UNCONFIRMED (PE-1: may have been saved), Retry offered ("unconfirmed")
// The edits are typed into a text column (Notes), so the typed value is a unique string that can be searched for on the page.
//
// "O-1 current:" tests (each marked [kept] or [CHANGED]; the 10df542 behaviour of a [CHANGED] test is in its comment):
//   C1  [CHANGED] json500: the cell shows the OLD value; a red outline (save-refused-flash) for ~4 s, then the persistent "Not saved
//       yet" mark; the status names the cell ("Couldn't save Notes on R-2 · Retry"), its tooltip the value; the toast is generic.
//   C1b [CHANGED: mark] json503: Offline; the cell carries the "Not saved yet" mark; once a connection check succeeds the app
//       saves the typed value by itself (PE-2, unchanged) and the mark goes.
//   C2  [CHANGED] html500 (unconfirmed): the OLD value with the "Not confirmed yet" mark; "Couldn't confirm Notes on R-2 · Check";
//       Lock asks "Lock with a change not confirmed?" and names the change; Retry (checks the server first) saves the typed value.
//   C3  [kept] json500, then Retry: the server and the cell end with the typed value and the status says Saved.
//   C4a [CHANGED] json500, the server recovers, the person edits ANOTHER cell: that save succeeds; the pending value is no longer
//       retried (unchanged) but is kept: told once, "Unsaved change kept · Review", Review shows it; never saved by itself.
//   C4b [CHANGED] json500, ANOTHER cell edited while the server still fails: the newer failure replaces the first (unchanged: Retry
//       saves only the second cell); the first typed value is named in the toast and kept.
//   C5  [CHANGED: names the change] PE-3 Lock / Sign out with a failed edit pending: the warnings keep their wording (titles,
//       sentences, Retry now, "… anyway") and add "The change: Notes on R-2, “…”."; Cancel keeps it; Retry still saves it.
//   C6  [CHANGED] json500, server recovers, Undo: Undo reverts the previous SAVED edit (unchanged); the pending value is kept.
//   C7a [CHANGED] two clients, B's change NOT yet seen by A: A's Retry is refused (409), nothing of B's is overwritten, no
//       automatic re-send (unchanged); the status is "conflict"; A's typed value is named and offered (Review).
//   C7b [CHANGED] two clients, B's change reaches A by live update while A's failed edit is pending: A's cell shows B's value; A's
//       typed value is copied as a conflict ("conflict" status, toast); nothing is sent; Retry is no longer offered for it.
//
// "O-1 desired:" tests (failed on 10df542), now matched to the final UI exactly.
//   D1  json500: after the ~4 s flash, the cell carries the "Not saved yet: <value>" mark (title / aria-label) and its classes.
//   D1s json500: the save status names the pending change.
//   D2  failed, unconfirmed and confirmed are distinguishable on the status AND on the cell (is-failed / is-unconfirmed / none).
//   D4  editing another cell never silently drops the pending value: kept, told, offered by the save status.
//   D5  the PE-3 Lock warning names the pending change (its field, record and value).
//   D6  Undo never silently drops the pending value (same rule as D4).
//   D7a two clients, Retry after B's change: B's value stays, no automatic re-send, the status is "conflict", A's value offered.
//   D7b two clients, B's change arrives by live update while A's edit is pending: B's value stays, nothing sent by itself, A is
//       told of the conflict and A's value is offered.
// Skipped when no Chrome or Edge is installed (set JARC_TEST_BROWSER to use a specific one).
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");

const BROWSER = findBrowser();
const OID_A = "0c0c0c0c-0000-4000-8000-0000000001a1";
const OID_B = "0c0c0c0c-0000-4000-8000-0000000001b2";
const COLUMNS = [
  { key: "serial", label: "Item", type: "text", required: true },
  { key: "status", label: "Status", type: "status", options: ["New", "Doing", "Done"] },
  { key: "notes", label: "Notes", type: "text" }
];
const OLD = (i) => `Old-note-${i}`;
// Words a pending marker would use. None of them occurs on an ordinary cell (save-refused-flash doesn't match either).
const PENDING_WORDS = /pending|unsaved|not[\s-]saved|not[\s-]confirmed|unconfirmed|couldn.t (save|confirm)|retry/i;
const SAVED_STATES = ["saved", "live", "polling", "reconnecting"];
// The final UI (AppView.cell, AppController.saveFeedback / keptEditsMessage / pendingWarning).
const NOT_SAVED = (v) => `Not saved yet: ${v} — Retry from the save status`;
const NOT_CONFIRMED = (v) => `Not confirmed yet: ${v} — Check from the save status`;
const ERROR_STATUS = (field, serial) => `Couldn't save ${field} on ${serial} · Retry`;
const UNCONFIRMED_STATUS = (field, serial) => `Couldn't confirm ${field} on ${serial} · Check`;
const KEPT_STATUS = "Unsaved change kept · Review";
const CONFLICT_STATUS = "Changed by someone else · Review";
const KEPT_TOAST = (serial, typed) => `Your earlier change to Notes on ${serial} (“${typed}”) wasn't saved and is no longer waiting for Retry. It is kept in this tab until you lock or sign out.`;
const CONFLICT_TOAST = (serial, typed) => `Conflict: someone else changed ${serial} first, so JARC shows their version. Your value for Notes (“${typed}”) is kept in this tab until you lock or sign out.`;
const LIVE_CONFLICT_TOAST = (serial, typed) => `Conflict: someone else changed ${serial} while your change was waiting to be saved, so JARC shows their version. Your value for Notes (“${typed}”) is kept in this tab until you lock or sign out.`;
const NAMED = (serial, typed) => `The change: Notes on ${serial}, “${typed}”.`;

describe("O-1: what a pending failed edit looks like (real app, headless browser)", { skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b, b2, ws;
  const signIn = (br, oid, name, email) => br.evaluate(`(async () => {
    const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json();
    const { token } = await (await fetch("/__test/id-token?oid=${oid}&name=${encodeURIComponent(name)}&email=${email}&nonce=" + start.nonce)).json();
    await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) });
  })()`);
  // Always the page's REAL fetch (the failure stubs below never touch the test's own reads and writes).
  const apiOn = (br, method, p, body) => br.evaluate(`(async () => { const f = (u, i) => (window.__realFetch || window.fetch).call(window, u, i); const { csrfToken } = await (await f("/api/v1/auth/session")).json(); const r = await f("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); return { status: r.status, body: r.status === 204 ? null : await r.json() }; })()`);
  const api = (method, p, body) => apiOn(b, method, p, body);
  const click = (sel) => b.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.scrollIntoView({ block: "nearest", inline: "nearest" }); el.click(); return true; })()`);
  // Clicks an app action the way its menu item would (the controller delegates clicks on [data-action] inside #app).
  const clickAction = (action) => b.evaluate(`(() => { const el = document.createElement("button"); el.type = "button"; el.dataset.action = ${JSON.stringify(action)}; el.hidden = true; document.querySelector("#app").append(el); el.click(); el.remove(); })()`);
  const cellSel = (serial, key) => `tr:has([aria-label="Item: ${serial}"]) td[data-column-key="${key}"]`;
  const pageText = () => b.evaluate("document.body.innerText");

  async function makeBoard(name) {
    const board = (await api("POST", `/workspaces/${ws.id}/boards`, { name, columns: COLUMNS })).body.board;
    await api("POST", `/boards/${board.id}/records/batch`, { records: Array.from({ length: 6 }, (_, i) => ({ values: { serial: `R-${i}`, status: "New", notes: OLD(i) } })) });
    return board;
  }
  const openBoard = async (name) => {
    await b.open(`${base}/`, { width: 1440, height: 900 });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000), "app shown");
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes(${JSON.stringify(name)}))?.click()`);
    assert.ok(await b.waitFor("!!document.querySelector('.editable-table tbody tr td.cell')", 15000), "board loaded");
    await sleep(400);
  };
  const serverRecord = async (boardId, serial) => (await api("GET", `/boards/${boardId}/records?limit=50`)).body.items.find((r) => r.values.serial === serial);
  const serverNotes = async (boardId, serial) => (await serverRecord(boardId, serial))?.values.notes;
  const waitServerNotes = async (boardId, serial, value, ms = 15000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if ((await serverNotes(boardId, serial)) === value) return true; await sleep(250); }
    return false;
  };

  // The failure stub. mode: "pass" | "json500" | "json503" | "html500" for record PATCHes (cell edits); every PATCH is counted in
  // window.__o1.patches. blockReads: the board / record reads of live updates are answered 503 (A doesn't learn of B's change)
  // until the next record PATCH is sent (that PATCH lifts it, so the 409 recovery read goes through).
  const stub = (mode, { blockReads = false } = {}) => b.evaluate(`(() => {
    window.__realFetch = window.__realFetch || window.fetch;
    const o = (window.__o1 = window.__o1 || { patches: [] });
    o.mode = ${JSON.stringify(mode)}; o.blockReads = ${blockReads ? "true" : "false"};
    const json = (status, code) => Promise.resolve(new Response(JSON.stringify({ error: { code, message: "x" } }), { status, headers: { "Content-Type": "application/json" } }));
    window.fetch = (u, i) => {
      const p = new URL(String(u), location.href).pathname, m = String(i?.method || "GET").toUpperCase();
      if (m === "PATCH" && /\\/records\\/[^/]+$/.test(p)) {
        let body = null; try { body = JSON.parse(i.body); } catch { /* not JSON */ }
        o.patches.push({ path: p, mode: o.mode, values: body?.values || null });
        o.blockReads = false;
        if (o.mode === "json500") return json(500, "INTERNAL_ERROR");
        if (o.mode === "json503") return json(503, "SERVICE_UNAVAILABLE");
        if (o.mode === "html500") return Promise.resolve(new Response("<html>Internal Server Error</html>", { status: 500, headers: { "Content-Type": "text/html" } }));
      }
      if (o.blockReads && m === "GET" && /\\/(boards|records)(\\/|$)/.test(p)) return json(503, "SERVICE_UNAVAILABLE");
      return window.__realFetch.call(window, u, i);
    };
  })()`);
  const patches = () => b.evaluate("(window.__o1?.patches || []).map((x) => ({ mode: x.mode, notes: x.values?.notes ?? null }))");

  // Types a value into a text cell and commits it with Enter.
  const typeInto = async (serial, key, value) => {
    await b.evaluate(`document.querySelector(${JSON.stringify(cellSel(serial, key) + " .cell-display")}).click()`);
    assert.ok(await b.waitFor("!!document.querySelector('td.is-editing .cell-input')", 4000), `cell editor open (${serial} ${key})`);
    await b.evaluate(`(() => { const i = document.querySelector('td.is-editing .cell-input'); i.value = ${JSON.stringify(value)}; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
  };
  // Everything the person (or a screen reader) can get from a cell: what it shows, its text, and every attribute of it and its children.
  const cellInfo = (serial, key) => b.evaluate(`(() => {
    const td = document.querySelector(${JSON.stringify(cellSel(serial, key))}); if (!td) return null;
    const tr = td.closest("tr");
    const attrs = (el) => (el ? [...el.attributes].map((a) => a.name + "=" + a.value).join(" ") : "");
    return {
      shown: (td.querySelector(".cell-display")?.textContent ?? td.textContent).trim(),
      text: td.innerText.trim(),
      classes: td.className,
      attrs: [attrs(td), ...[...td.querySelectorAll("*")].map(attrs)].join(" "),
      rowClasses: tr?.className || "",
      rowAttrs: attrs(tr)
    };
  })()`);
  const offers = (info, typed) => Boolean(info) && `${info.text} ${info.attrs}`.includes(typed);
  const marked = (info) => Boolean(info) && PENDING_WORDS.test(`${info.text} ${info.attrs} ${info.rowClasses} ${info.rowAttrs}`);
  // The pending marker's own signature (to tell failed from unconfirmed): the pending words found on the cell and row.
  const markerOf = (info) => (info ? (`${info.text} ${info.attrs} ${info.rowClasses} ${info.rowAttrs}`.match(new RegExp(PENDING_WORDS.source, "gi")) || []).map((w) => w.toLowerCase()).sort().join("|") : "");
  const saveStatus = () => b.evaluate(`(() => { const s = document.querySelector(".save-state"); return s ? { state: s.dataset.state, text: s.textContent.trim(), title: s.title || "", aria: s.getAttribute("aria-label") || "" } : null; })()`);
  const stateIs = (...states) => b.waitFor(`${JSON.stringify(states)}.includes(document.querySelector('.save-state')?.dataset.state)`, 10000);
  const settled = () => b.waitFor("!['saving', 'checking'].includes(document.querySelector('.save-state')?.dataset.state)", 10000);
  const saveToasts = () => b.evaluate(`[...document.querySelectorAll('.toast[data-kind="save-error"]')].map((t) => t.textContent.trim())`);
  const dialog = () => b.evaluate(`(() => { const m = document.querySelector("#overlay-root .confirm-modal"); return m ? { title: m.querySelector("h2")?.textContent.trim(), text: m.textContent, retry: !!m.querySelector('[data-action="retry-save"]'), confirm: m.querySelector(".danger-button")?.textContent.trim() } : null; })()`);
  const cancelDialog = async () => { await b.evaluate(`document.querySelector('#overlay-root .confirm-modal .modal-actions [data-action="close-overlay"]')?.click()`); assert.ok(await b.waitFor("!document.querySelector('#overlay-root .confirm-modal')", 3000), "dialog closed"); };
  // A failed edit (json500 by default) of R-2's Notes, waiting for Retry.
  const failEdit = async (typed, { mode = "json500", serial = "R-2", waitState = "error" } = {}) => {
    await stub(mode);
    await typeInto(serial, "notes", typed);
    assert.ok(await stateIs(waitState), `the save failed and waits (${waitState}): ${JSON.stringify(await saveStatus())}`);
  };
  const observe = async (t, label, extra = {}) => t.diagnostic(`${label}: ${JSON.stringify({ status: await saveStatus(), toasts: await saveToasts(), ...extra })}`);
  // The pending mark of a cell: { kind: "failed" | "unconfirmed" | null, title, aria }.
  const mark = (serial, key) => b.evaluate(`(() => { const td = document.querySelector(${JSON.stringify(cellSel(serial, key))}); const m = td?.querySelector(".cell-pending-mark");
    return { kind: td?.classList.contains("cell-pending") ? (td.classList.contains("is-unconfirmed") ? "unconfirmed" : td.classList.contains("is-failed") ? "failed" : "?") : null, title: m?.getAttribute("title") ?? null, aria: m?.getAttribute("aria-label") ?? null }; })()`);
  const NO_MARK = { kind: null, title: null, aria: null };
  const toastShown = (text) => b.waitFor(`[...document.querySelectorAll('#toast-region .toast')].some((x) => (x.firstChild?.textContent || '').trim() === ${JSON.stringify(text)})`, 10000);
  // Opens Review from the save status; returns the dialog's text (and leaves it open).
  const openReview = async () => { await click(".save-state"); assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .kept-edits')", 4000), "Review opened from the save status"); return b.evaluate("document.querySelector('#overlay-root .kept-edits').innerText"); };

  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port), "shared"], { stdio: "ignore" });
    await waitForServer(base, { child: server });
    b = await launch(BROWSER);
    await b.open(`${base}/api/v1/health`, { width: 1440 }); await signIn(b, OID_A, "Ana Reyes", "ana.o1@example.invalid");
    b2 = await launch(BROWSER);
    await b2.open(`${base}/api/v1/health`, { width: 1280 }); await signIn(b2, OID_B, "Ben Cruz", "ben.o1@example.invalid");
    ws = (await api("POST", "/workspaces", { name: "Repro WS" })).body.workspace;
  });
  after(async () => { await b?.close(); await b2?.close(); server?.kill(); });

  // ---------------------------------------------------------------------------------------------------------------------------
  // "current" behaviour: [kept] where 10df542 was already right, [CHANGED] where it pinned the defect
  // ---------------------------------------------------------------------------------------------------------------------------

  // [CHANGED] 10df542: after the 4 s outline nothing marked the cell; the status said "Couldn't save · Retry" naming nothing.
  test("O-1 current: C1 a refused save (JSON 500): the cell shows the OLD value with a persistent 'Not saved yet' mark; the status names the cell; the toast stays generic", async (t) => {
    const board = await makeBoard("O1 Alpha");
    await openBoard("O1 Alpha");
    const typed = "Typed-C1-value";
    await failEdit(typed);
    assert.ok(await b.waitFor(`document.querySelector(${JSON.stringify(cellSel("R-2", "notes"))})?.classList.contains('save-refused-flash')`, 3000), "the cell is outlined (save-refused-flash) right after the rollback");
    let info = await cellInfo("R-2", "notes");
    assert.equal(info.shown, OLD(2), "the cell shows the OLD (last saved) value, not the typed one");
    const status = await saveStatus();
    assert.equal(status.state, "error");
    assert.equal(status.text, ERROR_STATUS("Notes", "R-2"));
    assert.equal(status.title, `The last change wasn't saved. Click to try again. Not saved yet: Notes on R-2, “${typed}”.`);
    assert.equal(status.aria, status.title);
    const toasts = await saveToasts();
    assert.ok(toasts.some((x) => /Something went wrong and your change wasn't saved/.test(x)), `a generic toast with Retry: ${JSON.stringify(toasts)}`);
    assert.ok(toasts.every((x) => !x.includes(typed)), "the toast doesn't show the typed value");
    await sleep(4600); // the outline lasts 4 s (flashCell … 4000)
    info = await cellInfo("R-2", "notes");
    await observe(t, "C1 after 4.6 s", { cell: info, mark: await mark("R-2", "notes") });
    assert.equal(info.classes.includes("save-refused-flash"), false, "the outline is gone");
    assert.equal(info.shown, OLD(2), "still the OLD (saved) value in the cell");
    assert.deepEqual(await mark("R-2", "notes"), { kind: "failed", title: NOT_SAVED(typed), aria: NOT_SAVED(typed) }, "the persistent mark names the typed value");
    assert.deepEqual(await mark("R-3", "notes"), NO_MARK, "only that cell");
    assert.equal((await pageText()).includes(typed), false, "the typed value is not shown as text (only in the mark's title / label)");
    assert.equal(await serverNotes(board.id, "R-2"), OLD(2), "nothing reached the server");
    assert.equal((await saveStatus()).state, "error", "Retry is still offered");
  });

  // [CHANGED: the mark] 10df542: no mark on the cell. PE-2's automatic save after the check is unchanged.
  test("O-1 current: C1b a 503 (SERVICE_UNAVAILABLE): Offline, the OLD value in the cell with the 'Not saved yet' mark; once a check succeeds the typed value is saved by itself (PE-2) and the mark goes", async (t) => {
    const board = await makeBoard("O1 Bravo");
    await openBoard("O1 Bravo");
    await b.evaluate("StorageService.CHECK_DELAYS = [600000]"); // no automatic check during the observation
    const typed = "Typed-C1b-value";
    await failEdit(typed, { mode: "json503", waitState: "offline" });
    const status = await saveStatus();
    assert.equal(status.text, "Offline — changes can't be saved");
    assert.equal(await b.evaluate("jarcStorage.connection"), "offline");
    await sleep(4600);
    const info = await cellInfo("R-2", "notes");
    await observe(t, "C1b offline", { cell: info });
    assert.equal(info.shown, OLD(2), "the cell shows the OLD (saved) value");
    assert.deepEqual(await mark("R-2", "notes"), { kind: "failed", title: NOT_SAVED(typed), aria: NOT_SAVED(typed) }, "marked as not saved yet");
    assert.equal((await pageText()).includes(typed), false, "not shown as text");
    // The server is back and a connection check succeeds: the app retries by itself (AppController.afterReconnect).
    await stub("pass");
    await b.evaluate("jarcStorage.checkConnection()");
    assert.ok(await waitServerNotes(board.id, "R-2", typed), "the typed value was saved without a click");
    assert.ok(await b.waitFor(`document.querySelector(${JSON.stringify(cellSel("R-2", "notes") + " .cell-display")})?.textContent.trim() === ${JSON.stringify(typed)}`, 8000), "the cell shows it");
    assert.ok(await stateIs(...SAVED_STATES), "Saved");
    assert.deepEqual(await mark("R-2", "notes"), NO_MARK, "the mark went with the confirmed save");
  });

  // [CHANGED] 10df542: "Couldn't confirm the last save · Check", no mark, the value named nowhere.
  test("O-1 current: C2 an UNCONFIRMED save (non-JSON 500): the OLD value with the 'Not confirmed yet' mark; 'Couldn't confirm Notes on R-2 · Check'; Lock says 'not confirmed' and names it; Retry saves the typed value", async (t) => {
    const board = await makeBoard("O1 Charlie");
    await openBoard("O1 Charlie");
    const typed = "Typed-C2-value";
    await failEdit(typed, { mode: "html500", waitState: "unconfirmed" });
    const status = await saveStatus();
    assert.equal(status.text, UNCONFIRMED_STATUS("Notes", "R-2"));
    assert.match(status.title, /can't tell whether your last change was saved/);
    assert.match(status.title, new RegExp(`Not confirmed yet: Notes on R-2, “${typed}”\\.$`));
    assert.doesNotMatch([status.text, status.title].join(" "), /not saved|wasn't saved/i, "PE-1: an unconfirmed change is never called 'not saved'");
    const toasts = await saveToasts();
    assert.ok(toasts.some((x) => /couldn't confirm whether your change was saved/.test(x)), `the unconfirmed toast: ${JSON.stringify(toasts)}`);
    await sleep(4600);
    const info = await cellInfo("R-2", "notes");
    await observe(t, "C2 unconfirmed", { cell: info, mark: await mark("R-2", "notes") });
    assert.equal(info.shown, OLD(2), "the cell shows the OLD (saved) value although the change may already be on the server");
    assert.deepEqual(await mark("R-2", "notes"), { kind: "unconfirmed", title: NOT_CONFIRMED(typed), aria: NOT_CONFIRMED(typed) });
    await clickAction("lock-session");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000), "Lock asks first");
    const asked = await dialog();
    assert.equal(asked.title, "Lock with a change not confirmed?");
    assert.ok(asked.text.includes(NAMED("R-2", typed)), `the warning names the change: ${JSON.stringify(asked.text)}`);
    assert.doesNotMatch(asked.text, /it is not saved/, "never 'not saved' (PE-1)");
    await cancelDialog();
    await stub("pass");
    await click(".save-state"); // Retry: checks the server first, then sends with the version it had
    assert.ok(await waitServerNotes(board.id, "R-2", typed), "Retry saved the typed value");
    assert.ok(await stateIs(...SAVED_STATES), "Saved");
    assert.ok(await b.waitFor(`document.querySelector(${JSON.stringify(cellSel("R-2", "notes") + " .cell-display")})?.textContent.trim() === ${JSON.stringify(typed)}`, 8000), "the cell shows it");
    assert.equal((await patches()).length, 2, "the failed attempt and the Retry, nothing else");
  });

  test("O-1 current: C3 Retry saves the typed value: server, cell and status end in Saved (already correct)", async (t) => {
    const board = await makeBoard("O1 Delta");
    await openBoard("O1 Delta");
    const typed = "Typed-C3-value";
    await failEdit(typed);
    await stub("pass");
    await click(".save-state");
    assert.ok(await waitServerNotes(board.id, "R-2", typed), "the server has the typed value");
    assert.ok(await b.waitFor(`document.querySelector(${JSON.stringify(cellSel("R-2", "notes") + " .cell-display")})?.textContent.trim() === ${JSON.stringify(typed)}`, 8000), "the cell shows the typed value");
    assert.ok(await stateIs(...SAVED_STATES), "the status says Saved");
    await observe(t, "C3 confirmed", { cell: await cellInfo("R-2", "notes"), patches: await patches() });
    assert.deepEqual((await patches()).map((p) => p.notes), [typed, typed], "sent twice: the failed attempt and the Retry");
  });

  // [CHANGED] 10df542: the pending value was dropped silently (status Saved, typed value nowhere).
  test("O-1 current: C4a editing ANOTHER cell after the server recovered: that save succeeds; the pending value is no longer retried but kept, told once and offered", async (t) => {
    const board = await makeBoard("O1 Echo");
    await openBoard("O1 Echo");
    const typed = "Typed-C4a-value", other = "Other-C4a-value";
    await failEdit(typed);
    await stub("pass");
    await typeInto("R-3", "notes", other);
    assert.ok(await waitServerNotes(board.id, "R-3", other), "the other cell is saved");
    assert.ok(await settled());
    assert.ok(await toastShown(KEPT_TOAST("R-2", typed)), "told once, naming the cell and the value");
    const status = await saveStatus();
    await observe(t, "C4a after the other edit", { pending: await cellInfo("R-2", "notes"), patches: await patches() });
    assert.equal(status.state, "kept", "no longer 'Retry', not 'Saved': a kept value to review");
    assert.equal(status.text, KEPT_STATUS);
    assert.equal(await serverNotes(board.id, "R-2"), OLD(2), "the pending value never reached the server");
    assert.equal((await cellInfo("R-2", "notes")).shown, OLD(2), "the cell shows the saved value");
    assert.deepEqual(await mark("R-2", "notes"), NO_MARK, "no longer pending: the mark went");
    assert.equal((await patches()).filter((p) => p.notes === typed).length, 1, "the pending value was sent only once (the failed attempt)");
    const review = await openReview(); // a click on the status opens Review: it saves nothing
    assert.ok(review.includes(typed) && review.includes(OLD(2)), `Review shows the typed value and the board's value: ${JSON.stringify(review)}`);
    await sleep(1500);
    assert.equal(await serverNotes(board.id, "R-2"), OLD(2), "never saved by itself");
    assert.equal((await patches()).length, 2, "nothing sent since");
  });

  // [CHANGED] 10df542: the first typed value was lost without notice. What Retry sends is unchanged.
  test("O-1 current: C4b editing ANOTHER cell while the server still fails: the newer failure replaces the first; Retry saves only the second cell; the first value is kept", async (t) => {
    const board = await makeBoard("O1 Foxtrot");
    await openBoard("O1 Foxtrot");
    const typed = "Typed-C4b-value", other = "Other-C4b-value";
    await failEdit(typed);
    await sleep(300);
    await typeInto("R-3", "notes", other);
    assert.ok(await b.waitFor("(window.__o1?.patches || []).length >= 2", 8000), "the second edit was sent and failed too");
    assert.ok(await stateIs("error"));
    await observe(t, "C4b two failures", { first: await cellInfo("R-2", "notes"), second: await cellInfo("R-3", "notes") });
    assert.equal((await cellInfo("R-2", "notes")).shown, OLD(2));
    assert.equal((await cellInfo("R-3", "notes")).shown, OLD(3));
    assert.equal((await saveStatus()).text, ERROR_STATUS("Notes", "R-3"), "the status names the change Retry would send");
    assert.deepEqual(await mark("R-3", "notes"), { kind: "failed", title: NOT_SAVED(other), aria: NOT_SAVED(other) });
    assert.deepEqual(await mark("R-2", "notes"), NO_MARK, "the first change is no longer pending");
    const toasts = await saveToasts();
    assert.ok(toasts.some((x) => x.includes(KEPT_TOAST("R-2", typed))), `the failure's toast names the kept first value: ${JSON.stringify(toasts)}`);
    await stub("pass");
    await click(".save-state");
    assert.ok(await waitServerNotes(board.id, "R-3", other), "Retry saved the second cell");
    assert.ok(await stateIs("kept"), "then the kept first value is offered");
    assert.equal((await saveStatus()).text, KEPT_STATUS);
    await sleep(500);
    assert.equal(await serverNotes(board.id, "R-2"), OLD(2), "the first typed value was never saved by itself");
    assert.deepEqual((await patches()).map((p) => p.notes), [typed, other, other], "Retry re-sent only the second cell (unchanged)");
    assert.ok((await openReview()).includes(typed), "Review offers the first typed value");
  });

  // [CHANGED: names the change] 10df542: the warnings named neither the cell nor the value. Their wording is otherwise unchanged.
  test("O-1 current: C5 PE-3 Lock / Sign out with a failed edit pending: the warnings keep their wording and name the change; Cancel keeps it; Retry saves it", async (t) => {
    const board = await makeBoard("O1 Golf");
    await openBoard("O1 Golf");
    const typed = "Typed-C5-value";
    await failEdit(typed);
    await clickAction("lock-session");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000), "Lock asks first");
    let asked = await dialog();
    await observe(t, "C5 lock warning", { dialog: asked });
    assert.equal(asked.title, "Lock with a change not saved?");
    assert.match(asked.text, /A change couldn't be saved yet, and it is kept only in this page\./);
    assert.match(asked.text, /If you lock anyway, signing in again reloads the page and the change is discarded: it is not saved and can't be recovered\./);
    assert.match(asked.text, /Retry now to save it first\./);
    assert.equal(asked.retry, true, "Retry now offered");
    assert.equal(asked.confirm, "Lock anyway");
    assert.match(asked.text, /can't be recovered\. The change: Notes on R-2, “Typed-C5-value”\. Retry now to save it first\./, "the change is named after the unchanged sentences");
    await cancelDialog();
    assert.equal(await b.evaluate("!!document.querySelector('main.entra-login')"), false, "not locked");
    await clickAction("request-logout");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000), "Sign out asks first");
    asked = await dialog();
    await observe(t, "C5 sign-out warning", { dialog: asked });
    assert.equal(asked.title, "Sign out of Jarc?");
    assert.match(asked.text, /A change couldn't be saved yet, and it is kept only in this page\. If you sign out anyway, the change is discarded: it is not saved and can't be recovered\./);
    assert.equal(asked.retry, true);
    assert.equal(asked.confirm, "Sign out anyway");
    assert.ok(asked.text.includes(NAMED("R-2", typed)), "Sign out names it too");
    await cancelDialog();
    assert.equal((await saveStatus()).state, "error", "still pending after both Cancels");
    await stub("pass");
    await click(".save-state");
    assert.ok(await waitServerNotes(board.id, "R-2", typed), "Retry still saves the typed value");
  });

  // [CHANGED] 10df542: the pending value was dropped silently (status Saved, nowhere on the page). What Undo does is unchanged.
  test("O-1 current: C6 Undo while a failed edit is pending: it undoes the previous SAVED edit; the pending value is kept, told once and offered", async (t) => {
    const board = await makeBoard("O1 Hotel");
    await openBoard("O1 Hotel");
    const earlier = "Earlier-C6-value", typed = "Typed-C6-value";
    await stub("pass");
    await typeInto("R-1", "notes", earlier);
    assert.ok(await waitServerNotes(board.id, "R-1", earlier), "an earlier edit is saved");
    assert.ok(await stateIs(...SAVED_STATES));
    await sleep(400);
    await failEdit(typed);
    await stub("pass"); // the server is back; the person presses Undo instead of Retry
    await clickAction("undo");
    assert.ok(await waitServerNotes(board.id, "R-1", OLD(1)), "Undo reverted the earlier, saved edit");
    assert.ok(await settled());
    await sleep(500);
    const status = await saveStatus();
    await observe(t, "C6 after Undo", { pending: await cellInfo("R-2", "notes"), patches: await patches() });
    assert.equal(status.state, "kept", `Retry no longer offered; the value is kept (${status.state})`);
    assert.equal(status.text, KEPT_STATUS);
    assert.ok(await toastShown(KEPT_TOAST("R-2", typed)), "told once");
    assert.equal(await serverNotes(board.id, "R-2"), OLD(2), "the pending value was never saved");
    assert.deepEqual(await mark("R-2", "notes"), NO_MARK);
    assert.ok((await openReview()).includes(typed), "Review offers it");
    assert.equal((await patches()).filter((p) => p.notes === typed).length, 1, "never re-sent");
  });

  // [CHANGED] 10df542: "changed by another user", status Saved/Live, A's typed value gone. The 409 and no re-send are unchanged.
  test("O-1 current: C7a two clients, B changed the cell before A's Retry (A hadn't seen it): Retry gets 409, B's value is kept, the status is 'conflict', A's typed value is offered", async (t) => {
    const board = await makeBoard("O1 India");
    await openBoard("O1 India");
    const typed = "A-typed-C7a", theirs = "B-saved-C7a";
    await failEdit(typed);
    await stub("pass", { blockReads: true }); // A's live-update reads fail until A's Retry sends its PATCH
    const rec = await serverRecord(board.id, "R-2");
    const changed = await apiOn(b2, "PATCH", `/records/${rec.id}`, { expectedVersion: rec.version, values: { notes: theirs } });
    assert.equal(changed.status, 200, `B saved: ${JSON.stringify(changed.body)}`);
    await sleep(1500);
    assert.equal((await cellInfo("R-2", "notes")).shown, OLD(2), "precondition: A hasn't seen B's change");
    await click(".save-state"); // A's Retry, with the version A had
    assert.ok(await b.waitFor("(window.__o1?.patches || []).length >= 2", 10000), "the Retry was sent");
    const toldConflict = await toastShown(CONFLICT_TOAST("R-2", typed));
    const toasts = await b.evaluate("[...document.querySelectorAll('.toast')].map((x) => x.textContent.trim())");
    assert.ok(await settled());
    assert.ok(await b.waitFor(`document.querySelector(${JSON.stringify(cellSel("R-2", "notes") + " .cell-display")})?.textContent.trim() === ${JSON.stringify(theirs)}`, 10000), "A's board loaded B's value");
    await sleep(2000); // nothing is re-sent by itself afterwards
    const status = await saveStatus();
    await observe(t, "C7a after Retry", { cell: await cellInfo("R-2", "notes"), patches: await patches(), toastsRightAfter: toasts });
    assert.equal(await serverNotes(board.id, "R-2"), theirs, "B's value was NOT overwritten (the server refused the stale Retry: 409)");
    assert.equal((await patches()).length, 2, "the failed attempt and one manual Retry; no automatic re-send");
    assert.ok(toldConflict, `the toast names the conflict and A's value: ${JSON.stringify(toasts)}`);
    assert.equal(status.state, "conflict"); assert.equal(status.text, CONFLICT_STATUS);
    assert.deepEqual(await mark("R-2", "notes"), NO_MARK, "no longer pending");
    const review = await openReview();
    assert.ok(review.includes(typed) && review.includes(theirs), `Review shows A's value and B's: ${JSON.stringify(review)}`);
    assert.equal((await patches()).length, 2, "Review sends nothing");
  });

  // [CHANGED] 10df542: Retry stayed offered although it would only re-send B's value; A's typed value was dropped without a
  // conflict. Now the replaced value is copied as a conflict and the failure (holding nothing A typed any more) no longer waits.
  test("O-1 current: C7b two clients, B's change reaches A by live update while A's edit is pending: B's value shows; A's typed value is kept as a conflict; nothing is sent", async (t) => {
    const board = await makeBoard("O1 Juliet");
    await openBoard("O1 Juliet");
    const typed = "A-typed-C7b", theirs = "B-saved-C7b";
    await failEdit(typed);
    await stub("pass");
    const rec = await serverRecord(board.id, "R-2");
    const changed = await apiOn(b2, "PATCH", `/records/${rec.id}`, { expectedVersion: rec.version, values: { notes: theirs } });
    assert.equal(changed.status, 200, `B saved: ${JSON.stringify(changed.body)}`);
    assert.ok(await b.waitFor(`document.querySelector(${JSON.stringify(cellSel("R-2", "notes") + " .cell-display")})?.textContent.trim() === ${JSON.stringify(theirs)}`, 10000), "B's value reached A by live update");
    assert.ok(await toastShown(LIVE_CONFLICT_TOAST("R-2", typed)), "A is told once, with A's value");
    await sleep(500);
    const before = await saveStatus();
    await observe(t, "C7b after the live update", { cell: await cellInfo("R-2", "notes"), patches: await patches() });
    assert.equal(before.state, "conflict"); assert.equal(before.text, CONFLICT_STATUS);
    assert.deepEqual(await mark("R-2", "notes"), NO_MARK, "no longer pending");
    const review = await openReview(); // the status now opens Review, not a Retry
    assert.ok(review.includes(typed) && review.includes(theirs), `Review shows A's value and B's: ${JSON.stringify(review)}`);
    await sleep(1500);
    assert.equal(await serverNotes(board.id, "R-2"), theirs, "B's value was NOT overwritten");
    assert.equal((await patches()).length, 1, "nothing sent after the failed attempt");
  });

  // ---------------------------------------------------------------------------------------------------------------------------
  // DESIRED behaviour (failed on 10df542; the generic checks are kept and the final UI is asserted exactly)
  // ---------------------------------------------------------------------------------------------------------------------------

  test("O-1 desired: D1 a failed edit's typed value stays on its cell, marked as not saved, after the outline has faded", async (t) => {
    await makeBoard("O1 Kilo");
    await openBoard("O1 Kilo");
    const typed = "Typed-D1-value";
    await failEdit(typed);
    await sleep(4600);
    const info = await cellInfo("R-2", "notes");
    await observe(t, "D1", { cell: info });
    assert.ok(offers(info, typed), `the cell offers the pending typed value (in the cell or its title / label / data): ${JSON.stringify(info)}`);
    assert.ok(marked(info), `the cell or row carries a pending marker ("not saved" / "pending" / …): ${JSON.stringify(info)}`);
    assert.deepEqual(await mark("R-2", "notes"), { kind: "failed", title: NOT_SAVED(typed), aria: NOT_SAVED(typed) });
    assert.equal(info.shown, OLD(2), "the cell itself still shows the server's saved value");
    assert.equal((await saveStatus()).state, "error", "Retry still offered");
  });

  test("O-1 desired: D1s the save status says WHICH change is pending (field, record or value)", async (t) => {
    await makeBoard("O1 Lima");
    await openBoard("O1 Lima");
    const typed = "Typed-D1s-value";
    await failEdit(typed);
    const s = await saveStatus();
    await observe(t, "D1s");
    const all = [s.text, s.title, s.aria].join(" ");
    assert.ok(all.includes(typed) || /Notes/.test(all) || /R-2/.test(all), `the status names the pending change: ${JSON.stringify(s)}`);
    assert.equal(s.text, ERROR_STATUS("Notes", "R-2"), "field and record in the label");
    assert.ok(s.title.endsWith(`Not saved yet: Notes on R-2, “${typed}”.`), "and the value in its tooltip / label");
  });

  test("O-1 desired: D2 failed, unconfirmed and confirmed are distinguishable on the status AND on the cell", async (t) => {
    const board = await makeBoard("O1 Mike");
    await openBoard("O1 Mike");
    const failedTyped = "Typed-D2-failed", unconfirmedTyped = "Typed-D2-unconfirmed";
    await failEdit(failedTyped, { serial: "R-1" });
    await sleep(4600);
    const failed = { status: await saveStatus(), cell: await cellInfo("R-1", "notes"), mark: await mark("R-1", "notes") };
    await stub("pass"); await click(".save-state");
    assert.ok(await waitServerNotes(board.id, "R-1", failedTyped));
    assert.ok(await stateIs(...SAVED_STATES));
    const confirmed = { status: await saveStatus(), cell: await cellInfo("R-1", "notes"), mark: await mark("R-1", "notes") };
    await failEdit(unconfirmedTyped, { mode: "html500", serial: "R-2", waitState: "unconfirmed" });
    await sleep(4600);
    const unconfirmed = { status: await saveStatus(), cell: await cellInfo("R-2", "notes"), mark: await mark("R-2", "notes") };
    // The final UI, exactly.
    assert.equal(failed.status.text, ERROR_STATUS("Notes", "R-1"));
    assert.equal(unconfirmed.status.text, UNCONFIRMED_STATUS("Notes", "R-2"));
    assert.deepEqual(failed.mark, { kind: "failed", title: NOT_SAVED(failedTyped), aria: NOT_SAVED(failedTyped) });
    assert.deepEqual(unconfirmed.mark, { kind: "unconfirmed", title: NOT_CONFIRMED(unconfirmedTyped), aria: NOT_CONFIRMED(unconfirmedTyped) });
    assert.deepEqual(confirmed.mark, NO_MARK);
    await observe(t, "D2", { failed, unconfirmed, confirmed });
    // Status: already distinct on 10df542.
    assert.equal(failed.status.state, "error");
    assert.equal(unconfirmed.status.state, "unconfirmed");
    assert.ok(SAVED_STATES.includes(confirmed.status.state));
    // Cell: what O-1 asks for.
    assert.ok(offers(failed.cell, failedTyped) && marked(failed.cell), `the failed cell offers its typed value with a marker: ${JSON.stringify(failed.cell)}`);
    assert.ok(offers(unconfirmed.cell, unconfirmedTyped) && marked(unconfirmed.cell), `the unconfirmed cell offers its typed value with a marker: ${JSON.stringify(unconfirmed.cell)}`);
    assert.notEqual(markerOf(failed.cell), markerOf(unconfirmed.cell), "the failed and the unconfirmed markers differ");
    assert.ok(confirmed.cell.shown === failedTyped && !marked(confirmed.cell), `once confirmed: the typed value, no marker: ${JSON.stringify(confirmed.cell)}`);
  });

  test("O-1 desired: D4 editing ANOTHER cell never silently drops the pending value", async (t) => {
    const board = await makeBoard("O1 November");
    await openBoard("O1 November");
    const typed = "Typed-D4-value", other = "Other-D4-value";
    await failEdit(typed);
    await stub("pass");
    await typeInto("R-3", "notes", other);
    assert.ok(await waitServerNotes(board.id, "R-3", other), "the other cell is saved");
    assert.ok(await settled());
    assert.ok(await toastShown(KEPT_TOAST("R-2", typed)), "told, with the value");
    assert.equal((await saveStatus()).text, KEPT_STATUS, "the save status offers it");
    await sleep(800);
    const saved = (await serverNotes(board.id, "R-2")) === typed;
    const status = await saveStatus(), info = await cellInfo("R-2", "notes");
    await observe(t, "D4", { cell: info, saved });
    const stillOffered = !SAVED_STATES.includes(status.state) && (offers(info, typed) || (await pageText()).includes(typed));
    assert.ok(saved || stillOffered, `the pending value is either saved or still offered as pending (status ${status.state}, cell ${JSON.stringify(info)})`);
  });

  test("O-1 desired: D5 the PE-3 Lock warning names the pending change (its field or value)", async (t) => {
    await makeBoard("O1 Oscar");
    await openBoard("O1 Oscar");
    const typed = "Typed-D5-value";
    await failEdit(typed);
    await clickAction("lock-session");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000), "Lock asks first");
    const asked = await dialog();
    await observe(t, "D5", { dialog: asked });
    await cancelDialog();
    assert.ok(asked.text.includes(typed) || /Notes/.test(asked.text), `the warning says which change: ${JSON.stringify(asked.text)}`);
    assert.ok(asked.text.includes(NAMED("R-2", typed)), "field, record and value");
    assert.equal(asked.title, "Lock with a change not saved?", "the PE-3 title is unchanged");
  });

  test("O-1 desired: D6 Undo never silently drops the pending value", async (t) => {
    const board = await makeBoard("O1 Papa");
    await openBoard("O1 Papa");
    const earlier = "Earlier-D6-value", typed = "Typed-D6-value";
    await stub("pass");
    await typeInto("R-1", "notes", earlier);
    assert.ok(await waitServerNotes(board.id, "R-1", earlier));
    assert.ok(await stateIs(...SAVED_STATES));
    await sleep(400);
    await failEdit(typed);
    await stub("pass");
    await clickAction("undo");
    assert.ok(await toastShown(KEPT_TOAST("R-2", typed)), "told, with the value");
    await sleep(1500);
    assert.ok(await settled());
    assert.equal((await saveStatus()).text, KEPT_STATUS, "the save status offers it");
    const saved = (await serverNotes(board.id, "R-2")) === typed;
    const status = await saveStatus(), info = await cellInfo("R-2", "notes");
    await observe(t, "D6", { cell: info, saved });
    const stillOffered = !SAVED_STATES.includes(status.state) && (offers(info, typed) || (await pageText()).includes(typed));
    assert.ok(saved || stillOffered, `the pending value is either saved or still offered as pending (status ${status.state}, cell ${JSON.stringify(info)})`);
  });

  test("O-1 desired: D7a two clients, Retry after B's unseen change: B is kept, nothing re-sent by itself, and a CONFLICT is shown offering A's value", async (t) => {
    const board = await makeBoard("O1 Quebec");
    await openBoard("O1 Quebec");
    const typed = "A-typed-D7a", theirs = "B-saved-D7a";
    await failEdit(typed);
    await stub("pass", { blockReads: true });
    const rec = await serverRecord(board.id, "R-2");
    assert.equal((await apiOn(b2, "PATCH", `/records/${rec.id}`, { expectedVersion: rec.version, values: { notes: theirs } })).status, 200, "B saved");
    await sleep(1500);
    await click(".save-state");
    assert.ok(await b.waitFor("(window.__o1?.patches || []).length >= 2", 10000), "the Retry was sent");
    assert.ok(await settled());
    await sleep(2000);
    const status = await saveStatus(), overlay = await b.evaluate("document.querySelector('#overlay-root')?.innerText || ''");
    await observe(t, "D7a", { cell: await cellInfo("R-2", "notes"), overlay, patches: await patches() });
    assert.equal(await serverNotes(board.id, "R-2"), theirs, "B's value is never overwritten automatically");
    assert.equal((await patches()).length, 2, "no forced or automatic re-send");
    const conflictShown = status.state === "conflict" || /changed/i.test(overlay);
    assert.ok(conflictShown, `a conflict state or dialog is shown (status ${status.state})`);
    assert.ok((await pageText()).includes(typed) || offers(await cellInfo("R-2", "notes"), typed), "A's typed value is offered for an explicit choice");
    assert.equal(status.state, "conflict"); assert.equal(status.text, CONFLICT_STATUS);
    const review = await openReview();
    assert.ok(review.includes(typed) && review.includes(theirs), "Review: A's value and B's");
    assert.equal(await serverNotes(board.id, "R-2"), theirs, "still B's after Review (nothing applied)");
  });

  test("O-1 desired: D7b two clients, B's change arrives by live update while A's edit is pending: A is told, A's value still offered, nothing sent by itself", async (t) => {
    const board = await makeBoard("O1 Romeo");
    await openBoard("O1 Romeo");
    const typed = "A-typed-D7b", theirs = "B-saved-D7b";
    await failEdit(typed);
    await stub("pass");
    const rec = await serverRecord(board.id, "R-2");
    assert.equal((await apiOn(b2, "PATCH", `/records/${rec.id}`, { expectedVersion: rec.version, values: { notes: theirs } })).status, 200, "B saved");
    await b.waitFor(`document.querySelector(${JSON.stringify(cellSel("R-2", "notes"))})?.innerText.includes(${JSON.stringify(theirs)})`, 10000);
    await sleep(1500);
    const status = await saveStatus(), info = await cellInfo("R-2", "notes"), overlay = await b.evaluate("document.querySelector('#overlay-root')?.innerText || ''");
    await observe(t, "D7b", { cell: info, overlay, patches: await patches() });
    assert.equal(await serverNotes(board.id, "R-2"), theirs, "B's value is kept");
    assert.equal((await patches()).length, 1, "nothing sent by itself");
    const told = status.state === "conflict" || /changed|conflict/i.test(`${overlay} ${info.text} ${info.attrs}`);
    assert.ok(told, `A is told of the clash (status ${status.state})`);
    assert.ok(offers(info, typed) || (await pageText()).includes(typed), "A's typed value is still offered");
    assert.equal(status.state, "conflict"); assert.equal(status.text, CONFLICT_STATUS);
    assert.ok((await saveToasts()).some((x) => x.includes(LIVE_CONFLICT_TOAST("R-2", typed))), "the conflict toast names A's value");
  });
});
