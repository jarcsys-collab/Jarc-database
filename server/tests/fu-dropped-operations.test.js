// A refused pin, record delete or group change, then a newer form or import that saves: the newer work stays exactly as saved, the
// refused operation is NOT repeated (by itself or by Retry), and it is listed for Review with what wasn't done and how to do it.
// Real browser model, storage queue and resource adapter over the real resource API on fake MongoDB; failures injected at fetch:
//   busy 429 (confirmed refusal), refused 503, unreachable (never reaches the server), unanswered (stored, but its answer is lost).
// Checked each time: the screen, the records and groups on the server, a newly opened tab, and every write sent. Synthetic data only.
const { test, describe, before, after } = require("node:test");
const strict = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");
const { startMongoApp, api } = require("./helpers");
const { loadBrowser } = require("./support/browser-model");

const plain = (x) => (x === undefined ? x : JSON.parse(JSON.stringify(x)));
const same = (a, b, m) => strict.deepEqual(plain(a), plain(b), m);
const until = async (check, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await new Promise((r) => setTimeout(r, 5)); } return false; };
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "note", label: "Note", type: "text" }];
const answer = (status, code) => new Response(JSON.stringify({ error: { code, message: "synthetic" } }), { status, headers: { "Content-Type": "application/json" } });
let on, ws;
const call = (method, p, body) => api(on.url, method, `/api/v1${p}`, body);
before(async () => { on = await startMongoApp(); ws = (await call("POST", "/workspaces", { name: "Dropped operations" })).body.workspace.id; });
after(async () => { await on.close(); });

