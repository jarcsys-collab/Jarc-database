// T1 (Board Toolbar and Filter plan §12): one filter model, on the real browser model and markup in Node (no browser,
// synthetic data only).
//   - legacy view settings (status, personFilter, quickFilter mine / due, the T0 columnFilter) are read as rules of the one
//     filter when a view opens, with the same records as before; a view nobody saves again keeps them stored as they were;
//     "recent" (no rule the server can store) stays a separate setting; nothing is lifted past the server's limits;
//   - quick controls (Show / Status / Person, chips) edit only the top level of an AND list; a top-level OR is read-only
//     there; switching Quick ↔ Advanced never drops a condition (the advanced panel edits the same tree);
//   - the column header's Filter… writes into the same filter (under an OR it wraps, never drops);
//   - the browser checks the server's limits (25 conditions, 10 groups, depth 3, 100 values, 500 characters) exactly as
//     domain/record-filter.js refuses them;
//   - the toolbar: New record → Search → Person → Filter | ▾ → Sort → Hide → Group by → ⋯ (Forms in ⋯), badges count
//     conditions / sort levels / hidden columns (never records); the Views bar has no "Filter conditions…".
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");
const { loadBrowser } = require("./support/browser-model");
const { viewState } = require("../src/domain/board-schema");
const { cleanFilter } = require("../src/domain/record-filter");

const ASSETS = path.resolve(__dirname, "..", "..", "site", "assets");
const ME = "user:aaaaaaaaaaaaaaaaaaaaaaaa", ANA = "user:bbbbbbbbbbbbbbbbbbbbbbbb";
const plain = (v) => JSON.parse(JSON.stringify(v));
const day = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };

async function boardModel(window = loadBrowser().window) {
  const m = new window.BoardModel(new window.StorageService(new window.LocalAsyncAdapter()));
  await m.init();
  m.screen = "board"; m.currentBoardId = m.workspace.boards[0].id; m.me = ME; m.__window = window;
  m.board.records = [
    { status: "Done", owner: [ME], notes: "north site", dueDate: day(2) },
    { status: "Done", owner: [ANA], notes: "south site", dueDate: day(20) },
    { status: "Working on it", owner: [ME, ANA], notes: "north site", dueDate: day(-3) },
    { status: "Stuck", owner: [], notes: "", dueDate: day(5) },
    { status: "", owner: [ANA], notes: "south site", dueDate: "" }
  ].map((r, i) => ({ id: `r${i}`, serial: `JOB-${100 + i}`, ...r }));
  return m;
}
const ids = (m) => plain(m.visibleRows.map((r) => r.id).sort());
// The records the older settings showed: set them live on Main Table (still supported there as separate settings).
function legacyRows(m, v) {
  m.openMainTable();
  Object.assign(m, { status: v.status || "All", personFilter: v.personFilter || "", quickFilter: v.quickFilter || "all", columnFilter: m.constructor.columnFilterFrom(v.columnFilter), viewFilter: v.filter || null });
  const out = ids(m);
  m.openMainTable();
  return out;
}

