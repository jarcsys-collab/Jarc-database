// Board controls show their hover state, not a text bubble repeating the action (REAL app, headless browser, fake MongoDB):
// with a real pointer over Person, Filter, Sort, Hide, Group by and the view controls, no app tooltip (.ui-tooltip) appears and
// none of them carries a native title (the browser's own bubble, which a DOM-only check of custom tooltips would miss); each
// keeps an accessible name; keyboard focus shows no bubble either; clicks and Enter still open their menus. Icon-only buttons
// keep one hint (a native title) and never two. The collapsed sidebar still names its icons. Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");
const { checkInteractable, realClick, realKey, summary } = require("./support/interactable");

const BROWSER = findBrowser();
const ADMIN = "0d0d0d0d-0000-4000-8000-0000000000d1";
const COLUMNS = [{ key: "serial", label: "Name", type: "text", required: true }, { key: "state", label: "Status", type: "status", options: ["Open", "Done"] }, { key: "who", label: "Owner", type: "owner" }];
const LABELLED = ['[data-menu="people"]', '[data-menu="filter"]', '[data-action="sort"]', '[data-action="column-picker"]', '[data-menu="groupby"]'];

describe("Board controls: no duplicate hover labels (real app, headless browser)", { timeout: 180000, skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b, board;
  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken } ${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); return { status: r.status, body: await r.json() }; })()`);
  const hover = async (sel) => { const r = await checkInteractable(b, sel); assert.equal(r.ok, true, `${sel}: ${JSON.stringify(summary(r))}`); await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: r.center.x, y: r.center.y, button: "none" }); await sleep(700); return r; };
  const away = async () => { await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 700, y: 700, button: "none" }); await sleep(150); };
  const tooltips = () => b.evaluate("document.querySelectorAll('.ui-tooltip').length");

  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port)], { stdio: "ignore" });
    await waitForServer(base, { child: server });
    b = await launch(BROWSER);
    await b.open(`${base}/api/v1/health`, { width: 1440 });
    await b.evaluate(`(async () => { const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=${ADMIN}&name=tara&email=tara@example.invalid&admin=1&nonce=" + start.nonce)).json(); await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) }); })()`);
    const ws = (await api("POST", "/workspaces", { name: "Hover" })).body.workspace;
    board = (await api("POST", `/workspaces/${ws.id}/boards`, { name: "Hover board", columns: COLUMNS })).body.board;
    await api("POST", `/boards/${board.id}/records/batch`, { records: [{ values: { serial: "Job 1", state: "Open" } }] });
    board = (await api("GET", `/boards/${board.id}`)).body.board;
    await api("PATCH", `/boards/${board.id}`, { expectedVersion: board.version, savedViews: [{ name: "Mine", personal: true, state: { view: "table" } }, { name: "Narrow", state: { view: "table", hiddenColumns: ["who"] } }, { name: "Sorted", state: { view: "table", orderBy: [{ key: "state", dir: "asc" }] } }] });
  });
  after(async () => { await b?.close(); server?.kill(); });

  test("pointer hover and keyboard focus: no bubble on labelled board controls; names kept; menus still open", async () => {
    await b.open(`${base}/`, { width: 1440, height: 860 });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000));
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes("Hover board"))?.click()`);
    assert.ok(await b.waitFor("!!document.querySelector('.board-tools [data-menu=groupby]')", 10000));
    await sleep(300);
    for (const s of LABELLED) {
      const sel = `.board-tools ${s}`;
      const info = await b.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); return { title: el.getAttribute('title'), nested: [...el.querySelectorAll('[title]')].length, name: (el.getAttribute('aria-label') || el.textContent).trim() }; })()`);
      assert.equal(info.title, null, `${s}: no native title (browser bubble)`);
      assert.equal(info.nested, 0, `${s}: no title inside it either`);
      assert.ok(info.name.length > 2, `${s}: accessible name "${info.name}"`);
      await hover(sel);
      assert.equal(await tooltips(), 0, `${s}: no app tooltip on hover`);
      if (s.includes("groupby") && process.env.JARC_TEST_SHOTS_DIR) { require("fs").mkdirSync(process.env.JARC_TEST_SHOTS_DIR, { recursive: true }); const shot = await b.send("Page.captureScreenshot", { format: "png", clip: { x: 600, y: 120, width: 700, height: 200, scale: 1 } }); require("fs").writeFileSync(path.join(process.env.JARC_TEST_SHOTS_DIR, "10-groupby-hover-after.png"), Buffer.from(shot.result.data, "base64")); }
      await away();
    }
    // The view tabs: a personal view says "Only you" in its tab (no title needed).
    const tab = await b.evaluate("(() => { const t = [...document.querySelectorAll('.view-tabs [data-action=open-view]')].find((x) => x.textContent.includes('Mine')); return t ? { title: t.getAttribute('title'), personal: !!t.querySelector('.view-personal-badge'), text: t.textContent } : null; })()");
    assert.ok(tab, "the view tab");
    assert.equal(tab.title, null, "no title on the view tab");
    if (tab.personal) assert.match(tab.text, /Only you/, "a personal view says so in its tab");
    await hover(".view-tabs [data-action=main-table]"); assert.equal(await tooltips(), 0, "Main Table: no bubble"); await away();
    // Icon-only controls: one hint each (their title), never the app tooltip on top of it.
    for (const sel of ['.board-tools [data-action="view-filter"]', '.board-tools [data-action="view-overflow"]']) {
      assert.ok(await b.evaluate(`!!document.querySelector(${JSON.stringify(sel)}).getAttribute('aria-label')`), `${sel}: named`);
      await hover(sel); assert.equal(await tooltips(), 0, `${sel}: no second bubble`); await away();
    }
    // Keyboard focus: no bubble; Enter opens Group by; a real click opens Sort.
    await b.evaluate("document.querySelector('.board-tools [data-menu=groupby]').focus()"); await sleep(600);
    assert.equal(await tooltips(), 0, "focus: no bubble");
    await b.key("Enter");
    assert.ok(await b.waitFor("!!document.querySelector('.toolbar-menu-popover')", 3000), "Enter opens Group by");
    await realKey(b, "Escape"); await sleep(150);
    const r = await checkInteractable(b, '.board-tools [data-action="sort"]'); await realClick(b, r.center.x, r.center.y);
    assert.ok(await b.waitFor("!!document.querySelector('form[data-action=sort-form]')", 3000), "click opens Sort");
    await realKey(b, "Escape"); await sleep(150);
  });

  test("icon-only buttons named only by aria-label keep exactly one hint (e.g. remove condition)", async () => {
    const r = await checkInteractable(b, '.board-tools [data-action="view-filter"]'); await realClick(b, r.center.x, r.center.y);
    assert.ok(await b.waitFor("!!document.querySelector('form.view-filter-panel')", 3000));
    const add = await checkInteractable(b, "form.view-filter-panel [data-action=view-filter-add][data-path=r]"); await realClick(b, add.center.x, add.center.y); await sleep(200);
    const sel = "form.view-filter-panel [data-action=view-filter-remove]";
    assert.deepEqual(await b.evaluate(`(() => { const x = document.querySelector(${JSON.stringify(sel)}); return [x.getAttribute('title'), x.getAttribute('aria-label'), /[\\p{L}\\p{N}]/u.test(x.innerText)]; })()`), [null, "Remove this condition", false], "icon-only, aria-label only");
    await hover(sel);
    assert.deepEqual(await b.evaluate("[...document.querySelectorAll('.ui-tooltip')].map((t) => t.textContent)"), ["Remove this condition"], "one hint");
    await away();
    await realKey(b, "Escape"); await sleep(150);
    // And the labelled controls still show none (checked again after the panel closed).
    await hover('.board-tools [data-menu="groupby"]'); assert.equal(await tooltips(), 0, "Group by: no bubble"); await away();
  });

  test("a visible count is not a name: the bell with unread (an icon-only button) gets one hint", async () => {
    // An unread count on the real bell. (Toolbar actions such as Sort and Hide get no hover text at all: see the next test.)
    await b.evaluate(`(() => { const bell = document.querySelector('[data-action="notifications"]'); if (!bell.querySelector('b')) { const n = document.createElement('b'); n.textContent = '3'; bell.append(n); } })()`);
    for (const [sel, name] of [['[data-action="notifications"]', /^Notifications/]]) {
      assert.match(await b.evaluate(`document.querySelector(${JSON.stringify(sel)}).innerText.trim()`), /^\d+$/, `${sel}: only a count is visible`);
      await hover(sel);
      const tips = await b.evaluate("[...document.querySelectorAll('.ui-tooltip')].map((t) => t.textContent)");
      assert.equal(tips.length, 1, `${sel}: one hint (${JSON.stringify(tips)})`); assert.match(tips[0], name);
      await away();
    }
  });

  // Hide and Sort as the app draws them, expanded and collapsed (the toolbar's container query), with 0 and with N: the icon,
  // a badge only with N, the exact accessible name, no title and no hover text (owner: ordinary actions get none).
  for (const c of [
    { what: "Hide", sel: '.board-tools [data-action="column-picker"]', none: "Main Table", some: "Narrow", name: (n) => (n ? `Hide columns, ${n} hidden` : "Hide columns"), shot: "11-hide-collapsed-count.png" },
    { what: "Sort", sel: '.board-tools [data-action="sort"]', none: "Main Table", some: "Sorted", name: (n) => (n ? `Sort, ${n} active` : "Sort"), shot: "12-sort-collapsed-count.png" }
  ]) {
    test(`${c.what} as the app draws it, expanded and collapsed, with 0 and N: icon, badge, exact name, no title, no hover text`, async () => {
      const sel = c.sel;
      const state = () => b.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}), seen = (x) => !!x && getComputedStyle(x).display !== 'none' && x.getBoundingClientRect().width > 0;
        return { label: seen(el.querySelector('.tool-label')), icon: seen(el.querySelector('svg')), badge: seen(el.querySelector('.tool-count')) ? el.querySelector('.tool-count').textContent : null, name: el.getAttribute('aria-label'), title: el.getAttribute('title') }; })()`);
      const view = async (name) => { await b.evaluate(`[...document.querySelectorAll('.view-tabs [role=tab]')].find((x) => x.textContent.includes(${JSON.stringify(name)}))?.click()`); await sleep(400); };
      await b.viewport({ width: 1440, height: 860 }); await view(c.none);
      // Collapsed: a window where the control is in the toolbar with its label hidden by the toolbar's container query.
      let collapsedWidth = null;
      for (const w of [1000, 960, 920, 880, 840, 800, 760, 740, 720, 700, 680, 660, 640]) {
        await b.viewport({ width: w, height: 860 }); await sleep(250);
        const s = await state(); if (s.icon && !s.label) { collapsedWidth = w; break; }
      }
      assert.ok(collapsedWidth, `a width where the ${c.what} label collapses`);
      for (const [width, collapsed] of [[1440, false], [collapsedWidth, true]]) {
        await b.viewport({ width, height: 860 }); await sleep(250);
        for (const [viewName, n] of [[c.none, 0], [c.some, 1]]) {
          await view(viewName);
          const s = await state();
          const at = `${c.what} ${collapsed ? "collapsed" : "expanded"}, N=${n}`;
          assert.equal(s.label, !collapsed, `${at}: label ${collapsed ? "collapsed" : "shown"}`);
          assert.equal(s.icon, true, `${at}: its icon is visible`);
          assert.equal(s.badge, n ? String(n) : null, `${at}: badge only with N > 0`);
          assert.equal(s.name, c.name(n), `${at}: exact accessible name`);
          assert.equal(s.title, null, `${at}: no title`);
          await hover(sel); assert.equal(await tooltips(), 0, `${at}: no hover text`); await away();
          if (collapsed && n && process.env.JARC_TEST_SHOTS_DIR) { const r = await b.evaluate(`(() => { const x = document.querySelector('.board-tools').getBoundingClientRect(); return { x: x.left, y: x.top, width: x.width, height: x.height }; })()`); const shot = await b.send("Page.captureScreenshot", { format: "png", clip: { ...r, scale: 1 } }); require("fs").writeFileSync(path.join(process.env.JARC_TEST_SHOTS_DIR, c.shot), Buffer.from(shot.result.data, "base64")); }
        }
      }
      await b.viewport({ width: 1440, height: 860 }); await view("Main Table");
    });
  }

  test("collapsed Person and Group by (icon only) get no hover text either", async () => {
    let done = false;
    for (const w of [760, 740, 720, 700, 680, 660, 640]) {
      await b.viewport({ width: w, height: 860 }); await sleep(250);
      const s = await b.evaluate(`(() => { const p = document.querySelector('.board-tools [data-menu="people"]'), g = document.querySelector('.board-tools [data-menu="groupby"]'); const vis = (el) => !!el && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0; return { p: vis(p) && !/\\p{L}/u.test(p.innerText), g: vis(g) && !/\\p{L}/u.test(g.innerText) }; })()`);
      if (s.p && s.g) { done = true; break; }
    }
    assert.ok(done, "a width where both show only their icons");
    for (const sel of ['.board-tools [data-menu="people"]', '.board-tools [data-menu="groupby"]']) { await hover(sel); assert.equal(await tooltips(), 0, `${sel}: no hover text`); await away(); }
    await b.viewport({ width: 1440, height: 860 });
  });

  test("an icon whose text isn't visible (data-tooltip, as the collapsed sidebar's) still gets its one bubble", async () => {
    // A probe in the app's root, shaped as a collapsed sidebar item: an icon, its text hidden, a data-tooltip, no title.
    await b.evaluate("(() => { const x = document.createElement('button'); x.id = 'probe-tip'; x.type = 'button'; x.dataset.tooltip = 'Home'; x.setAttribute('aria-label', 'Home'); x.style.cssText = 'position:fixed;left:600px;top:400px;width:40px;height:40px;z-index:9999'; x.innerHTML = '<span style=\"display:none\">Home</span>'; document.querySelector('#app').append(x); })()");
    await hover("#probe-tip");
    assert.deepEqual(await b.evaluate("[...document.querySelectorAll('.ui-tooltip')].map((t) => t.textContent)"), ["Home"]);
    await away();
    assert.equal(await tooltips(), 0, "gone when the pointer leaves");
    // The same button with visible text: no bubble (nothing to add).
    await b.evaluate("(() => { const x = document.querySelector('#probe-tip'); x.innerHTML = 'Home'; x.style.width = '80px'; })()");
    await hover("#probe-tip"); assert.equal(await tooltips(), 0, "visible text: no bubble"); await away();
    await b.evaluate("document.querySelector('#probe-tip').remove()");
  });
});
