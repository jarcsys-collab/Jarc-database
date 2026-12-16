// A new record edited before its first save finished, then a refused save: the row must not go back to its temporary ID.
//
// A record created or imported in this tab has a temporary ID until its first save is answered. Saves queued meanwhile hold that
// temporary ID in the state and the undo steps they store. When a later save is refused the model goes back to such a state; the row
// then must still be the saved record: every edit works, is saved, and never makes a second record.
//
// Real browser model, storage queue and resource adapter over the real resource API on fake MongoDB. Synthetic data only. Failures and
// delays are injected at fetch, for the next write of a given method:
//   refused     the write never reaches the server; the app's own 503 comes back (for a new record: outcome unknown, never re-sent);
//   busy        the same with a 429 (a confirmed refusal, also for a new record);
//   unreachable the write never reaches the server; the request fails (outcome unknown to the browser);
//   unanswered  the server stores the write, but its answer is lost (outcome unknown to the browser);
//   slow        the write waits before it is sent until released; "late": the server stores it, its answer waits until released.
// Checked each time: the screen (model rows), the records stored on the server, and what a newly opened tab shows.
const { test, describe, before, after } = require("node:test");
const strict = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");
const { startMongoApp, api } = require("./helpers");
const { loadBrowser } = require("./support/browser-model");

const plain = (x) => JSON.parse(JSON.stringify(x));
const same = (actual, expected, message) => strict.deepEqual(plain(actual), plain(expected), message);
const until = async (check, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await new Promise((r) => setTimeout(r, 5)); } return false; };
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "note", label: "Note", type: "text" }, { key: "place", label: "Place", type: "text" }];
const CREATE_PATH = /\/records(\/batch)?$/;

let on, ws, AppController;
const call = (method, p, body) => api(on.url, method, `/api/v1${p}`, body);
const answer = (status, code) => new Response(JSON.stringify({ error: { code, message: "synthetic" } }), { status, headers: { "Content-Type": "application/json" } });

async function openTab(boardId) {
  const net = { faults: [], gates: [], writes: [] };
  const take = (list, method) => { const i = list.findIndex((x) => x.method === method); return i < 0 ? null : list.splice(i, 1)[0]; };
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || "GET"; if (method === "GET") return fetch(url, init);
    const gate = take(net.gates, method), fault = take(net.faults, method)?.fault || null;
    net.writes.push({ method, path: new URL(String(url)).pathname, body: init.body ? JSON.parse(String(init.body)) : null, fault });
    if (gate?.kind === "slow") { gate.reached(); await gate.opened; }
    if (fault === "busy") return answer(429, "RATE_LIMITED");
    if (fault === "refused") return answer(503, "SERVICE_UNAVAILABLE");
    if (fault === "unreachable") throw new TypeError("synthetic network failure");
    const response = await fetch(url, init);
    if (fault === "unanswered") { await response.text(); throw new TypeError("synthetic network failure"); }
    if (gate?.kind === "late") { gate.reached(); await gate.opened; }
    return response;
  };
  const browser = loadBrowser(), m = browser.newResourceModel({ baseUrl: `${on.url}/api/v1`, fetchImpl });
  await m.init(); await m.loadFeatures();
  m.openBoard(boardId, ws);
  strict.ok(await until(() => !["loading", "none"].includes(m.boardLoadState(boardId).state)), "board loaded");
  const settle = async () => { for (let last = null; last !== m.lastSave;) { last = m.lastSave; await last; await m.storage.queue; } };
  await settle();
  return {
    m, net, settle, events: (type) => browser.events.filter((e) => e.type === type).map((e) => e.detail),
    fail: (fault, method = "PATCH") => net.faults.push({ fault, method }),
    // Holds the next write of this method: { inFlight } resolves when it is on its way, release() lets it go on.
    hold(kind = "slow", method = "POST") { let release, reached; const opened = new Promise((r) => { release = r; }), inFlight = new Promise((r) => { reached = r; }); net.gates.push({ method, kind, opened, reached }); return { inFlight, release }; }
  };
}
const CLEAN = { note: "", place: "", pinned: false, archived: false };
const shape = (name, values, flags) => ({ serial: name, note: values.note ?? "", place: values.place ?? "", pinned: Boolean(flags.pinned), archived: Boolean(flags.archived) });
const sorted = (list) => list.sort((a, b) => (a.serial < b.serial ? -1 : a.serial > b.serial ? 1 : 0));
const NAMES = { "import 3": ["I1", "I2", "I3"] };