// Owner decision (release prep): only status and person are lifted into conditions (exact equality: the same records on a
// complete board and on a large board). The older "My records", "Due soon" and column filter stay settings of their own and keep
// production's matching on each path; opening or saving a view never rewrites them.
describe("T1: legacy view settings: status and person become rules; My records, Due soon and column filters stay as they are", () => {
  const CF = JSON.stringify({ key: "notes", op: "contains", value: "north" }), CF2 = JSON.stringify({ key: "notes", op: "not-empty", value: "" });
  const cases = [
    ["status", { status: "Done" }, [{ key: "status", cmp: "in", values: ["Done"] }], {}],
    ["personFilter", { personFilter: ANA }, [{ key: "owner", cmp: "in", values: [ANA] }], {}],
    ["quickFilter mine", { quickFilter: "mine" }, [], { quickFilter: "mine" }],
    ["quickFilter due", { quickFilter: "due" }, [], { quickFilter: "due" }],
    ["columnFilter (T0)", { columnFilter: CF }, [], { columnFilter: CF }],
    ["all of them", { status: "Done", personFilter: ME, quickFilter: "due", columnFilter: CF2 }, [{ key: "status", cmp: "in", values: ["Done"] }, { key: "owner", cmp: "in", values: [ME] }], { quickFilter: "due", columnFilter: CF2 }]
  ];
  for (const [name, settings, rules, kept] of cases) {
    test(`${name}: the same records; ${rules.length ? "status / person as rules" : "kept as it is"}; the view unchanged; the stored settings untouched`, async () => {
      const m = await boardModel();
      const view = { id: 7, name: "Legacy", view: "table", ...settings };
      m.board.savedViews = [view];
      const before = legacyRows(m, view);
      const stored = plain(view);
      m.applyView(7);
      assert.deepEqual(plain(m.viewFilter), rules.length ? { op: "and", rules } : null);
      assert.equal(m.status, "All"); assert.equal(m.personFilter, "");
      assert.equal(m.quickFilter, kept.quickFilter || "all");
      assert.deepEqual(plain(m.columnFilter), kept.columnFilter ? JSON.parse(kept.columnFilter) : null);
      assert.deepEqual(ids(m), before, "the same records as the older settings showed");
      assert.equal(m.viewChanged, false, "a view nobody changed is not shown as changed");
      assert.deepEqual(plain(view), stored, "stored exactly as it was (until saved again)");
      assert.equal(m.filterConditionCount, rules.length + Object.keys(kept).length, "the Filter badge counts conditions and kept settings");
      // Saving writes status / person as `filter` (every older release reads it) and keeps the other older settings exactly.
      m.saveActiveView();
      const state = viewState(plain(m.__window.ResourceApiAdapter.viewState(view)), 0);
      if (rules.length) assert.deepEqual(state.filter, { op: "and", rules }, "the server accepts and keeps it"); else assert.equal(state.filter ?? null, null);
      assert.equal(state.status, "All"); assert.equal(state.personFilter, "");
      assert.equal(state.quickFilter, kept.quickFilter || "all");
      if (kept.columnFilter) assert.deepEqual(JSON.parse(state.columnFilter), JSON.parse(kept.columnFilter), "the column filter is saved as it was"); else assert.equal(state.columnFilter ?? null, null);
      m.applyView(7);
      assert.deepEqual(ids(m), before);
      assert.equal(m.viewChanged, false);
    });
  }

  test("added to a view's own conditions: AND lists gain the rules; an OR list becomes a group beside them (never dropped)", async () => {
    const m = await boardModel();
    const and = { op: "and", rules: [{ key: "notes", cmp: "notEmpty" }] }, or = { op: "or", rules: [{ key: "notes", cmp: "contains", values: ["north"] }, { key: "status", cmp: "in", values: ["Stuck"] }] };
    m.board.savedViews = [{ id: 1, name: "A", status: "Done", filter: and }, { id: 2, name: "O", status: "Done", filter: or }];
    for (const [id, expected] of [[1, { op: "and", rules: [...and.rules, { key: "status", cmp: "in", values: ["Done"] }] }], [2, { op: "and", rules: [{ key: "status", cmp: "in", values: ["Done"] }], groups: [or] }]]) {
      const v = m.board.savedViews.find((x) => x.id === id), before = legacyRows(m, v);
      m.applyView(id);
      assert.deepEqual(plain(m.viewFilter), expected);
      assert.deepEqual(ids(m), before);
      assert.equal(m.viewChanged, false);
    }
  });

  test("'Recently updated' stays a separate setting (the server stores updatedAt only from a fixed date)", async () => {
    const m = await boardModel();
    m.board.records[0].updatedAt = new Date().toISOString();
    m.board.savedViews = [{ id: 1, name: "Recent", quickFilter: "recent", status: "Done" }];
    m.applyView(1);
    assert.equal(m.quickFilter, "recent");
    assert.deepEqual(plain(m.viewFilter), { op: "and", rules: [{ key: "status", cmp: "in", values: ["Done"] }] });
    assert.deepEqual(ids(m), ["r0"]);
    assert.equal(m.quickShow, "recent");
    assert.equal(m.filterConditionCount, 2);
    assert.equal(m.viewChanged, false);
  });

  test("a view whose lifted filter would pass the server's limits keeps its older settings as they were (nothing lost)", async () => {
    const m = await boardModel();
    const full = { op: "and", rules: Array.from({ length: 25 }, (_, i) => ({ key: "notes", cmp: "notContains", values: [`x${i}`] })) };
    m.board.savedViews = [{ id: 1, name: "Full", status: "Done", filter: full }];
    const before = legacyRows(m, m.board.savedViews[0]);
    m.applyView(1);
    assert.equal(m.status, "Done", "kept as the separate setting");
    assert.equal(m.viewFilter, full);
    assert.deepEqual(ids(m), before);
    assert.equal(m.viewChanged, false);
  });

  test("no status / owner / date column: the settings are kept as they were (as before, they filter nothing)", async () => {
    const m = await boardModel();
    m.board.columns = m.board.columns.filter((c) => !["status", "owner"].includes(c.type));
    m.board.savedViews = [{ id: 1, name: "Odd", status: "Done", personFilter: ANA, quickFilter: "mine" }];
    m.applyView(1);
    assert.equal(m.status, "Done"); assert.equal(m.personFilter, ANA); assert.equal(m.quickFilter, "mine");
    assert.equal(m.viewChanged, false);
  });
});

