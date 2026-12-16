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
    strict.equal(await w.m.retryFailedSave(), false); await w.settle(); strict.equal(w.net.writes.length, from); same(w.kept().map((e) => [e.recordName, e.label, e.yours, e.unconfirmed]), [["A", "Note", "mine", true], ["B", "Delete record", "B", true]]); same([w.m.failure, w.m.saveState], [null, "saved"]);
    await w.everywhere(["A:a", "B:b"], "after"); const c = Object.assign(controller2(), { update() {} }); c.onRollback({ ...w.browser.events.filter((e) => e.type === "jarc-rollback").at(-1).detail }); strict.match(c.toasts[0][0], /^JARC couldn't send the waiting changes together, so Retry no longer has them\./); strict.equal(c.toasts[0][1], "Review"); strict.doesNotMatch(c.toasts[0][0], /wasn't saved|weren't saved/);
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