// A board with one older record, "Old", open in a tab. expect(records): the new records as they must be everywhere; saveState too.
async function world() {
  const made = await call("POST", `/workspaces/${ws}/boards`, { name: `Stale row ${Math.random()}`, columns: COLUMNS }); strict.equal(made.status, 201, JSON.stringify(made.body));
  const boardId = made.body.board.id;
  strict.equal((await call("POST", `/boards/${boardId}/records`, { values: { serial: "Old", note: "old" } })).status, 201);
  const t = await openTab(boardId), { m } = t, rowsOf = (x) => sorted(x.m.rows.map((r) => shape(r.serial, r, r)));
  const stored = async () => (await call("GET", `/boards/${boardId}/records?limit=1000`)).body.items.concat((await call("GET", `/boards/${boardId}/records?limit=1000&archived=true`)).body.items).filter((r, i, all) => all.findIndex((x) => x.id === r.id) === i);
  const server = async () => sorted((await stored()).map((r) => shape(r.values.serial, r.values, r)));
  const OLD = { serial: "Old", ...CLEAN, note: "old" };
  const w = { ...t, boardId, server, screen: () => rowsOf(t),
    row: (serial) => { const r = m.rows.find((x) => x.serial === serial); strict.ok(r, `${serial} is on the board`); return r; },
    note: (serial, text) => m.updateCell(w.row(serial).id, "note", text),
    create(how) { // starts the creation; the names of the new records
      if (how === "quick add") { const id = m.quickAdd(); return [m.rows.find((r) => r.id === id).serial]; }
      if (how === "form") { m.upsert({ serial: "Form" }); return ["Form"]; }
      const names = NAMES[how] || ["I1"]; m.importRows(names.map((n) => ({ Item: n })), { serial: "Item" }); return names;
    },
    async both(records, label, old = OLD) {
      await t.settle(); const expected = sorted([...(old ? [old] : []), ...records.map((r) => ({ ...CLEAN, ...r }))]);
      same({ screen: w.screen(), server: await server() }, { screen: expected, server: expected }, label);
    },
    saved(label) { same({ state: m.saveState, failure: m.failure && "pending" }, { state: "saved", failure: null }, label); },
    async reopened(records, old = OLD) { const n = await openTab(boardId); await n.m.ensureBoardRecords(boardId, { more: true }); same(rowsOf(n), sorted([...(old ? [old] : []), ...records.map((r) => ({ ...CLEAN, ...r }))]), "a newly opened tab"); },
    // Everything agrees and it is saved, here, on the server and in a new tab.
    async everywhere(records, label, old = OLD) { await w.both(records, label, old); w.saved(label); await w.reopened(records, old); }
  };
  return w;
}
// The record is created and its Note typed while the first save is on its way; both are then saved.
async function editedEarly(how, kind = "slow") {
  const w = await world(), gate = w.hold(kind), names = w.create(how); await gate.inFlight;
  for (const n of names) w.note(n, `first ${n}`);
  strict.equal(w.m.saveState, "saving"); strict.equal(w.net.writes.length, 1, "the edits wait for the first save");
  gate.release(); await w.both(names.map((serial) => ({ serial, note: `first ${serial}` })), "created and edited"); w.saved("created and edited");
  return { w, names, name: names[names.length - 1], rest: names.slice(0, -1).map((serial) => ({ serial, note: `first ${serial}` })) };
}
// ...and the next edit is refused: the screen goes back to the saved text, and the record is still the saved one.
async function thenRefused(how, fault, kind) {
  const s = await editedEarly(how, kind), { w, name, rest } = s;
  w.fail(fault); w.note(name, "refused text"); await w.settle();
  strict.equal(w.net.faults.length, 0, "the edit was sent and refused"); strict.equal(w.events("jarc-rollback").length, 1);
  strict.ok(w.m.failure, "Retry is offered"); strict.equal(w.m.saveState, "error");
  await w.both([...rest, { serial: name, note: `first ${name}` }], "after the refusal: the last saved text, here and on the server");
  return s;
}