describe("review 12 minor 4: Show → My records never drops a Person selection", () => {
  test("a selection of other people keeps them and adds Me (any of them), with a notice; Me alone is replaced as before", async () => {
    const m = await boardModel();
    m.openMainTable();
    m.togglePerson(ANA);
    assert.deepEqual(plain(m.quickPeople), [ANA]);
    assert.equal(m.setQuickShow("mine"), true);
    assert.deepEqual(plain(m.quickPeople), [ANA, "@me"], "Ana is kept; Me is added");
    assert.deepEqual(ids(m), ["r0", "r1", "r2", "r4"], "Ana's records and mine");
    assert.match(m.takeQuickNotice(), /Me was added to the .* selection.*Clear that selection to see only yours/);
    assert.equal(m.takeQuickNotice(), "", "shown once");
    m.clearPeople();
    m.setQuickShow("mine");
    assert.deepEqual(plain(m.quickPeople), ["@me"]); assert.equal(m.quickShow, "mine"); assert.equal(m.takeQuickNotice(), "", "nothing to say");
    assert.deepEqual(ids(m), ["r0", "r2"]);
    m.setQuickShow("mine"); assert.deepEqual(plain(m.quickPeople), ["@me"], "again: still Me alone");
    const src = fs.readFileSync(path.join(ASSETS, "QuickFilters.js"), "utf8");
    assert.match(src, /takeQuickNotice\?\.\(\); this\.changed\(""\); if \(note\) this\.view\.toast\(note\)/, "the panel shows the notice");
  });
});

