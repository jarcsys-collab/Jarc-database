// Search navigation (locate a search result in its board), the pure parts: BoardModel's reveal of a located record (shown in its
// group despite filters, search text, quick filters, the archived toggle and a large board's unloaded pages; the notice only when
// filters hide it; ended by any filter / view / board change, never changing saved views) and ResourceApiAdapter.locateRecord
// (one GET /records/:id, the record's current board, archived flag and model row). The unchanged browser files run in Node
// (support/browser-model); no browser, no server, synthetic data only. The browser flow: search-navigation-ui.test.js.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { loadBrowser } = require("./support/browser-model");

const plain = (v) => JSON.parse(JSON.stringify(v));
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "state", label: "State", type: "status", options: ["Open", "Done"] }, { key: "notes", label: "Notes", type: "text" }];

async function board() {
  const { window } = loadBrowser();
  const m = new window.BoardModel(new window.StorageService(new window.LocalAsyncAdapter()));
  await m.init();
  m.screen = "board"; m.currentBoardId = m.workspace.boards[0].id;
  m.board.columns = plain(COLUMNS);
  m.board.records = Array.from({ length: 6 }, (_, i) => ({ id: `r${i}`, serial: `Item ${i}`, state: i % 2 ? "Done" : "Open", notes: i === 5 ? "kestrel" : "", archived: false, pinned: false }));
  return { window, m };
}
const shown = (m) => plain(m.visibleRows.map((r) => r.id).sort());

describe("BoardModel: a record located from search is revealed", () => {
  test("a view filter hides it: shown anyway, with the notice; nothing saved changes", async () => {
    const { m } = await board();
    m.setViewFilter({ op: "and", rules: [{ key: "state", cmp: "in", values: ["Open"] }] });
    assert.deepEqual(shown(m), ["r0", "r2", "r4"]);
    const before = JSON.stringify(m.board.savedViews);
    m.reveal("r3");
    assert.deepEqual(shown(m), ["r0", "r2", "r3", "r4"], "the hidden record is shown");
    assert.equal(m.revealHidden, true, "the notice: filters hide it");
    assert.deepEqual(plain(m.viewFilter), { op: "and", rules: [{ key: "state", cmp: "in", values: ["Open"] }] }, "the filter is untouched");
    assert.equal(JSON.stringify(m.board.savedViews), before, "saved views untouched");
  });
  test("a record the view already shows: no notice, listed once", async () => {
    const { m } = await board();
    m.reveal("r1");
    assert.equal(m.revealHidden, false);
    assert.equal(m.visibleRows.filter((r) => r.id === "r1").length, 1);
  });
  test("search text, quick filter, status and the archived toggle are covered", async () => {
    const { m } = await board();
    m.query = "kestrel"; m.reveal("r0");
    assert.deepEqual(shown(m), ["r0", "r5"]); assert.equal(m.revealHidden, true);
    m.query = ""; m.status = "Done"; m.reveal("r0");
    assert.deepEqual(shown(m), ["r0", "r1", "r3", "r5"]);
    m.status = "All"; m.showArchived = true; m.reveal("r2");
    assert.deepEqual(shown(m), ["r2"], "the archived list shows it too"); assert.equal(m.revealHidden, true);
  });
  test("any filter or view change, Main Table, a saved view or another board ends it", async () => {
    const { m } = await board();
    const hide = () => m.setViewFilter({ op: "and", rules: [{ key: "state", cmp: "in", values: ["Open"] }] });
    hide(); m.reveal("r3"); m.query = "item";
    assert.ok(!shown(m).includes("r3"), "typing in the board's search ends the reveal");
    assert.equal(m.revealRecordId, null);
    m.query = ""; m.reveal("r3"); m.quickFilter = "recent"; assert.ok(!shown(m).includes("r3")); m.quickFilter = "all";
    m.reveal("r3"); hide(); m.setViewFilter({ op: "and", rules: [{ key: "state", cmp: "in", values: ["Open", "Open"] }] }); assert.ok(!shown(m).includes("r3"), "a condition changed");
    m.reveal("r3"); m.openMainTable(); assert.equal(m.revealRecordId, null, "Main Table");
    m.board.savedViews = [{ id: "v1", name: "Open only", view: "table", filter: { op: "and", rules: [{ key: "state", cmp: "in", values: ["Open"] }] } }];
    m.reveal("r3"); m.applyView("v1"); assert.equal(m.revealRecordId, null, "a saved view"); assert.ok(!shown(m).includes("r3"));
    m.reveal("r3"); m.clearReveal(); assert.ok(!shown(m).includes("r3"), "Back to view");
    m.workspace.boards.push({ id: "b-other", name: "Other", columns: plain(COLUMNS), groups: [], groupMeta: {}, records: [], savedViews: [], activity: [] });
    const first = m.board.id; m.reveal("r3"); m.openBoard("b-other", m.workspace.id); assert.equal(m.revealRecordId, null, "another board");
    m.openBoard(first, m.workspace.id); assert.ok(!shown(m).includes("r3") || m.revealRecordId === null, "back on the board: not revealed any more");
  });
  test("a large board's server view: a record not among its loaded pages still shows while revealed", async () => {
    const { m } = await board();
    // As startServerView leaves it: rows known before the view started, of which the pages so far hold r0 and r1.
    m.serverView = { key: "k", query: {}, flat: false, token: 1, known: new Set(m.rows.map((r) => r.id)), order: new Map([["r0", 0], ["r1", 1]]), perGroup: new Map(), total: 6, groups: {}, error: false };
    assert.deepEqual(shown(m), ["r0", "r1"]);
    m.reveal("r4");
    assert.deepEqual(shown(m), ["r0", "r1", "r4"]);
    assert.equal(m.revealHidden, false, "not hidden by a filter: no notice");
  });
  test("an ID that isn't on the board reveals nothing", async () => {
    const { m } = await board();
    m.reveal("nope"); assert.equal(m.revealedRow, null); assert.equal(m.visibleRows.length, 6);
  });
});