before(async () => {
  on = await startMongoApp();
  ws = (await call("POST", "/workspaces", { name: "Stale rows" })).body.workspace.id;
  // AppController's methods that keep typed text (the class only, never started: no page needed).
  const source = fs.readFileSync(path.resolve(__dirname, "..", "..", "site", "assets", "AppController.js"), "utf8"), start = 'try { new AppController(document.querySelector("#app")); }';
  const context = vm.createContext({ console }); strict.ok(source.includes(start));
  vm.runInContext(`${source.slice(0, source.indexOf(start))}\nthis.AppController = AppController;`, context, { filename: "AppController.js" });
  AppController = context.AppController;
});
after(async () => { await on?.close?.(); });

// What a person does next on that record: [name, act(w, name), the record(s) expected from it].
const ACTIONS = [
  ["cell edit", (w, n) => w.note(n, "typed again"), (n) => [{ serial: n, note: "typed again" }]],
  ["paste", (w, n) => w.m.updateCells([{ id: w.row(n).id, field: "place", value: "pasted" }]), (n) => [{ serial: n, note: `first ${n}`, place: "pasted" }]],
  ["form edit", (w, n) => w.m.upsert({ ...w.row(n), note: "from the form" }), (n) => [{ serial: n, note: "from the form" }]],
  // The form sends only the fields the person changed (AppController's submit handler), with the row's ID.
  ["form edit, changed fields only", (w, n) => w.m.upsert({ id: String(w.row(n).id), place: "from the form" }), (n) => [{ serial: n, note: `first ${n}`, place: "from the form" }]],
  ["pin", (w, n) => w.m.togglePin(w.row(n).id), (n) => [{ serial: n, note: `first ${n}`, pinned: true }]],
  ["archive", (w, n) => w.m.archiveItem(w.row(n).id), (n) => [{ serial: n, note: `first ${n}`, archived: true }]],
  ["delete", (w, n) => w.m.remove([w.row(n).id]), () => []],
  ["duplicate", (w, n) => w.m.duplicateRecord(w.row(n).id), (n) => [{ serial: n, note: `first ${n}` }, { serial: `${n} copy`, note: `first ${n}` }]]
];