describe("T1: quick controls, the column header and the advanced panel share the filter", () => {
  test("Show / Status / Person write rules; Clear filters clears them all; the badge counts conditions, never records", async () => {
    const m = await boardModel();
    m.openMainTable();
    m.setQuickStatus("Done");
    assert.deepEqual(plain(m.viewFilter), { op: "and", rules: [{ key: "status", cmp: "in", values: ["Done"] }] });
    assert.equal(m.quickStatus, "Done");
    m.setQuickShow("mine");
    assert.equal(m.quickShow, "mine");
    assert.deepEqual(plain(m.quickPeople), ["@me"], "My records is the Person filter's Me");
    assert.deepEqual(ids(m), ["r0"]);
    m.togglePerson(ANA);
    assert.deepEqual(plain(m.quickPeople), ["@me", ANA], "several people: any of them");
    assert.equal(m.quickShow, "all");
    assert.deepEqual(ids(m), ["r0", "r1"]);
    assert.equal(m.filterConditionCount, 2, "2 conditions (status, person), 2 records: the badge is the conditions");
    m.togglePerson("@me");
    assert.deepEqual(plain(m.quickPeople), [ANA]);
    m.setQuickShow("due");
    assert.deepEqual(plain(m.viewFilter.rules.map((r) => r.cmp)), ["in", "in", "datePreset"]);
    m.setQuickShow("all");
    assert.deepEqual(plain(m.viewFilter.rules.map((r) => r.key)), ["status", "owner"], "All records removes only what Show added");
    m.clearPeople(); m.setQuickStatus("All");
    assert.equal(m.viewFilter, null);
    m.setQuickStatus("Done"); m.togglePerson(ME);
    m.clearAllFilters();
    assert.equal(m.viewFilter, null); assert.equal(m.filterConditionCount, 0);
    assert.equal(m.visibleRows.length, 5);
  });

  test("a top-level OR is read-only for the quick controls, the column header wraps it in a group, chips show '+ N'", async () => {
    const m = await boardModel();
    m.openMainTable();
    const or = { op: "or", rules: [{ key: "notes", cmp: "contains", values: ["north"] }, { key: "status", cmp: "in", values: ["Stuck"] }] };
    m.setViewFilter(or);
    assert.equal(m.quickEditable, false);
    assert.deepEqual(plain(m.quickProjection), { rules: [], groups: [], advanced: 2, readOnly: true }); // T2 adds groups (date periods)
    assert.equal(m.setQuickStatus("Done") && m.viewFilter === or, true, "nothing changes");
    assert.equal(m.setQuickShow("mine"), false); assert.equal(m.togglePerson(ME), false); assert.equal(m.removeTopRule(0), false);
    assert.equal(m.viewFilter, or);
    assert.equal(m.setColumnRule("owner", { key: "owner", cmp: "in", values: [ANA] }), "");
    assert.deepEqual(plain(m.viewFilter), { op: "and", rules: [{ key: "owner", cmp: "in", values: [ANA] }], groups: [plain(or)] }, "the OR is kept whole");
    assert.equal(m.quickEditable, true);
    assert.deepEqual(plain(m.quickProjection), { rules: [{ key: "owner", cmp: "in", values: [ANA] }], groups: [], advanced: 2, readOnly: false });
    assert.equal(m.filterConditionCount, 3);
    assert.deepEqual(ids(m), ["r2"], "Ana AND (north OR Stuck)");
    // Removing the chip keeps the advanced group.
    m.removeTopRule(0);
    assert.deepEqual(plain(m.viewFilter), { op: "and", rules: [], groups: [plain(or)] });
    assert.equal(m.filterConditionCount, 2);
  });

  test("Quick → Advanced → Quick never drops a condition: the advanced panel edits the same tree", async () => {
    const m = await boardModel();
    m.openMainTable();
    m.setQuickStatus("Done"); m.togglePerson(ME);
    m.setColumnRule("notes", { key: "notes", cmp: "contains", values: ["north"] });
    const before = plain(m.viewFilter);
    // What the ▾ panel starts from (AppController: a copy of viewFilter) and gives back on Apply (finishFilterDraft keeps
    // every rule with a value): the same tree, plus what was added there.
    const draft = plain(m.viewFilter); draft.groups = [{ op: "or", rules: [{ key: "status", cmp: "in", values: ["Stuck"] }, { key: "notes", cmp: "empty" }] }];
    m.setViewFilter(draft);
    assert.deepEqual(plain(m.viewFilter).rules, before.rules, "the quick conditions are all there");
    assert.equal(m.quickStatus, "Done"); assert.deepEqual(plain(m.quickPeople), [ME]);
    assert.deepEqual(plain(m.quickProjection).advanced, 2, "the group shows as + 2 advanced conditions");
    m.setQuickStatus("Stuck");
    assert.deepEqual(plain(m.viewFilter.groups), draft.groups, "a quick edit leaves the group alone");
  });

  test("the column header's Filter… replaces that column's first top-level condition and maps back for its dialog", async () => {
    const m = await boardModel();
    const BM = m.constructor;
    m.openMainTable();
    for (const f of [{ key: "status", op: "in", value: ["Done", "Stuck"] }, { key: "notes", op: "contains", value: "north" }, { key: "notes", op: "equals", value: "south site" }, { key: "dueDate", op: "on", value: day(2) }, { key: "dueDate", op: "before", value: day(0) }, { key: "notes", op: "empty", value: "" }, { key: "notes", op: "not-empty", value: "" }]) {
      m.openMainTable(); m.columnFilter = f; const t0 = ids(m); m.columnFilter = null;
      assert.equal(m.setColumnRule(f.key, BM.ruleFromColumnFilter(f)), "");
      assert.deepEqual(ids(m), t0, `${f.op}: the same records as T0's column filter`);
      const column = m.board.columns.find((c) => c.key === f.key);
      assert.deepEqual(plain(BM.columnFilterFromRule(m.columnRule(f.key), column)), f, `${f.op}: the dialog shows it again`);
      assert.equal(m.isColumnFiltered(f.key), true);
      m.setColumnRule(f.key, null);
      assert.equal(m.isColumnFiltered(f.key), false);
    }
    assert.equal(BM.columnFilterFromRule({ key: "notes", cmp: "startsWith", values: ["n"] }, m.board.columns.find((c) => c.key === "notes")), null, "only the advanced panel shows startsWith");
  });
});

