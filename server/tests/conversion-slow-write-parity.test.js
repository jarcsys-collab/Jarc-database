// Review 34 I1 (G4 release blocker): ordinary record writes must behave exactly like 197f2d9 when nothing is converting,
// however long the server takes between reading the board and committing (queue waits, Atlas latency, event-loop stalls).
// The old 5 s time fence refused them with 409. Now the employee paths carry no time fence; a conversion is still caught by
// the O9 counter update in the same transaction, which is conditional on (a) no lock and (b) the column definition
// generation (columnMeta.<key>.rev) the write was validated against. Genuine conflicts (stale versions) stay 409.
// In-memory fake MongoDB through the development API; the slow window is simulated inside the write path (checkPeople runs
// after the board read and before the transaction). Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { startMongoApp, api } = require("./helpers");
const guard = require("../src/conversion/write-guard");

const COLUMNS = [
  { key: "serial", label: "Item", type: "text", required: true },
  { key: "note", label: "Note", type: "text" },
  { key: "qty", label: "Qty", type: "text" }
];
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const OVER_FENCE = guard.FENCE_MS + 500; // longer than the removed 5 s limit

describe("ordinary writes after more than 5 s (no conversion): accepted exactly as 197f2d9", () => {
  let app, ws, svc, orig, during = null;
  const call = (method, path, body) => api(app.url, method, `/api/v1${path}`, body);
  const boards = () => app.db.collection("boards");
  const records = async (b) => app.db.collection("records").find({ boardId: new ObjectId(b.id) }).sort({ _id: 1 }).toArray();
  async function newBoard(n = 4) {
    const b = (await call("POST", `/workspaces/${ws.id}/boards`, { name: "Parity board", columns: COLUMNS })).body.board;
    assert.equal((await call("POST", `/boards/${b.id}/records/batch`, { records: Array.from({ length: n }, (_, i) => ({ values: { serial: `Synthetic ${i}`, note: "n", qty: String(i) } })) })).status, 201);
    return b;
  }
  // Every write path calls checkPeople after reading the board and before its transaction: `during` runs there.
  const slow = (fn) => { during = fn; };

  before(async () => {
    app = await startMongoApp();
    ws = (await call("POST", "/workspaces", { name: "Parity" })).body.workspace;
    svc = app.dataLayer.services.records; orig = svc.checkPeople.bind(svc);
    svc.checkPeople = async (...args) => { if (during) await during(); return orig(...args); };
  });
  after(async () => { svc.checkPeople = orig; await app.close(); });

  test("single edit, batch edit, create and batch create, each taking > 5 s between the board read and the commit → saved", async () => {
    const b = await newBoard();
    const [r0, r1] = await records(b);
    slow(() => pause(OVER_FENCE));
    const t0 = Date.now();
    const [single, batch, create, many] = await Promise.all([
      call("PATCH", `/records/${r0._id}`, { expectedVersion: r0.version, values: { note: "slow single", qty: "10" } }),
      call("PATCH", `/boards/${b.id}/records`, { items: [{ id: String(r1._id), expectedVersion: r1.version, values: { qty: "11" } }] }),
      call("POST", `/boards/${b.id}/records`, { values: { serial: "Synthetic slow", qty: "12" } }),
      call("POST", `/boards/${b.id}/records/batch`, { records: [{ values: { serial: "Synthetic slow A", qty: "13" } }, { values: { serial: "Synthetic slow B" } }] })
    ]);
    slow(null);
    assert.ok(Date.now() - t0 >= guard.FENCE_MS, "the window really exceeded the old limit");
    assert.deepEqual([single.status, batch.status, create.status, many.status], [200, 200, 201, 201], JSON.stringify([single.body, batch.body, create.body, many.body]).slice(0, 600));
    assert.equal(single.body.record.version, r0.version + 1);
    const stored = new Map((await records(b)).map((r) => [r.values.serial, r]));
    assert.equal(stored.get("Synthetic 0").values.note, "slow single");
    assert.equal(stored.get("Synthetic 1").values.qty, "11");
    assert.ok(stored.has("Synthetic slow") && stored.has("Synthetic slow A") && stored.has("Synthetic slow B"));
    // The O9 counters moved (the guard still counts) and nothing is locked.
    const meta = (await boards().findOne({ _id: new ObjectId(b.id) })).columnMeta;
    assert.ok(meta.qty.writes >= 4 && !meta.qty.lock);
  });

  test("after a queue wait: a stalled holder keeps the board's queue for 6 s; a slow edit waits its turn (3 s), then saves", async () => {
    const b = await newBoard(2);
    const [r] = await records(b);
    const holder = guard.onBoardQueue(b.id, () => pause(6000), { source: "record" });
    slow(() => pause(3000));
    const t0 = Date.now();
    const res = await call("PATCH", `/records/${r._id}`, { expectedVersion: r.version, values: { qty: "after the queue" } });
    slow(null);
    assert.ok(Date.now() - t0 >= guard.FENCE_MS, "board read → commit took longer than the old limit");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await records(b))[0].values.qty, "after the queue");
    await holder;
  });

  test("genuine conflicts are still refused, slow or not: a stale single edit and a stale batch item → 409 CONFLICT, nothing written", async () => {
    const b = await newBoard(2);
    const [r0, r1] = await records(b);
    assert.equal((await call("PATCH", `/records/${r0._id}`, { expectedVersion: r0.version, values: { note: "first" } })).status, 200);
    assert.equal((await call("PATCH", `/records/${r1._id}`, { expectedVersion: r1.version, values: { qty: "first" } })).status, 200);
    slow(() => pause(OVER_FENCE));
    const [single, batch] = await Promise.all([
      call("PATCH", `/records/${r0._id}`, { expectedVersion: r0.version, values: { qty: "stale" } }),
      call("PATCH", `/boards/${b.id}/records`, { items: [{ id: String(r1._id), expectedVersion: r1.version, values: { note: "stale" } }] })
    ]);
    slow(null);
    assert.deepEqual([single.status, single.body.error.code], [409, "CONFLICT"]);
    assert.match(single.body.error.message, /changed by someone else/, "a real stale version: the message is right");
    assert.deepEqual([batch.status, batch.body.error.code], [409, "CONFLICT"]);
    const [s0, s1] = await records(b);
    assert.deepEqual([s0.values.qty, s1.values.note], ["0", "n"], "nothing written");
  });

  test("O9 without the fence: a lock set while a write is in flight refuses it (409 COLUMN_CONVERTING), other columns still save", async () => {
    const b = await newBoard(3);
    const [r0, r1, r2] = await records(b);
    const jobId = new ObjectId();
    slow(async () => {
      await boards().updateOne({ _id: new ObjectId(b.id), "columnMeta.qty.lock": { $exists: false } }, { $set: { "columnMeta.qty.lock": { jobId, kind: "convert", since: new Date(), to: "number", writes: 0 } }, $inc: { version: 1 } });
      await pause(OVER_FENCE);
    });
    const [onLocked, onOther, create] = await Promise.all([
      call("PATCH", `/records/${r0._id}`, { expectedVersion: r0.version, values: { qty: "5" } }),
      call("PATCH", `/records/${r1._id}`, { expectedVersion: r1.version, values: { note: "fine" } }),
      call("POST", `/boards/${b.id}/records`, { values: { serial: "Synthetic racing", qty: "9" } })
    ]);
    slow(null);
    assert.deepEqual([onLocked.status, onLocked.body.error.code], [409, "COLUMN_CONVERTING"]);
    assert.equal(onOther.status, 200, "an edit of another column during the conversion is not refused");
    assert.deepEqual([create.status, create.body.error.code], [409, "COLUMN_CONVERTING"]);
    const after = await records(b);
    assert.equal(after[0].values.qty, "0", "nothing written to the locked column");
    assert.equal(after.length, 3, "the refused create wrote nothing");
    assert.equal(after[2].version, r2.version);
    await boards().updateOne({ _id: new ObjectId(b.id) }, { $unset: { "columnMeta.qty.lock": "" } });
  });

  test("O9 without the fence: a conversion PUBLISHED while a write is in flight (rev moved) refuses it with a clear 409; other columns save", async () => {
    const b = await newBoard(2);
    const [r0, r1] = await records(b);
    slow(async () => {
      // What the engine's publish does to the board document: a new definition generation (and the counter moves).
      await boards().updateOne({ _id: new ObjectId(b.id) }, { $set: { "columnMeta.qty.rev": 1, "columnMeta.qty.typeChangedAt": new Date() }, $inc: { version: 1, "columnMeta.qty.writes": 1 } });
      await pause(200);
    });
    const [onPublished, onOther] = await Promise.all([
      call("PATCH", `/records/${r0._id}`, { expectedVersion: r0.version, values: { qty: "old-type value" } }),
      call("PATCH", `/records/${r1._id}`, { expectedVersion: r1.version, values: { note: "fine" } })
    ]);
    slow(null);
    assert.deepEqual([onPublished.status, onPublished.body.error.code], [409, "CONFLICT"]);
    assert.equal(onPublished.body.error.message, "Qty changed type while saving. Reload and try again.");
    assert.equal(onOther.status, 200);
    assert.equal((await records(b))[0].values.qty, "0");
    // A write validated against the new generation saves.
    const fresh = (await records(b))[0];
    assert.equal((await call("PATCH", `/records/${fresh._id}`, { expectedVersion: fresh.version, values: { qty: "new" } })).status, 200);
  });
});