async function openTab(boardId) {
  const net = { faults: [], writes: [] };
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || "GET"; if (method === "GET") return fetch(url, init);
    const fault = net.faults.shift() || null; net.writes.push({ method, path: new URL(String(url)).pathname, body: String(init.body || ""), fault });
    if (fault === "busy") return answer(429, "RATE_LIMITED");
    if (fault === "refused") return answer(503, "SERVICE_UNAVAILABLE");
    if (fault === "unreachable") throw new TypeError("synthetic network failure");
    const response = await fetch(url, init);
    if (fault === "unanswered") { await response.text(); throw new TypeError("synthetic network failure"); }
    return response;
  };
  const browser = loadBrowser(), m = browser.newResourceModel({ baseUrl: `${on.url}/api/v1`, fetchImpl });
  await m.init(); await m.loadFeatures(); m.openBoard(boardId, ws);
  strict.ok(await until(() => !["loading", "none"].includes(m.boardLoadState(boardId).state)), "board loaded");
  const settle = async () => { for (let last = null; last !== m.lastSave;) { last = m.lastSave; await last; await m.storage.queue; } };
  await settle();
  return { m, net, settle, kept: () => browser.events.flatMap((e) => (e.type === "jarc-kept-edits" ? e.detail.entries : e.type === "jarc-rollback" ? e.detail.keptEdits || [] : [])) };
}
const byName = (list) => list.sort((a, b) => (a.name < b.name ? -1 : 1));
const shown = (m) => ({ rows: byName(m.rows.map((r) => ({ name: r.serial, note: r.note || "", pinned: Boolean(r.pinned) }))), groups: m.board.groups.slice() });
// Records A, B (pinned) and C; groups North, South, West.
const START = { rows: [{ name: "A", note: "a", pinned: false }, { name: "B", note: "b", pinned: true }, { name: "C", note: "c", pinned: false }], groups: ["North", "South", "West"] };
async function world() {
  const made = (await call("POST", `/workspaces/${ws}/boards`, { name: `Ops ${Math.random()}`, columns: COLUMNS, groups: START.groups.map((name) => ({ name })) })).body.board;
  for (const r of START.rows) strict.equal((await call("POST", `/boards/${made.id}/records`, { values: { serial: r.name, note: r.note }, groupId: made.groups[0].id })).status, 201);
  const t = await openTab(made.id), { m } = t;
  m.togglePin(m.rows.find((r) => r.serial === "B").id); await t.settle();
  const server = async () => ({ rows: byName((await call("GET", `/boards/${made.id}/records?limit=1000`)).body.items.map((r) => ({ name: r.values.serial, note: r.values.note || "", pinned: Boolean(r.pinned) }))), groups: (await call("GET", `/boards/${made.id}`)).body.board.groups.map((g) => g.name) });
  const w = { ...t, boardId: made.id, server, id: (name) => m.rows.find((r) => r.serial === name).id, ids: (...names) => names.map((n) => w.id(n)),
    async everywhere(expected, label) { await t.settle(); same({ screen: shown(m), server: await server() }, { screen: expected, server: expected }, label); same(shown((await openTab(made.id)).m), expected, `${label}: a newly opened tab`); } };
  same(shown(m), START, "start");
  return w;
}
const brief = (e) => ({ name: e.recordName, label: e.label, yours: e.yours, redo: e.redo, reason: e.reason, unconfirmed: e.unconfirmed });
const CHECK_GROUPS = "Check the board's groups. Rename or delete a group from its menu; add one with Add new group at the end of the board.";
const PIN = (what) => `Open the record's menu and choose ${what} record.`;
const OPS = {
  pin: [(w) => w.m.togglePin(w.id("A")), { name: "A", label: "Pin record", yours: "Pin record", redo: PIN("Pin") }, /"pinned":true/],
  unpin: [(w) => w.m.togglePin(w.id("B")), { name: "B", label: "Unpin record", yours: "Unpin record", redo: PIN("Unpin") }, /"pinned":false/],
  "delete one": [(w) => w.m.remove(w.ids("C")), { name: "C", label: "Delete record", yours: "C", redo: "Check that it should still be deleted, then open the record's menu and choose Delete." }, null],
  "delete two": [(w) => w.m.remove(w.ids("A", "C")), { name: "2 records", label: "Delete records", redo: "Check that they should still be deleted, then select them and choose Delete." }, null],
  "new group": [(w) => w.m.addGroup("East"), { name: "Group “East”", label: "Add group", yours: "Add “East”", redo: "Choose Add new group at the end of the board and enter “East”." }, /East/],
  "delete group": [(w) => w.m.deleteGroup("West", "North"), { name: "Group “West”", label: "Delete group", yours: "Delete “West”", redo: "Check that it should still be deleted, then open the group's menu and choose Delete group." }, null],
  "rename group": [(w) => w.m.renameGroup("South", "Sur"), { name: "Group “South”", label: "Change groups", yours: "Change group “South” to “Sur”", redo: CHECK_GROUPS }, /Sur/]
};
const row = (name, note = "") => ({ name, note, pinned: false });
const with_ = (...rows) => ({ ...START, rows: byName([...START.rows.filter((r) => !rows.some((x) => x.name === r.name)), ...rows]) });
const NEWER = {
  "form: new record": [(w) => w.m.upsert({ serial: "Form", note: "kept" }), with_(row("Form", "kept"))],
  "form: edited record": [(w) => w.m.upsert({ id: w.id("B"), serial: "B", note: "form text" }), with_({ name: "B", note: "form text", pinned: true })],
  import: [(w) => w.m.importRows([{ Item: "I1" }, { Item: "I2" }], { serial: "Item" }), with_(row("I1"), row("I2"))]
};
const deletes = (w) => w.net.writes.filter((x) => !x.fault && (x.method === "DELETE" || /delete/i.test(x.path)));

for (const [what, [act, entry, sign]] of Object.entries(OPS)) describe(`${what} refused`, () => {
  for (const [newer, [save, after_]] of Object.entries(NEWER)) for (const fault of ["busy", "refused", "unreachable"]) for (const how of ["direct", "dialog"]) {
    test(`${newer} (${how}) saves after it (${fault}): the newer work stays, the operation is listed and never repeated`, async () => {
      const w = await world(); w.net.faults.push(fault); act(w); await w.settle();
      same(shown(w.m), START, "the refused operation went back"); strict.ok(w.m.failure, "Retry is offered"); same(w.kept(), [], "nothing listed while Retry still offers it");
      const from = w.net.writes.length;
      if (how === "dialog") strict.equal((await w.m.applyAfterSave(() => save(w))).ok, true); else { save(w); strict.equal(await w.m.lastSave, true); }
      await w.everywhere(after_, "after the newer save");
      const kept = w.kept(); strict.equal(kept.length, 1, JSON.stringify(kept.map(brief)));
      const got = brief(kept[0]); if (what === "delete two") { same(got.yours.split("\n").sort(), ["A", "C"]); delete got.yours; }
      same(got, { ...entry, reason: "superseded", unconfirmed: fault === "unreachable" }); strict.equal(kept[0].operation, true);
      same([w.m.saveState, w.m.failure], ["saved", null], "no Retry that could undo the newer work");
      strict.equal(await w.m.retryFailedSave(), true); await w.everywhere(after_, "Retry pressed anyway");
      const later = w.net.writes.slice(from); strict.equal(deletes(w).length, 0, "no delete was sent");
      if (sign) strict.ok(!later.some((x) => sign.test(x.body) && (!/pinned/.test(sign.source) || x.path.includes(w.id(entry.name)) || x.body.includes(w.id(entry.name)))), "the operation was not sent again");
      strict.equal(w.kept().length, 1, "listed once");
    });
  }
});

