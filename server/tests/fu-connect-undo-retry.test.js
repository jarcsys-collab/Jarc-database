// Undo after linking a record, when a save fails and the person presses Retry (Connect on).
//
// A row may have no property for a Connect column: a record imported in this tab (imports leave the cell out), or a record created
// before the column was added. The adapter never sends a missing cell, so when Undo went back to such a row and that state was the
// one Retry sent, the links stayed on the server while the screen showed none until a reload.
//
// Real browser model, storage queue and resource adapter over the real resource API on fake MongoDB. Synthetic data only; the
// failures are injected at fetch:
//   refused     the write never reaches the server; the app's own 503 comes back (a confirmed failure);
//   busy        the same with a 429 (a new record refused with a 5xx is never sent again by Retry, so this one is used there);
//   unreachable the write never reaches the server; the request fails (outcome unknown to the browser);
//   unanswered  the server stores the write, but its answer is lost (outcome unknown to the browser).
// Checked each time: the links on screen, the links stored on the server, and what a newly opened tab shows.
const { test, describe, before, after } = require("node:test");
const strict = require("node:assert/strict");
const { startMongoApp, api } = require("./helpers");
const { loadBrowser } = require("./support/browser-model");

const plain = (x) => JSON.parse(JSON.stringify(x));
const same = (actual, expected, message) => strict.deepEqual(plain(actual), plain(expected), message);
const until = async (check, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await new Promise((r) => setTimeout(r, 10)); } return false; };
const FAULTS = ["refused", "unreachable"]; // the write was not stored

let on, ws, B, ana, ben;
const call = (method, p, body) => api(on.url, method, `/api/v1${p}`, body);
const recordsOf = async (boardId) => (await call("GET", `/boards/${boardId}/records?limit=200`)).body.items;
const connect = () => ({ key: "client", label: "Clients", type: "connect", multiple: true, link: { boardId: B.id } });
const PLAIN = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "note", label: "Note", type: "text" }];
const newBoard = async (columns) => { const r = await call("POST", `/workspaces/${ws}/boards`, { name: `Undo retry ${Math.random()}`, columns }); strict.equal(r.status, 201, JSON.stringify(r.body)); return r.body.board; };

// hide: the Connect column is restricted for this person, as the server answers it (no cell; named in restrictedColumns).
const withoutLinks = async (res) => {
  const body = await res.json(), strip = (r) => { if (r?.values) delete r.values.client; };
  strip(body.record); (body.items || []).forEach(strip);
  if (body.items) body.restrictedColumns = ["client"];
  return new Response(JSON.stringify(body), { status: res.status, headers: { "Content-Type": "application/json" } });
};
async function openTab(boardId, { hide = false } = {}) {
  const net = { fault: null, faults: 0, writes: [], hide };
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || "GET", path = new URL(String(url)).pathname, fault = method === "GET" ? null : net.fault;
    if (method !== "GET") net.writes.push({ method, path, body: init.body ? JSON.parse(String(init.body)) : null, fault });
    if (!fault) { const res = await fetch(url, init); return net.hide && res.ok && /\/records(\/|$)/.test(path) ? withoutLinks(res) : res; }
    net.fault = null; net.faults += 1; // one write only
    if (fault === "busy") return new Response(JSON.stringify({ error: { code: "RATE_LIMITED", message: "synthetic" } }), { status: 429, headers: { "Content-Type": "application/json" } });
    if (fault === "refused") return new Response(JSON.stringify({ error: { code: "SERVICE_UNAVAILABLE", message: "synthetic" } }), { status: 503, headers: { "Content-Type": "application/json" } });
    if (fault === "unanswered") await (await fetch(url, init)).text();
    throw new TypeError("synthetic network failure");
  };
  const browser = loadBrowser(), m = browser.newResourceModel({ baseUrl: `${on.url}/api/v1`, fetchImpl });
  await m.init(); await m.loadFeatures();
  m.openBoard(boardId, ws);
  strict.ok(await until(() => !["loading", "none"].includes(m.boardLoadState(boardId).state)), "board loaded");
  const settle = async () => { for (let last = null; last !== m.lastSave;) { last = m.lastSave; await last; await m.storage.queue; } };
  await settle();
  return { m, net, settle, rollbacks: () => browser.events.filter((e) => e.type === "jarc-rollback").length };
}
// One board with one record, "Imp", whose row has no Connect cell.
async function world(kind) {
  let boardId;
  if (kind === "imported") boardId = (await newBoard([...PLAIN, connect()])).id;
  else { // the record is older than the Connect column
    const board = await newBoard(PLAIN); boardId = board.id;
    strict.equal((await call("POST", `/boards/${boardId}/records`, { values: { serial: "Imp", note: "n" } })).status, 201);
    const added = await call("PATCH", `/boards/${boardId}`, { expectedVersion: (await call("GET", `/boards/${boardId}`)).body.board.version, columns: [...board.columns, connect()] });
    strict.equal(added.status, 200, JSON.stringify(added.body));
  }
  const t = await openTab(boardId), { m } = t;
  if (kind === "imported") { m.importRows([{ Item: "Imp", Note: "n" }], { serial: "Item", note: "Note" }); await t.settle(); }
  const row = () => m.rows.find((r) => r.serial === "Imp");
  strict.equal(Object.hasOwn(row(), "client"), false, "the row starts without a Connect cell");
  const server = async () => { const v = (await recordsOf(boardId)).find((r) => r.values.serial === "Imp").values; return { links: v.client ?? [], note: v.note }; };
  const screen = () => ({ links: m.valueList(row().client), note: row().note });
  const both = async (expected, label) => { await t.settle(); same({ screen: screen(), server: await server() }, { screen: expected, server: expected }, label); };
  return { ...t, boardId, both, screen, server, row,
    link: (ids) => m.updateCell(row().id, "client", ids), note: (text) => m.updateCell(row().id, "note", text),
    form: (values) => m.upsert({ ...row(), ...values }),
    reopened: async (expected) => { const n = await openTab(boardId), r = n.m.rows.find((x) => x.serial === "Imp"); same({ links: n.m.valueList(r.client), note: r.note }, expected, "a newly opened tab"); } };
}

