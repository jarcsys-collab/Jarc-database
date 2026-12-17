// "Duplicate board", then work in the same tab without loading the page again. The copy's rows and views are new records and views with
// IDs of their own: a change on the source board is sent for exactly that source record, a change on the copy for the copy's own stored
// record, and Undo (of those, and of the duplication) never deletes or creates anything else. Before, the copy's rows kept their source's
// IDs in the tab; when the server answered with the copy's new IDs, those replaced the source's own everywhere in the tab, so no later
// change on any board could be sent until a reload, and Undo of the duplication deleted every source record and created it again.
// One browser model over the real resource API on fake MongoDB; failures injected at fetch: busy 429 (a confirmed refusal), unanswered
// (the server did it, its answer is lost), lost (never reached the server). Synthetic data only.
const { test, describe, before, after } = require("node:test");
const strict = require("node:assert/strict");
const { startMongoApp, api } = require("./helpers");
const { loadBrowser } = require("./support/browser-model");

const plain = (x) => (x === undefined ? x : JSON.parse(JSON.stringify(x)));
const same = (a, b, m) => strict.deepEqual(plain(a), plain(b), m);
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "notes", label: "Notes", type: "text" }];
const answer = (status, code) => new Response(JSON.stringify({ error: { code, message: "synthetic" } }), { status, headers: { "Content-Type": "application/json" } });
// Which request a fault is for.
const BOARD_CREATE = /^POST \/workspaces\/[^/]+\/boards$/, RECORDS_BATCH = /^POST \/boards\/[^/]+\/records\/batch$/, RECORD_CREATE = /^POST \/boards\/[^/]+\/records$/, RECORD_PATCH = /^PATCH \/records\/[^/]+$/, RECORD_DELETE = /^DELETE \/records\/[^/]+$/;
let on, ws, n = 0;
const call = (method, p, body) => api(on.url, method, `/api/v1${p}`, body);
before(async () => { on = await startMongoApp(); ws = (await call("POST", "/workspaces", { name: "Duplicates" })).body.workspace.id; });
after(async () => { await on.close(); });

const loaded = async (m, boardId) => { for (let i = 0; i < 1000 && ["loading", "none"].includes(m.boardLoadState(boardId).state); i++) await new Promise((r) => setTimeout(r, 5)); };
async function openTab(boardId, { batchLimit = null } = {}) {
  const net = { faults: [], writes: [] };
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || "GET"; if (method === "GET") return fetch(url, init);
    const line = `${method} ${new URL(String(url)).pathname.replace("/api/v1", "")}`;
    const i = net.faults.findIndex((f) => f.match.test(line)), fault = i >= 0 ? net.faults.splice(i, 1)[0].kind : null;
    net.writes.push(fault ? `${line} (${fault})` : line);
    if (fault === "busy") return answer(429, "RATE_LIMITED");
    if (fault === "lost") throw new TypeError("synthetic network failure"); // never reached the server
    const response = await fetch(url, init);
    if (fault === "unanswered") { await response.text(); throw new TypeError("synthetic network failure"); }
    return response;
  };
  const browser = loadBrowser(), m = browser.newResourceModel({ baseUrl: `${on.url}/api/v1`, fetchImpl });
  if (batchLimit) browser.window.ResourceApiAdapter.BATCH_LIMIT = batchLimit; // this tab only: sends a board's records in parts
  await m.init(); await m.loadFeatures(); m.openBoard(boardId, ws); await loaded(m, boardId);
  const settle = async () => { for (let last = null; last !== m.lastSave;) { last = m.lastSave; await last; await m.storage.queue; } };
  await settle();
  return { m, net, settle, browser, sent: async () => { await settle(); return net.writes.splice(0); } };
}
// What a board holds on the server: "name:notes@id", sorted. The IDs are part of it on purpose.
const stored = async (boardId) => { const r = await call("GET", `/boards/${boardId}/records?limit=1000`); return r.status === 200 ? r.body.items.map((x) => `${x.values.serial}:${x.values.notes}@${x.id}`).sort() : `HTTP ${r.status}`; };
const shown = (m, boardId) => m.workspaces.flatMap((w) => w.boards).find((b) => String(b.id) === String(boardId))?.records.map((r) => `${r.serial}:${r.notes}@${r.id}`).sort() ?? "no such board in the tab";
const boardsNamed = async (name) => ((await call("GET", `/workspaces/${ws}/boards`)).body.items || []).filter((b) => b.name === name);
const makeBoard = async (name, records, views = []) => {
  const made = await call("POST", `/workspaces/${ws}/boards`, { name, columns: COLUMNS, groups: [{ name: "North" }], savedViews: views.map((v) => ({ name: v, state: {} })) }); strict.equal(made.status, 201);
  for (const s of records) strict.equal((await call("POST", `/boards/${made.body.board.id}/records`, { values: { serial: s, notes: `n-${s}` }, groupId: made.body.board.groups[0].id })).status, 201);
  return made.body.board;
};
// A source board with K1, K2, K3 and an unrelated board with O1, O2 in the same workspace; the source is open in a tab.
// dup(): "Duplicate board" as the app does it; the copy is then the open board.
async function world({ views = [], records = ["K1", "K2", "K3"], batchLimit = null } = {}) {
  const name = `Src ${(n += 1)}`, src = await makeBoard(name, records, views), other = await makeBoard(`Other ${n}`, ["O1", "O2"]);
  const t = await openTab(src.id, { batchLimit }), { m } = t, before = await stored(src.id), otherBefore = await stored(other.id);
  const w = { ...t, name, src, before, other, otherBefore, copy: null,
    id: (serial) => m.rows.find((r) => r.serial === serial).id,
    onSource: () => { m.openBoard(src.id); }, onCopy: () => { m.openBoard(w.copy.id); },
    onOther: async () => { m.openBoard(other.id); await loaded(m, other.id); await t.settle(); },
    // The copy as the server has it (null: there is none); exactly one is ever allowed.
    serverCopy: async () => { const list = await boardsNamed(`${name} copy`); strict.ok(list.length <= 1, "never two copies of the board on the server"); return list[0] || null; },
    dup: async (...faults) => { t.net.faults.push(...faults); m.duplicateBoard(src.id); await t.settle(); w.copy = await w.serverCopy(); return w.copy; },
    // Deleting records goes through a confirmation in the app: saved first, shown after (AppController.deleteRecords → runBusy).
    del: async (serial) => { const out = await m.applyAfterSave(() => m.remove([w.id(serial)])); await t.settle(); return out.ok; },
    edit: async (serial, value) => { m.updateCell(w.id(serial), "notes", value); await t.settle(); },
    // Every copy of the state agrees with the server: this tab and a newly opened one show exactly what each board stores, IDs included.
    everywhere: async (label) => {
      await t.settle();
      const boards = [src.id, ...(w.copy && (await w.serverCopy()) ? [w.copy.id] : [])];
      for (const id of boards) {
        same(shown(m, id), await stored(id), `${label}: this tab shows what the ${id === src.id ? "source" : "copy"} stores`);
        // The model has no close of its own; the only thing a tab can leave running is the storage's connection check, stopped here.
        const fresh = await openTab(id); try { same(shown(fresh.m, id), await stored(id), `${label}: a newly opened tab`); } finally { fresh.m.storage.stopChecks?.(); fresh.m.storage.adapter?.stopChecks?.(); }
      }
      const ids = boards.map((id) => new Set(shown(m, id).map((x) => x.split("@")[1])));
      if (ids.length === 2) for (const id of ids[0]) strict.ok(!ids[1].has(id), `${label}: no record ID is on both boards in the tab`);
      same(await stored(other.id), w.otherBefore, `${label}: the unrelated board is as it was`);
    } };
  return w;
}
const idsOf = (list) => list.map((x) => x.split("@")[1]);
const withNotes = (list, serial, notes) => list.map((x) => (x.startsWith(`${serial}:`) ? `${serial}:${notes}@${x.split("@")[1]}` : x)).sort();
const without = (list, serial) => list.filter((x) => !x.startsWith(`${serial}:`));
// Nothing in a request log is about the source board or any of its records.
const nothingForSource = (w, sent, label) => strict.ok(sent.every((x) => !x.includes(w.src.id) && !idsOf(w.before).some((id) => x.includes(id))), `${label}: nothing is sent for the source board or its records (sent: ${sent.join(", ") || "nothing"})`);