for (const how of ["quick add", "form", "import 1", "import 3"]) describe(`${how}: edited before the first save finished, a later edit refused, then`, () => {
  for (const fault of how === "quick add" ? ["refused", "busy", "unreachable"] : ["refused"]) for (const [what, act, expected] of ACTIONS) {
    test(`${what} (${fault})`, async () => {
      const { w, name, rest } = await thenRefused(how, fault); w.net.writes.length = 0;
      act(w, name);
      await w.everywhere([...rest, ...expected(name)], what);
      strict.ok(w.net.writes.length >= 1, "it was sent");
      strict.equal(w.net.writes.filter((x) => x.method === "POST" && CREATE_PATH.test(x.path)).length, what === "duplicate" ? 1 : 0, "no record is created by it");
    });
  }
  for (const fault of ["refused", "busy", "unreachable"]) test(`Retry: the refused text is offered, then saved (${fault})`, async () => {
    const { w, name, rest } = await thenRefused(how, fault);
    const pending = w.m.pendingSummary();
    same(pending && { count: pending.count, label: pending.label, record: pending.record, value: pending.value }, { count: 1, label: "Note", record: name, value: "refused text" }, "what Retry would send");
    strict.equal(pending.unconfirmed, fault === "unreachable");
    same(w.m.pendingMark(w.row(name).id, "note")?.text, "refused text", "the cell is marked");
    const retry = w.m.retryFailedSave(); strict.equal(w.m.saveState, "saving"); strict.equal(await retry, true);
    await w.everywhere([...rest, { serial: name, note: "refused text" }], "after Retry");
    w.note(name, "and edited"); await w.everywhere([...rest, { serial: name, note: "and edited" }], "edited after Retry");
  });
  test("Retry refused again, then Retry: saved", async () => {
    const { w, name, rest } = await thenRefused(how, "refused");
    w.fail("busy"); strict.equal(await w.m.retryFailedSave(), false); strict.equal(w.m.saveState, "error");
    same(w.m.pendingSummary()?.value, "refused text", "still offered");
    strict.equal(await w.m.retryFailedSave(), true);
    await w.everywhere([...rest, { serial: name, note: "refused text" }], "after the second Retry");
  });
  test("Undo, Redo, then a cell edit", async () => {
    const { w, name, rest } = await thenRefused(how, "refused");
    w.m.undo(); await w.both([...rest, { serial: name }], "the last saved edit is undone");
    w.m.redo(); await w.both([...rest, { serial: name, note: `first ${name}` }], "redone");
    w.m.undo(); w.note(name, "after undo"); await w.everywhere([...rest, { serial: name, note: "after undo" }], "edited after Undo");
  });
});

describe("the edit made while the first save was on its way is itself refused", () => {
  for (const how of ["quick add", "form", "import 1", "import 3"]) for (const fault of ["refused", "busy", "unreachable"]) {
    const start = async () => {
      const w = await world(), gate = w.hold(), names = w.create(how), name = names[names.length - 1], rest = names.slice(0, -1).map((serial) => ({ serial })); await gate.inFlight;
      w.note(name, "refused text"); w.fail(fault); gate.release(); await w.settle();
      strict.equal(w.net.faults.length, 0); strict.equal(w.m.saveState, "error");
      await w.both([...rest, { serial: name }], "created; the edit was refused");
      return { w, name, rest };
    };
    test(`${how} (${fault}): Retry saves it`, async () => {
      const { w, name, rest } = await start(), pending = w.m.pendingSummary();
      same([pending?.count, pending?.record, pending?.value], [1, name, "refused text"], "what Retry would send");
      strict.equal(await w.m.retryFailedSave(), true);
      await w.everywhere([...rest, { serial: name, note: "refused text" }], "after Retry");
      w.note(name, "and edited"); await w.everywhere([...rest, { serial: name, note: "and edited" }], "edited after Retry");
    });
    test(`${how} (${fault}): cell edit, form edit, pin, duplicate, archive, delete`, async () => {
      const { w, name, rest } = await start(), id = () => w.row(name).id;
      w.note(name, "typed again"); await w.both([...rest, { serial: name, note: "typed again" }], "cell edit"); w.saved("cell edit");
      w.m.upsert({ id: String(id()), place: "form" }); await w.both([...rest, { serial: name, note: "typed again", place: "form" }], "form edit");
      w.m.togglePin(id()); await w.both([...rest, { serial: name, note: "typed again", place: "form", pinned: true }], "pin");
      w.m.duplicateRecord(id()); const copy = { serial: `${name} copy`, note: "typed again", place: "form", pinned: true };
      await w.both([...rest, { serial: name, note: "typed again", place: "form", pinned: true }, copy], "duplicate");
      w.m.archiveItem(id()); await w.both([...rest, { serial: name, note: "typed again", place: "form", pinned: true, archived: true }, copy], "archive");
      w.m.remove([id()]); await w.everywhere([...rest, copy], "delete");
    });
  }
});

