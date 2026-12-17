// A new record the server refused waits for Retry; then a colleague's change makes JARC read the whole board again, which holds only the
// server's records. What was typed is kept for Review (once), Retry never says "saved" for a record that wasn't created, nothing is
// created, sent again or restored by itself, and a record JARC couldn't confirm is never called "not saved".
// Two browser models (me, colleague) over the real resource API on fake MongoDB; failures injected at fetch: busy 429 and invalid 400
// (confirmed refusals), unavailable 503 (a create may have been stored), unanswered (stored, its answer lost). Synthetic data only.
const { test, describe, before, after } = require("node:test");
const strict = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");
const { startMongoApp, api } = require("./helpers");
const { loadBrowser } = require("./support/browser-model");

const plain = (x) => (x === undefined ? x : JSON.parse(JSON.stringify(x)));
const same = (a, b, m) => strict.deepEqual(plain(a), plain(b), m);
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "note", label: "Note", type: "text" }];
const answer = (status, code) => new Response(JSON.stringify({ error: { code, message: "synthetic" } }), { status, headers: { "Content-Type": "application/json" } });
const ANSWERS = { conversion: [409, "CONVERSION_REFUSED"], busy: [429, "RATE_LIMITED"], invalid: [400, "VALIDATION_ERROR"], unavailable: [503, "SERVICE_UNAVAILABLE"] };
let on, ws;
const call = (method, p, body) => api(on.url, method, `/api/v1${p}`, body);
before(async () => { on = await startMongoApp(); ws = (await call("POST", "/workspaces", { name: "Refused creates" })).body.workspace.id; });
after(async () => { await on.close(); });

async function openTab(boardId) {
  const net = { faults: [], writes: [] };
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || "GET"; if (method === "GET") return fetch(url, init);
    const fault = net.faults.shift() || null; net.writes.push({ method, path: new URL(String(url)).pathname, body: String(init.body || ""), fault });
    if (ANSWERS[fault]) return answer(...ANSWERS[fault]);
    if (fault === "lost") throw new TypeError("synthetic network failure"); // never reached the server
    const response = await fetch(url, init);
    if (fault === "unanswered") { await response.text(); throw new TypeError("synthetic network failure"); }
    return response;
  };
  const browser = loadBrowser(), m = browser.newResourceModel({ baseUrl: `${on.url}/api/v1`, fetchImpl });
  await m.init(); await m.loadFeatures(); m.openBoard(boardId, ws);
  for (let i = 0; i < 1000 && ["loading", "none"].includes(m.boardLoadState(boardId).state); i++) await new Promise((r) => setTimeout(r, 5));
  const settle = async () => { for (let last = null; last !== m.lastSave;) { last = m.lastSave; await last; await m.storage.queue; } };
  await settle();
  // A live update the way the app applies it (AppController.processRemote).
  const live = async (...events) => { await settle(); const { adapter } = m.storage; m.applyRemote(adapter.commitRemote(await adapter.fetchRemote(events)).reconcile); };
  return { m, net, settle, live, browser, kept: () => browser.events.flatMap((e) => (e.type === "jarc-kept-edits" ? e.detail.entries : e.type === "jarc-rollback" ? e.detail.keptEdits || [] : [])) };
}
const rows = (m) => m.rows.map((r) => `${r.serial}:${r.note || ""}`).sort();
async function world(extra = []) {
  const board = (await call("POST", `/workspaces/${ws}/boards`, { name: `Create ${Math.random()}`, columns: COLUMNS, groups: [{ name: "North" }] })).body.board;
  for (const s of ["A", "B", ...extra]) strict.equal((await call("POST", `/boards/${board.id}/records`, { values: { serial: s, note: s.toLowerCase() }, groupId: board.groups[0].id })).status, 201);
  const me = await openTab(board.id), them = await openTab(board.id);
  const server = async () => (await call("GET", `/boards/${board.id}/records?limit=1000`)).body.items.map((r) => `${r.values.serial}:${r.values.note || ""}`).sort();
  const w = { ...me, them, board, server, id: (s, m = me.m) => m.rows.find((r) => r.serial === s).id, creates: () => me.net.writes.filter((x) => x.method === "POST" && /\/records(\/batch)?$/.test(x.path)),
    create: async (...faults) => { me.net.faults.push(...faults); me.m.upsert({ serial: "Fresh", note: "typed" }); await me.settle(); },
    reread: () => me.live({ action: "board.updated", boardId: board.id, workspaceId: null }),
    theirs: async (act) => { act(them.m); await them.settle(); strict.equal(them.m.saveState, "saved"); },
    everywhere: async (expected, label) => { await me.settle(); same({ screen: rows(me.m), server: await server() }, { screen: expected, server: expected }, label); same(rows((await openTab(board.id)).m), expected, `${label}: a newly opened tab`); } };
  return w;
}
const FRESH = { name: "Fresh", label: "New record", yours: "Item: Fresh\nNote: typed", reason: "live", unconfirmed: false, conflict: false, newRecord: true };
const brief = (e) => ({ name: e.recordName, label: e.label, yours: e.yours, reason: e.reason, unconfirmed: e.unconfirmed, conflict: e.conflict, newRecord: e.newRecord });
let controller2; // set below: an AppController without a page
const THEIRS = {
  "changes a record": [(m, w) => m.updateCell(w.id("A", m), "note", "theirs"), ["A:theirs", "B:b"]],
  "deletes a record": [(m, w) => m.remove([w.id("A", m)]), ["B:b"]],
  "adds a record with the same name": [(m) => m.upsert({ serial: "Fresh", note: "theirs" }), ["A:a", "B:b", "Fresh:theirs"]]
};

describe("a refused new record, then the board is read again whole", () => {
  for (const fault of ["busy", "invalid"]) for (const [what, [act, expected]] of Object.entries(THEIRS)) test(`${fault}; a colleague ${what}: the typed values are listed once, nothing is created or restored`, async () => {
    const w = await world(); await w.create(fault); strict.ok(w.m.failure, "Retry is offered"); same(w.kept(), [], "nothing listed while Retry still offers it");
    await w.theirs((m) => act(m, w)); await w.reread();
    same(w.kept().map(brief), [FRESH]); same([w.m.failure, w.m.saveState], [null, "saved"], "no Retry that would say saved without creating it");
    await w.everywhere(expected, "after the update");
    strict.equal(await w.m.retryFailedSave(), true); await w.reread(); await w.everywhere(expected, "Retry pressed anyway");
    strict.equal(w.creates().length, 1, "sent once: the refused one"); strict.equal(w.kept().length, 1, "listed once");
    w.m.undo(); await w.everywhere(expected, "Undo");
  });
  test("the person creates it again: one record, with their values", async () => {
    const w = await world(); await w.create("busy"); await w.theirs((m) => THEIRS["changes a record"][0](m, w)); await w.reread();
    await w.create(); await w.everywhere(["A:theirs", "B:b", "Fresh:typed"], "created by the person"); strict.equal(w.kept().length, 1);
  });
  test("several new records, the first refused: each is listed, none is sent", async () => {
    const w = await world(); w.net.faults.push("busy"); w.m.upsert({ serial: "N1", note: "one" }); w.m.upsert({ serial: "N2", note: "two" }); await w.settle();
    await w.theirs((m) => THEIRS["changes a record"][0](m, w)); await w.reread();
    same(w.kept().map((e) => [e.recordName, e.yours]).sort(), [["N1", "Item: N1\nNote: one"], ["N2", "Item: N2\nNote: two"]]);
    await w.everywhere(["A:theirs", "B:b"], "after"); strict.equal(w.creates().length, 1);
  });
  test("with a pending edit the colleague replaced: both are listed, the edit as a conflict", async () => {
    const w = await world(); w.net.faults.push("busy"); w.m.upsert({ serial: "Fresh", note: "typed" }); w.m.updateCell(w.id("A"), "note", "mine"); await w.settle();
    await w.theirs((m) => THEIRS["changes a record"][0](m, w)); await w.reread();
    same(w.kept().map((e) => [e.recordName, e.label, e.conflict]), [["A", "Note", true], ["Fresh", "New record", false]]); strict.equal(w.m.failure, null); await w.everywhere(["A:theirs", "B:b"], "after");
  });
  test("with a refused group: the group stays with Retry, the record is listed, and Retry sends only the group", async () => {
    const w = await world(); w.net.faults.push("busy"); w.m.upsert({ serial: "Fresh", note: "typed" }); w.m.addGroup("East"); await w.settle();
    await w.theirs((m) => THEIRS["changes a record"][0](m, w)); await w.reread();
    same(w.kept().map(brief), [FRESH]); strict.ok(w.m.failure, "the group still waits");
    strict.equal(await w.m.retryFailedSave(), true); await w.settle(); same((await call("GET", `/boards/${w.board.id}`)).body.board.groups.map((g) => g.name), ["North", "East"]);
    await w.everywhere(["A:theirs", "B:b"], "after Retry"); strict.equal(w.kept().length, 1);
  });
  test("the colleague deletes the board: the values are kept and said to have no board", async () => {
    const w = await world(); await w.create("busy");
    const b = (await call("GET", `/boards/${w.board.id}`)).body.board; await call("PATCH", `/boards/${b.id}`, { expectedVersion: b.version, archived: true });
    const a = (await call("GET", `/boards/${b.id}`)).body.board; strict.ok((await call("DELETE", `/boards/${b.id}?expectedVersion=${a.version}`)).status < 300); await w.reread();
    same(w.kept().map(brief), [FRESH]); strict.equal(w.kept()[0].boardGone, true); strict.ok(!w.m.failure); strict.equal(w.creates().length, 1);
  });
});