describe("Duplicate board: the copy's records are its own", () => {
  test("the copy is stored under new IDs; the source keeps its IDs on the server and in the tab; no ID is on both boards", async () => {
    const w = await world(); const copy = await w.dup();
    same(await w.sent(), [`POST /workspaces/${ws}/boards`, `POST /boards/${copy.id}/records/batch`], "one board, its records in one request");
    same(await stored(w.src.id), w.before, "the source is untouched");
    const copied = await stored(copy.id); same(copied.map((x) => x.split("@")[0]), w.before.map((x) => x.split("@")[0]), "the copy holds the same values");
    for (const id of idsOf(copied)) strict.ok(!idsOf(w.before).includes(id), "under IDs of its own");
    same(shown(w.m, w.src.id), w.before, "the tab still shows the source's rows under the source's IDs");
    same(shown(w.m, copy.id), copied, "and the copy's rows under the copy's");
    for (const id of idsOf(w.before)) strict.equal(String(w.m.idOf(id)), id, "a source record's ID still means that record");
    const { adapter } = w.m.storage; same(adapter.boardRecords(w.src.id).map((r) => r.id).sort(), idsOf(w.before).sort()); same(adapter.boardRecords(copy.id).map((r) => r.id).sort(), idsOf(copied).sort());
    for (const id of idsOf(w.before)) strict.equal(String(adapter.resolve(id)), id, "the adapter maps no source record to a copy");
    same([w.m.saveState, w.m.failure], ["saved", null]); await w.everywhere("after duplicating");
  });

  test("edit on the source: one PATCH of that record; nothing else changes on either board", async () => {
    const w = await world(); const copy = await w.dup(), copied = await stored(copy.id); await w.sent();
    w.onSource(); const k1 = w.id("K1"); strict.ok(idsOf(w.before).includes(String(k1)), "the row is the source's own record");
    await w.edit("K1", "changed");
    same(await w.sent(), [`PATCH /records/${k1}`]); same([w.m.saveState, w.m.failure], ["saved", null]);
    same(await stored(w.src.id), withNotes(w.before, "K1", "changed")); same(await stored(copy.id), copied, "the copy is untouched"); await w.everywhere("after the edit");
  });

  test("delete one source row: exactly one DELETE for that ID, no create, no other delete (the hazard of the older code)", async () => {
    const w = await world(); const copy = await w.dup(), copied = await stored(copy.id); await w.sent();
    w.onSource(); const k2 = w.id("K2");
    strict.equal(await w.del("K2"), true, "the delete is applied");
    same(await w.sent(), [`DELETE /records/${k2}`]); same([w.m.saveState, w.m.failure], ["saved", null]);
    same(await stored(w.src.id), without(w.before, "K2"), "the other source records keep their IDs"); same(await stored(copy.id), copied, "the copy keeps all three"); await w.everywhere("after the delete");
  });

  test("delete, then edit, on the source: each is sent once, in order", async () => {
    const w = await world(); const copy = await w.dup(), copied = await stored(copy.id); await w.sent();
    w.onSource(); const k1 = w.id("K1"), k2 = w.id("K2"); strict.equal(await w.del("K2"), true); await w.edit("K1", "later");
    same(await w.sent(), [`DELETE /records/${k2}`, `PATCH /records/${k1}`]);
    same(await stored(w.src.id), withNotes(without(w.before, "K2"), "K1", "later")); same(await stored(copy.id), copied); await w.everywhere("after both");
  });

  test("edit and delete on the copy act on the copy's own stored records, never on the source's", async () => {
    const w = await world(); const copy = await w.dup(), copied = await stored(copy.id); await w.sent();
    const k1 = w.id("K1"), k2 = w.id("K2"); strict.ok(idsOf(copied).includes(String(k1)) && idsOf(copied).includes(String(k2)), "the open copy's rows carry the server's new IDs");
    await w.edit("K1", "copy-changed"); strict.equal(await w.del("K2"), true);
    const sent = await w.sent(); same(sent, [`PATCH /records/${k1}`, `DELETE /records/${k2}`]); nothingForSource(w, sent, "the copy's changes");
    same(await stored(copy.id), withNotes(without(copied, "K2"), "K1", "copy-changed")); same(await stored(w.src.id), w.before, "the source is untouched"); await w.everywhere("after the copy's changes");
  });

  test("an edit and a delete on an unrelated third board are sent normally after duplicating (the whole tab was blocked)", async () => {
    const w = await world(); const copy = await w.dup(), copied = await stored(copy.id); await w.sent();
    await w.onOther(); const o1 = w.id("O1"), o2 = w.id("O2"); await w.edit("O1", "changed"); strict.equal(await w.del("O2"), true);
    same(await w.sent(), [`PATCH /records/${o1}`, `DELETE /records/${o2}`]); same([w.m.saveState, w.m.failure], ["saved", null]);
    same(await stored(w.other.id), withNotes(without(w.otherBefore, "O2"), "O1", "changed")); same(await stored(w.src.id), w.before); same(await stored(copy.id), copied);
  });

  test("a record moved from the source to its copy is an ordinary move: one copy there, one delete here", async () => {
    const w = await world(); const copy = await w.dup(), copied = await stored(copy.id); await w.sent();
    w.onSource(); await w.edit("K1", "moved"); const k1 = w.id("K1"); await w.sent();
    strict.equal(w.m.moveRecordToBoard(k1, copy.id), true);
    same(await w.sent(), [`POST /boards/${copy.id}/records`, `DELETE /records/${k1}`]);
    same(await stored(w.src.id), without(w.before, "K1")); const after = await stored(copy.id);
    same(after.filter((x) => !x.startsWith("K1:moved@")), copied, "the copy's own three are untouched"); strict.equal(after.filter((x) => x.startsWith("K1:moved@")).length, 1); await w.everywhere("after the move");
  });
});

