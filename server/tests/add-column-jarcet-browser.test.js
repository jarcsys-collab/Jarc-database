// Add Column "+" on a board shaped exactly like production's monday.com-migrated "Machine Installation Database" (workspace
// Jarcet): 84 columns in the same type order (text, status, date, files, owner) ending "… text, files, Group" with the Group
// column at a fractional stored width, 12 groups, server-paged rows, and one saved view hiding 38 columns with two stored
// widths. SYNTHETIC data only (no production names or values; only the shape was derived).
//
// The owner reported no "+" after the locked Record ID on that board. Production at 678a543 shows it; the report matches the
// pre-3fac7fe layout (no table min-width, the "+" cell squeezed to 0 px under the pinned record-actions column), i.e. a page
// still running the old AppView.js/ui-foundation.css. This test follows the user's path, not a script's shortcut:
//   - the table is scrolled ONLY with real mouse-wheel events (shift-wheel deltaX) over the real scroll container, until it
//     stops moving (no scrollLeft assignment, no scrollIntoView);
//   - Main Table and the saved view; 1,024 / 1,280 / 1,440 / 1,920 px; sidebar shown and collapsed; light and dark;
//   - visibility via tests/support/interactable.js with scroll: false (size, viewport, clipping, elementFromPoint), the cell
//     right after Record ID and clear of the actions column, a real pointer click opens the column picker (Escape closes it,
//     nothing created), and Tab from the column before it reaches the "+" (Enter opens the picker);
//   - a negative control: with the table's minimum width removed (the old layout) the same check must FAIL.
// ADDCOL_SHOTS=<folder> saves header-row screenshots (before = old layout, after = current). Skipped without Chrome or Edge.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");
const { checkInteractable, summary } = require("./support/interactable");

const BROWSER = findBrowser();
const SHOTS = process.env.ADDCOL_SHOTS || "";
const OID = "0e0e0e0e-0000-4000-8000-0000000000c1";
// The production board's first 74 column types, in order (t text, s status, d date, f files, o owner; the first is the item
// name); the last ten are spelled out in COLUMNS, ending text, files, Group. 84 columns.
const TYPES = ("ts" + "t".repeat(18) + "f" + "tttt" + "ssd" + "tttt" + "dtdddtddsdss" + "ttsstdtf" + "ttdsssts" + "tsttttsttt" + "ostt").split("");
const LETTER = { t: "text", s: "status", d: "date", f: "files", o: "owner" };
const COLUMNS = [
  { key: "serial", label: "Name", type: "text", required: true },
  ...TYPES.slice(1).map((c, i) => ({ key: `c${i + 1}`, label: `Field ${i + 1}`, type: LETTER[c], ...(c === "s" ? { options: ["Open", "Done"] } : {}) })),
  { key: "c_tail1", label: "Status tail", type: "status", options: ["Open", "Done"] }, { key: "c_tail2", label: "Pull out", type: "status", options: ["Open", "Done"] },
  { key: "c_tail3", label: "Location", type: "text" }, { key: "c_tail4", label: "Mirror 1", type: "text" }, { key: "c_tail5", label: "Mirror 2", type: "text" },
  { key: "c_tail6", label: "Under UAT", type: "status", options: ["Open", "Done"] }, { key: "c_tail7", label: "Account text", type: "text" },
  { key: "c_tail8", label: "Product Database Text", type: "text" }, { key: "c_files", label: "Files from Updates", type: "files" },
  { key: "group", label: "Group", type: "group", width: 211.7897491455078 }
];

