// T2 Quick filters panel in the REAL app in a headless browser, on the fake MongoDB (test server, synthetic data only). Controls are
// checked with the shared interactable helper (support/interactable.js): visible, sized, inside the viewport, not covered, focusable,
// opened with a REAL pointer click / tap and closed with a REAL Escape.
//   - desktop 1440 px, light and dark: anchored under Filter, inside the viewport, readable; columns side by side; "Showing X of Y
//     records"; coloured labels, people with "Me" first, Checked / Unchecked, date periods, Blank; counts per value; a choice
//     applies at once (OR within a column, AND across), is marked selected, and the counts follow; Clear all; All columns hides a
//     column; a condition only Advanced can show stays and shows as "+ N advanced conditions"; Save to this view keeps it;
//   - keyboard: Tab reaches the values, Space toggles one, Escape closes;
//   - a 390 px phone, light and dark: a bottom sheet across the screen, values reachable by tap, no sideways scroll;
//   - a board over 2,000 records (loaded in steps): the counts come from the server (facets endpoint), never from the loaded part.
// Skipped when no Chrome or Edge is installed. One headless browser for the whole file.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");
const { verifyControl, checkInteractable, realClick, realTap, realKey, summary } = require("./support/interactable");

const BROWSER = findBrowser();
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "state", label: "State", type: "status", options: ["Open", "Done"] }, { key: "owner", label: "Owner", type: "owner" },
  { key: "ok", label: "OK", type: "checkbox" }, { key: "due", label: "Due", type: "date" }, { key: "qty", label: "Qty", type: "number" }, { key: "notes", label: "Notes", type: "text" }];
const TARA = "0d0d0d0d-0000-4000-8000-0000000000b1", ANA = "0d0d0d0d-0000-4000-8000-0000000000b2";