describe("Undo and Redo of steps taken before the first save finished (no refusal)", () => {
  test("add, edit, then Undo twice and Redo twice, then edit", async () => {
    const { w, name } = await editedEarly("quick add");
    w.m.undo(); await w.both([{ serial: name }], "the edit undone");
    w.m.undo(); await w.both([], "the new record undone");
    w.m.redo(); await w.both([{ serial: name }], "the new record again");
    w.m.redo(); await w.both([{ serial: name, note: `first ${name}` }], "the edit again");
    w.note(name, "more"); await w.everywhere([{ serial: name, note: "more" }], "edited");
  });
  test("add, edit and Undo before the first save finished; Redo and an edit after it", async () => {
    const w = await world(), gate = w.hold(), [name] = w.create("quick add"); await gate.inFlight;
    w.note(name, "typed"); w.m.undo(); gate.release(); await w.both([{ serial: name }], "undone");
    w.m.redo(); await w.both([{ serial: name, note: "typed" }], "redone");
    w.note(name, "more"); await w.everywhere([{ serial: name, note: "more" }], "edited after Redo");
  });
  test("add and Undo before the first save finished; Redo after it, then edit: one record", async () => {
    const w = await world(), gate = w.hold(), [name] = w.create("quick add"); await gate.inFlight;
    w.m.undo(); gate.release(); await w.both([], "undone");
    w.m.redo(); await w.both([{ serial: name }], "added again");
    w.note(name, "more"); await w.both([{ serial: name, note: "more" }], "edited after Redo");
    w.note("Old", "other"); await w.everywhere([{ serial: name, note: "more" }], "another record edited", { serial: "Old", ...CLEAN, note: "other" });
  });
  test("add, edit early, another edit refused, then Undo to before the record, and Redo", async () => {
    const { w, name } = await thenRefused("quick add", "refused");
    w.m.undo(); w.m.undo(); await w.both([], "the new record undone");
    w.m.redo(); await w.both([{ serial: name }], "the new record again");
    w.m.redo(); w.note(name, "more"); await w.everywhere([{ serial: name, note: "more" }], "edited");
  });
});

describe("several records created before the first save finishes", () => {
  for (const fault of ["refused", "busy", "unreachable"]) test(`three quick adds, each edited, then an edit of the second refused (${fault}); each stays editable`, async () => {
    const w = await world(), gate = w.hold(), names = []; names.push(...w.create("quick add")); await gate.inFlight;
    names.push(...w.create("quick add")); w.note(names[0], "a"); names.push(...w.create("quick add")); w.note(names[1], "b"); w.note(names[2], "c");
    gate.release(); const all = (notes) => names.map((serial, i) => ({ serial, note: notes[i] }));
    await w.both(all(["a", "b", "c"]), "all saved");
    w.fail(fault); w.note(names[1], "refused text"); await w.settle(); strict.equal(w.m.saveState, "error");
    await w.both(all(["a", "b", "c"]), "refused");
    same([w.m.pendingSummary()?.count, w.m.pendingSummary()?.value], [1, "refused text"], "what Retry would send");
    strict.equal(await w.m.retryFailedSave(), true); await w.both(all(["a", "refused text", "c"]), "after Retry");
    names.forEach((n, i) => w.note(n, `again ${i}`));
    await w.everywhere(all(["again 0", "again 1", "again 2"]), "each edited again");
  });
  test("three quick adds, a paste over all of them refused, then pasted again", async () => {
    const w = await world(), gate = w.hold(), names = [...w.create("quick add")]; await gate.inFlight;
    names.push(...w.create("quick add"), ...w.create("quick add")); gate.release(); await w.settle();
    const paste = (text) => w.m.updateCells(names.map((n) => ({ id: w.row(n).id, field: "note", value: text })));
    w.note("Old", "x"); await w.settle(); w.fail("refused"); paste("one"); await w.settle(); strict.equal(w.m.saveState, "error");
    strict.equal(paste("two"), 3, "three cells pasted");
    await w.everywhere(names.map((serial) => ({ serial, note: "two" })), "pasted", { serial: "Old", ...CLEAN, note: "x" });
  });
});