describe("what keeps working: the record stays with Retry", () => {
  test("a live update of one record: Retry creates it once, nothing is listed", async () => {
    const w = await world(); await w.create("busy"); const a = w.id("A"); await w.theirs((m) => THEIRS["changes a record"][0](m, w));
    await w.live({ action: "record.updated", boardId: w.board.id, recordId: a, workspaceId: null });
    strict.ok(w.m.failure); same(w.kept(), []); strict.equal(await w.m.retryFailedSave(), true); await w.everywhere(["A:theirs", "B:b", "Fresh:typed"], "Retry"); strict.equal(w.creates().length, 2);
  });
  test("the board read again with nothing changed: still offered by Retry", async () => {
    const w = await world(); await w.create("busy"); await w.reread(); strict.ok(w.m.failure); same(w.kept(), []);
    strict.equal(await w.m.retryFailedSave(), true); await w.everywhere(["A:a", "B:b", "Fresh:typed"], "Retry");
  });
  test("Retry stored it, then the colleague's change: nothing listed, one record", async () => {
    const w = await world(); await w.create("busy"); strict.equal(await w.m.retryFailedSave(), true); await w.theirs((m) => THEIRS["changes a record"][0](m, w)); await w.reread();
    same(w.kept(), []); await w.everywhere(["A:theirs", "B:b", "Fresh:typed"], "after");
  });
});

describe("a new record JARC couldn't confirm", () => {
  for (const [fault, stored] of [["unanswered", true], ["unavailable", false]]) test(`${fault}: never listed as not saved, never sent again, at most one on the server`, async () => {
    const w = await world(); await w.create(fault); strict.equal(w.m.failure.unconfirmed, true); await w.theirs((m) => THEIRS["changes a record"][0](m, w)); await w.reread();
    same(w.kept(), [], "the controller keeps it as unconfirmed (MINOR-1)"); strict.ok(w.m.failure?.unconfirmed, "the status keeps offering the check");
    const expected = ["A:theirs", "B:b", ...(stored ? ["Fresh:typed"] : [])];
    strict.equal(await w.m.retryFailedSave(), true); await w.reread(); await w.everywhere(expected, "after Retry"); strict.equal(w.creates().length, 1);
  });
  test("a second new record waiting behind it was never sent: it is listed as not saved, the first isn't", async () => {
    const w = await world(); w.net.faults.push("unanswered"); w.m.upsert({ serial: "First", note: "one" }); w.m.upsert({ serial: "Second", note: "two" }); await w.settle();
    await w.theirs((m) => THEIRS["changes a record"][0](m, w)); await w.reread();
    same(w.kept().map((e) => [e.recordName, e.unconfirmed]), [["Second", false]]); strict.ok(w.m.failure?.unconfirmed);
    strict.equal(await w.m.retryFailedSave(), true); await w.reread(); await w.everywhere(["A:theirs", "B:b", "First:one"], "after Retry"); strict.equal(w.creates().length, 1);
  });
});

describe("other ways the new record stops waiting", () => {
  const stored = (w) => { const s = w.browser.window?.localStorage || w.browser.localStorage, out = []; for (let i = 0; i < s.length; i++) out.push(s.getItem(s.key(i))); return out.join("\n"); };
  for (const fault of ["busy", "unanswered"]) test(`${fault}: this browser's storage never holds what was typed, also after the board is read again`, async () => {
    const w = await world(); w.net.faults.push(fault); w.m.upsert({ serial: "Typed-Name", note: "Typed-Note" }); await w.settle(); strict.doesNotMatch(stored(w), /Typed-/);
    await w.theirs((m) => THEIRS["changes a record"][0](m, w)); await w.reread(); strict.doesNotMatch(stored(w), /Typed-/);
    w.m.updateCell(w.id("B"), "note", "later"); await w.settle(); strict.match(stored(w), /notifications/, "a saved change still keeps the person's own state");
  });
  test("a column change refused with the new record queued behind it: the record is listed when that change is dropped", async () => {
    const w = await world(); w.net.faults.push("conversion"); w.m.editColumn("note", { label: "Note 2" }); w.m.upsert({ serial: "Fresh", note: "typed" }); await w.settle();
    w.m.discardFailedSave(); same(w.kept().map((e) => [e.recordName, e.reason, e.unconfirmed]), [["Fresh", "queued", false]]); strict.equal(w.m.failure, null);
    await w.everywhere(["A:a", "B:b"], "after"); strict.equal(w.creates().length, 0);
  });
  test("the colleague moves the board to another workspace: the record is listed", async () => {
    const w = await world(), to = (await call("POST", "/workspaces", { name: "Elsewhere" })).body.workspace.id; await w.create("busy");
    strict.equal((await call("POST", `/boards/${w.board.id}/move`, { expectedVersion: (await call("GET", `/boards/${w.board.id}`)).body.board.version, workspaceId: to })).status, 200);
    await w.live({ action: "workspace.updated", boardId: null, workspaceId: ws }, { action: "workspace.updated", boardId: null, workspaceId: to });
    same(w.kept().map(brief), [FRESH]); strict.equal(w.m.failure, null); same(await w.server(), ["A:a", "B:b"]);
  });
});

