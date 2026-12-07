// Search navigation in the REAL app (headless Chrome/Edge, role_based Entra test server on the fake MongoDB): choosing a record
// in global search LOCATES it on its current board — no side editor — by its record ID only: across boards and workspaces, with
// duplicate names, beyond a large board's loaded pages, in a collapsed group, hidden by a saved view's filter (revealed with a
// notice and "Back to view", the view untouched), the same board, rapid selections (only the last lands), ?record= with
// Back / Forward / refresh, stale results (moved, archived, deleted, access removed: honest messages that name nothing), unsaved
// record edits kept when the palette is asked for, the keyboard path (Ctrl K, type, Enter → focus on the row), and the requests a
// locate costs on a large board (one GET /records/:id, no extra pages, never the whole board). Synthetic data only.
// Screenshots: JARC_SEARCH_NAV_SHOTS=<dir>. JARC_SEARCH_NAV_BEFORE=1 (with JARC_TEST_SITE_DIR = the older site/) runs only the
// "before" screenshots of the older behaviour (the side editor) and skips the rest. Skipped without Chrome or Edge.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");

const BROWSER = findBrowser();
const SHOTS = process.env.JARC_SEARCH_NAV_SHOTS || "";
const BEFORE = process.env.JARC_SEARCH_NAV_BEFORE === "1";
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "state", label: "State", type: "status", options: ["Open", "Done"] }, { key: "notes", label: "Notes", type: "text" }];
const OIDS = { admin: "0d0d0d0d-0000-4000-8000-00000000a501", mia: "0d0d0d0d-0000-4000-8000-00000000a502" };
const DENIED = "That record was deleted, or you no longer have access to it.";

