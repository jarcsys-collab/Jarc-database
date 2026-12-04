// Connect deletion cleanup × G4 column conversion (doc 25 §19.5 G4 rows; 18-G4 spec §1–§2). Local test MongoDB only
// (127.0.0.1:27027; throwaway databases; skipped when not running; never server/.env).
// G-4 (Connect on R4, connect-on-r4): the R4 write guard (src/conversion/write-guard.js: per-column lock, write counter, fence,
// per-board queue) is merged; the cleanup runs through its gate (RecordLinkService gate = boardGate) and connectOnlyUpdate. The
// former `todo` tests are real; the R5 engine is stood in for by locks written by hand (as conversion-guard.test.js does).
// Rules proven / prepared here:
//   - Connect is never convertible, so a Connect key is never locked; cleanup pulls name only Connect keys → a lock on another
//     column of the same board never refuses a cleanup (no 409 COLUMN_CONVERTING), and the column's write counter is untouched.
//   - Board / column deletes refused by R4 while converting (409 BOARD_BUSY / COLUMN_CONVERTING) happen BEFORE a job is inserted.
//   - Lock ordering: a cleanup batch takes one board queue at a time (ascending board _id), never nested → no deadlock with the
//     engine (which only ever holds its own board).
//   - No lost update: a publish rewrite and a pull on the same record conflict and retry; both changes survive.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path");
const W = require("./support/connect-cleanup-world");
const { RecordLinkService } = require("../src/relations/record-links");
const { createDataLayer } = require("../src/data-layer");
const { MemoryFileStore } = require("../src/files/file-store");
const SILENT = { error() {}, warn() {}, info() {}, log() {} };

const { boards, rec, cellOf, rowsTo, seedInbound, ACTOR, hex, requireMethod, CLEANUPS, sleep } = W;
const GUARD = path.join(W.SRC, "conversion", "write-guard.js");
const requireGuard = () => { if (!fs.existsSync(GUARD)) throw new Error("R4 write guard (src/conversion/write-guard.js) is not on this branch yet"); return require(GUARD); };
const LOCK = (to = "number") => ({ jobId: "000000000000000000000abc", kind: "convert", since: new Date(), to, writes: 0 });

