// Connect deletion cleanup × G4 column conversion (doc 25 §19.5 G4 rows; 18-G4 spec §1–§2). Local test MongoDB only
// (127.0.0.1:27027; throwaway databases; skipped when not running; never server/.env).
// The R4 write guard (src/conversion/write-guard.js: per-column lock, write counter, fence, per-board queue) and the R5 engine
// are NOT on this branch (4743bcf); the tests that need them are `todo` until stream B rebases on R4 / R5.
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

const { boards, rec, cellOf, rowsTo, seedInbound, ACTOR, hex, requireMethod, CLEANUPS, sleep } = W;
const GUARD = path.join(W.SRC, "conversion", "write-guard.js");
const requireGuard = () => { if (!fs.existsSync(GUARD)) throw new Error("R4 write guard (src/conversion/write-guard.js) is not on this branch yet"); return require(GUARD); };
const LOCK = (to = "number") => ({ jobId: "000000000000000000000abc", kind: "convert", since: new Date(), to, writes: 0 });

describe("Connect deletion cleanup × G4 conversions", { concurrency: false }, async () => {
  test("Connect and Mirror columns are never convertible (so a Connect key is never locked by a conversion)", () => {
    const text = W.readSrc("services/board-schema-service.js");
    W.assertHas(text, /\["connect", "mirror"\]\.includes\(type\) \|\| \["connect", "mirror"\]\.includes\(column\.type\)/);
  });

  test("cleanup uses R4's fenced update helper for its pulls, never a raw records write", { todo: "C3.1-4 on R4: link-cleanup.js writes through write-guard" }, () => {
    requireGuard();
    const text = fs.readFileSync(path.join(W.SRC, "relations", "link-cleanup.js"), "utf8");
    W.assertHas(text, /require\(["']\.\.\/conversion\/write-guard["']\)/);
    W.assertLacks(text, /collection\(["']records["']\)\.(updateOne|updateMany)\(/, "no raw record writes in the cleanup module");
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

  test("a cleanup job batch on a source board with a LOCKED column proceeds (no COLUMN_CONVERTING) and leaves the lock's counter alone", { todo: "C3.1-4 on R4/R5: runCleanups through the fenced helper" }, async () => {
    requireGuard();
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target } = boards();
    host.columnMeta = { serial: { lock: LOCK(), writes: 3 } };
    const t = rec(target);
    await db.collection("boards").insertMany([host, target]);
    await db.collection("records").insertOne(t);
    const links = new RecordLinkService({ db, connection, limits: { immediate: 2, batch: 2, pauseMS: 0 } });
    await seedInbound(db, links, host, t, 5);
    await links.deleteRecord(target._id, t._id, { actor: ACTOR });
    await requireMethod(links, "runCleanups")({ until: "idle" });
    assert.equal(await rowsTo(db, t._id), 0);
    assert.equal((await db.collection("boards").findOne({ _id: host._id })).columnMeta.serial.writes, 3);
    assert.equal((await db.collection(CLEANUPS).findOne({})).lastError, null, "never refused by the guard");
  });

  test("board delete while a conversion runs on it → refused (BOARD_BUSY) BEFORE any cleanup job is inserted", { todo: "C3.1-4 on R4: BoardService.delete + recordLinks hook" }, async () => {
    const guard = requireGuard();
    const { db } = await world.fresh({ cleanups: true });
    const { target } = boards();
    target.columnMeta = { serial: { lock: LOCK(), writes: 0 } };
    assert.throws(() => guard.assertBoardUnlocked(target, "deleted"), (e) => e.code === "BOARD_BUSY");
    assert.equal(await db.collection(CLEANUPS).countDocuments({}), 0, "jobs exist only for committed deletes");
  });

  test("Connect column delete on a board with a running conversion → refused per R4 before any job; afterwards the column job runs", { todo: "C3.1-4 on R4" }, async () => {
    const guard = requireGuard();
    assert.equal(typeof guard.assertSchemaWritable, "function");
    // The R4 refusal comes first in deleteColumn; the cleanup hook (same transaction) only after it, so a refused delete never queues.
    const text = W.readSrc("services/board-schema-service.js");
    const refusal = text.indexOf("assertSchemaWritable"), hook = text.indexOf("onColumnDeleted");
    assert.ok(refusal >= 0 && hook > refusal, "deleteColumn: R4 check before RecordLinkService.onColumnDeleted");
  });

  test("lock ordering: a cleanup batch spanning several source boards takes ONE board queue at a time, in ascending board _id order", { todo: "C3.1-4 on R4: per-board queue reuse (onBoardQueue)" }, async () => {
    const guard = requireGuard();
    const { db, connection } = await world.fresh({ cleanups: true });
    const order = [];
    let held = 0, maxHeld = 0;
    const realQueue = guard.onBoardQueue;
    guard.onBoardQueue = async (boardId, fn, opts) => realQueue(boardId, async () => { held += 1; maxHeld = Math.max(maxHeld, held); order.push(String(boardId)); try { return await fn(); } finally { held -= 1; } }, opts);
    try {
      const a = boards(), b = boards();
      b.host.columns[1].link.boardId = hex(a.target._id);
      const t = rec(a.target);
      await db.collection("records").insertOne(t);
      const links = new RecordLinkService({ db, connection, limits: { immediate: 1, batch: 10, pauseMS: 0 } });
      await seedInbound(db, links, a.host, t, 3);
      await seedInbound(db, links, b.host, t, 3);
      await links.deleteRecord(a.target._id, t._id, { actor: ACTOR });
      await requireMethod(links, "runCleanups")({ until: "idle" });
      assert.equal(maxHeld, 1, "never two board queues held at once (no lock-order cycle with the engine)");
      assert.deepEqual(order, [...order].sort(), "ascending board order");
    } finally { guard.onBoardQueue = realQueue; }
  });
});