describe("Search navigation (real app, headless browser, role_based)", { timeout: 900000, skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, admin, mia, ids = {}, boards = {}, spaces = {}, member = {};
  const signIn = (b, who, name, isAdmin = false) => b.evaluate(`(async () => {
    const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json();
    const { token } = await (await fetch("/__test/id-token?oid=${OIDS[who]}&name=${encodeURIComponent(name)}&email=${who}@example.invalid&admin=${isAdmin ? 1 : 0}&nonce=" + start.nonce)).json();
    await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) });
  })()`);
  const api = (b, method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); return { status: r.status, body: await r.json() }; })()`);
  const shot = async (b, name) => { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); const r = await b.send("Page.captureScreenshot", { format: "png" }); fs.writeFileSync(path.join(SHOTS, name), Buffer.from(r.result.data, "base64")); };
  const ctrlK = (b) => b.evaluate("(document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }))");
  const openApp = async (b, url = "/") => {
    await b.motionPreference("no-preference");
    await b.open(`${base}${url}`, { width: 1440, height: 900 });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000), "app shown");
    await b.evaluate("ResourceApiAdapter.FULL_LOAD_LIMIT = 100; ResourceApiAdapter.PAGE_SIZE = 100"); // boards over 100 records load in pages
    await b.evaluate("(() => { window.__req = []; const f = window.fetch; window.fetch = (u, i) => { window.__req.push(((i && i.method) || 'GET') + ' ' + String(u)); return f(u, i); }; })()");
  };
  const openBoard = async (b, name) => {
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes(${JSON.stringify(name)}))?.click()`);
    assert.ok(await b.waitFor(`document.querySelector('.board-head h1')?.textContent === ${JSON.stringify(name)} && !!document.querySelector('tr[data-record-context]')`, 15000), `${name} open`);
    await sleep(400);
  };
  const palette = async (b) => { await ctrlK(b); assert.ok(await b.waitFor("document.activeElement?.dataset.action === 'command-search'", 4000), "palette open, input focused"); await sleep(150); };
  const type = async (b, q) => {
    await b.evaluate(`(() => { const i = document.querySelector('[data-action=command-search]'); i.value = ${JSON.stringify(q)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await sleep(200);
    assert.ok(await b.waitFor("!document.querySelector('.command-results .loading-spinner') && !!document.querySelector('section[aria-label=Records] button[data-action=palette-record]')", 10000), `results for ${q}`);
    await sleep(200);
  };
  const results = (b) => b.evaluate("[...document.querySelectorAll('section[aria-label=Records] button[data-action=palette-record]')].map((x) => ({ id: x.dataset.id, text: [...x.querySelectorAll('strong, small')].map((e) => e.textContent.trim()).join(' | ') }))");
  const chooseResult = (b, id) => b.evaluate(`(() => { const el = [...document.querySelectorAll('section[aria-label=Records] button[data-action=palette-record]')].find((x) => x.dataset.id === ${JSON.stringify(id)}); if (!el) return false; el.click(); return true; })()`);
  // Located: the board is open, the row is on screen, highlighted, holds keyboard focus (read mode) and the address names it.
  const located = (b, id, board, ms = 10000) => b.waitFor(`(() => { const tr = document.querySelector('tr[data-record-context="${id}"]'); const a = document.activeElement; return document.querySelector('.board-head h1')?.textContent === ${JSON.stringify(board)} && !!tr && tr.classList.contains('is-search-target') && tr.contains(a) && a.matches('button.cell-display') && new URLSearchParams(location.search).get('record') === '${id}'; })()`, ms);
  const noEditor = (b) => b.evaluate("!document.querySelector('.record-drawer') && !document.querySelector('.cell-input')");
  const inView = (b, id) => b.evaluate(`(() => { const tr = document.querySelector('tr[data-record-context="${id}"]'), w = document.querySelector('.board-view-region .table-wrap'); if (!tr || !w) return false; const r = tr.getBoundingClientRect(), v = w.getBoundingClientRect(); return r.top >= v.top - 1 && r.bottom <= v.bottom + 1; })()`);
  const toast = (b) => b.evaluate("document.querySelector('#toast-region')?.textContent || ''");
  const clearToasts = (b) => b.evaluate("(() => { const t = document.querySelector('#toast-region'); if (t) t.innerHTML = ''; })()");

  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port)], { stdio: "ignore" });
    await waitForServer(base, { child: server });
    admin = await launch(BROWSER); mia = await launch(BROWSER);
    for (const [b, who, name, isAdmin] of [[admin, "admin", "Ada Admin", true], [mia, "mia", "Mia Member"]]) { await b.open(`${base}/api/v1/health`, { width: 1440 }); await signIn(b, who, name, isAdmin); }
    const miaId = (await api(mia, "GET", "/me")).body.user.id;
    for (const [key, name] of [["field", "Field operations"], ["plant", "Plant floor"], ["restricted", "Restricted unit"]]) {
      spaces[key] = (await api(admin, "POST", "/workspaces", { name })).body.workspace;
      member[key] = (await api(admin, "POST", `/workspaces/${spaces[key].id}/members`, { userId: miaId, role: "MEMBER" })).body.member;
    }
    const mk = async (key, space, name, groups) => { boards[key] = (await api(admin, "POST", `/workspaces/${spaces[space].id}/boards`, { name, columns: COLUMNS, ...(groups ? { groups: groups.map((g) => ({ name: g })) } : {}) })).body.board; };
    await mk("jobs", "field", "Service jobs", ["North", "South"]);
    await mk("other", "field", "Other jobs");
    await mk("big", "field", "Big register", ["Alpha", "Bravo", "Charlie"]);
    await mk("pumps", "plant", "Pump register");
    await mk("secret", "restricted", "Sealed ledger");
    const add = async (board, records) => { const r = await api(admin, "POST", `/boards/${board.id}/records/batch`, { records }); assert.equal(r.status, 201); };
    await add(boards.jobs, [
      { values: { serial: "Twin valve", state: "Open", notes: "north side" }, groupId: boards.jobs.groups[0].id },
      { values: { serial: "Boiler check", state: "Open" }, groupId: boards.jobs.groups[0].id },
      { values: { serial: "Heron survey", state: "Done", notes: "south yard" }, groupId: boards.jobs.groups[1].id },
      { values: { serial: "Archive me later", state: "Open" }, groupId: boards.jobs.groups[1].id },
      { values: { serial: "Delete me later", state: "Open" }, groupId: boards.jobs.groups[1].id },
      { values: { serial: "Move me later", state: "Open" }, groupId: boards.jobs.groups[1].id }]);
    await add(boards.pumps, [{ values: { serial: "Twin valve", state: "Done", notes: "plant copy" } }, { values: { serial: "Pump seal", state: "Open" } }]);
    await add(boards.other, [{ values: { serial: "Other thing", state: "Open" } }]);
    await add(boards.secret, [{ values: { serial: "Sealed entry", state: "Open" } }]);
    // Records assigned to Mia (an owner column): they appear on Home ("Assigned to me") and in My work, which keep production's path.
    boards.assigned = (await api(admin, "POST", `/workspaces/${spaces.field.id}/boards`, { name: "Assigned list", columns: [...COLUMNS, { key: "who", label: "Owner", type: "owner" }] })).body.board;
    await add(boards.assigned, [{ values: { serial: "Gasket swap", state: "Open", who: [`user:${miaId}`] } }, { values: { serial: "Filter change", state: "Open", who: [`user:${miaId}`] } }]);
    // The large board: 360 records over three groups; the one searched for is the 350th (Charlie), "Done".
    const rec = (i) => ({ values: { serial: i === 349 ? "Far kestrel unit" : `Unit ${String(i).padStart(3, "0")}`, state: i === 349 ? "Done" : "Open" }, groupId: boards.big.groups[i < 120 ? 0 : i < 240 ? 1 : 2].id });
    for (let s = 0; s < 360; s += 120) await add(boards.big, Array.from({ length: 120 }, (_, k) => rec(s + k)));
    const list = async (key) => (await api(admin, "GET", `/boards/${boards[key].id}/records?limit=500`)).body.items;
    for (const key of ["jobs", "pumps", "big", "secret", "assigned"]) for (const r of await list(key)) ids[`${key}:${r.values.serial}`] = r.id;
    // A saved view on the large board that hides "Done" records (the target among them).
    const big = (await api(admin, "GET", `/boards/${boards.big.id}`)).body.board;
    const patched = await api(admin, "PATCH", `/boards/${boards.big.id}`, { expectedVersion: big.version, savedViews: [{ name: "Open only", state: { view: "table", filter: { op: "and", rules: [{ key: "state", cmp: "in", values: ["Open"] }] } } }] });
    assert.equal(patched.status, 200);
    boards.big = patched.body.board;
  });
  after(async () => { for (const b of [admin, mia]) await b?.close(); server?.kill(); });

  // ---- "Before": the older frontend (JARC_TEST_SITE_DIR = 6b9fc20's site/) opens the side editor. Screenshots only.
  test("BEFORE (older site): a record result opens the side editor", { skip: BEFORE ? false : "only with JARC_SEARCH_NAV_BEFORE=1" }, async () => {
    await openApp(mia);
    await palette(mia); await type(mia, "Twin valve");
    await shot(mia, "before-1-results-list.png");
    assert.ok(await chooseResult(mia, ids["jobs:Twin valve"]));
    assert.ok(await mia.waitFor("!!document.querySelector('.record-drawer')", 10000), "older behaviour: the side editor opens");
    await sleep(500); await shot(mia, "before-2-side-editor-opened.png");
  });

  const SKIP = BROWSER ? (BEFORE ? "the BEFORE run takes screenshots of the older site only" : false) : "no Chrome or Edge installed";

  test("results name their board and workspace; duplicate names across workspaces each land on their own record, no editor", { skip: SKIP }, async () => {
    await openApp(mia);
    await palette(mia); await type(mia, "Twin valve");
    const list = await results(mia);
    const jobs = list.find((r) => r.id === ids["jobs:Twin valve"]), pumps = list.find((r) => r.id === ids["pumps:Twin valve"]);
    assert.ok(jobs && pumps, `both records listed (${JSON.stringify(list)})`);
    assert.match(jobs.text, /Twin valve.*Service jobs · Field operations/, "board · workspace context");
    assert.match(pumps.text, /Twin valve.*Pump register · Plant floor/);
    await shot(mia, "after-1-results-list-board-workspace-context.png");
    assert.ok(await chooseResult(mia, ids["pumps:Twin valve"]));
    assert.ok(await located(mia, ids["pumps:Twin valve"], "Pump register"), "cross-workspace: Pump register, its own record");
    assert.equal(await noEditor(mia), true, "no side editor, nothing in edit mode");
    await shot(mia, "after-2-row-highlighted-no-editor.png");
    await palette(mia); await type(mia, "Twin valve");
    assert.ok(await chooseResult(mia, ids["jobs:Twin valve"]));
    assert.ok(await located(mia, ids["jobs:Twin valve"], "Service jobs"), "the same name in the other workspace: Service jobs, its own record");
    assert.equal(await noEditor(mia), true);
    // Same board: another record on the board already open; the board isn't reopened (no board load).
    await mia.evaluate("window.__req = []");
    await palette(mia); await type(mia, "Heron survey");
    await mia.evaluate("window.__req = []");
    assert.ok(await chooseResult(mia, ids["jobs:Heron survey"]));
    assert.ok(await located(mia, ids["jobs:Heron survey"], "Service jobs"), "same board");
    const reqs = await mia.evaluate("window.__req");
    assert.equal(reqs.filter((r) => r.includes(`/records/${ids["jobs:Heron survey"]}`)).length, 1, "one lookup");
    assert.equal(reqs.filter((r) => /\/boards\/[0-9a-f]{24}\/records\?/.test(r)).length, 0, `no board pages (${JSON.stringify(reqs)})`);
  });

  test("keyboard: Ctrl K, type, ↓, Enter → focus on the row's first cell, no editor; Enter on a result never opens it", { skip: SKIP }, async () => {
    await openApp(mia); await openBoard(mia, "Other jobs");
    await palette(mia); await type(mia, "Boiler check");
    await mia.key("ArrowDown"); await mia.key("Enter");
    assert.ok(await located(mia, ids["jobs:Boiler check"], "Service jobs"), "located by keyboard");
    assert.equal(await noEditor(mia), true);
    assert.equal(await mia.evaluate("document.activeElement.getAttribute('aria-label')"), "Item: Boiler check", "the focused cell names the record");
  });

  test("rapid selections: A then B at once → lands on B only", { skip: SKIP }, async () => {
    await openApp(mia); await openBoard(mia, "Other jobs");
    await clearToasts(mia);
    const btn = (id, board, space) => `<button data-action="palette-record" data-id="${id}" data-board="${board}" data-workspace="${space}">x</button>`;
    await mia.evaluate(`(() => { const d = document.createElement('div'); d.id = 'rapid'; d.hidden = true; d.innerHTML = ${JSON.stringify(btn(ids["pumps:Pump seal"], boards.pumps.id, spaces.plant.id) + btn(ids["jobs:Heron survey"], boards.jobs.id, spaces.field.id))}; document.querySelector('#app').append(d); const [a, b] = d.querySelectorAll('button'); a.click(); b.click(); d.remove(); })()`);
    assert.ok(await located(mia, ids["jobs:Heron survey"], "Service jobs"), "B located");
    await sleep(1500);
    assert.equal(await mia.evaluate("document.querySelector('.board-head h1')?.textContent"), "Service jobs", "A never took over");
    assert.equal(await mia.evaluate(`!!document.querySelector('tr[data-record-context="${ids["pumps:Pump seal"]}"]')`), false);
    assert.equal(await toast(mia), "", "no message from the cancelled one");
  });

  test("?record=: Back returns to where the person was, Forward and refresh locate the record again", { skip: SKIP }, async () => {
    await openApp(mia); await openBoard(mia, "Other jobs");
    const otherPath = await mia.evaluate("location.pathname");
    await palette(mia); await type(mia, "Heron survey");
    assert.ok(await chooseResult(mia, ids["jobs:Heron survey"]));
    assert.ok(await located(mia, ids["jobs:Heron survey"], "Service jobs"));
    const url = await mia.evaluate("location.pathname + location.search");
    assert.match(url, new RegExp(`^/boards/\\d+\\?record=${ids["jobs:Heron survey"]}$`));
    await mia.evaluate("history.back()");
    assert.ok(await mia.waitFor(`location.pathname === ${JSON.stringify(otherPath)} && !location.search && document.querySelector('.board-head h1')?.textContent === 'Other jobs'`, 8000), "Back: the previous board");
    await mia.evaluate("history.forward()");
    assert.ok(await mia.waitFor(`location.pathname + location.search === ${JSON.stringify(url)} && document.querySelector('.board-head h1')?.textContent === 'Service jobs' && !!document.querySelector('tr[data-record-context="${ids["jobs:Heron survey"]}"].is-search-target')`, 10000), "Forward: located again");
    assert.equal(await noEditor(mia), true);
    await mia.open(`${base}${url}`, { width: 1440, height: 900 });
    assert.ok(await located(mia, ids["jobs:Heron survey"], "Service jobs", 15000), "refresh: located again from the address");
    assert.equal(await noEditor(mia), true);
  });

  test("large board, partly loaded: a record beyond the first page, in a collapsed group, hidden by a saved view's filter — revealed with bounded requests", { skip: SKIP }, async () => {
    const target = ids["big:Far kestrel unit"];
    await openApp(mia); await openBoard(mia, "Big register");
    assert.equal(await mia.evaluate(`!!document.querySelector('tr[data-record-context="${target}"]')`), false, "not loaded at first");
    // Collapse Charlie, then open the saved view that hides Done records.
    await mia.evaluate("document.querySelector('[data-action=group-toggle][data-group=Charlie]')?.click()");
    assert.ok(await mia.waitFor("document.querySelector('[data-action=group-toggle][data-group=Charlie]')?.getAttribute('aria-expanded') === 'false'", 4000), "Charlie collapsed");
    await mia.evaluate("[...document.querySelectorAll('.view-tabs [role=tab]')].find((t) => t.textContent.includes('Open only'))?.click()");
    assert.ok(await mia.waitFor("!!document.querySelector('.view-filter-note') && /\\d/.test(document.querySelector('.records-indicator')?.textContent || '')", 10000), "the saved view is open, its count is in");
    await sleep(600);
    const viewBefore = (await api(admin, "GET", `/boards/${boards.big.id}`)).body.board.savedViews;
    await palette(mia); await type(mia, "Far kestrel");
    await mia.evaluate("window.__req = []");
    assert.ok(await chooseResult(mia, target));
    assert.ok(await located(mia, target, "Big register", 15000), "located on the large board");
    assert.ok(await mia.waitFor(`(() => { const n = document.querySelector('.reveal-notice'); return !!n && /Showing a record from search that this view's filters hide\\./.test(n.textContent) && !!n.querySelector('[data-action=reveal-clear]'); })()`, 4000), "the reveal notice with Back to view");
    assert.equal(await mia.evaluate("document.querySelector('[data-action=group-toggle][data-group=Charlie]')?.getAttribute('aria-expanded')"), "true", "its group expanded");
    assert.ok(await inView(mia, target), "scrolled into view");
    assert.equal(await noEditor(mia), true);
    assert.equal(await mia.evaluate("[...document.querySelectorAll('.view-tabs [role=tab][aria-selected=true]')].map((t) => t.textContent.trim()).join()").then((t) => /Open only/.test(t)), true, "still on the saved view");
    await shot(mia, "after-3-filter-reveal-notice.png");
    await sleep(1500);
    const reqs = await mia.evaluate("window.__req");
    console.log(`locate on the open large board: ${reqs.length} requests: ${JSON.stringify(reqs.map((r) => r.replace(/\?.*$/, "?…")))}`);
    const lookups = reqs.filter((r) => r === `GET /api/v1/records/${target}`), pages = reqs.filter((r) => /\/boards\/[0-9a-f]{24}\/records\?/.test(r));
    assert.equal(lookups.length, 1, `exactly one GET /records/:id (${JSON.stringify(reqs)})`);
    // The list's own scroll paging (AppController.syncVirtual) asks for one page of each group the scroll passes, as when the
    // person scrolls there by hand: at most one request per group, never a page through the whole board.
    const groupsAsked = pages.map((p) => new URL(p.split(" ")[1], "http://x").searchParams.get("group"));
    assert.ok(pages.length <= 3 && new Set(groupsAsked).size === pages.length, `at most one page per group (${JSON.stringify(pages)})`);
    assert.ok(pages.every((p) => !/limit=(1000|[3-9]\d\d)/.test(p)), "no full download");
    assert.ok(reqs.length <= 8, `bounded: ${reqs.length} requests (${JSON.stringify(reqs)})`);
    assert.ok(await mia.evaluate("document.querySelectorAll('tr[data-record-context]').length") < 360, "the board isn't drawn or loaded in full");
    assert.deepEqual((await api(admin, "GET", `/boards/${boards.big.id}`)).body.board.savedViews, viewBefore, "the saved view is unchanged");
    assert.match(await mia.evaluate("document.querySelector('.records-indicator')?.textContent || ''"), /359\s*records/, "the view's count leaves the revealed record out");
    // Select all acts on the view's records only: the revealed record (left out by the view) is never selected.
    await mia.evaluate("document.querySelector('input[data-action=select-all]').click()");
    assert.ok(await mia.waitFor("document.querySelector('.bulk-bar .bulk-count')?.textContent === '359'", 15000), `select all = the view's 359 (${await mia.evaluate("document.querySelector('.bulk-bar .bulk-count')?.textContent")})`);
    assert.equal(await mia.evaluate(`document.querySelector('tr[data-record-context="${target}"] input[data-action=select]')?.checked`), false, "the revealed record isn't selected");
    assert.ok(await mia.waitFor("document.querySelector('input[data-action=select-all]')?.checked === true", 5000), "the header box shows the whole view selected (the revealed record is outside the view)");
    await mia.evaluate("document.querySelector('.bulk-bar [data-action=clear-selection]')?.click()");
    assert.ok(await mia.waitFor("!document.querySelector('.bulk-bar')", 4000));
    // Back to view: the filter applies again, the address loses ?record= without a new history entry.
    const depth = await mia.evaluate("history.length");
    await mia.evaluate("document.querySelector('[data-action=reveal-clear]').click()");
    assert.ok(await mia.waitFor(`!document.querySelector('.reveal-notice') && !document.querySelector('tr[data-record-context="${target}"]') && !new URLSearchParams(location.search).has('record')`, 5000), "Back to view: hidden again, ?record= removed");
    assert.equal(await mia.evaluate("history.length"), depth, "replaced, not added");
    assert.match(await mia.evaluate("location.search"), /view=/, "the view stays in the address");
  });

  test("large board not open yet: one GET /records/:id plus the board's normal first page", { skip: SKIP }, async () => {
    const target = ids["big:Unit 300"];
    await openApp(mia); await openBoard(mia, "Other jobs");
    await palette(mia); await type(mia, "Unit 300");
    await mia.evaluate("window.__req = []");
    assert.ok(await chooseResult(mia, target));
    assert.ok(await located(mia, target, "Big register", 15000), "located");
    await sleep(1500);
    const reqs = await mia.evaluate("window.__req");
    console.log(`locate on a large board not open yet: ${reqs.length} requests: ${JSON.stringify(reqs.map((r) => r.replace(/\?.*$/, "?…")))}`);
    const load = reqs.filter((r) => new RegExp(`/boards/${boards.big.id}/records\\?limit=100(&|$)`).test(r) && !/filter=|orderBy=/.test(r));
    assert.equal(reqs.filter((r) => r === `GET /api/v1/records/${target}`).length, 1, "one lookup");
    assert.ok(load.length <= 1, `at most the board's normal first page (it may already be loaded in this tab) (${JSON.stringify(reqs)})`);
    assert.equal(reqs.filter((r) => /\/boards\/[0-9a-f]{24}\/records\?/.test(r)).length, load.length, "no further record pages");
    assert.ok(reqs.every((r) => !/limit=1000/.test(r)), "never the whole board");
    assert.ok(reqs.length <= 20, `bounded: ${reqs.length} (${JSON.stringify(reqs)})`);
  });

  test("stale results: moved, archived, deleted, access removed → honest messages, no wrong record, nothing named", { skip: SKIP }, async () => {
    await openApp(mia); await openBoard(mia, "Other jobs");
    const pick = async (q, id) => { await palette(mia); await type(mia, q); return id; };
    const record = async (id) => (await api(admin, "GET", `/records/${id}`)).body.record;
    // Archived after it was listed: the board opens, nothing else.
    let id = await pick("Archive me later", ids["jobs:Archive me later"]);
    let r = await record(id); assert.equal((await api(admin, "PATCH", `/records/${id}`, { expectedVersion: r.version, archived: true })).status, 200);
    await clearToasts(mia); assert.ok(await chooseResult(mia, id));
    assert.ok(await mia.waitFor("/That record is archived\\. Open Archived records on this board to restore it\\./.test(document.querySelector('#toast-region').textContent)", 8000), "archived");
    assert.ok(await mia.waitFor("document.querySelector('.board-head h1')?.textContent === 'Service jobs'", 5000), "its board opened");
    assert.equal(await noEditor(mia), true);
    // Deleted.
    id = await pick("Delete me later", ids["jobs:Delete me later"]);
    r = await record(id); assert.equal((await api(admin, "DELETE", `/records/${id}?expectedVersion=${r.version}`)).status, 200);
    await clearToasts(mia); assert.ok(await chooseResult(mia, id));
    assert.ok(await mia.waitFor(`document.querySelector('#toast-region').textContent.includes(${JSON.stringify(DENIED)})`, 8000), "deleted");
    assert.equal(await noEditor(mia), true);
    // "Moved": a move gives the record a new ID on its new board, so the old ID is gone (simulated here as delete + create).
    id = await pick("Move me later", ids["jobs:Move me later"]);
    r = await record(id); assert.equal((await api(admin, "DELETE", `/records/${id}?expectedVersion=${r.version}`)).status, 200);
    await api(admin, "POST", `/boards/${boards.other.id}/records`, { values: { serial: "Move me later", state: "Open" } });
    await clearToasts(mia); assert.ok(await chooseResult(mia, id));
    assert.ok(await mia.waitFor(`document.querySelector('#toast-region').textContent.includes(${JSON.stringify(DENIED)})`, 8000), "the old ID of a moved record reads as gone");
    assert.equal(await mia.evaluate(`!!document.querySelector('tr.is-search-target')`), false, "no other record (same name) is chosen");
    // Access removed after the result was listed: 403, said exactly as for a deleted record, naming nothing.
    id = await pick("Sealed entry", ids["secret:Sealed entry"]);
    assert.equal((await api(admin, "DELETE", `/workspaces/${spaces.restricted.id}/members/${member.restricted.id}`)).status, 200);
    const where = await mia.evaluate("document.querySelector('.board-head h1')?.textContent");
    await clearToasts(mia); await mia.evaluate("window.__req = []"); assert.ok(await chooseResult(mia, id));
    assert.ok(await mia.waitFor(`document.querySelector('#toast-region').textContent.includes(${JSON.stringify(DENIED)})`, 8000), "403 reads as deleted / no access");
    assert.doesNotMatch(await toast(mia), /Sealed|Restricted unit/, "the message names no board, workspace or record");
    assert.equal(await mia.evaluate("document.querySelector('.board-head h1')?.textContent"), where, "nowhere else opened");
    assert.notEqual(where, "Sealed ledger");
    assert.ok((await mia.evaluate("window.__req")).some((x) => x === `GET /api/v1/records/${id}`));
  });

  test("unsaved edits in the open record: the palette doesn't replace them", { skip: SKIP }, async () => {
    await openApp(mia); await openBoard(mia, "Service jobs");
    await mia.evaluate(`document.querySelector('tr[data-record-context="${ids["jobs:Boiler check"]}"] .row-open-button').click()`);
    assert.ok(await mia.waitFor("!!document.querySelector('form.record-drawer')", 5000), "editor open");
    await sleep(300);
    await mia.evaluate("(() => { const i = [...document.querySelectorAll('form.record-drawer input')].find((x) => x.value === 'Boiler check'); i.value = 'Boiler check (edited)'; i.dispatchEvent(new Event('input', { bubbles: true })); })()");
    await clearToasts(mia);
    await ctrlK(mia); await sleep(500);
    assert.equal(await mia.evaluate("!!document.querySelector('.command-modal')"), false, "no palette over unsaved edits");
    assert.equal(await mia.evaluate("[...document.querySelectorAll('form.record-drawer input')].some((x) => x.value === 'Boiler check (edited)')"), true, "the edits are still there");
    assert.match(await toast(mia), /Save or close the open record first/);
  });

  // Review blocker (04e5791): a locate that stops before merging must leave nothing behind in the adapter's copy of the board.
  test("cancelled and refused locates on a partly loaded board (rapid A→B, archived record, moved on before the answer), then an edit saves and a delete sends exactly one DELETE", { skip: SKIP }, async () => {
    const big = (s) => ids[`big:${s}`];
    await openApp(mia); await openBoard(mia, "Big register");
    if (await mia.evaluate("[...document.querySelectorAll('.view-tabs [role=tab][aria-selected=true]')].some((t) => /Open only/.test(t.textContent))")) { await mia.evaluate("document.querySelector('[data-action=main-table]')?.click()"); await sleep(500); }
    assert.equal(await mia.evaluate(`!!document.querySelector('tr[data-record-context="${big("Unit 200")}"]')`), false, "Unit 200 not loaded");
    const inject = (list) => mia.evaluate(`(() => { const d = document.createElement('div'); d.hidden = true; d.innerHTML = ${JSON.stringify(list.map((id) => `<button data-action="palette-record" data-id="${id}" data-board="${boards.big.id}" data-workspace="${spaces.field.id}">x</button>`).join(""))}; document.querySelector('#app').append(d); for (const b of d.querySelectorAll('button')) b.click(); d.remove(); })()`);
    // Rapid A (not loaded) then B (loaded): A's answer is ignored.
    await inject([big("Unit 200"), big("Unit 005")]);
    assert.ok(await located(mia, big("Unit 005"), "Big register"), "B located");
    await sleep(800);
    // An archived record that isn't loaded: refused with the archived message.
    const r210 = (await api(admin, "GET", `/records/${big("Unit 210")}`)).body.record;
    assert.equal((await api(admin, "PATCH", `/records/${big("Unit 210")}`, { expectedVersion: r210.version, archived: true })).status, 200);
    await clearToasts(mia); await inject([big("Unit 210")]);
    assert.ok(await mia.waitFor("/That record is archived/.test(document.querySelector('#toast-region').textContent)", 8000), "archived");
    // Moved on before the answer: the lookup is held 1.5 s while the person opens another board, then comes back.
    await mia.evaluate(`(() => { const f = window.fetch; window.fetch = async (u, i) => { if (String(u).includes('/records/${big("Unit 220")}')) await new Promise((r) => setTimeout(r, 1500)); return f(u, i); }; })()`);
    await inject([big("Unit 220")]);
    await sleep(100); await openBoard(mia, "Other jobs"); await sleep(2000);
    assert.equal(await mia.evaluate("document.querySelector('.board-head h1')?.textContent"), "Other jobs", "the late answer didn't take the person back");
    await openBoard(mia, "Big register");
    // An unrelated edit on the same board saves.
    await mia.evaluate("window.__req = []");
    await mia.evaluate(`document.querySelector('tr[data-record-context="${big("Unit 001")}"] td[data-column-key="notes"] .cell-display').click()`);
    assert.ok(await mia.waitFor("!!document.querySelector('.cell-input')", 3000));
    await mia.evaluate(`(() => { const i = document.querySelector('.cell-input'); i.value = "edited after locates"; i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); })()`);
    assert.ok(await mia.waitFor(`(async () => (await (await fetch("/api/v1/records/${big("Unit 001")}")).json()).record.values.notes === "edited after locates")()`, 8000), "the edit saved");
    assert.notEqual(await mia.evaluate("document.querySelector('.save-state')?.dataset.state"), "error", "no save error");
    assert.doesNotMatch(await toast(mia), /removed shared data/);
    // A delete of another record sends exactly one DELETE, for that record.
    await mia.evaluate(`document.querySelector('tr[data-record-context="${big("Unit 002")}"] input[data-action=select]').click()`);
    assert.ok(await mia.waitFor("document.querySelector('.bulk-bar .bulk-count')?.textContent === '1'", 3000));
    await mia.evaluate("window.__req = []");
    await mia.evaluate("document.querySelector('.bulk-bar [data-action=delete-selected]').click()");
    assert.ok(await mia.waitFor("!!document.querySelector('[data-action=confirm-delete-records]')", 3000), "confirm");
    await mia.evaluate("document.querySelector('[data-action=confirm-delete-records]').click()");
    assert.ok(await mia.waitFor(`(async () => (await fetch("/api/v1/records/${big("Unit 002")}")).status === 404)()`, 8000), "deleted");
    await sleep(500);
    const deletes = (await mia.evaluate("window.__req")).filter((r) => r.startsWith("DELETE "));
    assert.equal(deletes.length, 1, `exactly one DELETE (${JSON.stringify(deletes)})`);
    assert.match(deletes[0], new RegExp(`/records/${big("Unit 002")}`));
    for (const s of ["Unit 200", "Unit 210", "Unit 220"]) assert.equal((await api(admin, "GET", `/records/${big(s)}`)).status, 200, `${s} untouched on the server`);
  });

  // ---- Not search: Home's "Assigned to me" and My work's cross-board table keep production's path (the side editor opens on the
  // record's board; no locate, no highlight, no ?record=, no GET /records/:id when the record is loaded).
  test("My work and Home's Assigned to me open the record's side editor exactly as before (production path, not the locate)", { skip: SKIP }, async () => {
    await openApp(mia); await openBoard(mia, "Assigned list"); // the board's records are loaded, so they appear as assigned
    const editorFor = (id, name) => mia.waitFor(`(() => { const d = document.querySelector('form.record-drawer'); return !!d && d.querySelector('.record-title')?.textContent === ${JSON.stringify(name)} &&document.querySelector('.board-head h1')?.textContent === 'Assigned list'; })()`, 10000);
    const sameAsBefore = async (label) => {
      assert.equal(await mia.evaluate("document.querySelectorAll('tr.is-search-target').length"), 0, `${label}: no search highlight`);
      assert.equal(await mia.evaluate("!!document.querySelector('.reveal-notice')"), false, `${label}: no reveal notice`);
      assert.equal(await mia.evaluate("new URLSearchParams(location.search).has('record')"), false, `${label}: no ?record= in the address`);
      const reqs = await mia.evaluate("window.__req");
      assert.equal(reqs.filter((r) => /\/records\/[0-9a-f]{24}(\?|$)/.test(r)).length, 0, `${label}: no record lookup (${JSON.stringify(reqs)})`);
    };
    // My work (the cross-board table)
    await mia.evaluate("document.querySelector('[data-action=nav][data-screen=mywork]').click()");
    assert.ok(await mia.waitFor("document.querySelectorAll('.data-region button.link-button[data-action=open-record-editor]').length === 2", 8000), "My work lists the two assigned records");
    assert.equal(await mia.evaluate("document.querySelectorAll('.data-region [data-action=palette-record]').length"), 0, "My work doesn't use the search action");
    await mia.evaluate("window.__req = []");
    assert.ok(await mia.evaluate(`(() => { const el = document.querySelector('.data-region button[data-action=open-record-editor][data-id="${ids["assigned:Gasket swap"]}"]'); el?.click(); return !!el; })()`));
    assert.ok(await editorFor(ids["assigned:Gasket swap"], "Gasket swap"), "My work: the side editor opens on the record's board");
    await sameAsBefore("My work");
    await mia.key("Escape"); assert.ok(await mia.waitFor("!document.querySelector('form.record-drawer')", 5000), "editor closed");
    // Home: "Assigned to me"
    await mia.evaluate("document.querySelector('[data-action=nav][data-screen=home]').click()");
    assert.ok(await mia.waitFor("document.querySelectorAll('button.focus-record[data-action=open-record-editor]').length === 2", 8000), "Home lists the two assigned records");
    assert.equal(await mia.evaluate("document.querySelectorAll('button.focus-record[data-action=palette-record]').length"), 0, "Home's list doesn't use the search action");
    await mia.evaluate("window.__req = []");
    assert.ok(await mia.evaluate(`(() => { const el = document.querySelector('button.focus-record[data-id="${ids["assigned:Filter change"]}"]'); el?.click(); return !!el; })()`));
    assert.ok(await editorFor(ids["assigned:Filter change"], "Filter change"), "Home: the side editor opens on the record's board");
    await sameAsBefore("Home");
  });
});
