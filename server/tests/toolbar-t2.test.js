// T2 Quick filters on the real browser model in Node (FilterValues.js + BoardModel.js; synthetic data only).
//   - choices per column type are kept as ONE top-level condition of the one filter (in / checked / unchecked / datePreset, several
//     periods as an "or" group on that column), OR within a column and AND across columns; clearing removes only that condition;
//   - conditions the panel can't show (other comparisons, mixed groups, a top-level OR) are never edited or dropped, and are
//     counted as "+ N advanced conditions"; a top-level OR is read-only; the server's limits are checked first;
//   - counts in the browser equal the records that choosing a value shows (visibleRows), and equal the SERVER's counts for the same
//     records and conditions (GET /boards/:id/records/facets on the fake MongoDB);
//   - where counts come from: computed here only for a completely loaded board ("full"); a board loaded in steps asks the server;
//     a saved copy or a board still arriving shows none; a refused (S0-B) view shows none;
//   - the 2,000-record threshold: browser counting of 8 columns over 2,000 records is measured (printed) and bounded.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { loadBrowser } = require("./support/browser-model");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const F = require("../src/domain/record-filter");
const FV = require("../../site/assets/FilterValues.js");

const plain = (v) => JSON.parse(JSON.stringify(v));
const ME = "user:aaaaaaaaaaaaaaaaaaaaaaaa", ANA = "user:bbbbbbbbbbbbbbbbbbbbbbbb";
const COLUMNS = [
  { key: "serial", label: "Item", type: "text", required: true }, { key: "state", label: "State", type: "status", options: ["Open", "Done", "Waiting"] },
  { key: "prio", label: "Priority", type: "priority", options: ["Low", "High"] }, { key: "tags", label: "Tags", type: "dropdown", options: ["Red", "Blue", "Green"], multiple: true },
  { key: "owner", label: "Owner", type: "owner" }, { key: "ok", label: "OK", type: "checkbox" }, { key: "due", label: "Due", type: "date" },
  { key: "qty", label: "Qty", type: "number" }, { key: "notes", label: "Notes", type: "text" }, { key: "grp", label: "Group", type: "group" }, { key: "docs", label: "Docs", type: "files" }
];
const day = (n) => F.addDays(F.dayIn(), n);
function values(i) {
  const v = { serial: `Job ${i}`, state: ["Open", "Done", "Waiting", ""][i % 4], prio: ["Low", "High", ""][i % 3], tags: [["Red"], ["Red", "Blue"], [], ["Green"], ["Blue"]][i % 5], owner: [[ME], [ANA], [ME, ANA], []][(i >> 1) % 4], due: [day(0), day(1), day(-1), day(10), day(-40), ""][i % 6], notes: ["north yard", "south yard", "east"][i % 3] };
  if (i % 5 !== 4) v.ok = i % 3 === 0;
  if (i % 5 !== 0) v.qty = (i % 4) * 5;
  return v;
}
async function model(n = 40) {
  const { window } = loadBrowser();
  const m = new window.BoardModel(new window.StorageService(new window.LocalAsyncAdapter()));
  await m.init();
  m.screen = "board"; m.currentBoardId = m.workspace.boards[0].id; m.me = ME;
  m.board.columns = plain(COLUMNS); m.board.groups = ["First", "Second"];
  m.board.records = Array.from({ length: n }, (_, i) => ({ id: `r${i}`, ...values(i), grp: i % 3 === 2 ? "" : ["First", "Second"][i % 3], archived: i === n - 1 }));
  return m;
}
const keysOf = (m) => FV.quickColumns(m).map((c) => c.key);

