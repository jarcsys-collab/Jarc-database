// T3 performance measurements in the REAL app (headless browser, fake MongoDB test server, synthetic data only), on a board of 2,000
// records and one of 18,000. The 18,000 board loads in steps and, on this local server, has finished loading in the background by
// the time it is measured ("loaded" in the output says which), so its filter and sort also run in the browser over all 18,000 rows;
// the server's side (a board still loading, or production) is measured on real MongoDB in toolbar-t3-perf-real.
// Measured in the page with performance.now() (no DevTools round trips in the numbers):
//   - toolbar panels open / close: Quick filters, Advanced filters (▾), Sort, Hide — from the click to two animation frames later
//     (drawn), and from Escape to removed; median of 5;
//   - filter apply: choosing State = Done in the Quick filters panel until every row drawn is Done (and, on the large board, the
//     server's total is shown); sort apply: four levels until the first row drawn is the expected first record.
// Results are printed (10-T3-IMPLEMENTATION-NOTES.md). Budgets are loose guards against regressions on a test machine (not targets):
// panel open < 400 ms / close < 200 ms (median); apply < 1.5 s at 2,000 and < 6 s at 18,000 (fake MongoDB in-process).
// The fake MongoDB is not production MongoDB: server-side costs on real MongoDB are measured in toolbar-t3-perf-real.
// Skipped when no Chrome or Edge is installed. One headless browser.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, sleep, freePort, waitForServer } = require("./support/headless-browser");

const BROWSER = findBrowser();
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "state", label: "State", type: "status", options: ["Open", "Done"] }, { key: "prio", label: "Priority", type: "priority" },
  { key: "qty", label: "Qty", type: "number" }, { key: "owner", label: "Owner", type: "owner" }, { key: "notes", label: "Notes", type: "text" }];
const row = (n) => ({ serial: `L${String(n).padStart(5, "0")}`, state: ["Open", "Done"][n % 2], prio: ["High", "Low"][(n >> 1) % 2], qty: n % 7, notes: ["north", "south", "east"][n % 3] });
const FOUR = [{ key: "state", dir: "asc" }, { key: "prio", dir: "desc" }, { key: "qty", dir: "asc" }, { key: "serial", dir: "desc" }];
const collator = new Intl.Collator(undefined, { numeric: true });
const firstBy = (n, levels) => Array.from({ length: n }, (_, i) => row(i)).sort((a, b) => { for (const s of levels) { const c = collator.compare(String(a[s.key]), String(b[s.key])); if (c) return s.dir === "desc" ? -c : c; } return 0; })[0].serial;