describe("Connect deletion cleanup × G4 conversions", { concurrency: false }, async () => {
  test("Connect and Mirror columns are never convertible (so a Connect key is never locked by a conversion)", () => {
    const text = W.readSrc("services/board-schema-service.js");
    W.assertHas(text, /\["connect", "mirror"\]\.includes\(type\) \|\| \["connect", "mirror"\]\.includes\(column\.type\)/);
  });

  // Connect-only record writes need no lock check, counter or fence (Connect is never convertible): R4's door for them is
  // connectOnlyUpdate (write-guard.js), which refuses anything but Connect cells, version and updatedAt.
  test("cleanup writes through R4's helper for Connect-only updates, never a raw records write", () => {
    requireGuard();
    const text = fs.readFileSync(path.join(W.SRC, "relations", "link-cleanup.js"), "utf8");
    W.assertHas(text, /require\(["']\.\.\/conversion\/write-guard["']\)/);
    W.assertHas(text, /connectOnlyUpdate\(\{ \$unset:/);
    W.assertLacks(text, /collection\(["']records["']\)\.(updateOne|updateMany)\(/, "no raw record writes in the cleanup module");
    const links = fs.readFileSync(path.join(W.SRC, "relations", "record-links.js"), "utf8");
    W.assertHas(links, /connectOnlyUpdate\(/, "pullRows");
  });

  const world = await W.openWorld({ prefix: "cg" });
  if (!world) { test("local test instance not running: SKIPPED, nothing proven here", { skip: true }, () => {}); return; }
  before(() => world.connect());
  after(() => world.close());

  test("the cascade's record writes name ONLY Connect keys and version — never a convertible column, never board.columnMeta", async () => {
    const { db, connection } = await world.fresh();
    const { host, target } = boards();
    host.columnMeta = { serial: { lock: LOCK(), writes: 7 } }; // a conversion running on another column of the source board
    const t = rec(target), h = rec(host, { client: [] });
    await db.collection("boards").insertMany([host, target]);
    await db.collection("records").insertMany([t, h]);
    const links = new RecordLinkService({ db, connection });
    await links.setLinks(host, h._id, "client", [hex(t._id)], 1);
    const updates = [];
    const real = links.records.updateOne.bind(links.records);
    links.records.updateOne = (filter, update, ...rest) => { updates.push(update); return real(filter, update, ...rest); };
    // D4 (C3.1-1): the cascade groups its pulls into one bulkWrite; every update in it is checked the same way.
    const realBulk = links.records.bulkWrite.bind(links.records);
    links.records.bulkWrite = (ops, ...rest) => { for (const op of ops) if (op.updateOne) updates.push(op.updateOne.update); return realBulk(ops, ...rest); };
    await links.deleteRecord(target._id, t._id);
    assert.ok(updates.length >= 1);
    for (const u of updates) {
      const keys = Object.values(u).flatMap((part) => Object.keys(part));
      assert.ok(keys.every((k) => k === "version" || k === "updatedAt" || k === "values.client"), `only Connect keys: ${keys}`);
    }
    const b = await db.collection("boards").findOne({ _id: host._id });
    assert.equal(b.columnMeta.serial.writes, 7, "the converting column's write counter is untouched (Connect isn't a counted column)");
    assert.deepEqual(await cellOf(db, h._id), []);
  });

  test("no deadlock, no lost update: a simulated publish rewrite of a converting column ∥ the in-transaction cascade on the same records", async () => {
    const { db, connection } = await world.fresh();
    const { host, target } = boards();
    const t = rec(target);
    await db.collection("records").insertOne(t);
    const links = new RecordLinkService({ db, connection });
    const hosts = await seedInbound(db, links, host, t, 60);
    // R5 publish shape: per record, compare-and-set on version, rewrite the converted column; on a mismatch re-read and redo.
    const publish = async () => {
      for (const h of hosts) for (;;) {
        const d = await db.collection("records").findOne({ _id: h._id });
        const r = await connection.withTransaction((session) => db.collection("records").updateOne({ _id: h._id, version: d.version }, { $set: { "values.serial": `#${d.values.serial}` }, $inc: { version: 1 } }, { session }));
        if (r.matchedCount === 1) break;
      }
    };
    const timeout = (ms) => new Promise((_, reject) => setTimeout(() => reject(new Error("deadlock suspected")), ms).unref());
    await Promise.race([Promise.all([publish(), (async () => { await sleep(5); return links.deleteRecord(target._id, t._id); })()]), timeout(30000)]);
    const docs = await db.collection("records").find({ boardId: host._id }).toArray();
    for (const d of docs) {
      assert.equal(d.values.serial, "#x", "the conversion's rewrite survived (applied exactly once)");
      assert.deepEqual(d.values.client, [], "the pull survived");
      assert.equal(d.version, 3);
    }
    assert.equal(await rowsTo(db, t._id), 0);
  });

  test("a cleanup job batch on a source board with a LOCKED column proceeds (no COLUMN_CONVERTING) and leaves the lock's counter alone", async () => {
    const guard = requireGuard();
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target } = boards();
    host.columnMeta = { serial: { lock: LOCK(), writes: 3 } };
    const t = rec(target);
    await db.collection("boards").insertMany([host, target]);
    await db.collection("records").insertOne(t);
    const links = new RecordLinkService({ db, connection, gate: guard.boardGate, limits: { immediate: 2, batch: 2, pauseMS: 0 } });
    await seedInbound(db, links, host, t, 5);
    await links.deleteRecord(target._id, t._id, { actor: ACTOR });
    await requireMethod(links, "runCleanups")({ until: "idle" });
    assert.equal(await rowsTo(db, t._id), 0);
    assert.equal((await db.collection("boards").findOne({ _id: host._id })).columnMeta.serial.writes, 3);
    assert.equal((await db.collection(CLEANUPS).findOne({})).lastError, null, "never refused by the guard");
  });

  test("board delete while a conversion runs on it → refused (BOARD_BUSY) BEFORE any cleanup job is inserted", async () => {
    const guard = requireGuard();
    const text = W.readSrc("services/board-service.js");
    const refusal = text.indexOf("assertBoardUnlocked(board"), hook = text.indexOf("recordLinks.onBoardDeleted(");
    assert.ok(refusal >= 0 && hook > refusal, "BoardService.delete: R4 check before RecordLinkService.onBoardDeleted");
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target } = boards();
    target.columnMeta = { serial: { lock: LOCK(), writes: 0 } };
    const t = rec(target);
    await db.collection("boards").insertMany([host, target]);
    await db.collection("records").insertOne(t);
    const dl = createDataLayer({ connection, logger: SILENT, fileStore: new MemoryFileStore(), environment: "test" });
    const links = new RecordLinkService({ db, connection, gate: guard.boardGate });
    dl.attachRecordLinks(links);
    await seedInbound(db, links, host, t, 2);
    await assert.rejects(dl.services.boards.delete(target._id, target.version, ACTOR), (e) => e.code === "BOARD_BUSY");
    assert.equal(await db.collection(CLEANUPS).countDocuments({}), 0, "jobs exist only for committed deletes");
    assert.ok(await db.collection("boards").findOne({ _id: target._id }), "the board is kept");
    assert.equal(await rowsTo(db, t._id), 2, "its inbound links are untouched");
  });

  // R4 freezes only the converting column itself (assertColumnsWritable in BoardSchemaService.column, called from build): a
  // Connect column is never locked, so deleting it while ANOTHER column converts goes ahead (its rows / job as usual); deleting
  // the converting column is refused 409 COLUMN_CONVERTING in build, which runs before afterWrite (the cleanup hook).
  test("column delete under a running conversion: the converting column is refused before any hook; a Connect column still deletes", async () => {
    const guard = requireGuard();
    const text = W.readSrc("services/board-schema-service.js");
    const build = text.slice(text.indexOf("async change("), text.indexOf("async change(") + 4000);
    assert.ok(build.indexOf("await build(board, records)") >= 0 && build.indexOf("await build(board, records)") < build.indexOf("if (afterWrite) await afterWrite("), "build (R4 refusal) before afterWrite (cleanup hook)");
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target } = boards();
    host.columns.push({ key: "amount", type: "number", label: "Amount" });
    host.columnMeta = { amount: { lock: LOCK("text"), writes: 0 } };
    const t = rec(target);
    await db.collection("boards").insertMany([host, target]);
    await db.collection("records").insertOne(t);
    const dl = createDataLayer({ connection, logger: SILENT, fileStore: new MemoryFileStore(), environment: "test" });
    const links = new RecordLinkService({ db, connection, gate: guard.boardGate });
    dl.attachRecordLinks(links);
    await seedInbound(db, links, host, t, 2);
    await assert.rejects(dl.services.schema.deleteColumn(host._id, "amount", { expectedVersion: String(host.version) }, ACTOR), (e) => e.code === "COLUMN_CONVERTING");
    assert.equal(await db.collection(CLEANUPS).countDocuments({}), 0);
    assert.ok((await db.collection("boards").findOne({ _id: host._id })).columns.some((c) => c.key === "amount"), "kept");
    await dl.services.schema.deleteColumn(host._id, "client", { expectedVersion: String(host.version) }, ACTOR);
    assert.equal(await rowsTo(db, t._id), 0, "the Connect column's rows went with it (immediate) or its job removed them");
    const after = await db.collection("boards").findOne({ _id: host._id });
    assert.ok(!after.columns.some((c) => c.key === "client"));
    assert.ok(after.columnMeta.amount.lock, "the conversion's lock is untouched");
  });

  // The gate is R4's (boardGate), wrapped by a spy: boardGate calls the module's own onBoardQueue, so patching the export would
  // see nothing. Counted from the cleanup worker only (the immediate deletion takes its planned boards in one onBoards call).
  // Review of e8f9584 item 4: a batch takes ALL the boards it writes in ONE gate call (R4 onBoards: ascending _id, one operation
  // scope) BEFORE its transaction opens; gate calls never nest and never happen inside an open transaction.
  test("lock ordering: a cleanup batch spanning several source boards takes its boards in ONE gate call, ascending, before its transaction", async () => {
    const guard = requireGuard();
    const { db, connection } = await world.fresh({ cleanups: true });
    let calls = [], depth = 0, maxDepth = 0, inTx = false;
    const spy = (ids, fn) => async () => { depth += 1; maxDepth = Math.max(maxDepth, depth); try { return await fn(); } finally { depth -= 1; } };
    const note = (ids) => calls.push({ ids: ids.map(String), inTx });
    const gate = { kind: "r4-spy", onBoard: (b, fn, o) => { note([b]); return guard.boardGate.onBoard(b, spy([b], fn), o); }, onBoards: (ids, fn, o) => { note(ids); return guard.boardGate.onBoards(ids, spy(ids, fn), o); }, held: guard.boardGate.held };
    const tx = connection.withTransaction.bind(connection);
    connection.withTransaction = (fn, opts) => tx(async (session) => { inTx = true; try { return await fn(session); } finally { inTx = false; } }, opts);
    try {
      const a = boards(), b = boards();
      b.host.columns[1].link.boardId = hex(a.target._id);
      const t = rec(a.target);
      await db.collection("records").insertOne(t);
      const links = new RecordLinkService({ db, connection, gate, limits: { immediate: 1, batch: 10, pauseMS: 0 } });
      await seedInbound(db, links, a.host, t, 3);
      await seedInbound(db, links, b.host, t, 3);
      await links.deleteRecord(a.target._id, t._id, { actor: ACTOR });
      calls = []; maxDepth = 0;
      await requireMethod(links, "runCleanups")({ until: "idle" });
      assert.equal(await rowsTo(db, t._id), 0, "the job finished");
      assert.ok(calls.length >= 1, "the worker went through the gate");
      assert.ok(calls.every((c) => !c.inTx), `no gate call inside an open transaction: ${JSON.stringify(calls)}`);
      assert.equal(maxDepth, 1, "gate calls never nest (no lock-order cycle with the engine)");
      for (const c of calls) assert.deepEqual(c.ids, [...c.ids].sort(), "ascending board order within a call");
    } finally { assert.deepEqual(guard.heldBoardIds(), [], "nothing held afterwards"); }
  });
});
