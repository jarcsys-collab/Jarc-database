// Advanced filters → the Value control in the REAL app (headless browser, fake MongoDB): Name → is on a LARGE board offers
// values from the server beyond the loaded rows (GET /boards/:id/records/facets, the authorized Quick filter path), chosen
// values become removable chips kept exactly, saved values the list doesn't show stay, other column types get their own
// controls, a changed column / comparison clears the draft only, a refused request shows an error and no values, values are
// text (never markup), the keyboard works (Escape closes the list, not the panel), and the list stays inside a phone's screen.
// Optional screenshots: JARC_TEST_SHOTS_DIR=<folder>. Synthetic data only. Skipped when no Chrome or Edge is installed.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");
const { checkInteractable, realClick, realTap, realKey, summary } = require("./support/interactable");

const BROWSER = findBrowser();
const SHOTS = process.env.JARC_TEST_SHOTS_DIR || "";
const ADMIN = "0d0d0d0d-0000-4000-8000-0000000000c1", ANA = "0d0d0d0d-0000-4000-8000-0000000000c2";
const COLUMNS = [{ key: "serial", label: "Name", type: "text", required: true }, { key: "state", label: "Status", type: "status", options: ["Open", "Done", "Waiting"] },
  { key: "who", label: "Owner", type: "owner" }, { key: "due", label: "Due", type: "date" }, { key: "qty", label: "Qty", type: "number" },
  { key: "done", label: "Checked", type: "checkbox" }, { key: "notes", label: "Notes", type: "text" }];
const EVIL = `<img src=x onerror="window.__xss=1">`, SPACED = "  Spaced  value  ";
const SAVED = { op: "and", rules: [{ key: "serial", cmp: "in", values: ["Unit 299", "Ghost not on board"] }, { key: "notes", cmp: "in", values: [""] }, { key: "who", cmp: "in", values: ["Legacy Person"] }], groups: [{ op: "or", rules: [{ key: "state", cmp: "in", values: ["Open"] }, { key: "notes", cmp: "empty" }] }] };

