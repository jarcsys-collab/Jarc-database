// Board viewport and the end-of-groups action, in the REAL app (headless browser, fake MongoDB), measured, not read from class
// names. The record list (.board-view-region .table-wrap) fills the window below the compact board top on desktop sizes,
// with its horizontal scrollbar at its bottom edge, also when every group is collapsed; the page itself doesn't scroll. "Add
// new group" is no longer a permanent footer below the list: it sits inside the list after the final group (.board-end-actions),
// so on a long board it appears only at the end, on a short, empty or collapsed board it shows at once, and on a board loaded in
// pages it never appears before the true end. Headings and cells stay aligned when scrolled sideways; the action is reachable by
// keyboard and opens the existing New group form; a read-only (synced) board has no such action.
// Measure mode: JARC_VIEWPORT_MEASURE_OUT=<file.json> records the board's geometry per scenario and viewport (header, title row,
// tabs, toolbar, list, gap below the list, horizontal scrollbar, page overflow, fully visible rows, the action's place).
// Screenshots: JARC_TEST_SHOTS_DIR. Each test gathers all of its checks and fails once, listing every check that failed.
// Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");

const BROWSER = findBrowser();
const SHOTS = process.env.JARC_TEST_SHOTS_DIR || "";
const OUT = process.env.JARC_VIEWPORT_MEASURE_OUT || "";
const ADMIN = "0d0d0d0d-0000-4000-8000-0000000000e2";
const EXTRA = Array.from({ length: 12 }, (_, i) => ({ key: `c${i}`, label: `Column ${i}`, type: "text" }));
const COLUMNS = [{ key: "serial", label: "Name", type: "text", required: true }, { key: "state", label: "Status", type: "status", options: ["Open", "Done"] }, ...EXTRA];
const GROUPS = [{ name: "North" }, { name: "South" }, { name: "West" }];
const GAP_MAX = 16; // px between the list's bottom edge and the window's bottom edge on desktop sizes
// The desktop layout starts at 1025px (ui-foundation.css, kept deliberately): 1024×768 keeps the narrow layout's page
// scrolling, so it is checked with the narrow expectations (as board-scroll-ui checks its narrow layouts), not the desktop rules.
const DESKTOP = [[1440, 900], [1280, 720]];
const NARROW = [["1024×768 compact (below the 1025px desktop layout)", 1024, 768, "compact1024"], ["phone", 390, 844, "phone"], ["200% zoom of a 1280×720 laptop", 640, 360, "zoom200"]];
const LIST = ".board-view-region .table-wrap", ADD = '.add-group-button[data-action="group-new"]';

