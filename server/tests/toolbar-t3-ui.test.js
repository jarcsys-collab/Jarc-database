// T3 toolbar in the REAL app in a headless browser, on the fake MongoDB (test server, synthetic data only). Controls are checked with
// the shared interactable helper (support/interactable.js): visible, sized, inside the viewport, not covered, focusable, used with a
// REAL pointer click / tap and REAL keys.
//   - Sort: a panel anchored under Sort with up to four levels (Add sort level stops at four); Apply sorts by every level; the badge is
//     the number of levels; on Main Table nothing is saved (no board request; the board's manualOrder is unchanged) and a reload
//     starts unsorted; in a view, Save to this view stores the levels (orderBy + sortKey) and they come back after a reload;
//   - keyboard: Enter opens Sort, Tab stays inside, Escape closes it and focus returns to Sort;
//   - responsive, light and dark, at 1440 / 1100 / 1024 / 768 / 390: one toolbar row from 768 up, labels collapse to icons in the
//     order Group by, Hide, Sort, each icon-only button keeps a tooltip (title) and a name (aria-label), no sideways scroll; on a
//     390 px phone the toolbar is New, Search, Filter, Sort and ⋯, Person / Hide / Group by are reached from ⋯, and the Sort panel,
//     ⋯ and Hide open as bottom sheets; badges readable in both themes;
//   - the Quick filters panel marks a chosen value with a check mark (T2 showed a mis-encoded "¹3").
// Skipped when no Chrome or Edge is installed. One headless browser for the whole file.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");
const { verifyControl, checkInteractable, realClick, realTap, realKey, summary } = require("./support/interactable");

const BROWSER = findBrowser();
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "state", label: "State", type: "status", options: ["Open", "Done"] }, { key: "prio", label: "Priority", type: "priority" },
  { key: "qty", label: "Qty", type: "number" }, { key: "owner", label: "Owner", type: "owner" }, { key: "notes", label: "Notes", type: "text" }];
const TARA = "0d0d0d0d-0000-4000-8000-0000000000d1";
const ROWS = Array.from({ length: 12 }, (_, i) => ({ serial: `Job ${String(i + 1).padStart(2, "0")}`, state: ["Open", "Done"][i % 2], prio: ["High", "Low"][(i >> 1) % 2], qty: [3, 1, 2][i % 3], notes: "n" }));
const collator = new Intl.Collator(undefined, { numeric: true });
const sortedBy = (levels) => [...ROWS].sort((a, b) => { for (const s of levels) { const c = collator.compare(String(a[s.key]), String(b[s.key])); if (c) return s.dir === "desc" ? -c : c; } return 0; }).map((r) => r.serial);
const contrast = (a, b) => { const lum = (c) => { const [r, g, bl] = c.match(/[\d.]+/g).slice(0, 3).map(Number).map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * bl; }; const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };

describe("T3 toolbar: multi-level sort, Hide, responsive, dark (real app, headless browser)", { timeout: 300000, skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b, board;
  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken } ${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); return { status: r.status, body: await r.json() }; })()`);
  const signIn = (oid, name, admin) => b.evaluate(`(async () => { const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=${oid}&name=${name}&email=${name}@example.invalid&admin=${admin ? 1 : 0}&nonce=" + start.nonce)).json(); await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) }); })()`);
  const items = () => b.evaluate("[...document.querySelectorAll('tr[data-record-context] td[data-column-key=serial]')].map((td) => td.textContent.trim())");
  const press = async (sel, what, { touch = false } = {}) => { const r = await checkInteractable(b, sel); assert.equal(r.ok, true, `${what}: ${JSON.stringify(summary(r))}`); if (touch) await realTap(b, r.center.x, r.center.y); else await realClick(b, r.center.x, r.center.y); await sleep(220); };
  const usable = async (sel, expect, what, options = {}) => { const r = await verifyControl(b, sel, { click: true, expect, ...options }); assert.equal(r.ok, true, `${what}: ${JSON.stringify(summary(r))}`); };
  const openBoard = async (width, height = 820) => {
    await b.open(`${base}/`, { width, height });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000), "app shown");
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes("T3 board"))?.click()`);
    assert.ok(await b.waitFor("document.querySelectorAll('tr[data-record-context]').length === 12", 8000), "12 rows");
    await sleep(250);
  };
  const theme = async (t) => { await b.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(t)}`); await sleep(150); };
  const setLevel = (i, key, dir) => b.evaluate(`(() => { const row = document.querySelectorAll('#overlay-root .sort-panel .sort-level')[${i}]; const [k, d] = row.querySelectorAll('select'); k.value = ${JSON.stringify(key)}; d.value = ${JSON.stringify(dir)}; k.dispatchEvent(new Event('change', { bubbles: true })); d.dispatchEvent(new Event('change', { bubbles: true })); return [k.value, d.value]; })()`);
  const stats = async () => (await b.evaluate("(async () => (await fetch('/__test/stats')).json())()")).log;

  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port)], { stdio: "ignore" });
    await waitForServer(base, { child: server });
    b = await launch(BROWSER);
    await b.open(`${base}/api/v1/health`, { width: 1440 });
    await signIn(TARA, "tara", true);
    const ws = (await api("POST", "/workspaces", { name: "T3" })).body.workspace;
    board = (await api("POST", `/workspaces/${ws.id}/boards`, { name: "T3 board", columns: COLUMNS })).body.board;
    assert.equal((await api("POST", `/boards/${board.id}/records/batch`, { records: ROWS.map((values) => ({ values })) })).status, 201);
    board = (await api("GET", `/boards/${board.id}`)).body.board;
    assert.equal((await api("PATCH", `/boards/${board.id}`, { expectedVersion: board.version, manualOrder: true, savedViews: [{ name: "Work", state: { view: "table" } }] })).status, 200);
    board = (await api("GET", `/boards/${board.id}`)).body.board;
  });
  after(async () => { await b?.close(); server?.kill(); });

  test("Sort, light and dark: four levels at most, applied in order; badge = levels; Main Table saves nothing and the board's own order is untouched", async () => {
    await openBoard(1440);
    const own = await items();
    for (const t of ["light", "dark"]) {
      await theme(t);
      await usable('.board-tools [data-action="sort"]', "!!document.querySelector('#overlay-root .sort-panel')", `${t}: Sort opens its panel; Escape closes it`);
    }
    await theme("light");
    await press('.board-tools [data-action="sort"]', "Sort");
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .sort-panel .sort-level')", 3000));
    const geo = await b.evaluate("(() => { const p = document.querySelector('.sort-panel').getBoundingClientRect(), a = document.querySelector('.board-tools [data-action=sort]').getBoundingClientRect(); return { below: p.top >= a.bottom - 1 && p.top - a.bottom < 16, inside: p.left >= 0 && p.right <= innerWidth && p.bottom <= innerHeight }; })()");
    assert.deepEqual(geo, { below: true, inside: true }, "anchored under Sort, inside the viewport");
    for (let n = 1; n < 4; n += 1) { await press('#overlay-root [data-action="sort-add-level"]', `Add sort level ${n + 1}`); assert.equal(await b.evaluate("document.querySelectorAll('#overlay-root .sort-level').length"), n + 1); }
    assert.equal(await b.evaluate("document.querySelector('#overlay-root [data-action=sort-add-level]').disabled"), true, "Add sort level stops at four");
    assert.equal(await b.evaluate("document.querySelector('#overlay-root .sort-level-count').textContent"), "4 of 4 levels");
    const levels = [{ key: "state", dir: "asc" }, { key: "prio", dir: "desc" }, { key: "qty", dir: "asc" }, { key: "serial", dir: "desc" }];
    for (const [i, s] of levels.entries()) assert.deepEqual(await setLevel(i, s.key, s.dir), [s.key, s.dir]);
    const before = (await stats()).length;
    await press('#overlay-root .sort-panel .button.primary', "Apply");
    assert.ok(await b.waitFor("!document.querySelector('#overlay-root .sort-panel')", 3000), "the panel closes");
    assert.deepEqual(await items(), sortedBy(levels), "rows in the order of all four levels");
    assert.equal(await b.evaluate("document.querySelector('.board-tools [data-action=sort] .tool-count')?.textContent"), "4");
    assert.equal(await b.evaluate("document.querySelector('.board-tools [data-action=sort]').getAttribute('aria-label')"), "Sort, 4 active");
    await sleep(600);
    const sent = (await stats()).slice(before);
    assert.deepEqual(sent.filter((l) => /^(PATCH|PUT|POST) /.test(l)).filter((l) => !/user-state|preferences|\/me\b/.test(l)), [], `Main Table: no board change is sent (${sent.join(", ")})`);
    assert.equal((await api("GET", `/boards/${board.id}`)).body.board.manualOrder, true, "the board's shared manual order is unchanged");
    // Reopening the panel shows the four levels; removing one leaves three.
    await press('.board-tools [data-action="sort"]', "Sort again");
    assert.equal(await b.evaluate("document.querySelectorAll('#overlay-root .sort-level').length"), 4);
    await press('#overlay-root [data-action="sort-remove-level"][data-index="3"]', "Remove level 4");
    await press('#overlay-root .sort-panel .button.primary', "Apply three");
    assert.deepEqual(await items(), sortedBy(levels.slice(0, 3)));
    assert.equal(await b.evaluate("document.querySelector('.board-tools [data-action=sort] .tool-count')?.textContent"), "3");
    // Main Table's sort lasts for this session only.
    await openBoard(1440);
    assert.deepEqual(await items(), own, "after a reload Main Table shows the board's own order");
    assert.equal(await b.evaluate("!!document.querySelector('.board-tools [data-action=sort] .tool-count')"), false);
  });

  test("a view: Save to this view stores the levels (orderBy + sortKey) and they come back after a reload", async () => {
    await openBoard(1440);
    await b.evaluate(`[...document.querySelectorAll('.view-tabs [role=tab]')].find((x) => x.textContent.includes("Work"))?.click()`);
    assert.ok(await b.waitFor("document.querySelector('.view-tab.active')?.textContent.includes('Work')", 5000));
    await press('.board-tools [data-action="sort"]', "Sort");
    await press('#overlay-root [data-action="sort-add-level"]', "Add a level");
    const levels = [{ key: "qty", dir: "desc" }, { key: "serial", dir: "asc" }];
    for (const [i, s] of levels.entries()) await setLevel(i, s.key, s.dir);
    await press('#overlay-root [data-action="sort-save"]', "Save to this view");
    assert.deepEqual(await items(), sortedBy(levels));
    let state = null;
    for (let i = 0; i < 40 && !state?.orderBy; i += 1) { state = (await api("GET", `/boards/${board.id}`)).body.board.savedViews.find((v) => v.name === "Work").state; await sleep(100); }
    assert.deepEqual(state.orderBy, levels, "stored as orderBy"); assert.deepEqual([state.sortKey, state.sortDirection], ["qty", "desc"], "the first level also as sortKey (older releases)");
    await openBoard(1440);
    await b.evaluate(`[...document.querySelectorAll('.view-tabs [role=tab]')].find((x) => x.textContent.includes("Work"))?.click()`);
    assert.ok(await b.waitFor("document.querySelector('.view-tab.active')?.textContent.includes('Work')", 5000)); await sleep(300);
    assert.deepEqual(await items(), sortedBy(levels), "the view opens sorted");
    assert.equal(await b.evaluate("document.querySelector('.board-tools [data-action=sort] .tool-count')?.textContent"), "2");
    assert.equal(await b.evaluate("!!document.querySelector('[data-action=save-active-view]')"), false, "not shown as changed");
  });

  test("keyboard: Enter opens Sort, Tab stays inside the panel, Escape closes it and focus returns to Sort", async () => {
    await openBoard(1440);
    await b.evaluate("document.querySelector('.board-tools [data-action=sort]').focus()");
    await b.key("Enter"); // a real Enter key press (with its character, as a keyboard sends it)
    assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .sort-panel')", 3000), "Enter opens it");
    assert.equal(await b.evaluate("document.querySelector('.board-tools [data-action=sort]').getAttribute('aria-expanded')"), "true");
    for (let i = 0; i < 14; i += 1) { await realKey(b, "Tab"); assert.equal(await b.evaluate("!!document.activeElement.closest('#overlay-root .sort-panel')"), true, `Tab ${i + 1} stays in the panel`); }
    await realKey(b, "Escape");
    assert.ok(await b.waitFor("!document.querySelector('#overlay-root .sort-panel')", 3000), "Escape closes it");
    assert.ok(await b.waitFor("document.activeElement?.dataset?.action === 'sort'", 2000), "focus is back on Sort");
  });

  test("responsive, light and dark: one row from 768 up; labels collapse Group by → Hide → Sort with tooltips and names; no sideways scroll", async () => {
    const seen = {};
    for (const width of [1440, 1100, 1024, 768]) {
      await openBoard(width);
      for (const t of ["light", "dark"]) {
        await theme(t);
        const r = await b.evaluate(`(() => { const tools = document.querySelector('.board-tools'), shown = (el) => !!el && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0;
          const label = (sel) => shown(document.querySelector(sel + ' .tool-label'));
          const ctl = [...tools.querySelectorAll('.tool-button, .search-field, .compact-primary, .split-toggle, [data-action=view-overflow]')].filter(shown);
          return { rows: new Set(ctl.map((e) => Math.round(e.getBoundingClientRect().top))).size, sideways: document.documentElement.scrollWidth > innerWidth,
            labels: { group: label('.board-tools .groupby-button'), hide: label('.board-tools .hide-button'), sort: label('.board-tools .sort-button') },
            named: ['.groupby-button', '.hide-button', '.sort-button'].map((s) => { const el = tools.querySelector(s); return !el.hasAttribute('title') && !!el.getAttribute('aria-label'); }) }; })()`);
        assert.equal(r.rows, 1, `${width} ${t}: one toolbar row`); assert.equal(r.sideways, false, `${width} ${t}: no sideways scroll`);
        assert.deepEqual(r.named, [true, true, true], `${width}: Group by, Hide, Sort keep an accessible name and no hover bubble (owner's hover-label cleanup)`);
        if (!r.labels.hide) assert.equal(r.labels.group, false, `${width}: Hide collapses only after Group by`);
        if (!r.labels.sort) assert.equal(r.labels.hide, false, `${width}: Sort collapses only after Hide`);
        seen[width] = r.labels;
        for (const sel of ['.board-tools [data-action="sort"]', '.board-tools [data-action="column-picker"]', '.board-tools [data-menu="groupby"]', '.board-tools [data-menu="filter"]', '.board-tools [data-action="view-overflow"]']) {
          const c = await checkInteractable(b, sel); assert.equal(c.ok, true, `${width} ${t}: ${sel} ${JSON.stringify(summary(c))}`);
        }
      }
    }
    assert.deepEqual(seen[1440], { group: true, hide: true, sort: true }, "1440: every label");
    assert.equal(seen[1100].group, false, "1100 (sidebar open): Group by is an icon");
    assert.deepEqual(seen[768], { group: false, hide: false, sort: false }, "768: all three are icons");
  });

  test("390 px phone, light and dark: New, Search, Filter, Sort and ⋯; Person / Hide / Group by from ⋯; Sort, ⋯ and Hide are bottom sheets; badges readable", async () => {
    await openBoard(390, 800);
    for (const t of ["light", "dark"]) {
      await theme(t);
      const shown = await b.evaluate("(() => { const v = (s) => { const el = document.querySelector('.board-tools ' + s); return !!el && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0; }; return { newRecord: v('[data-action=open-form]'), search: v('.search-field'), filter: v('[data-menu=filter]'), sort: v('[data-action=sort]'), more: v('[data-action=view-overflow]'), person: v('[data-menu=people]'), hide: v('[data-action=column-picker]'), group: v('[data-menu=groupby]'), sideways: document.documentElement.scrollWidth > innerWidth }; })()");
      assert.deepEqual(shown, { newRecord: true, search: true, filter: true, sort: true, more: true, person: false, hide: false, group: false, sideways: false }, `${t}: the phone toolbar`);
      await usable('.board-tools [data-action="sort"]', "!!document.querySelector('#overlay-root .sort-panel')", `${t}: Sort by tap`, { click: "touch" });
      await press('.board-tools [data-action="sort"]', `${t}: Sort`, { touch: true });
      const sheet = await b.evaluate("(() => { const p = document.querySelector('#overlay-root .sort-panel').getBoundingClientRect(); return Math.round(p.left) === 0 && Math.round(p.right) === innerWidth && Math.abs(p.bottom - innerHeight) < 2; })()");
      assert.equal(sheet, true, `${t}: Sort is a bottom sheet`);
      await press('#overlay-root .sort-panel .button.primary', `${t}: Apply`, { touch: true });
      const badge = await b.evaluate("(() => { const s = getComputedStyle(document.querySelector('.board-tools [data-action=sort] .tool-count')); return { fg: s.color, bg: s.backgroundColor }; })()");
      assert.ok(contrast(badge.fg, badge.bg) >= 4.5, `${t}: the Sort badge is readable (${badge.fg} on ${badge.bg})`);
      // ⋯ holds Person, Hide and Group by on a phone; each opens as a bottom sheet.
      for (const [item, opens] of [['[data-action="column-picker"]', ".column-picker"], ['[data-menu="groupby"]', ".toolbar-menu-popover"], ['[data-menu="people"]', ".toolbar-menu-popover"]]) {
        await press('.board-tools [data-action="view-overflow"]', `${t}: ⋯`, { touch: true });
        assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .view-overflow')", 3000));
        assert.equal(await b.evaluate("(() => { const p = document.querySelector('#overlay-root .view-overflow').getBoundingClientRect(); return Math.round(p.left) === 0 && Math.abs(p.bottom - innerHeight) < 2; })()"), true, `${t}: ⋯ is a bottom sheet`);
        await press(`#overlay-root .view-overflow ${item}`, `${t}: ⋯ → ${item}`, { touch: true });
        assert.ok(await b.waitFor(`!!document.querySelector('#overlay-root ${opens}')`, 3000), `${t}: ${item} opens`);
        assert.equal(await b.evaluate(`(() => { const p = document.querySelector('#overlay-root ${opens}').getBoundingClientRect(); return Math.round(p.left) === 0 && Math.round(p.right) === innerWidth && Math.abs(p.bottom - innerHeight) < 2; })()`), true, `${t}: ${item} is a bottom sheet`);
        await realKey(b, "Escape"); await sleep(200);
        assert.equal(await b.evaluate("document.querySelector('#overlay-root').children.length"), 0, `${t}: Escape closes it`);
      }
      await b.evaluate("document.querySelector('[data-action=clear-sort]')?.click()");
    }
  });

  test("Quick filters: a chosen value shows a check mark (not the mis-encoded '¹3' of T2), light and dark", async () => {
    await openBoard(1440);
    for (const t of ["light", "dark"]) {
      await theme(t);
      await press('.board-tools [data-menu="filter"]', `${t}: Filter`);
      assert.ok(await b.waitFor("!!document.querySelector('.quick-filter-panel [data-action=qf-value][data-key=state]')", 4000));
      await press('.quick-filter-panel [data-action=qf-value][data-key="state"][data-value="Open"]', `${t}: Open`);
      const mark = await b.evaluate("(() => { const el = document.querySelector('.quick-filter-panel [data-action=qf-value][data-key=state][data-value=Open]'); const s = getComputedStyle(el, '::before'); const box = getComputedStyle(el); return { content: s.content, fg: s.color, bg: box.backgroundColor, panel: getComputedStyle(document.querySelector('.quick-filter-panel')).backgroundColor }; })()");
      assert.equal(mark.content, '"✓"', `${t}: a check mark`);
      await press('.quick-filter-panel [data-action=qf-value][data-key="state"][data-value="Open"]', `${t}: Open off`);
      await realKey(b, "Escape"); await sleep(200);
    }
  });
});