before(async () => {
  on = await startMongoApp();
  ws = (await call("POST", "/workspaces", { name: "Undo retry" })).body.workspace.id;
  B = (await call("POST", `/workspaces/${ws}/boards`, { name: "Clients", columns: [{ key: "serial", label: "Name", type: "text", required: true }] })).body.board;
  [ana, ben] = await Promise.all(["Ana Reyes", "Ben Cruz"].map(async (serial) => (await call("POST", `/boards/${B.id}/records`, { values: { serial } })).body.record.id));
});
after(async () => { await on?.close?.(); });

for (const kind of ["imported", "older than the column"]) describe(`Connect on, a record ${kind}`, () => {
  for (const fault of FAULTS) {
    test(`edit, link, two Undos at once, the first save ${fault}, Retry`, async () => {
      const w = await world(kind), ids = [ana, ben];
      w.note("edited"); await w.both({ links: [], note: "edited" }, "edited");
      w.link(ids); await w.both({ links: ids, note: "edited" }, "linked");
      w.net.fault = fault; w.net.writes.length = 0;
      w.m.undo(); w.m.undo(); await w.settle();
      strict.equal(w.net.faults, 1); strict.equal(w.net.writes.length, 1, "the second Undo's save was cancelled, not sent");
      strict.equal(w.rollbacks(), 1); strict.ok(w.m.failure, "Retry is offered");
      same(w.screen(), { links: ids, note: "edited" }, "after the failure the last saved values are shown");
      strict.equal(await w.m.retryFailedSave(), true, "Retry saved");
      await w.both({ links: [], note: "n" }, "after Retry");
      await w.reopened({ links: [], note: "n" });
    });
    test(`link, Undo, its save ${fault}, Retry`, async () => {
      const w = await world(kind);
      w.link([ana]); await w.both({ links: [ana], note: "n" }, "linked");
      w.net.fault = fault; w.m.undo(); await w.settle();
      strict.equal(w.net.faults, 1);
      strict.equal(await w.m.retryFailedSave(), true);
      await w.both({ links: [], note: "n" }, "after Retry");
    });
    test(`link and Undo at once, the link's save ${fault}, Retry`, async () => {
      const w = await world(kind);
      w.net.fault = fault; w.link([ana]); w.m.undo(); await w.settle();
      strict.equal(w.net.faults, 1);
      strict.equal(await w.m.retryFailedSave(), true);
      await w.both({ links: [], note: "n" }, "after Retry");
      await w.reopened({ links: [], note: "n" });
    });
  }
  test("an edit refused, then link and Retry before the link is saved", async () => {
    const w = await world(kind);
    w.net.fault = "refused"; w.note("edited"); await w.settle(); strict.ok(w.m.failure);
    w.link([ana]); strict.equal(await w.m.retryFailedSave(), true);
    await w.both({ links: [ana], note: "n" }, "the newer link is kept; the refused edit isn't sent over it (it goes to the kept list)");
    await w.reopened({ links: [ana], note: "n" });
  });
  test("links set through the record form, then Undo (no failure)", async () => {
    const w = await world(kind);
    w.form({ client: [ana] }); await w.both({ links: [ana], note: "n" }, "form saved");
    w.m.undo(); await w.both({ links: [], note: "n" }, "undone");
    w.m.redo(); await w.both({ links: [ana], note: "n" }, "redone");
    w.m.undo(); await w.both({ links: [], note: "n" }, "undone again");
  });
  test("edit, link, two Undos, two Redos, two Undos (no failure)", async () => {
    const w = await world(kind);
    w.note("edited"); w.link([ana]); await w.both({ links: [ana], note: "edited" }, "linked");
    w.m.undo(); w.m.undo(); await w.both({ links: [], note: "n" }, "undone");
    w.m.redo(); w.m.redo(); await w.both({ links: [ana], note: "edited" }, "redone");
    w.m.undo(); w.m.undo(); await w.both({ links: [], note: "n" }, "undone again");
  });
});

