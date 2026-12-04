// G4 column conversions in the REAL app, in a headless browser (Chrome/Edge), against the Entra test server (role_based,
// fake MongoDB, synthetic data, JARC_TEST_CONVERSION=1: the engine with a 1 s grace; the worker runs only when the test
// asks, through POST /__test/conversion). Dialogs and bar: preview, start, progress, a cell edit refused on the converting
// column, browser refresh (state restored from the server), cancel, the kill switch (paused, Resume refused while off,
// explicit Resume when on), a failure (Resume re-runs the check), a stale preview, the refusal dialog, finished + Undo.
// Light and dark, 390 px and 1440 px: on screen, no sideways scroll. JARC_G4_SHOTS=<dir> saves screenshots.
// Skipped without Chrome or Edge. One browser at a time.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");

const BROWSER = findBrowser();
const SHOTS = process.env.JARC_G4_SHOTS || "";
const OID = "0a0a0a0a-0000-4000-8000-00000000c4a1";
const COLUMNS = [
  { key: "serial", label: "Item", type: "text", required: true },
  { key: "note", label: "Note", type: "text" },
  { key: "qty", label: "Qty", type: "text" },
  { key: "code", label: "Code", type: "text" }
];

describe("G4 conversions (real app, headless browser)", { skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b, ws, board, port;
  const signIn = () => b.evaluate(`(async () => {
    const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json();
    const { token } = await (await fetch("/__test/id-token?oid=${OID}&name=Ana%20Reyes&email=ana@example.invalid&admin=1&nonce=" + start.nonce)).json();
    await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) });
  })()`);
  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); return { status: r.status, body: await r.json() }; })()`);
  const hook = (body) => fetch(`${base}/__test/conversion`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
  const click = (sel) => b.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.scrollIntoView({ block: "center", inline: "center" }); el.click(); return true; })()`);
  const text = (sel) => b.evaluate(`document.querySelector(${JSON.stringify(sel)})?.textContent.trim() ?? null`);
  const cellSel = (serial, key) => `tr:has(td[data-column-key="serial"] [aria-label="Item: ${serial}"]) td[data-column-key="${key}"]`;
  const toastHas = (s) => b.waitFor(`[...document.querySelectorAll('.toast')].some((t) => t.textContent.includes(${JSON.stringify(s)}))`, 8000);
  // Click a cell, type, Enter. Retried: the board may redraw right after a conversion starts (it re-reads the board).
  const editCell = async (serial, key, value) => {
    const input = JSON.stringify(cellSel(serial, key) + " .cell-input");
    for (let i = 0; i < 5; i += 1) {
      await click(`${cellSel(serial, key)} .cell-display`);
      if (!await b.waitFor(`!!document.querySelector(${input})`, 2000)) continue;
      const ok = await b.evaluate(`(() => { const i = document.querySelector(${input}); if (!i) return false; i.focus(); i.value = ${JSON.stringify(value)}; i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); return true; })()`);
      if (ok) return;
      await sleep(300);
    }
    assert.fail(`couldn't edit ${serial} ${key}`);
  };
  const jobs = async () => (await api("GET", `/boards/${board.id}/conversions`)).body.items;
  const openBoard = async ({ width = 1440, height = 900, theme = "light" } = {}) => {
    await b.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }, { name: "prefers-color-scheme", value: theme }] });
    await b.open(`${base}/`, { width, height });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item') || !!document.querySelector('.entra-login')", 15000), "app shown");
    await b.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`);
    await b.evaluate("[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes('Stock'))?.click()");
    assert.ok(await b.waitFor("!!document.querySelector('.editable-table tbody tr td.cell')", 15000), "board table loaded");
    await sleep(300);
  };
  const chooseType = async (key, type) => {
    assert.ok(await click(`th [data-action="column-menu"][data-key="${key}"]`), "column menu button");
    assert.ok(await b.waitFor(`!!document.querySelector('.column-menu-popover [data-action="change-column-type"]')`, 4000), "Change type item");
    await click('.column-menu-popover [data-action="change-column-type"]');
    assert.ok(await b.waitFor(`!!document.querySelector('[data-action="choose-new-type"][data-type="${type}"]')`, 4000), "type chooser");
    await click(`[data-action="choose-new-type"][data-type="${type}"]`);
  };
  const shot = async (name) => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    const r = await b.send("Page.captureScreenshot", { format: "png" });
    if (r.result?.data) fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(r.result.data, "base64"));
  };
  const startFromDialog = async (key = "qty", type = "number") => {
    await chooseType(key, type);
    assert.ok(await b.waitFor("!!document.querySelector('.conversion-dialog [data-action=\"conversion-start\"]')", 8000), "preview dialog with Start");
    await click('.conversion-dialog [data-action="conversion-start"]');
    assert.ok(await b.waitFor("!!document.getElementById('conversion-status')", 6000), "progress bar");
  };
  const finish = async () => { for (let i = 0; i < 20; i += 1) { await sleep(1100); await hook({ tick: 3 }); const active = (await jobs()).find((j) => j.active); if (!active) return; } };
  const freshBoard = async (name = "Stock") => {
    board = (await api("POST", `/workspaces/${ws.id}/boards`, { name, columns: COLUMNS })).body.board;
    const records = Array.from({ length: 40 }, (_, i) => ({ values: { serial: `Item ${i + 1}`, note: `Words ${i}`, qty: String(i + 1), code: String(100 + i) } }));
    assert.equal((await api("POST", `/boards/${board.id}/records/batch`, { records })).status, 201);
  };

  before(async () => {
    do { port = await freePort(); } while ([4527, 9361, 9362, 9339].includes(port));
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port)], { stdio: "ignore", env: { ...process.env, JARC_TEST_CONVERSION: "1" } });
    await waitForServer(base, { child: server });
    b = await launch(BROWSER);
    await b.open(`${base}/api/v1/health`, { width: 1440 }); await signIn();
    ws = (await api("POST", "/workspaces", { name: "Warehouse" })).body.workspace;
    await freshBoard();
  });
  after(async () => { await b?.close(); server?.kill(); });

  test("preview → start → progress; a cell edit of the converting column is refused with a clear message; refresh restores the bar; done → Undo", async () => {
    await openBoard();
    await chooseType("qty", "number");
    assert.ok(await b.waitFor("!!document.querySelector('.conversion-dialog .conversion-scope')", 8000), "preview dialog");
    assert.match(await text(".conversion-dialog .conversion-scope"), /^Checked all 40 records on this board\. Every value can be stored as Number/);
    assert.match(await text(".conversion-dialog .conversion-how"), /read-only for everyone \(other columns stay editable\)/);
    await shot("preview-1440-light");
    await click('.conversion-dialog [data-action="conversion-start"]');
    assert.ok(await b.waitFor("!!document.getElementById('conversion-status')", 6000), "progress bar");
    assert.match(await text("#conversion-status"), /Preparing to convert “Qty” to Number/);
    assert.equal(await b.evaluate("document.querySelector('#conversion-status [role=progressbar]').getAttribute('aria-valuemin')"), "0");
    await shot("progress-1440-light");
    // The converting column: a cell edit is refused by the server (409 COLUMN_CONVERTING), the app says why.
    await sleep(800);
    // The grid doesn't open an editor on the converting column: it says why (the server would refuse it anyway, 409).
    await click(`${cellSel("Item 3", "qty")} .cell-display`);
    assert.ok(await toastHas("Qty is being converted to another type. It can be edited again when the conversion finishes."), "converting-cell message");
    assert.equal(await b.evaluate(`!!document.querySelector(${JSON.stringify(cellSel("Item 3", "qty") + " .cell-input")})`), false, "no editor");
    const refused = await api("PATCH", `/records/${(await api("GET", `/boards/${board.id}/records?limit=100`)).body.items.find((r) => r.values.serial === "Item 3").id}`, { expectedVersion: 1, values: { qty: "99" } });
    assert.equal(refused.status, 409); assert.equal(refused.body.error.message, "Qty is being converted to Number; try again when it finishes.");
    await shot("cell-refused-1440-light");
    const rec = (await api("GET", `/boards/${board.id}/records?limit=100`)).body.items.find((r) => r.values.serial === "Item 3");
    assert.equal(rec.values.qty, "3", "nothing saved");
    // Another column stays editable.
    await editCell("Item 3", "note", "Edited meanwhile");
    await sleep(800);
    assert.equal((await api("GET", `/boards/${board.id}/records?limit=100`)).body.items.find((r) => r.values.serial === "Item 3").values.note, "Edited meanwhile");
    // Browser refresh: the bar comes back from the server's state.
    await openBoard();
    assert.ok(await b.waitFor("!!document.getElementById('conversion-status')", 6000), "bar restored after reload");
    await finish();
    assert.ok(await toastHas("“Qty” is now Number"), "finished toast");
    assert.ok(await b.waitFor("!document.getElementById('conversion-status')", 4000), "bar gone");
    assert.ok(await click('.toast[data-kind="conversion-done"] button'), "Undo in the toast");
    assert.ok(await b.waitFor("!!document.querySelector('[data-action=\"conversion-undo-confirm\"]')", 6000), "undo dialog");
    await shot("undo-1440-light");
    await click('[data-action="conversion-undo-confirm"]');
    assert.ok(await b.waitFor("!!document.getElementById('conversion-status')", 6000), "undo progress");
    await finish();
    assert.ok(await toastHas("is Text again"), "undo finished");
    assert.equal((await api("GET", `/boards/${board.id}`)).body.board.columns.find((c) => c.key === "qty").type, "text");
  });

  test("cancel from the bar restores; the kill switch pauses (Resume refused while off), Resume when on finishes", async () => {
    await openBoard();
    await startFromDialog("code", "number");
    assert.ok(await click('#conversion-status [data-action="conversion-cancel"]'), "Cancel");
    await finish();
    assert.ok(await toastHas("cancelled · original values restored"), "cancelled toast");
    assert.equal((await api("GET", `/boards/${board.id}`)).body.board.columns.find((c) => c.key === "code").type, "text");
    // Kill switch off during the job.
    await startFromDialog("code", "number");
    await hook({ on: false }); await sleep(1100); await hook({ tick: 1 });
    assert.ok(await b.waitFor("/switched off on this server/.test(document.getElementById('conversion-status')?.textContent || '')", 6000), "paused: switched off");
    await shot("paused-1440-light");
    await click('#conversion-status [data-action="conversion-resume"]');
    assert.ok(await b.waitFor("/switched off on this server, so it can't be resumed now/.test(document.querySelector('#overlay-root')?.textContent || '')", 6000), "Resume refused while off");
    await click('#overlay-root [data-action="close-overlay"]');
    await hook({ on: true }); await hook({ tick: 1 });
    assert.equal((await jobs()).find((j) => j.active).state, "paused", "no automatic resume");
    await click('#conversion-status [data-action="conversion-resume"]');
    await finish();
    assert.ok(await toastHas("“Code” is now Number"), "finished after Resume");
  });

  test("failure: the bar explains it and Resume re-runs the check; a stale preview says to refresh it; values that don't fit get the refusal dialog", async () => {
    await openBoard();
    await hook({ fail: true });
    await startFromDialog("qty", "number");
    await sleep(1100); await hook({ tick: 1 });
    assert.ok(await b.waitFor("/stopped before finishing/.test(document.getElementById('conversion-status')?.textContent || '')", 6000), "failed state");
    assert.equal(await b.evaluate("document.getElementById('conversion-status').dataset.state"), "failed");
    await shot("failed-1440-light");
    await click('#conversion-status [data-action="conversion-resume"]');
    await finish();
    assert.ok(await toastHas("“Qty” is now Number"), "resumed through the check and finished");
    // Stale preview: the column's values change between the preview and Start.
    await chooseType("qty", "text");
    assert.ok(await b.waitFor("!!document.querySelector('.conversion-dialog [data-action=\"conversion-start\"]')", 8000));
    const rec = (await api("GET", `/boards/${board.id}/records?limit=100`)).body.items.find((r) => r.values.serial === "Item 5");
    assert.equal((await api("PATCH", `/records/${rec.id}`, { expectedVersion: rec.version, values: { qty: 5005 } })).status, 200);
    await click('.conversion-dialog [data-action="conversion-start"]');
    assert.ok(await b.waitFor("/Values in this column changed since you checked it\\. Refresh the preview/.test(document.querySelector('.conversion-dialog .dialog-error')?.textContent || '')", 6000), "stale message");
    await click('#overlay-root [data-action="close-overlay"]');
    // Values that don't fit (words → Number): S0-A's refusal dialog, no Start.
    await chooseType("note", "number");
    assert.ok(await b.waitFor("!!document.querySelector('.conversion-refused')", 8000), "refusal dialog");
    assert.equal(await b.evaluate("!!document.querySelector('[data-action=\"conversion-start\"]')"), false);
    await click('.conversion-refused .button.primary');
  });

  // R5-3 A / plan 21 §3 (JARC_COLUMN_CONVERSION_BOARD_IDS), switch on. An unlisted board keeps S0-A's synchronous, lossless
  // type change (its confirm dialog, no conversion panel, no job); on an unlisted board over S0-A's size limit every target
  // needs the engine, so Change type shows them as unavailable with a neutral note; a listed board gets the engine's preview.
  test("board list: unlisted → S0-A's lossless change, no job; unlisted and too large → targets unavailable; listed → the engine's preview", async () => {
    try {
      await hook({ boards: ["0".repeat(24)] }); // a list that doesn't include these boards
      await openBoard();
      await sleep(800); // the board's capabilities arrive (one GET /boards/:id/conversions)
      await chooseType("code", "text"); // Code is Number since the kill-switch test; Number → Text is lossless
      assert.ok(await b.waitFor("!!document.querySelector('#overlay-root [data-action=\"confirm-change-type\"]')", 8000), "S0-A's confirm dialog");
      assert.equal(await b.evaluate("!!document.querySelector('.conversion-dialog')"), false, "no conversion panel");
      await shot("board-not-listed-s0a-1440-light");
      await click('#overlay-root [data-action="confirm-change-type"]');
      assert.ok(await toastHas("Code is now Text"), "changed at once");
      assert.equal((await api("GET", `/boards/${board.id}`)).body.board.columns.find((c) => c.key === "code").type, "text");
      assert.equal((await jobs()).filter((j) => j.active).length, 0, "no job");
      // Put Code back to Number for the next test (S0-A again: still unlisted).
      const cur = (await api("GET", `/boards/${board.id}`)).body.board;
      assert.equal((await api("POST", `/boards/${board.id}/columns/code/type`, { expectedVersion: cur.version, type: "number" })).status, 200);
      // A board over S0-A's limit (2,000 records), unlisted: every target needs the engine → shown, not offered.
      const big = (await api("POST", `/workspaces/${ws.id}/boards`, { name: "Large inventory", columns: COLUMNS })).body.board;
      for (let i = 0; i < 2001; i += 100) {
        const records = Array.from({ length: Math.min(100, 2001 - i) }, (_, k) => ({ values: { serial: `Big ${i + k + 1}`, note: "", qty: String(i + k), code: String(i + k) } }));
        assert.equal((await api("POST", `/boards/${big.id}/records/batch`, { records })).status, 201);
      }
      await b.open(`${base}/`, { width: 1440, height: 900 });
      assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000));
      await b.evaluate("[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes('Large inventory'))?.click()");
      assert.ok(await b.waitFor("!!document.querySelector('th [data-action=\"column-menu\"][data-key=\"code\"]') && /2,001/.test(document.body.textContent)", 15000), "large board loaded (its header; the synthetic rows have no group)");
      await sleep(800);
      assert.ok(await click('th [data-action="column-menu"][data-key="code"]'), "column menu");
      assert.ok(await b.waitFor("!!document.querySelector('.column-menu-popover [data-action=\"change-column-type\"]')", 4000));
      await click('.column-menu-popover [data-action="change-column-type"]');
      assert.ok(await b.waitFor("!!document.querySelector('.column-type-target.is-unavailable')", 4000), "targets shown as unavailable");
      const menu = await b.evaluate("(() => ({ offered: document.querySelectorAll('.column-menu-popover [data-action=\"choose-new-type\"]').length, unavailable: document.querySelectorAll('.column-type-target.is-unavailable[disabled]').length, note: document.querySelector('.column-type-unavailable')?.textContent || '' }))()");
      assert.equal(menu.offered, 0, "nothing offered"); assert.ok(menu.unavailable >= 1);
      assert.equal(menu.note, "Changing a column's type on a board with more than 2,000 records isn't available for this board yet.");
      await shot("board-not-listed-too-large-1440-light");
      // Listed: the engine's preview with Start (fresh page: capabilities are read again).
      await hook({ boards: [board.id] });
      await openBoard(); await sleep(800);
      await chooseType("code", "text");
      assert.ok(await b.waitFor("!!document.querySelector('.conversion-dialog [data-action=\"conversion-start\"]')", 8000), "listed: the preview with Start");
      await click('#overlay-root [data-action="close-overlay"]');
    } finally { await hook({ boards: null }); }
  });

  test("light and dark at 390 and 1440 px: preview dialog and progress bar on screen, no sideways scroll", async () => {
    for (const [width, height] of [[390, 844], [1440, 900]]) {
      for (const theme of ["light", "dark"]) {
        await openBoard({ width, height, theme });
        await chooseType("code", "text");
        assert.ok(await b.waitFor("!!document.querySelector('.conversion-dialog [data-action=\"conversion-start\"]')", 8000), `${width} ${theme}: dialog`);
        await b.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`); await sleep(200);
        let box = await b.evaluate("(() => { const r = document.querySelector('.conversion-dialog').getBoundingClientRect(); return { left: r.left, right: r.right, vw: document.documentElement.clientWidth, sideways: document.documentElement.scrollWidth - window.innerWidth }; })()");
        assert.ok(box.left >= -1 && box.right <= box.vw + 1, `${width} ${theme}: dialog on screen ${JSON.stringify(box)}`); assert.ok(box.sideways <= 0);
        await shot(`preview-${width}-${theme}`);
        await click('.conversion-dialog [data-action="conversion-start"]');
        assert.ok(await b.waitFor("!!document.getElementById('conversion-status')", 6000));
        await b.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`); await sleep(200);
        box = await b.evaluate("(() => { const r = document.getElementById('conversion-status').getBoundingClientRect(); return { left: r.left, right: r.right, bottom: r.bottom, vh: window.innerHeight, vw: document.documentElement.clientWidth, sideways: document.documentElement.scrollWidth - window.innerWidth, bg: getComputedStyle(document.getElementById('conversion-status')).backgroundColor, fg: getComputedStyle(document.getElementById('conversion-status')).color }; })()");
        assert.ok(box.left >= -1 && box.right <= box.vw + 1 && box.bottom <= box.vh + 1, `${width} ${theme}: bar on screen ${JSON.stringify(box)}`); assert.ok(box.sideways <= 0);
        assert.notEqual(box.bg, box.fg, "readable");
        await shot(`progress-${width}-${theme}`);
        await finish();
        assert.ok(await toastHas("“Code” is now Text"));
        // put it back for the next round
        const cur = (await api("GET", `/boards/${board.id}`)).body.board;
        const list = await jobs(); const last = list.find((j) => j.kind === "convert" && j.state === "done" && j.undoAvailable);
        const up = await api("POST", `/boards/${board.id}/conversions/${last.id}/undo/preview`);
        assert.equal((await api("POST", `/boards/${board.id}/conversions/${last.id}/undo`, { expectedVersion: up.body.preview.boardVersion ?? cur.version })).status, 202);
        await finish();
      }
    }
  });
});
