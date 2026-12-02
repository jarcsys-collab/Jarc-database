// G4 release R4 — the column conversion write guard, on its own (no engine yet). A lock is set on the board document by hand
// (as the engine will), then every record write path is exercised through the development API on the in-memory fake
// MongoDB: refused writes (409 COLUMN_CONVERTING naming the column), allowed ones, new records without the converting
// column (O10, defaults noted on the job, never dropped), the per-column write counter (O9), schema and board operations,
// and the read side (session columnState, token API state). Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { startMongoApp, api } = require("./helpers");
const guard = require("../src/conversion/write-guard");
const validate = require("../src/validation/resources");

const COLUMNS = [
  { key: "serial", label: "Item", type: "text", required: true },
  { key: "note", label: "Note", type: "text" },
  { key: "kind", label: "Kind", type: "dropdown", options: ["a", "b", "c"], defaultValue: "a" },
  { key: "qty", label: "Qty", type: "text" },
  { key: "stage", label: "Stage", type: "status", options: ["New", "Done"] }
];

describe("write guard (R4) on every record write path", () => {
  let app, ws;
  const call = (method, path, body) => api(app.url, method, `/api/v1${path}`, body);
  const boards = () => app.db.collection("boards");
  const meta = async (id) => (await boards().findOne({ _id: new ObjectId(id) })).columnMeta || {};
  async function newBoard(n = 3) {
    const b = (await call("POST", `/workspaces/${ws.id}/boards`, { name: "Guard board", columns: COLUMNS })).body.board;
    if (n) assert.equal((await call("POST", `/boards/${b.id}/records/batch`, { records: Array.from({ length: n }, (_, i) => ({ values: { serial: `Synthetic ${i}`, qty: String(i), kind: "b" } })) })).status, 201);
    return b;
  }
  // What the engine (R5) does at start: a job document and the lock, written by hand here.
  async function lock(b, key, to = "number") {
    const jobId = new ObjectId();
    await app.db.collection(guard.CONVERSION_JOBS).insertOne({ _id: jobId, boardId: new ObjectId(b.id), columnKey: key, active: true, state: "applying", pendingDefaults: [] });
    await boards().updateOne({ _id: new ObjectId(b.id) }, { $set: { [`columnMeta.${key}.lock`]: { jobId, kind: "convert", since: new Date(), to, writes: 0 } }, $inc: { version: 1 } });
    return jobId;
  }
  const records = async (b) => app.db.collection("records").find({ boardId: new ObjectId(b.id) }).sort({ _id: 1 }).toArray();

  before(async () => { app = await startMongoApp(); ws = (await call("POST", "/workspaces", { name: "Guard" })).body.workspace; });
  after(async () => { await app.close(); });

  test("reviewer probe: a locked column's DEFAULT no longer blocks unrelated creates (validation leaves it out)", () => {
    const board = { columns: [{ key: "serial", label: "Item", type: "text", required: true }, { key: "kind", label: "Kind", type: "dropdown", options: ["a", "b"], defaultValue: "a" }], groups: [{ id: "grp_aaaaaa", name: "G" }], columnMeta: { kind: { lock: { jobId: new ObjectId(), to: "number" } } } };
    const prepared = guard.prepareNewRecords(board, [{ serial: "New item" }]);
    const input = validate.recordCreate({ values: prepared.valueSets[0] }, board, { skipDefaults: prepared.skipDefaults });
    assert.deepEqual(input.values, { serial: "New item" }, "no default for the converting column");
    assert.equal(prepared.deferred.length, 1, "its default is noted, not dropped");
    // Without a lock nothing changes: the default is filled as always.
    assert.deepEqual(validate.recordCreate({ values: { serial: "x" } }, { ...board, columnMeta: undefined }).values, { serial: "x", kind: "a" });
  });

  test("cell edits: the converting column → 409 naming it and its new type; other columns proceed", async () => {
    const b = await newBoard();
    await lock(b, "qty", "number");
    const [r] = await records(b);
    let res = await call("PATCH", `/records/${r._id}`, { expectedVersion: r.version, values: { qty: "7" } });
    assert.equal(res.status, 409); assert.equal(res.body.error.code, "COLUMN_CONVERTING");
    assert.equal(res.body.error.message, "Qty is being converted to Number; try again when it finishes.");
    res = await call("PATCH", `/records/${r._id}`, { expectedVersion: r.version, values: { note: "ok" } });
    assert.equal(res.status, 200);
    res = await call("PATCH", `/records/${r._id}`, { expectedVersion: r.version + 1, archived: true });
    assert.equal(res.status, 200, "archive / group moves don't touch column data");
    const items = (await records(b)).map((x) => ({ id: String(x._id), expectedVersion: x.version, values: { qty: "1" } }));
    res = await call("PATCH", `/boards/${b.id}/records`, { items });
    assert.equal(res.status, 409, "batch edits naming it"); assert.equal(res.body.error.code, "COLUMN_CONVERTING");
    const after = await records(b);
    assert.deepEqual(after.map((x) => x.values.qty), ["0", "1", "2"], "nothing written");
  });

  test("O10: new records without the converting column are created (single, batch, quick create); explicit values → 409", async () => {
    const b = await newBoard(0);
    const jobId = await lock(b, "stage", "dropdown");
    let res = await call("POST", `/boards/${b.id}/records`, { values: { serial: "Quick" } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.record.values.stage, undefined, "no cell (status without a default)");
    res = await call("POST", `/boards/${b.id}/records`, { values: { serial: "Browser row", stage: "", note: "n" } });
    assert.equal(res.status, 201, "an empty value is left out");
    res = await call("POST", `/boards/${b.id}/records/batch`, { records: [{ values: { serial: "B1" } }, { values: { serial: "B2", stage: "" } }] });
    assert.equal(res.status, 201);
    res = await call("POST", `/boards/${b.id}/records`, { values: { serial: "Explicit", stage: "Done" } });
    assert.equal(res.status, 409); assert.equal(res.body.error.message, "Stage is being converted to Dropdown; try again when it finishes.");
    res = await call("POST", `/boards/${b.id}/records/batch`, { records: [{ values: { serial: "B3" } }, { values: { serial: "B4", stage: "New" } }] });
    assert.equal(res.status, 409, "one explicit value refuses the batch (nothing written)");
    const rows = await records(b);
    assert.equal(rows.length, 4);
    assert.ok(rows.every((x) => !("stage" in x.values)));
    assert.deepEqual((await app.db.collection(guard.CONVERSION_JOBS).findOne({ _id: jobId })).pendingDefaults, [], "no default: nothing noted");
  });

  test("O10: a converting column WITH a default: the record is created without it and noted on the job (never dropped)", async () => {
    const b = await newBoard(0);
    const jobId = await lock(b, "kind", "dropdown_multiple");
    const one = await call("POST", `/boards/${b.id}/records`, { values: { serial: "With default" } });
    assert.equal(one.status, 201);
    const many = await call("POST", `/boards/${b.id}/records/batch`, { records: [{ values: { serial: "D1" } }, { values: { serial: "D2", kind: "" } }] });
    assert.equal(many.status, 201);
    const job = await app.db.collection(guard.CONVERSION_JOBS).findOne({ _id: jobId });
    assert.deepEqual(job.pendingDefaults.map(String).sort(), [one.body.record.id, ...many.body.items.map((r) => r.id)].sort());
    assert.ok((await records(b)).every((x) => !("kind" in x.values)));
    // The job is publishing / finished: such a create is refused (the browser reloads), never written without its note.
    await app.db.collection(guard.CONVERSION_JOBS).updateOne({ _id: jobId }, { $set: { state: "publishing" } });
    const late = await call("POST", `/boards/${b.id}/records`, { values: { serial: "Late" } });
    assert.equal(late.status, 409); assert.equal(late.body.error.code, "CONFLICT");
    assert.equal((await records(b)).length, 3, "the refused create left nothing");
  });

  test("O10: a REQUIRED converting column without a default can't get a value now → 409 naming it", async () => {
    const b = (await call("POST", `/workspaces/${ws.id}/boards`, { name: "Required", columns: [COLUMNS[0], { key: "code", label: "Code", type: "text", required: true, defaultValue: "" }] })).body.board;
    await lock(b, "code", "number");
    const res = await call("POST", `/boards/${b.id}/records`, { values: { serial: "x" } });
    assert.equal(res.status, 409); assert.match(res.body.error.message, /^Code is being converted to Number; new records need a value for it/);
  });

  test("O9: the per-column write counter counts only the columns a write changes, and never while locked", async () => {
    const b = await newBoard(2);
    const m0 = await meta(b.id);
    assert.equal(m0.qty.writes, 1, "the batch create gave qty a value"); assert.equal(m0.kind.writes, 1); assert.equal(m0.note, undefined, "empty values aren't counted");
    const [r] = await records(b);
    assert.equal((await call("PATCH", `/records/${r._id}`, { expectedVersion: r.version, values: { note: "x" } })).status, 200);
    let m = await meta(b.id);
    assert.equal(m.note.writes, 1); assert.equal(m.qty.writes, 1, "other columns untouched");
    assert.equal((await call("PATCH", `/records/${r._id}`, { expectedVersion: r.version + 1, pinned: true })).status, 200);
    assert.equal((await meta(b.id)).note.writes, 1, "a pin is not a column write");
    await lock(b, "qty");
    assert.equal((await call("PATCH", `/records/${r._id}`, { expectedVersion: r.version + 2, values: { qty: "9", note: "y" } })).status, 409);
    m = await meta(b.id);
    assert.equal(m.qty.writes, 1); assert.equal(m.note.writes, 1, "a refused write counts nothing (one transaction)");
    const fresh = (await call("GET", `/boards/${b.id}`)).body.board;
    assert.equal(JSON.stringify(fresh).includes("writes"), false, "the counter is never served");
  });

  test("O9 (performance): only cells a write REALLY changes, in columns that can ever be converted, move the counter", async () => {
    const b = await newBoard(3);
    const m0 = await meta(b.id);
    assert.equal(m0.serial, undefined, "the Item column can never be converted: never counted");
    let [r, r2] = await records(b);
    const patch = async (rec, body) => { const res = await call("PATCH", `/records/${rec._id}`, { expectedVersion: rec.version, ...body }); assert.equal(res.status, 200, JSON.stringify(res.body)); rec.version = res.body.record.version; return res; };
    await patch(r, { values: { serial: "Renamed" } });
    assert.equal((await meta(b.id)).serial, undefined, "an Item rename needs no board update");
    await patch(r, { values: { kind: r.values.kind } });
    assert.equal((await meta(b.id)).kind.writes, m0.kind.writes, "the same value again changes nothing: not counted");
    await patch(r, { values: { kind: r.values.kind === "a" ? "b" : "a", serial: "Again" } });
    assert.equal((await meta(b.id)).kind.writes, m0.kind.writes + 1, "a real change is counted once");
    assert.equal(r2.values.note, "", "creates store the empty default");
    await patch(r2, { values: { note: "" } });
    assert.equal((await meta(b.id)).note?.writes ?? 0, m0.note?.writes ?? 0, "\"\" → \"\" is no change");
    await patch(r2, { values: { note: "now set" } });
    assert.equal((await meta(b.id)).note.writes, (m0.note?.writes ?? 0) + 1);
    // Batch: only the records whose cell changes count; identical values don't.
    [r, r2] = await records(b);
    const batch = await call("PATCH", `/boards/${b.id}/records`, { items: [{ id: String(r._id), expectedVersion: r.version, values: { qty: r.values.qty } }, { id: String(r2._id), expectedVersion: r2.version, values: { qty: "77" } }] });
    assert.equal(batch.status, 200, JSON.stringify(batch.body));
    assert.equal((await meta(b.id)).qty.writes, m0.qty.writes + 1, "one counter increment for the batch (one changed cell)");
    // The lock is still enforced for every named key (assertValuesWritable before the write), changed or not.
    await lock(b, "kind");
    [r] = await records(b);
    assert.equal((await call("PATCH", `/records/${r._id}`, { expectedVersion: r.version, values: { kind: r.values.kind } })).status, 409);
    assert.equal((await call("PATCH", `/records/${r._id}`, { expectedVersion: r.version, values: { serial: "Still editable" } })).status, 200, "the Item column is never locked");
    assert.deepEqual(guard.countedKeys({ columns: [{ key: "serial", type: "text" }, { key: "g", type: "group" }, { key: "f", type: "files" }, { key: "c", type: "connect" }, { key: "m", type: "mirror" }, { key: "t", type: "text" }] }, ["serial", "g", "f", "c", "m", "t", "unknown"]), ["t", "unknown"]);
  });

  test("per-board write queue (performance only): at most N of one board's counted transactions at once, other boards in parallel, a slow one never blocks past maxWait, errors release it", async () => {
    const pause = (ms) => new Promise((r) => setTimeout(r, ms));
    assert.equal(guard.QUEUE_CONCURRENCY, 1); assert.ok(guard.QUEUE_MAX_WAIT_MS < guard.FENCE_MS, "inside the write fence");
    const log = [];
    let inFlight = 0, maxInFlight = 0;
    const job = (board, name, ms, { fail = false, concurrency } = {}) => guard.onBoardQueue(board, async () => { inFlight += board === "A" || board === "D" ? 1 : 0; maxInFlight = Math.max(maxInFlight, inFlight); log.push(`+${name}`); await pause(ms); log.push(`-${name}`); inFlight -= board === "A" || board === "D" ? 1 : 0; if (fail) throw new Error(name); return name; }, concurrency ? { concurrency } : {});
    const results = await Promise.allSettled([job("A", "a1", 30, { fail: true, concurrency: 1 }), job("A", "a2", 10, { concurrency: 1 }), job("B", "b1", 5, { concurrency: 1 }), job("A", "a3", 1, { concurrency: 1 })]);
    assert.deepEqual(results.map((r) => r.status), ["rejected", "fulfilled", "fulfilled", "fulfilled"]);
    assert.deepEqual(log.filter((x) => x.includes("a")), ["+a1", "-a1", "+a2", "-a2", "+a3", "-a3"], "concurrency 1: one after another, also after an error");
    assert.ok(log.indexOf("+b1") < log.indexOf("-a1"), "another board doesn't wait");
    maxInFlight = 0;
    await Promise.all(Array.from({ length: 6 }, (_, i) => job("D", `d${i}`, 15, { concurrency: 2 })));
    assert.equal(maxInFlight, 2, "concurrency 2: two of one board's transactions at once, never more");
    maxInFlight = 0;
    await Promise.all(Array.from({ length: 4 }, (_, i) => job("D", `e${i}`, 10)));
    assert.equal(maxInFlight, 1, "default: one at a time");
    const slow = guard.onBoardQueue("C", () => pause(300), { concurrency: 1 });
    const t0 = Date.now();
    await guard.onBoardQueue("C", async () => {}, { maxWaitMs: 50, concurrency: 1 });
    assert.ok(Date.now() - t0 < 250, "waits at most maxWaitMs, then runs anyway (MongoDB still decides)");
    await slow;
  });

  test("schema and board operations: frozen type fields, duplicate, delete column, options, delete / move board", async () => {
    const b = await newBoard(2);
    await lock(b, "kind", "dropdown_multiple");
    const cur = (await call("GET", `/boards/${b.id}`)).body.board;
    const relabel = cur.columns.map((c) => (c.key === "kind" ? { ...c, label: "Kind (renamed)" } : c));
    assert.equal((await call("PATCH", `/boards/${b.id}`, { expectedVersion: cur.version, columns: relabel })).status, 200, "label stays editable");
    const cur2 = (await call("GET", `/boards/${b.id}`)).body.board;
    const retype = cur2.columns.map((c) => (c.key === "kind" ? { ...c, options: ["a"] } : c));
    let res = await call("PATCH", `/boards/${b.id}`, { expectedVersion: cur2.version, columns: retype });
    assert.equal(res.status, 409); assert.equal(res.body.error.code, "COLUMN_CONVERTING");
    res = await call("POST", `/boards/${b.id}/columns`, { expectedVersion: cur2.version, column: { key: "kind_copy", label: "Copy", type: "dropdown", options: ["a", "b", "c"] }, copyFrom: "kind" });
    assert.equal(res.status, 409, "duplicating a converting column (reviewer finding 5)"); assert.equal(res.body.error.code, "COLUMN_CONVERTING");
    res = await call("DELETE", `/boards/${b.id}/columns/kind?expectedVersion=${cur2.version}`);
    assert.equal(res.status, 409);
    res = await call("DELETE", `/boards/${b.id}?expectedVersion=${cur2.version}`);
    assert.equal(res.status, 409); assert.equal(res.body.error.code, "BOARD_BUSY");
    const ws2 = (await call("POST", "/workspaces", { name: "Other" })).body.workspace;
    res = await call("POST", `/boards/${b.id}/move`, { expectedVersion: cur2.version, workspaceId: ws2.id });
    assert.equal(res.status, 409); assert.equal(res.body.error.code, "BOARD_BUSY");
    res = await call("POST", `/boards/${b.id}/columns`, { expectedVersion: cur2.version, column: { key: "note_copy", label: "Note copy", type: "text" }, copyFrom: "note" });
    assert.equal(res.status, 201, "duplicating another column still works");
  });

  test("read side: columnState on the session API (no values, no counter); additive only", async () => {
    const b = await newBoard(1);
    assert.equal((await call("GET", `/boards/${b.id}`)).body.board.columnState, undefined, "no lock: no field");
    const jobId = await lock(b, "qty", "number");
    const state = (await call("GET", `/boards/${b.id}`)).body.board.columnState;
    assert.equal(state.qty.converting, true); assert.equal(state.qty.conversionId, String(jobId)); assert.equal(state.qty.to, "number");
    assert.equal(state.kind, undefined, "a counter alone is not served");
  });
});