describe("Connect on, the record got a new ID since the undo step was taken, and a later save was refused", () => {
  test("link, delete, Undo (created again), an edit refused, Undo", async () => {
    const w = await world("older than the column");
    w.link([ana]); await w.settle(); w.m.remove([w.row().id]); await w.settle();
    w.m.undo(); await w.both({ links: [ana], note: "n" }, "created again");
    w.net.fault = "refused"; w.note("x"); await w.settle(); w.m.discardFailedSave();
    strict.equal(w.m.undo(), "Clients change undone"); await w.both({ links: [], note: "n" }, "undone");
  });
  test("link, then delete and Undo twice (two new IDs), an edit refused, Undo", async () => {
    const w = await world("older than the column");
    w.link([ana]); await w.settle();
    for (let n = 0; n < 2; n += 1) { w.m.remove([w.row().id]); await w.settle(); w.m.undo(); await w.settle(); }
    await w.both({ links: [ana], note: "n" }, "created again");
    w.net.fault = "refused"; w.note("x"); await w.settle();
    w.m.undo(); await w.both({ links: [], note: "n" }, "undone");
  });
  test("import and link at once, the import refused, Retry, an edit refused, Undo", async () => {
    const boardId = (await newBoard([...PLAIN, connect()])).id, t = await openTab(boardId), row = () => t.m.rows.find((r) => r.serial === "Imp");
    t.net.fault = "busy"; t.m.importRows([{ Item: "Imp", Note: "n" }], { serial: "Item", note: "Note" }); t.m.updateCell(row().id, "client", [ana]); await t.settle();
    strict.equal(await t.m.retryFailedSave(), true); await t.settle();
    const stored = async () => (await recordsOf(boardId))[0].values.client ?? [];
    same([t.m.valueList(row().client), await stored()], [[ana], [ana]], "saved");
    t.net.fault = "refused"; t.m.updateCell(row().id, "note", "x"); await t.settle();
    strict.equal(t.m.undo(), "Clients change undone"); await t.settle();
    same([t.m.valueList(row().client), await stored()], [[], []], "undone");
  });
});

describe("Connect on, the server stored the write but its answer was lost", () => {
  // Retry sends the same versions again: the server refuses them and its copy is shown (the app's normal conflict handling).
  test("edit, link, two Undos at once, the first stored without an answer, Retry: screen and server agree", async () => {
    const w = await world("imported");
    w.note("edited"); w.link([ana]); await w.both({ links: [ana], note: "edited" }, "linked");
    w.net.fault = "unanswered"; w.m.undo(); w.m.undo(); await w.settle();
    strict.equal(w.net.faults, 1);
    strict.equal(await w.m.retryFailedSave(), false, "a conflict: the server's copy is shown");
    await w.both({ links: [], note: "edited" }, "after Retry");
  });
  // Not about the missing cell: nothing differs from what this browser last read, so Retry sends nothing, for a text cell as well.
  // The server's copy arrives with the next read of the board (a live update), as ResourceApiAdapter.recheck reads it.
  for (const [what, change, stored] of [["link", (w) => w.link([ana]), () => ({ links: [ana], note: "n" })], ["text edit", (w) => w.note("edited"), () => ({ links: [], note: "edited" })]]) test(`${what} and Undo at once, the ${what} stored without an answer, Retry, live update: screen and server agree`, async () => {
    const w = await world("imported");
    w.net.fault = "unanswered"; change(w); w.m.undo(); await w.settle();
    strict.equal(await w.m.retryFailedSave(), true); await w.settle();
    same(await w.server(), stored(), "the server keeps the stored change");
    const read = await w.m.storage.adapter.recheck({ boardId: w.boardId }); w.m.applyRemote(read.reconcile);
    await w.both(stored(), "after the live update");
  });
});

