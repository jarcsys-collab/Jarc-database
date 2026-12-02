// T1 toolbar in the REAL app in a headless browser, on the fake MongoDB (test server, synthetic data only). Every control is
// checked with the shared interactable helper (support/interactable.js): really visible, sized, inside the viewport, not
// covered (sticky headers, overlays), focusable, opened with a REAL pointer click and closed with a REAL Escape key.
//   - desktop 1440 px, light and dark: the order New record → Search → Person → Filter | ▾ → Sort → Hide → Group by → ⋯ in one
//     row; each opens its panel; no "Filter conditions…" in the Views bar; Forms lives in ⋯;
//   - the one filter: Status (quick panel) + two people (Person, "Me" first) + a column-header filter, shown as chips and as
//     the Filter badge (conditions, never records); the ▾ opens the advanced conditions as a panel anchored under it; a
//     group joined by "any of these" added there shows in the quick panel as "+ N advanced conditions"; Quick filters
//     (from the advanced panel) and back keep every condition; Clear all clears them;
//   - keyboard: the ▾ opens with Enter, Tab stays inside, Escape closes and nothing changes; limits: 25 conditions disable
//     "Add condition";
//   - a legacy view (status / personFilter / quickFilter / T0 columnFilter) opens with the same records, unchanged;
//   - a 390 px phone, light and dark: Person, Filter and ▾ reachable, the advanced panel (full width minus 12 px, at the bottom) inside the
//     viewport with Apply reachable, no sideways scroll.
// Skipped when no Chrome or Edge is installed. One headless browser for the whole file.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");
const { verifyControl, checkInteractable, realClick, realTap, realKey, summary } = require("./support/interactable");

const BROWSER = findBrowser();
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "state", label: "State", type: "status", options: ["Open", "Done"] }, { key: "owner", label: "Owner", type: "owner" }, { key: "notes", label: "Notes", type: "text" }];
const TARA = "0d0d0d0d-0000-4000-8000-0000000000a1", ANA = "0d0d0d0d-0000-4000-8000-0000000000a2";