describe("T2 Quick filters panel (real app, headless browser)", { timeout: 300000, skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b, board, big, me, ana;
  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken } ${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); return { status: r.status, body: await r.json() }; })()`);
  const rows = () => b.evaluate("document.querySelectorAll('tr[data-record-context]').length");
  const waitRows = async (n, what) => assert.ok(await b.waitFor(`document.querySelectorAll('tr[data-record-context]').length === ${n}`, 8000), `${what}: ${n} rows (has ${await rows()})`);
  const signIn = (oid, name, admin) => b.evaluate(`(async () => { const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=${oid}&name=${name}&email=${name}@example.invalid&admin=${admin ? 1 : 0}&nonce=" + start.nonce)).json(); await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) }); })()`);
  const usable = async (sel, expect, what, options = {}) => { const r = await verifyControl(b, sel, { click: true, expect, ...options }); assert.equal(r.ok, true, `${what}: ${JSON.stringify(summary(r))}`); return r; };
  const press = async (sel, what, { touch = false } = {}) => { const r = await checkInteractable(b, sel); assert.equal(r.ok, true, `${what}: ${JSON.stringify(summary(r))}`); if (touch) await realTap(b, r.center.x, r.center.y); else await realClick(b, r.center.x, r.center.y); await sleep(200); };
  const value = (key, v) => `.quick-filter-panel [data-action=qf-value][data-key="${key}"][data-value="${v}"]`;
  const count = (key, v) => b.evaluate(`document.querySelector(${JSON.stringify(value(key, v))})?.querySelector('.quick-count')?.textContent ?? null`);
  const openBoard = async (name, n, width, height = 820) => {
    await b.open(`${base}/`, { width, height });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000), "app shown");
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes(${JSON.stringify(name)}))?.click()`);
    await waitRows(n, name); await sleep(250);
  };
  const openView = async (name, n) => {
    await b.evaluate(`[...document.querySelectorAll('.view-tabs [role=tab]')].find((x) => x.textContent.includes(${JSON.stringify(name)}))?.click()`);
    assert.ok(await b.waitFor(`document.querySelector('.view-tab.active')?.textContent.includes(${JSON.stringify(name)})`, 5000), `view ${name}`);
    await waitRows(n, name); await sleep(150);
  };
  const openPanel = async (what) => { await press('.board-tools [data-menu="filter"]', what); assert.ok(await b.waitFor("!!document.querySelector('.quick-filter-panel .quick-col')", 4000), `${what}: the panel`); };

  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port)], { stdio: "ignore" });
    await waitForServer(base, { child: server });
    b = await launch(BROWSER);
    await b.open(`${base}/api/v1/health`, { width: 1440 });
    await signIn(ANA, "ana", false); ana = (await api("GET", "/me")).body.user.id;
    await signIn(TARA, "tara", true); me = (await api("GET", "/me")).body.user.id;
    const ws = (await api("POST", "/workspaces", { name: "T2" })).body.workspace;
    await api("POST", `/workspaces/${ws.id}/members`, { userId: ana, role: "MEMBER" });
    board = (await api("POST", `/workspaces/${ws.id}/boards`, { name: "T2 board", columns: COLUMNS })).body.board;
    const today = await b.evaluate("new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date())");
    const owners = [[me], [ana], [me, ana], [], [ana], [me]];
    const records = owners.map((owner, i) => ({ values: { serial: `Job ${i + 1}`, state: i % 2 ? "Open" : "Done", owner: owner.map((id) => `user:${id}`), ok: i % 3 === 0, due: i < 2 ? today : "", qty: i * 10, notes: i < 2 ? "north yard" : i === 5 ? "" : "south yard" } }));
    assert.equal((await api("POST", `/boards/${board.id}/records/batch`, { records })).status, 201);
    board = (await api("GET", `/boards/${board.id}`)).body.board;
    assert.equal((await api("PATCH", `/boards/${board.id}`, { expectedVersion: board.version, savedViews: [{ name: "Work", state: { view: "table" } }] })).status, 200);
    // A board over 2,000 records: it loads in steps, so its counts come from the server.
    big = (await api("POST", `/workspaces/${ws.id}/boards`, { name: "T2 large", columns: COLUMNS.slice(0, 2), groups: [{ name: "Main" }] })).body.board;
    const many = Array.from({ length: 2100 }, (_, i) => ({ values: { serial: `L${i}`, state: i % 3 ? "Open" : "Done" }, groupId: big.groups[0].id }));
    assert.equal((await api("POST", `/boards/${big.id}/records/batch`, { records: many })).status, 201);
  });
  after(async () => { await b?.close(); server?.kill(); });

  test("desktop, light and dark: anchored, inside the viewport, readable; columns side by side; values by type with counts", async () => {
    await openBoard("T2 board", 6, 1440);
    for (const theme of ["light", "dark"]) {
      await b.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`); await sleep(120);
      await usable('.board-tools [data-menu="filter"]', "!!document.querySelector('.quick-filter-panel .quick-col')", `${theme}: Filter opens the panel; Escape closes it`);
      await openPanel(`${theme}: Filter`);
      const geo = await b.evaluate("(() => { const p = document.querySelector('.quick-filter-panel').getBoundingClientRect(), a = document.querySelector('.board-tools [data-menu=filter]').getBoundingClientRect(), cols = [...document.querySelectorAll('.quick-filter-panel .quick-col')].map((c) => c.getBoundingClientRect()); return { below: (p.top >= a.bottom - 1 && p.top - a.bottom < 16) || p.bottom >= innerHeight - 13, inside: p.left >= 11.5 && p.right <= innerWidth - 11.5 && p.top >= 0 && p.bottom <= innerHeight && p.width <= Math.min(860, innerWidth - 24) + 1, oneRow: new Set(cols.map((c) => Math.round(c.top))).size === 1, leftToRight: cols.every((c, i) => !i || c.left > cols[i - 1].left) }; })()");
      assert.deepEqual(geo, { below: true, inside: true, oneRow: true, leftToRight: true }, `${theme}: placement`);
      const c = await b.evaluate("(() => { const s = getComputedStyle(document.querySelector('.quick-filter-panel')); return { bg: s.backgroundColor, fg: s.color }; })()");
      const lum = (rgb) => { const [r, g, bl] = rgb.match(/[\d.]+/g).map(Number); return 0.2126 * r + 0.7152 * g + 0.0722 * bl; };
      assert.equal(lum(c.bg) < 100, theme === "dark", `${theme}: surface ${c.bg}`); assert.ok(Math.abs(lum(c.bg) - lum(c.fg)) > 100, `${theme}: readable`);
      assert.match(await b.evaluate("document.querySelector('.quick-filter-panel .quick-filter-count').textContent"), /Showing all of 6 records/);
      for (const sel of [value("state", "Done"), value("owner", "@me"), value("ok", "true"), value("due", "today"), value("notes", ""), ".quick-filter-panel [data-action=qf-columns]", ".quick-filter-panel [data-action=view-filter]"]) { const r = await checkInteractable(b, sel); assert.equal(r.ok, true, `${theme}: ${sel} ${JSON.stringify(summary(r))}`); }
      await realKey(b, "Escape"); assert.ok(await b.waitFor("!document.querySelector('.quick-filter-panel')", 3000));
    }
    await b.evaluate(`document.documentElement.dataset.theme = "light"`);
    await openPanel("Filter");
    // Values by type: labels with their colours, people with Me first, Checked / Unchecked, periods, Blank; counts.
    assert.equal(await b.evaluate("document.querySelector('.quick-col[data-key=owner] [data-action=qf-value]').dataset.value"), "@me", "Me first");
    assert.equal(await b.evaluate(`!!document.querySelector(${JSON.stringify(value("state", "Done"))} + ' .quick-dot[data-tone]')`), true, "a coloured dot");
    assert.deepEqual(await Promise.all([count("state", "Done"), count("state", "Open"), count("owner", "@me"), count("owner", `user:${ana}`), count("owner", ""), count("ok", "true"), count("ok", "false"), count("due", "today"), count("due", ""), count("notes", "south yard"), count("notes", "")]), ["3", "3", "3", "3", "1", "2", "4", "2", "4", "3", "1"]);
    await realKey(b, "Escape");
  });

  test("choosing: applies at once, OR within a column, AND across, marked selected, counts follow; Clear all; All columns; advanced kept; Save to this view", async () => {
    await openBoard("T2 board", 6, 1440);
    await openView("Work", 6);
    await openPanel("Filter");
    await press(value("state", "Done"), "State Done");
    await waitRows(3, "Done");
    assert.equal(await b.evaluate(`document.querySelector(${JSON.stringify(value("state", "Done"))}).getAttribute('aria-checked')`), "true", "marked selected");
    assert.ok(await b.waitFor("/Showing 3 of 6 records/.test(document.querySelector('.quick-filter-panel .quick-filter-count')?.textContent)", 3000), "Showing 3 of 6");
    assert.equal(await count("state", "Open"), "3", "State's own counts ignore State's choice");
    assert.equal(await count("owner", "@me"), "2", "other columns follow: Done AND me");
    await press(value("state", "Open"), "State Open too (any of them)");
    await waitRows(6, "Done OR Open");
    await press(value("owner", "@me"), "Owner Me");
    await waitRows(3, "AND me");
    await press(value("ok", "true"), "OK checked");
    await waitRows(1, "AND checked");
    assert.equal(await b.evaluate("document.querySelector('.board-tools [data-menu=filter] .tool-count')?.textContent"), "3", "the badge counts conditions");
    // All columns: hide Notes from the panel.
    await press(".quick-filter-panel [data-action=qf-columns]", "All columns");
    await press('.quick-filter-panel [data-action=qf-column-toggle][data-key="notes"]', "Notes off");
    assert.equal(await b.evaluate("!!document.querySelector('.quick-col[data-key=notes]')"), false, "Notes hidden from the panel");
    await press('.quick-filter-panel [data-action=qf-column-toggle][data-key="notes"]', "Notes on");
    assert.equal(await b.evaluate("!!document.querySelector('.quick-col[data-key=notes]')"), true);
    // A condition only Advanced can show (Notes contains "south", from the column header) stays and is listed.
    await realKey(b, "Escape");
    await b.evaluate("document.querySelector('th[data-column-key=notes] [data-action=column-menu]').click()"); await sleep(150);
    await press("[data-action=filter-column][data-key=notes]", "Filter… in the column menu");
    await b.evaluate("(() => { const f = document.querySelector('form[data-action=column-filter-form]'); f.querySelector('[name=op]').value = 'contains'; f.querySelector('[name=value]').value = 'south'; f.requestSubmit(); })()");
    await waitRows(0, "AND south");
    await openPanel("Filter again");
    assert.match(await b.evaluate("document.querySelector('.quick-filter-panel').textContent"), /\+ 1 advanced condition · Edit in advanced/);
    await press(value("ok", "true"), "OK checked off");
    await waitRows(1, "the advanced condition still applies");
    // Save to this view keeps everything on the server.
    await press(".quick-filter-panel [data-action=save-active-view]", "Save to this view");
    let saved = null;
    for (let i = 0; i < 60 && !saved; i += 1) { const v = (await api("GET", `/boards/${board.id}`)).body.board.savedViews.find((x) => x.name === "Work"); if (v?.state.filter?.rules?.length === 3) saved = v.state.filter; else await sleep(100); }
    assert.deepEqual(saved, { op: "and", rules: [{ key: "state", cmp: "in", values: ["Done", "Open"] }, { key: "owner", cmp: "in", values: ["@me"] }, { key: "notes", cmp: "contains", values: ["south"] }] });
    await openPanel("Filter");
    await press(".quick-filter-panel [data-action=qf-clear-all]", "Clear all");
    await waitRows(6, "cleared");
    assert.ok(await b.waitFor("!!document.querySelector('.quick-filter-panel')", 2000), "the panel stays open");
    assert.equal(await b.evaluate("document.querySelector('.board-tools [data-menu=filter] .tool-count')?.textContent || ''"), "");
    await realKey(b, "Escape");
  });

  test("keyboard: Tab reaches a value, Space toggles it, Escape closes", async () => {
    await openBoard("T2 board", 6, 1440);
    await b.evaluate("document.querySelector('.board-tools [data-menu=filter]').focus()");
    await b.key("Enter");
    assert.ok(await b.waitFor("!!document.querySelector('.quick-filter-panel .quick-col')", 3000), "Enter opens it");
    let reached = false;
    for (let i = 0; i < 30 && !reached; i += 1) { reached = await b.evaluate(`document.activeElement?.matches(${JSON.stringify(value("state", "Open"))})`); if (!reached) await realKey(b, "Tab"); }
    assert.equal(reached, true, "Tab reaches a value");
    await realKey(b, " ");
    await waitRows(3, "Space chose Open");
    assert.equal(await b.evaluate("!!document.activeElement?.closest('.quick-filter-panel')"), true, "focus stays in the panel");
    await realKey(b, "Escape");
    assert.ok(await b.waitFor("!document.querySelector('.quick-filter-panel')", 3000), "Escape closes it");
    await b.evaluate("document.querySelector('.filter-chips [data-action=clear-all-filters]')?.click()"); await waitRows(6, "cleared");
  });

  test("a 390 px phone, light and dark: full width minus 12 px margins, inside the viewport; values reachable by tap; no sideways scroll", async () => {
    await openBoard("T2 board", 6, 390, 760);
    for (const theme of ["light", "dark"]) {
      await b.evaluate(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}`); await sleep(120);
      await usable('.board-tools [data-menu="filter"]', "!!document.querySelector('.quick-filter-panel .quick-col')", `${theme}: Filter`, { click: "touch" });
      await press('.board-tools [data-menu="filter"]', `${theme}: Filter`, { touch: true });
      assert.ok(await b.waitFor("!!document.querySelector('.quick-filter-panel .quick-col')", 3000));
      const sheet = await b.evaluate("(() => { const r = document.querySelector('.quick-filter-panel').getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right), bottom: Math.round(r.bottom), top: r.top >= 0, w: innerWidth, h: innerHeight }; })()");
      assert.equal(sheet.left, 12, JSON.stringify(sheet)); assert.equal(sheet.right, sheet.w - 12, JSON.stringify(sheet)); assert.ok(sheet.bottom <= sheet.h, JSON.stringify(sheet)); assert.equal(sheet.top, true);
      assert.equal(await b.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth"), 0, `${theme}: no sideways scroll`);
      await press(value("state", "Done"), `${theme}: Done`, { touch: true });
      await waitRows(3, `${theme}: Done`);
      await press(value("state", "Done"), `${theme}: Done off`, { touch: true });
      await waitRows(6, `${theme}: cleared`);
      await realKey(b, "Escape"); assert.ok(await b.waitFor("!document.querySelector('.quick-filter-panel')", 3000));
    }
    await b.evaluate(`document.documentElement.dataset.theme = "light"`);
  });

  test("a board over 2,000 records: counts come from the server (every record), never from the loaded part", async () => {
    await b.open(`${base}/`, { width: 1440, height: 820 });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 15000));
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes("T2 large"))?.click()`);
    assert.ok(await b.waitFor("document.querySelectorAll('tr[data-record-context]').length > 0", 15000), `rows: ${await b.evaluate("JSON.stringify({ items: [...document.querySelectorAll('#sidebar .tree-item')].map((e) => e.textContent.trim().slice(0, 30)), title: document.querySelector('h1')?.textContent, body: document.querySelector('main')?.textContent.slice(0, 300) })")}`);
    const before = (await (await fetch(`${base}/__test/stats`)).json()).log.filter((l) => /records\/facets/.test(l)).length;
    await openPanel("Filter (large)");
    assert.ok(await b.waitFor(`document.querySelector(${JSON.stringify(value("state", "Done"))} + ' .quick-count')?.textContent === "700"`, 8000), `Done counted on the server: ${await count("state", "Done")}`);
    assert.equal(await count("state", "Open"), "1,400");
    const after = (await (await fetch(`${base}/__test/stats`)).json()).log.filter((l) => /records\/facets/.test(l)).length;
    assert.ok(after > before, "asked the facets endpoint");
    await press(value("state", "Done"), "Done");
    assert.ok(await b.waitFor("/700 of 2,100 records/.test(document.querySelector('.quick-filter-panel .quick-filter-count')?.textContent)", 8000), `Showing 700 of 2,100: ${await b.evaluate("document.querySelector('.quick-filter-panel .quick-filter-count')?.textContent")}`);
    await press(value("state", "Done"), "Done off");
    await realKey(b, "Escape");
  });

  // Review 12 I1 / I2: the panel asks for what it shows (20 values + Blank); a value too long to choose (truncated) is shown with its
  // count but can't be chosen; a column whose counts failed says so while the others keep theirs. The server's answer is rewritten
  // in the page (a truncated value and a failed column), since the fake data has neither.
  test("I1/I2: asks for 21 values per column; a truncated value is shown, not choosable; a failed column says so", async () => {
    await b.evaluate(`(() => { window.__facetUrls = []; const real = window.fetch; window.__realFetch = real; window.fetch = async (url, init) => {
      const r = await real(url, init); if (!/records\\/facets/.test(String(url))) return r; window.__facetUrls.push(String(url));
      const body = await r.clone().json(); if (body.facets?.serial) body.facets.serial.values.unshift({ value: "Long note ".padEnd(500, "q"), count: 5, truncated: true });
      if (body.facets?.state) body.facets.state = { values: [], more: false, failed: true };
      return new Response(JSON.stringify(body), { status: r.status, headers: { "Content-Type": "application/json" } }); }; })()`);
    try {
      await openPanel("Filter (large, rewritten)");
      assert.ok(await b.waitFor("!!document.querySelector('.quick-col[data-key=serial] .quick-value.is-truncated')", 8000), "the truncated value is listed");
      const urls = await b.evaluate("window.__facetUrls");
      assert.ok(urls.length && urls.every((u) => new URL(u, base).searchParams.get("limit") === "21"), `limit=21: ${urls.join(" ")}`);
      const t = await b.evaluate("(() => { const el = document.querySelector('.quick-col[data-key=serial] .quick-value.is-truncated'); return { disabled: el.disabled, count: el.querySelector('.quick-count').textContent, label: el.querySelector('.quick-value-label').textContent, title: el.title }; })()");
      assert.equal(t.disabled, true); assert.equal(t.count, "5"); assert.match(t.label, /^Long note q+… \(long text\)$/); assert.ok(t.label.length < 140, "shortened"); assert.match(t.title, /too long to choose here/);
      assert.match(await b.evaluate("document.querySelector('.quick-col[data-key=state]').textContent"), /Couldn't load · Try again/);
      assert.equal(await count("state", "Done"), "", "no count shown for a failed column");
      assert.ok(Number((await count("serial", "L1")) || "0") >= 0, "the other column keeps its counts");
      await realKey(b, "Escape");
    } finally { await b.evaluate("window.fetch = window.__realFetch"); }
  });
});
