// A new record the server refused (or whose answer was lost) while a colleague changes the board, in the REAL app (headless browser, fake
// MongoDB, synthetic data only). The colleague's change makes JARC read the board again whole, which holds only the server's records: what
// was typed must stay reviewable, nothing is sent again by itself, and the colleague's change (or delete) wins.
// Person 1 (Ana) is the browser and creates through New record (quick create: the form whose save is shown at once and can be rolled back;
// Notes is a required column, so the form asks for it). Person 2 (Ben) is a second signed-in session from node, with its own cookie and CSRF token.
// Ana's live events are held until Ben's board change (board.updated) AND record change are both stored, so one batch brings both.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");
const BROWSER = findBrowser(), ANA = "0c0c0c0c-0000-4000-8000-0000000004a1", BEN = "0c0c0c0c-0000-4000-8000-0000000004b2";
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "notes", label: "Notes", type: "text", required: true }];
const NOT_SAVED = /(wasn't|weren't|was not|not) saved|didn't save/i;
// "change" events of the live stream are queued while window.__holdLive is true (installed on every new document).
const HOLD_LIVE = `(() => { const Real = window.EventSource; window.__holdLive = false; window.__liveHeld = [];
  window.__releaseLive = () => { window.__holdLive = false; for (const x of window.__liveHeld.splice(0)) x.run(); };
  window.EventSource = class extends Real { addEventListener(type, fn, o) { return super.addEventListener(type, type !== "change" ? fn : (e) => { if (window.__holdLive) window.__liveHeld.push({ action: JSON.parse(e.data).action, run: () => fn.call(this, e) }); else fn.call(this, e); }, o); } }; })();`;