describe("Advanced filters value picker (real app, headless browser)", { timeout: 300000, skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b, board, ana;
  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken } ${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); return { status: r.status, body: await r.json() }; })()`);
  const signIn = (oid, name, admin) => b.evaluate(`(async () => { const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=${oid}&name=${name}&email=${name}@example.invalid&admin=${admin ? 1 : 0}&nonce=" + start.nonce)).json(); await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) }); })()`);
  let phone = false; // on a phone viewport (touch emulation) the real input is a tap
  const press = async (sel, what) => { const r = await checkInteractable(b, sel); assert.equal(r.ok, true, `${what}: ${JSON.stringify(summary(r))}`); if (phone) await realTap(b, r.center.x, r.center.y); else await realClick(b, r.center.x, r.center.y); await sleep(150); };
  const shot = async (name) => { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); const r = await b.send("Page.captureScreenshot", { format: "png" }); fs.writeFileSync(path.join(SHOTS, name), Buffer.from(r.result.data, "base64")); };
  const openBoard = async (width = 1280, height = 860) => {
    await b.open(`${base}/`, { width, height });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000), "app shown");
    // A large board: loaded in steps (50 records a page), so most values are NOT in the browser.
    await b.evaluate("ResourceApiAdapter.FULL_LOAD_LIMIT = 50; ResourceApiAdapter.PAGE_SIZE = 50");
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes("Picker board"))?.click()`);
    assert.ok(await b.waitFor("!!document.querySelector('.board-tools [data-action=view-filter]') && !!document.querySelector('.board-groups, .table-wrap')", 15000), "board shown");
    await sleep(300);
  };
  const openAdvanced = async () => { await press('.board-tools [data-action="view-filter"]', "Filter ▾"); assert.ok(await b.waitFor("!!document.querySelector('form.view-filter-panel')", 3000), "advanced panel"); };
  const rowSel = (i, group = false) => `${group ? ".view-filter-group " : "form.view-filter-panel > .view-filter-body > .view-filter-node > .view-filter-rules > "}.view-filter-rule:nth-of-type(${i + 1})`;
  const setSelect = (sel, name, value) => b.evaluate(`(() => { const s = document.querySelector(${JSON.stringify(sel)} + ' [name=${name}]'); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  const chips = (sel) => b.evaluate(`[...document.querySelectorAll(${JSON.stringify(sel)} + ' .fvp-chip-text')].map((c) => c.textContent)`);
  const stored = (sel) => b.evaluate(`JSON.parse(document.querySelector(${JSON.stringify(sel)} + ' [name=values-json]').value)`);
  const options = () => b.evaluate("[...document.querySelectorAll('.fvp-list:not([hidden]) .fvp-option')].map((o) => o.querySelector('.fvp-option-text').textContent)");
  const focusSearch = async (sel) => { await b.evaluate("document.querySelectorAll('.fvp').forEach((e) => e.fvp?.close()); document.activeElement?.blur?.()"); await sleep(30); await press(`${sel} .fvp-search`, "value search"); assert.ok(await b.waitFor("!!document.querySelector('.fvp-list:not([hidden])')", 3000), "list open"); };
  const type = async (text) => { await b.send("Input.insertText", { text }); await sleep(50); };
  const clearSearch = (sel) => b.evaluate(`(() => { const i = document.querySelector(${JSON.stringify(sel)} + ' .fvp-search'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);

  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port)], { stdio: "ignore" });
    await waitForServer(base, { child: server });
    b = await launch(BROWSER);
    await b.open(`${base}/api/v1/health`, { width: 1280 });
    await signIn(ANA, "ana", false); ana = (await api("GET", "/me")).body.user.id;
    await signIn(ADMIN, "tara", true);
    const ws = (await api("POST", "/workspaces", { name: "Pickers" })).body.workspace;
    await api("POST", `/workspaces/${ws.id}/members`, { userId: ana, role: "MEMBER" });
    board = (await api("POST", `/workspaces/${ws.id}/boards`, { name: "Picker board", columns: COLUMNS })).body.board;
    const rec = (i) => ({ values: { serial: `Unit ${String(i).padStart(3, "0")}`, state: ["Open", "Done", "Waiting"][i % 3], who: i % 4 === 0 ? [`user:${ana}`] : [], due: `2026-0${1 + (i % 9)}-1${i % 9}`, qty: i, done: i % 2 === 0, notes: i % 5 ? "note" : "" } });
    for (let start = 0; start < 300; start += 100) assert.equal((await api("POST", `/boards/${board.id}/records/batch`, { records: Array.from({ length: 100 }, (_, k) => rec(start + k)) })).status, 201);
    assert.equal((await api("POST", `/boards/${board.id}/records/batch`, { records: [{ values: { serial: EVIL, state: "Open" } }, { values: { serial: SPACED, state: "Done" } }] })).status, 201);
    board = (await api("GET", `/boards/${board.id}`)).body.board;
    const patched = await api("PATCH", `/boards/${board.id}`, { expectedVersion: board.version, savedViews: [{ name: "Saved picks", state: { view: "table", filter: SAVED } }] });
    assert.equal(patched.status, 200, JSON.stringify(patched.body).slice(0, 300));
  });
  after(async () => { await b?.close(); server?.kill(); });

  test("Name → is on a large board: server suggestions beyond the loaded rows, search, keyboard, chips, remove, Escape, Apply", async () => {
    await openBoard();
    await b.evaluate("window.__facets = []; const f = window.fetch; window.fetch = (u, o) => { if (String(u).includes('/records/facets')) window.__facets.push(String(u)); return f(u, o); }");
    await openAdvanced();
    await press("form.view-filter-panel [data-action=view-filter-add][data-path=r]", "New filter");
    const row = rowSel(0);
    assert.deepEqual(await b.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(row)}); return [r.querySelector('[name=key]').value, r.querySelector('[name=cmp]').value, r.querySelector('.fvp')?.dataset.fvp, !!document.querySelector('form.view-filter-panel textarea')]; })()`), ["serial", "in", "values", false], "Name → is: a value list, no text box");
    assert.deepEqual(await chips(row), [], "nothing chosen yet (no preselected (empty))");
    await focusSearch(row);
    assert.ok(await b.waitFor("document.querySelectorAll('.fvp-list:not([hidden]) .fvp-option').length > 0", 5000), "first page of values");
    await type("Unit 29");
    assert.ok(await b.waitFor("[...document.querySelectorAll('.fvp-list:not([hidden]) .fvp-option-text')].some((o) => o.textContent === 'Unit 299')", 5000), `server search: ${JSON.stringify(await options())}`);
    const loaded = await b.evaluate("document.querySelector('.fvp').fvp.model.rows.some((r) => r.serial === 'Unit 299')");
    assert.equal(loaded, false, "Unit 299 is not among the loaded rows: it came from the server");
    assert.ok(await b.evaluate("window.__facets.some((u) => u.includes('keys=serial') && u.includes('search=Unit+29') && u.includes('limit=50'))"), JSON.stringify(await b.evaluate("window.__facets")));
    const list = await options();
    assert.equal(list[0], "Use “Unit 29”", "the typed text can be used as an exact value");
    assert.deepEqual(list.slice(1), ["Unit 290", "Unit 291", "Unit 292", "Unit 293", "Unit 294", "Unit 295", "Unit 296", "Unit 297", "Unit 298", "Unit 299"]);
    await shot("01-name-is-picker-search.png");
    // Keyboard: ↓ ↓ Enter chooses "Unit 290"; the form is not submitted.
    await realKey(b, "ArrowDown"); await realKey(b, "ArrowDown"); await realKey(b, "Enter"); await sleep(100);
    assert.ok(await b.evaluate("!!document.querySelector('form.view-filter-panel')"), "Enter didn't submit the panel");
    assert.deepEqual(await chips(row), ["Unit 290"]);
    // A click chooses another (multi-select).
    const at = await b.evaluate("(() => { const o = [...document.querySelectorAll('.fvp-list:not([hidden]) .fvp-option')].find((x) => x.querySelector('.fvp-option-text').textContent === 'Unit 299'); o.parentElement.scrollTop = o.offsetTop; const r = o.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()");
    await realClick(b, at.x, at.y); await sleep(120);
    assert.ok(await b.evaluate("!!document.querySelector('.fvp-list:not([hidden])')"), "the list stays open for more choices");
    assert.deepEqual(await chips(row), ["Unit 290", "Unit 299"]);
    assert.deepEqual(await stored(row), ["Unit 290", "Unit 299"]);
    await shot("02-multi-select-chips.png");
    // Escape closes the list, not the panel; a chip's × removes it.
    await realKey(b, "Escape"); await sleep(100);
    assert.deepEqual(await b.evaluate("[!!document.querySelector('form.view-filter-panel'), !!document.querySelector('.fvp-list:not([hidden])')]"), [true, false], "Escape: list closed, panel open");
    await press(`${row} .fvp-chip:first-child .fvp-chip-remove`, "remove Unit 290");
    assert.deepEqual(await stored(row), ["Unit 299"]);
    await clearSearch(row); await realKey(b, "Escape"); // the search text is cleared (typed text would be applied as a value)
    // Apply: the server applies "Name is Unit 299" to the whole board.
    await b.evaluate("window.__m = document.querySelector('.fvp').fvp.model");
    await press("form.view-filter-panel button[type=submit]", "Apply");
    assert.ok(await b.waitFor("!document.querySelector('form.view-filter-panel')", 3000));
    assert.deepEqual(JSON.parse(await b.evaluate("JSON.stringify(window.__m.viewFilter)")), { op: "and", rules: [{ key: "serial", cmp: "in", values: ["Unit 299"] }] });
    assert.ok(await b.waitFor("(window.__m.serverView ? window.__m.serverView.total === 1 : window.__m.visibleRows.length === 1) && document.querySelector('.board-view-region')?.textContent.includes('Unit 299')", 8000), `one record, found on the server: ${await b.evaluate("JSON.stringify({ sv: window.__m.serverView?.total ?? null, vis: window.__m.visibleRows?.length })")}`);
    // Leave the Main Table unfiltered for the next tests.
    await openAdvanced();
    await press("form.view-filter-panel [data-action=view-filter-clear]", "Clear all");
    await press("form.view-filter-panel button[type=submit]", "Apply");
    assert.ok(await b.waitFor("!window.__m.viewFilter || !(window.__m.viewFilter.rules || []).length", 3000), "cleared");
  });

  test("exact values: spaces kept, markup shown as text (never run), debounced search", async () => {
    await openBoard();
    await b.evaluate("FilterValuePicker.prototype.valueMode = () => 'server'"); // the large-board path, even if this tab has every record
    await b.evaluate("window.__facets = []; const f = window.fetch; window.fetch = (u, o) => { if (String(u).includes('/records/facets')) window.__facets.push(String(u)); return f(u, o); }");
    await openAdvanced();
    await press("form.view-filter-panel [data-action=view-filter-add][data-path=r]", "New filter");
    const row = rowSel(0);
    await focusSearch(row); await sleep(400);
    const before = await b.evaluate("window.__facets.length");
    await type("S"); await type("p"); await type("a"); await type("ced");
    assert.ok(await b.waitFor(`window.__facets.length > ${before} && document.querySelector('.fvp-list:not([hidden])')?.getAttribute('aria-busy') === 'false'`, 5000), "the search was asked");
    await sleep(400);
    assert.ok(await b.waitFor(`[...document.querySelectorAll('.fvp-list:not([hidden]) .fvp-option-text')].some((o) => o.textContent === ${JSON.stringify(SPACED)})`, 5000), `spaced value: ${JSON.stringify(await options())}`);
    assert.equal(await b.evaluate("window.__facets.length") - before, 1, "one request for the whole word (debounced)");
    await b.evaluate(`[...document.querySelectorAll('.fvp-list:not([hidden]) .fvp-option')].find((o) => o.querySelector('.fvp-option-text').textContent === ${JSON.stringify(SPACED)}).click()`);
    assert.deepEqual(await stored(row), [SPACED], "spaces kept exactly");
    await clearSearch(row); await type("onerror");
    assert.ok(await b.waitFor(`[...document.querySelectorAll('.fvp-list:not([hidden]) .fvp-option-text')].some((o) => o.textContent === ${JSON.stringify(EVIL)})`, 5000), `markup value: ${JSON.stringify(await options())}`);
    await b.evaluate(`[...document.querySelectorAll('.fvp-list:not([hidden]) .fvp-option')].find((o) => o.textContent === ${JSON.stringify(EVIL)}).click()`);
    assert.deepEqual(await chips(row), [SPACED, EVIL], "chips are text, spaces kept");
    assert.deepEqual(await stored(row), [SPACED, EVIL]);
    assert.equal(await b.evaluate("document.querySelectorAll('form.view-filter-panel img').length"), 0, "no element made from a value");
    assert.equal(await b.evaluate("window.__xss"), undefined);
    // Cancel: nothing applied.
    await b.evaluate("window.__m = document.querySelector('.fvp').fvp.model");
    const was = await b.evaluate("JSON.stringify(window.__m.viewFilter ?? null)");
    await press("form.view-filter-panel .view-filter-footer [data-action=close-overlay]", "Cancel");
    assert.ok(await b.waitFor("!document.querySelector('form.view-filter-panel')", 3000));
    assert.equal(await b.evaluate("JSON.stringify(window.__m.viewFilter ?? null)"), was, "Cancel: the draft never reached the board");
  });

  test("a saved view: values the list doesn't show stay as chips; nested group; status labels; Blank has no control; Save keeps everything", async () => {
    await openBoard();
    await b.evaluate(`[...document.querySelectorAll('.view-tabs [role=tab]')].find((x) => x.textContent.includes("Saved picks"))?.click()`);
    assert.ok(await b.waitFor("document.querySelector('.view-tab.active')?.textContent.includes('Saved picks')", 5000));
    await sleep(300);
    await openAdvanced();
    const row = rowSel(0);
    assert.deepEqual(await chips(row), ["Unit 299", "Ghost not on board"], "saved values shown");
    assert.deepEqual([await chips(rowSel(1)), await stored(rowSel(1))], [["(empty)"], [""]], "a saved \"is (empty)\" stays exactly");
    assert.equal(await b.evaluate(`!!document.querySelector(${JSON.stringify(rowSel(1))} + ' .fvp-removal:not([hidden])')`), false, "and is not marked for removal");
    assert.deepEqual([await chips(rowSel(2)), await stored(rowSel(2))], [["Legacy Person"], ["Legacy Person"]], "a legacy People value keeps its text");
    await focusSearch(row);
    assert.ok(await b.waitFor("document.querySelectorAll('.fvp-list:not([hidden]) .fvp-option').length > 0", 5000));
    assert.equal((await options()).includes("Ghost not on board"), false, "not offered by the list…");
    assert.deepEqual(await stored(row), ["Unit 299", "Ghost not on board"], "…and still kept");
    await type("Unit 001");
    assert.ok(await b.waitFor("[...document.querySelectorAll('.fvp-list:not([hidden]) .fvp-option-text')].some((o) => o.textContent === 'Unit 001')", 5000));
    await b.evaluate("[...document.querySelectorAll('.fvp-list:not([hidden]) .fvp-option')].find((o) => o.querySelector('.fvp-option-text').textContent === 'Unit 001').click()");
    await realKey(b, "Escape"); await sleep(80);
    // The nested group: Status → is (its labels) and Notes → is blank (no control).
    const g0 = `.view-filter-group .view-filter-rule:nth-of-type(1)`, g1 = `.view-filter-group .view-filter-rule:nth-of-type(2)`;
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(g0)} + ' .fvp').dataset.fvp`), "options");
    assert.deepEqual(await chips(g0), ["Open"]);
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(g1)} + ' .view-filter-value').children.length`), 0, "Blank: no value control");
    await focusSearch(g0);
    assert.deepEqual(await options(), ["(empty)", "Open", "Done", "Waiting"], "the column's labels");
    await b.evaluate("[...document.querySelectorAll('.fvp-list:not([hidden]) .fvp-option')].find((o) => o.textContent.includes('Waiting')).click()");
    assert.deepEqual(await stored(g0), ["Open", "Waiting"]);
    await shot("03-status-choice-list.png");
    await realKey(b, "Escape");
    await press("form.view-filter-panel [data-action=view-filter-save]", "Save to this view");
    const expect = { op: "and", rules: [{ key: "serial", cmp: "in", values: ["Unit 299", "Ghost not on board", "Unit 001"] }, { key: "notes", cmp: "in", values: [""] }, { key: "who", cmp: "in", values: ["Legacy Person"] }], groups: [{ op: "or", rules: [{ key: "state", cmp: "in", values: ["Open", "Waiting"] }, { key: "notes", cmp: "empty" }] }] };
    assert.ok(await b.waitFor(`(async () => { const r = await (await fetch("/api/v1/boards/${board.id}")).json(); return (r.board.savedViews[0].state.filter?.rules?.[0]?.values || []).length === 3; })()`, 8000), "saved");
    assert.deepEqual((await api("GET", `/boards/${board.id}`)).body.board.savedViews[0].state.filter, expect, "every value kept, the group too");
  });

  test("other column types: People by stable ID, dates, numbers, checkbox, contains, blank; a new column / comparison clears the draft only", async () => {
    await openBoard();
    await openAdvanced();
    await press("form.view-filter-panel [data-action=view-filter-add][data-path=r]", "New filter");
    const row = rowSel(0);
    await setSelect(row, "key", "who"); await sleep(150);
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(row)} + ' .fvp').dataset.fvp`), "people");
    await focusSearch(row);
    const people = await options();
    assert.ok(people.includes("Me (whoever is viewing)") && people.includes("ana"), JSON.stringify(people));
    await b.evaluate("[...document.querySelectorAll('.fvp-list:not([hidden]) .fvp-option')].find((o) => o.querySelector('.fvp-option-text').textContent === 'ana').click()");
    assert.deepEqual(await stored(row), [`user:${ana}`], "the stable ID is stored");
    assert.deepEqual(await chips(row), ["ana"], "the name is shown");
    await realKey(b, "Escape");
    // A new comparison clears the draft's values (nothing applied).
    await setSelect(row, "cmp", "notIn"); await sleep(150);
    assert.deepEqual(await stored(row), [], "cleared on a new comparison");
    await setSelect(row, "key", "due"); await sleep(150);
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(row)} + ' [name=cmp]').value`), "datePreset");
    assert.ok(await b.evaluate(`!!document.querySelector(${JSON.stringify(row)} + ' select[name=preset]')`), "relative period");
    await setSelect(row, "cmp", "in"); await sleep(150);
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(row)} + ' input[name=value]').type`), "date");
    await shot("04-date-control.png");
    await setSelect(row, "key", "qty"); await sleep(150);
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(row)} + ' input[name=value]').type`), "number");
    await setSelect(row, "key", "done"); await sleep(150);
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(row)} + ' .view-filter-value').children.length`), 0, "checkbox: no value control");
    await setSelect(row, "key", "serial"); await sleep(150);
    await setSelect(row, "cmp", "contains"); await sleep(150);
    assert.deepEqual(await b.evaluate(`(() => { const v = document.querySelector(${JSON.stringify(row)} + ' .view-filter-value'); return [v.querySelector('input[name=value]')?.type, !!v.querySelector('.fvp'), !!v.querySelector('textarea')]; })()`), ["text", false, false], "contains: one typed line");
    await setSelect(row, "cmp", "empty"); await sleep(150);
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(row)} + ' .view-filter-value').children.length`), 0, "Blank: no value control");
    await shot("05-blank-no-control.png");
    const was = await b.evaluate(`(async () => JSON.stringify((await (await fetch("/api/v1/boards/${board.id}")).json()).board.savedViews))()`);
    await realKey(b, "Escape"); // closes the panel (no list open): the draft is dropped
    assert.ok(await b.waitFor("!document.querySelector('form.view-filter-panel')", 3000), "Escape closes the panel when no list is open");
    assert.equal(await b.evaluate(`(async () => JSON.stringify((await (await fetch("/api/v1/boards/${board.id}")).json()).board.savedViews))()`), was, "nothing saved");
  });

  test("typed Apply: exact text kept; a label, a person or a number that can't be used blocks Apply on its row; removal is shown", async () => {
    await openBoard();
    await openAdvanced();
    for (let i = 0; i < 4; i += 1) await press("form.view-filter-panel [data-action=view-filter-add][data-path=r]", "New filter");
    const [r0, r1, r2, r3] = [0, 1, 2, 3].map((i) => rowSel(i));
    // Removal is shown: an untouched new condition says it will be left out.
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(r3)} + ' .fvp-removal:not([hidden])')?.textContent`), "No value chosen: this condition will be removed when you apply.");
    await shot("07-removal-hint.png");
    await focusSearch(r0); await type("  Acme not chosen ");
    await setSelect(r1, "key", "state"); await sleep(150); // a redraw: the typed text of row 0 is committed, not lost
    assert.deepEqual(await stored(r0), ["  Acme not chosen "], "kept exactly through a redraw");
    await setSelect(r2, "key", "who"); await sleep(150);
    await setSelect(r3, "key", "qty"); await sleep(150);
    await focusSearch(r1); await type("waiting"); await realKey(b, "Escape");
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(r1)} + ' .fvp-search').value`), "waiting");
    await focusSearch(r2); await type("Nobody Here"); await realKey(b, "Escape");
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(r2)} + ' .fvp-search').value`), "Nobody Here", `typed into the Owner row (focus: ${await b.evaluate("document.activeElement?.closest('.view-filter-rule')?.dataset.index")})`);
    assert.equal(await b.evaluate("document.querySelectorAll('.fvp-list:not([hidden])').length"), 0, "Escape closed the list");
    await b.evaluate("document.activeElement?.blur?.()"); await sleep(30);
    await press(`${r3} input[name=value]`, "Qty"); await type("1e");
    await b.evaluate("window.__m = document.querySelector('.fvp').fvp.model");
    const was = await b.evaluate("JSON.stringify(window.__m.viewFilter ?? null)");
    await press("form.view-filter-panel button[type=submit]", "Apply");
    assert.ok(await b.evaluate("!!document.querySelector('form.view-filter-panel')"), "Apply blocked: the panel stays open");
    assert.match(await b.evaluate(`document.querySelector(${JSON.stringify(r2)} + ' .fvp-error-text')?.textContent || ''`), /No one in the directory matches “Nobody Here”/);
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(r2)} + ' .fvp-search').value`), "Nobody Here", "what was typed stays");
    assert.match(await b.evaluate(`document.querySelector(${JSON.stringify(r3)} + ' .view-filter-row-error')?.textContent || ''`), /Enter a number/);
    assert.equal(await b.evaluate("JSON.stringify(window.__m.viewFilter ?? null)"), was, "nothing applied");
    assert.deepEqual(await stored(r1), ["Waiting"], "a label typed exactly is its choice");
    // The refused row has the focus, its list stays closed, and its reason is on top (nothing covers it).
    const seen = await b.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(r2)} + ' .fvp-error-text'), x = e.getBoundingClientRect(), at = document.elementFromPoint(x.left + x.width / 2, x.top + x.height / 2); return { focused: document.activeElement === document.querySelector(${JSON.stringify(r2)} + ' .fvp-search'), lists: document.querySelectorAll('.fvp-list:not([hidden])').length, visible: x.width > 0 && x.height > 0, onTop: !!at && e.contains(at) }; })()`);
    assert.deepEqual(seen, { focused: true, lists: 0, visible: true, onTop: true }, "the reason is visible, not covered");
    await shot("08-validation-state.png");
    // Correcting the number clears its message at once (before the next Apply).
    await b.evaluate(`(() => { const i = document.querySelector(${JSON.stringify(r3)} + ' input[name=value]'); i.value = '12'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    assert.equal(await b.evaluate(`(() => { const n = document.querySelector(${JSON.stringify(r3)} + ' .view-filter-row-error'); return !n || n.hidden; })()`), true, "the number's message is gone once it's valid");
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(r3)} + ' input[name=value]').hasAttribute('aria-invalid')`), false);
    // Fixed: the person named exactly (stable ID stored), a real number.
    await b.evaluate(`(() => { const i = document.querySelector(${JSON.stringify(r2)} + ' .fvp-search'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await focusSearch(r2); await type("ana"); await realKey(b, "Escape");
    await b.evaluate(`(() => { const i = document.querySelector(${JSON.stringify(r3)} + ' input[name=value]'); i.value = '12'; })()`);
    await shot("09-typed-apply.png");
    await press("form.view-filter-panel button[type=submit]", "Apply");
    assert.ok(await b.waitFor("!document.querySelector('form.view-filter-panel')", 3000), "applied");
    assert.deepEqual(JSON.parse(await b.evaluate("JSON.stringify(window.__m.viewFilter)")), { op: "and", rules: [{ key: "serial", cmp: "in", values: ["  Acme not chosen "] }, { key: "state", cmp: "in", values: ["Waiting"] }, { key: "who", cmp: "in", values: [`user:${ana}`] }, { key: "qty", cmp: "eq", values: ["12"] }] });
    // Removing every chip: the row says the condition will be removed, and Apply leaves it out (never "is empty").
    await openAdvanced();
    await press(`${r0} .fvp-chip-remove`, "remove the only chip");
    assert.ok(await b.evaluate(`!!document.querySelector(${JSON.stringify(r0)} + ' .fvp-removal:not([hidden])')`), "removal shown");
    await realKey(b, "Escape");
    await press("form.view-filter-panel button[type=submit]", "Apply");
    assert.ok(await b.waitFor("!document.querySelector('form.view-filter-panel')", 3000));
    assert.deepEqual(JSON.parse(await b.evaluate("JSON.stringify(window.__m.viewFilter)")).rules.map((r) => r.key), ["state", "who", "qty"], "the emptied condition is gone");
    await openAdvanced();
    await press("form.view-filter-panel [data-action=view-filter-clear]", "Clear all");
    await press("form.view-filter-panel button[type=submit]", "Apply");
  });

  test("rapid searches: never more than one value query in flight; late answers never replace the latest", async () => {
    await openBoard();
    // Slow answers (1 s each), counted while in flight.
    // Earlier tests may have loaded every record into this tab; the large-board path (values from the server) is what's tested.
    await b.evaluate("FilterValuePicker.prototype.valueMode = () => 'server'");
    await b.evaluate("FilterValuePicker.forget(); window.__now = 0; window.__max = 0; window.__sent = []; const f = window.fetch; window.fetch = (u, o) => { if (!String(u).includes('/records/facets')) return f(u, o); window.__sent.push(String(u)); window.__now += 1; window.__max = Math.max(window.__max, window.__now); return new Promise((r) => setTimeout(r, 1000)).then(() => f(u, o)).finally(() => { window.__now -= 1; }); }");
    await openAdvanced();
    await press("form.view-filter-panel [data-action=view-filter-add][data-path=r]", "New filter");
    const row = rowSel(0);
    await focusSearch(row);
    for (const ch of ["U", "n", "i", "t", " ", "1", "5"]) { await type(ch); await sleep(300); } // each past the debounce
    assert.ok(await b.waitFor("window.__now === 0 && document.querySelector('.fvp-list:not([hidden])')?.getAttribute('aria-busy') === 'false'", 15000), "settled");
    assert.equal(await b.evaluate("window.__max"), 1, "one query at a time");
    const list = await options();
    assert.ok(list.length > 1 && list.slice(1).every((x) => x.includes("Unit 15")), `the latest search's answer: ${JSON.stringify(list)}`);
    assert.ok(await b.evaluate("window.__sent.length") < 8, `obsolete searches not all sent: ${await b.evaluate("window.__sent.length")}`);
    await press("form.view-filter-panel .view-filter-footer [data-action=close-overlay]", "Cancel");
  });

  test("only spaces typed in Name → is: Apply is blocked with a reason (no filter on spaces, nothing silently dropped)", async () => {
    await openBoard();
    await openAdvanced();
    await press("form.view-filter-panel [data-action=view-filter-add][data-path=r]", "New filter");
    const row = rowSel(0);
    await focusSearch(row); await type("   "); await realKey(b, "Escape");
    await b.evaluate("window.__m = document.querySelector('.fvp').fvp.model");
    const was = await b.evaluate("JSON.stringify(window.__m.viewFilter ?? null)");
    await press("form.view-filter-panel button[type=submit]", "Apply");
    assert.ok(await b.evaluate("!!document.querySelector('form.view-filter-panel')"), "blocked");
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(row)} + ' .fvp-error-text')?.textContent`), "Only spaces typed: clear the box or enter a value.");
    assert.equal(await b.evaluate(`!!document.querySelector(${JSON.stringify(row)} + ' .fvp-removal:not([hidden])')`), false, "only the error, not also the removal hint");
    assert.deepEqual(await stored(row), [], "no value made of spaces");
    assert.equal(await b.evaluate("JSON.stringify(window.__m.viewFilter ?? null)"), was, "nothing applied");
    await press("form.view-filter-panel .view-filter-footer [data-action=close-overlay]", "Cancel");
  });

  test("an empty date \"is\" / \"is not\" says it will be removed, and Apply leaves it out", async () => {
    await openBoard();
    await openAdvanced();
    await press("form.view-filter-panel [data-action=view-filter-add][data-path=r]", "New filter");
    await press("form.view-filter-panel [data-action=view-filter-add][data-path=r]", "Another filter");
    const r0 = rowSel(0), r1 = rowSel(1);
    await setSelect(r0, "key", "due"); await sleep(150); await setSelect(r0, "cmp", "in"); await sleep(150);
    const hintShown = (sel) => b.evaluate(`(() => { const h = document.querySelector(${JSON.stringify(sel)} + ' .date-removal'); return !!h && !h.hidden && h.getBoundingClientRect().height > 0 ? h.textContent : null; })()`);
    const errorShown = (sel) => b.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(sel)} + ' .view-filter-row-error'); return !!e && !e.hidden && e.getBoundingClientRect().height > 0 ? e.textContent : null; })()`);
    // 1. Empty: the removal hint only.
    assert.equal(await hintShown(r0), "No value chosen: this condition will be removed when you apply.", "empty: the hint");
    assert.equal(await errorShown(r0), null, "empty: no error");
    // 2. Typed in part (the browser reports "" and badInput): the date error only.
    await press(`${r0} input[name=value]`, "Due date");
    for (const type of ["keyDown", "keyUp"]) await b.send("Input.dispatchKeyEvent", { type, key: "1", code: "Digit1", ...(type === "keyDown" ? { text: "1" } : {}), windowsVirtualKeyCode: 49 });
    await sleep(150);
    assert.deepEqual(await b.evaluate(`(() => { const i = document.querySelector(${JSON.stringify(r0)} + ' input[name=value]'); return [i.value, i.validity.badInput]; })()`), ["", true], "incomplete date");
    assert.equal(await hintShown(r0), null, "incomplete: no removal hint");
    assert.match(await errorShown(r0) || "", /Enter a complete date/, "incomplete: the date error");
    // 3. A valid date: neither.
    await b.evaluate(`(() => { const i = document.querySelector(${JSON.stringify(r0)} + ' input[name=value]'); i.value = '2026-01-15'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    assert.deepEqual([await hintShown(r0), await errorShown(r0)], [null, null], "valid: neither");
    // Cleared again: the hint only.
    await b.evaluate(`(() => { const i = document.querySelector(${JSON.stringify(r0)} + ' input[name=value]'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    assert.deepEqual([Boolean(await hintShown(r0)), await errorShown(r0)], [true, null], "cleared: the hint only");
    // A second condition that is applied, so the result is visible.
    await focusSearch(r1); await type("Unit 001"); await realKey(b, "Escape");
    await b.evaluate("window.__m = document.querySelector('.fvp').fvp.model");
    await press("form.view-filter-panel button[type=submit]", "Apply");
    assert.ok(await b.waitFor("!document.querySelector('form.view-filter-panel')", 3000), "applied");
    assert.deepEqual(JSON.parse(await b.evaluate("JSON.stringify(window.__m.viewFilter)")), { op: "and", rules: [{ key: "serial", cmp: "in", values: ["Unit 001"] }] }, "the empty date condition is absent");
    await openAdvanced();
    await press("form.view-filter-panel [data-action=view-filter-clear]", "Clear all");
    await press("form.view-filter-panel button[type=submit]", "Apply");
  });

  test("a refused request (no access, limits, offline): an error and no values; Try again asks again", async () => {
    await openBoard();
    await b.evaluate("FilterValuePicker.prototype.valueMode = () => 'server'"); // the large-board path (see above)
    await b.evaluate("FilterValuePicker.forget(); window.__refuse = true; const f = window.fetch; window.fetch = (u, o) => (window.__refuse && String(u).includes('/records/facets') ? Promise.resolve(new Response(JSON.stringify({ error: { code: 'FORBIDDEN', message: 'x' } }), { status: 403, headers: { 'Content-Type': 'application/json' } })) : f(u, o))");
    await openAdvanced();
    await press("form.view-filter-panel [data-action=view-filter-add][data-path=r]", "New filter");
    const row = rowSel(0);
    await focusSearch(row); await type("Unit 1");
    assert.ok(await b.waitFor("!!document.querySelector('.fvp-list:not([hidden]) .fvp-error')", 5000), "error state");
    assert.equal(await b.evaluate("document.querySelectorAll('.fvp-list:not([hidden]) .fvp-option').length"), 0, "no values");
    assert.doesNotMatch(await b.evaluate("document.querySelector('.fvp-list:not([hidden])').textContent"), /Unit|\d+ value/, "nothing about the data");
    await b.evaluate("window.__refuse = false");
    await press(".fvp-list:not([hidden]) .fvp-retry", "Try again");
    assert.ok(await b.waitFor("document.querySelectorAll('.fvp-list:not([hidden]) .fvp-option').length > 1", 5000), "values after Try again");
  });

  test("phone: the list stays inside the screen, no sideways scrolling", { timeout: 90000 }, async (t) => {
    phone = true;
    await openBoard(390, 740); t.diagnostic("board open");
    await openAdvanced(); t.diagnostic("panel open");
    await press("form.view-filter-panel [data-action=view-filter-add][data-path=r]", "New filter"); t.diagnostic("row added");
    const row = rowSel(0);
    await focusSearch(row); t.diagnostic("list open");
    assert.ok(await b.waitFor("document.querySelectorAll('.fvp-list:not([hidden]) .fvp-option').length > 0", 5000));
    await sleep(150);
    const box = await b.evaluate("(() => { const r = document.querySelector('.fvp-list:not([hidden])').getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: innerWidth, h: innerHeight, sideways: document.documentElement.scrollWidth > innerWidth }; })()");
    assert.ok(box.left >= 0 && box.right <= box.w && box.top >= 0 && box.bottom <= box.h, JSON.stringify(box));
    assert.equal(box.sideways, false);
    await shot("06-phone-list.png");
  });
});
