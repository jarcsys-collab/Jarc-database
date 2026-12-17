// "Duplicate board" on a board with records, then work in the SAME tab without loading the page again, in the REAL app (headless
// browser, fake MongoDB, synthetic data only). Before the fix the copy's rows kept their source's IDs in the tab: every later edit
// or delete (on the source, the copy and any other board) was refused before it was sent, and Undo of the duplication deleted
// every source record and created it again under a new ID. Each test reads what is stored on the boards (IDs too) from the
// server, checks exactly what was sent, and looks at both boards in a newly loaded page.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");
const BROWSER = findBrowser(), ANA = "0d0d0d0d-0000-4000-8000-0000000005a2", q = JSON.stringify;
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "notes", label: "Notes", type: "text" }];

describe("Duplicate board, then work in the same tab (real app, headless browser)", { timeout: 560000, skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b, ws, n = 0;
  const api = (method, p, body) => b.evaluate(`(async () => { const real = window.__real || window.fetch, csrf = (await (await real("/api/v1/auth/session")).json()).csrfToken; const r = await real("/api/v1" + ${q(p)}, { method: ${q(method)}, headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf || "" }, ${body ? `body: ${q(JSON.stringify(body))}` : ""} }); return { status: r.status, body: await r.json().catch(() => null) }; })()`);
  const click = (selector) => b.evaluate(`(() => { const el = document.querySelector(${q(selector)}); if (!el) return false; el.click(); return true; })()`);
  const status = () => b.evaluate("document.querySelector('.save-state')?.dataset.state");
  // What a board holds on the server: { "K1": { id, notes }, … }; null when the board is gone.
  const stored = async (id) => { const r = await api("GET", `/boards/${id}/records?limit=50`); return r.status === 200 ? Object.fromEntries(r.body.items.map((x) => [x.values.serial, { id: String(x.id), notes: x.values.notes }])) : null; };
  const shown = () => b.evaluate(`[...document.querySelectorAll('tr[data-record-context]')].map((tr) => (tr.querySelector('[aria-label^="Item: "]')?.getAttribute("aria-label").slice(6) || "?") + ":" + (tr.querySelector('td[data-column-key="notes"]')?.innerText.trim() || "")).sort()`);
  const listOf = (rows) => Object.entries(rows).map(([name, r]) => `${name}:${r.notes}`).sort();
  const openBoard = async (name, rows) => { await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes(${q(name)}) && (${q(name)}.endsWith(" copy") || !el.textContent.includes(${q(name + " copy")})))?.click()`); const ok = await b.waitFor(`document.querySelectorAll('tr[data-record-context]').length === ${rows}`, 10000); await sleep(500); return ok; };
  const settle = async () => { await b.waitFor(`!["saving", "checking"].includes(document.querySelector(".save-state")?.dataset.state)`, 20000); await sleep(1500); };
  const watch = () => b.evaluate(`(() => { window.__real = window.fetch; window.__log = []; window.fetch = async (u, i) => { const url = new URL(String(u), location.href), m = String(i?.method || "GET").toUpperCase(); const r = await window.__real.call(window, u, i); if (m !== "GET" && !/\\/me\\//.test(url.pathname)) window.__log.push(m + " " + url.pathname.replace("/api/v1", "") + " " + r.status); return r; }; })()`);
  const sent = () => b.evaluate("(window.__log || []).splice(0)");
  const edit = async (serial, text) => { assert.ok(await click(`tr:has([aria-label="Item: ${serial}"]) td[data-column-key="notes"] .cell-display`), `the Notes cell of ${serial}`); assert.ok(await b.waitFor("!!document.querySelector('td.is-editing .cell-input')", 3000), "cell editor open");
    await b.evaluate(`(() => { const i = document.querySelector('td.is-editing .cell-input'); i.focus(); i.value = ${q(text)}; i.dispatchEvent(new Event("input", { bubbles: true })); i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); i.blur(); })()`); await settle(); };
  const del = async (serial) => { assert.ok(await click(`tr[data-record-context]:has([aria-label="Item: ${serial}"]) [data-action="record-menu"]`), `the menu of ${serial}`); assert.ok(await b.waitFor(`!!document.querySelector('#overlay-root [data-action="delete"]')`, 4000), "Delete in the menu"); await click('#overlay-root [data-action="delete"]');
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .confirm-modal')", 5000), "the confirmation"); assert.ok(await b.evaluate(`(() => { const x = [...document.querySelectorAll('#overlay-root .confirm-modal button')].find((el) => /^(Delete|Confirm)/.test(el.textContent.trim())); x?.click(); return !!x; })()`), "confirmed"); await settle(); };
  const undo = async () => { await click('#overlay-root [data-action="close-overlay"]'); await b.evaluate(`(() => { document.activeElement?.blur?.(); document.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true })); })()`); await settle(); };
  // A source board (K1, K2, K3) and an unrelated board (O1); the source is opened and duplicated through its menu, as a person does.
  const duplicated = async () => {
    const name = `Src ${(n += 1)}`, make = async (title, list) => { const board = (await api("POST", `/workspaces/${ws.id}/boards`, { name: title, columns: COLUMNS, groups: [{ name: "North" }] })).body.board; for (const x of list) assert.equal((await api("POST", `/boards/${board.id}/records`, { values: { serial: x, notes: `n-${x}` }, groupId: board.groups[0].id })).status, 201); return board; };
    const src = await make(name, ["K1", "K2", "K3"]), other = await make(`Other ${n}`, ["O1"]);
    await b.open(`${base}/`, { width: 1440, height: 900 });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000), "TEST SETUP: app shown"); assert.ok(await openBoard(name, 3), "TEST SETUP: source board shown");
    assert.ok(await b.waitFor("document.querySelector('.save-state')?.dataset.state === 'live'", 15000), "TEST SETUP: live updates on"); await watch();
    const before = await stored(src.id);
    assert.ok(await click('[data-action="board-menu"][data-current="1"]'), "TEST SETUP: board menu"); assert.ok(await b.waitFor(`!!document.querySelector('#overlay-root [data-action="duplicate-board"]')`, 5000), "TEST SETUP: Duplicate board in the menu");
    await click('#overlay-root [data-action="duplicate-board"]'); await settle(); await sleep(1000);
    const copy = ((await api("GET", `/workspaces/${ws.id}/boards`)).body.items || []).find((x) => x.name === `${name} copy`);
    assert.ok(copy, "the copy board is stored"); const copied = await stored(copy.id);
    assert.deepEqual(listOf(copied), listOf(before), "the copy holds the same records");
    assert.deepEqual(await stored(src.id), before, "duplicating changed nothing on the source: same records under the same IDs");
    const ids = new Set(Object.values(before).map((r) => r.id)); for (const r of Object.values(copied)) assert.ok(!ids.has(r.id), "the copy's records have IDs of their own");
    assert.deepEqual(await sent(), [`POST /workspaces/${ws.id}/boards 201`, `POST /boards/${copy.id}/records/batch 201`], "the duplication sent the new board and its records, nothing else");
    assert.equal(await status(), "live", "saved");
    return { name, src, other, copy, before, copied };
  };
  // A newly loaded page shows, on each board, what the server holds.
  const newTab = async (boards) => {
    await b.open(`${base}/`, { width: 1440, height: 900 }); assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000), "the app is shown again"); await sleep(2000);
    for (const [name, id] of boards) { const rows = await stored(id); assert.ok(await openBoard(name, Object.keys(rows).length), `${name}: ${Object.keys(rows).length} rows in a newly loaded page`); assert.deepEqual(await shown(), listOf(rows), `${name} shows what is stored`); assert.equal(await status(), "live"); }
  };

  before(async () => {
    const port = await freePort(); base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port)], { stdio: "ignore" });
    await waitForServer(base, { child: server }); b = await launch(BROWSER);
    await b.open(`${base}/api/v1/health`, { width: 1280 });
    assert.equal(await b.evaluate(`(async () => { const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=${ANA}&name=ana&email=ana@example.invalid&admin=1&nonce=" + encodeURIComponent(start.nonce))).json(); return (await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) })).status; })()`), 201);
    ws = (await api("POST", "/workspaces", { name: "Duplicates" })).body.workspace;
  });
  after(async () => { await b?.close(); server?.kill(); });

  test("the source board: an edit and a delete are sent for exactly that record; every other record keeps its ID", async () => {
    const { name, src, copy, before, copied } = await duplicated();
    assert.ok(await openBoard(name, 3), "the source board again"); await settle(); await sent();
    await edit("K1", "changed");
    assert.deepEqual(await sent(), [`PATCH /records/${before.K1.id} 200`], "the edit: one request, for K1 of the source");
    assert.equal(await status(), "live"); assert.deepEqual(await shown(), ["K1:changed", "K2:n-K2", "K3:n-K3"]);
    await del("K2");
    assert.deepEqual(await sent(), [`DELETE /records/${before.K2.id} 200`], "the delete: one request, for K2 of the source; nothing is created");
    assert.deepEqual(await stored(src.id), { K1: { id: before.K1.id, notes: "changed" }, K3: before.K3 }, "the source: K1 changed, K2 gone, K3 untouched, same IDs");
    assert.deepEqual(await stored(copy.id), copied, "the copy is untouched");
    assert.equal(await status(), "live"); assert.deepEqual(await shown(), ["K1:changed", "K3:n-K3"]);
    await undo(); // of the delete: that one record comes back (a new record, as for any undone delete); nothing else is touched
    const after = await stored(src.id);
    assert.deepEqual(listOf(after), ["K1:changed", "K2:n-K2", "K3:n-K3"]); assert.equal(after.K1.id, before.K1.id); assert.equal(after.K3.id, before.K3.id);
    assert.deepEqual(await sent(), [`POST /boards/${src.id}/records 201`], "Undo of the delete: one record created again on the source");
    assert.deepEqual(await stored(copy.id), copied, "the copy is still untouched");
    await newTab([[name, src.id], [`${name} copy`, copy.id]]);
  });

  test("Undo of the duplication removes only the copy: nothing is sent for the source and its records keep their IDs", async () => {
    const { name, src, copy, before } = await duplicated();
    await undo();
    assert.deepEqual(await sent(), [`DELETE /boards/${copy.id} 200`], "only the copy board is deleted");
    assert.deepEqual(await stored(src.id), before, "the source: the same records under the same IDs");
    assert.equal(await stored(copy.id), null, "the copy is gone"); assert.equal(await status(), "live");
    assert.ok(await openBoard(name, 3), "the source board"); await settle(); await sent();
    await edit("K1", "after-undo");
    assert.deepEqual(await sent(), [`PATCH /records/${before.K1.id} 200`], "the source can be edited afterwards, under its own ID");
    assert.deepEqual(await stored(src.id), { ...before, K1: { id: before.K1.id, notes: "after-undo" } });
    await newTab([[name, src.id]]);
  });

  test("the copy and an unrelated board: changes act on their own records, never on the source's", async () => {
    const { name, src, other, copy, before, copied } = await duplicated(); // the copy is open
    await edit("K1", "on-the-copy");
    assert.deepEqual(await sent(), [`PATCH /records/${copied.K1.id} 200`], "the edit goes to the copy's own K1");
    await del("K2");
    assert.deepEqual(await sent(), [`DELETE /records/${copied.K2.id} 200`], "the delete goes to the copy's own K2");
    assert.deepEqual(await stored(copy.id), { K1: { id: copied.K1.id, notes: "on-the-copy" }, K3: copied.K3 });
    assert.deepEqual(await stored(src.id), before, "the source is untouched");
    assert.ok(await openBoard(`Other ${n}`, 1), "the unrelated board"); await settle(); await sent();
    const o1 = (await stored(other.id)).O1.id; await edit("O1", "elsewhere");
    assert.deepEqual(await sent(), [`PATCH /records/${o1} 200`], "an unrelated board is saved as usual");
    assert.deepEqual(await stored(other.id), { O1: { id: o1, notes: "elsewhere" } }); assert.equal(await status(), "live");
    assert.deepEqual(await stored(src.id), before, "the source is still untouched");
    await newTab([[name, src.id], [`${name} copy`, copy.id], [`Other ${n}`, other.id]]);
  });
});
