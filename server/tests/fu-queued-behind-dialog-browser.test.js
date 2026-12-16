// A change made while a dialog- or menu-confirmed change (Delete records, Delete column, Change type: AppController.runBusy →
// BoardModel.applyAfterSave) is still being sent, and the server then refuses that one (429), in the REAL app (headless browser, fake
// MongoDB, synthetic data only). The change behind it is cancelled in the queue, so it was never sent.
// Required: JARC never says everything is saved while a change that wasn't sent is on screen. The change goes back and waits for Retry,
// and Retry brings it to the server at most once. A route JARC blocks while it is busy must leave the board as it was.
// Every attempt is what a person can do: mouse and keyboard through the browser's own input. One exception: a paste is the browser's paste
// event given its text directly, on the cell that really has the focus, so that this computer's clipboard is never touched.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");
const BROWSER = findBrowser(), ANA = "0d0d0d0d-0000-4000-8000-0000000005a1";
// "spare" holds no values: its menu's Delete column is sent at once, and its Change type right after the server's check, with no dialog.
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "notes", label: "Notes", type: "text" }, { key: "city", label: "City", type: "text" }, { key: "spare", label: "Spare", type: "text" }];
// What the save status says when everything is saved (AppController.saveFeedback), and when something waits for the person.
const CALM = ["saved", "live", "polling", "reconnecting"], OFFERED = ["error", "unconfirmed", "kept", "conflict"];
const VK = { Tab: 9, Enter: 13, Escape: 27, Delete: 46 }, CTRL = 2;