describe("Duplicate board: IDs, unsaved rows and copies of copies", () => {
  test("the clock and the random number stand still and the first candidate IDs are taken by an unsaved row and a view: every copied row and view still gets an ID of its own", async () => {
    const w = await world(), { m } = w;
    // BoardModel runs in its own context (support/browser-model): its Date and Math are reached through one of its functions.
    const realm = (name) => m.constructor.constructor(`return ${name}`)(), D = realm("Date"), M = realm("Math"), now = D.now, random = M.random, T = now.call(D);
    let fresh, copy;
    try {
      D.now = () => T; M.random = () => 0;
      fresh = m.quickAdd(); strict.equal(fresh, T * 1000, "TEST SETUP: the unsaved source row holds the first candidate ID");
      m.board.savedViews.push({ id: T * 1000 + 1, name: "V" }); // the second candidate
      m.duplicateBoard(w.src.id); copy = m.board;
      same(copy.records.map((r) => r.id).sort(), [2, 3, 4, 5].map((i) => T * 1000 + i), "the rows skip both taken IDs and never share one");
      same(copy.savedViews.map((v) => v.id), [T * 1000 + 6], "the view takes the next free one");
      const source = m.workspaces.flatMap((x) => x.boards).find((b) => String(b.id) === String(w.src.id)), mine = new Set([...source.records, ...source.savedViews].map((x) => String(x.id)));
      for (const x of [...copy.records, ...copy.savedViews]) strict.ok(!mine.has(String(x.id)), "no copied row or view holds an ID of the source");
      for (const r of copy.records) strict.ok(Number.isSafeInteger(r.id) && m.idOf(String(r.id)) === r.id, "an ordinary temporary ID");
    } finally { D.now = now; M.random = random; }
    w.copy = await (async () => { await w.settle(); return w.serverCopy(); })();
    same(await w.sent(), [`POST /boards/${w.src.id}/records`, `POST /workspaces/${ws}/boards`, `POST /boards/${w.copy.id}/records/batch`, `PATCH /boards/${w.src.id}`], "the new source row, the copy with its four rows, the source's new view");
    same([m.saveState, m.failure], ["saved", null]);
    const source = await stored(w.src.id), copied = await stored(w.copy.id); strict.equal(source.length, 4); strict.equal(copied.length, 4);
    same(source.filter((x) => !x.startsWith("New item:")), w.before, "the source's records keep their IDs"); strict.equal(new Set([...idsOf(source), ...idsOf(copied)]).size, 8, "eight records, eight IDs");
    same(copied.map((x) => x.split("@")[0]), source.map((x) => x.split("@")[0])); same(shown(m, w.src.id), source); same(shown(m, w.copy.id), copied);
  });

  test("duplicating while a new source row is still unsaved: the row is stored once on each board, and each board's row is edited and undone on its own", async () => {
    const w = await world(), { m } = w; m.quickAdd(); m.duplicateBoard(w.src.id); await w.settle(); const copy = (w.copy = await w.serverCopy());
    same(await w.sent(), [`POST /boards/${w.src.id}/records`, `POST /workspaces/${ws}/boards`, `POST /boards/${copy.id}/records/batch`]);
    const source = await stored(w.src.id), copied = await stored(copy.id); strict.equal(source.length, 4); strict.equal(copied.length, 4); same(source.filter((x) => !x.startsWith("New item:")), w.before);
    strict.equal(new Set([...idsOf(source), ...idsOf(copied)]).size, 8, "no ID on both boards"); same(shown(m, w.src.id), source); same(shown(m, copy.id), copied);
    w.onSource(); const mine = w.id("New item"); strict.ok(idsOf(source).includes(String(mine))); await w.edit("New item", "src-new"); same(await w.sent(), [`PATCH /records/${mine}`]);
    w.onCopy(); const theirs = w.id("New item"); strict.ok(idsOf(copied).includes(String(theirs))); await w.edit("New item", "copy-new"); same(await w.sent(), [`PATCH /records/${theirs}`]);
    same([m.undo(), m.undo(), m.undo(), m.undo()], ["Notes change undone", "Notes change undone", "Board duplication undone", "Quick add undone"]);
    same(await w.sent(), [`PATCH /records/${theirs}`, `PATCH /records/${mine}`, `DELETE /boards/${copy.id}`, `DELETE /records/${mine}`], "each undo sends only its own request");
    same(await stored(w.src.id), w.before); strict.equal(await w.serverCopy(), null); same(shown(m, w.src.id), w.before);
  });

  test("a copy of the copy made before the first copy is saved: three boards with IDs of their own; Undo twice and Redo twice never write the source", async () => {
    const w = await world(), { m } = w; m.duplicateBoard(w.src.id); m.duplicateBoard(m.board.id); await w.settle();
    const second = async () => { const list = await boardsNamed(`${w.name} copy copy`); strict.ok(list.length <= 1, "never two copies of the copy"); return list[0] || null; };
    const one = (w.copy = await w.serverCopy()), two = await second(); strict.ok(one && two);
    let sent = await w.sent(); same(sent, [`POST /workspaces/${ws}/boards`, `POST /boards/${one.id}/records/batch`, `POST /workspaces/${ws}/boards`, `POST /boards/${two.id}/records/batch`]); nothingForSource(w, sent, "two duplications");
    const a = await stored(one.id), b = await stored(two.id); strict.equal(new Set([...idsOf(w.before), ...idsOf(a), ...idsOf(b)]).size, 9, "nine records, nine IDs");
    same(await stored(w.src.id), w.before); same(shown(m, w.src.id), w.before); same(shown(m, one.id), a); same(shown(m, two.id), b);
    same([m.undo(), m.undo()], ["Board duplication undone", "Board duplication undone"]);
    sent = await w.sent(); same(sent, [`DELETE /boards/${two.id}`, `DELETE /boards/${one.id}`]); nothingForSource(w, sent, "Undo twice");
    strict.equal(await w.serverCopy(), null); strict.equal(await second(), null); same(await stored(w.src.id), w.before);
    same([m.redo(), m.redo()], ["Board duplication redone", "Board duplication redone"]); await w.settle();
    const again = (w.copy = await w.serverCopy()), againTwo = await second(); strict.ok(again && againTwo, "both copies are made again, once each");
    sent = await w.sent(); same(sent, [`POST /workspaces/${ws}/boards`, `POST /boards/${again.id}/records/batch`, `POST /workspaces/${ws}/boards`, `POST /boards/${againTwo.id}/records/batch`]); nothingForSource(w, sent, "Redo twice");
    strict.equal(new Set([...idsOf(w.before), ...idsOf(await stored(again.id)), ...idsOf(await stored(againTwo.id))]).size, 9); same(await stored(w.src.id), w.before); same(shown(m, w.src.id), w.before);
  });

  test("a record moved from the copy to the source, and Undo: the source's own records keep their IDs; Undo of the duplication then removes only the copy", async () => {
    const w = await world(); const copy = await w.dup(); await w.edit("K1", "from-copy"); const c1 = w.id("K1"); await w.sent();
    strict.equal(w.m.moveRecordToBoard(c1, w.src.id), true);
    same(await w.sent(), [`POST /boards/${w.src.id}/records`, `DELETE /records/${c1}`]);
    const withMoved = await stored(w.src.id), arrived = withMoved.filter((x) => x.startsWith("K1:from-copy@")); strict.equal(arrived.length, 1); same(withMoved.filter((x) => !x.startsWith("K1:from-copy@")), w.before, "the source's three are untouched");
    strict.equal((await stored(copy.id)).length, 2);
    strict.equal(w.m.undo(), "Record move undone"); same(await w.sent(), [`POST /boards/${copy.id}/records`, `DELETE /records/${idsOf(arrived)[0]}`], "back to the copy; only the record that had arrived leaves the source");
    same(await stored(w.src.id), w.before); strict.equal((await stored(copy.id)).filter((x) => x.startsWith("K1:from-copy@")).length, 1); strict.equal((await stored(copy.id)).length, 3); await w.everywhere("after the move and its undo");
    strict.equal(w.m.undo(), "Notes change undone"); await w.sent(); strict.equal(w.m.undo(), "Board duplication undone");
    const sent = await w.sent(); same(sent, [`DELETE /boards/${copy.id}`]); same(await stored(w.src.id), w.before);
  });
});