describe("T2: quick choices are one condition each in the one filter", () => {
  test("columns offered, in order: labels, people, choices, checkbox, date, group, text, number (never files)", async () => {
    const m = await model();
    assert.deepEqual(keysOf(m), ["state", "prio", "owner", "tags", "ok", "due", "grp", "serial", "notes", "qty"]);
  });
  test("each type: the condition written; OR within a column, AND across; clearing removes only that column's condition", async () => {
    const m = await model();
    assert.equal(FV.toggle(m, "state", "Open"), ""); assert.equal(FV.toggle(m, "state", ""), "");
    assert.equal(FV.toggle(m, "owner", "@me"), ""); assert.equal(FV.toggle(m, "ok", "true"), "");
    assert.equal(FV.toggle(m, "due", "today"), ""); assert.equal(FV.toggle(m, "due", "tomorrow"), ""); assert.equal(FV.toggle(m, "grp", "First"), "");
    assert.deepEqual(plain(m.viewFilter), { op: "and", rules: [{ key: "state", cmp: "in", values: ["Open", ""] }, { key: "owner", cmp: "in", values: ["@me"] }, { key: "ok", cmp: "checked" }, { key: "grp", cmp: "in", values: ["First"] }], groups: [{ op: "or", rules: [{ key: "due", cmp: "datePreset", values: ["today"] }, { key: "due", cmp: "datePreset", values: ["tomorrow"] }] }] });
    assert.deepEqual(FV.selection(m, "due"), ["today", "tomorrow"]);
    assert.doesNotThrow(() => F.cleanFilter(plain(m.viewFilter)), "the server accepts it");
    FV.toggle(m, "ok", "false"); assert.deepEqual(FV.selection(m, "ok"), [], "Checked and Unchecked together = no condition");
    FV.toggle(m, "due", "today"); assert.deepEqual(plain(m.viewFilter.rules.at(-1)), { key: "due", cmp: "datePreset", values: ["tomorrow"] }, "one period left: a plain condition");
    FV.setSelection(m, "state", []);
    assert.deepEqual(plain(m.viewFilter.rules.map((r) => r.key)), ["owner", "grp", "due"]);
    // Records shown: every remaining condition (AND across columns).
    const shown = m.visibleRows.map((r) => r.id), expect = m.rows.filter((r) => !r.archived && r.owner.includes(ME) && r.grp === "First" && r.due === day(1)).map((r) => r.id);
    assert.deepEqual(plain(shown).sort(), expect.sort());
  });
  test("never drops what it can't show: other comparisons, mixed groups and a top-level OR stay; OR is read-only; counted as advanced", async () => {
    const m = await model();
    const extra = { op: "and", rules: [{ key: "notes", cmp: "contains", values: ["yard"] }, { key: "state", cmp: "notIn", values: ["Done"] }], groups: [{ op: "or", rules: [{ key: "prio", cmp: "in", values: ["High"] }, { key: "kind", cmp: "empty" }] }] };
    m.setViewFilter(plain(extra));
    assert.equal(FV.advancedCount(m), 3, "contains, notIn, and the mixed group's rule on an existing column (a deleted column drops out)");
    FV.toggle(m, "state", "Open");
    assert.deepEqual(plain(m.viewFilter.rules), [...extra.rules, { key: "state", cmp: "in", values: ["Open"] }], "the notIn stays; the quick choice is added beside it");
    assert.deepEqual(plain(m.viewFilter.groups), extra.groups, "the group stays");
    FV.setSelection(m, "state", []);
    assert.deepEqual(plain(m.viewFilter), extra, "clearing the quick choice gives back exactly what was there");
    const or = { op: "or", rules: [{ key: "state", cmp: "in", values: ["Open"] }, { key: "prio", cmp: "in", values: ["High"] }] };
    m.setViewFilter(plain(or));
    assert.equal(m.quickEditable, false);
    assert.match(FV.toggle(m, "state", "Done"), /only be changed in Advanced/);
    assert.deepEqual(plain(m.viewFilter), or, "unchanged");
    assert.deepEqual(FV.selection(m, "state"), [], "an OR isn't shown as choices");
  });
  test("the server's limits are checked first (100 values in one column)", async () => {
    const m = await model();
    FV.setSelection(m, "notes", Array.from({ length: 100 }, (_, i) => `v${i}`));
    assert.match(FV.toggle(m, "notes", "one more"), /at most 100 values/);
    assert.equal(m.viewFilter.rules[0].values.length, 100);
  });
  test("the chips row shows a date column's several periods as one quick chip (not as advanced)", async () => {
    const m = await model();
    FV.toggle(m, "due", "today"); FV.toggle(m, "due", "nextWeek");
    const q = m.quickProjection;
    assert.equal(q.groups.length, 1); assert.equal(q.advanced, 0);
    assert.equal(m.removeTopGroup(q.groups[0].index), true); assert.equal(m.viewFilter, null);
  });
});