// Everything measured in the page at once (one round trip). Rects are in CSS px relative to the window.
const MEASURE_JS = `(() => {
  const q = (s) => document.querySelector(s), r = (el) => { if (!el) return null; const x = el.getBoundingClientRect(); return { top: Math.round(x.top), bottom: Math.round(x.bottom), left: Math.round(x.left), right: Math.round(x.right), height: Math.round(x.height) }; };
  const wrap = q(${JSON.stringify(LIST)}), btn = q(${JSON.stringify(ADD)}), end = q('.board-end-actions'), head = q('.board-view-region thead');
  const w = wrap?.getBoundingClientRect(), view = w && { top: Math.max(w.top + wrap.clientTop, head ? head.getBoundingClientRect().bottom : 0), bottom: Math.min(w.top + wrap.clientTop + wrap.clientHeight, innerHeight), left: w.left + wrap.clientLeft, right: Math.min(w.left + wrap.clientLeft + wrap.clientWidth, innerWidth) };
  const inView = (el) => { if (!el || !view) return false; const x = el.getBoundingClientRect(); return x.height > 0 && x.top >= view.top - 1 && x.bottom <= view.bottom + 1 && x.left >= view.left - 1 && x.right <= view.right + 1; };
  const inWindow = (el) => { if (!el) return false; const x = el.getBoundingClientRect(); return x.height > 0 && x.top >= 0 && x.bottom <= innerHeight + 1 && x.left >= 0 && x.right <= innerWidth + 1; };
  const rows = [...document.querySelectorAll('tr[data-record-context]')];
  const bodies = [...document.querySelectorAll('.board-view-region tbody:not(.board-end-actions-body)')], lastBody = bodies.at(-1) || null;
  const loaders = [...document.querySelectorAll('.board-view-region tr.rows-loading, .board-view-region tr.row-reserved')];
  const follows = (a, b) => !!(a && b && (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING));
  const hbar = wrap ? wrap.offsetHeight - wrap.clientHeight - wrap.clientTop * 2 : null;
  return {
    inner: { width: innerWidth, height: innerHeight }, theme: document.documentElement.dataset.theme || null, navCollapsed: document.body.classList.contains('nav-collapsed'),
    headerBottom: r(q('.topbar'))?.bottom ?? null, titleRowTop: r(q('.board-head .title-row'))?.top ?? null,
    tabs: r(q('.view-tabs')), toolbar: r(q('.board-tools')),
    list: wrap ? { ...r(wrap), gapBelow: Math.round(innerHeight - w.bottom), scrollTop: Math.round(wrap.scrollTop), scrollLeft: Math.round(wrap.scrollLeft), maxScrollTop: wrap.scrollHeight - wrap.clientHeight, maxScrollLeft: wrap.scrollWidth - wrap.clientWidth, scrollsY: wrap.scrollHeight > wrap.clientHeight + 1, scrollsX: wrap.scrollWidth > wrap.clientWidth + 1, hbar, hbarBottom: Math.round(w.bottom - wrap.clientTop) } : null,
    pageOverflowY: document.documentElement.scrollHeight - document.documentElement.clientHeight, pageOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth, scrollY: Math.round(scrollY),
    rows: rows.length, fullyVisibleRows: view ? rows.filter((tr) => { const x = tr.getBoundingClientRect(); return x.height > 0 && x.top >= view.top - 0.5 && x.bottom <= view.bottom + 0.5; }).length : 0,
    loaders: loaders.length, groups: bodies.length,
    add: btn ? { rect: r(btn), insideList: !!wrap?.contains(btn), inEndActions: !!btn.closest('.board-end-actions'), visibleInList: inView(btn), visibleInWindow: inWindow(btn) } : null,
    endActions: end ? { insideList: !!wrap?.contains(end), afterLastGroup: follows(lastBody, end) && !(lastBody && lastBody.contains(end)), afterLoaders: loaders.every((l) => follows(l, end)) } : null,
    footersOutsideList: [...document.querySelectorAll('.group-footer')].filter((f) => !wrap?.contains(f)).length
  };
})()`;