describe("ResourceApiAdapter.locateRecord", () => {
  const hex = (n) => String(n).padStart(24, "0");
  function adapter(reply) {
    const { window } = loadBrowser();
    const calls = [];
    const fetchImpl = async (url, init) => { calls.push({ url: String(url), method: init.method }); const r = reply(String(url)); return { ok: r.status === 200, status: r.status, headers: { get: () => null }, json: async () => r.body }; };
    const a = new window.ResourceApiAdapter({ baseUrl: "/api/v1", fetch: fetchImpl, timeoutMs: 2000 });
    a.boards.set(hex(2), { id: hex(2), columns: plain(COLUMNS), groups: [{ id: "g1", name: "North" }], load: { state: "partial", recordActivity: {}, activity: [] } });
    return { a, calls, window };
  }
  const record = (over = {}) => ({ id: hex(7), boardId: hex(2), groupId: "g1", values: { serial: "Job 7", state: "Open" }, archived: false, pinned: false, position: 7, version: 3, ...over });
  test("one GET /records/:id: its current board, the archived flag, and the record as a row of that board", async () => {
    const { a, calls } = adapter(() => ({ status: 200, body: { record: record() } }));
    const out = await a.locateRecord(hex(7));
    assert.deepEqual(calls, [{ url: `/api/v1/records/${hex(7)}`, method: "GET" }], "exactly one request, nothing else");
    assert.equal(out.boardId, hex(2)); assert.equal(out.archived, false);
    assert.equal(out.row.id, hex(7)); assert.equal(out.row.serial, "Job 7"); assert.equal(out.row["@group"], "North");
    assert.ok(a.records.has(hex(7)), "the adapter knows it (later edits are updates, not creates)");
  });
  test("archived, and a board this browser doesn't list (row null)", async () => {
    const { a } = adapter(() => ({ status: 200, body: { record: record({ archived: true, boardId: hex(9) }) } }));
    const out = await a.locateRecord(hex(7));
    assert.equal(out.archived, true); assert.equal(out.row, null); assert.equal(a.records.has(hex(7)), false);
  });
  test("404 and 403 come back as NOT_FOUND / FORBIDDEN (the app says the same for both)", async () => {
    for (const [status, code] of [[404, "NOT_FOUND"], [403, "FORBIDDEN"]]) {
      const { a } = adapter(() => ({ status, body: { error: { code, message: "x" } } }));
      await assert.rejects(a.locateRecord(hex(7)), (e) => e.code === code);
    }
  });
  test("an aborted lookup rejects as AbortError (a newer selection replaced it)", async () => {
    const { a } = adapter(() => ({ status: 200, body: { record: record() } }));
    const c = new AbortController(); c.abort();
    await assert.rejects(a.locateRecord(hex(7), { signal: c.signal }), (e) => e.name === "AbortError");
  });
});