describe("a change made while a confirmed change is being sent, which the server then refuses (real app, headless browser)", { timeout: 400000, skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b, ws;
  const q = JSON.stringify;
  const api = (method, p, body) => b.evaluate(`(async () => { const real = window.__real || window.fetch, csrf = (await (await real("/api/v1/auth/session")).json()).csrfToken; const r = await real("/api/v1" + ${q(p)}, { method: ${q(method)}, headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf || "" }, ${body ? `body: ${q(JSON.stringify(body))}` : ""} }); return { status: r.status, body: await r.json().catch(() => null) }; })()`);
  const row = (serial) => `tr[data-record-context]:has([aria-label="Item: ${serial}"])`;
  const cell = (serial, field) => `${row(serial)} [data-action="cell-open"][data-field="${field}"]`;
  const has = (selector) => b.evaluate(`!!document.querySelector(${q(selector)})`);
  const status = () => b.evaluate("(() => { const s = document.querySelector('.save-state'); return { state: s?.dataset.state, text: s?.textContent.trim() }; })()");

  // ---- What a person does
  const press = async (key, { modifiers = 0, vk = VK[key] || key.toUpperCase().charCodeAt(0), code = VK[key] ? key : `Key${key.toUpperCase()}`, text = key === "Enter" ? "\r" : key.length === 1 && !modifiers ? key : undefined } = {}) => {
    await b.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key, code, windowsVirtualKeyCode: vk, modifiers, ...(text ? { text } : {}) });
    await b.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, modifiers });
  };
  const type = (text) => b.send("Input.insertText", { text });
  const at = async (selector) => {
    const p = await b.evaluate(`(() => { const el = document.querySelector(${q(selector)}); if (!el) return null; const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2, hit = document.elementFromPoint(x, y); return { x, y, reaches: hit === el || el.contains(hit), hit: hit ? hit.tagName.toLowerCase() + "." + String(hit.className?.baseVal ?? hit.className) : null }; })()`);
    assert.ok(p, `TEST SETUP: ${selector} is on the page`); return p;
  };
  const mouse = (kind, p, buttons) => b.send("Input.dispatchMouseEvent", { type: kind, x: p.x, y: p.y, button: kind === "mouseMoved" && !buttons ? "none" : "left", buttons, clickCount: kind === "mouseMoved" ? 0 : 1 });
  const click = async (selector) => { const p = await at(selector); await mouse("mouseMoved", p, 0); await mouse("mousePressed", p, 1); await mouse("mouseReleased", p, 0); await sleep(120); return p; };
  const drag = async (from, to) => {
    const a = await at(from), z = await at(to);
    await mouse("mouseMoved", a, 0); await mouse("mousePressed", a, 1);
    for (let i = 1; i <= 10; i++) { await mouse("mouseMoved", { x: a.x + ((z.x - a.x) * i) / 10, y: a.y + ((z.y - a.y) * i) / 10 }, 1); await sleep(20); }
    await mouse("mouseReleased", z, 0); await sleep(150); return { from: a, to: z };
  };
  const paste = async (text) => {
    const on = await b.evaluate(`(() => { const el = document.activeElement, dt = new DataTransfer(); dt.setData("text/plain", ${q(text)}); const on = { tag: el.tagName, field: el.dataset?.field || null, row: el.closest?.("tr[data-record-context]")?.querySelector('td[data-column-key="serial"]')?.dataset.value || null }; el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })); return on; })()`);
    await sleep(150); return on;
  };

  // ---- What is on screen, what the server holds, what was sent: [Item, Notes, group] of every record
  const sorted = (list) => list.map((x) => JSON.stringify(x)).sort();
  const onScreen = async () => sorted(await b.evaluate(`[...document.querySelectorAll("tr[data-record-context]")].map((tr) => [...["serial", "notes"].map((k) => tr.querySelector('td[data-column-key="' + k + '"]')?.dataset.value ?? "(being edited)"), tr.closest("tbody")?.dataset.group ?? null])`));
  const onServer = async (board) => {
    const records = (await api("GET", `/boards/${board.id}/records?limit=50`)).body.items, groups = new Map(board.groups.map((g) => [g.id, g.name]));
    return sorted(records.map((r) => [r.values.serial, r.values.notes ?? "", groups.get(r.groupId) ?? null]));
  };
  const requests = () => b.evaluate("window.__log.map((x) => x.key + (x.answer ? ' → ' + x.answer : '') + ' ' + x.body.slice(0, 200))");
  const creates = () => b.evaluate(`window.__log.filter((x) => /^POST \\/api\\/v1\\/boards\\/[^/]+\\/records(\\/batch)?$/.test(x.key)).length`);
  const report = async (t, board, what, extra = {}) => {
    const now = { ...(await status()), screen: await onScreen(), server: await onServer(board), sent: await requests(), ...extra };
    t.diagnostic(`${what}: ${JSON.stringify(now)}`); return now;
  };

  before(async () => {
    const port = await freePort(); base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port)], { stdio: "ignore" });
    await waitForServer(base, { child: server }); b = await launch(BROWSER);
    await b.open(`${base}/api/v1/health`, { width: 1280 });
    assert.equal(await b.evaluate(`(async () => { const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=${ANA}&name=ana&email=ana@example.invalid&admin=1&nonce=" + encodeURIComponent(start.nonce))).json(); return (await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) })).status; })()`), 201, "signed in");
    const made = await api("POST", "/workspaces", { name: "Queued" }); assert.equal(made.status, 201); ws = made.body.workspace;
  });
  after(async () => { await b?.close(); server?.kill(); });

  // A board with R-0, R-1, R-2 in North and S-0 in South, open in the browser. Every write is written down; hold(pattern) keeps the next
  // matching request ("METHOD /path?query") waiting until letGo() (sent to the server) or refuse(status) (the server never gets it).
  async function start(name) {
    const created = await api("POST", `/workspaces/${ws.id}/boards`, { name, columns: COLUMNS, groups: [{ name: "North" }, { name: "South" }] }); assert.equal(created.status, 201);
    const board = created.body.board, values = (serial, i) => ({ values: { serial, notes: `old-${serial}` }, groupId: board.groups[i].id });
    const made = await api("POST", `/boards/${board.id}/records/batch`, { records: [values("R-0", 0), values("R-1", 0), values("R-2", 0), values("S-0", 1)] }); assert.equal(made.status, 201);
    await b.open(`${base}/`, { width: 1440, height: 900 });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000), "app shown");
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes(${q(name)}))?.click()`);
    assert.ok(await b.waitFor("document.querySelectorAll('tr[data-record-context]').length === 4", 15000), "board shown");
    assert.ok(await b.waitFor("document.querySelector('.save-state')?.dataset.state === 'live'", 15000), "live updates on"); await sleep(300);
    await b.evaluate(`(() => { window.__real = window.fetch; window.__log = []; window.__rules = []; window.__held = null;
      window.fetch = (u, i) => {
        const url = new URL(String(u), location.href), m = String(i?.method || "GET").toUpperCase(), key = m + " " + url.pathname + url.search, entry = { key, body: String(i?.body || ""), answer: "" };
        if (m !== "GET") window.__log.push(entry);
        const n = window.__rules.findIndex((r) => new RegExp(r).test(key)); if (n < 0) return window.__real.call(window, u, i);
        window.__rules.splice(n, 1);
        return new Promise((resolve) => { window.__held = { key, letGo: () => { window.__held = null; resolve(window.__real.call(window, u, i)); }, refuse: (status) => { window.__held = null; entry.answer = "refused " + status; resolve(status === 429 ? new Response(JSON.stringify({ error: { code: "RATE_LIMITED", message: "x" } }), { status, headers: { "Content-Type": "application/json" } }) : new Response("", { status })); } }; });
      }; })()`);
    assert.deepEqual(await onScreen(), await onServer(board), "TEST SETUP: the screen and the server agree at the start");
    return board;
  }
  const hold = (pattern) => b.evaluate(`window.__rules.push(${q(pattern)})`);
  const held = async (what) => assert.ok(await b.waitFor("!!window.__held", 10000), `TEST SETUP: ${what} is being sent and held: ${JSON.stringify(await requests())}`);
  const refuse = (code) => b.evaluate(`window.__held.refuse(${code})`);
  const letGo = () => b.evaluate("window.__held.letGo()");

  // Delete column on the empty column: sent at once from the column menu (a popover: the board behind it stays in reach).
  async function deleteColumnHeld() {
    await hold("^DELETE /api/v1/boards/[^/]+/columns/spare");
    await openColumnMenu('[data-action="request-delete-column"]');
    await b.evaluate(`document.querySelector('#overlay-root [data-action="request-delete-column"]').click()`);
    await held("Delete column");
  }
  async function openColumnMenu(item) {
    await b.evaluate(`document.querySelector('th[data-column-key="spare"] [data-action="column-menu"]').click()`);
    assert.ok(await b.waitFor(`!!document.querySelector(${q(`#overlay-root ${item}`)})`, 5000), "TEST SETUP: the column menu is open"); await sleep(150);
  }
  // Record menu → Delete → the dialog → Confirm, with the mouse (so Confirm has the focus, then is disabled while it is sent).
  async function deleteRecordHeld(serial) {
    await b.evaluate(`document.querySelector(${q(`${row(serial)} [data-action="record-menu"]`)}).click()`);
    assert.ok(await b.waitFor(`!!document.querySelector('#overlay-root [data-action="delete"]')`, 5000), "TEST SETUP: record menu");
    await b.evaluate(`document.querySelector('#overlay-root [data-action="delete"]').click()`);
    assert.ok(await b.waitFor(`document.querySelector("#overlay-root .confirm-modal")?.contains(document.activeElement)`, 10000), "TEST SETUP: the dialog is open and has the focus"); await sleep(250);
    await hold("^DELETE /api/v1/records/");
    const p = await click('#overlay-root [data-action="confirm-delete-records"]'); assert.ok(p.reaches, `TEST SETUP: Confirm can be clicked (${p.hit})`);
    await held("Delete record");
  }

  // Mouse and keyboard routes JARC blocks while it is busy: each is tried, and the board, the windows and the requests stay as they were.
  async function tryBlocked(t, board, { toast = false } = {}) {
    const state = async () => ({ screen: await onScreen(), sent: (await requests()).length, editors: await b.evaluate(`document.querySelectorAll('form[data-action="quick-create-form"], form[data-action="record-form"], .cell-input, [data-action="draft-input"]').length`) });
    const before = await state(), changed = [];
    const attempt = async (what, run) => { const how = await run(), now = await state(), same = JSON.stringify(now) === JSON.stringify(before); t.diagnostic(`while held, ${what}: ${same ? "BLOCKED" : "ACCEPTED"} ${JSON.stringify({ how, ...(await status()), ...(same ? {} : { now }) })}`); if (!same) changed.push(what); };
    if (toast) await attempt("Undo in a message", async () => { if (!await has("#toast-region .toast button")) return "the message had already gone"; const p = await click("#toast-region .toast button"); return { ...p, messageStillThere: await has("#toast-region .toast button") }; });
    await attempt("New record", () => click('[data-action="open-form"]'));
    await attempt("+ Add record", () => click('tbody[data-group="North"] [data-action="inline-add"]'));
    await attempt("a click on a cell, then typing", async () => { const p = await click(cell("R-2", "notes")); await press("x"); await press("Enter"); await sleep(100); return p; });
    await attempt("Delete on the focused cell", async () => { await press("Delete"); await sleep(100); return b.evaluate("document.activeElement.dataset?.field || document.activeElement.tagName"); });
    await attempt("Ctrl+Z", async () => { await press("z", { modifiers: CTRL }); await sleep(150); });
    await attempt("the N shortcut", async () => { await press("n"); await sleep(150); });
    assert.deepEqual(changed, [], "blocked while the confirmed change is being sent: no row, value, window or request came from it");
  }

  // After the refusal. accepted: JARC showed the change while the confirmed one was being sent. wanted: the board with that change.
  // typed: what Review must list when the server's latest copy replaced the change, so Retry no longer has it.
  async function judge(t, board, { was, accepted, wanted, isCreate = false, mayBeKept = false, typed = null }) {
    await b.waitFor(`!["saving", "checking"].includes(document.querySelector(".save-state")?.dataset.state)`, 10000); await sleep(1200);
    const end = await report(t, board, "after the refusal", { overlay: await b.evaluate("document.querySelector('#overlay-root')?.textContent.trim().slice(0, 200)"), messages: await b.evaluate("document.querySelector('#toast-region')?.textContent.slice(0, 400)") });
    assert.deepEqual(end.server, was, "the server has neither change");
    const unsent = JSON.stringify(end.screen) !== JSON.stringify(end.server);
    assert.ok(!(unsent && CALM.includes(end.state)), `the status says "${end.text}" (${end.state}) while a change that was never sent is on screen: ${JSON.stringify(end.screen)} but the server holds ${JSON.stringify(end.server)}`);
    assert.deepEqual(end.screen, end.server, "the change that was never sent went back");
    if (!accepted) return; // nothing was taken, so nothing is owed
    assert.ok((mayBeKept ? OFFERED : ["error"]).includes(end.state), `the change JARC had shown is offered, not dropped without a word: "${end.text}" (${end.state})`);
    if (end.state !== "error") {
      await click(".save-state"); assert.ok(await b.waitFor(`document.querySelector("#overlay-root .kept-edits, #overlay-root .unsaved-creates")?.textContent.includes(${q(typed)})`, 5000), `Review lists ${typed}`);
      return;
    }
    if (isCreate) assert.equal(await creates(), 0, "no create was sent before Retry");
    if (await has("#overlay-root > *")) { await b.evaluate(`document.querySelector('#overlay-root [data-action="close-overlay"], #overlay-root .overlay')?.click()`); await sleep(200); }
    await click(".save-state");
    await b.waitFor(`${q(CALM)}.includes(document.querySelector(".save-state")?.dataset.state)`, 10000); await sleep(800);
    const retried = await report(t, board, "after Retry");
    assert.ok(CALM.includes(retried.state), `Retry saved it: "${retried.text}"`);
    assert.deepEqual(retried.server, wanted, "Retry brought the change to the server, once"); assert.deepEqual(retried.screen, wanted, "and it is on screen");
    if (isCreate) assert.equal(await creates(), 1, "the create was sent once");
  }
  const withNotes = (list, serial, notes) => sorted(list.map((x) => JSON.parse(x)).map((x) => (x[0] === serial ? [x[0], notes, x[2]] : x)));

  test("Delete records in its dialog: the mouse, typing, Ctrl+Z and a message's Undo change nothing while it is sent", async (t) => {
    const board = await start("Dialog blocked");
    // An earlier change of her own, saved: its message offers Undo above the dialog.
    await b.evaluate(`document.querySelector(${q(cell("R-2", "notes"))}).focus()`); await press("Delete");
    assert.ok(await b.waitFor("document.querySelector('.save-state')?.dataset.state === 'live' && !!document.querySelector('#toast-region .toast button')", 8000), "TEST SETUP: Notes cleared and saved");
    const was = withNotes(await onScreen(), "R-2", ""); assert.deepEqual(await onServer(board), was);
    await deleteRecordHeld("R-1");
    await tryBlocked(t, board, { toast: true });
    await refuse(429);
    assert.ok(await b.waitFor("/Nothing was changed/.test(document.querySelector('#overlay-root .dialog-error')?.textContent || '')", 10000), "the dialog says the delete was refused");
    await judge(t, board, { was, accepted: false });
  });

  test("Delete records in its dialog, keyboard only: Tab leaves the dialog while it is sent, and a paste goes into a cell", async (t) => {
    const board = await start("Dialog keyboard"), was = await onServer(board);
    await deleteRecordHeld("R-1");
    let tabs = 0, on = null; const path = [];
    for (; tabs < 300; tabs++) {
      await press("Tab");
      on = await b.evaluate(`(() => { const el = document.activeElement; return { cell: el.classList.contains("cell-display"), field: el.dataset?.field || null, what: el.tagName.toLowerCase() + (el.dataset?.action ? "[" + el.dataset.action + "]" : ""), inDialog: document.querySelector("#overlay-root").contains(el) }; })()`);
      if (path.length < 12) path.push(on.what);
      if (on.cell && on.field === "notes") break;
    }
    t.diagnostic(`while held, Tab ×${tabs + 1}: ${JSON.stringify({ reachedACell: on.cell, on, firstStops: path })}`);
    let accepted = false, wanted = was;
    if (on.cell) {
      const target = await paste("Pasted-7781"), now = await report(t, board, "while held, Ctrl+V on that cell", { target });
      accepted = JSON.stringify(now.screen) !== JSON.stringify(was);
      if (accepted) wanted = withNotes(was, target.row, "Pasted-7781");
      if (accepted) assert.deepEqual(now.screen, wanted, "TEST SETUP: only that cell changed");
    }
    await refuse(429);
    // A paste redraws the page, which closes the dialog (also before this change); the reason is then a message.
    assert.ok(await b.waitFor("/Nothing was changed/.test((document.querySelector('#overlay-root .dialog-error')?.textContent || '') + document.querySelector('#toast-region').textContent)", 10000), "JARC says the delete was refused, and why"); await sleep(500);
    if (accepted) assert.match(await b.evaluate("document.querySelector('#toast-region').textContent"), /Nothing was changed.*Your last change wasn't sent.*Retry/, "both are said: the refusal, and what became of the paste");
    await judge(t, board, { was, accepted, wanted });
  });

  // 429: the column was not deleted. 504: no usable answer, so JARC also checks the server (checkUnconfirmed) while the paste waits.
  // 409: refused as a conflict, so JARC reads the board again, which replaces the pasted value: it is in Review instead.
  for (const code of [429, 504, 409]) test(`Delete column from its menu (${code}): a click on a cell and Ctrl+V`, async (t) => {
    const board = await start(`Menu paste ${code}`), was = await onServer(board);
    await deleteColumnHeld();
    if (code === 429) await tryBlocked(t, board);
    const p = await click(cell("R-1", "notes")), target = await paste("Pasted-5521"), now = await report(t, board, "while held, click + Ctrl+V", { click: p, target });
    const accepted = JSON.stringify(now.screen) !== JSON.stringify(was), wanted = withNotes(was, "R-1", "Pasted-5521");
    if (accepted) assert.deepEqual(now.screen, wanted, "TEST SETUP: only that cell changed");
    await refuse(code); await judge(t, board, { was, accepted, wanted, mayBeKept: code !== 429, typed: "Pasted-5521" });
  });

  // 409 made up by the test: the board is as it was, so Retry still has the move. "changed": a colleague really changed the board and the
  // dragged row, so the server itself refuses and JARC reads both again: Retry sends the move, or Review has it and Retry isn't offered.
  for (const code of [429, 409, "changed"]) test(`Delete column from its menu (${code}): a row dragged into another group`, async (t) => {
    const board = await start(`Menu drag ${code}`); let was = await onServer(board);
    await deleteColumnHeld();
    const p = await drag(`${row("R-2")} [data-action="row-drag"]`, `${row("S-0")} td[data-column-key="serial"]`), now = await report(t, board, "while held, row drag", { drag: p });
    const accepted = JSON.stringify(now.screen) !== JSON.stringify(was), wanted = sorted(was.map((x) => JSON.parse(x)).map((x) => (x[0] === "R-2" ? [x[0], x[1], "South"] : x)));
    if (accepted) assert.deepEqual(now.screen, wanted, "TEST SETUP: only that row moved");
    if (code !== "changed") { await refuse(code); return judge(t, board, { was, accepted, wanted, mayBeKept: code === 409, typed: "To “South”" }); }
    const record = (await api("GET", `/boards/${board.id}/records?limit=50`)).body.items.find((r) => r.values.serial === "R-2"), now2 = (await api("GET", `/boards/${board.id}`)).body.board;
    assert.equal((await api("PATCH", `/records/${record.id}`, { expectedVersion: record.version, values: { notes: "theirs" } })).status, 200);
    assert.equal((await api("PATCH", `/boards/${board.id}`, { expectedVersion: now2.version, name: "Menu drag renamed" })).status, 200);
    was = await onServer(board); await letGo(); await judge(t, board, { was, accepted, wanted: withNotes(wanted, "R-2", "theirs"), mayBeKept: true, typed: "To “South”" });
  });

  // Change type on an empty column: the server's check runs first, and JARC is not busy yet, so an editor can be opened. The check's answer
  // starts the change by itself (convertColumnType → runBusy), and leaving the editor then saves what was typed (focusout).
  for (const what of ["a new record in the draft row", "a cell edited in place"]) test(`Change type after its check: ${what}`, async (t) => {
    const isCreate = what.startsWith("a new"), board = await start(isCreate ? "Type draft" : "Type edit"), was = await onServer(board), typed = isCreate ? "Typed-Item-3390" : "Typed-Notes-3391";
    await hold("^POST /api/v1/boards/[^/]+/columns/spare/type\\?dryRun=true");
    await openColumnMenu('[data-action="change-column-type"]');
    await b.evaluate(`document.querySelector('#overlay-root [data-action="change-column-type"]').click()`);
    assert.ok(await b.waitFor(`!!document.querySelector('#overlay-root [data-action="choose-new-type"][data-type="number"]')`, 5000), "TEST SETUP: the list of types");
    await b.evaluate(`document.querySelector('#overlay-root [data-action="choose-new-type"][data-type="number"]').click()`);
    await held("the server's check");
    await click(isCreate ? 'tbody[data-group="North"] [data-action="inline-add"]' : cell("R-1", "notes"));
    const input = isCreate ? '[data-action="draft-input"]' : ".cell-input";
    assert.ok(await b.waitFor(`document.activeElement?.matches(${q(input)})`, 3000), "TEST SETUP: the editor is open and has the focus");
    await type(typed);
    await hold("^POST /api/v1/boards/[^/]+/columns/spare/type$"); await letGo(); await held("Change type");
    if (isCreate) await press("Enter"); await sleep(150); // in a cell's editor Enter would only add a line while JARC is busy
    t.diagnostic(`while held, Enter in the editor: ${JSON.stringify({ ...(await status()), stillTyping: await b.evaluate(`document.querySelector(${q(input)})?.value ?? null`), screen: await onScreen() })}`);
    await press("Tab"); await sleep(250);
    const now = await report(t, board, "while held, leaving the editor (Tab)", { stillTyping: await b.evaluate(`document.querySelector(${q(input)})?.value ?? null`) });
    const wanted = isCreate ? sorted([...was.map((x) => JSON.parse(x)), [typed, "", "North"]]) : withNotes(was, "R-1", typed);
    const accepted = JSON.stringify(now.screen) === JSON.stringify(wanted);
    assert.ok(accepted || now.stillTyping === typed, `what was typed is on the board or still in its editor, never gone without a word: ${JSON.stringify(now.screen)}`);
    await refuse(429);
    if (accepted) { await judge(t, board, { was, accepted, wanted, isCreate }); return; }
    // Kept in its editor (a blocked commit): nothing was sent, and the typed text is still there after the refusal.
    await sleep(1500); await report(t, board, "after the refusal");
    assert.deepEqual(await onServer(board), was); assert.equal(await b.evaluate(`document.querySelector(${q(input)})?.value ?? null`), typed, "the typed text is still in its editor");
  });
});