// A signed-in session of its own, outside the browser. Answers { status, body }.
async function secondPerson(base, oid, name) {
  const jar = new Map(); let csrf = "";
  const call = async (method, p, body) => {
    const r = await fetch(base + p, { method, headers: { "Content-Type": "application/json", Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...(csrf ? { "X-CSRF-Token": csrf } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    for (const line of r.headers.getSetCookie()) { const [, k, v] = /^([^=]+)=([^;]*)/.exec(line); if (v) jar.set(k, v); else jar.delete(k); }
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const { nonce } = (await call("POST", "/api/v1/auth/sign-in/start")).body;
  const { token } = (await call("GET", `/__test/id-token?oid=${oid}&name=${name}&email=${name}@example.invalid&admin=1&nonce=${encodeURIComponent(nonce)}`)).body;
  assert.equal((await call("POST", "/api/v1/auth/session", { idToken: token })).status, 201, "person 2 signed in");
  csrf = (await call("GET", "/api/v1/auth/session")).body.csrfToken;
  return (method, p, body) => call(method, `/api/v1${p}`, body);
}

describe("a refused or unconfirmed new record while a colleague changes the board (real app, headless browser)", { timeout: 300000, skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b, ben, ws;
  const act = (data) => b.evaluate(`(() => { const el = document.createElement("button"); el.type = "button"; Object.assign(el.dataset, ${JSON.stringify(data)}); document.querySelector("#app").append(el); el.click(); el.remove(); })()`);
  const status = () => b.evaluate("(() => { const s = document.querySelector('.save-state'); return { state: s?.dataset.state, text: s?.textContent, title: s?.title }; })()");
  const inState = async (what, ...s) => { if (!await b.waitFor(`${JSON.stringify(s)}.includes(document.querySelector(".save-state")?.dataset.state)`, 15000)) assert.fail(`${what}: expected ${s.join(" / ")}, got ${JSON.stringify(await status())}`); };
  const row = (serial) => `tr[data-record-context]:has([aria-label="Item: ${serial}"])`;
  const rowsShown = (serial) => b.evaluate(`document.querySelectorAll(${JSON.stringify(row(serial))}).length`);
  const notesShown = (serial, text) => b.waitFor(`document.querySelector(${JSON.stringify(`${row(serial)} td[data-column-key="notes"]`)})?.textContent.includes(${JSON.stringify(text)})`, 10000);
  const overlay = () => b.evaluate("(() => { const o = document.querySelector('#overlay-root'); return { text: o.textContent, kept: o.querySelectorAll('.kept-edit').length, actions: [...o.querySelectorAll('[data-action]')].map((x) => x.dataset.action) }; })()");
  const onServer = async (board) => (await ben("GET", `/boards/${board.id}/records?limit=50`)).body.items;
  // Creates that reached the server (counted there, so also across a reload) and writes naming the record that left the page.
  const createsReceived = async (board) => (await (await fetch(`${base}/__test/stats`)).json()).log.filter((x) => x === `POST /boards/${board.id}/records`).length;
  const sentFromPage = (name) => b.evaluate(`window.__sent.filter((x) => x.includes(${JSON.stringify(name)})).length`);
  // Everything this browser keeps for the site: localStorage, sessionStorage and every IndexedDB store (no database is created by looking).
  const stored = () => b.evaluate(`(async () => { const out = [JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage })];
    for (const { name } of await indexedDB.databases()) out.push(await new Promise((resolve, reject) => { const r = indexedDB.open(name); r.onerror = () => reject(r.error); r.onsuccess = () => { const db = r.result, names = [...db.objectStoreNames]; if (!names.length) { db.close(); resolve(name); return; } const tx = db.transaction(names), all = names.map((n) => tx.objectStore(n).getAll()); tx.oncomplete = () => { db.close(); resolve(name + JSON.stringify(all.map((x) => x.result))); }; tx.onerror = () => reject(tx.error); }; }));
    return out.join("\\n"); })()`);
  const inPage = () => b.evaluate("document.documentElement.outerHTML + [...document.querySelectorAll('input, textarea')].map((x) => x.value).join('\\n')");
  const signIn = () => b.evaluate(`(async () => { const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=${ANA}&name=ana&email=ana@example.invalid&admin=1&nonce=" + encodeURIComponent(start.nonce))).json(); return (await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) })).status; })()`);
  const openBoard = async (name) => {
    await b.open(`${base}/`, { width: 1440, height: 900 });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000), "app shown");
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes(${JSON.stringify(name)}))?.click()`);
    assert.ok(await b.waitFor(`!!document.querySelector(${JSON.stringify(row("R-0"))})`, 15000), "board shown");
    await inState("live updates on", "live");
  };
  before(async () => {
    const port = await freePort(); base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port)], { stdio: "ignore" });
    await waitForServer(base, { child: server }); ben = await secondPerson(base, BEN, "ben");
    ws = (await ben("POST", "/workspaces", { name: "Refused" })).body.workspace;
    b = await launch(BROWSER); await b.send("Page.addScriptToEvaluateOnNewDocument", { source: HOLD_LIVE });
    await b.open(`${base}/api/v1/health`, { width: 1280 }); assert.equal(await signIn(), 201, "person 1 signed in");
  });
  after(async () => { await b?.close(); server?.kill(); });

  // A board with R-0, R-1 and R-2, open in Ana's browser; then the next record create is refused (a 429: confirmed, the server never gets it)
  // or really made with its answer lost. Counted in the page: writes, whole reads of the board's records, and whole replacements on screen.
  async function start(name, mode, count = 3) {
    const board = (await ben("POST", `/workspaces/${ws.id}/boards`, { name, columns: COLUMNS, groups: [{ name: "North" }, { name: "South" }] })).body.board;
    const made = await ben("POST", `/boards/${board.id}/records/batch`, { records: Array.from({ length: count }, (_, i) => i).map((i) => ({ values: { serial: `R-${i}`, notes: "old" }, groupId: board.groups[0].id })) }); assert.equal(made.status, 201);
    await openBoard(name);
    await b.evaluate(`(() => {
      StorageService.CHECK_DELAYS = [300, 300]; window.__holdLive = true;
      window.__real = window.fetch; window.__sent = []; window.__reads = 0; window.__replaced = 0; window.__said = []; window.__copied = []; let armed = true;
      const replace = ResourceReconcile.prototype.replaceBoardRecords; ResourceReconcile.prototype.replaceBoardRecords = function (...a) { window.__replaced++; return replace.apply(this, a); };
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t) => { window.__copied.push(String(t)); } } });
      window.fetch = (u, i) => {
        const url = new URL(String(u), location.href), m = String(i?.method || "GET").toUpperCase();
        if (m === "GET" && url.pathname.endsWith("/boards/${board.id}/records") && url.searchParams.has("limit")) window.__reads++;
        if (m !== "GET") window.__sent.push(m + " " + url.pathname + " " + String(i?.body || ""));
        if (armed && m === "POST" && /\\/boards\\/[^/]+\\/records(\\/batch)?$/.test(url.pathname)) {
          armed = false;
          if (${JSON.stringify(mode)} === "refused") return Promise.resolve(new Response(JSON.stringify({ error: { code: "RATE_LIMITED", message: "x" } }), { status: 429, headers: { "Content-Type": "application/json" } }));
          return window.__real.call(window, u, i).then(() => { throw new TypeError("Failed to fetch"); });
        }
        return window.__real.call(window, u, i);
      };
      // Every message shown from now on (toasts, dialogs, the save status and its tooltip).
      const note = () => { const s = document.querySelector(".save-state"); for (const t of [document.querySelector("#toast-region")?.textContent, document.querySelector("#overlay-root")?.textContent, s?.textContent, s?.title]) if (t && !window.__said.includes(t)) window.__said.push(t); };
      new MutationObserver(note).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["title", "data-state"] });
    })()`);
    return board;
  }
  // New record → the form, filled and submitted; its failure is shown in the form, which Ana then closes.
  async function create(item, notes) {
    await act({ action: "open-form" });
    assert.ok(await b.waitFor(`!!document.querySelector('form[data-action="quick-create-form"] [name="notes"]')`, 5000), "the New record form asks for Item and Notes");
    await b.evaluate(`(() => { const f = document.querySelector('form[data-action="quick-create-form"]'); f.elements.serial.value = ${JSON.stringify(item)}; f.elements.notes.value = ${JSON.stringify(notes)}; f.requestSubmit(); })()`);
    assert.ok(await b.waitFor(`!!document.querySelector('form[data-action="quick-create-form"] .quick-create-error')?.textContent.trim()`, 10000), "the form says the save failed");
    await act({ action: "close-overlay" });
    assert.ok(await b.waitFor("!document.querySelector('#overlay-root form')", 5000), "form closed");
  }
  // Ben changes the board's description (board.updated: the whole board is read again) and a record; Ana's page then gets both at once.
  async function colleague(board, change) {
    const was = await b.evaluate("({ reads: window.__reads, replaced: window.__replaced })"); // before Ben's changes: JARC may also read them by itself before the events are let go
    const now = (await ben("GET", `/boards/${board.id}`)).body.board;
    assert.equal((await ben("PATCH", `/boards/${board.id}`, { expectedVersion: now.version, description: "Changed by Ben" })).status, 200, "board changed");
    const r1 = (await onServer(board)).find((r) => r.values.serial === "R-1");
    const done = change === "delete" ? await ben("DELETE", `/records/${r1.id}?expectedVersion=${r1.version}`) : await ben("PATCH", `/records/${r1.id}`, { expectedVersion: r1.version, values: { notes: "from Ben" } });
    assert.equal(done.status, 200, "record changed");
    assert.ok(await b.waitFor(`["board.updated", "${change === "delete" ? "record.deleted" : "record.updated"}"].every((a) => window.__liveHeld.some((x) => x.action === a))`, 15000), "both changes announced to person 1");
    await b.evaluate("window.__releaseLive()");
    assert.ok(await b.waitFor(`window.__reads > ${was.reads}`, 10000), "TEST SETUP: the colleague's change must make JARC read the board's records again whole");
    assert.ok(await b.waitFor(`window.__replaced > ${was.replaced}`, 10000), `TEST SETUP: the board's records must be replaced whole (ResourceApiAdapter.commitRemote → replaceBoardRecords): before ${JSON.stringify(was)}, now ${JSON.stringify(await b.evaluate("({ reads: window.__reads, replaced: window.__replaced, sent: window.__sent.length, held: window.__liveHeld.length, live: document.querySelector('.save-state').dataset.state })"))}`);
  }
  async function review() {
    await b.evaluate("document.querySelector('.save-state').click()");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .unsaved-creates')", 5000), "Review open");
    return overlay();
  }

  test("refused, then the colleague changes a record: kept, named and reviewable; sent once; Lock warns, then clears it", async () => {
    const item = "Typed-Item-4471", notes = "Typed-Notes-4471", typed = [item, notes], board = await start("Refused change", "refused");
    await create(item, notes);
    await inState("the refused save waits", "error");
    await colleague(board, "update");
    // 1. Never "saved", nor an "error" whose Retry has nothing left to send; the message names the record and offers Review.
    await inState("the new record is kept for Review", "kept", "conflict");
    assert.ok(await b.waitFor(`[...document.querySelectorAll("#toast-region .toast")].some((t) => t.textContent.includes(${JSON.stringify(item)}) && /wasn't saved/.test(t.textContent) && /Review/.test(t.querySelector("button")?.textContent || ""))`, 5000), `the message names the record and offers Review: ${JSON.stringify(await b.evaluate("document.querySelector('#toast-region')?.textContent"))}`);
    const shown = await status(); assert.match(shown.text, /Review/); assert.doesNotMatch(shown.text, /Retry/);
    // 3. The colleague's change won; the record was sent once and isn't on the server or the board.
    assert.ok(await notesShown("R-1", "from Ben"), "the colleague's change is on the screen");
    // 2. Review: every typed value, Copy and Forget, nothing that sends or creates it.
    const open = await review();
    for (const x of typed) assert.ok(open.text.includes(x), `Review shows ${x}: ${JSON.stringify(open.text)}`);
    assert.match(open.text, NOT_SAVED); assert.equal(open.kept, 1);
    assert.deepEqual(open.actions.filter((x) => x !== "close-overlay").sort(), ["kept-edit-copy", "kept-edit-forget"], "only Copy and Forget");
    await b.evaluate("document.querySelector('#overlay-root [data-action=\"kept-edit-copy\"]').click()");
    assert.ok(await b.waitFor("window.__copied.length === 1", 5000), "Copy writes to the clipboard");
    const copied = (await b.evaluate("window.__copied"))[0]; for (const x of typed) assert.ok(copied.includes(x), `${x} copied: ${JSON.stringify(copied)}`);
    await act({ action: "close-overlay" }); await inState("still offered after Review", "kept");
    const records = await onServer(board);
    assert.deepEqual(records.map((r) => r.values.serial).sort(), ["R-0", "R-1", "R-2"], "the refused record is not on the server");
    assert.equal(records.find((r) => r.values.serial === "R-1").values.notes, "from Ben");
    assert.equal(await rowsShown(item), 0, "nor shown as if it were saved");
    assert.equal(await sentFromPage(item), 1, "sent once (the refused one), never again");
    // 4. Only in memory; Lock asks first, then clears it.
    let kept = await stored(); for (const x of typed) assert.ok(!kept.includes(x), `${x} is in no browser storage before Lock`);
    await act({ action: "lock-session" });
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000), "Lock asks first");
    const asked = await overlay(); assert.match(asked.text, NOT_SAVED); assert.match(asked.text, /cleared if you lock/);
    assert.equal(await b.evaluate("!!document.querySelector('main.entra-login')"), false, "not locked before the answer");
    await b.evaluate("document.querySelector('#overlay-root .confirm-modal .danger-button').click()");
    assert.ok(await b.waitFor("!!document.querySelector('main.entra-login')", 5000), "locked");
    const clean = async (when) => { const page = await inPage(); kept = await stored(); for (const x of typed) { assert.ok(!page.includes(x), `${when}: ${x} is not in the page`); assert.ok(!kept.includes(x), `${when}: ${x} is in no browser storage`); } };
    await clean("locked");
    assert.equal(await signIn(), 201); await openBoard("Refused change"); await clean("signed in again");
    assert.equal(await createsReceived(board), 0, "no create ever reached the server");
    assert.equal((await onServer(board)).length, 3);
  });

  test("the answer is lost after the server stored it: on the server once, never called 'not saved', never sent twice", async () => {
    const item = "Typed-Item-5582", notes = "Typed-Notes-5582", board = await start("Lost answer", "lost");
    await create(item, notes);
    await inState("the outcome is unknown", "unconfirmed");
    assert.ok(await b.waitFor(`document.querySelectorAll(${JSON.stringify(row(item))}).length === 1`, 10000), "back online, the board was read again and shows the stored record");
    await colleague(board, "update");
    assert.ok(await notesShown("R-1", "from Ben"), "the colleague's change is on the screen");
    await inState("the new record is still offered", "unconfirmed", "kept", "conflict");
    // "unconfirmed" offers a check first (it sends no create); the save status then offers Review.
    if ((await status()).state === "unconfirmed") { await b.evaluate("document.querySelector('.save-state').click()"); await inState("checked: Review offered", "kept", "conflict"); }
    const open = await review();
    assert.match(open.text, /couldn't confirm/); for (const x of [item, notes]) assert.ok(open.text.includes(x), `Review shows ${x}`);
    await act({ action: "close-overlay" });
    assert.ok(await b.waitFor(`document.querySelectorAll(${JSON.stringify(row(item))}).length === 1`, 10000), "shown once");
    const records = await onServer(board);
    assert.equal(records.filter((r) => r.values.serial === item).length, 1, "on the server exactly once"); assert.equal(records.length, 4);
    assert.equal(await sentFromPage(item), 1, "sent once"); assert.equal(await createsReceived(board), 1);
    const said = await b.evaluate("window.__said");
    assert.deepEqual(said.filter((x) => NOT_SAVED.test(x)), [], "never called 'not saved'");
    assert.deepEqual(said.filter((x) => /wasn't created/.test(x)), [], "nor 'wasn't created'"); assert.ok(said.some((x) => /couldn't confirm whether the record was created/.test(x)), "the form said so");
  });

  test("25 records copied in one request, its answer lost: Review shows all 25, Copy all copies them, nothing is sent again, Lock clears them", async () => {
    const board = await start("Lost batch", "lost", 25), names = Array.from({ length: 25 }, (_, i) => `R-${i} copy`);
    await b.evaluate(`(() => { const box = document.querySelector('[data-action="select-all"]'); box.click(); })()`);
    assert.ok(await b.waitFor("!!document.querySelector('[data-action=\"bulk-duplicate\"]')", 5000), "the selection bar"); await b.evaluate("document.querySelector('[data-action=\"bulk-duplicate\"]').click()");
    assert.ok(await b.waitFor("window.__said.some((x) => /the 25 new records is kept/.test(x))", 10000), `the message counts them: ${JSON.stringify(await b.evaluate("window.__said"))}`);
    await inState("the outcome is unknown", "unconfirmed"); await colleague(board, "update");
    if ((await status()).state === "unconfirmed") { await b.evaluate("document.querySelector('.save-state').click()"); await inState("checked: Review offered", "kept", "conflict"); }
    assert.match((await status()).text, /Unconfirmed new records/);
    const open = await review(); for (const x of names) assert.ok(open.text.includes(x), `Review shows ${x}`);
    assert.equal(await b.evaluate("document.querySelectorAll('#overlay-root .unsaved-create').length"), 25); assert.doesNotMatch(open.text, /Showing|Not all are kept/);
    await b.evaluate("document.querySelector('#overlay-root [data-action=\"unsaved-copy-all\"]').click()"); assert.ok(await b.waitFor("window.__copied.length === 1", 5000), "Copy all");
    const copied = (await b.evaluate("window.__copied"))[0]; for (const x of names) assert.ok(copied.includes(`Item: ${x}\n`), `${x} copied`);
    await act({ action: "close-overlay" });
    const said = await b.evaluate("window.__said"); assert.deepEqual(said.filter((x) => NOT_SAVED.test(x)), [], "never called 'not saved'");
    const serials = (await onServer(board)).map((r) => r.values.serial); assert.equal(serials.length, 50, "each is on the server once"); assert.equal(new Set(serials).size, 50); assert.equal(await sentFromPage("R-7 copy"), 1, "one request");
    await act({ action: "lock-session" }); assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000), "Lock asks first"); assert.match((await overlay()).text, /25 new records/);
    await b.evaluate("document.querySelector('#overlay-root .confirm-modal .danger-button').click()"); assert.ok(await b.waitFor("!!document.querySelector('main.entra-login')", 5000), "locked"); assert.ok(!(await inPage()).includes("R-7 copy"), "nothing left in the page");
    assert.equal(await signIn(), 201);
  });

  test("refused, then the colleague deletes a record: the delete stands, also after person 1 saves again; the typed values are kept", async () => {
    const item = "Typed-Item-6693", notes = "Typed-Notes-6693", board = await start("Refused delete", "refused");
    await create(item, notes);
    await inState("the refused save waits", "error");
    await colleague(board, "delete");
    await inState("the new record is kept for Review", "kept", "conflict");
    assert.ok(await b.waitFor(`!document.querySelector(${JSON.stringify(row("R-1"))})`, 10000), "the deleted record left the screen");
    const r0 = await b.evaluate(`document.querySelector(${JSON.stringify(row("R-0"))}).dataset.recordContext`);
    await act({ action: "edit", id: r0 });
    assert.ok(await b.waitFor(`!!document.querySelector('form[data-action="record-form"] [name="notes"]')`, 5000), "record form");
    await b.evaluate(`(() => { const f = document.querySelector('form[data-action="record-form"]'); f.querySelector('[name="notes"]').value = "saved later"; f.requestSubmit(); })()`);
    let records = []; const end = Date.now() + 10000;
    while (Date.now() < end) { records = await onServer(board); if (records.find((r) => r.values.serial === "R-0")?.values.notes === "saved later") break; await sleep(100); }
    assert.equal(records.find((r) => r.values.serial === "R-0")?.values.notes, "saved later", "the later change is saved");
    assert.ok(await b.waitFor("!document.querySelector('#overlay-root form')", 5000), "form closed");
    await inState("the typed values are still offered", "kept", "conflict");
    const open = await review(); for (const x of [item, notes]) assert.ok(open.text.includes(x), `Review shows ${x}`);
    await act({ action: "close-overlay" });
    assert.deepEqual((await onServer(board)).map((r) => r.values.serial).sort(), ["R-0", "R-2"], "neither the deleted nor the refused record is on the server");
    assert.equal(await rowsShown("R-1"), 0, "the deleted record isn't brought back"); assert.equal(await rowsShown(item), 0);
    assert.equal(await sentFromPage(item), 1, "sent once, never again"); assert.equal(await createsReceived(board), 0);
  });
});