describe("T1: the browser checks the server's limits before sending", () => {
  const rule = (i) => ({ key: "notes", cmp: "notContains", values: [`v${i}`] });
  const nest = (depth) => (depth === 0 ? { op: "and", rules: [rule(0)] } : { op: "and", rules: [rule(depth)], groups: [nest(depth - 1)] });
  const cases = [
    ["25 conditions", { op: "and", rules: Array.from({ length: 25 }, (_, i) => rule(i)) }, true],
    ["26 conditions", { op: "and", rules: Array.from({ length: 26 }, (_, i) => rule(i)) }, false],
    ["10 groups", { op: "and", rules: [rule(0)], groups: Array.from({ length: 10 }, (_, i) => ({ op: "or", rules: [rule(i + 1)] })) }, true],
    ["11 groups", { op: "and", rules: [rule(0)], groups: Array.from({ length: 11 }, (_, i) => ({ op: "or", rules: [rule(i + 1)] })) }, false],
    ["3 levels", nest(3), true],
    ["4 levels", nest(4), false],
    ["100 values", { op: "and", rules: [{ key: "status", cmp: "in", values: Array.from({ length: 100 }, (_, i) => `s${i}`) }] }, true],
    ["101 values", { op: "and", rules: [{ key: "status", cmp: "in", values: Array.from({ length: 101 }, (_, i) => `s${i}`) }] }, false],
    ["a 500-character value", { op: "and", rules: [{ key: "notes", cmp: "contains", values: ["x".repeat(500)] }] }, true],
    ["a 501-character value", { op: "and", rules: [{ key: "notes", cmp: "contains", values: ["x".repeat(501)] }] }, false]
  ];
  for (const [name, filter, fits] of cases) {
    test(`${name}: ${fits ? "accepted" : "refused"} here and on the server`, () => {
      const { window } = loadBrowser();
      const message = window.BoardModel.filterLimitError(filter);
      assert.equal(message === "", fits, message);
      if (fits) assert.doesNotThrow(() => cleanFilter(filter)); else assert.throws(() => cleanFilter(filter));
    });
  }
});

// The real AppView markup for the board screen (as toolbar-t0.test.js renders it).
function markup(m, { overflow = false } = {}) {
  let overlay = "";
  const document = { documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: (s) => (s === "#overlay-root" ? { set innerHTML(v) { overlay = v; }, get innerHTML() { return overlay; } } : null) };
  const context = vm.createContext({ window: {}, document, console, Intl, Date, URL, URLSearchParams, encodeURIComponent, decodeURIComponent, setTimeout: () => 0, clearTimeout() {}, BoardModel: m.constructor, CSS: { escape: (s) => s } });
  for (const file of ["AppView.js", "IconLibrary.js", "Appearance.js", "BoardGroups.js", "CommentsPanel.js"]) vm.runInContext(fs.readFileSync(path.join(ASSETS, file), "utf8"), context);
  const root = { innerHTML: "" }, view = new context.window.AppView(root);
  view.render(m);
  if (overflow) { view.showViewOverflow(m); return overlay; }
  return { html: root.innerHTML, view, overlay: () => overlay };
}

