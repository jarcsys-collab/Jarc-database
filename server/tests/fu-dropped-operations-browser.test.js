// A refused pin and a refused new group in the REAL app (headless browser, fake MongoDB, synthetic data only), then a newer record form
// that saves: the form stays, the save status offers Review, Review names each operation and how to do it, and nothing is sent again.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");
const BROWSER = findBrowser(), OID = "0c0c0c0c-0000-4000-8000-0000000003a1";
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "notes", label: "Notes", type: "text" }];

describe("dropped operations are offered for Review (real app, headless browser)", { timeout: 300000, skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b, ws;
  const api = (method, p, body) => b.evaluate(`(async () => { const f = window.__real || window.fetch; const { csrfToken } = await (await f.call(window, "/api/v1/auth/session")).json(); const r = await f.call(window, "/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); return { status: r.status, body: await r.json() }; })()`);
  const act = (data) => b.evaluate(`(() => { const el = document.createElement("button"); el.type = "button"; Object.assign(el.dataset, ${JSON.stringify(data)}); document.querySelector("#app").append(el); el.click(); el.remove(); })()`);
  const state = (...s) => b.waitFor(`${JSON.stringify(s)}.includes(document.querySelector(".save-state")?.dataset.state)`, 10000);
  before(async () => {
    const port = await freePort(); base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port)], { stdio: "ignore" });
    await waitForServer(base, { child: server }); b = await launch(BROWSER); await b.open(`${base}/api/v1/health`, { width: 1280 });
    await b.evaluate(`(async () => { const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=${OID}&name=vera&email=vera@example.invalid&admin=1&nonce=" + start.nonce)).json(); await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) }); })()`);
    ws = (await api("POST", "/workspaces", { name: "Dropped" })).body.workspace;
  });
  after(async () => { await b?.close(); server?.kill(); });

  for (const what of ["pin", "new group"]) test(`${what} refused, then a record form saved`, async () => {
    const name = `Drop ${what}`, board = (await api("POST", `/workspaces/${ws.id}/boards`, { name, columns: COLUMNS, groups: [{ name: "North" }, { name: "South" }] })).body.board;
    const made = await api("POST", `/boards/${board.id}/records/batch`, { records: [0, 1].map((i) => ({ values: { serial: `R-${i}`, notes: "old" }, groupId: board.groups[0].id })) }); assert.equal(made.status, 201);
    await b.open(`${base}/`, { width: 1440, height: 900 });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000), "app shown");
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes(${JSON.stringify(name)}))?.click()`);
    assert.ok(await b.waitFor("document.querySelectorAll('tr[data-record-context]').length === 2", 15000), "board shown"); await sleep(400);
    const id = (serial) => b.evaluate(`document.querySelector('tr:has([aria-label="Item: ${serial}"])')?.dataset.recordContext`), r0 = await id("R-0"), r1 = await id("R-1"); assert.ok(r0 && r1);
    // The next write to /api/v1/(records|boards) is refused with the app's own 500; every write is counted.
    await b.evaluate(`(() => { window.__real = window.fetch; window.__sent = []; let refuse = true; window.fetch = (u, i) => { const p = new URL(String(u), location.href).pathname, m = String(i?.method || "GET").toUpperCase(); if (m !== "GET" && /\\/(records|boards)\\//.test(p)) { window.__sent.push(String(i?.body || "")); if (refuse) { refuse = false; return Promise.resolve(new Response(JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "x" } }), { status: 500, headers: { "Content-Type": "application/json" } })); } } return window.__real.call(window, u, i); }; })()`);
    if (what === "pin") await act({ action: "pin-item", id: r0 });
    else { await act({ action: "manage-groups" }); assert.ok(await b.waitFor(`!!document.querySelector('form[data-action="add-group-form"]')`, 5000), "group manager"); await b.evaluate(`(() => { const f = document.querySelector('form[data-action="add-group-form"]'); f.querySelector('[name="name"]').value = "East"; f.requestSubmit(); })()`); }
    assert.ok(await state("error"), "the save failed"); await act({ action: "close-overlay" });
    await act({ action: "edit", id: r1 });
    assert.ok(await b.waitFor(`!!document.querySelector('form[data-action="record-form"] [name="notes"]')`, 5000), "record form");
    await b.evaluate(`(() => { const f = document.querySelector('form[data-action="record-form"]'); f.querySelector('[name="notes"]').value = "from the form"; f.requestSubmit(); })()`);
    assert.ok(await state("kept"), `Review offered (${await b.evaluate("document.querySelector('.save-state')?.textContent")})`);
    await b.evaluate("document.querySelector('.save-state').click()");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .kept-edit')", 5000), "Review open");
    const review = await b.evaluate("(() => { const o = document.querySelector('#overlay-root'); return { text: o.textContent, actions: [...o.querySelectorAll('.kept-edit [data-action]')].map((x) => x.dataset.action) }; })()");
    assert.match(review.text, what === "pin" ? /R-0 · Pin record.*Not done.*choose Pin record/s : /Group “East” · Add group.*Not done.*Add new group at the end of the board/s);
    assert.deepEqual(review.actions, ["kept-edit-forget"]);
    const records = (await api("GET", `/boards/${board.id}/records?limit=50`)).body.items, find = (s) => records.find((r) => r.values.serial === s);
    assert.equal(find("R-1").values.notes, "from the form"); assert.ok(!find("R-0").pinned);
    assert.deepEqual((await api("GET", `/boards/${board.id}`)).body.board.groups.map((g) => g.name), ["North", "South"]);
    assert.equal((await b.evaluate("window.__sent")).filter((x) => (what === "pin" ? /"pinned":true/ : /East/).test(x)).length, 1, "sent once (the refused one), never again");
  });
});
