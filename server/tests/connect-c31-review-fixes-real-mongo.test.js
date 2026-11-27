// Regression tests for the C3.1 independent review (doc 30, findings I-1 … I-3 and M-1 … M-6), derived from the reviewer's probes
// (probes-c31/c31-probe.test.js, c31-probe-gate.test.js). Local test MongoDB only (127.0.0.1:27027, URI from the git-ignored
// .env.migration-test; throwaway databases; skipped when not running; never server/.env). Race loops are small by default
// (JARC_CLEANUP_RACE_ITERATIONS, default 25).
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const W = require("./support/connect-cleanup-world");
const { RecordLinkService } = require("../src/relations/record-links");

const { boards, rec, cellOf, rowsTo, hex, sleep, ACTOR } = W;
const ITERATIONS = Number(process.env.JARC_CLEANUP_RACE_ITERATIONS || 25);
const jitter = () => sleep(Math.floor(Math.random() * 12));

// The Connect column delete exactly as board-schema-service.deleteColumn does it (the reviewer's replica): board update matched on
// version, $unset only on the records whose values[key] !== undefined in ITS snapshot, then onColumnDeleted(session).
// pause: awaited between the delete's reads and its writes (widens the race window for the "delete first" order).
async function deleteColumnTxn(db, connection, links, host, key, { pause = null } = {}) {
  let first = true;
  return connection.withTransaction(async (session) => {
    const board = await db.collection("boards").findOne({ _id: host._id }, { session });
    const records = await db.collection("records").find({ boardId: host._id }, { session }).toArray();
    if (pause && first) { first = false; await pause(); }
    const res = await db.collection("boards").updateOne({ _id: host._id, version: board.version }, { $set: { columns: board.columns.filter((c) => c.key !== key), retiredColumns: [{ key, type: "connect", at: new Date() }] }, $inc: { version: 1 } }, { session });
    if (res.matchedCount !== 1) throw new Error("board changed");
    for (const r of records.filter((x) => x.values[key] !== undefined)) await db.collection("records").updateOne({ _id: r._id, version: r.version }, { $unset: { [`values.${key}`]: "" }, $inc: { version: 1 } }, { session });
    return links.onColumnDeleted(host._id, key, { session, actor: ACTOR });
  });
}
// What the retired key left behind on the host board: records still holding it, and its rows.
async function leftovers(db, host, key = "client") {
  return {
    cells: await db.collection("records").countDocuments({ boardId: host._id, [`values.${key}`]: { $exists: true } }),
    rows: await db.collection("recordLinks").countDocuments({ fromBoardId: host._id, columnKey: key })
  };
}
// A record create carrying a Connect value as record-service.create runs it (stage → insert → rows, one transaction).
async function createLinked(links, connection, board, doc) {
  return links.onBoard(board._id, () => connection.withTransaction(async (session) => {
    await links.stageCells(board, [{ recordId: doc._id, values: doc.values, current: null }], { session });
    await links.db.collection("records").insertOne(doc, { session });
    await links.syncRecords(board, [doc], { session });
  }));
}

