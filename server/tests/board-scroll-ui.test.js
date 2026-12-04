// Board scrolling in the REAL app (headless browser, fake MongoDB), measured, not read from class names: on desktop and laptop
// widths the record list is the one vertical scrolling surface — the page itself doesn't scroll, the board title, view tabs and
// toolbar stay where they are, column headings stay on top of the rows while they move (and line up with the cells when
// scrolled sideways), the horizontal scrollbar sits inside the visible window, more pages load as the list is scrolled (no
// duplicates), and wheel and keyboard scrolling move the list. Narrow screens (a phone, or 200% zoom) keep page scrolling with
// everything reachable and no sideways page scroll. Optional screenshots: JARC_TEST_SHOTS_DIR. Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");

const BROWSER = findBrowser();
const SHOTS = process.env.JARC_TEST_SHOTS_DIR || "";
const ADMIN = "0d0d0d0d-0000-4000-8000-0000000000e1";
const EXTRA = Array.from({ length: 12 }, (_, i) => ({ key: `c${i}`, label: `Column ${i}`, type: "text" }));
const COLUMNS = [{ key: "serial", label: "Name", type: "text", required: true }, { key: "state", label: "Status", type: "status", options: ["Open", "Done"] }, ...EXTRA];

describe("Board scrolling (real app, headless browser)", { timeout: 300000, skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b, board;
  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken } ${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); return { status: r.status, body: await r.json() }; })()`);
  const shot = async (name) => { if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true }); const r = await b.send("Page.captureScreenshot", { format: "png" }); fs.writeFileSync(path.join(SHOTS, name), Buffer.from(r.result.data, "base64")); };
  const openBoard = async (width, height) => {
    await b.open(`${base}/`, { width, height });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000), "app shown");
    await b.evaluate("ResourceApiAdapter.FULL_LOAD_LIMIT = 100; ResourceApiAdapter.PAGE_SIZE = 100"); // a large board: loaded in steps
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes("Scroll board"))?.click()`);
    assert.ok(await b.waitFor("document.querySelectorAll('tr[data-record-context]').length > 5", 15000), "rows");
    await sleep(400);
  };
  const measure = () => b.evaluate(`(() => {
    const wrap = document.querySelector('.board-view-region .table-wrap'), r = (el) => el ? el.getBoundingClientRect() : null;
    const head = document.querySelector('.board-view-region thead th[data-column-key="c5"]') || document.querySelector('.board-view-region thead th');
    const tools = r(document.querySelector('.board-tools')), tabs = r(document.querySelector('.view-tabs'));
    // The board's identity: its name in the top bar (no title row since the compact header) and the board's own head (in the
    // page's flow: it moves if the page scrolls). Whole rects, so a resize or reflow of either fails too.
    const box = (el) => { const x = r(el); return x ? [x.top, x.left, x.width, x.height].map(Math.round).join(",") : null; };
    const identity = { name: box(document.querySelector('.topbar .top-board-name')), nameText: document.querySelector('.topbar .top-board-name')?.textContent ?? null, boardHead: box(document.querySelector('.board-head')), tabs: box(document.querySelector('.view-tabs')), tools: box(document.querySelector('.board-tools')) };
    return { inner: innerHeight, width: innerWidth, docScroll: document.documentElement.scrollHeight - innerHeight, docOver: document.documentElement.scrollHeight - document.documentElement.clientHeight, announcer: !!document.querySelector("body > .xt-announce"), sideways: document.documentElement.scrollWidth > innerWidth, scrollY,
      wrap: { top: r(wrap).top, bottom: r(wrap).bottom, scrollTop: wrap.scrollTop, scrollLeft: wrap.scrollLeft, scrolls: wrap.scrollHeight > wrap.clientHeight + 1, hbar: wrap.offsetHeight - wrap.clientHeight },
      headTop: r(head).top, toolsTop: tools.top, toolsBottom: tools.bottom, tabsTop: tabs?.top ?? null, identity,
      rows: document.querySelectorAll('tr[data-record-context]').length, loaded: document.querySelector('.fvp')?.fvp?.model?.rows?.length ?? null };
  })()`);
  const wheel = async (dy, dx = 0) => { const m = await measure(); await b.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 640, y: Math.round((m.wrap.top + Math.min(m.wrap.bottom, m.inner)) / 2), deltaX: dx, deltaY: dy }); await sleep(250); };

  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port)], { stdio: "ignore" });
    await waitForServer(base, { child: server });
    b = await launch(BROWSER);
    await b.open(`${base}/api/v1/health`, { width: 1280 });
    await b.evaluate(`(async () => { const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=${ADMIN}&name=tara&email=tara@example.invalid&admin=1&nonce=" + start.nonce)).json(); await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) }); })()`);
    const ws = (await api("POST", "/workspaces", { name: "Scrolling" })).body.workspace;
    board = (await api("POST", `/workspaces/${ws.id}/boards`, { name: "Scroll board", columns: COLUMNS, groups: [{ name: "North" }, { name: "South" }, { name: "West" }] })).body.board;
    const rec = (i) => ({ values: { serial: `Item ${String(i).padStart(3, "0")}`, state: i % 2 ? "Open" : "Done", ...Object.fromEntries(EXTRA.map((c, k) => [c.key, `v${k}-${i}`])) }, groupId: board.groups[i % 3].id });
    for (let s = 0; s < 360; s += 120) assert.equal((await api("POST", `/boards/${board.id}/records/batch`, { records: Array.from({ length: 120 }, (_, k) => rec(s + k)) })).status, 201);
    await api("POST", `/workspaces/${ws.id}/boards`, { name: "Small board", columns: COLUMNS.slice(0, 3) });
  });
  after(async () => { await b?.close(); server?.kill(); });

  // First, while this browser has never opened the board (no saved copy yet): it is loaded in pages.
  test("1280×720: more pages load as the list is scrolled; no duplicate rows; the last row is reachable", async () => {
    await openBoard(1280, 720);
    // A board loaded in pages shows the server's total above the list ("360 records"); a board this tab already holds in full
    // (as the later tests reopen it) shows no such line — that is the existing loading rule, not the layout.
    assert.match(await b.evaluate("document.querySelector('.records-indicator')?.textContent || ''"), /360\s*records/);
    const m0 = await measure();
    assert.ok(m0.docScroll <= 1 && m0.wrap.bottom <= m0.inner + 1, "with the total line too, no page scroll");
    await shot("scroll-1280-top-paged.png");
    await b.evaluate("window.__pages = 0; const f = window.fetch; window.fetch = (u, o) => { if (/\\/records\\?/.test(String(u))) window.__pages += 1; return f(u, o); }");
    for (let i = 0; i < 40; i += 1) { await b.evaluate("(() => { const w = document.querySelector('.board-view-region .table-wrap'); w.scrollTop = w.scrollHeight; })()"); await sleep(150); }
    await sleep(600);
    const pages = await b.evaluate("window.__pages");
    assert.ok(pages >= 1 && pages < 30, `more pages were asked for while scrolling, without a flood (${pages})`);
    const ids = await b.evaluate("[...document.querySelectorAll('tr[data-record-context]')].map((r) => r.getAttribute('data-record-context'))");
    assert.equal(new Set(ids).size, ids.length, "no duplicate rows");
    const last = await b.evaluate("(() => { const rows = [...document.querySelectorAll('tr[data-record-context]')]; const r = rows.at(-1); const w = document.querySelector('.board-view-region .table-wrap').getBoundingClientRect(); return r ? { group: r.closest('tbody')?.dataset.group || null, visible: r.getBoundingClientRect().bottom <= w.bottom + 1 && r.getBoundingClientRect().top >= w.top } : null; })()");
    assert.ok(last && last.group === "West" && last.visible, `the last group's last row is reached and visible (${JSON.stringify(last)})`);
    const m = await measure();
    assert.ok(m.docScroll <= 1, "still no page scroll");
  });

  for (const [width, height] of [[1440, 900], [1280, 720]]) {
    test(`${width}×${height}: the list scrolls inside the board; title, tabs, toolbar and headings stay; no page scroll`, async () => {
      await openBoard(width, height);
      const a = await measure();
      await shot(`scroll-${width}-top.png`);
      assert.ok(a.docScroll <= 1, `no outer page scrolling (${a.docScroll}px)`);
      // Exactly: no pixel of page scroll, with the import announcer (appended to body after the app) present.
      assert.equal(a.announcer, true, "the import announcer is in the page");
      assert.ok(a.docOver <= 0, `the page is not even 1px taller than the window (scrollHeight - clientHeight = ${a.docOver})`);
      assert.equal(a.sideways, false, "no sideways page scrolling");
      assert.ok(a.wrap.scrolls, "the record list scrolls");
      assert.ok(a.wrap.bottom <= a.inner + 1, `the list (and its horizontal scrollbar) ends inside the window (${a.wrap.bottom} > ${a.inner})`);
      await wheel(900);
      const m = await measure();
      await shot(`scroll-${width}-scrolled.png`);
      assert.ok(m.wrap.scrollTop > 300, `the wheel moved the rows (${m.wrap.scrollTop})`);
      assert.equal(m.scrollY, 0, "the page didn't move");
      assert.ok(m.docOver <= 0, `scrolled: still no page scroll (${m.docOver})`);
      for (const k of ["toolsTop", "tabsTop"]) assert.ok(Math.abs(m[k] - a[k]) <= 1, `${k} stayed (${a[k]} → ${m[k]})`);
      assert.ok(a.identity.name && a.identity.nameText === "Scroll board" && a.identity.boardHead, `prerequisite: the board's name and head are measured (${JSON.stringify(a.identity)})`);
      assert.deepEqual(m.identity, a.identity, "scrolled down: the board's name, head, view tabs and toolbar keep their exact rects");
      // Sticky: the headings sit at the list's top edge (they start a few pixels lower, under the list's own top padding).
      assert.ok(Math.abs(m.headTop - m.wrap.top) <= 2 && Math.abs(m.headTop - a.headTop) <= 6, `headings stay on top (${a.headTop} → ${m.headTop}, list top ${m.wrap.top})`);
      assert.ok(await b.evaluate(`(() => { const th = document.querySelector('.board-view-region thead th[data-column-key="state"]'), x = th.getBoundingClientRect(); const el = document.elementFromPoint(x.left + x.width / 2, x.top + x.height / 2); return !!el && th.contains(el); })()`), "the heading is on top of the rows passing beneath it");
      // Sideways: headings and cells line up.
      await b.evaluate("document.querySelector('.board-view-region .table-wrap').scrollLeft = 400"); await sleep(200);
      const align = await b.evaluate("(() => { const th = document.querySelector('.board-view-region thead th[data-column-key=\"c5\"]'), td = [...document.querySelectorAll('tr[data-record-context] td[data-key=\"c5\"], tr[data-record-context] td[data-column-key=\"c5\"]')].find((x) => x.getBoundingClientRect().height > 0); return th && td ? Math.abs(th.getBoundingClientRect().left - td.getBoundingClientRect().left) : -1; })()");
      assert.ok(align >= 0 && align <= 1, `heading over its cells when scrolled sideways (off by ${align})`);
      const side = await measure();
      assert.ok(side.wrap.scrollLeft > 0 && side.wrap.scrollTop > 300, `prerequisite: the list is scrolled down and sideways (${side.wrap.scrollTop}, ${side.wrap.scrollLeft})`);
      assert.deepEqual(side.identity, a.identity, "scrolled sideways too: the board's name, head, view tabs and toolbar keep their exact rects");
      assert.equal(side.scrollY, 0, "sideways: only the list scrolled, not the page");
      assert.ok(side.docOver <= 0 && !side.sideways, "sideways: no page scroll either way");
      // Keyboard: End / Home on the focused list move it.
      await b.evaluate("document.querySelector('.board-view-region .table-wrap').scrollLeft = 0; document.querySelector('.board-view-region .table-wrap').focus()");
      const press = async (key, code) => { for (const type of ["rawKeyDown", "keyUp"]) await b.send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code }); await sleep(400); };
      assert.ok(await b.evaluate("document.activeElement === document.querySelector('.board-view-region .table-wrap')"), "the list takes keyboard focus");
      await press("PageDown", 34);
      const down = await measure();
      assert.ok(down.wrap.scrollTop > m.wrap.scrollTop, `Page Down scrolls the list (${m.wrap.scrollTop} → ${down.wrap.scrollTop})`);
      assert.equal(down.scrollY, 0, "not the page");
      await press("Home", 36);
      assert.ok((await measure()).wrap.scrollTop < 5, "Home back to the top");
    });
  }


  test("a small board: no empty scrolling area, no page scroll", async () => {
    await b.open(`${base}/`, { width: 1280, height: 720 });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000));
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes("Small board"))?.click()`);
    assert.ok(await b.waitFor("!!document.querySelector('.board-tools')", 10000)); await sleep(300);
    assert.ok(await b.evaluate("document.documentElement.scrollHeight - innerHeight") <= 1);
    // Leaving the boards: their measurements are cleared, so no other screen's table is sized by them.
    await b.evaluate(`document.querySelector('[data-action="nav"][data-screen="home"]')?.click()`);
    assert.ok(await b.waitFor("!document.querySelector('.board-tools')", 5000), "left the board");
    assert.deepEqual(await b.evaluate("['--table-top', '--table-below'].map((v) => document.documentElement.style.getPropertyValue(v))"), ["", ""]);
  });

  for (const [label, width, height] of [["phone", 390, 740], ["200% zoom of a 1280 laptop", 640, 360]]) {
    test(`${label}: content stays reachable (page scrolling kept), nothing scrolls sideways`, async () => {
      await openBoard(width, height);
      await shot(`scroll-${width}.png`);
      const a = await measure();
      assert.equal(a.sideways, false, "no sideways page scroll");
      // Everything can be reached: the toolbar is on the page, and scrolling the page (or the list) reveals later rows.
      await b.evaluate("window.scrollTo(0, document.documentElement.scrollHeight)"); await sleep(200);
      const m = await measure();
      assert.ok(m.scrollY > 0 || m.wrap.scrolls, "the rows can be scrolled to");
    });
  }
});