describe("what is listed, and what isn't", () => {
  const form = async (w) => { w.m.upsert({ serial: "Form", note: "kept" }); strict.equal(await w.m.lastSave, true); };
  const refuse = async (w, ...acts) => { w.net.faults.push("busy"); for (const a of acts) a(w); await w.settle(); };
  test("a pin, a delete and a new group in one refused batch: each is listed", async () => {
    const w = await world(); await refuse(w, OPS.pin[0], OPS["delete one"][0], OPS["new group"][0]); await form(w);
    same(w.kept().map((e) => e.label).sort(), ["Add group", "Delete record", "Pin record"]); await w.everywhere(NEWER["form: new record"][1], "newer work");
  });
  test("a refused cell edit and a refused pin: the value and the pin are both listed", async () => {
    const w = await world(); await refuse(w, (x) => x.m.updateCell(x.id("C"), "note", "typed"), OPS.pin[0]); await form(w);
    same(w.kept().map((e) => [e.label, e.yours]).sort(), [["Note", "typed"], ["Pin record", "Pin record"]]);
  });
  for (const what of ["pin", "delete one", "new group", "delete group", "rename group"]) {
    test(`${what} done again by the person: saved, nothing listed`, async () => {
      const w = await world(); await refuse(w, OPS[what][0]); OPS[what][0](w); await w.settle(); same([w.m.saveState, w.kept()], ["saved", []]);
      await form(w); same(w.kept(), [], "nor after a newer form");
    });
    test(`${what}: Retry alone saves it; nothing listed`, async () => {
      const w = await world(); await refuse(w, OPS[what][0]); strict.equal(await w.m.retryFailedSave(), true); same(w.kept(), []);
      const s = shown(w.m); same(await w.server(), s); strict.notDeepEqual(s, START);
    });
    test(`${what}: Retry refused again, then a form: listed once`, async () => {
      const w = await world(); await refuse(w, OPS[what][0]); w.net.faults.push("busy"); strict.equal(await w.m.retryFailedSave(), false); same(w.kept(), []);
      await form(w); strict.equal(w.kept().length, 1); await w.everywhere(NEWER["form: new record"][1], "newer work");
    });
    test(`${what}, then another refused change: listed, and Retry sends only the newer change`, async () => {
      const w = await world(); await refuse(w, OPS[what][0]); await refuse(w, (x) => x.m.updateCell(x.id("B"), "note", "second"));
      same(w.kept().map((e) => [e.label, e.reason]), [[OPS[what][1].label, "replaced"]]);
      strict.equal(await w.m.retryFailedSave(), true); await w.everywhere(with_({ name: "B", note: "second", pinned: true }), "Retry"); strict.equal(w.kept().length, 1);
    });
  }
  test("no answer came back (the server did it): never called 'not done', said to be unconfirmed", async () => {
    const w = await world(); w.net.faults.push("unanswered"); OPS["delete one"][0](w); await w.settle(); w.m.upsert({ serial: "Form" }); await w.settle();
    same(w.kept().map((e) => [e.label, e.unconfirmed]), [["Delete record", true]]);
    strict.ok(!(await w.server()).rows.some((r) => r.name === "C")); strict.ok((await w.server()).rows.some((r) => r.name === "Form"));
  });
  test("a record moved to another board is not called deleted", async () => {
    const w = await world(), other = (await call("POST", `/workspaces/${ws}/boards`, { name: "Target", columns: COLUMNS })).body.board.id;
    const a = { id: "x", records: [{ id: "r1", serial: "R" }], groups: [] }, state = (one, two) => ({ data: { workspaces: [{ boards: [{ ...a, records: one }, { id: other, records: two, groups: [] }] }] } });
    // It is a move to that board (listed as one, so Retry can never send half of it), and nothing else: above all not a delete.
    const Model = w.m.constructor, ops = Model.stateOps(state([], [{ id: "r1", serial: "R" }]), state([{ id: "r1", serial: "R" }], []));
    same(ops.map((o) => [o.kind, o.boardId, o.toId, o.records]), [["boardMove", "x", other, [{ id: "r1", name: "R" }]]]); strict.ok(!ops.some((o) => o.kind === "delete"), "never called deleted");
    same(Model.stateOps(state([], []), state([{ id: "r1", serial: "R" }], [])).map((o) => o.kind), ["delete"]);
  });
  test("a group deleted and another added at the same place: both names are given", async () => {
    const w = await world(); await refuse(w, (x) => x.m.deleteGroup("West", "North"), (x) => x.m.addGroup("East")); await form(w);
    same(w.kept().map((e) => e.yours), ["Change group “West” to “East”"]);
  });
  // Review of 62f41ab, F1: which group was renamed and which deleted can't be told, so Review claims neither.
  for (const [name, acts, yours] of [
    ["renamed and moved", [(x) => x.m.renameGroup("West", "Oeste"), (x) => x.m.moveGroup("Oeste", -1)], "Change group “West” to “Oeste”"],
    ["one deleted, another renamed", [(x) => x.m.deleteGroup("South", "North"), (x) => x.m.renameGroup("West", "Oeste")], "Renamed or deleted: “South”, “West”\nNew names: “Oeste”"],
    ["one added above a renamed one", [(x) => x.m.renameGroup("West", "Oeste"), (x) => x.m.addGroup("Extra", { at: 2 })], "Renamed or deleted: “West”\nNew names: “Extra”, “Oeste”"]
  ]) test(`groups ${name}: never told to delete a renamed group`, async () => {
    const w = await world(); await refuse(w, ...acts); await form(w);
    same(w.kept().map((e) => [e.label, e.yours, e.redo]), [["Change groups", yours, CHECK_GROUPS]]); await w.everywhere(NEWER["form: new record"][1], "newer work");
  });
  // F2: done again, then changed once more before the answer: both saved, so nothing is left undone.
  test("pinned again, then unpinned at once: not listed", async () => {
    const w = await world(); await refuse(w, OPS.pin[0]); OPS.pin[0](w); OPS.pin[0](w); await w.everywhere(START, "unpinned"); same(w.kept(), []);
  });
  test("a group added again, then renamed at once: not listed", async () => {
    const w = await world(); await refuse(w, OPS["new group"][0]); OPS["new group"][0](w); w.m.renameGroup("East", "Este"); await w.settle(); same([w.m.saveState, w.kept()], ["saved", []]);
  });
  test("a refused group, then a refused batch that holds it again: not listed while Retry offers it, nor once it is saved", async () => {
    const w = await world(); await refuse(w, OPS["new group"][0]); await refuse(w, OPS["new group"][0], OPS["delete group"][0]); same(w.kept(), []);
    strict.equal(await w.m.retryFailedSave(), true); same(w.kept(), []); same((await w.server()).groups, ["North", "South", "East"]);
  });
  // F3 / G2: a colleague's live update replaces the record in the failed change, so Retry would no longer do the operation.
  const colleague = async (w, name) => {
    const r = (await call("GET", `/records/${w.id(name)}`)).body.record; strict.equal((await call("PATCH", `/records/${r.id}`, { expectedVersion: r.version, values: { note: "theirs" } })).status, 200);
    w.m.applyRemote((await w.m.storage.adapter.recheck({ boardId: w.boardId }))?.reconcile);
  };
  for (const what of ["pin", "delete one"]) test(`${what} refused, a colleague changes that record: listed once, then a form saves; their change stays`, async () => {
    const w = await world(), name = what === "pin" ? "A" : "C"; await refuse(w, OPS[what][0]); await colleague(w, name); await form(w);
    same(w.kept().map((e) => [e.recordName, e.label]), [[name, OPS[what][1].label]]); await w.everywhere(with_({ name, note: "theirs", pinned: false }, row("Form", "kept")), "both kept");
  });
  test("a pin and a cell of one record refused, a colleague changes it, a form saves: both are listed", async () => {
    const w = await world(); await refuse(w, OPS.pin[0], (x) => x.m.updateCell(x.id("A"), "note", "mine")); await colleague(w, "A"); await form(w);
    same(w.kept().map((e) => [e.label, e.yours]).sort(), [["Note", "mine"], ["Pin record", "Pin record"]]);
  });
  test("a pin refused, a colleague changes that record: Retry never says saved for a pin that wasn't done", async () => {
    const w = await world(); await refuse(w, OPS.pin[0]); await colleague(w, "A"); same([w.m.failure, w.kept().map((e) => [e.label, e.reason])], [null, [["Pin record", "live"]]]);
  });
  test("a refused delete of a record a large board no longer has loaded is still listed", async () => {
    const w = await world(); await refuse(w, OPS["delete one"][0]);
    w.m.board.records = w.m.rows.filter((r) => r.serial !== "C"); same(w.m.keptOperations({ ...w.m.failure }, "superseded").length, 0, "still offered by Retry");
    const failure = w.m.failure; w.m.failure = null; w.m.boardLoadState = () => ({ state: "partial" }); same(w.m.keptOperations(failure, "superseded").map((e) => e.yours), ["C"]);
  });
  test("a record a colleague deleted meanwhile: the pin says so, the delete isn't listed", async () => {
    for (const [what, expected] of [["pin", [["Pin record", true, "The record has been deleted since."]]], ["delete one", []]]) {
      const w = await world(), id = w.id(what === "pin" ? "A" : "C"); await refuse(w, OPS[what][0]);
      const r = (await call("GET", `/records/${id}`)).body.record; strict.ok([200, 204].includes((await call("DELETE", `/records/${id}?expectedVersion=${r.version}`)).status));
      w.m.applyRemote((await w.m.storage.adapter.recheck({ boardId: w.boardId }))?.reconcile); await form(w);
      same(w.kept().map((e) => [e.label, e.deleted, e.redo]), expected, what);
    }
  });
});

