// T3 on the real browser model in Node (BoardModel.js, ResourceApiAdapter.js) and the server's sort validation; synthetic data only.
//   - multi-level sort: up to four levels; one level is kept as sortKey / sortDirection, two or more as the view's orderBy (with the
//     first level also in sortKey for older readers); the browser order equals a plain sort by every level; a board the server
//     filters asks for pinned + every level (the server takes pinned + 4, a saved view still at most 4); 5 levels, a repeated
//     column, an unknown or a Group column are refused and nothing changes;
//   - the Sort never writes the board's shared manualOrder (Main Table: session only; no updateBoard save), and clearing returns to
//     the board's own order; a view saved with several levels opens with the same levels and doesn't show as changed;
//   - T2 risk, the per-person count limits: one tab keeps to half of each server limit (a request past it waits), a 429 is asked
//     once more after 3 s, and live changes refresh a board's totals at most once per 800 ms.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { loadBrowser } = require("./support/browser-model");
const F = require("../src/domain/record-filter");
const { viewState } = (() => { try { return require("../src/domain/board-schema"); } catch { return {}; } })();

const plain = (v) => JSON.parse(JSON.stringify(v));
const COLUMNS = [
  { key: "serial", label: "Item", type: "text", required: true }, { key: "state", label: "State", type: "status", options: ["Open", "Done", "Waiting"] },
  { key: "prio", label: "Priority", type: "priority", options: ["Low", "High"] }, { key: "qty", label: "Qty", type: "number" },
  { key: "due", label: "Due", type: "date" }, { key: "notes", label: "Notes", type: "text" }, { key: "grp", label: "Group", type: "group" }
];
async function model(n = 60, { manualOrder = true } = {}) {
  const { window } = loadBrowser();
  const m = new window.BoardModel(new window.StorageService(new window.LocalAsyncAdapter()));
  await m.init();
  m.screen = "board"; m.currentBoardId = m.workspace.boards[0].id;
  m.board.columns = plain(COLUMNS); m.board.groups = ["First"]; m.board.manualOrder = manualOrder; m.manualSort = manualOrder;
  m.board.records = Array.from({ length: n }, (_, i) => ({ id: `r${i}`, serial: `Job ${String(i).padStart(3, "0")}`, state: ["Open", "Done", "Waiting"][i % 3], prio: ["Low", "High"][(i >> 1) % 2], qty: (i * 7) % 5, due: `2026-11-${String(1 + (i % 4)).padStart(2, "0")}`, notes: ["b", "a"][i % 2], grp: "First", archived: false }));
  m.board.savedViews = [];
  const ops = []; const save = m.save.bind(m); m.save = (op) => { ops.push(op?.op); return save(op); };
  return { m, ops, window };
}
const order = (m) => plain(m.visibleRows.map((r) => r.id));
const collator = new Intl.Collator(undefined, { numeric: true });
const expected = (m, levels) => [...m.rows].sort((a, b) => { for (const s of levels) { const c = collator.compare(String(a[s.key] ?? ""), String(b[s.key] ?? "")); if (c) return s.dir === "desc" ? -c : c; } return m.rows.indexOf(a) - m.rows.indexOf(b); }).map((r) => r.id);