describe("Board viewport and end-of-groups action (real app, headless browser)", { timeout: 600000, skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b;
  const records = [];
  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken } ${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); return { status: r.status, body: await r.json() }; })()`);
  const shot = async (name) => { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); const r = await b.send("Page.captureScreenshot", { format: "png" }); if (r.result?.data) fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(r.result.data, "base64")); };
  // Measures, keeps the result for the measure file and takes the matching screenshot.
  const measure = async (scenario, state) => {
    const m = await b.evaluate(MEASURE_JS);
    const name = `${scenario}-${m.inner.width}x${m.inner.height}-${state}`.replace(/[^A-Za-z0-9._-]+/g, "-");
    records.push({ scenario, state, ...m });
    if (OUT) { fs.mkdirSync(path.dirname(OUT), { recursive: true }); fs.writeFileSync(OUT, JSON.stringify({ measuredAt: new Date().toISOString(), records }, null, 2)); }
    await shot(name);
    return m;
  };
  // Soft checks: every check of a test runs (and every measurement is taken); the test then fails once, listing the failures.
  const checker = () => { const failed = []; const check = (ok, msg) => { if (!ok) failed.push(msg); }; check.done = () => assert.deepEqual(failed, [], `failed checks:\n  ${failed.join("\n  ")}`); return check; };
  const desktopChecks = (check, m, where) => {
    check(m.list, `${where}: the list is shown`);
    if (!m.list) return;
    check(m.list.gapBelow >= 0 && m.list.gapBelow <= GAP_MAX, `${where}: the list ends within ${GAP_MAX}px of the window bottom (gap ${m.list.gapBelow}px)`);
    check(m.pageOverflowY <= 0 && m.scrollY === 0, `${where}: no page scroll (overflow ${m.pageOverflowY}px, scrollY ${m.scrollY})`);
    check(m.pageOverflowX <= 0, `${where}: no sideways page scroll (${m.pageOverflowX}px)`);
    check(m.footersOutsideList === 0, `${where}: no group footer outside the list (${m.footersOutsideList})`);
  };
  const structureChecks = (check, m, where) => {
    check(m.add?.insideList && m.add?.inEndActions, `${where}: Add new group is inside the list in .board-end-actions (${JSON.stringify(m.add && { insideList: m.add.insideList, inEndActions: m.add.inEndActions })})`);
    check(m.endActions?.afterLastGroup && m.endActions?.afterLoaders, `${where}: .board-end-actions comes after the last group and its loading rows (${JSON.stringify(m.endActions)})`);
  };
  const scrollList = (top, left = null) => b.evaluate(`(() => { const w = document.querySelector(${JSON.stringify(LIST)}); if (!w) return; w.scrollTop = ${top === "end" ? "w.scrollHeight" : top === "middle" ? "(w.scrollHeight - w.clientHeight) / 2" : Number(top)}; ${left === null ? "" : `w.scrollLeft = ${left === "end" ? "w.scrollWidth" : Number(left)};`} })()`);
  // A virtualized list draws the rows near the new position after a scroll: repeat until the end stays the end.
  const toEnd = async (left = null) => { for (let i = 0; i < 6; i += 1) { await scrollList("end", left); await sleep(250); } };
  const openBoard = async (name, width, height, { paged = false, rows = true } = {}) => {
    await b.open(`${base}/`, { width, height });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000), "app shown");
    if (paged) await b.evaluate("ResourceApiAdapter.FULL_LOAD_LIMIT = 100; ResourceApiAdapter.PAGE_SIZE = 100");
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes(${JSON.stringify(name)}))?.click()`);
    assert.ok(await b.waitFor(rows ? "document.querySelectorAll('tr[data-record-context]').length > 2" : "!!document.querySelector('.board-tools')", 15000), `${name} opened`);
    await sleep(500);
  };
  // Collapses exactly the named groups (the others expanded); the state is saved per board, so every scenario sets it.
  const setCollapsed = async (names) => {
    for (let i = 0; i < 8; i += 1) {
      const toggled = await b.evaluate(`(() => { const want = new Set(${JSON.stringify(names)}); const t = [...document.querySelectorAll('.board-view-region button.group-toggle[data-action="group-toggle"]')].find((x) => want.has(x.dataset.group) === (x.getAttribute('aria-expanded') === 'true')); if (!t) return false; t.click(); return true; })()`);
      if (!toggled) return; await sleep(300);
    }
  };
  const runCommand = (command) => b.evaluate(`(() => { const x = document.createElement('button'); x.dataset.action = 'run-command'; x.dataset.command = ${JSON.stringify(command)}; document.querySelector('#app').appendChild(x); x.click(); x.remove(); })()`);
  const alignment = (key) => b.evaluate(`(() => { const th = document.querySelector('.board-view-region thead th[data-column-key="${key}"]'), td = [...document.querySelectorAll('tr[data-record-context] td[data-key="${key}"], tr[data-record-context] td[data-column-key="${key}"]')].find((x) => x.getBoundingClientRect().height > 0); return th && td ? Math.abs(th.getBoundingClientRect().left - td.getBoundingClientRect().left) : -1; })()`);

  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port)], { stdio: "ignore" });
    await waitForServer(base, { child: server });
    b = await launch(BROWSER);
    await b.open(`${base}/api/v1/health`, { width: 1280 });
    await b.evaluate(`(async () => { const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=${ADMIN}&name=vera&email=vera@example.invalid&admin=1&nonce=" + start.nonce)).json(); await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) }); })()`);
    const ws = (await api("POST", "/workspaces", { name: "Viewport" })).body.workspace;
    const board = async (name, groups, count) => {
      const made = (await api("POST", `/workspaces/${ws.id}/boards`, { name, columns: COLUMNS, groups })).body.board;
      const rec = (i) => ({ values: { serial: `Item ${String(i).padStart(3, "0")}`, state: i % 2 ? "Open" : "Done", ...Object.fromEntries(EXTRA.map((c, k) => [c.key, `v${k}-${i}`])) }, groupId: made.groups[i % made.groups.length].id });
      for (let s = 0; s < count; s += 120) assert.equal((await api("POST", `/boards/${made.id}/records/batch`, { records: Array.from({ length: Math.min(120, count - s) }, (_, k) => rec(s + k)) })).status, 201);
      return made;
    };
    await board("VP Long", GROUPS, 360);     // ≥ AppView.VIRTUAL_ROWS (100): virtualized
    await board("VP Paged", GROUPS, 360);    // opened once with FULL_LOAD_LIMIT/PAGE_SIZE 100: loaded in pages
    await board("VP Short", [{ name: "Only" }], 3); // fits in the list at 720px, so "visible without scrolling" is fair
    await board("VP Empty", [{ name: "Only" }], 0);
    await board("VP Keys", GROUPS.slice(0, 2), 4);
    await board("VP Readonly", GROUPS.slice(0, 2), 4);
    // Far wider than two list widths: 40 extra columns.
    const wide = (await api("POST", `/workspaces/${ws.id}/boards`, { name: "VP Wide", columns: [COLUMNS[0], ...Array.from({ length: 40 }, (_, i) => ({ key: `w${i}`, label: `Wide ${i}`, type: "text" }))], groups: GROUPS.slice(0, 2) })).body.board;
    assert.equal((await api("POST", `/boards/${wide.id}/records/batch`, { records: Array.from({ length: 30 }, (_, i) => ({ values: { serial: `Wide item ${i}`, w0: `a${i}`, w39: `z${i}` }, groupId: wide.groups[i % 2].id })) })).status, 201);
  });
  after(async () => { await b?.close(); server?.kill(); });

  // First, while this browser has never opened it (no saved copy): a board loaded in pages.
  test("paged board: the action never shows before the true end, and is reachable there", async () => {
    const check = checker();
    await openBoard("VP Paged", 1280, 720, { paged: true });
    assert.match(await b.evaluate("document.querySelector('.records-indicator')?.textContent || ''"), /360\s*records/, "prerequisite: the board is loaded in pages");
    const top = await measure("paged", "top");
    check(top.loaders > 0, `prerequisite: loading/reserved rows exist before the end (${top.loaders})`);
    check(!top.add?.visibleInList && !top.add?.visibleInWindow, "paged, top: Add new group not visible before the end");
    structureChecks(check, top, "paged, top");
    let premature = 0, steps = 0;
    for (; steps < 40; steps += 1) {
      await scrollList("end"); await sleep(200);
      const s = await b.evaluate(MEASURE_JS);
      if (s.loaders > 0 && s.add?.visibleInList && !s.endActions?.afterLoaders) premature += 1;
      if (s.loaders > 0 && s.endActions && !s.endActions.afterLoaders) premature += 1;
      if (!s.loaders && s.rows > 0 && s.list?.scrollTop >= s.list.maxScrollTop - 1) break;
    }
    check(premature === 0, `paged: the action never sat before loading/reserved rows while loading (${premature} times)`);
    await toEnd();
    const end = await measure("paged", "end");
    check(end.loaders === 0, `paged: everything loaded at the end (${end.loaders} loading rows after ${steps} steps)`);
    check(end.add?.visibleInList, "paged, end: Add new group is visible inside the list at the true end");
    structureChecks(check, end, "paged, end");
    check.done();
  });

  for (const [width, height] of DESKTOP) {
    test(`${width}×${height}: long board top/middle/end, sideways extremes, all collapsed and mixed`, async () => {
      const check = checker(), at = `${width}×${height}`;
      await openBoard("VP Long", width, height);
      await setCollapsed([]); await scrollList(0, 0); await sleep(200);
      const top = await measure("long", "top");
      desktopChecks(check, top, `${at} long top`); structureChecks(check, top, `${at} long top`);
      check(top.list?.scrollsY, `${at}: the long board's list scrolls`);
      check(!top.add?.visibleInList && !top.add?.visibleInWindow, `${at} long top: Add new group not visible at scroll top`);
      await scrollList("middle"); await sleep(400);
      const mid = await measure("long", "middle");
      desktopChecks(check, mid, `${at} long middle`);
      check(!mid.add?.visibleInList && !mid.add?.visibleInWindow, `${at} long middle: Add new group not visible yet`);
      for (const k of ["titleRowTop", "headerBottom"]) check(mid[k] === top[k], `${at}: ${k} stayed (${top[k]} → ${mid[k]})`);
      await toEnd();
      const end = await measure("long", "end");
      desktopChecks(check, end, `${at} long end`); structureChecks(check, end, `${at} long end`);
      check(end.add?.visibleInList, `${at} long end: Add new group visible inside the list at the end`);
      // Sideways extremes: headings over their cells; the action stays reachable when scrolled fully right.
      await scrollList(0, 0); await sleep(250);
      const left = await alignment("c0"); await measure("long", "left");
      check(left >= 0 && left <= 1, `${at}: heading over its cells at the left extreme (off by ${left})`);
      await scrollList(0, "end"); await sleep(250);
      const right = await alignment("c11"); const r = await measure("long", "right");
      check(r.list?.scrollsX, `${at}: the wide board scrolls sideways (prerequisite)`);
      check(right >= 0 && right <= 1, `${at}: heading over its cells at the right extreme (off by ${right})`);
      await toEnd("end");
      const re = await measure("long", "end-right");
      check(re.add?.insideList && re.add?.visibleInList, `${at}: Add new group reachable inside the list when scrolled fully right (${JSON.stringify(re.add)})`);
      // Every group collapsed: the list keeps the window's height and the action shows at once.
      await scrollList(0, 0); await setCollapsed(GROUPS.map((g) => g.name)); await sleep(300);
      const col = await measure("collapsed", "all");
      desktopChecks(check, col, `${at} all collapsed`); structureChecks(check, col, `${at} all collapsed`);
      check(col.add?.visibleInList, `${at} all collapsed: Add new group visible without scrolling`);
      // Mixed: the first two collapsed, the last expanded (long): the action comes back only at the end.
      await setCollapsed(["North", "South"]); await scrollList(0); await sleep(300);
      const mix = await measure("mixed", "top");
      desktopChecks(check, mix, `${at} mixed`); structureChecks(check, mix, `${at} mixed`);
      check(!mix.add?.visibleInList && !mix.add?.visibleInWindow, `${at} mixed top: Add new group not visible before the end`);
      await toEnd(); const mixEnd = await measure("mixed", "end");
      check(mixEnd.add?.visibleInList, `${at} mixed end: Add new group visible at the end`);
      await setCollapsed([]);
      check.done();
    });
  }

  for (const [width, height] of DESKTOP.slice(0, 2)) {
    test(`${width}×${height}: short and empty boards show the action at once; the list still fills the window`, async () => {
      const check = checker();
      for (const [name, opts] of [["VP Short", {}], ["VP Empty", { rows: false }]]) {
        await openBoard(name, width, height, opts);
        const m = await measure(name === "VP Short" ? "short" : "empty", "top");
        desktopChecks(check, m, `${width}×${height} ${name}`); structureChecks(check, m, `${width}×${height} ${name}`);
        check(m.add?.visibleInList, `${width}×${height} ${name}: Add new group visible without scrolling`);
      }
      check.done();
    });
  }

  // A board more than twice as wide as the list, scrolled fully right at the end: the action is still in view in the list.
  test("wide board: at the end and scrolled fully right, Add new group stays in view", async () => {
    const check = checker();
    for (const [width, height] of DESKTOP.slice(0, 2)) {
      const at = `${width}×${height} wide`;
      await openBoard("VP Wide", width, height); await setCollapsed([]);
      await toEnd("end");
      const m = await measure("wide", "right-end");
      desktopChecks(check, m, at); structureChecks(check, m, at);
      const listWidth = m.list ? m.list.right - m.list.left : 0;
      check(m.list && m.list.maxScrollLeft > 2 * listWidth, `${at}: prerequisite: sideways overflow is more than twice the list's width (${m.list?.maxScrollLeft} vs ${listWidth})`);
      check(m.list && m.list.scrollLeft >= m.list.maxScrollLeft - 1 && m.list.scrollTop >= m.list.maxScrollTop - 1, `${at}: scrolled to the bottom-right corner (${JSON.stringify(m.list && [m.list.scrollLeft, m.list.maxScrollLeft, m.list.scrollTop, m.list.maxScrollTop])})`);
      check(m.add?.visibleInList, `${at}: Add new group is visible inside the list (${JSON.stringify(m.add?.rect)})`);
    }
    check.done();
  });

  test("window resize and sidebar collapse/expand keep the list fitted", async () => {
    const check = checker();
    await openBoard("VP Long", 1440, 900); await setCollapsed([]);
    desktopChecks(check, await measure("resize", "1440"), "1440 before resize");
    await b.viewport({ width: 1280, height: 720 }); await sleep(600);
    desktopChecks(check, await measure("resize", "to-1280"), "resized to 1280×720");
    await b.viewport({ width: 1440, height: 900 }); await sleep(600);
    const back = await measure("resize", "back-1440");
    desktopChecks(check, back, "resized back to 1440×900");
    await b.evaluate(`document.querySelector('#sidebar [data-action="collapse-nav"]')?.click()`); await sleep(600);
    const narrow = await measure("sidebar", "collapsed");
    check(narrow.navCollapsed, "prerequisite: the sidebar collapsed");
    check(narrow.list && back.list && narrow.list.left < back.list.left, `the list widened with the sidebar collapsed (${back.list?.left} → ${narrow.list?.left})`);
    desktopChecks(check, narrow, "sidebar collapsed");
    await b.evaluate(`document.querySelector('#sidebar [data-action="collapse-nav"]')?.click()`); await sleep(600);
    const wide = await measure("sidebar", "expanded");
    check(!wide.navCollapsed, "the sidebar expanded again");
    desktopChecks(check, wide, "sidebar expanded");
    check.done();
  });

  test("dark theme: same fitted list and end action", async () => {
    const check = checker();
    await openBoard("VP Long", 1440, 900);
    await runCommand("theme"); await sleep(500);
    assert.equal(await b.evaluate("document.documentElement.dataset.theme"), "dark", "prerequisite: dark theme on");
    try {
      for (const [width, height] of DESKTOP.slice(0, 2)) {
        await b.viewport({ width, height }); await setCollapsed([]); await scrollList(0, 0); await sleep(500);
        const top = await measure("dark", "top");
        desktopChecks(check, top, `dark ${width}×${height} top`);
        await setCollapsed(GROUPS.map((g) => g.name)); await sleep(300);
        const col = await measure("dark", "collapsed");
        desktopChecks(check, col, `dark ${width}×${height} all collapsed`);
        check(col.add?.visibleInList, `dark ${width}×${height} all collapsed: Add new group visible inside the list`);
        await setCollapsed([]);
      }
    } finally { await runCommand("theme"); await sleep(400); }
    assert.equal(await b.evaluate("document.documentElement.dataset.theme"), "light", "light theme restored");
    check.done();
  });

  // Narrow layouts (page scrolling kept, as board-scroll-ui checks them): nothing sideways, the rows and the end action reachable.
  for (const [label, width, height, key] of NARROW) {
    test(`${label}: nothing scrolls sideways; the end action is reachable at the end`, async () => {
      const check = checker();
      await openBoard("VP Long", width, height); await setCollapsed([]);
      const top = await measure(key, "top");
      check(top.pageOverflowX <= 0, `${label}: no sideways page scroll (${top.pageOverflowX}px)`);
      await toEnd(); await b.evaluate("window.scrollTo(0, document.documentElement.scrollHeight)"); await sleep(400);
      const end = await measure(key, "end");
      check(end.scrollY > 0 || end.list?.scrollsY, `${label}: the rows can be scrolled to (page or list)`);
      check(end.pageOverflowX <= 0, `${label}: still no sideways page scroll (${end.pageOverflowX}px)`);
      check(end.add?.visibleInWindow, `${label}: Add new group reachable at the end (${JSON.stringify(end.add)})`);
      structureChecks(check, end, label);
      check.done();
    });
  }

  test("keyboard: Tab reaches Add new group, Enter opens New group, creating a synthetic group keeps focus sensible", async () => {
    const check = checker();
    await openBoard("VP Keys", 1280, 720);
    await b.evaluate(`[...document.querySelectorAll('.board-view-region button.group-toggle')].at(-1)?.focus()`);
    let reached = false;
    for (let i = 0; i < 80 && !reached; i += 1) { await b.key("Tab"); reached = await b.evaluate(`document.activeElement?.matches?.(${JSON.stringify(ADD)}) || false`); }
    check(reached, "Tab from the last group reaches Add new group");
    if (!reached) await b.evaluate(`document.querySelector(${JSON.stringify(ADD)})?.focus()`);
    const m = await measure("keys", "focused");
    structureChecks(check, m, "keys");
    check(m.add?.visibleInList, "the focused action is visible inside the list");
    check(await b.evaluate("(() => { const el = document.activeElement, s = el && getComputedStyle(el); return !!s && (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0 || s.boxShadow !== 'none'); })()"), "focus is visible on the action");
    await b.key("Enter");
    assert.ok(await b.waitFor("!!document.querySelector('form.group-form[data-mode=\"new\"]')", 5000), "Enter opens the existing New group form");
    await b.evaluate(`(() => { const i = document.querySelector('form.group-form input[name="name"]'); i.focus(); i.value = "Synthetic group Z"; })()`);
    await b.key("Enter");
    assert.ok(await b.waitFor(`[...document.querySelectorAll('.board-view-region .group-header-row')].some((r) => r.textContent.includes("Synthetic group Z"))`, 8000), "the synthetic group is created");
    await sleep(500);
    const after = await measure("keys", "created");
    const focus = await b.evaluate(`(() => { const el = document.activeElement; return { tag: el?.tagName || null, action: el?.dataset?.action || null, group: el?.dataset?.group || null, inList: !!document.querySelector(${JSON.stringify(LIST)})?.contains(el) }; })()`);
    records.push({ scenario: "keys", state: "focus-after-create", focus });
    check(focus.tag && focus.tag !== "BODY" && (focus.inList || focus.action === "group-new"), `focus lands sensibly after creating the group (${JSON.stringify(focus)})`);
    structureChecks(check, after, "keys after create");
    check(await b.evaluate(`(() => { const rows = [...document.querySelectorAll('.board-view-region .group-header-row')]; return rows.at(-1)?.textContent.includes("Synthetic group Z") || false; })()`), "the new group is the last group, before the end action");
    check.done();
  });

  test("a read-only (synced) board has no Add new group action", async () => {
    // The synced flag (source.readOnly) is set on this synthetic board's data as the page receives it.
    const added = await b.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => { const P = JSON.parse; const mark = (o, d) => { if (!o || typeof o !== "object" || d > 8) return; if (Array.isArray(o)) { o.forEach((x) => mark(x, d + 1)); return; } if (o.name === "VP Readonly" && Array.isArray(o.columns)) o.source = { provider: "monday", sourceBoardId: "synthetic-1", readOnly: true }; for (const k of Object.keys(o)) mark(o[k], d + 1); }; JSON.parse = function (t, r) { const v = P.call(this, t, r); if (typeof t === "string" && t.includes("VP Readonly")) mark(v, 0); return v; }; })()` });
    try {
      await openBoard("VP Readonly", 1280, 720);
      assert.ok(await b.evaluate("!!document.querySelector('.readonly-banner')"), "prerequisite: the board shows as read-only");
      const m = await measure("readonly", "top");
      assert.equal(m.add, null, "no Add new group button on a read-only board");
      assert.equal(await b.evaluate("document.querySelectorAll('[data-action=\"group-new\"]').length"), 0, "no group-new action anywhere on the board");
    } finally { if (added.result?.identifier) await b.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: added.result.identifier }); }
  });
});