describe("Connect on, what Undo must not change", () => {
  test("other records' links are neither cleared nor sent by an Undo and its Retry", async () => {
    const w = await world("imported");
    strict.equal((await call("POST", `/boards/${w.boardId}/records`, { values: { serial: "Other", note: "o", client: [ben] } })).status, 201);
    const t = await openTab(w.boardId), row = (s) => t.m.rows.find((r) => r.serial === s);
    t.m.updateCell(row("Imp").id, "note", "edited"); t.m.updateCell(row("Imp").id, "client", [ana]); await t.settle();
    t.net.fault = "refused"; t.net.writes.length = 0; t.m.undo(); t.m.undo(); await t.settle();
    strict.equal(await t.m.retryFailedSave(), true); await t.settle();
    const stored = Object.fromEntries((await recordsOf(w.boardId)).map((r) => [r.values.serial, r.values.client ?? []]));
    same(stored, { Imp: [], Other: [ben] });
    strict.ok(t.net.writes.every((x) => x.method === "PATCH" && x.path === `/api/v1/records/${t.m.serverId(row("Imp").id)}`), JSON.stringify(t.net.writes));
  });
  test("links of a column this person couldn't see, shown again after their Undo, are not cleared by Redo", async () => {
    const boardId = (await newBoard([...PLAIN, connect()])).id;
    strict.equal((await call("POST", `/boards/${boardId}/records`, { values: { serial: "Imp", note: "n", client: [ben] } })).status, 201);
    const t = await openTab(boardId, { hide: true }), row = () => t.m.rows.find((r) => r.serial === "Imp");
    const stored = async () => (await recordsOf(boardId))[0].values;
    strict.equal(Object.hasOwn(row(), "client"), false, "restricted: no cell");
    t.m.updateCell(row().id, "note", "edited"); await t.settle();
    t.net.hide = false; // access is given back: the next answer brings the links
    t.m.undo(); await t.settle(); same(t.m.valueList(row().client), [ben], "the links arrived");
    await t.m.storage.related(boardId, [row().id]); // drawing the cell asks again: the column is no longer named as restricted
    t.m.redo(); await t.settle();
    same({ note: (await stored()).note, links: (await stored()).client }, { note: "edited", links: [ben] }, "the server keeps them");
    strict.ok(t.net.writes.every((w) => !Object.hasOwn(w.body.values || {}, "client")), "nothing was sent for the column");
  });
  test("the same, when the undo steps come back with a refused save: not cleared by Undo", async () => {
    const boardId = (await newBoard([...PLAIN, connect()])).id;
    strict.equal((await call("POST", `/boards/${boardId}/records`, { values: { serial: "Imp", note: "n", client: [ben] } })).status, 201);
    const t = await openTab(boardId, { hide: true }), row = () => t.m.rows.find((r) => r.serial === "Imp"), note = async (text) => { t.m.updateCell(row().id, "note", text); await t.settle(); };
    await note("one"); t.net.hide = false; await note("two");
    await t.m.storage.related(boardId, [row().id]);
    t.net.fault = "refused"; await note("three");
    t.m.undo(); await t.settle(); t.m.undo(); await t.settle();
    same((await recordsOf(boardId))[0].values.client, [ben], "the server keeps them");
    strict.ok(t.net.writes.every((w) => !Object.hasOwn(w.body.values || {}, "client")), "nothing was sent for the column");
  });
  test("access to the linked board lost after linking: undoing later edits sends nothing for the column, also once access is back", async () => {
    for (const back of [false, true]) {
      const w = await world("older than the column");
      w.link([ana]); await w.settle();
      w.net.hide = true; w.note("one"); await w.settle(); await w.m.storage.related(w.boardId, [w.row().id]); w.note("two"); await w.settle();
      strict.equal(Object.hasOwn(w.row(), "client"), false, "the cell is gone from the screen");
      w.net.writes.length = 0; w.net.hide = !back;
      w.m.undo(); await w.settle();
      same(await w.server(), { links: [ana], note: "one" }, `the later edit is undone, the link stays (access back: ${back})`);
      same(Object.keys(w.net.writes[0].body.values), ["note"]); strict.equal(w.rollbacks(), 0);
    }
  });
  test("undoing an unrelated edit of a record without a Connect cell sends nothing for that cell", async () => {
    const w = await world("older than the column");
    w.note("edited"); await w.settle(); w.net.writes.length = 0;
    w.m.undo(); await w.both({ links: [], note: "n" }, "undone");
    strict.equal(w.net.writes.length, 1); same(Object.keys(w.net.writes[0].body.values), ["note"]);
    strict.equal(Object.hasOwn(w.row(), "client"), false);
  });
});