describe("a new record made while a dialog's change is being sent, which the server then refuses", () => {
  const during = async (fault, act, dialog) => {
    const w = await world(), real = w.m.storage.adapter.commitState.bind(w.m.storage.adapter); let go; const gate = new Promise((r) => { go = r; });
    w.m.storage.adapter.commitState = async (...a) => { await gate; return real(...a); };
    w.net.faults.push(fault); const del = w.m.applyAfterSave(dialog ? () => dialog(w) : () => { w.m.remove([w.id("A")]); }); act(w); go(); const out = await del; await w.settle(); return { w, out };
  };
  for (const [fault, left] of [["busy", ["A:a", "B:b"]], ["unanswered", ["B:b"]]]) test(`delete ${fault}: the record was never sent, so it isn't shown as saved; Retry sends it once and never brings the deleted record back`, async () => {
    const { w, out } = await during(fault, (x) => x.m.upsert({ serial: "Fresh", note: "typed" })); strict.equal(out.ok, false); strict.equal(w.creates().length, 0);
    same([w.m.saveState, Boolean(w.m.failure), w.m.failure?.unconfirmed, w.m.rows.some((r) => r.serial === "Fresh")], ["error", true, false, false], "not saved, rolled back, offered by Retry"); same(await w.server(), left);
    strict.equal(await w.m.retryFailedSave(), true); await w.settle(); if (fault === "unanswered") await w.reread(); await w.everywhere([...left, "Fresh:typed"], "after Retry"); strict.equal(w.creates().length, 1);
  });
  // The refusal is a conflict (or the board is gone), so JARC reads the board again: what was queued must not vanish with it.
  const stale = async (prepare, queue, dialog) => {
    const w = await world(["C", "D"]), real = w.m.storage.adapter.commitState.bind(w.m.storage.adapter); let go; const gate = new Promise((r) => { go = r; });
    await prepare(w); w.m.storage.adapter.commitState = async (...a) => { await gate; return real(...a); };
    const del = w.m.applyAfterSave(() => dialog(w)); queue(w); go(); const out = await del; await w.settle(); strict.equal(out.ok, false); return w;
  };
  const changeA = (w) => w.theirs((m) => THEIRS["changes a record"][0](m, w)), deleteAB = (w) => { w.m.remove([w.id("A"), w.id("B")]); };
  test("the delete is refused as a conflict and the board is read again: the new record, a cell and a paste are all in Review, none blamed on a colleague", async () => {
    const w = await stale(changeA, (x) => { x.m.updateCells(["C", "D"].map((s) => ({ id: x.id(s), field: "note", value: `${s} mine` }))); x.m.upsert({ serial: "Fresh", note: "typed" }); }, deleteAB);
    same(w.kept().map((e) => [e.recordName, e.yours, e.reason, e.conflict]).sort(), [["C", "C mine", "live", false], ["D", "D mine", "live", false], ["Fresh", "Item: Fresh\nNote: typed", "live", false]]);
    same([w.m.failure, w.m.saveState], [null, "saved"], "no Retry with nothing left to send"); await w.everywhere(["A:theirs", "B:b", "C:c", "D:d"], "after"); strict.equal(w.creates().length, 0);
  });
  test("the queued edit is of the record the colleague changed: a conflict", async () => {
    const w = await stale(changeA, (x) => x.m.updateCell(x.id("A"), "note", "mine"), deleteAB); same(w.kept().map((e) => [e.recordName, e.yours, e.conflict]), [["A", "mine", true]]); strict.equal(w.m.failure, null); await w.everywhere(["A:theirs", "B:b", "C:c", "D:d"], "after");
  });
  test("one record's delete is refused as a conflict: the queued new record and cell stay with Retry, which sends both once", async () => {
    const w = await stale(changeA, (x) => { x.m.upsert({ serial: "Fresh", note: "typed" }); x.m.updateCell(x.id("C"), "note", "mine"); }, (x) => { x.m.remove([x.id("A")]); });
    same(w.kept(), []); strict.equal(w.m.saveState, "error"); strict.equal(await w.m.retryFailedSave(), true); await w.everywhere(["A:theirs", "B:b", "C:mine", "D:d", "Fresh:typed"], "after Retry"); strict.equal(w.creates().length, 1);
  });
  test("the board was deleted (404): the queued new record is in Review", async () => {
    const w = await stale(async (x) => { const v = (await call("GET", `/boards/${x.board.id}`)).body.board.version; strict.ok((await call("DELETE", `/boards/${x.board.id}?expectedVersion=${v}`)).status < 300); }, (x) => x.m.upsert({ serial: "Fresh", note: "typed" }), (x) => x.m.deleteColumn("note"));
    same(w.kept().map(brief), [FRESH]); strict.equal(w.m.failure, null); strict.equal(w.creates().length, 0);
  });
  // What isn't a cell or a new record: a row dragged, moved to a group or archived, and the board's own settings.
  const OTHER = {
    "a row dragged": [(x) => x.m.reorderRecord(x.id("D"), x.id("C"), "before") || x.m.reorderRecord(x.id("D"), x.id("C"), "after"), "Row order"], "a move to a group": [(x) => x.m.moveToGroup([x.id("D")], "South"), "Move to group"],
    "an archive": [(x) => x.m.archiveItem(x.id("D")), "Archive record"], "a pin": [(x) => x.m.togglePin(x.id("D")), "Pin record"], "a delete": [(x) => x.m.remove([x.id("D")]), "Delete record"], "a board rename": [(x) => x.m.renameBoard(x.board.id, "Renamed"), null]
  };
  for (const [what, [act, label]] of Object.entries(OTHER)) test(`${what}, queued behind a delete refused as a conflict: Retry really sends it, or Review lists it`, async () => {
    const w = await stale(async (x) => { x.m.addGroup("South"); await x.settle(); await changeA(x); }, (x) => { strict.notEqual(act(x), false); }, deleteAB), from = w.net.writes.length;
    if (w.m.failure) { same(w.kept(), [], "not both"); strict.equal(await w.m.retryFailedSave(), true); await w.settle(); strict.ok(w.net.writes.length > from, "Retry sent it"); }
    else { strict.ok(label, "listed only when it can be named"); same(w.kept().map((e) => [e.label, e.operation]), [[label, true]]); strict.equal(await w.m.retryFailedSave(), true); await w.settle(); strict.equal(w.net.writes.length, from); same(await w.server(), ["A:theirs", "B:b", "C:c", "D:d"]); }
    strict.equal(w.m.saveState, "saved");
  });
  test("the first row ever dragged on a board: its order is in Review, and Retry doesn't offer the order setting alone", async () => {
    const w = await stale(changeA, (x) => { strict.equal(Boolean(x.m.board.manualOrder), false); strict.ok(x.m.reorderRecord(x.id("D"), x.id("C"), "before") || x.m.reorderRecord(x.id("D"), x.id("C"), "after")); }, deleteAB), from = w.net.writes.length;
    same(w.kept().map((e) => e.label), ["Row order"]); same([w.m.failure, w.m.saveState, Boolean(w.m.board.manualOrder)], [null, "saved", false]); await w.settle(); strict.equal(w.net.writes.length, from);
  });
  const SETTINGS = {
    "a group moved up": [(m) => m.moveGroup("South", -1), "Group order"], "a group's colour": [(m) => m.setGroupColor("South", m.constructor.GROUP_COLORS.find((c) => c.value !== m.board.groupMeta?.South?.color).value), "Group colour"],
    "a group archived": [(m) => m.archiveGroup("South"), "Archive group"], "a saved view": [(m) => m.saveView("My view"), "Saved views"]
  };
  for (const [what, [act, label]] of Object.entries(SETTINGS)) test(`${what} is refused, a colleague changes the board and it is read again: it is in Review, and Retry isn't offered`, async () => {
    const w = await world(); w.m.addGroup("South"); await w.settle(); w.net.faults.push("busy"); strict.notEqual(act(w.m), false); await w.settle(); strict.ok(w.m.failure, "refused"); same(w.kept(), []);
    await w.them.live({ action: "board.updated", boardId: w.board.id, workspaceId: null }); await w.theirs((m) => m.renameBoard(w.board.id, "Theirs")); const from = w.net.writes.length; await w.reread();
    same(w.kept().map((e) => [e.label, e.operation]), [[label, true]]); same([w.m.failure, w.m.saveState, w.net.writes.length], [null, "saved", from]);
  });
  test("a refused workspace rename, which a colleague also renames, is in Review", async () => {
    const w = await world(), id = (await call("POST", "/workspaces", { name: "Second" })).body.workspace.id, t = await openTab(w.board.id); t.net.faults.push("busy"); t.m.workspaces.find((x) => x.id === id).name = "Mine"; t.m.save({ op: "updateWorkspace", workspaceId: id }); await t.settle(); strict.ok(t.m.failure);
    const now = (await call("GET", `/workspaces/${id}`)).body.workspace; strict.equal((await call("PATCH", `/workspaces/${id}`, { expectedVersion: now.version, name: "Theirs" })).status, 200); await t.live({ action: "workspace.updated", boardId: null, workspaceId: id });
    same(t.kept().map((e) => [e.recordName, e.label, e.yours]), [["Theirs", "Workspace name", "Mine"]]); strict.equal(t.m.failure, null);
  });
  test("2,000 rows: a refused drag left behind by a newer save doesn't freeze the page", async () => {
    const w = await world(), groupId = w.board.groups[0].id;
    for (let i = 0; i < 2; i += 1) strict.equal((await call("POST", `/boards/${w.board.id}/records/batch`, { records: Array.from({ length: 1000 }, (_, k) => ({ values: { serial: `R${i}-${k}`, note: "n" }, groupId })) })).status, 201);
    const t = await openTab(w.board.id); for (let n = -1; n !== t.m.rows.length && t.m.rows.length < 2002;) { n = t.m.rows.length; await t.m.ensureBoardRecords(w.board.id, { more: true }); await t.settle(); } strict.equal(t.m.rows.length, 2002, "TEST SETUP: every row is loaded");
    const seen = t.m.visibleRows; t.net.faults.push("busy"); strict.ok(t.m.reorderRecord(seen[5].id, seen[2].id, "before")); await t.settle(); strict.ok(t.m.failure);
    const at = performance.now(); t.m.keptOperations({ ...t.m.failure }, "replaced"); const took = performance.now() - at; strict.ok(took < 1500, `${Math.round(took)} ms (it was 12,500 ms when every row was compared with every other)`);
  });
  test("a refused archive waits, then the board is read again (no dialog): it is in Review, and Retry isn't offered", async () => {
    const w = await world(["C"]); w.net.faults.push("busy"); w.m.archiveItem(w.id("C")); await w.settle(); strict.ok(w.m.failure); await changeA(w); await w.reread();
    same(w.kept().map((e) => [e.recordName, e.label]), [["C", "Archive record"]]); same([w.m.failure, w.m.saveState], [null, "saved"]);
  });
  test("a refused rename waits, then a colleague renames the board: it is in Review", async () => {
    const w = await world(); w.net.faults.push("busy"); w.m.renameBoard(w.board.id, "Mine"); await w.settle(); strict.ok(w.m.failure); await w.theirs((m) => m.renameBoard(w.board.id, "Theirs")); await w.reread();
    same(w.kept().map((e) => [e.label, e.yours]), [["Board name", "Mine"]]); strict.equal(w.m.failure, null); strict.equal((await call("GET", `/boards/${w.board.id}`)).body.board.name, "Theirs");
  });
  test("a pin saved together with an edit that conflicts is listed beside it", async () => {
    const w = await world(["C"]); await changeA(w); w.m.updateCell(w.id("A"), "note", "mine"); w.m.togglePin(w.id("C")); await w.settle();
    same(w.kept().map((e) => [e.recordName, e.label, e.conflict]), [["A", "Note", true], ["C", "Pin record", false]]); strict.equal(w.m.failure, null); same(await w.server(), ["A:theirs", "B:b", "C:c"]);
  });
  test("a delete and a cell wait together, which Retry can't send: they go to Review, nothing is deleted, and Retry isn't offered again", async () => {
    const { w } = await during("busy", (x) => { x.m.remove([x.id("B")]); x.m.updateCell(x.id("A"), "note", "mine"); }, (x) => { x.m.remove([x.id("A")]); }); const from = w.net.writes.length;
    strict.equal(await w.m.retryFailedSave(), false); await w.settle(); strict.equal(w.net.writes.length, from); same(w.kept().map((e) => [e.recordName, e.label, e.yours, e.unconfirmed]), [["A", "Note", "mine", false], ["B", "Delete record", "B", false]]); same([w.m.failure, w.m.saveState], [null, "saved"]);
    await w.everywhere(["A:a", "B:b"], "after"); const c = Object.assign(controller2(), { update() {} }); c.onRollback({ ...w.browser.events.filter((e) => e.type === "jarc-rollback").at(-1).detail }); strict.match(c.toasts[0][0], /^JARC couldn't send the waiting changes together, so Retry no longer has them\./); strict.equal(c.toasts[0][1], "Review"); strict.match(c.toasts[0][0], /2 earlier changes weren't saved/); // nothing of them was sent
  });
  test("two changes made meanwhile: one Retry sends both, once", async () => {
    const { w } = await during("busy", (x) => { x.m.upsert({ serial: "Fresh", note: "typed" }); x.m.updateCell(x.id("B"), "note", "mine"); });
    strict.equal(w.m.saveState, "error"); strict.equal(await w.m.retryFailedSave(), true); await w.everywhere(["A:a", "B:mine", "Fresh:typed"], "after Retry"); strict.equal(w.creates().length, 1);
  });
  test("the board is read again before Retry: the record goes to Review", async () => {
    const { w } = await during("busy", (x) => x.m.upsert({ serial: "Fresh", note: "typed" })); await w.theirs((m) => THEIRS["changes a record"][0](m, w)); await w.reread();
    same(w.kept().map(brief), [FRESH]); strict.equal(w.m.failure, null); await w.everywhere(["A:theirs", "B:b"], "after"); strict.equal(w.creates().length, 0);
  });
});