describe("T1 toolbar (real app, headless browser)", { timeout: 240000, skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b, board, me, ana;
  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken } ${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); return { status: r.status, body: await r.json() }; })()`);
  const rows = () => b.evaluate("document.querySelectorAll('tr[data-record-context]').length");
  const waitRows = async (n, what) => assert.ok(await b.waitFor(`document.querySelectorAll('tr[data-record-context]').length === ${n}`, 6000), `${what}: ${n} rows (has ${await rows()})`);
  const signIn = (oid, name, admin) => b.evaluate(`(async () => { const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=${oid}&name=${name}&email=${name}@example.invalid&admin=${admin ? 1 : 0}&nonce=" + start.nonce)).json(); await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) }); })()`);
  // A control must pass the whole interactable check, then a real click must open what it opens and a real Escape close it.
  // On the phone (touch emulation) the real input is a tap.
  const usable = async (sel, expect, what, options = {}) => { const r = await verifyControl(b, sel, { click: true, expect, ...options }); assert.equal(r.ok, true, `${what}: ${JSON.stringify(summary(r))}`); return r; };
  const press = async (sel, what, { touch = false } = {}) => { const r = await checkInteractable(b, sel); assert.equal(r.ok, true, `${what}: ${JSON.stringify(summary(r))}`); if (touch) await realTap(b, r.center.x, r.center.y); else await realClick(b, r.center.x, r.center.y); await sleep(150); };
  const openBoard = async (width, height = 820) => {
    await b.open(`${base}/`, { width, height });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000), "app shown");
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes("T1 board"))?.click()`);
    await waitRows(6, "board"); await sleep(200);
  };
  const openView = async (name, n) => {
    await b.evaluate(`[...document.querySelectorAll('.view-tabs [role=tab]')].find((x) => x.textContent.includes(${JSON.stringify(name)}))?.click()`);
    assert.ok(await b.waitFor(`document.querySelector('.view-tab.active')?.textContent.includes(${JSON.stringify(name)})`, 5000), `view ${name}`);
    await waitRows(n, name); await sleep(150);
  };
  const badge = (sel) => b.evaluate(`document.querySelector(${JSON.stringify(sel + " .tool-count")})?.textContent || ""`);

  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port)], { stdio: "ignore" });
    await waitForServer(base, { child: server });
    b = await launch(BROWSER);
    await b.open(`${base}/api/v1/health`, { width: 1440 });
    await signIn(ANA, "ana", false); ana = (await api("GET", "/me")).body.user.id;
    await signIn(TARA, "tara", true); me = (await api("GET", "/me")).body.user.id;
    const ws = (await api("POST", "/workspaces", { name: "T1" })).body.workspace;
    await api("POST", `/workspaces/${ws.id}/members`, { userId: ana, role: "MEMBER" });
    board = (await api("POST", `/workspaces/${ws.id}/boards`, { name: "T1 board", columns: COLUMNS })).body.board;
    const owners = [[me], [ana], [me, ana], [], [ana], [me]];
    const records = owners.map((owner, i) => ({ values: { serial: `Job ${i + 1}`, state: i % 2 ? "Open" : "Done", owner: owner.map((id) => `user:${id}`), notes: i < 2 ? "north yard" : "south yard" } }));
    const made = await api("POST", `/boards/${board.id}/records/batch`, { records });
    assert.equal(made.status, 201, JSON.stringify(made.body).slice(0, 300));
    board = (await api("GET", `/boards/${board.id}`)).body.board;
    const many = { op: "and", rules: Array.from({ length: 25 }, (_, i) => ({ key: "notes", cmp: "notContains", values: [`zz${i}`] })) };
    const views = [{ name: "Work", state: { view: "table" } }, { name: "Full", state: { view: "table", filter: many } },
      { name: "Legacy", state: { view: "table", status: "Done", personFilter: `user:${me}`, columnFilter: JSON.stringify({ key: "notes", op: "contains", value: "yard" }) } },
      { name: "Legacy mine", state: { view: "table", quickFilter: "mine" } }];
    const patched = await api("PATCH", `/boards/${board.id}`, { expectedVersion: board.version, savedViews: views });
    assert.equal(patched.status, 200, JSON.stringify(patched.body).slice(0, 300));
  });
  after(async () => { await b?.close(); server?.kill(); });

  test("desktop, light and dark: the order in one row; every control really usable (real click, real Escape)", async () => {
    await openBoard(1440);
    const order = ['[data-action="open-form"].compact-primary', "#board-search", '[data-menu="people"]', '[data-menu="filter"]', '[data-action="view-filter"]', '[data-action="sort"]', '[data-action="column-picker"]', '[data-menu="groupby"]', '[data-action="view-overflow"]'];
    const boxes = await b.evaluate(`${JSON.stringify(order)}.map((s) => { const el = document.querySelector('.board-tools ' + s); if (!el) return null; const r = (el.closest('.search-field') || el).getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top + r.height / 2)]; })`);
    assert.ok(boxes.every(Boolean), JSON.stringify(boxes));
    assert.deepEqual(boxes.map((x) => x[0]), [...boxes.map((x) => x[0])].sort((p, q) => p - q), "left to right in this order");
    assert.equal(new Set(boxes.map((x) => x[1])).size, 1, "one row");
    assert.equal(await b.evaluate("[...document.querySelectorAll('.view-tabs button')].some((x) => /Filter conditions/.test(x.textContent))"), false, "no Filter conditions… in the Views bar");
    assert.equal(await b.evaluate("!!document.querySelector('.board-tools [data-action=form-menu]')"), false, "Forms is not in the toolbar");
    for (const theme of ["light", "dark"]) {
      await b.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`); await sleep(120);
      await usable('.board-tools [data-menu="people"]', "!!document.querySelector('.person-filter-menu')", `${theme}: Person`);
      await usable('.board-tools [data-menu="filter"]', "!!document.querySelector('.quick-filter-panel')", `${theme}: Filter (quick)`);
      await usable('.board-tools [data-action="view-filter"]', "!!document.querySelector('form.view-filter-panel')", `${theme}: Filter ▾ (advanced)`);
      await usable('.board-tools [data-action="sort"]', "!!document.querySelector('form[data-action=sort-form]')", `${theme}: Sort`);
      await usable('.board-tools [data-action="column-picker"]', "!!document.querySelector('.column-picker')", `${theme}: Hide`);
      await usable('.board-tools [data-menu="groupby"]', "!!document.querySelector('.toolbar-menu-popover')", `${theme}: Group by`);
      await usable('.board-tools [data-action="view-overflow"]', "!!document.querySelector('#overlay-root .view-overflow')", `${theme}: More`);
      // Panels follow the theme (light text on a dark surface and the reverse).
      await press('.board-tools [data-action="view-filter"]', "▾");
      const c = await b.evaluate("(() => { const s = getComputedStyle(document.querySelector('form.view-filter-panel')); return { bg: s.backgroundColor, fg: s.color }; })()");
      const lum = (rgb) => { const [r, g, bl] = rgb.match(/[\d.]+/g).map(Number); return 0.2126 * r + 0.7152 * g + 0.0722 * bl; };
      assert.equal(lum(c.bg) < 100, theme === "dark", `${theme}: panel surface ${c.bg}`);
      assert.ok(Math.abs(lum(c.bg) - lum(c.fg)) > 100, `${theme}: readable (${c.fg} on ${c.bg})`);
      await realKey(b, "Escape"); assert.ok(await b.waitFor("!document.querySelector('form.view-filter-panel')", 3000));
    }
    await b.evaluate(`document.documentElement.dataset.theme = "light"`);
  });

  test("one filter: quick Status + Person (Me first, two people) + column header, chips and badges; the advanced panel shows them all, anchored; a group added there survives Quick ↔ Advanced; Clear all", async () => {
    await openBoard(1440);
    await openView("Work", 6);
    // Quick panel: Status Done.
    await press('.board-tools [data-menu="filter"]', "Filter");
    assert.match(await b.evaluate("document.querySelector('.quick-filter-panel .quick-filter-count').textContent"), /Showing all of 6 records/);
    await press('.quick-filter-panel [data-action=qf-value][data-key="state"][data-value="Done"]', "Status Done"); // T2: the Quick filters panel
    await waitRows(3, "State is Done");
    assert.equal(await badge('.board-tools [data-menu="filter"]'), "1");
    // Person: Me first; Me, then Ana as well (any of them), the menu stays open.
    await press('.board-tools [data-menu="people"]', "Person");
    assert.equal(await b.evaluate("document.querySelector('.person-filter-menu [data-action=toolbar-person]').dataset.value"), "@me", "Me first");
    await press('.person-filter-menu [data-value="@me"]', "Me");
    await waitRows(2, "Done AND me");
    assert.ok(await b.waitFor("!!document.querySelector('.person-filter-menu')", 2000), "the Person menu stays open");
    await press(`.person-filter-menu [data-value="user:${ana}"]`, "Ana");
    await waitRows(3, "Done AND (me OR Ana)");
    await realKey(b, "Escape"); await sleep(150);
    assert.equal(await b.evaluate("document.querySelector('.board-tools [data-menu=people]').getAttribute('aria-label')"), "Person, 2 chosen");
    assert.equal(await b.evaluate("document.querySelectorAll('.board-tools [data-menu=people] .person-avatar').length"), 2, "the avatars");
    // Column header Filter…: Notes contains south.
    await b.evaluate("document.querySelector('th[data-column-key=notes] [data-action=column-menu]').click()"); await sleep(150);
    await press("[data-action=filter-column][data-key=notes]", "Filter… in the column menu");
    await b.evaluate("(() => { const f = document.querySelector('form[data-action=column-filter-form]'); f.querySelector('[name=op]').value = 'contains'; f.querySelector('[name=value]').value = 'south'; f.requestSubmit(); })()");
    await waitRows(2, "Done AND (me OR Ana) AND south");
    assert.equal(await badge('.board-tools [data-menu="filter"]'), "3", "3 conditions (2 records): conditions, never records");
    assert.equal(await b.evaluate("document.querySelectorAll('.filter-chips [data-action=remove-filter][data-key=rule]').length"), 3, "a chip per condition");
    // ▾: the same three, anchored under it, the classes / paths the condition editor has always had.
    await press('.board-tools [data-action="view-filter"]', "Filter ▾");
    assert.ok(await b.waitFor("!!document.querySelector('form.view-filter-panel')", 3000));
    assert.equal(await b.evaluate("document.querySelectorAll('form.view-filter-panel .view-filter-rule[data-path=r]').length"), 3);
    const placed = await b.evaluate("(() => { const p = document.querySelector('form.view-filter-panel').getBoundingClientRect(), a = document.querySelector('.board-tools [data-action=view-filter]').getBoundingClientRect(); return { below: p.top >= a.bottom - 1, near: Math.abs(p.top - a.bottom) < 16, inside: p.right <= innerWidth && p.bottom <= innerHeight }; })()");
    assert.deepEqual(placed, { below: true, near: true, inside: true }, "anchored under ▾, inside the viewport");
    for (const sel of ["form.view-filter-panel button[type=submit]", "form.view-filter-panel [data-action=view-filter-add-group][data-path=r]"]) { const r = await checkInteractable(b, sel); assert.equal(r.ok, true, `${sel}: ${JSON.stringify(summary(r))}`); }
    // A group joined by "any of these": Notes is empty OR State is Open.
    await press("form.view-filter-panel [data-action=view-filter-add-group][data-path=r]", "Add group");
    await b.evaluate(`(() => { const g = document.querySelector('.view-filter-group'); g.querySelector('[name=op]').value = 'or'; const k = g.querySelector('.view-filter-rule [name=key]'); k.value = 'state'; k.dispatchEvent(new Event('change', { bubbles: true })); })()`); await sleep(150);
    await b.evaluate(`(() => { const g = document.querySelector('.view-filter-group'); g.querySelector('[name=op]').value = 'or'; [...g.querySelector('.view-filter-rule [name=values]').options].forEach((o) => { o.selected = o.value === 'Open'; }); })()`);
    await press("form.view-filter-panel [data-action=view-filter-add][data-path='r.0']", "Add condition in the group");
    await b.evaluate(`(() => { const g = document.querySelector('.view-filter-group'); g.querySelector('[name=op]').value = 'or'; const row = g.querySelectorAll('.view-filter-rule')[1]; const k = row.querySelector('[name=key]'); k.value = 'notes'; k.dispatchEvent(new Event('change', { bubbles: true })); })()`); await sleep(150);
    await b.evaluate(`(() => { const g = document.querySelector('.view-filter-group'); g.querySelector('[name=op]').value = 'or'; const row = g.querySelectorAll('.view-filter-rule')[1]; const c = row.querySelector('[name=cmp]'); c.value = 'empty'; c.dispatchEvent(new Event('change', { bubbles: true })); })()`); await sleep(150);
    await b.evaluate(`(() => { document.querySelector('.view-filter-group [name=op]').value = 'or'; })()`);
    // "Quick filters" applies and opens the quick panel: the group shows as + 2 advanced conditions, the chips are there.
    await press("form.view-filter-panel [data-action=view-filter-quick]", "Quick filters");
    assert.ok(await b.waitFor("!!document.querySelector('.quick-filter-panel')", 3000), "the quick panel");
    // T2: Status and Person are choices in the panel; Notes contains and the group only Advanced can show.
    assert.match(await b.evaluate("document.querySelector('.quick-filter-panel').textContent"), /\+ 3 advanced conditions · Edit in advanced/);
    assert.deepEqual(await b.evaluate(`["[data-key=state][data-value=Done]", "[data-key=owner][data-value='@me']", "[data-key=owner][data-value='user:${ana}']"].map((s) => document.querySelector('.quick-filter-panel [data-action=qf-value]' + s)?.getAttribute('aria-checked'))`), ["true", "true", "true"]);
    assert.equal(await badge('.board-tools [data-menu="filter"]'), "5");
    await waitRows(0, "Done AND people AND south AND (Open OR empty notes)");
    // Back to advanced from the quick panel: everything still there.
    await press(".quick-filter-panel .quick-chip-advanced", "Edit in advanced");
    assert.ok(await b.waitFor("!!document.querySelector('form.view-filter-panel')", 3000));
    assert.equal(await b.evaluate("document.querySelectorAll('form.view-filter-panel .view-filter-rule').length"), 5, "Quick ↔ Advanced dropped nothing");
    assert.equal(await b.evaluate("document.querySelector('.view-filter-group [name=op]').value"), "or");
    await realKey(b, "Escape"); await sleep(150);
    // Save to this view keeps the whole tree on the server.
    assert.ok(await b.waitFor("!!document.querySelector('[data-action=save-active-view]')", 3000));
    await press("[data-action=save-active-view]", "Save to this view");
    let saved = null;
    for (let i = 0; i < 60 && !saved; i += 1) { const v = (await api("GET", `/boards/${board.id}`)).body.board.savedViews.find((x) => x.name === "Work"); if (v?.state.filter?.groups) saved = v.state.filter; else await sleep(100); }
    assert.deepEqual(saved, { op: "and", rules: [{ key: "state", cmp: "in", values: ["Done"] }, { key: "owner", cmp: "in", values: ["@me", `user:${ana}`] }, { key: "notes", cmp: "contains", values: ["south"] }], groups: [{ op: "or", rules: [{ key: "state", cmp: "in", values: ["Open"] }, { key: "notes", cmp: "empty" }] }] });
    // Clear all (chips).
    await press(".filter-chips [data-action=clear-all-filters]", "Clear all");
    await waitRows(6, "cleared");
    assert.equal(await badge('.board-tools [data-menu="filter"]'), "");
  });

  test("keyboard: the ▾ opens with Enter, Tab stays inside, Escape closes without changing anything; 25 conditions disable Add condition", async () => {
    await openBoard(1440);
    await openView("Full", 6);
    await b.evaluate("document.querySelector('.board-tools [data-action=view-filter]').focus()");
    await b.key("Enter");
    assert.ok(await b.waitFor("!!document.querySelector('form.view-filter-panel')", 3000), "Enter opens it");
    assert.ok(await b.waitFor("!!document.activeElement?.closest('form.view-filter-panel')", 3000), "focus moves into it");
    assert.match(await b.evaluate("document.querySelector('.view-filter-limits').textContent"), /25 of 25 conditions/);
    assert.equal(await b.evaluate("document.querySelector('form.view-filter-panel [data-action=view-filter-add][data-path=r]').disabled"), true, "Add condition is disabled at 25");
    for (let i = 0; i < 80; i += 1) await realKey(b, "Tab");
    assert.equal(await b.evaluate("!!document.activeElement?.closest('form.view-filter-panel')"), true, "Tab stays inside");
    await realKey(b, "Escape");
    assert.ok(await b.waitFor("!document.querySelector('form.view-filter-panel')", 3000), "Escape closes it");
    assert.equal(await b.evaluate("!!document.querySelector('[data-action=save-active-view]')"), false, "nothing changed");
    await waitRows(6, "the same records");
  });

  test("legacy views (status, personFilter, T0 columnFilter; quickFilter mine) open with the same records, unchanged", async () => {
    await openBoard(1440);
    await openView("Legacy", 2);
    assert.deepEqual(await b.evaluate("[...document.querySelectorAll('tr[data-record-context] td[data-column-key=serial]')].map((t) => t.textContent.trim().match(/Job \\d/)?.[0]).sort()"), ["Job 1", "Job 3"], "Done AND me AND yard");
    assert.equal(await b.evaluate("!!document.querySelector('[data-action=save-active-view]')"), false, "unchanged");
    assert.equal(await badge('.board-tools [data-menu="filter"]'), "3");
    assert.equal(await b.evaluate("document.querySelector('.board-tools [data-menu=filter]').dataset.status"), "Done");
    await openView("Legacy mine", 3);
    assert.equal(await b.evaluate("document.querySelector('.board-tools [data-menu=filter]').dataset.quick"), "mine");
    // Owner decision (release prep): an older "My records" stays the Show setting (production matching: user ID, initials, name,
    // email), not a Person choice.
    assert.equal(await b.evaluate("document.querySelector('.board-tools [data-menu=people]').getAttribute('aria-label')"), "Person");
    assert.equal(await b.evaluate("!!document.querySelector('[data-action=save-active-view]')"), false, "unchanged");
  });

  test("a 390 px phone, light and dark: Person, Filter and ▾ reachable; the advanced panel sits at the bottom, full width minus 12 px, with Apply and the switch link reachable", async () => {
    await openBoard(390, 760);
    for (const theme of ["light", "dark"]) {
      await b.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`); await sleep(120);
      assert.equal(await b.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth"), 0, `${theme}: no sideways scroll`);
      // T3: under 620 px Person is an item of ⋯ (the toolbar keeps New, Search, Filter, Sort and ⋯).
      await press('.board-tools [data-action="view-overflow"]', `${theme}: ⋯`, { touch: true });
      await usable('#overlay-root .view-overflow [data-menu="people"]', "!!document.querySelector('.person-filter-menu')", `${theme}: Person (from ⋯)`, { click: "touch" });
      await usable('.board-tools [data-menu="filter"]', "!!document.querySelector('.quick-filter-panel')", `${theme}: Filter`, { click: "touch" });
      await press('.board-tools [data-action="view-filter"]', `${theme}: ▾`, { touch: true });
      assert.ok(await b.waitFor("!!document.querySelector('form.view-filter-panel.is-sheet')", 3000), "a bottom sheet");
      const sheet = await b.evaluate("(() => { const r = document.querySelector('form.view-filter-panel').getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right), bottom: Math.round(r.bottom), top: r.top >= 0, w: innerWidth, h: innerHeight }; })()");
      // The compact layout: 12 px margins, kept inside the viewport (bottom-anchored), its body scrolling inside.
      assert.equal(sheet.left, 12, JSON.stringify(sheet)); assert.equal(sheet.right, sheet.w - 12, JSON.stringify(sheet)); assert.ok(sheet.bottom <= sheet.h && sheet.bottom >= sheet.h - 13, JSON.stringify(sheet)); assert.equal(sheet.top, true);
      const apply = await checkInteractable(b, "form.view-filter-panel button[type=submit]");
      assert.equal(apply.ok, true, `${theme}: Apply ${JSON.stringify(summary(apply))}`);
      const toQuick = await checkInteractable(b, "form.view-filter-panel [data-action=view-filter-quick]");
      assert.equal(toQuick.ok, true, `${theme}: Switch to quick filters ${JSON.stringify(summary(toQuick))}`);
      await realKey(b, "Escape"); assert.ok(await b.waitFor("!document.querySelector('form.view-filter-panel')", 3000));
    }
    await b.evaluate(`document.documentElement.dataset.theme = "light"`);
  });
});