describe("Add Column + on the JARCET board shape (real app, real wheel scrolling)", { skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b, board;
  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); return { status: r.status, body: await r.json().catch(() => null) }; })()`);
  const headerShot = async (name) => {
    if (!SHOTS) return; fs.mkdirSync(SHOTS, { recursive: true });
    const clip = await b.evaluate(`(() => { const r = document.querySelector(".editable-table thead").getBoundingClientRect(); return { x: 0, y: Math.max(0, r.top - 4), width: innerWidth, height: r.height + 8, scale: 1 }; })()`);
    const s = await b.send("Page.captureScreenshot", { format: "png", clip });
    if (s.result?.data) fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(s.result.data, "base64"));
  };
  const openBoard = async ({ width, theme = "light", collapsed = false, view = null }) => {
    await b.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }, { name: "prefers-color-scheme", value: theme }] });
    await b.open(`${base}/boards/${board.publicId ?? board.id}`, { width, height: 900 });
    assert.ok(await b.waitFor("document.querySelectorAll('.editable-table tbody tr[data-record-context]').length > 0", 20000), "rows shown");
    await b.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; document.body.classList.toggle("nav-collapsed", ${collapsed})`);
    if (view) {
      await b.evaluate(`[...document.querySelectorAll('.view-tabs [role=tab], [data-action="open-view"]')].find((x) => x.textContent.includes(${JSON.stringify(view)}))?.click()`);
      assert.ok(await b.waitFor(`!document.querySelector('.editable-table thead th[data-column-key="group"]')`, 8000), "saved view applied");
    }
    await sleep(400);
    // Again after any re-render (Appearance re-applies the stored theme when the board renders).
    await b.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; document.body.classList.toggle("nav-collapsed", ${collapsed})`);
    assert.equal(await b.evaluate(`document.documentElement.dataset.theme`), theme, "theme applied");
    await sleep(150);
  };
  // Real shift-wheel scrolling over the table until the real scroll container stops moving (as a mouse or trackpad does).
  const wheelToEnd = async () => {
    const at = await b.evaluate(`(() => { const r = document.querySelector(".editable-table").closest(".table-wrap").getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(160, r.height / 2)) }; })()`);
    let last = -1;
    for (let i = 0; i < 300; i += 1) {
      await b.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: at.x, y: at.y, deltaX: 800, deltaY: 0 });
      if (i % 6 === 5) { await sleep(60); const sl = await b.evaluate(`Math.round(document.querySelector(".editable-table").closest(".table-wrap").scrollLeft)`); if (sl === last) break; last = sl; }
    }
    await sleep(200);
    return b.evaluate(`(() => { const w = document.querySelector(".editable-table").closest(".table-wrap"); return { left: Math.round(w.scrollLeft), max: w.scrollWidth - w.clientWidth, page: document.documentElement.scrollWidth - innerWidth }; })()`);
  };
  // Where the + is after ordinary scrolling, without any further scrolling by the check itself.
  const reach = async () => {
    const scroll = await wheelToEnd();
    const r = await checkInteractable(b, '.editable-table thead [data-action="add-column"]', { scroll: false, minWidth: 20, minHeight: 20 });
    const layout = await b.evaluate(`(() => { const t = document.querySelector(".editable-table"), btn = t.querySelector('thead [data-action="add-column"]'); if (!btn) return null; const th = btn.closest("th"), prev = th.previousElementSibling, act = t.querySelector("thead th.actions-col");
      const b = btn.getBoundingClientRect(), a = act.getBoundingClientRect(), p = prev.getBoundingClientRect();
      return { cell: Math.round(th.getBoundingClientRect().width), clearOfActions: b.right <= a.left + 0.5, afterPrev: b.left >= p.right - 0.5, prev: prev.dataset.systemColumn || prev.dataset.columnKey }; })()`);
    return { ...summary(r), center: r.center, scroll, layout };
  };
  const usable = (s, label) => {
    assert.equal(s.ok, true, `${label}: + visible, in view, unclipped, unobstructed, focusable ${JSON.stringify(s)}`);
    assert.ok(s.layout.cell >= 48, `${label}: the + cell has room (${s.layout.cell}px)`);
    assert.equal(s.layout.clearOfActions, true, `${label}: left of the record-actions column`);
    assert.equal(s.layout.prev, "record-id", `${label}: right after Record ID`);
    assert.equal(s.layout.afterPrev, true, `${label}: after Record ID on screen`);
    assert.equal(s.scroll.left, s.scroll.max, `${label}: wheel scrolling reached the end`);
    assert.ok(s.scroll.page <= 1, `${label}: no page-level sideways scroll`);
  };
  const picker = "!!document.querySelector('#overlay-root .column-picker, #overlay-root .column-chooser')";
  const clickOpens = async (s) => {
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await b.send("Input.dispatchMouseEvent", { type, x: s.center.x, y: s.center.y, button: type === "mouseMoved" ? "none" : "left", clickCount: 1 });
    const opened = await b.waitFor(picker, 4000);
    await b.key("Escape"); const closed = await b.waitFor(`!(${picker})`, 3000);
    return opened && closed;
  };
  // Keyboard: focus the last focusable control before the + (in the Record ID / last column header), then real Tab presses.
  const tabReaches = async () => {
    await b.evaluate(`(() => { const th = document.querySelector(".editable-table thead th.add-column-col").previousElementSibling; const f = [...th.querySelectorAll("button, [tabindex='0'], input")].pop() || th; if (f.tabIndex < 0) f.tabIndex = 0; f.focus({ preventScroll: true }); })()`);
    for (let i = 0; i < 6; i += 1) { await b.key("Tab"); if (await b.evaluate(`document.activeElement?.dataset?.action === "add-column"`)) break; }
    if (!(await b.evaluate(`document.activeElement?.dataset?.action === "add-column"`))) return false;
    await b.key("Enter"); const opened = await b.waitFor(picker, 4000);
    await b.key("Escape"); await b.waitFor(`!(${picker})`, 3000);
    return opened;
  };

  before(async () => {
    assert.equal(COLUMNS.length, 84, "the production board's 84 columns");
    const port = await freePort();
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port)], { stdio: "ignore" });
    await waitForServer(base, { child: server });
    b = await launch(BROWSER);
    await b.open(`${base}/api/v1/health`, { width: 1440 });
    await b.evaluate(`(async () => { const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json();
      const { token } = await (await fetch("/__test/id-token?oid=${OID}&name=owner&email=owner@example.invalid&admin=1&nonce=" + start.nonce)).json();
      await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) }); })()`);
    const ws = (await api("POST", "/workspaces", { name: "Jarcet shape" })).body.workspace;
    const groups = Array.from({ length: 12 }, (_, i) => ({ name: `Group ${i + 1}` }));
    const res = await api("POST", `/workspaces/${ws.id}/boards`, { name: "Installation shape (synthetic)", columns: COLUMNS, groups });
    assert.equal(res.status, 201, JSON.stringify(res.body).slice(0, 300)); board = res.body.board;
    assert.equal(board.columns.length, 84); assert.equal(board.groups.length, 12);
    for (let start = 0; start < 240; start += 120) {
      const records = Array.from({ length: 120 }, (_, i) => ({ values: { serial: `Synthetic ${start + i + 1}` }, groupId: board.groups[(start + i) % 12].id }));
      assert.equal((await api("POST", `/boards/${board.id}/records/batch`, { records })).status, 201);
    }
    // The saved view: 38 hidden columns (the Group column, all three files columns and 34 others) and two stored widths.
    const hidden = ["group", ...COLUMNS.filter((c) => c.type === "files").map((c) => c.key), ...COLUMNS.filter((c) => c.key !== "serial" && c.type !== "files" && c.type !== "group").slice(40, 74).map((c) => c.key)];
    assert.equal(hidden.length, 38);
    const statusKeys = COLUMNS.filter((c) => c.type === "status").map((c) => c.key);
    const fresh = (await api("GET", `/boards/${board.id}`)).body.board;
    const saved = await api("PATCH", `/boards/${board.id}`, { expectedVersion: fresh.version, savedViews: [{ name: "Install view", state: { view: "table", grouped: true, hiddenColumns: hidden, columnWidths: { [statusKeys[0]]: 159, [statusKeys[1]]: 196 } } }] });
    assert.equal(saved.status, 200, JSON.stringify(saved.body).slice(0, 300));
    board = saved.body.board;
  });
  after(async () => { await b?.close(); server?.kill(); });

  test("negative control: the old layout (no table minimum width) hides the + after Record ID, and this check catches it", async () => {
    await openBoard({ width: 1440 });
    await b.evaluate(`document.querySelector(".editable-table").style.setProperty("min-width", "0px", "important")`);
    await sleep(150);
    const s = await reach();
    await headerShot("before-old-layout-1440");
    assert.equal(s.ok && s.layout.cell >= 48 && s.layout.clearOfActions, false, `the old layout must fail the check ${JSON.stringify(s)}`);
    assert.ok(s.layout.cell < 48, `old layout: the + cell is squeezed (${s.layout.cell}px)`);
  });

  for (const width of [1024, 1280, 1440, 1920]) {
    test(`${width} px: Main Table and the saved view, sidebar shown and collapsed, light and dark`, async () => {
      const cases = [{ collapsed: false, theme: "light" }, { collapsed: true, theme: "dark" }];
      for (const c of cases) for (const view of [null, "Install view"]) {
        const label = `${width} ${view ? "view" : "main"} ${c.collapsed ? "collapsed" : "sidebar"} ${c.theme}`;
        await openBoard({ width, ...c, view });
        const s = await reach();
        usable(s, label);
        await headerShot(`after-${width}-${view ? "view" : "main"}-${c.collapsed ? "collapsed" : "sidebar"}-${c.theme}`);
        if (c.theme === "light") {
          assert.equal(await clickOpens(s), true, `${label}: a real click on the + opens the column picker; Escape closes it`);
          if (!view) assert.equal(await tabReaches(), true, `${label}: Tab reaches the + and Enter opens the picker`);
        }
      }
    });
  }

  test("a page still running older scripts is told a newer JARC is deployed (Reload); an up-to-date page is not", async () => {
    await openBoard({ width: 1440 });
    assert.match(await b.evaluate(`document.querySelector('script[src*="AppView.js"]').getAttribute("src")`), /^\/assets\/AppView\.js\?v=[0-9a-f]{10}$/, "content-versioned script URL");
    await b.evaluate("JarcBuildCheck.check()"); await sleep(600);
    assert.equal(await b.evaluate(`!!document.querySelector(".build-update-notice")`), false, "same build: no notice");
    // The page as it was before a deploy: one of its files has another version than the server's current page names.
    await b.open(`${base}/boards/${board.publicId ?? board.id}`, { width: 1440, height: 900 });
    await b.evaluate(`(() => { const s = document.querySelector('script[src*="AppView.js"]'); s.setAttribute("src", s.getAttribute("src").replace(/v=[0-9a-f]+/, "v=0000000000")); })()`);
    await b.evaluate("JarcBuildCheck.check()");
    assert.ok(await b.waitFor(`!!document.querySelector(".build-update-notice [data-action=build-reload]")`, 4000), "older page: the update notice with Reload");
    const r = await checkInteractable(b, ".build-update-notice [data-action=build-reload]", { scroll: false });
    assert.equal(r.ok, true, `Reload is visible and usable ${JSON.stringify(summary(r))}`);
    for (const type of ["mousePressed", "mouseReleased"]) await b.send("Input.dispatchMouseEvent", { type, x: r.center.x, y: r.center.y, button: "left", clickCount: 1 });
    assert.ok(await b.waitFor(`document.readyState === "complete" && !document.querySelector(".build-update-notice") && /v=[0-9a-f]{10}$/.test(document.querySelector('script[src*="AppView.js"]')?.getAttribute("src") || "") && !/v=0000000000/.test(document.querySelector('script[src*="AppView.js"]').getAttribute("src"))`, 15000), "Reload loads the current page");
  });

  test("nothing was created by opening and closing the picker", async () => {
    const now = (await api("GET", `/boards/${board.id}`)).body.board;
    assert.equal(now.columns.length, 84);
    assert.equal(now.version, board.version);
  });
});