describe("T3: multi-level sort", () => {
  test("review 12 minor 5: the Sort panel's Save stores ONLY the sort; the view's other unsaved changes stay unsaved", async () => {
    const { m, ops } = await model();
    const view = m.createView("Work");
    m.setQuickStatus("Done"); // an unsaved filter change
    const levels = [{ key: "qty", dir: "desc" }, { key: "serial", dir: "asc" }];
    assert.equal(m.setSortLevels(levels).ok, true);
    const before = ops.length;
    assert.equal(m.saveViewSort(), true);
    assert.deepEqual(ops.slice(before), ["updateViews"]);
    const stored = m.board.savedViews.find((v) => v.id === view.id);
    assert.deepEqual(plain(stored.orderBy), levels); assert.deepEqual([stored.sortKey, stored.sortDirection], ["qty", "desc"]);
    assert.equal(stored.filter, undefined, "the filter change is not saved");
    assert.equal(m.viewChanged, true, "the filter change still shows as unsaved");
    // One level again: stored exactly as a full save would store the sort (viewSnapshot), nothing else.
    m.setSortLevels([{ key: "state", dir: "asc" }]); m.saveViewSort();
    const snap = m.viewSnapshot(), now = m.board.savedViews.find((v) => v.id === view.id);
    assert.deepEqual(plain([now.sortKey, now.sortDirection, now.orderBy ?? null]), plain([snap.sortKey, snap.sortDirection, snap.orderBy ?? null]));
    assert.equal(now.filter, undefined);
    const src = require("fs").readFileSync(require("path").join(__dirname, "../../site/assets/AppController.js"), "utf8");
    assert.match(src, /action==="sort-save".*m\.saveViewSort\(\)/, "the Sort panel uses it"); assert.doesNotMatch(src.match(/action==="sort-save".*/)[0], /saveActiveView/);
  });
  test("one level is kept as sortKey / sortDirection (every release reads it); the order follows it", async () => {
    const { m } = await model();
    assert.deepEqual(plain(m.setSortLevels([{ key: "qty", dir: "asc" }])), { ok: true, changed: true });
    assert.deepEqual([m.sortKey, m.sortDirection, m.viewOrderBy, m.manualSort], ["qty", "asc", null, false]);
    assert.deepEqual(plain(m.sortLevels), [{ key: "qty", dir: "asc" }]);
    assert.deepEqual(order(m), expected(m, [{ key: "qty", dir: "asc" }]));
    assert.deepEqual(plain(m.serverQuery().orderBy), [{ key: "pinned", dir: "desc" }, { key: "qty", dir: "asc" }]);
  });
  test("four levels: the view's orderBy (first level also in sortKey); the browser order = a sort by every level; the server takes pinned + 4", async () => {
    const { m } = await model();
    const levels = [{ key: "state", dir: "asc" }, { key: "prio", dir: "desc" }, { key: "qty", dir: "asc" }, { key: "serial", dir: "desc" }];
    assert.equal(m.setSortLevels(levels).ok, true);
    assert.deepEqual(plain(m.viewOrderBy), levels); assert.deepEqual([m.sortKey, m.sortDirection], ["state", "asc"]);
    assert.deepEqual(plain(m.sortLevels), levels);
    assert.deepEqual(order(m), expected(m, levels), "the rows in the order of all four levels");
    const q = plain(m.serverQuery().orderBy);
    assert.equal(q.length, 5, "pinned first, then every level (none dropped)");
    const board = { columns: COLUMNS };
    assert.deepEqual(F.orderByForBoard(q, board).map((s) => s.key), ["pinned", "state", "prio", "qty", "serial"], "the server accepts pinned + 4");
    assert.throws(() => F.orderByForBoard([...levels, { key: "due", dir: "asc" }], board), /1 to 4/, "five levels without pinned are refused");
    assert.throws(() => F.orderByForBoard([{ key: "pinned", dir: "desc" }, ...levels, { key: "due", dir: "asc" }], board), /1 to 4/, "pinned + 5 is refused");
    assert.throws(() => F.cleanOrderBy([{ key: "pinned", dir: "desc" }, ...levels]), /1 to 4/, "a saved view's orderBy stays at four");
    assert.doesNotThrow(() => F.cleanOrderBy(levels));
  });
  test("refused, and nothing changes: five levels, a column twice, an unknown column, a Group column", async () => {
    const { m } = await model();
    m.setSortLevels([{ key: "qty", dir: "asc" }]);
    const before = JSON.stringify([m.sortKey, m.sortDirection, m.viewOrderBy, m.manualSort]);
    const five = ["state", "prio", "qty", "serial", "due"].map((key) => ({ key, dir: "asc" }));
    assert.match(m.setSortLevels(five).error, /at most 4 levels/);
    assert.match(m.setSortLevels([{ key: "qty", dir: "asc" }, { key: "qty", dir: "desc" }]).error, /once/);
    assert.match(m.setSortLevels([{ key: "nope", dir: "asc" }]).error, /column/);
    assert.match(m.setSortLevels([{ key: "grp", dir: "asc" }]).error, /column/);
    assert.equal(JSON.stringify([m.sortKey, m.sortDirection, m.viewOrderBy, m.manualSort]), before);
    assert.equal(m.sortableColumns.some((c) => c.type === "group"), false, "a Group column isn't offered (the server can't sort by it)");
  });
  test("Main Table: the sort never writes the board's manualOrder, saves nothing board-wide, and Clear returns to the board's order", async () => {
    for (const manualOrder of [true, false]) {
      const { m, ops } = await model(30, { manualOrder });
      const own = order(m);
      m.setSortLevels([{ key: "notes", dir: "asc" }, { key: "qty", dir: "desc" }]);
      assert.equal(m.board.manualOrder, manualOrder, "the board's shared setting is unchanged");
      assert.equal(ops.includes("updateBoard"), false, "no board save");
      assert.notDeepEqual(order(m), own);
      assert.deepEqual(plain(m.setSortLevels([])), { ok: true, changed: true });
      assert.deepEqual([m.sortKey, m.viewOrderBy, m.manualSort, m.board.manualOrder], ["", null, manualOrder, manualOrder]);
      assert.deepEqual(order(m), own, "back to the board's own order");
      m.resetMainView(); assert.deepEqual(plain(m.sortLevels), [], "Main Table's sort lasts for the session only (leaving it resets it)");
    }
  });
  test("a view: several levels are saved as orderBy (+ sortKey), reopen with the same levels, and don't show as changed", async () => {
    const { m } = await model();
    m.board.savedViews = [{ id: 7, name: "Sorted", status: "All", view: "table", hiddenColumns: [] }];
    m.applyView(7);
    const levels = [{ key: "prio", dir: "asc" }, { key: "due", dir: "desc" }, { key: "serial", dir: "asc" }];
    m.setSortLevels(levels);
    assert.equal(m.viewChanged, true);
    const snap = m.viewSnapshot();
    assert.deepEqual([snap.sortKey, snap.sortDirection, plain(snap.orderBy)], ["prio", "asc", levels]);
    if (viewState) assert.doesNotThrow(() => viewState(plain(snap), 0), "the server stores it");
    Object.assign(m.board.savedViews[0], plain(snap));
    m.resetMainView(); m.applyView(7);
    assert.deepEqual(plain(m.sortLevels), levels); assert.equal(m.viewChanged, false);
    assert.deepEqual(order(m), expected(m, levels));
    // A view that keeps an orderBy keeps that shape for one level too, so its unchanged sort never shows as changed.
    m.setSortLevels([{ key: "prio", dir: "asc" }]);
    assert.deepEqual(plain(m.viewSnapshot().orderBy), [{ key: "prio", dir: "asc" }]);
    // The same levels again: not a change.
    m.setSortLevels(levels); assert.deepEqual(plain(m.setSortLevels(levels)), { ok: true, changed: false });
  });
  test("an older view (sortKey only) opens as one level; one saved by an older release's Ctrl+click (orderBy, sortKey \"\") as its levels", async () => {
    const { m } = await model();
    m.board.savedViews = [{ id: 1, name: "Old", sortKey: "qty", sortDirection: "asc", view: "table" }, { id: 2, name: "Ctrl", sortKey: "", orderBy: [{ key: "state", dir: "desc" }, { key: "qty", dir: "asc" }], view: "table" }];
    m.applyView(1); assert.deepEqual(plain(m.sortLevels), [{ key: "qty", dir: "asc" }]);
    m.applyView(2); assert.deepEqual(plain(m.sortLevels), [{ key: "state", dir: "desc" }, { key: "qty", dir: "asc" }]); assert.equal(m.viewChanged, false);
  });
});