describe("the first save itself fails or is answered late", () => {
  for (const how of ["quick add", "form", "import 1", "import 3"]) {
    test(`${how}: refused with a 429, Retry saves record and edit; a later refused edit leaves it editable`, async () => {
      const x = await world(), gate = x.hold(); x.fail("busy", "POST");
      const made = x.create(how), last = made[made.length - 1]; await gate.inFlight; x.note(last, "typed early"); gate.release(); await x.settle();
      const rest = made.slice(0, -1).map((serial) => ({ serial }));
      strict.equal(x.m.saveState, "error"); strict.ok(x.m.failure); await x.both([], "nothing saved, nothing shown");
      strict.equal(await x.m.retryFailedSave(), true); await x.everywhere([...rest, { serial: last, note: "typed early" }], "after Retry");
      x.fail("refused"); x.note(last, "refused text"); await x.settle(); strict.equal(x.m.saveState, "error");
      x.note(last, "typed again"); await x.everywhere([...rest, { serial: last, note: "typed again" }], "edited again");
    });
    test(`${how}: answered late, edited meanwhile, a later edit refused, typed again`, async () => {
      const { w, name, rest } = await thenRefused(how, "refused", "late");
      w.note(name, "typed again"); await w.everywhere([...rest, { serial: name, note: "typed again" }], "typed again");
    });
  }
  test("refused with a 429, Retry saves record and edit; a later edit refused, Undo, then edit: one record", async () => {
    const w = await world(); w.fail("busy", "POST"); const [name] = w.create("quick add"); w.note(name, "typed early"); await w.settle();
    strict.equal(await w.m.retryFailedSave(), true); await w.both([{ serial: name, note: "typed early" }], "after Retry");
    w.fail("refused"); w.note(name, "refused text"); await w.settle(); strict.equal(w.m.saveState, "error");
    w.m.undo(); await w.both([{ serial: name }], "the early edit undone");
    w.note(name, "more"); await w.everywhere([{ serial: name, note: "more" }], "edited after Undo");
  });
  test("Retry creates the record but another record's edit is refused; Retry again, Undo, then edit: one record", async () => {
    const w = await world(); w.fail("busy"); w.note("Old", "changed"); const [name] = w.create("quick add"); w.note(name, "typed"); await w.settle();
    w.fail("refused"); strict.equal(await w.m.retryFailedSave(), false, "the record was created, the edit of Old refused");
    strict.equal(w.m.saveState, "error"); strict.equal(await w.m.retryFailedSave(), true);
    const old = { serial: "Old", ...CLEAN, note: "changed" }; await w.both([{ serial: name, note: "typed" }], "all saved", old);
    w.m.undo(); await w.both([{ serial: name }], "the edit undone", old);
    w.note(name, "more"); await w.everywhere([{ serial: name, note: "more" }], "edited after Undo", old);
  });
});