describe("Duplicate board: Undo", () => {
  test("Undo of the duplication deletes only the copy board: nothing is sent for the source, whose records keep their IDs", async () => {
    const w = await world(); const copy = await w.dup(); await w.sent();
    strict.equal(w.m.undo(), "Board duplication undone");
    const sent = await w.sent(); same(sent, [`DELETE /boards/${copy.id}`], "exactly the copy board's deletion"); nothingForSource(w, sent, "Undo of the duplication");
    same(await stored(w.src.id), w.before, "every source record is still the same record"); strict.equal(await w.serverCopy(), null); same(shown(w.m, w.src.id), w.before); same([w.m.saveState, w.m.failure], ["saved", null]);
    w.onSource(); const k1 = w.id("K1"), k2 = w.id("K2"); await w.edit("K1", "after-undo"); strict.equal(await w.del("K2"), true);
    same(await w.sent(), [`PATCH /records/${k1}`, `DELETE /records/${k2}`], "the tab keeps working on the same IDs"); same(await stored(w.src.id), withNotes(without(w.before, "K2"), "K1", "after-undo")); await w.everywhere("after undo and changes");
  });

  test("Redo of the duplication makes a new copy under new IDs and sends nothing for the source; Undo again removes only that copy", async () => {
    const w = await world(); const copy = await w.dup(), first = await stored(copy.id); strict.equal(w.m.undo(), "Board duplication undone"); await w.sent();
    strict.equal(w.m.redo(), "Board duplication redone"); await w.settle(); const again = await w.serverCopy(); w.copy = again; strict.ok(again && again.id !== copy.id, "a new board");
    let sent = await w.sent(); same(sent, [`POST /workspaces/${ws}/boards`, `POST /boards/${again.id}/records/batch`]); nothingForSource(w, sent, "Redo");
    const second = await stored(again.id); same(second.map((x) => x.split("@")[0]), w.before.map((x) => x.split("@")[0])); for (const id of idsOf(second)) strict.ok(!idsOf(w.before).includes(id) && !idsOf(first).includes(id), "new IDs");
    same(await stored(w.src.id), w.before); same(shown(w.m, w.src.id), w.before);
    w.onSource(); const k1 = w.id("K1"); await w.edit("K1", "after-redo"); same(await w.sent(), [`PATCH /records/${k1}`]); await w.everywhere("after redo and an edit");
    strict.equal(w.m.undo(), "Notes change undone"); same(await w.sent(), [`PATCH /records/${k1}`]);
    strict.equal(w.m.undo(), "Board duplication undone"); sent = await w.sent(); same(sent, [`DELETE /boards/${again.id}`]); nothingForSource(w, sent, "Undo after Redo"); same(await stored(w.src.id), w.before);
  });

  test("Undo of the duplication after changes on the copy: the copy board goes, the source is never written", async () => {
    const w = await world(); const copy = await w.dup(); await w.edit("K1", "copy-changed"); strict.equal(await w.del("K2"), true); await w.sent();
    const k1 = w.id("K1"); // the copy's K1, while the copy is the open board
    strict.equal(w.m.undo(), "Record deletion undone"); strict.equal(w.m.undo(), "Notes change undone"); strict.equal(w.m.undo(), "Board duplication undone");
    const sent = await w.sent(); nothingForSource(w, sent, "three undos");
    same(sent, [`POST /boards/${copy.id}/records`, `PATCH /records/${k1}`, `DELETE /boards/${copy.id}`], "the copy's record back, its edit back, then the copy board: nothing else");
    strict.equal(await w.serverCopy(), null); same(await stored(w.src.id), w.before); same(shown(w.m, w.src.id), w.before);
  });

  test("Undo pressed before the duplication was saved: the copy is made and removed; the source is never written", async () => {
    const w = await world(); w.m.duplicateBoard(w.src.id); strict.equal(w.m.undo(), "Board duplication undone");
    const sent = await w.sent(); strict.equal(await w.serverCopy(), null, "no copy stays on the server"); nothingForSource(w, sent, "Undo at once");
    const made = /^POST \/boards\/([0-9a-f]{24})\/records\/batch$/.exec(sent[1] || "")?.[1]; strict.ok(made && made !== w.src.id, `the second request stores the copy's records on the new board (sent: ${sent.join(", ")})`);
    same(sent, [`POST /workspaces/${ws}/boards`, `POST /boards/${made}/records/batch`, `DELETE /boards/${made}`], "the copy is made, then removed: nothing else");
    same(await stored(w.src.id), w.before); same(shown(w.m, w.src.id), w.before);
    w.onSource(); const k1 = w.id("K1"); await w.edit("K1", "then"); same(await w.sent(), [`PATCH /records/${k1}`]); await w.everywhere("after");
  });

  test("Undo of an edit and of a delete on the source touch only that record", async () => {
    const w = await world(); const copy = await w.dup(), copied = await stored(copy.id);
    w.onSource(); const k1 = w.id("K1"); await w.edit("K1", "changed"); strict.equal(await w.del("K2"), true); await w.sent();
    strict.equal(w.m.undo(), "Record deletion undone"); // a deleted record comes back as a new record (its own, new ID), as everywhere in JARC
    same(await w.sent(), [`POST /boards/${w.src.id}/records`]);
    same((await stored(w.src.id)).filter((x) => !x.startsWith("K2:")), withNotes(without(w.before, "K2"), "K1", "changed"), "K1 and K3 keep their IDs"); strict.equal((await stored(w.src.id)).length, 3);
    strict.equal(w.m.undo(), "Notes change undone"); same(await w.sent(), [`PATCH /records/${k1}`]);
    same((await stored(w.src.id)).filter((x) => !x.startsWith("K2:")), without(w.before, "K2")); same(await stored(copy.id), copied, "the copy is untouched throughout");
  });

  test("Undo of an edit and of a delete on the copy touch only the copy's record", async () => {
    const w = await world(); const copy = await w.dup(), copied = await stored(copy.id);
    const k1 = w.id("K1"); await w.edit("K1", "copy-changed"); strict.equal(await w.del("K2"), true); await w.sent();
    strict.equal(w.m.undo(), "Record deletion undone"); same(await w.sent(), [`POST /boards/${copy.id}/records`]);
    strict.equal(w.m.undo(), "Notes change undone"); same(await w.sent(), [`PATCH /records/${k1}`]);
    same((await stored(copy.id)).filter((x) => !x.startsWith("K2:")), without(copied, "K2")); same(await stored(w.src.id), w.before, "the source is untouched throughout"); await w.everywhere("after both undos");
  });

  test("the copy board is deleted, then the source is edited; Undo of each touches only its own", async () => {
    const w = await world(); const copy = await w.dup(); await w.sent();
    strict.equal((await w.m.applyAfterSave(() => w.m.deleteBoard(w.m.board.id))).ok, true); same(await w.sent(), [`DELETE /boards/${copy.id}`]); strict.equal(await w.serverCopy(), null);
    w.onSource(); const k1 = w.id("K1"); await w.edit("K1", "changed"); same(await w.sent(), [`PATCH /records/${k1}`]);
    strict.equal(w.m.undo(), "Notes change undone"); same(await w.sent(), [`PATCH /records/${k1}`]); same(await stored(w.src.id), w.before);
    strict.equal(w.m.undo(), "Board deletion undone"); await w.settle(); const again = await w.serverCopy(); w.copy = again; strict.ok(again, "the copy board is back (a new board)");
    const sent = await w.sent(); same(sent, [`POST /workspaces/${ws}/boards`, `POST /boards/${again.id}/records/batch`]); nothingForSource(w, sent, "Undo of the board deletion"); same(await stored(w.src.id), w.before, "the source is untouched"); await w.everywhere("after");
  });
});