describe("T3: the per-person count limits are never reached by one tab (T2 risk)", () => {
  const adapterOf = (window) => new window.ResourceApiAdapter({ baseUrl: "http://localhost.invalid/api/v1", fetch: async () => { throw new Error("no network in this test"); } });
  test("a tab keeps to half of each limit: requests past the budget wait for a free slot (counts 60 / 10 s, facets 20 / 10 s)", async () => {
    const { window } = loadBrowser();
    const a = adapterOf(window), B = window.ResourceApiAdapter.BUDGETS;
    assert.ok(B.count.per * 2 <= 120 && B.facets.per * 2 <= 40, "two busy tabs together stay under the server's limits (routes/resources.js)");
    for (const kind of ["count", "facets"]) {
      let clock = 0; const sent = [];
      const opts = { now: () => clock, wait: async (ms) => { clock += ms; } };
      for (let i = 0; i < 150; i += 1) { await a.budgeted(kind, async () => { sent.push(clock); return {}; }, opts); clock += 20; } // a burst: one every 20 ms
      const per = B[kind].per;
      for (let i = 0; i < sent.length; i += 1) assert.ok(sent.filter((t) => t >= sent[i] && t < sent[i] + 10000).length <= per, `${kind}: never more than ${per} in any 10 s`);
      assert.equal(sent.length, 150, `${kind}: every request is still sent (later, not dropped)`);
    }
  });
  test("I3: a tab runs at most 2 counts and 1 Quick count at once (half the server's 4 / 2 per person); the rest wait, none is dropped", async () => {
    const { window } = loadBrowser();
    const a = adapterOf(window), cap = window.ResourceApiAdapter.IN_FLIGHT;
    assert.deepEqual({ ...cap }, { count: 2, facets: 1 });
    const src = require("fs").readFileSync(require("path").join(__dirname, "../src/routes/resources.js"), "utf8");
    assert.match(src, /countRunning = inFlightLimiter\(\{ perKey: 4,/); assert.match(src, /facetRunning = inFlightLimiter\(\{ perKey: 2,/);
    for (const kind of ["count", "facets"]) {
      let running = 0, peak = 0; const gates = [];
      const jobs = Array.from({ length: 6 }, (_, i) => a.budgeted(kind, async () => { running += 1; peak = Math.max(peak, running); await new Promise((r) => gates.push(r)); running -= 1; return i; }));
      const tick = setInterval(() => gates.shift()?.(), 5);
      assert.deepEqual(await Promise.all(jobs), [0, 1, 2, 3, 4, 5]);
      clearInterval(tick);
      assert.equal(peak, cap[kind], `${kind}: at most ${cap[kind]} at once`);
    }
    // A failed request frees its slot too.
    await assert.rejects(a.budgeted("facets", async () => { throw new window.StorageError(window.StorageError.CODES.VALIDATION_ERROR, "bad"); }));
    assert.equal(await a.budgeted("facets", async () => "next"), "next");
  });
  test("review 12 minor 6: after a rollback to a release that takes 4 sort entries, a T3 tab drops its last level and keeps working", async () => {
    const { window } = loadBrowser();
    const sent = [];
    const fetch = async (url) => {
      const u = new URL(String(url), "http://localhost.invalid"), orderBy = JSON.parse(u.searchParams.get("orderBy") || "[]");
      sent.push(orderBy.map((s) => s.key));
      if (orderBy.length > 4) return new Response(JSON.stringify({ error: { code: "VALIDATION_ERROR", message: "orderBy must list 1 to 4 columns." } }), { status: 400, headers: { "Content-Type": "application/json" } });
      return new Response(JSON.stringify({ items: [], nextCursor: null, limit: 200 }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    const a = new window.ResourceApiAdapter({ baseUrl: "http://localhost.invalid/api/v1", fetch });
    const id = "b".repeat(24); a.boards.set(id, { id, groups: [], columns: [] }); a.resolve = (x) => x;
    const five = [{ key: "pinned", dir: "desc" }, { key: "state", dir: "asc" }, { key: "prio", dir: "desc" }, { key: "qty", dir: "asc" }, { key: "serial", dir: "asc" }];
    const page = await a.loadFiltered(id, { orderBy: five });
    assert.deepEqual(plain(page.ids), []);
    assert.deepEqual(sent, [["pinned", "state", "prio", "qty", "serial"], ["pinned", "state", "prio", "qty"]], "refused once, then the first four");
    await a.loadFiltered(id, { orderBy: five });
    assert.equal(sent.length, 3); assert.deepEqual(sent[2], ["pinned", "state", "prio", "qty"], "later requests keep to four at once");
    // Other refusals are not retried.
    const b = new window.ResourceApiAdapter({ baseUrl: "http://localhost.invalid/api/v1", fetch: async () => new Response(JSON.stringify({ error: { code: "VALIDATION_ERROR", message: "filter is not valid." } }), { status: 400, headers: { "Content-Type": "application/json" } }) });
    b.boards.set(id, { id, groups: [], columns: [] }); b.resolve = (x) => x;
    await assert.rejects(b.loadFiltered(id, { orderBy: five }), (e) => e.code === "VALIDATION_ERROR", "a refusal for another reason comes back as it was");
    assert.equal(b.orderByMax, undefined, "and the sort is not limited for it");
  });
  test("a 429 (several tabs at once) is asked once more after 3 s; a second 429 is reported", async () => {
    const { window } = loadBrowser();
    const a = adapterOf(window), E = window.StorageError;
    let calls = 0, waited = 0; const opts = { now: () => 0, wait: async (ms) => { waited += ms; } };
    const limited = () => new E(E.CODES.RATE_LIMITED, "Too many");
    assert.deepEqual(await a.budgeted("count", async () => { calls += 1; if (calls === 1) throw limited(); return { total: 3 }; }, opts), { total: 3 });
    assert.equal(calls, 2); assert.equal(waited, window.ResourceApiAdapter.RETRY_MS);
    calls = 0;
    await assert.rejects(a.budgeted("count", async () => { calls += 1; throw limited(); }, opts), (e) => e.code === "RATE_LIMITED");
    assert.equal(calls, 2, "asked twice, then the error is shown as before");
    await assert.rejects(a.budgeted("count", async () => { throw new E(E.CODES.VALIDATION_ERROR, "bad"); }, opts), (e) => e.code === "VALIDATION_ERROR", "other errors are not retried");
  });
  test("live changes on a board the server filters refresh its totals at most once per 800 ms", async () => {
    const { m } = await model(5);
    let counts = 0;
    m.storage.countFiltered = async () => { counts += 1; return { total: 5, groups: {} }; };
    m.serverView = { total: 5, groups: {}, query: m.serverQuery() };
    const start = Date.now();
    await new Promise((resolve) => { const t = setInterval(() => { m.scheduleViewCount(); if (Date.now() - start > 2500) { clearInterval(t); setTimeout(resolve, 900); } }, 10); });
    // ~250 live changes in 2.5 s → at most ceil(2.5 / 0.8) + 1 refreshes; over 10 s that is at most 13, far under 120.
    assert.ok(counts >= 2 && counts <= 4, `refreshes: ${counts}`);
  });
});