describe("T2: counts in the browser", () => {
  const counted = (m, key, value) => { const before = plain(m.viewFilter); FV.setSelection(m, key, [value]); const n = m.visibleRows.length; m.setViewFilter(before); return n; };
  test("every value's count equals the records that choosing it shows (own conditions left out, others applied, search text too)", async () => {
    const m = await model();
    for (const setup of [() => {}, () => { FV.toggle(m, "state", "Open"); FV.toggle(m, "state", "Done"); FV.toggle(m, "tags", "Red"); }, () => { FV.toggle(m, "owner", "@me"); FV.toggle(m, "due", "today"); FV.toggle(m, "due", ""); m.query = "yard"; }]) {
      m.setViewFilter(null); m.query = ""; setup();
      const r = FV.localFacets(m, keysOf(m));
      assert.equal(r.total, m.visibleRows.length, "total = the records shown");
      for (const key of keysOf(m)) for (const { value, count } of r.facets[key].values) {
        if (key === "owner" && value === ME) continue; // "Me" is offered as @me
        assert.equal(count, counted(m, key, value), `${key}=${JSON.stringify(value)}`);
      }
    }
  });
  test("where counts come from: complete board → here; loaded in steps → the server; saved copy / still loading → none; refused view → none", async () => {
    const m = await model();
    assert.equal(FV.countSource(m), "local");
    for (const [state, filterOnServer, expected] of [["full", true, "local"], ["partial", true, "server"], ["cached", true, "pending"], ["loading", true, "pending"], ["none", true, "pending"], ["partial", false, "pending"]]) {
      m.boardLoadState = () => ({ state }); Object.defineProperty(m.storage, "canFilterOnServer", { value: filterOnServer, configurable: true });
      assert.equal(FV.countSource(m), expected, `${state} / server filtering ${filterOnServer}`);
    }
    m.viewAccess = () => ({ state: "refused" }); assert.equal(FV.countSource(m), "refused");
  });
  test("the 2,000-record threshold: counting 8 columns over 2,000 records in the browser is quick (measured)", async () => {
    const m = await model(2000), keys = keysOf(m).slice(0, 8);
    FV.toggle(m, "state", "Open"); FV.toggle(m, "tags", "Red");
    FV.localFacets(m, keys); // warm up
    const times = []; for (let i = 0; i < 5; i += 1) { const t = process.hrtime.bigint(); FV.localFacets(m, keys); times.push(Number(process.hrtime.bigint() - t) / 1e6); }
    const median = times.sort((a, b) => a - b)[2];
    console.log(`T2 browser counts: 2,000 records × 8 columns, median ${median.toFixed(1)} ms (${times.map((t) => t.toFixed(1)).join(", ")})`);
    assert.ok(median < 250, `under 250 ms (${median} ms)`);
  });
});

describe("T2: browser counts equal the server's for the same records", () => {
  let app, client, board, svc;
  before(async () => {
    const issuer = await createTokenIssuer(), owner = issuer.person("Owner Person", { admin: true });
    app = await startEntraApp({ issuer });
    client = new SessionClient(app.url, app.entra.appOrigin); assert.equal((await client.signIn(owner)).status, 201);
    svc = app.dataLayer.services.records;
    const ws = (await client.request("POST", "/api/v1/workspaces", { name: "Parity" })).body.workspace;
    board = (await client.request("POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Parity", columns: COLUMNS, groups: [{ name: "First" }, { name: "Second" }] })).body.board;
    const g = Object.fromEntries(board.groups.map((x) => [x.name, x.id]));
    // People: only real users may be assigned; the browser model uses the same refs as plain values.
    const records = Array.from({ length: 40 }, (_, i) => { const v = values(i); v.owner = []; return { values: v, groupId: i % 3 === 2 ? null : g[["First", "Second"][i % 3]], archived: i === 39 }; });
    assert.equal((await client.request("POST", `/api/v1/boards/${board.id}/records/batch`, { records })).status, 201);
  });
  after(async () => { await app?.close(); });
  test("the same 40 records and conditions: identical counts for every column", async () => {
    const m = await model();
    for (const r of m.board.records) r.owner = [];
    const keys = keysOf(m).filter((k) => k !== "owner");
    for (const filter of [null, { op: "and", rules: [{ key: "state", cmp: "in", values: ["Open", ""] }, { key: "ok", cmp: "checked" }], groups: [{ op: "or", rules: [{ key: "due", cmp: "datePreset", values: ["today"] }, { key: "due", cmp: "in", values: [""] }] }] }]) {
      m.setViewFilter(filter && plain(filter));
      const local = FV.localFacets(m, keys);
      const enc = (q) => Object.fromEntries(Object.entries(q).filter(([, v]) => v).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]));
      const server = { ...(await svc.facets(new ObjectId(board.id), enc({ keys: keys.slice(0, 8).join(","), filter, limit: "200" }), {})).facets, ...(await svc.facets(new ObjectId(board.id), enc({ keys: keys.slice(8).join(","), filter, limit: "200" }), {})).facets };
      for (const key of keys) {
        const asMap = (vals) => Object.fromEntries(vals.filter((x) => x.count).map((x) => [x.value, x.count]));
        const a = asMap(local.facets[key].values), b = asMap(server[key].values);
        // Owner decision (release prep): Blank keeps each path's production reading. On a complete board (here) an empty list is
        // blank; on the server it isn't (it counts under no value). Each path's counts match its own list; only "" may differ,
        // by exactly the records whose cell is an empty list.
        const emptyLists = m.visibleRows.filter((r) => Array.isArray(r[key]) && r[key].length === 0).length;
        if (emptyLists) { assert.equal((a[""] || 0) - (b[""] || 0), emptyLists, `${key}: Blank differs by the empty lists only`); delete a[""]; delete b[""]; }
        assert.deepEqual(a, b, `${key} under ${JSON.stringify(filter)}`);
      }
    }
  });
});
