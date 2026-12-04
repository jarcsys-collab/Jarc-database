// Board header in the REAL app (headless browser, fake MongoDB), measured: no title row of its own under the top bar (the
// board's name is the top bar's location, cut short with "…" and its full text kept, and the page's one h1, visually hidden);
// the board's actions (star, link, Import, Export, ⋯) are ONE set in the top bar, just left of the save status, only while a
// board is on screen, and they act on the board that is open (also after switching boards). Narrower top bars move Import and
// Export into the board's ⋯ menu (phones also the star and the link), the existing overflow pattern; nothing overlaps; the
// menus open inside the window; keyboard order and focus stay; viewers and editors see the same states as before (Import
// enabled, Export disabled only on an empty board); the record list still fills the window (board-viewport-ui has the rest).
// Screenshots: JARC_TEST_SHOTS_DIR. Each test gathers its checks and fails once, listing every check that failed.
// Synthetic data only; nothing is imported and no record is edited.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");

const BROWSER = findBrowser();
const SHOTS = process.env.JARC_TEST_SHOTS_DIR || "";
const OIDS = { admin: "0d0d0d0d-0000-4000-8000-0000000000f1", vic: "0d0d0d0d-0000-4000-8000-0000000000f2", eddie: "0d0d0d0d-0000-4000-8000-0000000000f3" };
const LONG = "Machine Installation Database — Migrated from monday.com";
const EXTRA = Array.from({ length: 12 }, (_, i) => ({ key: `c${i}`, label: `Column ${i}`, type: "text" }));
const COLUMNS = [{ key: "serial", label: "Name", type: "text", required: true }, { key: "state", label: "Status", type: "status", options: ["Open", "Done"] }, ...EXTRA];
const ACTIONS = ["toggle-favorite", "copy-board-link", "import", "export", "board-menu"];
const FULL = ACTIONS, MID = ["toggle-favorite", "copy-board-link", "board-menu"], PHONE = ["board-menu"];
const LIST = ".board-view-region .table-wrap";
// Which actions the top bar shows: all five from 1360 px with the sidebar open (1201 px with it hidden; up to 1200 px Import and
// Export were already in a menu before), star, link and ⋯ down to 761 px, ⋯ alone on phones.
const expected = (width, navOpen) => (width <= 760 ? PHONE : width <= 1200 || (navOpen && width < 1360 && width >= 1025) ? MID : FULL);

// Everything measured at once. Rects in CSS px.
const MEASURE_JS = `(() => {
  const q = (s) => document.querySelector(s), r = (el) => { if (!el || !el.getClientRects().length) return null; const x = el.getBoundingClientRect(); return { left: Math.round(x.left), right: Math.round(x.right), top: Math.round(x.top), bottom: Math.round(x.bottom), width: Math.round(x.width), height: Math.round(x.height) }; };
  const shown = (el) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const bar = q('.topbar'), ba = q('.board-actions'), save = q('.save-state'), strong = q('.top-context strong'), wrap = q(${JSON.stringify(LIST)}), head = q('.board-view-region thead');
  const ids = [...document.querySelectorAll('[id]')].map((e) => e.id), dupIds = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
  const counts = Object.fromEntries(${JSON.stringify(ACTIONS)}.map((a) => [a, document.querySelectorAll('#app [data-action="' + a + '"]' + (a === 'board-menu' ? '[data-current]' : '')).length]));
  const inBar = Object.fromEntries(${JSON.stringify(ACTIONS)}.map((a) => [a, !!bar?.querySelector('.board-actions [data-action="' + a + '"]')]));
  const visible = ${JSON.stringify(ACTIONS)}.filter((a) => shown(ba?.querySelector('[data-action="' + a + '"]')));
  const itemSizes = visible.map((a) => { const x = ba.querySelector('[data-action="' + a + '"]').getBoundingClientRect(); return Math.round(Math.min(x.width, x.height)); });
  const w = wrap?.getBoundingClientRect(), vt = w ? Math.max(w.top + wrap.clientTop, head ? head.getBoundingClientRect().bottom : 0) : 0, vb = w ? Math.min(w.top + wrap.clientTop + wrap.clientHeight, innerHeight) : 0;
  const rows = [...document.querySelectorAll('tr[data-record-context]')];
  return {
    inner: { width: innerWidth, height: innerHeight }, theme: document.documentElement.dataset.theme, navCollapsed: document.body.classList.contains('nav-collapsed'),
    bar: r(bar), ctx: r(q('.top-context')), strong: r(strong), strongText: strong?.textContent || null, nameButton: (() => { const n = q('.topbar .top-board-name'); return n ? { tag: n.tagName, text: n.textContent, tooltip: n.dataset.tooltip ?? null, title: n.getAttribute('title'), aria: n.getAttribute('aria-label'), tabbable: n.tabIndex >= 0 && !n.disabled, action: n.dataset.action } : null; })(), strongCut: strong ? strong.scrollWidth > strong.clientWidth + 1 : null, strongEllipsis: strong ? getComputedStyle(strong).textOverflow : null,
    toggle: r(q('.topbar .nav-toggle')), search: r(q('.global-search-button')), actions: r(ba), save: r(save), bell: r(q('.topbar .notification-button')), profile: r(q('.topbar .profile-button')),
    saveText: save?.textContent.trim() || null, actionsBeforeSave: !!ba && ba.nextElementSibling === save, actionsInTopActions: !!ba && ba.parentElement === q('.topbar .top-actions'),
    sets: document.querySelectorAll('.board-actions').length, counts, inBar, visible, itemSizes, dupIds,
    h1s: [...document.querySelectorAll('h1')].map((h) => h.textContent), titleRow: !!q('.title-row, .board-title-input, .board-description, .board-head .board-icon-button'),
    tabs: r(q('.view-tabs')), toolbar: r(q('.board-tools')), list: r(wrap), tableTop: getComputedStyle(document.documentElement).getPropertyValue('--table-top').trim(),
    gapBelow: w ? Math.round(innerHeight - w.bottom) : null, hbar: wrap ? wrap.offsetHeight - wrap.clientHeight - wrap.clientTop * 2 : null, scrollsX: wrap ? wrap.scrollWidth > wrap.clientWidth + 1 : null,
    endActionsInList: !!(wrap && q('.board-end-actions') && wrap.contains(q('.board-end-actions'))),
    rowsVisible: rows.filter((tr) => { const x = tr.getBoundingClientRect(); return x.height > 0 && x.top >= vt - .5 && x.bottom <= vb + .5; }).length,
    pageOverflowY: document.documentElement.scrollHeight - document.documentElement.clientHeight, pageOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth
  };
})()`;