// A save that stores the new record and is then refused for another record's edit: the new record stays on the board.
describe("a new record stored by a save that then fails", () => {
  const old = { serial: "Old", ...CLEAN, note: "changed" };
  const partly = async () => {
    const w = await world(); w.fail("busy"); w.note("Old", "changed"); const [name] = w.create("quick add"); w.note(name, "typed"); await w.settle();
    w.fail("refused"); strict.equal(await w.m.retryFailedSave(), false);
    await w.both([{ serial: name, note: "typed" }], "the record is shown, the edit of Old isn't saved"); strict.equal(w.m.saveState, "error");
    same([w.m.pendingSummary()].map((p) => [p.count, p.record, p.value]), [[1, "Old", "changed"]], "only that edit is pending");
    return { w, name };
  };
  test("Retry saves the rest; Undo then goes back step by step", async () => {
    const { w, name } = await partly(); strict.equal(await w.m.retryFailedSave(), true);
    await w.everywhere([{ serial: name, note: "typed" }], "after Retry", old);
    w.m.undo(); await w.both([{ serial: name }], "its text undone", old);
    w.m.undo(); await w.everywhere([], "the creation undone", old);
  });
  for (const [what, act, expected] of ACTIONS) test(`without Retry: ${what}`, async () => {
    const { w, name } = await partly(); w.note(name, `first ${name}`); await w.settle(); w.net.writes.length = 0;
    act(w, name); await w.everywhere(expected(name), what);
  });
  test("an edit of another record, then Undo: the new record stays", async () => {
    const { w, name } = await partly(); w.note("Old", "newer"); await w.everywhere([{ serial: name, note: "typed" }], "edited", { ...old, note: "newer" });
    w.m.undo(); await w.everywhere([{ serial: name, note: "typed" }], "undone");
  });
  test("text typed in the new record while Retry runs, then Retry: offered and saved", async () => {
    const w = await world(); w.fail("busy"); w.note("Old", "changed"); const [name] = w.create("quick add"); w.note(name, "typed"); await w.settle();
    const gate = w.hold(); w.fail("refused"); const retry = w.m.retryFailedSave(); await gate.inFlight; w.note(name, "typed later"); gate.release();
    strict.equal(await retry, false); await w.both([{ serial: name, note: "typed" }], "refused"); strict.equal(w.m.pendingSummary().count, 2);
    strict.equal(await w.m.retryFailedSave(), true); await w.everywhere([{ serial: name, note: "typed later" }], "after Retry", old);
  });
  // An import larger than one request (5,000 records) is sent in parts: here two records, then one.
  const inParts = async () => {
    const w = await world(); w.m.storage.adapter.constructor.BATCH_LIMIT = 2;
    w.fail(null, "POST"); w.fail("busy", "POST"); w.create("import 3"); await w.settle();
    strict.equal(w.net.writes.filter((x) => x.method === "POST").length, 2); strict.equal(w.m.saveState, "error");
    await w.both([{ serial: "I1" }, { serial: "I2" }], "the stored part is shown, once");
    return w;
  };
  test("an import whose second part is refused: later edits are saved", async () => {
    const w = await inParts(); w.note("I1", "typed"); await w.everywhere([{ serial: "I1", note: "typed" }, { serial: "I2" }], "edited");
  });
  test("...and Retry stores the rest, each record once; Undo takes the import back", async () => {
    const w = await inParts(); strict.equal(await w.m.retryFailedSave(), true);
    await w.everywhere([{ serial: "I1" }, { serial: "I2" }, { serial: "I3" }], "after Retry");
    w.m.undo(); await w.everywhere([], "undone");
  });
  test("a new record selected while its first save runs stays selected", async () => {
    const w = await world(), gate = w.hold(), [name] = w.create("quick add"); await gate.inFlight; w.m.selected.add(w.row(name).id); gate.release(); await w.settle();
    same([...w.m.selected], [w.row(name).id]);
  });
});