describe("T1: toolbar markup", () => {
  test("order: New record → Search → Person → Filter | ▾ → Sort → Hide → Group by → ⋯; no Filter conditions… in the Views bar; Forms in ⋯", async () => {
    const m = await boardModel();
    m.openMainTable();
    Object.defineProperty(m.storage, "canFilterOnServer", { value: true, configurable: true }); m.features = { nativeForms: true };
    const { html } = markup(m);
    const tools = html.slice(html.indexOf('<section class="board-tools">'), html.indexOf("</section>", html.indexOf('<section class="board-tools">')));
    const order = ['data-action="open-form"', 'id="board-search"', 'data-menu="people"', 'data-menu="filter"', 'data-action="view-filter"', 'data-action="sort"', 'data-action="column-picker"', 'data-menu="groupby"', 'data-action="view-overflow"'].map((s) => tools.indexOf(s));
    assert.ok(order.every((p) => p >= 0), JSON.stringify(order));
    assert.deepEqual([...order].sort((a, b) => a - b), order, "in this order");
    assert.doesNotMatch(tools, /data-action="form-menu"/, "Forms is not in the toolbar");
    assert.match(markup(m, { overflow: true }), /data-action="form-menu"/, "Forms is in ⋯");
    const tabs = html.slice(html.indexOf('class="view-tabs"'), html.indexOf("</div>", html.indexOf('class="view-tabs"')));
    assert.doesNotMatch(tabs, /Filter conditions/, "no Filter conditions… in the Views bar");
    assert.match(tools, /<button type="button" class="tool-button filter-advanced-toggle[^"]*" data-action="view-filter" aria-haspopup="dialog" aria-expanded="false" aria-label="Advanced filters"/);
    assert.match(tools, /aria-label="Person"/);
  });

  test("badges: Filter = conditions, Person = avatars, Hide = hidden columns, Sort = levels; never a record count", async () => {
    const m = await boardModel();
    m.openMainTable();
    m.setQuickStatus("Done"); m.togglePerson("@me"); m.togglePerson(ANA); m.setColumnRule("notes", { key: "notes", cmp: "notEmpty" });
    m.board.columns.find((c) => c.key === "priority").visible = false;
    m.board.columns.find((c) => c.key === "invoice").visible = false;
    m.board.columns.find((c) => c.key === "invoiceDate").visible = false;
    const { html } = markup(m);
    const filter = html.match(/<button[^>]*data-menu="filter"[^>]*>[\s\S]*?<\/button>/)[0];
    assert.match(filter, /aria-label="Filter, 3 conditions on"/);
    assert.match(filter, /<small class="tool-count" aria-hidden="true">3<\/small>/);
    assert.match(filter, /data-status="Done"/);
    const person = html.match(/<button[^>]*data-menu="people"[^>]*>[\s\S]*?<\/button>/)[0];
    assert.match(person, /aria-label="Person, 2 chosen"/);
    assert.match(person, /<span class="person-avatar">Me<\/span>/);
    const hide = html.match(/<button[^>]*data-action="column-picker"[^>]*>[\s\S]*?<\/button>/)[0];
    assert.match(hide, /aria-label="Hide columns, 3 hidden"/);
    assert.match(hide, /<span class="tool-label">Hide<\/span><small class="tool-count" aria-hidden="true">3<\/small>/); // T3: the label is its own span (it collapses to the icon on narrow screens)
    assert.equal(m.visibleRows.length, 2, "2 records show, and no badge says 2");
    assert.doesNotMatch(filter + person + hide, />2</);
    // Chips: one per top-level condition, then Clear all.
    const chips = html.slice(html.indexOf('class="filter-chips"'));
    assert.equal((chips.match(/data-action="remove-filter" data-key="rule"/g) || []).length, 3);
    assert.match(chips, /data-action="clear-all-filters"/);
  });

  test("the quick panel: header with 'Showing X of Y', the conditions as chips, Show / Status / Person, Advanced filters…", async () => {
    const m = await boardModel();
    m.openMainTable();
    m.setQuickStatus("Done");
    const { view, overlay } = markup(m);
    view.showToolbarMenu(m, "filter");
    const panel = overlay();
    assert.match(panel, /Showing 2 of 5 records/);
    assert.deepEqual([...panel.matchAll(/class="menu-section-label"[^>]*>([^<]*)</g)].map((x) => x[1]), ["Show", "Status", "Person"]);
    assert.match(panel, /class="quick-chip" data-action="remove-filter" data-key="rule" data-index="0"/);
    assert.match(panel, /data-action="view-filter">[\s\S]*Advanced filters…/);
    assert.match(panel, /data-menu="status" data-value="Done"/);
    // A top-level OR: shown, the choices disabled, with an explanation.
    m.setViewFilter({ op: "or", rules: [{ key: "notes", cmp: "empty" }, { key: "status", cmp: "in", values: ["Stuck"] }] });
    view.showToolbarMenu(m, "filter");
    assert.match(overlay(), /2 conditions joined by “any of these” · Edit in advanced/);
    assert.match(overlay(), /data-action="toolbar-choose" disabled aria-disabled="true"/);
    // The Person menu: Me first, several at once.
    m.setViewFilter(null); m.togglePerson(ANA);
    view.showToolbarMenu(m, "people");
    const people = overlay();
    assert.ok(people.indexOf('data-value="@me"') < people.indexOf(`data-value="${ANA}"`));
    assert.match(people, new RegExp(`role="menuitemcheckbox" aria-checked="true" class="is-selected" data-action="toolbar-person" data-value="${ANA}"`));
    assert.match(people, /data-action="toolbar-person-clear"/);
  });
});
