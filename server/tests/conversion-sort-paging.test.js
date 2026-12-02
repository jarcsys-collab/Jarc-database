// Review 34 P5 (R5 blocker): paging a view sorted by a column while that column's conversion takes its lock (the sort by it is
// paused) and later publishes (it applies again). A cursor from the other side of the change used to get 400 "cursor is not
// valid"; now the same request answers 200 with `restarted: true` and the FIRST page of the order in use, and paging on from
// there gives every record exactly once in one consistent order. Another order asked for with an old cursor, or a damaged
// cursor, still gets 400. The browser model starts its server view again on `restarted` (never an error). In-memory fake
// MongoDB through the development API; lock and publish written by hand as the engine does. Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { startMongoApp, api } = require("./helpers");
const { loadBrowser } = require("./support/browser-model");

const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "qty", label: "Qty", type: "text" }];
const q = (v) => encodeURIComponent(JSON.stringify(v));
const BY_QTY = [{ key: "qty", dir: "desc" }, { key: "serial", dir: "asc" }];
const ALL = { op: "and", rules: [{ key: "serial", cmp: "notEmpty" }] };

describe("paging a view sorted by a converting column, across the lock and the publish", () => {
  let app, b;
  const call = (method, path, body) => api(app.url, method, `/api/v1${path}`, body);
  const boards = () => app.db.collection("boards");
  const page = (cursor, orderBy = BY_QTY) => call("GET", `/boards/${b.id}/records?limit=3&filter=${q(ALL)}&orderBy=${q(orderBy)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
  // Pages on from `first` (a response) to the end: the serials in order.
  async function rest(first) { const out = first.body.items.map((x) => x.values.serial); let c = first.body.nextCursor; while (c) { const r = await page(c); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.restarted, undefined, "no restart while the order stays"); out.push(...r.body.items.map((x) => x.values.serial)); c = r.body.nextCursor; } return out; }

  before(async () => {
    app = await startMongoApp();
    const ws = (await call("POST", "/workspaces", { name: "Paging" })).body.workspace;
    b = (await call("POST", `/workspaces/${ws.id}/boards`, { name: "Paging board", columns: COLUMNS })).body.board;
    const records = Array.from({ length: 8 }, (_, i) => ({ values: { serial: `S${i}`, qty: String(10 + ((i * 3) % 8)) } }));
    assert.equal((await call("POST", `/boards/${b.id}/records/batch`, { records })).status, 201);
  });
  after(async () => { await app.close(); });

  test("lock between pages → 200 restarted with page 1 of the paused order, then every record once; publish between pages → the same back to the column order", async () => {
    const byQty = await rest(await page(null));
    assert.equal(byQty.length, 8);
    const p1 = await page(null);
    assert.equal(p1.status, 200);
    // The conversion takes its lock: the sort by qty is paused.
    await boards().updateOne({ _id: new ObjectId(b.id) }, { $set: { "columnMeta.qty.lock": { jobId: new ObjectId(), kind: "convert", since: new Date(), to: "number", writes: 0 } }, $inc: { version: 1 } });
    const across = await page(p1.body.nextCursor);
    assert.equal(across.status, 200, JSON.stringify(across.body));
    assert.equal(across.body.restarted, true);
    const paused = await rest(across);
    assert.deepEqual(paused, ["S0", "S1", "S2", "S3", "S4", "S5", "S6", "S7"], "page 1 again, in the paused order (serial), each record once");
    // Mid-conversion cells change type; the paused paging never notices.
    for (const r of await app.db.collection("records").find({ boardId: new ObjectId(b.id) }).toArray()) await app.db.collection("records").updateOne({ _id: r._id }, { $set: { "values.qty": Number(r.values.qty) } });
    const pausedPage1 = await page(null);
    // The conversion publishes: the column is a Number and the sort by it applies again.
    await boards().updateOne({ _id: new ObjectId(b.id) }, { $unset: { "columnMeta.qty.lock": "" }, $set: { "columns.1.type": "number", "columnMeta.qty.rev": 1 }, $inc: { version: 1 } });
    const back = await page(pausedPage1.body.nextCursor);
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal(back.body.restarted, true);
    const after = await rest(back);
    assert.deepEqual(after, byQty, "page 1 again, in the column order, the same order as before the conversion (numbers now)");
  });

  test("still a 400: an old cursor sent with ANOTHER order, and a damaged cursor", async () => {
    const p1 = await page(null);
    const other = await page(p1.body.nextCursor, [{ key: "serial", dir: "desc" }]);
    assert.equal(other.status, 400);
    assert.equal((await page("not-a-cursor")).status, 400);
  });
});

test("browser model: a page answered `restarted` starts the server view again (count + first page), never an error", async () => {
  const { window } = loadBrowser();
  const proto = window.BoardModel.prototype;
  const calls = [];
  const model = Object.create(proto);
  Object.defineProperty(model, "board", { value: { id: "b1" } });
  const view = { key: "k", query: { orderBy: BY_QTY }, flat: true, token: 1, perGroup: new Map([["\u0000flat", { cursor: "c1", done: false, loading: false, count: 3 }]]), order: new Map(), error: false };
  Object.assign(model, { serverView: view, serverViewToken: 1, storage: { loadFiltered: async () => ({ records: [], ids: [], nextCursor: null, restarted: true }) }, statusChanged() {}, startServerView: (...a) => calls.push(a), addServerPage: () => calls.push("added") });
  assert.equal(await model.loadServerPage(null), false);
  assert.deepEqual(calls, [["b1", "k", view.query, true]], "the view starts again; the restarted page isn't appended to the old order");
  assert.equal(view.error, false);
});
