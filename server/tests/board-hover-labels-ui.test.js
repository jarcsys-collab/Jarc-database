// Board controls show their hover state, not a text bubble repeating the action (REAL app, headless browser, fake MongoDB):
// with a real pointer over Person, Filter, Sort, Hide, Group by and the view controls, no app tooltip (.ui-tooltip) appears and
// none of them carries a native title (the browser's own bubble, which a DOM-only check of custom tooltips would miss); each
// keeps an accessible name; keyboard focus shows no bubble either; clicks and Enter still open their menus. Icon-only action
// buttons (bell, ⋯, star, ×, prev/next, delete, remove, toggles, collapsed sidebar icons, nav toggle) get no hover text either
// and keep their names (aria-label). Only visible text that is cut short (a long board name) shows its full text in the app's
// tooltip. Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");
const { checkInteractable, realClick, realKey, summary } = require("./support/interactable");

const BROWSER = findBrowser();
const ADMIN = "0d0d0d0d-0000-4000-8000-0000000000d1";
const COLUMNS = [{ key: "serial", label: "Name", type: "text", required: true }, { key: "state", label: "Status", type: "status", options: ["Open", "Done"] }, { key: "who", label: "Owner", type: "owner" }];
const LONG = "Long synthetic board name that cannot fit in the sidebar width at all";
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
    await api("POST", `/workspaces/${ws.id}/boards`, { name: LONG, columns: COLUMNS });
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
    // Icon-only controls: named by aria-label, no title, no bubble (more of them in the next test).
    for (const sel of ['.board-tools [data-action="view-filter"]', '.board-tools [data-action="view-overflow"]']) {
      assert.ok(await b.evaluate(`!!document.querySelector(${JSON.stringify(sel)}).getAttribute('aria-label')`), `${sel}: named`);
      assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(sel)}).getAttribute('title')`), null, `${sel}: no title`);
      await hover(sel); assert.equal(await tooltips(), 0, `${sel}: no bubble`); await away();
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

  // One control as the app draws it: present and drawn, under the pointer at its centre, no native title (on it or inside it),
  // a non-empty accessible name (aria-label, else its visible text), and no app tooltip after a real pointer hover.
  const noHint = async (sel, what, name) => {
    const p = await b.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; el.scrollIntoView({ block: "nearest", inline: "nearest" }); const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      return { title: el.getAttribute("title"), nested: el.querySelectorAll("[title]").length, name: (el.getAttribute("aria-label") || el.innerText || "").trim(), x, y, w: r.width, hit: el.contains(document.elementFromPoint(x, y)), at: (document.elementFromPoint(x, y)?.outerHTML || "").slice(0, 120) }; })()`);
    assert.ok(p, `${what}: present`); assert.ok(p.w > 0, `${what}: drawn`); assert.ok(p.hit, `${what}: under the pointer (${Math.round(p.x)},${Math.round(p.y)} is ${p.at})`);
    assert.equal(p.title, null, `${what}: no native title`); assert.equal(p.nested, 0, `${what}: no title inside it`);
    if (name) assert.match(p.name, name, `${what}: accessible name "${p.name}"`); else assert.ok(p.name.length > 1, `${what}: accessible name "${p.name}"`);
    await b.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y, button: "none" }); await sleep(700);
    assert.deepEqual(await b.evaluate("[...document.querySelectorAll('.ui-tooltip')].map((t) => t.textContent)"), [], `${what}: no hover text`);
    await away();
  };

  test("icon-only action buttons named by aria-label get no hover text (board header, toolbar, groups, filters)", async () => {
    await b.viewport({ width: 1440, height: 860 }); await sleep(200);
    // The bell with an unread count (only a number is visible).
    await b.evaluate(`(() => { const bell = document.querySelector('[data-action="notifications"]'); if (!bell.querySelector('b')) { const n = document.createElement('b'); n.textContent = '3'; bell.append(n); } })()`);
    await noHint('[data-action="notifications"]', "Notifications bell", /^Notifications$/);
    await noHint('.board-actions [data-action="board-menu"]', "board ⋯ Actions", /^More board actions$/);
    await noHint('.board-actions [data-action="toggle-favorite"]', "Favorite star", /^Favorite board$/);
    await noHint('.board-actions [data-action="copy-board-link"]', "Copy board link", /^Copy board link$/);
    await noHint('.board-tools [data-action="toolbar-menu"][data-menu="new"]', "New-record ▾", /^More ways to create$/);
    await noHint('.board-tools [data-action="view-filter"]', "Advanced filters ▾", /^Advanced filters/);
    await noHint('.board-tools [data-action="view-overflow"]', "More view options ⋯", /^More view options$/);
    await noHint(".group-toggle", "group toggle", /^(Collapse|Expand) /);
    // The view-tab menu (on the open saved view).
    await b.evaluate(`[...document.querySelectorAll('.view-tabs [role=tab]')].find((x) => x.textContent.includes("Narrow"))?.click()`); await sleep(400);
    await noHint(".view-tabs .view-tab-menu[data-action=view-menu]", "view-tab menu", /^Options for the Narrow view$/);
    // Advanced filters: remove condition and remove group.
    await b.evaluate("document.querySelector('.view-tabs [data-action=main-table]').click()"); await sleep(400);
    const r = await checkInteractable(b, '.board-tools [data-action="view-filter"]'); await realClick(b, r.center.x, r.center.y);
    assert.ok(await b.waitFor("!!document.querySelector('form.view-filter-panel')", 3000));
    const add = await checkInteractable(b, "form.view-filter-panel [data-action=view-filter-add][data-path=r]"); await realClick(b, add.center.x, add.center.y); await sleep(200);
    const addGroup = await checkInteractable(b, "form.view-filter-panel [data-action=view-filter-add-group][data-path=r]"); await realClick(b, addGroup.center.x, addGroup.center.y); await sleep(200);
    await noHint("form.view-filter-panel [data-action=view-filter-remove]", "Remove condition", /^Remove this condition$/);
    await noHint("form.view-filter-panel [data-action=view-filter-remove-group]", "Remove group", /^Remove this group$/);
    await realKey(b, "Escape"); await sleep(200);
    // Back to Main Table from the archived records (the × on the Archived tab).
    await b.evaluate("(() => { const x = document.createElement('button'); x.type = 'button'; x.id = 'probe-archived'; x.dataset.action = 'archived-view'; x.hidden = true; document.querySelector('#app').append(x); x.click(); x.remove(); })()");
    assert.ok(await b.waitFor("!!document.querySelector('.archived-tab [data-action=main-table]')", 3000), "archived records open");
    await noHint(".archived-tab [data-action=main-table]", "Back to Main Table ×", /^Close archived records$/);
    await b.evaluate("document.querySelector('.archived-tab [data-action=main-table]').click()"); await sleep(400);
  });

  test("record drawer (Prev/Next, Delete, Close ×) and Home (Pin star, Dismiss tip): no hover text", async () => {
    await b.evaluate("document.querySelector('.row-open-button[data-action=edit]').click()");
    assert.ok(await b.waitFor("!!document.querySelector('[data-action=adjacent-record][data-direction=\"1\"]')", 5000), "the record opens");
    await noHint('[data-action=adjacent-record][data-direction="-1"]', "Previous record", /^Previous record$/);
    await noHint('[data-action=adjacent-record][data-direction="1"]', "Next record", /^Next record$/);
    await noHint('[data-action=delete][aria-label="Delete record"]', "Delete record", /^Delete record$/);
    const close = await b.evaluate("(() => { const all = [...document.querySelectorAll('[data-action=close-overlay][aria-label=Close]')].filter((x) => x.getBoundingClientRect().width > 0); if (!all.length) return false; all.at(-1).id = 'probe-close'; return true; })()");
    assert.ok(close, "the drawer's Close ×");
    await noHint("#probe-close", "Close ×", /^Close$/);
    await realKey(b, "Escape"); await sleep(300);
    await b.evaluate("document.querySelector('[data-action=nav][data-screen=home]').click()");
    assert.ok(await b.waitFor("!!document.querySelector('.home-content')", 5000), "Home opens");
    await noHint('[data-action="favorite-board"]', "Pin star", /^(Pin|Unpin) /);
    if (await b.evaluate("!!document.querySelector('[data-action=dismiss-hint]')")) await noHint("[data-action=dismiss-hint]", "Dismiss tip", /^Dismiss keyboard tip$/);
    else assert.fail("the keyboard tip is shown to a new user");
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.getAttribute("data-tooltip") === "Hover board")?.click()`);
    assert.ok(await b.waitFor("!!document.querySelector('.board-tools [data-menu=groupby]')", 10000), "back on the board");
    await sleep(300);
  });

  test("collapsed sidebar icons and the phone nav toggle: names kept, no hover text; a cut-short board name still shows in full", async () => {
    await b.viewport({ width: 1440, height: 860 }); await sleep(200);
    // A long board name in the expanded sidebar is cut short: its explicit data-tooltip still shows the full name (once).
    const tree = `#sidebar .tree-item[data-tooltip="${LONG}"]`;
    assert.ok(await b.evaluate(`(() => { const t = document.querySelector(${JSON.stringify(tree)}); return !!t && [t, ...t.querySelectorAll("*")].some((el) => el.scrollWidth > el.clientWidth + 1); })()`), "the long name is cut short");
    await hover(tree);
    assert.deepEqual(await b.evaluate("[...document.querySelectorAll('.ui-tooltip')].map((t) => t.textContent)"), [LONG], "the full name, once");
    await away(); assert.equal(await tooltips(), 0, "gone when the pointer leaves");
    // A short name that fits: nothing.
    await hover(`#sidebar .tree-item[data-tooltip="Hover board"]`); assert.equal(await tooltips(), 0, "a name that fits: no bubble"); await away();
    await noHint('[data-action="collapse-nav"]', "Collapse sidebar", /^Collapse sidebar$/);
    await b.evaluate("document.querySelector('[data-action=collapse-nav]').click()");
    assert.ok(await b.waitFor("document.body.classList.contains('nav-collapsed')", 3000), "the sidebar collapses");
    await sleep(400);
    // Collapsed on a desktop, the sidebar slides away (no icon rail) and the top bar's menu button brings it back.
    await noHint(".topbar .nav-toggle", "nav toggle (collapsed sidebar)", /^(Open|Close) navigation$/);
    await b.evaluate("document.querySelector('.topbar .nav-toggle').click()");
    assert.ok(await b.waitFor("!document.body.classList.contains('nav-collapsed')", 3000), "the sidebar expands again");
    await sleep(400);
    // The sidebar's icon buttons, named by aria-label now that no title or bubble names them.
    for (const [sel, name] of [['[data-action=nav][data-screen=home]', /^Home$/], ['[data-action=nav][data-screen=mywork]', /^My work$/], ['[data-action=nav][data-screen=integrations]', /^Integrations$/], ['.sidebar-settings[data-action=settings]', /^Settings$/], ['.sidebar-settings[data-action=shortcuts]', /^Keyboard shortcuts$/], ['.workspace-heading [data-action=create-workspace]', /^Create workspace$/]]) {
      await noHint(sel, `sidebar ${sel}`, name);
    }
    await b.viewport({ width: 390, height: 800 }); await sleep(400);
    await noHint(".topbar .nav-toggle", "nav toggle", /^(Open|Close) navigation$/);
    await b.viewport({ width: 1440, height: 860 }); await sleep(300);
  });

  test("the hover rule itself: an icon-only button named only by aria-label gets nothing (as Fabric Clear search and API-key Remove)", async () => {
    // Fabric Data and the API-key wizard aren't open in this suite: two probes in the app's root, drawn as those buttons are
    // (icon only, aria-label, no title), check the one rule both now follow.
    await b.evaluate(`(() => { for (const [id, cls, label, top] of [["probe-fx-clear", "fx-btn fx-btn--icon fx-search__clear", "Clear search", 380], ["probe-key-remove", "icon-button apikey-remove", "Remove Synthetic board", 440]]) {
      const x = document.createElement("button"); x.type = "button"; x.id = id; x.className = cls; x.setAttribute("aria-label", label); x.style.cssText = "position:fixed;left:600px;top:" + top + "px;width:40px;height:40px;z-index:9999"; x.innerHTML = '<svg width="16" height="16" aria-hidden="true"><path d="M2 2l12 12"/></svg>'; document.querySelector("#app").append(x); } })()`);
    await noHint("#probe-fx-clear", "Clear search (Fabric) probe", /^Clear search$/);
    await noHint("#probe-key-remove", "API-key Remove probe", /^Remove Synthetic board$/);
    await b.evaluate("document.querySelector('#probe-fx-clear').remove(); document.querySelector('#probe-key-remove').remove();");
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

  test("data-tooltip shows only for visible text that is cut short: hidden text or text that fits gets nothing", async () => {
    // A probe in the app's root: an icon, its text hidden, a data-tooltip, no title (as a collapsed sidebar item): no bubble.
    await b.evaluate("(() => { const x = document.createElement('button'); x.id = 'probe-tip'; x.type = 'button'; x.dataset.tooltip = 'Home'; x.setAttribute('aria-label', 'Home'); x.style.cssText = 'position:fixed;left:600px;top:400px;width:40px;height:40px;z-index:9999'; x.innerHTML = '<span style=\"display:none\">Home</span>'; document.querySelector('#app').append(x); })()");
    await hover("#probe-tip"); assert.equal(await tooltips(), 0, "hidden text: no bubble"); await away();
    // Visible text that fits: no bubble.
    await b.evaluate("(() => { const x = document.querySelector('#probe-tip'); x.innerHTML = 'Home'; x.style.width = '80px'; })()");
    await hover("#probe-tip"); assert.equal(await tooltips(), 0, "visible text: no bubble"); await away();
    // Visible text cut short (ellipsis): the full text, once.
    await b.evaluate("(() => { const x = document.querySelector('#probe-tip'); x.dataset.tooltip = 'A synthetic name far too long for this button'; x.innerHTML = '<span style=\"display:block;overflow:hidden;white-space:nowrap;text-overflow:ellipsis\">A synthetic name far too long for this button</span>'; })()");
    await hover("#probe-tip");
    assert.deepEqual(await b.evaluate("[...document.querySelectorAll('.ui-tooltip')].map((t) => t.textContent)"), ["A synthetic name far too long for this button"]);
    await away(); assert.equal(await tooltips(), 0, "gone when the pointer leaves");
    await b.evaluate("document.querySelector('#probe-tip').remove()");
  });
});