describe("Board header: board actions in the top bar, no title row (real app, headless browser)", { timeout: 900000, skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b, ws;
  const boards = {};
  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken || "" } ${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); return { status: r.status, body: await r.json().catch(() => null) }; })()`);
  const signIn = async (who, name, admin = false) => {
    await b.open(`${base}/api/v1/health`, { width: 1280 });
    await b.evaluate(`fetch("/api/v1/auth/session", { method: "DELETE" }).catch(() => {})`);
    return b.evaluate(`(async () => { const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=${OIDS[who]}&name=${encodeURIComponent(name)}&email=${who}@example.invalid&admin=${admin ? 1 : 0}&nonce=" + encodeURIComponent(start.nonce))).json(); return (await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) })).status; })()`);
  };
  const shot = async (name) => { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); const r = await b.send("Page.captureScreenshot", { format: "png" }); if (r.result?.data) fs.writeFileSync(path.join(SHOTS, `${name.replace(/[^A-Za-z0-9._-]+/g, "-")}.png`), Buffer.from(r.result.data, "base64")); };
  const checker = () => { const failed = []; const check = (ok, msg) => { if (!ok) failed.push(msg); }; check.done = () => assert.deepEqual(failed, [], `failed checks:\n  ${failed.join("\n  ")}`); return check; };
  const measure = () => b.evaluate(MEASURE_JS);
  // Opens the app at a CSS viewport (zoom: the device scale of a browser zoomed in, whose CSS viewport is the window ÷ zoom).
  const openApp = async (width, height, { zoom = 1 } = {}) => {
    await b.open(`${base}/`, { width, height });
    if (zoom !== 1) await b.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: zoom, mobile: false });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000), "app shown");
  };
  const setNav = async (collapsed) => {
    if (await b.evaluate("document.body.classList.contains('nav-collapsed')") === collapsed) return;
    await b.evaluate(`document.querySelector('#sidebar [data-action="collapse-nav"]')?.click()`); await sleep(400);
  };
  const showBoard = async (board, { rows = true } = {}) => {
    await b.evaluate(`(() => { const el = [...document.querySelectorAll('#sidebar .board-nav .tree-item')].find((x) => x.getAttribute('aria-label') === ${JSON.stringify(board.name)}); el?.click(); })()`);
    assert.ok(await b.waitFor(`[...document.querySelectorAll('h1')].some((h) => h.textContent === ${JSON.stringify(board.name)}) && ${rows ? "document.querySelectorAll('tr[data-record-context]').length > 0" : "!!document.querySelector('.board-tools')"} && !document.querySelector('.skeleton-region[aria-busy="true"]')`, 15000), `${board.name} opened`);
    await sleep(350);
  };
  const openBoard = async (board, width, height, { navCollapsed = false, zoom = 1, rows = true } = {}) => {
    await openApp(width, height, { zoom });
    if (width >= 1025) await setNav(navCollapsed);
    await showBoard(board, { rows });
  };
  const overlapX = (a, c) => !!(a && c && a.right > c.left + 0.5 && c.right > a.left + 0.5);
  // The top bar: nothing overlaps, everything inside the window, actions just left of the save status.
  const barChecks = (check, m, where, want) => {
    check(m.sets === 1, `${where}: one set of board actions (${m.sets})`);
    check(Object.values(m.counts).every((n) => n === 1), `${where}: each action exactly once in the app (${JSON.stringify(m.counts)})`);
    check(Object.values(m.inBar).every(Boolean), `${where}: every action is in the top bar (${JSON.stringify(m.inBar)})`);
    check(m.dupIds.length === 0, `${where}: no duplicate IDs (${m.dupIds.join(", ")})`);
    check(m.actionsInTopActions && m.actionsBeforeSave, `${where}: actions sit in .top-actions, immediately before the save status`);
    check(JSON.stringify(m.visible) === JSON.stringify(want), `${where}: visible actions ${JSON.stringify(m.visible)}, expected ${JSON.stringify(want)}`);
    check(m.actions && m.save && m.actions.right <= m.save.left, `${where}: actions end left of the save status (${m.actions?.right} ≤ ${m.save?.left})`);
    check(m.save && m.bell && m.profile && m.save.right <= m.bell.left && m.bell.right <= m.profile.left, `${where}: save status, bell and profile in order, not overlapping`);
    check(m.profile && m.profile.right <= m.inner.width && m.bar && m.bar.right <= m.inner.width, `${where}: the top bar ends inside the window (profile right ${m.profile?.right})`);
    check(!overlapX(m.search, m.actions) && !overlapX(m.ctx, m.search) && !overlapX(m.ctx, m.actions), `${where}: location, search and actions don't overlap (${JSON.stringify({ ctx: m.ctx && [m.ctx.left, m.ctx.right], search: m.search && [m.search.left, m.search.right], actions: m.actions && [m.actions.left, m.actions.right] })})`);
    check(m.actions && m.bar && m.actions.top >= m.bar.top && m.actions.bottom <= m.bar.bottom, `${where}: actions inside the top bar's height`);
    check(m.itemSizes.every((n) => n >= 30), `${where}: the actions keep a usable size (${JSON.stringify(m.itemSizes)} px)`);
    check(m.pageOverflowX <= 0, `${where}: no sideways page scroll (${m.pageOverflowX})`);
  };
  const boardChecks = (check, m, where, board) => {
    check(m.h1s.length === 1 && m.h1s[0] === board.name, `${where}: one h1, the board's name (${JSON.stringify(m.h1s)})`);
    check(!m.titleRow, `${where}: no title row (icon, name field, description)`);
    if (m.strong) {
      // The name is a button whose text (its accessible name) is the full name; the app's tooltip has it when cut short.
      check(m.strongText === board.name && m.nameButton?.text === board.name && m.nameButton?.tooltip === board.name && m.nameButton?.aria === null && m.nameButton?.tabbable && m.nameButton?.action === "board-about", `${where}: the location is a keyboard-reachable button named with the full name (${JSON.stringify(m.nameButton)})`);
      if (m.strongCut) check(m.strongEllipsis === "ellipsis", `${where}: a cut-short name ends with "…" (${m.strongEllipsis})`);
    }
  };
  const viewportChecks = (check, m, where) => {
    check(m.list, `${where}: the list is shown`);
    if (!m.list) return;
    check(m.gapBelow >= 0 && m.gapBelow <= 16, `${where}: the list ends within 16px of the window bottom (${m.gapBelow})`);
    check(m.pageOverflowY <= 0, `${where}: no page scroll (${m.pageOverflowY})`);
    check(m.tableTop === `${m.list.top}px` || Math.abs(parseFloat(m.tableTop) - m.list.top) <= 1, `${where}: --table-top re-measured (${m.tableTop} vs list top ${m.list.top})`);
    check(m.tabs && m.bar && m.tabs.top - m.bar.bottom <= 16, `${where}: the view tabs follow the top bar (gap ${m.tabs && m.bar ? m.tabs.top - m.bar.bottom : "?"}px)`);
    check(!m.scrollsX || m.hbar > 0, `${where}: the sideways scrollbar is the list's own (${m.hbar})`);
    check(m.endActionsInList, `${where}: Add new group sits inside the list`);
  };
  const popoverBox = (sel) => b.evaluate(`(() => { const p = document.querySelector(${JSON.stringify(sel)}); if (!p) return null; const r = p.getBoundingClientRect(); const items = Object.fromEntries([...p.querySelectorAll('button[data-action]')].map((x) => [x.dataset.action + (x.dataset.id ? ':' + x.dataset.id : ''), { shown: x.getClientRects().length > 0, disabled: x.disabled }])); return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), inside: r.left >= 0 && r.top >= 0 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5 && r.width > 0, items }; })()`);
  const closeMenus = async () => { await b.key("Escape"); await sleep(150); await b.evaluate("document.querySelector('#overlay-root')?.children.length && document.querySelector('[data-action=close-overlay]')?.click()"); await sleep(100); };
  const stubClipboard = () => b.evaluate(`(() => { window.__copied = []; Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: (t) => { window.__copied.push(t); return Promise.resolve(); } } }); })()`);
  const favorites = () => b.evaluate(`(() => { for (let i = 0; i < localStorage.length; i += 1) { try { const v = JSON.parse(localStorage.getItem(localStorage.key(i))); if (v && v.boardPrefs) return Object.fromEntries(Object.entries(v.boardPrefs).map(([k, p]) => [k, !!p.favorite])); } catch { /* not ours */ } } return {}; })()`);
  const states = () => b.evaluate(`Object.fromEntries(${JSON.stringify(ACTIONS)}.map((a) => { const el = document.querySelector('.topbar .board-actions [data-action="' + a + '"]'); return [a, el ? (el.disabled ? "disabled" : "enabled") : "absent"]; }))`);

  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port)], { stdio: "ignore" });
    await waitForServer(base, { child: server });
    b = await launch(BROWSER);
    await b.motionPreference("reduce");
    // A viewer and an editor (workspace members) first, so the administrator can add them.
    const ids = {};
    for (const [who, name] of [["vic", "Vic Viewer"], ["eddie", "Eddie Editor"]]) { assert.equal(await signIn(who, name), 201); ids[who] = (await api("GET", "/me")).body.user.id; }
    assert.equal(await signIn("admin", "Ada Admin", true), 201);
    ws = (await api("POST", "/workspaces", { name: "Header" })).body.workspace;
    for (const [who, role] of [["vic", "VIEWER"], ["eddie", "MEMBER"]]) assert.equal((await api("POST", `/workspaces/${ws.id}/members`, { userId: ids[who], role })).status, 201);
    const make = async (key, name, count, groups = [{ name: "North" }, { name: "South" }], description = "") => {
      const made = (await api("POST", `/workspaces/${ws.id}/boards`, { name, columns: COLUMNS, groups, ...(description ? { description } : {}) })).body.board;
      const rec = (i) => ({ values: { serial: `Item ${String(i).padStart(3, "0")}`, state: i % 2 ? "Open" : "Done", ...Object.fromEntries(EXTRA.map((c, k) => [c.key, `v${k}-${i}`])) }, groupId: made.groups[i % made.groups.length].id });
      for (let s = 0; s < count; s += 120) assert.equal((await api("POST", `/boards/${made.id}/records/batch`, { records: Array.from({ length: Math.min(120, count - s) }, (_, k) => rec(s + k)) })).status, 201);
      boards[key] = { id: made.id, publicId: made.publicId, name, description };
    };
    await make("long", LONG, 60, undefined, "Synthetic installs tracked per region.");
    await make("short", "Hdr Short", 4);
    await make("empty", "Hdr Empty", 0);
    await make("synced", "Hdr Synced", 3, undefined, "Synthetic synced board: read here, changed in monday.com.");
    // The synced (read-only) flag is set on this synthetic board's data as the page receives it (as board-viewport-ui does).
    await b.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => { const P = JSON.parse; const mark = (o, d) => { if (!o || typeof o !== "object" || d > 8) return; if (Array.isArray(o)) { o.forEach((x) => mark(x, d + 1)); return; } if (o.name === "Hdr Synced" && Array.isArray(o.columns)) o.source = { provider: "monday", sourceBoardId: "synthetic-h", readOnly: true }; for (const k of Object.keys(o)) mark(o[k], d + 1); }; JSON.parse = function (t, r) { const v = P.call(this, t, r); if (typeof t === "string" && t.includes("Hdr Synced")) mark(v, 0); return v; }; })()` });
  });
  after(async () => { await b?.close(); server?.kill(); });

  test("desktop sizes, sidebar open and hidden, long and short names: one set of actions left of the status, nothing overlaps, list fitted", async () => {
    const check = checker();
    for (const [width, height] of [[1440, 900], [1280, 720], [1100, 800], [1025, 768]]) {
      for (const navCollapsed of [false, true]) {
        for (const key of ["long", "short"]) {
          await openBoard(boards[key], width, height, { navCollapsed });
          const m = await measure(), where = `${width}×${height} ${navCollapsed ? "sidebar hidden" : "sidebar open"} ${key}`;
          check(m.navCollapsed === navCollapsed, `${where}: prerequisite: sidebar state`);
          barChecks(check, m, where, expected(width, !navCollapsed));
          boardChecks(check, m, where, boards[key]);
          viewportChecks(check, m, where);
          check(m.saveText === "Saved · Live", `${where}: the save status is unchanged (${m.saveText})`);
          if (key === "long") check(m.strongCut === true, `${where}: the long name is cut short in the top bar`);
          if (key === "long") await shot(`header-${width}x${height}-${navCollapsed ? "hidden" : "open"}-long`);
        }
      }
    }
    await setNav(false);
    check.done();
  });

  test("browser zoom 125% and 150% of a 1440×900 window (CSS viewport 1152×720 and 960×600)", async () => {
    const check = checker();
    for (const [zoom, width, height] of [[1.25, 1152, 720], [1.5, 960, 600]]) {
      await openBoard(boards.long, width, height, { zoom });
      const m = await measure(), where = `zoom ${zoom * 100}%`;
      barChecks(check, m, where, expected(width, true));
      boardChecks(check, m, where, boards.long);
      if (width >= 1025) viewportChecks(check, m, where);
      await shot(`header-zoom-${zoom * 100}`);
    }
    await b.open(`${base}/`, { width: 1440, height: 900 }); // back to scale 1
    check.done();
  });

  test("phone and tablet: ⋯ (and the star and link on a tablet) stay in the top bar; ⋯ holds the rest and opens inside the window", async () => {
    const check = checker();
    for (const [name, width, height] of [["phone", 390, 844], ["tablet", 800, 700]]) {
      await openBoard(boards.long, width, height);
      const m = await measure();
      barChecks(check, m, name, expected(width, false));
      boardChecks(check, m, name, boards.long);
      check(m.search && m.search.width >= 80, `${name}: the search keeps a usable width (${m.search?.width})`);
      await shot(`header-${name}`);
      await b.evaluate(`document.querySelector('.topbar [data-action="board-menu"]').click()`); await sleep(300);
      const menu = await popoverBox(".board-popover");
      check(menu?.inside, `${name}: the board menu opens inside the window (${JSON.stringify(menu && [menu.left, menu.top, menu.right, menu.bottom])})`);
      for (const item of ["import", "export", `favorite-board:${boards.long.id}`, `copy-board-link:${boards.long.id}`, `rename-board:${boards.long.id}`]) check(menu?.items[item]?.shown, `${name}: the board menu offers ${item} (${JSON.stringify(menu?.items[item])})`);
      check(menu?.items.export?.disabled === false, `${name}: Export records enabled (the board has records)`);
      await shot(`header-${name}-menu`);
      // The moved Import opens the same Import dialog (closed again: nothing is imported).
      await b.evaluate(`document.querySelector('.board-popover [data-action="import"]').click()`);
      check(await b.waitFor("!!document.querySelector('.import-modal')", 3000), `${name}: Import records opens the Import dialog`);
      await closeMenus();
      check(!(await b.evaluate("!!document.querySelector('.import-modal')")), `${name}: the Import dialog closes`);
    }
    check.done();
  });

  test("the board ⋯ menu and the toolbar ⋯ open inside the window at every width; moved items appear only where the header hides them", async () => {
    const check = checker();
    for (const [width, height, navCollapsed] of [[1440, 900, false], [1366, 768, false], [1280, 720, false], [1280, 720, true], [1100, 800, true], [1025, 768, false]]) {
      await openBoard(boards.long, width, height, { navCollapsed });
      const where = `${width}×${height} ${navCollapsed ? "sidebar hidden" : "sidebar open"}`, want = expected(width, !navCollapsed);
      await b.evaluate(`document.querySelector('.topbar [data-action="board-menu"]').click()`); await sleep(300);
      const menu = await popoverBox(".board-popover");
      check(menu?.inside, `${where}: board menu inside the window (${JSON.stringify(menu && [menu.left, menu.top, menu.right, menu.bottom])})`);
      const moved = !want.includes("import");
      check(menu?.items.import?.shown === moved && menu?.items.export?.shown === moved, `${where}: Import/Export in the menu only while the header hides them (moved ${moved}: ${JSON.stringify([menu?.items.import, menu?.items.export])})`);
      check(menu?.items[`rename-board:${boards.long.id}`]?.shown && menu?.items["edit-description"]?.shown && menu?.items[`icon-picker:${boards.long.id}`]?.shown, `${where}: Rename, Edit description and Change icon (the old title row's) are in the menu`);
      await closeMenus();
      await b.evaluate(`document.querySelector('.board-tools [data-action="view-overflow"]').click()`); await sleep(300);
      const tools = await popoverBox(".view-overflow");
      check(tools?.inside, `${where}: toolbar ⋯ inside the window (${JSON.stringify(tools && [tools.left, tools.top, tools.right, tools.bottom])})`);
      await closeMenus();
    }
    check.done();
  });

  test("light and dark: same layout, the link styled like the star, visible keyboard focus", async () => {
    const check = checker();
    for (const theme of ["light", "dark"]) {
      await openBoard(boards.long, 1440, 900);
      if ((await b.evaluate("document.documentElement.dataset.theme")) !== theme) { await b.evaluate(`(() => { const x = document.createElement('button'); x.dataset.action = 'run-command'; x.dataset.command = 'theme'; document.querySelector('#app').appendChild(x); x.click(); x.remove(); })()`); await sleep(400); }
      const m = await measure(), where = theme;
      check(m.theme === theme, `${where}: prerequisite: theme ${m.theme}`);
      barChecks(check, m, where, FULL);
      viewportChecks(check, m, where);
      const colors = await b.evaluate(`(() => { const s = (a) => getComputedStyle(document.querySelector('.topbar .board-actions [data-action="' + a + '"]')); return { star: s('toggle-favorite').color, link: s('copy-board-link').color, more: s('board-menu').color }; })()`);
      check(colors.star === colors.link && colors.link === colors.more, `${where}: icon actions share one colour (${JSON.stringify(colors)})`);
      // Keyboard focus (Tab from the search, as a person would): each action shows the focus indicator.
      await b.evaluate(`document.querySelector('.topbar .global-search-button').focus()`);
      for (const a of ACTIONS) {
        await b.key("Tab");
        const focus = await b.evaluate(`(() => { const el = document.activeElement, s = getComputedStyle(el); return { action: el.dataset.action, visible: el.matches(':focus-visible'), ring: (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0) || s.boxShadow !== 'none' }; })()`);
        check(focus.action === a && focus.visible && focus.ring, `${where}: ${a} shows a focus indicator (${JSON.stringify(focus)})`);
      }
      await b.evaluate("document.activeElement?.blur()");
      await shot(`header-1440-${theme}`);
    }
    if ((await b.evaluate("document.documentElement.dataset.theme")) !== "light") { await b.evaluate(`(() => { const x = document.createElement('button'); x.dataset.action = 'run-command'; x.dataset.command = 'theme'; document.querySelector('#app').appendChild(x); x.click(); x.remove(); })()`); await sleep(300); }
    check.done();
  });

  test("keyboard: Tab from the search reaches star, link, Import, Export, ⋯, then the status, bell and profile, each with visible focus; Enter opens ⋯", async () => {
    const check = checker();
    await openBoard(boards.long, 1440, 900);
    await b.evaluate(`document.querySelector('.topbar .global-search-button').focus()`);
    const order = [];
    for (let i = 0; i < 8; i += 1) {
      await b.key("Tab");
      order.push(await b.evaluate(`(() => { const el = document.activeElement, s = getComputedStyle(el); return { action: el.dataset.action || el.tagName, visible: el.matches(':focus-visible') && ((s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0) || s.boxShadow !== 'none') }; })()`));
    }
    check(JSON.stringify(order.map((o) => o.action)) === JSON.stringify([...ACTIONS, "retry-save", "notifications", "profile-menu"]), `tab order ${JSON.stringify(order.map((o) => o.action))}`);
    for (const o of order.slice(0, 5)) check(o.visible, `${o.action}: visible focus`);
    await b.evaluate(`document.querySelector('.topbar [data-action="board-menu"]').focus()`);
    await b.key("Enter");
    check(await b.waitFor("!!document.querySelector('.board-popover')", 3000), "Enter on ⋯ opens the board menu");
    await closeMenus();
    check.done();
  });

  test("board switching: star, link, Export and ⋯ act on the board that is open", async () => {
    const check = checker();
    await openBoard(boards.long, 1440, 900);
    const before = await favorites();
    check(!before[boards.long.id] && !before[boards.short.id], `prerequisite: neither board is a favourite (${JSON.stringify(before)})`);
    await stubClipboard();
    await b.evaluate(`(() => { window.__downloads = []; HTMLAnchorElement.prototype.click = function () { if (this.download) window.__downloads.push(this.download); }; })()`);
    const act = async (key) => {
      const board = boards[key];
      await showBoard(board);
      const m = await measure();
      check(m.sets === 1 && Object.values(m.counts).every((n) => n === 1), `${key}: one set after switching (${JSON.stringify(m.counts)})`);
      check(await b.evaluate(`document.querySelector('.topbar [data-action="board-menu"]').dataset.id === ${JSON.stringify(board.id)} && document.querySelector('.topbar [data-action="copy-board-link"]').dataset.id === ${JSON.stringify(board.id)}`), `${key}: link and ⋯ carry this board's ID`);
      await b.evaluate(`document.querySelector('.topbar [data-action="copy-board-link"]').click()`);
      check(await b.waitFor(`window.__copied.at(-1) === ${JSON.stringify(`${base}/boards/${board.publicId}`)}`, 3000), `${key}: the link copied is this board's (${await b.evaluate("window.__copied.at(-1)")})`);
      await b.evaluate(`document.querySelector('.topbar [data-action="board-menu"]').click()`); await sleep(250);
      check(await b.evaluate(`!!document.querySelector('.board-popover [data-action="rename-board"][data-id=${JSON.stringify(board.id)}]')`), `${key}: ⋯ is this board's menu`);
      await closeMenus();
      await b.evaluate(`document.querySelector('.topbar [data-action="export"]').click()`);
      check(await b.waitFor(`window.__downloads.length > 0 && document.querySelector("#toast-region")?.textContent.includes("Board exported")`, 3000), `${key}: Export exports this board`);
      const file = await b.evaluate("window.__downloads.at(-1)");
      check(/\.csv$/i.test(file || "") && (file || "").toLowerCase().includes(key === "long" ? "machine" : "short"), `${key}: the CSV is this board's (${file})`);
      await b.evaluate(`document.querySelector('.topbar [data-action="toggle-favorite"]').click()`); await sleep(400);
      check(await b.evaluate(`document.querySelector('.topbar [data-action="toggle-favorite"]').classList.contains('active')`), `${key}: the star shows this board as a favourite`);
    };
    await act("long");
    let fav = await favorites();
    check(fav[boards.long.id] === true && !fav[boards.short.id], `after starring the long board: only it is a favourite (${JSON.stringify(fav)})`);
    await act("short");
    fav = await favorites();
    check(fav[boards.long.id] === true && fav[boards.short.id] === true, `after switching and starring the short board: both (${JSON.stringify(fav)})`);
    // Un-star both again (synthetic per-browser preference only).
    for (const key of ["short", "long"]) { await showBoard(boards[key]); await b.evaluate(`document.querySelector('.topbar [data-action="toggle-favorite"]').click()`); await sleep(300); }
    fav = await favorites();
    check(!fav[boards.long.id] && !fav[boards.short.id], `un-starred again (${JSON.stringify(fav)})`);
    check.done();
  });

  test("Home, My work and Settings: no board actions; back on a board, exactly one set", async () => {
    const check = checker();
    await openBoard(boards.short, 1440, 900);
    const none = async (where) => {
      const m = await measure();
      check(m.sets === 0 && Object.values(m.counts).every((n) => n === 0), `${where}: no board actions (${JSON.stringify(m.counts)})`);
      check(!m.nameButton, `${where}: the location has no board name button`);
      check(m.dupIds.length === 0, `${where}: no duplicate IDs (${m.dupIds.join(", ")})`);
      check(m.saveText === "Saved · Live" && m.bell && m.profile, `${where}: status, bell and profile unchanged`);
    };
    await b.evaluate(`document.querySelector('#sidebar [data-action="nav"][data-screen="home"]').click()`);
    check(await b.waitFor("!document.querySelector('.board-tools') && document.querySelector('.top-context strong')?.textContent === 'Home'", 5000), "Home shown");
    await none("Home");
    await b.evaluate(`document.querySelector('#sidebar [data-action="settings"]')?.click()`); await sleep(400);
    check(await b.waitFor("!!document.querySelector('#overlay-root .settings-window')", 3000), "Settings opened on Home");
    await none("Settings over Home");
    await closeMenus();
    await b.evaluate(`document.querySelector('#sidebar [data-action="nav"][data-screen="mywork"]').click()`);
    check(await b.waitFor("document.querySelector('.top-context strong')?.textContent === 'My work'", 5000), "My work shown");
    await none("My work");
    await showBoard(boards.short);
    let m = await measure();
    check(m.sets === 1 && Object.values(m.counts).every((n) => n === 1), `back on the board: one set (${JSON.stringify(m.counts)})`);
    await b.evaluate(`document.querySelector('#sidebar [data-action="settings"]')?.click()`); await sleep(400);
    check(await b.waitFor("!!document.querySelector('#overlay-root .settings-window')", 3000), "Settings opened on the board");
    m = await measure();
    check(m.sets === 1 && Object.values(m.counts).every((n) => n === 1) && m.dupIds.length === 0, `Settings over the board: still one set, no duplicate IDs (${JSON.stringify(m.counts)}; ${m.dupIds.join(", ")})`);
    await closeMenus();
    check.done();
  });

  // About this board: read-only details for every reader; the full name for keyboard and screen-reader users.
  const about = () => b.evaluate(`(() => { const d = document.querySelector('#overlay-root .board-about'); if (!d) return null; const r = d.getBoundingClientRect(); return { title: d.querySelector('h2')?.textContent.trim(), labelled: d.getAttribute('aria-labelledby') === d.querySelector('h2')?.id, role: d.getAttribute('role'), description: d.querySelector('.board-about-description')?.textContent, empty: !!d.querySelector('.board-about-description.is-empty'), editControls: d.querySelectorAll('input, textarea, select, [contenteditable="true"], [data-action="edit-description"], [data-action="description-form"], form').length, inside: r.left >= 0 && r.top >= 0 && r.right <= innerWidth + .5 && r.bottom <= innerHeight + .5 }; })()`);
  const openAboutFromMenu = async () => { await b.evaluate(`document.querySelector('.topbar [data-action="board-menu"]').click()`); await sleep(250); await b.evaluate(`document.querySelector('.board-popover [data-action="board-about"]').click()`); await sleep(300); return about(); };
  const shiftTab = async () => { for (const type of ["rawKeyDown", "keyUp"]) await b.send("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9, modifiers: 8 }); await sleep(120); };
  // The accessibility tree's view of a node (Chrome's computed role and name).
  const axOf = async (selector) => {
    const doc = await b.send("DOM.getDocument", { depth: 0 }), found = await b.send("DOM.querySelector", { nodeId: doc.result.root.nodeId, selector });
    if (!found.result?.nodeId) return null;
    const ax = await b.send("Accessibility.getPartialAXTree", { nodeId: found.result.nodeId, fetchRelatives: false });
    const node = (ax.result?.nodes || []).find((n) => !n.ignored) || ax.result?.nodes?.[0];
    return node ? { role: node.role?.value, name: node.name?.value, ignored: !!node.ignored } : null;
  };

  test("the full long name: keyboard-reachable, named in the accessibility tree, cut short visibly, and shown whole in About", async () => {
    const check = checker();
    for (const [width, height] of [[1280, 720], [1025, 768]]) {
      await openBoard(boards.long, width, height);
      const m = await measure(), where = `${width}×${height}`;
      check(m.strongCut === true, `${where}: prerequisite: the name is cut short on screen`);
      const ax = await axOf(".topbar .top-board-name");
      check(ax && !ax.ignored && ax.role === "button" && ax.name === LONG, `${where}: accessibility tree: a button named with the full name (${JSON.stringify(ax)})`);
      const h1 = await axOf(".board-head h1");
      check(h1 && h1.role === "heading" && h1.name === LONG, `${where}: accessibility tree: the h1 has the full name (${JSON.stringify(h1)})`);
      // Keyboard: Shift+Tab from the search reaches the name, with a visible focus ring; Enter opens About with the full name.
      await b.evaluate(`document.querySelector('.topbar .global-search-button').focus()`);
      await shiftTab();
      const f = await b.evaluate(`(() => { const el = document.activeElement, s = getComputedStyle(el), r = el.getBoundingClientRect(), bar = document.querySelector('.topbar').getBoundingClientRect(); return { cls: el.className, visible: el.matches(':focus-visible'), ring: s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0, inBar: r.top >= bar.top && r.bottom <= bar.bottom }; })()`);
      check(f.cls === "top-board-name" && f.visible && f.ring && f.inBar, `${where}: Shift+Tab from the search focuses the name with a visible ring (${JSON.stringify(f)})`);
      await b.key("Enter"); await sleep(300);
      const a = await about();
      check(a?.title === LONG && a.labelled && a.role === "dialog" && a.inside, `${where}: Enter opens About with the whole name (${JSON.stringify(a)})`);
      await shot(`header-about-${width}`);
      await b.key("Escape"); await sleep(250);
      check(!(await about()), `${where}: Escape closes About`);
    }
    check.done();
  });

  test("About this board: readers read the description (also on a synced board) with no edit control; editing stays as before", async () => {
    const check = checker();
    // A synced (read-only) board: About shows the description; ⋯ → Edit description still refuses, as at 223e3b7.
    await openBoard(boards.synced, 1440, 900);
    let a = await openAboutFromMenu();
    check(a?.title === "Hdr Synced" && a.description === boards.synced.description && a.editControls === 0, `synced: About shows the description, no edit control (${JSON.stringify(a)})`);
    await closeMenus();
    await b.evaluate(`document.querySelector('.topbar [data-action="board-menu"]').click()`); await sleep(250);
    await b.evaluate(`document.querySelector('.board-popover [data-action="edit-description"]').click()`); await sleep(400);
    check(await b.evaluate(`!document.querySelector('form[data-action="description-form"]') && (document.querySelector('#toast-region')?.textContent || '').includes('read-only')`), "synced: Edit description still answers read-only");
    await closeMenus();
    // No description: a neutral empty state.
    await showBoard(boards.short);
    a = await openAboutFromMenu();
    check(a?.empty && a.description === "No description yet." && a.editControls === 0, `no description: neutral empty state (${JSON.stringify(a)})`);
    await closeMenus();
    // A workspace VIEWER reads it (top-bar name → About), without edit controls there.
    assert.equal(await signIn("vic", "Vic Viewer"), 201);
    await openBoard(boards.long, 1440, 900);
    await b.evaluate(`document.querySelector('.topbar .top-board-name').click()`); await sleep(300);
    a = await about();
    check(a?.title === LONG && a.description === boards.long.description && a.editControls === 0, `viewer: About shows name and description, no edit control (${JSON.stringify(a)})`);
    await closeMenus();
    await openBoard(boards.synced, 1440, 900);
    a = await openAboutFromMenu();
    check(a?.description === boards.synced.description && a.editControls === 0, `viewer on the synced board: reads the description (${JSON.stringify(a)})`);
    await closeMenus();
    // An editor (workspace MEMBER) still edits it from ⋯ → Edit description; About shows the new text.
    assert.equal(await signIn("eddie", "Eddie Editor"), 201);
    await openBoard(boards.short, 1440, 900);
    await b.evaluate(`document.querySelector('.topbar [data-action="board-menu"]').click()`); await sleep(250);
    await b.evaluate(`document.querySelector('.board-popover [data-action="edit-description"]').click()`);
    check(await b.waitFor(`!!document.querySelector('form[data-action="description-form"] textarea[name="description"]')`, 3000), "editor: Edit description opens its form");
    await b.evaluate(`(() => { const t = document.querySelector('form[data-action="description-form"] textarea[name="description"]'); t.value = "Synthetic short board notes."; t.form.requestSubmit(); })()`);
    check(await b.waitFor(`fetch("/api/v1/boards/${boards.short.id}").then((r) => r.json()).then((x) => x.board.description === "Synthetic short board notes.")`, 6000), "editor: the description is saved");
    await closeMenus();
    a = await openAboutFromMenu();
    check(a?.description === "Synthetic short board notes." && !a.empty, `editor: About shows the edited description (${JSON.stringify(a)})`);
    await closeMenus();
    assert.equal(await signIn("admin", "Ada Admin", true), 201);
    check.done();
  });

  test("permissions: enabled/disabled states as at 223e3b7 for administrator, editor and viewer; an empty board can't export; a synced board refuses Import", async () => {
    const check = checker();
    // 223e3b7: every action enabled, except Export while the board has no records; a synced board still shows Import, which
    // answers that the board is read-only. The same for every role (the server enforces the rest).
    const WANT = { "toggle-favorite": "enabled", "copy-board-link": "enabled", import: "enabled", export: "enabled", "board-menu": "enabled" };
    await openBoard(boards.long, 1440, 900);
    check(JSON.stringify(await states()) === JSON.stringify(WANT), `administrator, records: ${JSON.stringify(await states())}`);
    await showBoard(boards.empty, { rows: false });
    check(JSON.stringify(await states()) === JSON.stringify({ ...WANT, export: "disabled" }), `administrator, empty board: ${JSON.stringify(await states())}`);
    await showBoard(boards.synced);
    check(JSON.stringify(await states()) === JSON.stringify(WANT), `administrator, synced board: ${JSON.stringify(await states())}`);
    await b.evaluate(`document.querySelector('.topbar [data-action="import"]').click()`); await sleep(400);
    check(await b.evaluate(`!document.querySelector('.import-modal') && (document.querySelector('#toast-region')?.textContent || '').includes('read-only')`), "synced board: Import answers read-only, no Import dialog");
    await b.evaluate(`document.querySelector('.topbar [data-action="board-menu"]').click()`); await sleep(250);
    check(await b.evaluate(`!document.querySelector('.board-popover [data-action="icon-picker"]')`), "synced board: no Change icon (as before: its icon was static)");
    await closeMenus();
    for (const [who, name] of [["eddie", "Eddie Editor"], ["vic", "Vic Viewer"]]) {
      assert.equal(await signIn(who, name), 201);
      await openBoard(boards.long, 1440, 900);
      const m = await measure();
      barChecks(check, m, who, FULL);
      check(JSON.stringify(await states()) === JSON.stringify(WANT), `${who}, records: ${JSON.stringify(await states())}`);
      await showBoard(boards.empty, { rows: false });
      check(JSON.stringify(await states()) === JSON.stringify({ ...WANT, export: "disabled" }), `${who}, empty board: ${JSON.stringify(await states())}`);
    }
    assert.equal(await signIn("admin", "Ada Admin", true), 201);
    check.done();
  });
});