describe("Duplicate board: the save is interrupted", () => {
  test("the copy's records are refused (busy): not called saved; Retry stores them once; then a source delete is one DELETE", async () => {
    const w = await world(); const copy = await w.dup({ kind: "busy", match: RECORDS_BATCH });
    same(await w.sent(), [`POST /workspaces/${ws}/boards`, `POST /boards/${copy.id}/records/batch (busy)`]);
    strict.equal(w.m.saveState, "error", "the status says it isn't saved"); strict.ok(w.m.failure, "and Retry has it"); same(await stored(copy.id), []); same(await stored(w.src.id), w.before);
    strict.equal(await w.m.retryFailedSave(), true); same(await w.sent(), [`POST /boards/${copy.id}/records/batch`], "only the copy's records; no second board");
    strict.equal((await stored(copy.id)).length, 3, "the copy's records are there once"); same(await stored(w.src.id), w.before);
    w.onSource(); const k2 = w.id("K2"); strict.equal(await w.del("K2"), true); same(await w.sent(), [`DELETE /records/${k2}`]); same(await stored(w.src.id), without(w.before, "K2")); strict.equal((await stored(copy.id)).length, 3); await w.everywhere("after Retry and the delete");
  });

  test("the copy's records are refused, then the duplication is undone instead of Retry: the copy board goes, the source is never written", async () => {
    const w = await world(); const copy = await w.dup({ kind: "busy", match: RECORDS_BATCH }); await w.sent();
    w.m.retryFailedSave(); strict.equal(w.m.undo(), "Board duplication undone");
    const sent = await w.sent(); nothingForSource(w, sent, "Retry, then Undo"); strict.equal(sent[sent.length - 1], `DELETE /boards/${copy.id}`);
    strict.equal(await w.serverCopy(), null); same(await stored(w.src.id), w.before); same(shown(w.m, w.src.id), w.before); same([w.m.saveState, w.m.failure], ["saved", null]);
  });

  for (const kind of ["busy", "unanswered"]) test(`the copy's records are ${kind === "busy" ? "refused" : "stored but unanswered"}, then Undo without Retry: only the copy board is deleted, and a later Retry sends nothing`, async () => {
    const w = await world(); const copy = await w.dup({ kind, match: RECORDS_BATCH }); await w.sent(); strict.equal(w.m.saveState, "error"); strict.ok(w.m.failure);
    strict.equal(w.m.undo(), "Board duplication undone");
    same(await w.sent(), [`DELETE /boards/${copy.id}`], "exactly the copy board's deletion"); same([w.m.saveState, w.m.failure], ["saved", null], "nothing waits any more");
    strict.equal(await w.serverCopy(), null); same(await stored(w.src.id), w.before); same(shown(w.m, w.src.id), w.before);
    strict.equal(await w.m.retryFailedSave(), true); same(await w.sent(), [], "Retry has nothing of the copy left to send"); strict.equal(await w.serverCopy(), null); same(await stored(w.src.id), w.before);
    w.onSource(); const k2 = w.id("K2"); strict.equal(await w.del("K2"), true); same(await w.sent(), [`DELETE /records/${k2}`]); same(await stored(w.src.id), without(w.before, "K2"));
  });

  test("a source row is deleted while the copy's refused records still wait: the missing records are sent once, then one DELETE; nothing is doubled", async () => {
    const w = await world(); const copy = await w.dup({ kind: "busy", match: RECORDS_BATCH }); await w.sent(); strict.ok(w.m.failure, "the copy's records wait for Retry");
    w.onSource(); const k2 = w.id("K2"); strict.equal(await w.del("K2"), true);
    same(await w.sent(), [`POST /boards/${copy.id}/records/batch`, `DELETE /records/${k2}`]); same([w.m.saveState, w.m.failure], ["saved", null]);
    same(await stored(w.src.id), without(w.before, "K2"), "the other source records keep their IDs"); const copied = await stored(copy.id); strict.equal(copied.length, 3, "the copy keeps its own K2");
    strict.equal(await w.m.retryFailedSave(), true); same(await w.sent(), [], "Retry sends nothing more"); same(await stored(copy.id), copied); await w.everywhere("after");
  });

  test("the board create is refused (busy): nothing is made; Retry makes one board with one batch; then a source delete is one DELETE", async () => {
    const w = await world(); strict.equal(await w.dup({ kind: "busy", match: BOARD_CREATE }), null, "no copy on the server");
    same(await w.sent(), [`POST /workspaces/${ws}/boards (busy)`]); strict.equal(w.m.saveState, "error"); strict.ok(w.m.failure); strict.equal(w.m.failure.unconfirmed, false, "a confirmed refusal"); same(await stored(w.src.id), w.before);
    strict.equal(await w.m.retryFailedSave(), true); await w.settle(); const copy = (w.copy = await w.serverCopy()); strict.ok(copy, "one copy (never two: serverCopy)");
    const sent = await w.sent(); same(sent, [`POST /workspaces/${ws}/boards`, `POST /boards/${copy.id}/records/batch`]); nothingForSource(w, sent, "Retry"); strict.equal((await stored(copy.id)).length, 3); same(await stored(w.src.id), w.before);
    w.onSource(); const k2 = w.id("K2"); strict.equal(await w.del("K2"), true); same(await w.sent(), [`DELETE /records/${k2}`]); same(await stored(w.src.id), without(w.before, "K2")); strict.equal((await stored(copy.id)).length, 3); await w.everywhere("after");
  });

  // By design, and not part of this fix: a change made through a confirmation (delete) is saved first and shown after, so a refused one
  // leaves nothing waiting. The confirmation dialog reports it ("… Nothing was changed.", AppController.runBusy); the save status has
  // nothing unsaved to show and reads "saved". Pinned here as it is.
  test("a source delete the server refuses after duplicating is not applied: the result is not ok, the row stays, nothing else is sent; the status reads saved because nothing waits (existing behaviour of confirmed changes)", async () => {
    const w = await world(); const copy = await w.dup(), copied = await stored(copy.id); await w.sent();
    w.onSource(); const k2 = w.id("K2"); w.net.faults.push({ kind: "busy", match: RECORD_DELETE });
    const out = await w.m.applyAfterSave(() => w.m.remove([k2])); await w.settle();
    strict.equal(out.ok, false, "the dialog is told it failed"); strict.equal(out.code, "RATE_LIMITED");
    same(await w.sent(), [`DELETE /records/${k2} (busy)`], "one request, for that record"); same(shown(w.m, w.src.id), w.before, "the row is still shown"); same(await stored(w.src.id), w.before, "and still stored"); same(await stored(copy.id), copied);
    same([w.m.saveState, w.m.failure], ["saved", null], "nothing was applied, so nothing waits for Retry");
    strict.equal(await w.del("K2"), true, "the person confirms again"); same(await w.sent(), [`DELETE /records/${k2}`]); same(await stored(w.src.id), without(w.before, "K2")); same(await stored(copy.id), copied);
  });

  test("the copy's records are stored but unanswered: unconfirmed, Retry never sends them again; the source still saves normally", async () => {
    const w = await world(); const copy = await w.dup({ kind: "unanswered", match: RECORDS_BATCH });
    strict.equal(w.m.saveState, "error"); strict.equal(w.m.failure?.unconfirmed, true, "never called 'not saved'"); strict.equal((await stored(copy.id)).length, 3); await w.sent();
    strict.equal(await w.m.retryFailedSave(), true); same(await w.sent(), [], "nothing is sent again");
    strict.equal((await stored(copy.id)).length, 3, "no doubled records"); same(await stored(w.src.id), w.before); same(shown(w.m, w.src.id), w.before);
    w.onSource(); const k1 = w.id("K1"), k2 = w.id("K2"); await w.edit("K1", "changed"); strict.equal(await w.del("K2"), true);
    same(await w.sent(), [`PATCH /records/${k1}`, `DELETE /records/${k2}`]); same(await stored(w.src.id), withNotes(without(w.before, "K2"), "K1", "changed")); strict.equal((await stored(copy.id)).length, 3);
  });

  for (const kind of ["busy", "unanswered"]) test(`the copy's records are sent in parts and the second part is ${kind}: Retry never doubles the first part nor touches the source`, async () => {
    const w = await world({ batchLimit: 2 }); const copy = await w.dup({ kind, match: RECORD_CREATE });
    same(await w.sent(), [`POST /workspaces/${ws}/boards`, `POST /boards/${copy.id}/records/batch`, `POST /boards/${copy.id}/records (${kind})`]);
    strict.equal(w.m.saveState, "error"); strict.ok(w.m.failure); const first = await stored(copy.id); strict.equal(first.length, kind === "busy" ? 2 : 3);
    strict.equal(await w.m.retryFailedSave(), true); same(await w.sent(), kind === "busy" ? [`POST /boards/${copy.id}/records`] : [], "only what is known to be missing");
    const after = await stored(copy.id); strict.equal(after.length, 3, "three records, none twice"); for (const x of first) strict.ok(after.includes(x), "the part stored first keeps its IDs");
    same(await stored(w.src.id), w.before); same(shown(w.m, w.src.id), w.before);
    w.onSource(); const k1 = w.id("K1"), k2 = w.id("K2"); await w.edit("K1", "changed"); strict.equal(await w.del("K2"), true);
    same(await w.sent(), [`PATCH /records/${k1}`, `DELETE /records/${k2}`]); same(await stored(w.src.id), withNotes(without(w.before, "K2"), "K1", "changed")); same(await stored(copy.id), after);
  });

  test("the second part is refused and the person edits the source instead of Retry: the edit is saved, the copy is completed once", async () => {
    const w = await world({ batchLimit: 2 }); const copy = await w.dup({ kind: "busy", match: RECORD_CREATE }); await w.sent();
    w.onSource(); const k1 = w.id("K1"); await w.edit("K1", "changed");
    same((await w.sent()).sort(), [`PATCH /records/${k1}`, `POST /boards/${copy.id}/records`].sort()); same([w.m.saveState, w.m.failure], ["saved", null]);
    same(await stored(w.src.id), withNotes(w.before, "K1", "changed")); strict.equal((await stored(copy.id)).length, 3);
    strict.equal(await w.m.retryFailedSave(), true); same(await w.sent(), []); strict.equal((await stored(copy.id)).length, 3); await w.everywhere("after");
  });

  test("the board create itself gets no answer (PE-1): never created twice, its records never sent; the source saves normally", async () => {
    const w = await world(); await w.dup({ kind: "unanswered", match: BOARD_CREATE });
    same(await w.sent(), [`POST /workspaces/${ws}/boards (unanswered)`]); strict.equal(w.m.saveState, "error"); strict.equal(w.m.failure?.unconfirmed, true); strict.equal(w.m.storage.unconfirmed?.kind, "board");
    strict.equal(await w.m.retryFailedSave(), true); same(await w.sent(), [], "no second board, no records");
    strict.ok(await w.serverCopy(), "one copy board on the server (never two: serverCopy)"); same(await stored(w.src.id), w.before); same(shown(w.m, w.src.id), w.before);
    w.onSource(); const k1 = w.id("K1"), k2 = w.id("K2"); await w.edit("K1", "changed"); strict.equal(await w.del("K2"), true);
    same(await w.sent(), [`PATCH /records/${k1}`, `DELETE /records/${k2}`]); same(await stored(w.src.id), withNotes(without(w.before, "K2"), "K1", "changed"));
  });

  test("a source edit the server refuses after duplicating is never called saved: it waits for Retry, which sends that record once", async () => {
    const w = await world(); const copy = await w.dup(), copied = await stored(copy.id); await w.sent();
    w.onSource(); const k1 = w.id("K1"); w.net.faults.push({ kind: "busy", match: RECORD_PATCH }); await w.edit("K1", "typed");
    same(await w.sent(), [`PATCH /records/${k1} (busy)`]); strict.equal(w.m.saveState, "error"); same(w.m.failure?.cells?.map((c) => [String(c.recordId), c.field]), [[String(k1), "notes"]], "the typed cell is what waits");
    same(await stored(w.src.id), w.before);
    strict.equal(await w.m.retryFailedSave(), true); same(await w.sent(), [`PATCH /records/${k1}`]); same([w.m.saveState, w.m.failure], ["saved", null]);
    same(await stored(w.src.id), withNotes(w.before, "K1", "typed")); same(await stored(copy.id), copied); await w.everywhere("after Retry");
  });
});