describe("T3 toolbar performance (real app, 2,000 and 18,000 records)", { timeout: 900000, skip: BROWSER ? false : "no Chrome or Edge installed" }, () => {
  let server, base, b, ws;
  const results = [];
  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1${p}", { method: "${method}", headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken } ${body ? `, body: ${JSON.stringify(JSON.stringify(body))}` : ""} }); return { status: r.status, body: await r.json() }; })()`);
  const openBoard = async (name) => {
    await b.open(`${base}/`, { width: 1440, height: 900 });
    assert.ok(await b.waitFor("!!document.querySelector('#sidebar .tree-item')", 20000), "app shown");
    await b.evaluate(`[...document.querySelectorAll('#sidebar .tree-item')].find((el) => el.textContent.includes(${JSON.stringify(name)}))?.click()`);
    assert.ok(await b.waitFor("document.querySelectorAll('tr[data-record-context]').length >= 6", 60000), `${name}: rows`);
    await sleep(1500);
  };
  // In the page: click, two frames (drawn), then Escape, two frames. → { open, close } ms, or null when the panel didn't appear.
  const openClose = (button, panel) => b.evaluate(`(async () => {
    const frames = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const t0 = performance.now(); document.querySelector(${JSON.stringify(button)}).click(); await frames();
    if (!document.querySelector(${JSON.stringify(panel)})) return null; const open = performance.now() - t0;
    const t1 = performance.now(); (document.activeElement || document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await frames();
    const close = performance.now() - t1; return { open, close, closed: !document.querySelector(${JSON.stringify(panel)}) }; })()`);
  const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
  // In the page: run an action, then wait (animation frames) until a condition holds. → ms
  const until = (action, condition, limit = 20000) => b.evaluate(`(async () => { const t0 = performance.now(); ${action};
    for (;;) { await new Promise((r) => requestAnimationFrame(r)); if (${condition}) return performance.now() - t0; if (performance.now() - t0 > ${limit}) return -1; } })()`);

  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    server = spawn(process.execPath, ["--max-old-space-size=1536", path.join(__dirname, "support", "entra-server.js"), String(port)], { stdio: "ignore" });
    await waitForServer(base, { child: server });
    b = await launch(BROWSER);
    await b.open(`${base}/api/v1/health`, { width: 1440 });
    await b.evaluate(`(async () => { const start = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=0d0d0d0d-0000-4000-8000-0000000000e1&name=tara&email=tara@example.invalid&admin=1&nonce=" + start.nonce)).json(); await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) }); })()`);
    ws = (await api("POST", "/workspaces", { name: "T3 perf" })).body.workspace;
  });
  after(async () => { console.log(`T3 toolbar measurements: ${JSON.stringify(results)}`); await b?.close(); server?.kill(); });

  for (const n of [2000, 18000]) {
    test(`${n.toLocaleString("en")} records: panels open / close, filter apply, sort apply`, async () => {
      const name = `Perf ${n}`;
      // Where the time goes (release prep): seeding and opening are timed apart from the measured operations.
      const t0 = Date.now(), seedBatchMs = [];
      const board = (await api("POST", `/workspaces/${ws.id}/boards`, { name, columns: COLUMNS, groups: [{ name: "Main" }] })).body.board;
      for (let i = 0; i < n; i += 5000) { const s = Date.now(); assert.equal((await api("POST", `/boards/${board.id}/records/batch`, { records: Array.from({ length: Math.min(5000, n - i) }, (_, j) => ({ values: row(i + j), groupId: board.groups[0].id })) })).status, 201); seedBatchMs.push(Date.now() - s); }
      const t1 = Date.now();
      await openBoard(name);
      const t2 = Date.now();
      const state = await b.evaluate("document.querySelector('.partial-notice') ? 'partial' : 'full'");
      const out = { records: n, loaded: state, setup: { seedMs: t1 - t0, seedBatchMs, openBoardMs: t2 - t1 } };
      const t3 = Date.now();
      for (const [label, button, panel] of [["quick", '.board-tools [data-menu="filter"]', ".quick-filter-panel"], ["advanced", ".board-tools [data-action=view-filter]", "form.view-filter-panel"], ["sort", ".board-tools [data-action=sort]", "#overlay-root .sort-panel"], ["hide", ".board-tools [data-action=column-picker]", "#overlay-root .column-picker"]]) {
        const runs = [];
        for (let i = 0; i < 5; i += 1) { const r = await openClose(button, panel); assert.ok(r && r.closed, `${label} opens and closes (${JSON.stringify(r)})`); runs.push(r); await sleep(150); }
        out[label] = { openMs: Math.round(median(runs.map((r) => r.open))), closeMs: Math.round(median(runs.map((r) => r.close))) };
        assert.ok(out[label].openMs < 400 && out[label].closeMs < 200, `${label}: ${JSON.stringify(out[label])}`);
      }
      // Quick filters counts: on the large board they come from the server (facets).
      out.quickCountsMs = Math.round(await until(`document.querySelector('.board-tools [data-menu="filter"]').click()`, "document.querySelectorAll('.quick-filter-panel [data-key=state] .quick-count').length >= 2"));
      assert.ok(out.quickCountsMs >= 0, "counts shown");
      // Filter apply: State = Done.
      const allDone = "(() => { const cells = [...document.querySelectorAll('tr[data-record-context] td[data-column-key=state]')]; return cells.length > 0 && cells.every((c) => c.textContent.includes('Done')); })()";
      out.filterApplyMs = Math.round(await until(`document.querySelector('.quick-filter-panel [data-action=qf-value][data-key="state"][data-value="Done"]').click()`, `${allDone} && ${n > 2000 ? "!!document.querySelector('.board-tools [data-menu=filter] .tool-count')" : "true"}`));
      assert.ok(out.filterApplyMs >= 0, "filter applied");
      await b.evaluate(`(document.activeElement || document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`); await sleep(300);
      await b.evaluate("document.querySelector('[data-action=clear-all-filters]')?.click()"); await sleep(n > 2000 ? 3000 : 500);
      // Sort apply: four levels.
      await b.evaluate("document.querySelector('.board-tools [data-action=sort]').click()");
      assert.ok(await b.waitFor("!!document.querySelector('#overlay-root .sort-panel .sort-level')", 3000));
      for (let i = 1; i < 4; i += 1) await b.evaluate("document.querySelector('#overlay-root [data-action=sort-add-level]').click()");
      await b.evaluate(`(() => { const L = ${JSON.stringify(FOUR)}; document.querySelectorAll('#overlay-root .sort-level').forEach((r, i) => { const [k, d] = r.querySelectorAll('select'); k.value = L[i].key; d.value = L[i].dir; }); })()`);
      const first = firstBy(n, FOUR);
      out.sortApplyMs = Math.round(await until("document.querySelector('#overlay-root .sort-panel').requestSubmit()", `document.querySelector('tr[data-record-context] td[data-column-key=serial]')?.textContent.trim() === ${JSON.stringify(first)}`));
      assert.ok(out.sortApplyMs >= 0, `sorted (first row ${first})`);
      assert.ok(out.filterApplyMs < (n > 2000 ? 6000 : 1500) && out.sortApplyMs < (n > 2000 ? 6000 : 1500), JSON.stringify(out));
      out.setup.measuredPhaseMs = Date.now() - t3;
      results.push(out);
    });
  }
});