describe("another change is refused while the new record waits", () => {
  test("a dialog refused as a conflict that reads the board again: the new record is listed", async () => {
    const w = await world(["C"]); await w.create("busy"); await w.theirs((m) => THEIRS["changes a record"][0](m, w));
    const out = await w.m.applyAfterSave(() => { w.m.remove(["A", "B"].map((s) => w.id(s))); }); strict.equal(out.ok, false); await w.settle();
    const held = Boolean(w.m.failure && JSON.parse(w.m.failure.text).data.workspaces.some((x) => x.boards.some((b) => (b.records || []).some((r) => r.serial === "Fresh")))); strict.equal(held || w.kept().length === 1, true, "offered by Retry or listed, never neither"); strict.ok(!(held && w.kept().length), "not both");
    await w.everywhere(["A:theirs", "B:b", "C:c"], "nothing deleted or created");
  });
});

describe("Review, messages and the end of the session", () => {
  const ASSETS = path.resolve(__dirname, "..", "..", "site", "assets"), store = { getItem: () => null, setItem() { throw new Error("stored"); }, removeItem() {} };
  const context = vm.createContext({ console, Intl, Date, URL, URLSearchParams, AbortController, setTimeout, clearTimeout, structuredClone, crypto: globalThis.crypto, navigator: { onLine: true }, location: { search: "" }, localStorage: store, sessionStorage: store, dispatchEvent() {}, addEventListener() {},
    document: { documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: () => null, querySelectorAll: () => [], body: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false } } }, CustomEvent: class { constructor(t, i) { this.type = t; this.detail = i?.detail; } } });
  context.window = context;
  for (const f of ["ColumnTypes.js", "IconLibrary.js", "AppView.js", "ResourceApiAdapter.js", "StorageService.js", "BoardModel.js"]) vm.runInContext(fs.readFileSync(path.join(ASSETS, f), "utf8"), context, { filename: f });
  const source = fs.readFileSync(path.join(ASSETS, "AppController.js"), "utf8"), boot = source.indexOf('try { new AppController(document.querySelector("#app")); }'); strict.ok(boot > 0);
  vm.runInContext(`${source.slice(0, boot)}\nglobalThis.AppController = AppController;`, context, { filename: "AppController.js" });
  const controller = controller2 = () => {
    const c = Object.create(context.AppController.prototype), button = { dataset: {}, classList: { toggle() {} }, innerHTML: "", title: "", setAttribute(k, v) { this[k] = v; } }, view = new context.AppView({ innerHTML: "" });
    view.overlay = (html) => { c.html = html; }; view.toast = (text, action) => { c.toasts.push([text, action?.label]); return null; }; view.play = () => {};
    return Object.assign(c, { button, view, toasts: [], copied: [], copyText(text) { c.copied.push(text); }, ready: true, busy: false, auth: { authenticated: true }, entraGate: null, entra: null, root: { querySelector: (s) => (s === ".save-state" ? button : null), querySelectorAll: () => [] },
      model: { saveState: "saved", storage: { adapter: { mode: "resource" }, stopChecks() {} }, pendingSummary: () => null, pendingMark: () => null, idOf: (x) => x } });
  };
  // The New record window (quick create) over a real model: what it says, and what Create does when pressed again.
  const quick = (w) => {
    const c = controller(), said = [], form = { dataset: {}, isConnected: true, elements: { serial: { value: "Fresh", focus() {} } }, setAttribute() {}, removeAttribute() {}, querySelector: (q) => (q === ".quick-create-error" ? { set textContent(v) { if (v) said.push(v); } } : null) };
    Object.assign(c, { model: w.m, refreshBoard() {}, saveFeedback() {} }); c.view.closeOverlay = () => { form.isConnected = false; };
    return { c, said, form, press: async () => { await c.submitQuickCreate(form); await w.settle(); } };
  };
  test("New record window, stored by the automatic retry meanwhile: Create says so and makes no second record", async () => {
    const w = await world(); const q = quick(w); w.net.faults.push("busy"); await q.press(); strict.match(q.said.at(-1), /^The record wasn't created\./);
    strict.equal(await w.m.retryFailedSave({ auto: true }), true); await w.settle(); await q.press();
    strict.match(q.said.at(-1), /^“Fresh” has been created: /); strict.equal(q.form.isConnected, true); await w.everywhere(["A:a", "B:b", "Fresh:"], "one record");
    await q.press(); await w.everywhere(["A:a", "B:b", "Fresh:", "Fresh:"], "a second one only when the person chooses Create again");
  });
  test("New record window while the retry is being sent: Create waits", async () => {
    const w = await world(), q = quick(w); await (w.net.faults.push("busy"), q.press()); q.c.retrySending = true; const n = w.net.writes.length; await q.press();
    strict.match(q.said.at(-1), /^JARC is sending this record again/); strict.equal(w.net.writes.length, n);
  });
  for (const fault of ["unanswered", "unavailable"]) test(`New record window, ${fault}: says JARC couldn't confirm, never that it wasn't created`, async () => {
    const w = await world(), q = quick(w); w.net.faults.push(fault); await q.press();
    strict.match(q.said.at(-1), /^JARC couldn't confirm whether the record was created\. Check whether it's on the board/); strict.doesNotMatch(q.said.join("\n"), /wasn't created|not saved|wasn't saved/);
  });
  test("the status follows the record that waits, not a later dialog's own outcome", async () => {
    for (const [first, then, state] of [["unanswered", "busy", "unconfirmed"], ["busy", "unanswered", "error"]]) {
      const w = await world(), c = controller(); await w.create(first); w.net.faults.push(then); strict.equal((await w.m.applyAfterSave(() => { w.m.remove([w.id("A")]); })).ok, false);
      strict.ok(w.m.failure); c.model = w.m; c.saveFeedback(); strict.equal(c.button.dataset.state, state, `${first}, then ${then}`);
    }
  });
  for (const [what, prepare, expected] of [["429", async () => {}, /^Your last change wasn't sent, because the change before it wasn't saved\. Use Retry to send it\.$/], ["409, the board is read again", (w) => w.theirs((m) => THEIRS["changes a record"][0](m, w)), /^Your new record Fresh wasn't saved and is no longer waiting for Retry/]])
    test(`a dialog refused (${what}) with a new record queued: the dialog keeps its reason, the board behind it is redrawn, the record's fate is said`, async () => {
      const w = await world(), c = controller(), log = [], real = w.m.storage.adapter.commitState.bind(w.m.storage.adapter); let go; const gate = new Promise((r) => { go = r; }); await prepare(w); if (what === "429") w.net.faults.push("busy");
      Object.assign(c, { model: w.m, update() { log.push("page redrawn"); }, refreshBoard() { log.push(`board ${rows(w.m).join()}`); }, syncPendingMarks() {}, flashCell() {} }); Object.assign(c.view, { clearDialogError() {}, setBusy() {}, showDialogError(text) { log.push(text); } });
      w.browser.window.dispatchEvent = (e) => { w.browser.events.push(e); if (e.type === "jarc-rollback") c.onRollback(e.detail); if (e.type === "jarc-kept-edits") c.onKeptEdits(e.detail); };
      w.m.storage.adapter.commitState = async (...a) => { await gate; return real(...a); };
      const done = c.runBusy(null, () => { w.m.remove([w.id("A"), w.id("B")]); }, () => log.push("success")); w.m.upsert({ serial: "Fresh", note: "typed" }); go(); strict.equal(await done, false); await w.settle();
      strict.match(log[0], /Nothing was changed\.$/); same(log.slice(1), [`board ${rows(w.m).join()}`], "never the whole page, which would close the dialog"); strict.equal(rows(w.m).some((r) => /Fresh/.test(r)), false); strict.equal(c.toasts.length, 1); strict.match(c.toasts[0][0], expected);
    });
  // Records copied together (bulk duplicate) go in one request: one lost answer leaves all of them unconfirmed.
  const many = async (n, fault) => {
    const w = await world(), c = controller(); Object.assign(c, { model: w.m, update() {}, syncPendingMarks() {}, flashCell() {} }); c.view.showConversionRefused = () => {};
    const made = await call("POST", `/boards/${w.board.id}/records/batch`, { records: Array.from({ length: n - 2 }, (_, i) => ({ values: { serial: `R${i}`, note: `n${i}` }, groupId: w.board.groups[0].id })) }); strict.equal(made.status, 201); await w.reread();
    w.net.faults.push(fault); const before = w.browser.events.length; w.m.bulkDuplicate(w.m.rows.map((r) => r.id)); await w.settle();
    const deliver = (from) => { for (const e of w.browser.events.slice(from)) { if (e.type === "jarc-rollback") c.onRollback(e.detail); if (e.type === "jarc-kept-edits") c.onKeptEdits(e.detail); } return w.browser.events.length; };
    const at = deliver(before); return { ...w, c, deliver, at, copies: ["A copy", "B copy", ...Array.from({ length: n - 2 }, (_, i) => `R${i} copy`)].sort() };
  };
  const count = (html, text) => html.split(text).length - 1;
  for (const [fault, stored] of [["unanswered", true], ["unavailable", false]]) test(`25 records in one request, ${fault}: Review has all 25, says couldn't confirm, and nothing is sent again`, async () => {
    const x = await many(25, fault), c = x.c; same(c.unsavedCreates.map((e) => e.prefill.serial).sort(), x.copies, "every record"); strict.ok(c.unsavedCreates.every((e) => e.lines.some((l) => l.label === "Note")), "with its values");
    strict.match(c.toasts.at(-1)[0], /What you typed in the 25 new records is kept/); strict.doesNotMatch(c.toasts.at(-1)[0], /Not all are kept|wasn't saved|weren't saved/);
    c.showUnsavedCreates(); strict.equal(count(c.html, "data-unsaved-id="), 25); strict.doesNotMatch(c.html, /Showing|Not all are kept/);
    c.unsavedAction("unsaved-copy-all"); for (const s of x.copies) strict.ok(c.copied.at(-1).includes(`Item: ${s}\n`), s);
    strict.equal(await x.m.retryFailedSave(), true); await x.reread(); strict.equal(x.creates().length, 1, "one request in all"); strict.equal((await x.server()).length, stored ? 50 : 25);
    strict.match(c.pendingWarning("lock").text, /25 new records/); c.auth = { authenticated: false }; c.stopReconnect(); same(c.unsavedCreates, []);
  });
  test("25 records refused, then the board is read again: Review has all 25 as not saved; Copy all copies them", async () => {
    const x = await many(25, "busy"), c = x.c; await x.theirs((m) => THEIRS["changes a record"][0](m, x)); await x.reread(); x.deliver(x.at);
    same(c.keptEdits.map((e) => e.recordName).sort(), x.copies); strict.match(c.toasts.at(-1)[0], /^25 new records weren't saved/); c.showUnsavedCreates(); strict.equal(count(c.html, "data-kept-id="), 25);
    c.keptEditAction("kept-edit-copy-all"); for (const s of x.copies) strict.ok(c.copied.at(-1).includes(`Item: ${s}\n`), s); strict.equal((await x.server()).length, 25); strict.equal(x.creates().length, 1);
  });
  // The limits, with a made-up failed state (no server): one full batch is kept; more than that is said, never silent.
  const unsure = (n, text = "v", from = 0) => {
    const ids = new Map(Array.from({ length: n }, (_, i) => [String(from + i), "b1"]));
    return { constructor: vm.runInContext("BoardModel", context), failure: { unconfirmed: true, text: JSON.stringify({ data: { workspaces: [{ id: "w", boards: [{ id: "b1", name: "Board", columns: [...COLUMNS, { key: "links", label: "Links", type: "connect" }], records: [...ids.keys()].map((id) => ({ id, serial: `N${id}`, note: text, ...(id === "0" ? { links: ["x"] } : {}) })) }] }] } }) },
      saveState: "error", storage: { unconfirmed: { create: true, kind: "record" }, adapter: { mode: "resource", uncertainIds: ids }, stopChecks() {} }, pendingSummary: () => null, pendingMark: () => null, idOf: (v) => v };
  };
  test("a full batch of 5,000 is kept whole: drawn in parts that say so, Copy all takes every one, what isn't kept is named", () => {
    const c = controller(), max = context.AppController.UNSAVED_MAX; strict.equal(max, vm.runInContext("ResourceApiAdapter.BATCH_LIMIT", context)); c.model = unsure(max); strict.equal(c.keepUnsavedCreates(), true);
    strict.equal(c.unsavedCreates.length, 5000); strict.ok(!c.unsavedDropped); c.showUnsavedCreates(); strict.equal(count(c.html, "data-unsaved-id="), 200); strict.match(c.html, /Showing 200 of 5,000/); strict.match(c.html, /Not kept here: Links/);
    c.unsavedAction("unsaved-more", "400"); strict.equal(count(c.html, "data-unsaved-id="), 400); c.unsavedAction("unsaved-copy-all"); strict.equal(count(c.copied.at(-1), "Item: "), 5000); strict.match(c.copied.at(-1), /Not copied: Links/);
  });
  test("over the limits (records, or text): the oldest go, and Review and the message's text say how many", () => {
    const c = controller(); c.model = unsure(5000); c.keepUnsavedCreates(); c.model = unsure(25, "v", 9000); c.keepUnsavedCreates(); strict.equal(c.unsavedCreates.length, 5000); strict.equal(c.unsavedDropped, 25);
    strict.ok(c.unsavedCreates.some((x) => x.prefill.serial === "N9024") && !c.unsavedCreates.some((x) => x.prefill.serial === "N0")); c.showUnsavedCreates(); strict.match(c.html, /Not all are kept: JARC keeps up to 5,000 new records .*the values of 25 older ones were dropped/);
    const d = controller(); d.model = unsure(30, "x".repeat(1e6)); d.keepUnsavedCreates(); strict.equal(d.unsavedCreates.length + d.unsavedDropped, 30); strict.ok(d.unsavedCreates.length === 19); strict.match(d.unsavedLimitText(d.unsavedNow.dropped), /11 older ones were dropped/);
    d.unsavedAction("unsaved-forget-all"); same([d.unsavedCreates, d.unsavedDropped], [[], 0]);
  });
  test("refused new records have their own limit: 300 of them don't push out typed values, and are all kept", () => {
    const c = controller(), entry = (i) => ({ id: `b|${i}|new`, newRecord: true, boardId: "b", boardName: "Board", recordId: i, recordName: `N${i}`, field: null, label: "New record", yours: `Item: N${i}`, now: null, deleted: false, conflict: false, unconfirmed: false, reason: "live" });
    c.onKeptEdits({ entries: [{ ...entry(0), id: "cell", newRecord: undefined, label: "Note" }, ...Array.from({ length: 300 }, (_, i) => entry(i + 1))] }); strict.equal(c.keptEdits.length, 301);
    c.onKeptEdits({ entries: Array.from({ length: 5000 }, (_, i) => entry(i + 1000)) }); strict.equal(c.keptEdits.length, 5001); strict.match(c.toasts.at(-1)[0], /Not all new records are kept: .*300 older ones were dropped/); c.showUnsavedCreates(); strict.match(c.html, /300 older ones were dropped/);
  });
  const listed = async () => { const w = await world(); await w.create("busy"); await w.theirs((m) => THEIRS["changes a record"][0](m, w)); await w.reread(); return plain(w.kept()); };
  test("the message names the record and says it wasn't saved; Review shows and copies every value; only Copy and Forget are offered", async () => {
    const c = controller(), entries = await listed(); c.onKeptEdits({ entries }); c.showUnsavedCreates();
    strict.match(c.toasts[0][0], /^Your new record Fresh wasn't saved and is no longer waiting for Retry\. What you filled in is kept in this tab until you lock or sign out\./); strict.equal(c.toasts[0][1], "Review your value");
    strict.equal(c.button.dataset.state, "kept"); for (const t of [/Fresh · New record/, /Note: typed/, /Not on the board/, /JARC loaded the board again from the server while this new record was waiting/]) strict.match(c.html, t);
    strict.doesNotMatch(c.html, /couldn't confirm/); same([...c.html.matchAll(/data-action="(kept-[^"]+|retry[^"]*|unsaved[^"]*)"/g)].map((x) => x[1]), ["kept-edit-forget", "kept-edit-copy"]);
    c.keptEditAction("kept-edit-copy", entries[0].id); same(c.copied, ["Item: Fresh\nNote: typed"]); strict.match(c.pendingWarning("lock").text, /wasn't saved/);
    c.keptEditAction("kept-edit-forget", entries[0].id); same(c.keptEdits, []);
  });
  test("a board that is gone: Review says so", async () => {
    const c = controller(), entries = (await listed()).map((e) => ({ ...e, boardGone: true })); c.onKeptEdits({ entries }); c.showUnsavedCreates();
    strict.match(c.html, /The board isn&#?\w+;t available any more|The board isn't available any more/); strict.match(c.html, /be created there/);
  });
  test("with a conflict on one record: the message counts only that record as changed", async () => {
    const c = controller(), entries = await listed(); c.onKeptEdits({ entries: [{ ...entries[0], newRecord: undefined, id: "x", recordId: "a", recordName: "A", label: "Note", yours: "mine", now: "", conflict: true, deleted: true }, ...entries] });
    strict.match(c.toasts[0][0], /^Conflict: someone else deleted A while your change was waiting to be saved\. Your 2 unsaved values are kept/);
    const d = controller(); d.onKeptEdits({ entries: [...entries, { ...entries[0], newRecord: undefined, id: "x", recordId: "a", recordName: "A", label: "Note", yours: "mine", now: "", conflict: true, deleted: true }] });
    strict.match(d.toasts[0][0], /^Conflict: someone else deleted A while/, "also when the new record comes first");
  });
  test("kept in memory only; cleared at Lock, Sign out and expiry (stopReconnect); nothing is added after the session ended", async () => {
    const c = controller(), entries = await listed(); c.onKeptEdits({ entries }); strict.equal(c.keptEdits.length, 1);
    const gone = [], all = context.document.querySelectorAll; context.document.querySelectorAll = (q) => (/save-error/.test(q) ? [{ remove: () => gone.push(q) }] : []);
    c.auth = { authenticated: false }; try { c.stopReconnect(); } finally { context.document.querySelectorAll = all; } strict.equal(gone.length, 1, "the message naming the record goes too"); same(c.keptEdits, []); c.onKeptEdits({ entries }); same(c.keptEdits, []);
  });
});

// A move to another board is a copy there and a delete here. Sent in part it loses the record, or doubles it.
describe("a record moved to another board: never lost and never doubled by Retry", () => {
  async function pair() {
    const make = async (name, list) => { const board = (await call("POST", `/workspaces/${ws}/boards`, { name: `${name} ${Math.random()}`, columns: COLUMNS, groups: [{ name: "North" }] })).body.board, records = []; for (const s of list) records.push((await call("POST", `/boards/${board.id}/records`, { values: { serial: s, note: s.toLowerCase() }, groupId: board.groups[0].id })).body.record); return { board, records }; };
    const x = await make("From", ["A", "B", "C"]), y = await make("To", ["D"]), t = await openTab(y.board.id); t.m.openBoard(x.board.id, ws); await t.settle();
    const list = async (id) => (await call("GET", `/boards/${id}/records?limit=50`)).body.items.map((r) => `${r.values.serial}:${r.values.note || ""}`).sort();
    return { ...t, x, y, server: async () => [await list(x.board.id), await list(y.board.id)], screen: () => [x, y].map((b) => t.m.workspaces.flatMap((w) => w.boards).find((z) => z.id === b.board.id).records.map((r) => `${r.serial}:${r.note || ""}`).sort()),
      move: async () => { t.m.bulkMove([x.records[0].id], y.board.id); await t.settle(); },
      colleague: async (b, i) => { const r = b.records[i]; strict.equal((await call("PATCH", `/records/${r.id}`, { expectedVersion: r.version, values: { note: "theirs" } })).status, 200); await t.live({ action: "board.updated", boardId: b.board.id, workspaceId: null }); } };
  }
  const HERE = [["A:a", "B:b", "C:c"], ["D:d"]], THERE = [["B:b", "C:c"], ["A:a", "D:d"]];
  test("refused, nobody else changes anything: Retry moves it, once", async () => {
    const w = await pair(); w.net.faults.push("busy"); await w.move(); same(await w.server(), HERE); strict.equal(await w.m.retryFailedSave(), true); await w.settle(); same(await w.server(), THERE); same(w.screen(), THERE);
  });
  for (const undo of [false, true]) for (const fault of ["lost", "unanswered"]) for (const auto of [false, true]) test(`${undo ? "undo of a move" : "a move"}, ${fault === "lost" ? "the connection drops before it reaches the server" : "stored, its answer lost"}, then ${auto ? "the automatic retry" : "Retry"}: nothing is deleted, and it is in Review as unconfirmed`, async () => {
    const w = await pair(); if (undo) await w.move(); const start = undo ? THERE : HERE, goal = undo ? HERE : THERE; same(await w.server(), start);
    w.net.faults.push(fault); if (undo) { w.m.undo(); await w.settle(); } else await w.move();
    const from = w.net.writes.length, stored = await w.server(); strict.equal(await w.m.retryFailedSave({ auto }), false); await w.settle();
    same(w.net.writes.slice(from), [], "Retry sent nothing"); same(await w.server(), stored);
    same(stored, fault === "lost" ? start : [0, 1].map((i) => [...new Set([...start[i], ...goal[i]])].sort()), "the original is still there"); same(w.screen(), start);
    same(w.kept().filter((e) => e.operation).map((e) => [e.recordName, e.label, e.unconfirmed]), [["A", "Move to board", true]]); strict.equal(w.m.failure, null);
  });
  for (const [who, expected] of [["the target board", [["A:a", "B:b", "C:c"], ["D:theirs"]]], ["the source board", [["A:a", "B:theirs", "C:c"], ["D:d"]]], ["both boards", [["A:a", "B:theirs", "C:c"], ["D:theirs"]]]]) test(`refused, then a colleague changes ${who} and JARC reads it again: the move is in Review, the record stays where it was, and Retry isn't offered`, async () => {
    const w = await pair(); w.net.faults.push("busy"); await w.move(); strict.ok(w.m.failure); const from = w.net.writes.length;
    if (who !== "the source board") await w.colleague(w.y, 0); if (who !== "the target board") await w.colleague(w.x, 1);
    same(w.kept().map((e) => [e.recordName, e.label, e.unconfirmed]), [["A", "Move to board", false]]); same([w.m.failure, w.m.saveState], [null, "saved"]); await w.m.retryFailedSave(); await w.settle(); strict.equal(w.net.writes.length, from); same(await w.server(), expected); same(w.screen(), expected);
  });
  test("refused with a value typed in it, then the target board is read again: the move is in Review and Retry still saves the value", async () => {
    const w = await pair(); w.net.faults.push("busy"); w.m.updateCell(w.x.records[0].id, "note", "mine"); w.m.bulkMove([w.x.records[0].id], w.y.board.id); await w.settle(); strict.ok(w.m.failure); await w.colleague(w.y, 0);
    same(w.kept().map((e) => e.label), ["Move to board"]); strict.equal(await w.m.retryFailedSave(), true); await w.settle(); same(await w.server(), [["A:mine", "B:b", "C:c"], ["D:theirs"]]);
  });
  test("a half move that still reaches the save is refused before anything is sent", async () => {
    for (const half of ["only the delete", "only the copy"]) {
      const w = await pair(); w.net.faults.push("busy"); await w.move(); const state = JSON.parse(w.m.failure.text), boards = state.data.workspaces.flatMap((z) => z.boards), from = boards.find((b) => b.id === w.x.board.id), to = boards.find((b) => b.id === w.y.board.id), row = to.records.find((r) => r.serial === "A");
      if (half === "only the delete") to.records = to.records.filter((r) => r !== row); else from.records.push(row);
      w.m.failure = { ...w.m.failure, text: JSON.stringify(state) }; const n = w.net.writes.length; strict.equal(await w.m.retryFailedSave(), false, half); await w.settle(); strict.equal(w.net.writes.length, n); same(await w.server(), HERE, half);
    }
  });
  // The copy is stored, then the delete of the original fails. A confirmed copy is taken back only while the original is confirmed still there.
  const BOTH = [["A:a", "B:b", "C:c"], ["A:a", "D:d"]], TWO = [["C:c"], ["A:a", "B:b", "D:d"]], TWO_BOTH = [["A:a", "B:b", "C:c"], ["A:a", "B:b", "D:d"]];
  const sent = (w, from = 0) => w.net.writes.slice(from).map((x) => `${x.method} ${x.path.replace(/^\/api\/v1/, "").replace(/[0-9a-f]{24}/g, "#")}`);
  const moves = (w) => w.kept().filter((e) => e.operation).map((e) => [e.recordName, e.label, e.unconfirmed]);
  const moveTwo = async (w) => { w.m.bulkMove([w.x.records[0].id, w.x.records[1].id], w.y.board.id); await w.settle(); };
  const inParts = async (w, run) => { const A = w.m.storage.adapter.constructor, limit = A.BATCH_LIMIT; A.BATCH_LIMIT = 1; try { await run(); } finally { A.BATCH_LIMIT = limit; } }; // 1 stands for the 5,000 of a real request
  const reread = (w, b) => w.live({ action: "board.updated", boardId: b.board.id, workspaceId: null });
  const copyOf = async (w) => (await call("GET", `/boards/${w.y.board.id}/records?limit=50`)).body.items.find((r) => r.values.serial === "A");
  for (const undo of [false, true]) for (const fault of ["unanswered", "lost"]) test(`${undo ? "undo of a move" : "a move"}, the copy stored and the delete of the original ${fault === "lost" ? "never reaching the server" : "done, its answer lost"}: the copy is not taken back, nothing of the move is sent again, and Review lists it as unconfirmed`, async () => {
    const w = await pair(); if (undo) await w.move(); const start = undo ? THERE : HERE, goal = undo ? HERE : THERE, stored = fault === "lost" ? BOTH : goal; same(await w.server(), start);
    const from = w.net.writes.length; w.net.faults.push(null, fault); if (undo) { w.m.undo(); await w.settle(); } else await w.move();
    same(sent(w, from), ["POST /boards/#/records", "DELETE /records/#"], "nothing is sent to take the copy back");
    same(await w.server(), stored, "never on neither board"); same([w.m.saveState, w.m.failure.unconfirmed], ["error", true], "not called saved");
    // Retry, then Undo, then Retry again: nothing is sent, so the record can neither be lost nor doubled.
    for (let i = 0; i < 3; i++) { const n = w.net.writes.length; if (i === 1 && !undo) { w.m.undo(); await w.settle(); } await w.m.retryFailedSave(); await w.settle(); same(sent(w, n), [], `Retry ${i + 1} sends nothing`); same(await w.server(), stored); same([w.m.failure, w.m.saveState], [null, "saved"]); same(moves(w), [["A", "Move to board", true]]); }
    await reread(w, w.x); await reread(w, w.y); same(w.screen(), stored, "both boards read again: the screen shows what the server has"); same(await w.server(), stored);
  });
  test("the delete of the original refused (busy): the copy is taken back as before, and Retry moves the record once", async () => {
    const w = await pair(), from = w.net.writes.length; w.net.faults.push(null, "busy"); await w.move();
    same(sent(w, from), ["POST /boards/#/records", "DELETE /records/#", "DELETE /records/#"]); same(await w.server(), HERE); same(w.screen(), HERE); same([w.m.saveState, w.m.failure.unconfirmed], ["error", false]);
    strict.equal(await w.m.retryFailedSave(), true); await w.settle(); same(await w.server(), THERE); same(w.screen(), THERE);
  });
  test("the delete of the original refused as a conflict (a colleague changed it): the copy is taken back and the original stays, with their value", async () => {
    const w = await pair(), r = w.x.records[0], theirs = [["A:theirs", "B:b", "C:c"], ["D:d"]]; strict.equal((await call("PATCH", `/records/${r.id}`, { expectedVersion: r.version, values: { note: "theirs" } })).status, 200);
    const from = w.net.writes.length; await w.move(); same(sent(w, from), ["POST /boards/#/records", "DELETE /records/#", "DELETE /records/#"]); same(await w.server(), theirs); same(w.screen(), theirs); strict.equal(w.m.failure, null);
  });
  test("the delete of the original refused and the delete that takes the copy back lost: the copy stays on the server, Retry sends nothing, and the move is in Review as unconfirmed", async () => {
    const w = await pair(); w.net.faults.push(null, "busy", "lost"); await w.move(); same(await w.server(), BOTH); strict.ok(w.m.failure);
    const n = w.net.writes.length; strict.equal(await w.m.retryFailedSave(), false); await w.settle(); same(sent(w, n), []); same(await w.server(), BOTH); same(moves(w), [["A", "Move to board", true]]); strict.equal(w.m.failure, null);
    await reread(w, w.y); same(w.screen(), BOTH, "the other board read again: both are shown");
    strict.match(w.kept().find((e) => e.operation).redo, /^Check both boards first\. If the record is still only here, reload the page, then move it to “.+” again\.$/, "this tab won't send that move again before it has read everything again");
  });
  test("the delete of the original lost and Retry refused; the person deletes the original, then Undo: the record is created on its board again", async () => {
    const w = await pair(); w.net.faults.push(null, "lost"); await w.move(); strict.equal(await w.m.retryFailedSave(), false); await w.settle(); same(await w.server(), BOTH);
    let n = w.net.writes.length; w.m.remove([w.x.records[0].id]); await w.settle(); same(sent(w, n), ["DELETE /records/#"]); same(await w.server(), THERE);
    n = w.net.writes.length; w.m.undo(); await w.settle(); same(sent(w, n), ["POST /boards/#/records"], "Undo sends the record again"); same(await w.server(), BOTH); same([w.m.failure, w.m.saveState], [null, "saved"]);
  });
  test("a delete sent in parts whose second part is refused, then another edit instead of Retry: no deleted record is created again", async () => {
    const w = await pair();
    await inParts(w, async () => {
      w.net.faults.push(null, "busy"); w.m.remove([w.x.records[0].id, w.x.records[1].id]); await w.settle(); strict.ok(w.m.failure); strict.equal((await w.server())[0].length, 2, "the first part was deleted");
      const n = w.net.writes.length; w.m.updateCell(w.x.records[2].id, "note", "later"); await w.settle(); same(sent(w, n), ["PATCH /records/#"], "only the edit is sent");
      const stored = (await w.server())[0]; strict.equal(stored.length, 2, "nothing was created again"); strict.ok(stored.includes("C:later")); same([w.m.failure, w.m.saveState], [null, "saved"]);
    });
  });
  for (const fault of ["unanswered", "lost", "busy"]) test(`two records, the delete of the originals ${fault}: ${fault === "busy" ? "both copies are taken back, and Retry moves both once" : "no copy is taken back, and nothing of the move is sent again"}`, async () => {
    const w = await pair(), from = w.net.writes.length; w.net.faults.push(null, fault); await moveTwo(w);
    same(sent(w, from), ["POST /boards/#/records/batch", "POST /boards/#/records/delete", ...(fault === "busy" ? ["POST /boards/#/records/delete"] : [])]);
    const stored = fault === "busy" ? HERE : fault === "lost" ? TWO_BOTH : TWO, after = fault === "busy" ? TWO : stored; same(await w.server(), stored);
    for (let i = 0; i < 2; i++) { const n = w.net.writes.length; await w.m.retryFailedSave(); await w.settle(); same(sent(w, n), !i && fault === "busy" ? ["POST /boards/#/records/batch", "POST /boards/#/records/delete"] : []); same(await w.server(), after); same([w.m.failure, w.m.saveState], [null, "saved"]); }
    same(moves(w), fault === "busy" ? [] : [["2 records", "Move to board", true]]); await reread(w, w.x); await reread(w, w.y); same(w.screen(), after);
  });
  for (const fault of ["busy", "unanswered", "lost"]) test(`two records moved in two parts, the second delete ${fault}: the record whose original is gone keeps its copy`, async () => {
    const w = await pair(), on = (state, s) => state.map((b) => b.includes(s)).join(), count = (state) => ["A:a", "B:b"].map((s) => on(state, s)).sort();
    await inParts(w, async () => {
      w.net.faults.push(null, null, null, fault); await moveTwo(w); const stored = await w.server(); // which original went first isn't fixed
      same(count(stored), fault === "busy" ? ["false,true", "true,false"] : fault === "lost" ? ["false,true", "true,true"] : ["false,true", "false,true"], "each record is on a board: the one whose original is gone is on the other board");
      same(count(w.screen()), ["false,true", "true,false"], "the record whose original is gone is shown on the other board, the other one where it was: no record on neither board");
      const n = w.net.writes.length, again = await w.m.retryFailedSave(); await w.settle();
      if (fault === "busy") { strict.equal(again, true); same(sent(w, n), ["POST /boards/#/records", "DELETE /records/#"]); same(await w.server(), TWO); same(w.screen(), TWO); return; }
      strict.equal(again, false); same(sent(w, n), [], "nothing of the move is sent again"); same(await w.server(), stored); same(moves(w).map((e) => e.slice(1)), [["Move to board", true]]);
      await reread(w, w.x); await reread(w, w.y); same(w.screen(), stored, "both boards read again: the screen shows what the server has");
    });
  });
  test("two records moved in two parts, the second delete refused, Retry finishes the move; Undo whose copy back never reaches the server, then Retry: nothing is sent again and no record is lost", async () => {
    const w = await pair();
    await inParts(w, async () => {
      w.net.faults.push(null, null, null, "busy"); await moveTwo(w); strict.equal(await w.m.retryFailedSave(), true); await w.settle(); same(await w.server(), TWO); same(w.screen(), TWO);
      let n = w.net.writes.length; w.net.faults.push("lost"); w.m.undo(); await w.settle(); same(sent(w, n), ["POST /boards/#/records"]); strict.equal(w.m.failure.unconfirmed, true); same(await w.server(), TWO);
      n = w.net.writes.length; strict.equal(await w.m.retryFailedSave(), false); await w.settle(); same(sent(w, n), [], "nothing is deleted while the copy back is unconfirmed"); same(await w.server(), TWO); same(w.screen(), TWO); same(moves(w), [["2 records", "Move to board", true]]);
    });
  });
  test("two records copied in two parts, the second copy refused: the first copy is taken back, and Retry moves both once", async () => {
    const w = await pair(), from = w.net.writes.length;
    await inParts(w, async () => { w.net.faults.push(null, "busy"); await moveTwo(w); same(sent(w, from), ["POST /boards/#/records", "POST /boards/#/records", "DELETE /records/#"]); same(await w.server(), HERE); same(w.screen(), HERE); strict.equal(await w.m.retryFailedSave(), true); await w.settle(); same(await w.server(), TWO); same(w.screen(), TWO); });
  });
  test("two records copied in two parts, the second copy never reaching the server: the first copy is taken back, the move is in Review, and later changes are still saved", async () => {
    const w = await pair();
    await inParts(w, async () => { w.net.faults.push(null, "lost"); await moveTwo(w); same(await w.server(), HERE); same(w.screen(), HERE); const n = w.net.writes.length; strict.equal(await w.m.retryFailedSave(), false); await w.settle(); same(sent(w, n), []); });
    same(moves(w), [["2 records", "Move to board", true]]); w.m.updateCell(w.x.records[2].id, "note", "later"); await w.settle(); await reread(w, w.x); await reread(w, w.y); w.m.updateCell(w.x.records[1].id, "note", "again"); await w.settle();
    same([w.m.failure, w.m.saveState], [null, "saved"]); same(await w.server(), [["A:a", "B:again", "C:later"], ["D:d"]]);
  });
  test("the copy never reached the server and Retry sent nothing; once the other board has been read again, the record can be moved again", async () => {
    const w = await pair(); w.net.faults.push("lost"); await w.move(); strict.equal(await w.m.retryFailedSave(), false); await w.settle(); await reread(w, w.y);
    const n = w.net.writes.length; await w.move(); same(sent(w, n), ["POST /boards/#/records", "DELETE /records/#"]); same([w.m.failure, w.m.saveState], [null, "saved"]); same(await w.server(), THERE); same(w.screen(), THERE);
  });
  test("the copy stored with its answer lost, the other board read again before Retry: Retry of that move sends nothing, so there is no second copy", async () => {
    const w = await pair(); w.net.faults.push("unanswered"); await w.move(); await reread(w, w.y); const n = w.net.writes.length; await w.m.retryFailedSave(); await w.settle(); same(sent(w, n), []); same(await w.server(), BOTH); same(w.screen(), BOTH); same(moves(w), [["A", "Move to board", true]]);
  });
  test("Retry stored part of what waited and was then refused; a Retry that can't be sent lists it as unconfirmed, never as not saved", async () => {
    const w = await pair(); w.net.faults.push("busy"); w.m.updateCell(w.x.records[0].id, "note", "mineA"); w.m.openBoard(w.y.board.id, ws); w.m.updateCell(w.y.records[0].id, "note", "mineD"); await w.settle(); strict.ok(w.m.failure);
    w.net.faults.push(null, "busy"); const first = w.m.retryFailedSave(); w.m.openBoard(w.x.board.id, ws); w.m.remove([w.x.records[1].id]); strict.equal(await first, false); await w.settle(); same((await w.server())[0], ["A:mineA", "B:b", "C:c"], "the first edit is stored");
    const n = w.net.writes.length; strict.equal(await w.m.retryFailedSave(), false); await w.settle(); same(sent(w, n), []); strict.equal(w.m.failure, null);
    same(w.kept().map((e) => [e.recordName, e.label, e.unconfirmed]).sort(), [["A", "Note", true], ["B", "Delete record", true], ["D", "Note", true]]);
  });
  test("refused, then a colleague deletes the original and JARC reads its board again: the record stays with Retry, which stores it on the other board", async () => {
    const w = await pair(), r = w.x.records[0]; w.net.faults.push("busy"); await w.move(); strict.equal((await call("DELETE", `/records/${r.id}?expectedVersion=${r.version}`)).status, 200); await reread(w, w.x);
    strict.ok(w.m.failure, "Retry still has the record"); strict.equal(await w.m.retryFailedSave(), true); await w.settle(); same(await w.server(), THERE); same(w.screen(), THERE);
  });
  test("the delete of the original lost, then a colleague deletes the copy: Retry sends nothing, the original stays, and the move is in Review", async () => {
    const w = await pair(); w.net.faults.push(null, "lost"); await w.move(); const copy = await copyOf(w); strict.equal((await call("DELETE", `/records/${copy.id}?expectedVersion=${copy.version}`)).status, 200);
    const n = w.net.writes.length; strict.equal(await w.m.retryFailedSave(), false); await w.settle(); same(sent(w, n), [], "the original is not deleted without its copy"); same(await w.server(), HERE); same(w.screen(), HERE); same(moves(w), [["A", "Move to board", true]]); strict.equal(w.m.failure, null);
  });
  // The copy the unconfirmed move left never stands in for the original later: a record moved again is copied again, with its values now.
  test("the delete of the original lost, then the person edits the original and moves it again: the edit is saved and never replaced by the old copy", async () => {
    const w = await pair(), edited = [["A:edited", "B:b", "C:c"], ["A:a", "D:d"]]; w.net.faults.push(null, "lost"); await w.move();
    let n = w.net.writes.length; w.m.updateCell(w.x.records[0].id, "note", "edited"); await w.settle(); same(sent(w, n), ["PATCH /records/#"]); same([w.m.failure, w.m.saveState], [null, "saved"]); same(await w.server(), edited); same(moves(w), [["A", "Move to board", true]]);
    n = w.net.writes.length; await w.move(); await w.m.retryFailedSave(); await w.settle(); same(sent(w, n), [], "not moved again before the other board has been read again"); same(await w.server(), edited); strict.equal(w.m.failure, null);
    await reread(w, w.y); same(w.screen(), edited, "both are shown"); n = w.net.writes.length; await w.move(); same(sent(w, n), ["POST /boards/#/records", "DELETE /records/#"]);
    same(await w.server(), [["B:b", "C:c"], ["A:a", "A:edited", "D:d"]], "the record goes with the edit; the earlier copy stays as a record of its own"); same(w.screen(), await w.server());
  });
  test("the delete of the original lost, then a colleague edits the original and the person moves it again: their edit is never replaced by the old copy", async () => {
    const w = await pair(), theirs = [["A:theirs", "B:b", "C:c"], ["A:a", "D:d"]]; w.net.faults.push(null, "lost"); await w.move(); await w.colleague(w.x, 0);
    let n = w.net.writes.length; await w.m.retryFailedSave(); await w.settle(); same(sent(w, n), [], "Retry sends nothing"); same(await w.server(), theirs); same(moves(w), [["A", "Move to board", true]]); same([w.m.failure, w.m.saveState], [null, "saved"]);
    n = w.net.writes.length; await w.move(); await w.m.retryFailedSave(); await w.settle(); same(sent(w, n), [], "not moved again before the other board has been read again"); same(await w.server(), theirs);
    await reread(w, w.y); same(w.screen(), theirs, "both are shown"); n = w.net.writes.length; await w.move(); same(sent(w, n), ["POST /boards/#/records", "DELETE /records/#"]);
    same(await w.server(), [["B:b", "C:c"], ["A:a", "A:theirs", "D:d"]]); same(w.screen(), await w.server());
  });
  test("the delete of the original done with its answer lost, then the live updates of both records arrive: the board shows the move, and Retry creates and deletes nothing", async () => {
    const w = await pair(); w.net.faults.push(null, "unanswered"); await w.move(); const copy = await copyOf(w);
    await w.live({ action: "record.created", boardId: w.y.board.id, recordId: copy.id, workspaceId: null }, { action: "record.deleted", boardId: w.x.board.id, recordId: w.x.records[0].id, workspaceId: null });
    same(w.screen(), THERE); const n = w.net.writes.length; await w.m.retryFailedSave(); await w.settle(); same(sent(w, n).filter((x) => !/^PATCH /.test(x)), [], "at most the copy's place in the order is sent"); same([w.m.failure, w.m.saveState], [null, "saved"]); same(w.screen(), THERE); same(await w.server(), THERE);
  });
  test("the delete of the original lost, then a colleague changes another record there and JARC reads the board again: Retry sends nothing, and the move is in Review as unconfirmed", async () => {
    const w = await pair(), both = [["A:a", "B:theirs", "C:c"], ["A:a", "D:d"]]; w.net.faults.push(null, "lost"); await w.move(); await w.colleague(w.x, 1);
    const n = w.net.writes.length; await w.m.retryFailedSave(); await w.settle(); same(sent(w, n), []); same(moves(w), [["A", "Move to board", true]]); same([w.m.failure, w.m.saveState], [null, "saved"]); same(await w.server(), both);
    await reread(w, w.y); same(w.screen(), both);
  });
});