describe("Duplicate board: an interrupted move between the source and its copy keeps the 8206ee8 protections", () => {
  const CASES = [["delete", RECORD_DELETE, "unanswered", 0, 1], ["delete", RECORD_DELETE, "lost", 1, 1], ["copy", RECORD_CREATE, "unanswered", 1, 1], ["copy", RECORD_CREATE, "lost", 1, 0]];
  for (const [phase, match, kind, here, there] of CASES) test(`the ${phase} is ${kind}: nothing of the move is sent again by Retry, and the record is never on neither board`, async () => {
    const w = await world(); const copy = await w.dup(), copied = await stored(copy.id);
    w.onSource(); await w.edit("K1", "moved"); const k1 = w.id("K1"); await w.sent();
    w.net.faults.push({ kind, match }); strict.equal(w.m.moveRecordToBoard(k1, copy.id), true); await w.settle();
    strict.equal(w.m.saveState, "error"); strict.equal(w.m.failure?.unconfirmed, true, "the outcome is unknown: never 'not saved', never 'saved'"); await w.sent();
    const moved = async () => [(await stored(w.src.id)).filter((x) => x.startsWith("K1:moved@")).length, (await stored(copy.id)).filter((x) => x.startsWith("K1:moved@")).length];
    same(await moved(), [here, there]);
    for (let i = 0; i < 3; i += 1) { await w.m.retryFailedSave(); same(await w.sent(), [], `Retry ${i + 1} sends nothing`); same(await moved(), [here, there], "and nothing changes on the server"); }
    strict.ok(here + there >= 1, "the record exists");
    same((await stored(w.src.id)).filter((x) => !x.startsWith("K1:")), without(w.before, "K1"), "the source's other records are untouched");
    same((await stored(copy.id)).filter((x) => !x.startsWith("K1:moved@")), copied, "the copy's own records are untouched");
    const listed = w.browser.events.flatMap((e) => (e.type === "jarc-rollback" ? e.detail.keptEdits || [] : e.type === "jarc-kept-edits" ? e.detail.entries : []));
    strict.ok(listed.length >= 1, "the move is listed for Review");
  });
});

