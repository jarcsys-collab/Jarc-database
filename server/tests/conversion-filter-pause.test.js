// Review 34 M1: filters and sorts on a column that is being converted. While the conversion runs, the column holds old- and
// new-type cells side by side, so a comparison on it would drift batch by batch. Its conditions are PAUSED (each matches
// every record) and sorts by it are left out (the next level, then _id), on the server (list, count, cursor pages) and in
// the browser model alike, so the results stay the same from the lock to the publish. Without a lock nothing changes.
// In-memory fake MongoDB through the development API; the lock and the half-converted cells are written by hand (as the
// engine does). Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { startMongoApp, api } = require("./helpers");
const { loadBrowser } = require("./support/browser-model");

const COLUMNS = [
  { key: "serial", label: "Item", type: "text", required: true },
  { key: "qty", label: "Qty", type: "text" },
  { key: "team", label: "Team", type: "text" }
];
const q = (v) => encodeURIComponent(JSON.stringify(v));

describe("filters and sorts on a converting column: paused, consistent while it runs (server)", () => {
  let app, ws, b;
  const call = (method, path, body) => api(app.url, method, `/api/v1${path}`, body);
  const boards = () => app.db.collection("boards");
  async function rows(filter, orderBy) {
    const out = []; let cursor = "";
    do {
      const r = await call("GET", `/boards/${b.id}/records?limit=3&filter=${q(filter)}${orderBy ? `&orderBy=${q(orderBy)}` : ""}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      out.push(...r.body.items.map((x) => x.values.serial)); cursor = r.body.nextCursor || "";
    } while (cursor);
    return out;
  }
  const count = async (filter) => (await call("GET", `/boards/${b.id}/records/count?filter=${q(filter)}`)).body.total;
  const QTY_5 = { op: "and", rules: [{ key: "qty", cmp: "equalsText", values: ["5"] }] };
  const QTY_5_AND_RED = { op: "and", rules: [{ key: "qty", cmp: "equalsText", values: ["5"] }, { key: "team", cmp: "in", values: ["Red"] }] };
  const BY_QTY = [{ key: "qty", dir: "desc" }, { key: "serial", dir: "asc" }];

  before(async () => {
    app = await startMongoApp();
    ws = (await call("POST", "/workspaces", { name: "Pause" })).body.workspace;
    b = (await call("POST", `/workspaces/${ws.id}/boards`, { name: "Pause board", columns: COLUMNS })).body.board;
    const records = Array.from({ length: 8 }, (_, i) => ({ values: { serial: `S${i}`, qty: String(i % 3 === 0 ? 5 : i + 10), team: i % 2 ? "Red" : "Blue" } }));
    assert.equal((await call("POST", `/boards/${b.id}/records/batch`, { records })).status, 201);
  });
  after(async () => { await app.close(); });

  test("no lock: the filter and the sort apply as always", async () => {
    assert.deepEqual((await rows(QTY_5)).sort(), ["S0", "S3", "S6"]);
    assert.equal(await count(QTY_5_AND_RED), 1);
    assert.notDeepEqual(await rows({ op: "and", rules: [{ key: "team", cmp: "in", values: ["Red", "Blue"] }] }, BY_QTY), ["S0", "S1", "S2", "S3", "S4", "S5", "S6", "S7"], "qty decides the order");
  });

  test("locked and half converted: qty conditions match every record, other conditions still apply, qty sorts are left out; same answer at every step", async () => {
    await boards().updateOne({ _id: new ObjectId(b.id) }, { $set: { "columnMeta.qty.lock": { jobId: new ObjectId(), kind: "convert", since: new Date(), to: "number", writes: 0 } }, $inc: { version: 1 } });
    const snapshot = async () => ({ list: await rows(QTY_5), both: await rows(QTY_5_AND_RED), count: await count(QTY_5), countBoth: await count(QTY_5_AND_RED), sorted: await rows({ op: "and", rules: [{ key: "team", cmp: "in", values: ["Red", "Blue"] }] }, BY_QTY) });
    const first = await snapshot();
    assert.equal(first.count, 8, "the paused condition matches every record");
    assert.equal(first.countBoth, 4, "the Team condition still applies");
    assert.deepEqual(first.sorted, ["S0", "S1", "S2", "S3", "S4", "S5", "S6", "S7"], "qty left out of the sort: the next level (serial) decides");
    // The engine converts batch by batch: text "5" → number 5, record by record. The answers never change meanwhile.
    const all = await app.db.collection("records").find({ boardId: new ObjectId(b.id) }).sort({ _id: 1 }).toArray();
    for (const r of all) {
      await app.db.collection("records").updateOne({ _id: r._id }, { $set: { "values.qty": Number(r.values.qty) }, $inc: { version: 1 } });
      assert.deepEqual(await snapshot(), first, `unchanged after converting ${r.values.serial}`);
    }
    // Published: the lock is gone, the column is a Number now: the filter applies again, by the new type.
    await boards().updateOne({ _id: new ObjectId(b.id) }, { $unset: { "columnMeta.qty.lock": "" }, $set: { "columns.1.type": "number", "columnMeta.qty.rev": 1 } });
    assert.equal(await count({ op: "and", rules: [{ key: "qty", cmp: "eq", values: ["5"] }] }), 3);
  });
});

test("browser model: the same pause for a converting column (filter rule true, sorts by it left out)", () => {
  const { window } = loadBrowser();
  const proto = window.BoardModel.prototype;
  const board = { columns: COLUMNS.map((c) => ({ ...c })), columnState: { qty: { converting: true } } };
  const model = Object.create(proto);
  Object.defineProperty(model, "board", { value: board });
  model.viewOrderBy = [{ key: "qty", dir: "desc" }, { key: "serial", dir: "asc" }];
  assert.equal(model.isConvertingColumn("qty"), true);
  assert.equal(model.matchesFilterRule({ qty: 7 }, { key: "qty", cmp: "equalsText", values: ["5"] }), true, "paused: matches");
  assert.equal(model.matchesFilterRule({ team: "Blue" }, { key: "team", cmp: "in", values: ["Red"] }), false, "another column still filters");
  assert.deepEqual(model.liveOrderBy.map((s) => s.key), ["serial"]);
  board.columnState = null;
  assert.equal(model.matchesFilterRule({ qty: 7 }, { key: "qty", cmp: "equalsText", values: ["5"] }), false, "no conversion: the rule applies");
  assert.deepEqual(model.liveOrderBy.map((s) => s.key), ["qty", "serial"]);
});