// By design (PE-1 / m7): a new record whose create got a 5xx or no answer may exist, so it is never sent again. Its text is kept for Review.
describe("a create that gets a 503 or no answer is not sent again, and the typed text is kept", () => {
  for (const fault of ["refused", "unreachable", "unanswered"]) for (const how of ["quick add", "form", "import 3"]) test(`${how} (${fault})`, async () => {
    const w = await world(), ctrl = { model: w.m, signedIn: true, saveFeedback() {} }, reached = fault === "unanswered";
    w.fail(fault, "POST"); const names = w.create(how), name = names[names.length - 1]; w.note(name, "typed early"); await w.settle();
    strict.equal(w.m.saveState, "error"); strict.equal(w.m.failure?.unconfirmed, true, "never called not saved");
    strict.equal(AppController.prototype.keepUnsavedCreates.call(ctrl), true, "kept for Review");
    same(ctrl.unsavedCreates.map((x) => x.prefill.serial).sort(), names.slice().sort());
    strict.equal(ctrl.unsavedCreates.find((x) => x.prefill.serial === name).prefill.note, "typed early", "with the text typed after it");
    same(w.screen().map((r) => r.serial), ["Old"], "the board let go of it");
    w.net.writes.length = 0; strict.equal(await w.m.retryFailedSave(), true); await w.settle();
    strict.equal(w.net.writes.filter((x) => x.method === "POST").length, 0, "never created again");
    // As AppController.reloadAfterUncertainCreate does: the board is read again and brings the record, if it was made.
    const read = await w.m.storage.adapter.recheck({ boardId: w.boardId }); w.m.applyRemote(read?.reconcile);
    const there = reached ? names.map((serial) => ({ serial })) : [];
    await w.everywhere(there, "read again");
    if (reached) { w.note(name, "typed again"); await w.everywhere(there.map((r) => (r.serial === name ? { ...r, note: "typed again" } : r)), "editable"); }
    else { w.note("Old", "still works"); await w.everywhere([], "the board goes on", { serial: "Old", ...CLEAN, note: "still works" }); }
  });
});

describe("a newer edit after a refused one", () => {
  for (const fault of ["refused", "busy", "unreachable"]) {
    test(`the same cell typed again replaces it: nothing left to Retry, nothing kept (${fault})`, async () => {
      const { w, name } = await thenRefused("quick add", fault);
      w.note(name, "newer"); await w.everywhere([{ serial: name, note: "newer" }], "newer");
      same(w.events("jarc-kept-edits"), [], "the old text was replaced on purpose");
      strict.equal(await w.m.retryFailedSave(), true); await w.everywhere([{ serial: name, note: "newer" }], "Retry brings nothing back");
    });
    test(`another cell of the record: saved, and the refused text is kept for Review (${fault})`, async () => {
      const { w, name } = await thenRefused("quick add", fault);
      w.m.updateCell(w.row(name).id, "place", "Cebu"); await w.everywhere([{ serial: name, note: `first ${name}`, place: "Cebu" }], "the other cell");
      const kept = w.events("jarc-kept-edits").flatMap((d) => d.entries);
      same(kept.map((e) => ({ field: e.field, yours: e.yours, now: e.now, record: e.recordName, deleted: e.deleted })), [{ field: "note", yours: "refused text", now: `first ${name}`, record: name, deleted: false }]);
    });
  }
  test("another record edited: saved, the refused text is kept, the new record stays editable", async () => {
    const { w, name } = await thenRefused("quick add", "refused"), old = { serial: "Old", ...CLEAN, note: "other" };
    w.note("Old", "other"); await w.both([{ serial: name, note: `first ${name}` }], "Old edited", old); w.saved("Old edited");
    same(w.events("jarc-kept-edits").flatMap((d) => d.entries).map((e) => [e.field, e.yours]), [["note", "refused text"]]);
    w.note(name, "typed again"); await w.everywhere([{ serial: name, note: "typed again" }], "typed again", old);
  });
  test("the newer edit is refused as well: Retry offers and saves the newer text", async () => {
    const { w, name } = await thenRefused("quick add", "refused");
    w.fail("busy"); w.note(name, "newer"); await w.settle();
    same([w.m.saveState, w.m.pendingSummary()?.count, w.m.pendingSummary()?.value], ["error", 1, "newer"]);
    strict.equal(await w.m.retryFailedSave(), true); await w.everywhere([{ serial: name, note: "newer" }], "after Retry");
  });
});