describe("Duplicate board: saved views", () => {
  const views = async (id) => (await call("GET", `/boards/${id}`)).body.board.savedViews.map((v) => `${v.name}@${v.id}`);
  test("the copy's views are its own; the source's views keep their IDs through later changes on either board and through Undo", async () => {
    const w = await world({ views: ["Mine", "Other"] });
    const inTab = (id) => w.m.workspaces.flatMap((x) => x.boards).find((b) => String(b.id) === String(id)).savedViews.map((v) => `${v.name}@${v.id}`);
    const before = await views(w.src.id); strict.equal(before.length, 2);
    const copy = await w.dup(), copied = await views(copy.id); await w.sent();
    same(copied.map((x) => x.split("@")[0]), ["Mine", "Other"]); for (const x of copied) strict.ok(!before.includes(x), "the copy's views have IDs of their own");
    same(inTab(w.src.id), before, "the tab keeps the source's view IDs"); same(inTab(copy.id), copied);
    w.onSource(); w.m.renameBoard(w.src.id, `${w.name} renamed`); same(await w.sent(), [`PATCH /boards/${w.src.id}`]); same(await views(w.src.id), before, "a later change of the source never makes its views again");
    await w.edit("K1", "changed"); same(await w.sent(), [`PATCH /records/${w.id("K1")}`], "a record edit sends no board change"); same(await views(w.src.id), before); same(await views(copy.id), copied);
    w.m.board.savedViews = w.m.board.savedViews.filter((v) => v.name !== "Mine"); w.m.save({ op: "updateViews", boardId: w.m.board.id });
    same(await w.sent(), [`PATCH /boards/${w.src.id}`], "removing a view from the source changes only the source"); same(await views(w.src.id), before.filter((x) => !x.startsWith("Mine@"))); same(await views(copy.id), copied, "the copy keeps both views");
  });

  test("Undo of the duplication leaves the source's views as they are", async () => {
    const w = await world({ views: ["Mine", "Other"] }); const before = await views(w.src.id); const copy = await w.dup(); await w.sent();
    strict.equal(w.m.undo(), "Board duplication undone"); const sent = await w.sent(); same(sent, [`DELETE /boards/${copy.id}`]); same(await views(w.src.id), before); same(await stored(w.src.id), w.before);
  });

  test("a source board without records: its views are not made again by the next save", async () => {
    const w = await world({ views: ["Mine"], records: [] }); const before = await views(w.src.id);
    const copy = await w.dup(), copied = await views(copy.id); same(await w.sent(), [`POST /workspaces/${ws}/boards`]);
    w.onSource(); w.m.renameBoard(w.src.id, `${w.name} renamed`); same(await w.sent(), [`PATCH /boards/${w.src.id}`]);
    same(await views(w.src.id), before); same(await views(copy.id), copied);
  });
});