describe("Review, messages and the Lock warning", () => {
  const ASSETS = path.resolve(__dirname, "..", "..", "site", "assets");
  const store = { getItem: () => null, setItem() {}, removeItem() {} };
  const context = vm.createContext({ console, Intl, Date, URL, URLSearchParams, AbortController, setTimeout, clearTimeout, structuredClone, crypto: globalThis.crypto, navigator: { onLine: true }, location: { search: "" }, localStorage: store, sessionStorage: store, dispatchEvent() {}, addEventListener() {},
    document: { documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: () => null, querySelectorAll: () => [], body: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false } } }, CustomEvent: class { constructor(t, i) { this.type = t; this.detail = i?.detail; } } });
  context.window = context;
  for (const f of ["ColumnTypes.js", "IconLibrary.js", "AppView.js", "ResourceApiAdapter.js", "StorageService.js", "BoardModel.js"]) vm.runInContext(fs.readFileSync(path.join(ASSETS, f), "utf8"), context, { filename: f });
  const source = fs.readFileSync(path.join(ASSETS, "AppController.js"), "utf8"), boot = source.indexOf('try { new AppController(document.querySelector("#app")); }'); strict.ok(boot > 0);
  vm.runInContext(`${source.slice(0, boot)}\nglobalThis.AppController = AppController;`, context, { filename: "AppController.js" });
  const controller = () => {
    const c = Object.create(context.AppController.prototype), button = { dataset: {}, classList: { toggle() {} }, innerHTML: "", title: "", setAttribute(k, v) { this[k] = v; } }, view = new context.AppView({ innerHTML: "" });
    view.overlay = (html) => { c.html = html; }; view.toast = (text, action) => { c.toasts.push([text, action?.label]); return null; }; view.play = () => {};
    return Object.assign(c, { button, view, toasts: [], ready: true, busy: false, auth: { authenticated: true }, entraGate: null, entra: null, root: { querySelector: (s) => (s === ".save-state" ? button : null), querySelectorAll: () => [] },
      model: { saveState: "saved", storage: { adapter: { mode: "resource" }, stopChecks() {} }, pendingSummary: () => null, pendingMark: () => null, idOf: (x) => x } });
  };
  const op = (n, extra = {}) => ({ id: `b|op|pin|${n}`, operation: true, boardId: "b", boardName: "Board", recordId: n, recordName: `R-${n}`, field: null, label: "Pin record", yours: "Pin record", redo: PIN("Pin"), now: null, deleted: false, conflict: false, unconfirmed: false, reason: "superseded", ...extra });
  const cell = (extra = {}) => ({ id: "b|r|note", boardId: "b", boardName: "Board", recordId: "r", recordName: "R", field: "note", label: "Note", yours: "typed", now: "n", deleted: false, conflict: false, unconfirmed: false, reason: "superseded", ...extra });
  const text = (c) => [c.toasts.flat().join(" "), c.button.innerHTML, c.button.title, c.html, JSON.stringify(c.pendingWarning("lock"))].join("\n");

  test("one operation: named in the message and Review, with the steps; only Forget is offered", () => {
    const c = controller(); c.onKeptEdits({ entries: [op(1)] }); c.showUnsavedCreates();
    strict.match(c.toasts[0][0], /“Pin record” for R-1 wasn't done\. It is no longer waiting for Retry, and JARC won't do it by itself\./); strict.equal(c.toasts[0][1], "Review");
    strict.equal(c.button.dataset.state, "kept"); strict.match(c.html, /R-1 · Pin record/); strict.match(c.html, /Not done/); strict.ok(c.html.includes(c.view.escape(PIN("Pin"))));
    same([...c.html.matchAll(/data-action="(kept-[^"]+|retry[^"]*)"/g)].map((x) => x[1]), ["kept-edit-forget"]);
    strict.doesNotMatch(text(c), /value|you typed/i, "an operation is not a typed value");
    strict.match(c.pendingWarning("lock").title, /changes that weren't saved/);
    c.keptEditAction("kept-edit-forget", op(1).id); same(c.keptEdits, []); strict.equal(c.pendingWarning("lock"), null);
  });
  test("unconfirmed: never called 'not done' or 'not saved'", () => {
    const c = controller(); c.onKeptEdits({ entries: [op(1, { unconfirmed: true })] }); c.showUnsavedCreates();
    strict.match(c.toasts[0][0], /couldn't confirm whether “Pin record” for R-1 was done — check the board/); strict.match(c.html, /Not confirmed/);
    strict.doesNotMatch([c.toasts[0][0], c.button.innerHTML, c.button.title, JSON.stringify(c.pendingWarning("lock"))].join("\n"), /wasn't (done|saved)|not (done|saved)/i);
  });
  test("with typed values: both are shown, values keep Copy", () => {
    const c = controller(); c.onKeptEdits({ entries: [cell(), op(1)] }); c.showUnsavedCreates();
    strict.match(c.toasts[0][0], /^2 earlier changes weren't saved/); strict.equal((c.html.match(/data-action="kept-edit-copy"/g) || []).length, 1); strict.match(c.html, /Forget all</);
    const d = controller(); d.onKeptEdits({ entries: [op(1), cell({ conflict: true })] }); strict.match(d.toasts[0][0], /^Conflict: someone else changed R first/); strict.match(d.toasts[0][0], /Your 2 unsaved changes are/);
  });
  test("typed values alone keep their wording", () => {
    const c = controller(); c.onKeptEdits({ entries: [cell()] }); c.showUnsavedCreates();
    strict.match(c.toasts[0][0], /Your earlier change to Note on R/); strict.equal(c.toasts[0][1], "Review your value"); strict.match(c.html, /Values JARC didn't save/); strict.match(c.button.title, /Click to review and copy it\.$/); strict.match(c.pendingWarning("lock").text, /a value you typed that wasn't saved/);
  });
  test("names are escaped", () => {
    const c = controller(), x = "<img src=x onerror=1>"; c.onKeptEdits({ entries: [op(1, { recordName: x, yours: x, redo: x, boardName: x })] }); c.showUnsavedCreates(); strict.ok(!c.html.includes("<img src=x"));
  });
  test("cleared when the session ends", () => { const c = controller(); c.onKeptEdits({ entries: [op(1)] }); c.auth = { authenticated: false }; c.stopReconnect(); same(c.keptEdits, []); });
});