describe("C3.1 review fixes (local test MongoDB)", { concurrency: false }, async () => {
  const world = await W.openWorld({ prefix: "rf" });
  if (!world) { test("local test instance not running: SKIPPED, nothing proven here", { skip: true }, () => {}); return; }
  before(() => world.connect());
  after(() => world.close());

  // ---- I-1 (D6) ---------------------------------------------------------------------------------------------------------------
  test(`I-1 save first (${ITERATIONS}×): a link save on a record WITHOUT the key, paused after its board re-read while a Connect column delete commits, is refused 409 — no cell, no row`, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    for (let i = 0; i < ITERATIONS; i += 1) {
      const { host, target } = boards();
      const t = rec(target), h = rec(host); // no values.client at all (probe P1)
      await db.collection("boards").insertMany([host, target]);
      await db.collection("records").insertMany([t, h]);
      let release, reached, first = true;
      const hold = new Promise((r) => { release = r; }), atGuard = new Promise((r) => { reached = r; });
      const links = new RecordLinkService({ db, connection, pause: async (s) => { if (s === "before-guard" && first) { first = false; reached(); await hold; } } });
      const save = links.setLinks(host, h._id, "client", [hex(t._id)], 1, { actor: ACTOR }).then(() => "committed", (e) => `refused ${e.status} ${e.code}`);
      await atGuard;
      await deleteColumnTxn(db, connection, new RecordLinkService({ db, connection }), host, "client");
      release();
      assert.equal(await save, "refused 409 CONFLICT", `iteration ${i}`);
      assert.equal(await cellOf(db, h._id), undefined, `iteration ${i}: no cell for the retired key`);
      assert.equal(await rowsTo(db, t._id), 0, `iteration ${i}: no row for the retired key`);
    }
  });

  test(`I-1 delete first (${ITERATIONS}×): a save (setLinks / create) committing while the column delete is between its reads and writes makes the delete retry; it then removes what the save wrote`, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    for (let i = 0; i < ITERATIONS; i += 1) {
      const { host, target } = boards();
      const t = rec(target), h = rec(host);
      await db.collection("boards").insertMany([host, target]);
      await db.collection("records").insertMany([t, h]);
      const links = new RecordLinkService({ db, connection });
      const created = rec(host, { client: [hex(t._id)] });
      await deleteColumnTxn(db, connection, links, host, "client", { pause: async () => {
        await links.setLinks(host, h._id, "client", [hex(t._id)], 1, { actor: ACTOR });
        await createLinked(links, connection, host, created);
      } });
      const board = await db.collection("boards").findOne({ _id: host._id });
      assert.ok(!board.columns.some((c) => c.key === "client"), "the delete committed (after its retry)");
      assert.deepEqual(await leftovers(db, host), { cells: 0, rows: 0 }, `iteration ${i}: nothing left for the retired key`);
    }
  });

  test(`I-1 random interleaving (${ITERATIONS}×): link save + linked create ∥ Connect column delete — whatever commits, no cell and no row survive for the retired key; the board's version is untouched by the guard`, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const stats = { committed: 0, refused: 0 };
    for (let i = 0; i < ITERATIONS; i += 1) {
      const { host, target } = boards();
      const t = rec(target), h = rec(host);
      await db.collection("boards").insertMany([host, target]);
      await db.collection("records").insertMany([t, h]);
      const links = new RecordLinkService({ db, connection });
      const res = await Promise.allSettled([
        (async () => { await jitter(); return links.setLinks(host, h._id, "client", [hex(t._id)], 1); })(),
        (async () => { await jitter(); return createLinked(links, connection, host, rec(host, { client: [hex(t._id)] })); })(),
        (async () => { await jitter(); return deleteColumnTxn(db, connection, links, host, "client"); })()
      ]);
      assert.equal(res[2].status, "fulfilled", String(res[2].reason));
      for (const r of res.slice(0, 2)) { if (r.status === "fulfilled") stats.committed += 1; else { assert.equal(r.reason.status, 409, String(r.reason)); stats.refused += 1; } }
      assert.deepEqual(await leftovers(db, host), { cells: 0, rows: 0 }, `iteration ${i}`);
      assert.equal((await db.collection("boards").findOne({ _id: host._id })).version, 2, "only the delete bumped the board version");
    }
    assert.equal(stats.committed + stats.refused, 2 * ITERATIONS);
  });

  test("I-1: a Connect write with the column live still works (guard is a counter only: no board version / updatedAt change)", async () => {
    const { db, connection } = await world.fresh();
    const { host, target } = boards();
    const t = rec(target), h = rec(host);
    await db.collection("boards").insertMany([host, target]);
    await db.collection("records").insertMany([t, h]);
    const links = new RecordLinkService({ db, connection });
    await links.setLinks(host, h._id, "client", [hex(t._id)], 1);
    const b = await db.collection("boards").findOne({ _id: host._id });
    assert.equal(b.version, 1);
    assert.equal(b.linkGuard, 1);
    assert.deepEqual(await cellOf(db, h._id), [hex(t._id)]);
    assert.equal(await rowsTo(db, t._id), 1);
  });

  // ---- I-2 --------------------------------------------------------------------------------------------------------------------
  // Backoff is time-based; the passes shortcut it by clearing leaseUntil on released jobs.
  async function passes(db, links, n) {
    for (let i = 0; i < n; i += 1) {
      await links.runCleanups({ until: "idle" }).catch(() => {});
      await db.collection(W.CLEANUPS).updateMany({ leaseOwner: null }, { $set: { leaseUntil: null } });
    }
  }

  test("I-2 (probe P2): a long job with transient failures spread over its life (every retry makes progress) finishes — attempts counts consecutive failures only", async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target } = boards();
    const t = rec(target);
    await db.collection("boards").insertMany([host, target]);
    await db.collection("records").insertOne(t);
    let n = 0;
    const links = new RecordLinkService({ db, connection, limits: { immediate: 1, batch: 2, pauseMS: 0 }, pause: async (s) => { if (s === "before-batch" && ++n % 2 === 0) throw Object.assign(new Error("x"), { codeName: "WriteConflict" }); } });
    const hosts = await W.seedInbound(db, links, host, t, 20);
    await links.deleteRecord(target._id, t._id, { expectedVersion: 1, actor: ACTOR });
    await passes(db, links, 20);
    const job = await db.collection(W.CLEANUPS).findOne({ kind: "records" });
    assert.equal(job.phase, "done", `held although each retry made progress (attempts=${job.attempts}, rows=${job.counts.rows})`);
    assert.equal(job.attempts, 0);
    assert.equal(job.counts.rows, 20);
    for (const h of hosts) assert.deepEqual(await cellOf(db, h._id), []);
  });

  test("I-2: the SAME batch failing maxAttempts times in a row still holds the job (never dropped, never retried until --resume)", async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target } = boards();
    const t = rec(target);
    await db.collection("boards").insertMany([host, target]);
    await db.collection("records").insertOne(t);
    let batches = 0;
    const links = new RecordLinkService({ db, connection, limits: { immediate: 1, batch: 2, pauseMS: 0 }, pause: async (s) => { if (s === "before-batch" && ++batches > 2) throw Object.assign(new Error("x"), { codeName: "WriteConflict" }); } });
    await W.seedInbound(db, links, host, t, 20);
    await links.deleteRecord(target._id, t._id, { expectedVersion: 1, actor: ACTOR });
    await passes(db, links, 12);
    const job = await db.collection(W.CLEANUPS).findOne({ kind: "records" });
    assert.equal(job.phase, "inbound");
    assert.equal(job.attempts, 5, "held after 5 consecutive failures");
    assert.equal(job.counts.rows, 4, "the two committed batches are kept");
  });
});
