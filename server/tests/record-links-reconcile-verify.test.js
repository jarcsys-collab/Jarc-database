// record-links-reconcile.js --verify, extended for deletion cleanup (doc 25 §19.6): invariants I1–I6, exit codes 0 = clean,
// 1 = drift, 2 = pending cleanup jobs only (not drift; G5 needs 0 at the switch), repair paths, counts-only output, and IXSCAN for
// every sweep query. Local test MongoDB only (127.0.0.1:27027; throwaway databases; skipped when not running; never server/.env).
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const W = require("./support/connect-cleanup-world");
const { RecordLinkService, COLLECTION } = require("../src/relations/record-links");

const { boards, rec, rowsTo, hex, reconcileCli, requireCleanup, CLEANUPS, ACTOR } = W;

// A planner tree contains an IXSCAN on the named index and no COLLSCAN.
function usesIndex(plan, name) {
  const text = JSON.stringify(plan.queryPlanner?.winningPlan ?? plan);
  return text.includes("IXSCAN") && text.includes(`"indexName":"${name}"`) && !text.includes("COLLSCAN");
}

describe("reconcile --verify for deletion cleanup (local test MongoDB)", { concurrency: false }, async () => {
  const world = await W.openWorld({ prefix: "cv" });
  if (!world) { test("local test instance not running: SKIPPED, nothing proven here", { skip: true }, () => {}); return; }
  before(() => world.connect());
  after(() => world.close());

  // Host H links targets on T; boards stored (the CLI reads boards with Connect columns).
  const linked = async ({ cleanups = false, n = 3 } = {}) => {
    const { db, dbName, connection } = await world.fresh({ cleanups });
    const { host, target } = boards();
    await db.collection("boards").insertMany([host, target]);
    const ts = Array.from({ length: n }, () => rec(target)), hs = ts.map(() => rec(host, { client: [] }));
    await db.collection("records").insertMany([...ts, ...hs]);
    const links = new RecordLinkService({ db, connection });
    for (const [i, h] of hs.entries()) await links.setLinks(host, h._id, "client", [hex(ts[i]._id)], 1);
    return { db, dbName, connection, host, target, ts, hs, links };
  };

  test("clean → exit 0; I1 lost row → exit 1 → --apply → exit 0", async () => {
    const { db, dbName } = await linked();
    assert.equal((await reconcileCli(dbName, ["--verify", "--all"])).code, 0);
    await db.collection(COLLECTION).deleteOne({});
    const v = await reconcileCli(dbName, ["--verify", "--all"]);
    assert.equal(v.code, 1);
    assert.deepEqual(v.out.total, { missing: 1, extra: 0 });
    await reconcileCli(dbName, ["--apply", "--all", "--pause-ms", "0"]);
    assert.equal((await reconcileCli(dbName, ["--verify", "--all"])).code, 0);
  });

  test("I2 orphan source row (its record deleted without the cascade) → exit 1 → --apply deletes the row → exit 0", async () => {
    const { db, dbName, hs } = await linked();
    await db.collection("records").deleteOne({ _id: hs[0]._id });
    const v = await reconcileCli(dbName, ["--verify", "--all"]);
    assert.equal(v.code, 1);
    assert.equal(v.out.total.extra, 1);
    await reconcileCli(dbName, ["--apply", "--all", "--pause-ms", "0"]);
    assert.equal(await db.collection(COLLECTION).countDocuments({ fromRecordId: hs[0]._id }), 0);
    assert.equal((await reconcileCli(dbName, ["--verify", "--all"])).code, 0);
  });

  test("I5 rows of a RETIRED Connect column are detected (exit 1)", async () => {
    const { db, dbName, host } = await linked();
    const h = await db.collection("records").findOne({ boardId: host._id });
    await db.collection(COLLECTION).insertOne({ v: 1, fromBoardId: host._id, fromRecordId: h._id, columnKey: "retired_key", toBoardId: new ObjectId(host.columns[1].link.boardId), toRecordId: new ObjectId(), origin: "cell", createdAt: new Date() });
    assert.equal((await reconcileCli(dbName, ["--verify", "--all"])).code, 1);
  });

  test("output is counts and board IDs only — never values, names or linked record IDs", async () => {
    const { db, dbName, ts } = await linked();
    await db.collection(COLLECTION).deleteOne({});
    const v = await reconcileCli(dbName, ["--verify", "--all"]);
    const text = JSON.stringify(v.out);
    for (const t of ts) assert.doesNotMatch(text, new RegExp(hex(t._id)));
    assert.doesNotMatch(text, /"serial"|"x"/);
  });

  test("explain: the sweep / cascade queries use IXSCAN on to_record, to_board, from_board_column, uniq_link", async () => {
    const { db, host, target, ts, hs } = await linked();
    const links = db.collection(COLLECTION);
    const plans = {
      to_record: await links.find({ toRecordId: ts[0]._id }).explain("queryPlanner"),
      to_board: await links.find({ toBoardId: target._id, _id: { $gt: new ObjectId("000000000000000000000000") } }).sort({ toBoardId: 1, _id: 1 }).limit(500).explain("queryPlanner"),
      from_board_column: await links.find({ fromBoardId: host._id, columnKey: "client", _id: { $gt: new ObjectId("000000000000000000000000") } }).sort({ fromBoardId: 1, columnKey: 1, _id: 1 }).limit(500).explain("queryPlanner"),
      uniq_link: await links.find({ fromRecordId: hs[0]._id }).explain("queryPlanner")
    };
    for (const [name, plan] of Object.entries(plans)) assert.ok(usesIndex(plan, name), `${name}: ${JSON.stringify(plan.queryPlanner.winningPlan)}`);
  });

  // ---- C3.1-4 / tooling (stream E) -----------------------------------------------------------------------------------------
  test("exit 2 = pending cleanup jobs ONLY (not drift): reported with counts, nothing repaired by --apply", { todo: "C3.1-4 / E: verify reads recordLinkCleanups" }, async () => {
    const { db, dbName, target, ts, hs } = await linked({ cleanups: true });
    // A committed delete whose job hasn't swept yet: the record is gone, its rows / the cells still point at it, the job covers it.
    await db.collection("records").deleteOne({ _id: ts[0]._id });
    await db.collection(CLEANUPS).insertOne({ v: 1, kind: "records", subject: { boardId: target._id, recordIds: [ts[0]._id] }, key: `records:${new ObjectId().toHexString()}`, phase: "inbound", cursor: null, counts: { rows: 0, cells: 0, activity: 0 }, attempts: 0, lastError: null, actor: ACTOR, leaseOwner: null, leaseUntil: null, createdAt: new Date(), updatedAt: new Date(), doneAt: null });
    const v = await reconcileCli(dbName, ["--verify", "--all"]);
    assert.equal(v.code, 2, "pending only → 2");
    assert.equal(v.out.pending.jobs, 1);
    assert.equal(v.out.ok, false);
    await reconcileCli(dbName, ["--apply", "--all", "--pause-ms", "0"]);
    assert.equal(await rowsTo(db, ts[0]._id), 1, "reconcile never does the job's work (cells change only through the job)");
    assert.deepEqual((await db.collection("records").findOne({ _id: hs[0]._id })).values.client, [hex(ts[0]._id)]);
    // Pending AND drift → 1 (drift wins).
    await db.collection(COLLECTION).deleteOne({ fromRecordId: hs[1]._id });
    assert.equal((await reconcileCli(dbName, ["--verify", "--all"])).code, 1);
  });

  test("I3 dangling target rows (record deleted, no job covers it) → exit 1; --resume creates the job; after the sweep → 0", { todo: "C3.1-4 / E: I3 + --resume" }, async () => {
    const { db, dbName, connection, ts } = await linked({ cleanups: true });
    await db.collection("records").deleteOne({ _id: ts[0]._id }); // deleted without the cascade (pre-C3.1 path)
    const v = await reconcileCli(dbName, ["--verify", "--all"]);
    assert.equal(v.code, 1, "rows = cells, but both point at a record that no longer exists");
    assert.equal(v.out.invariants.I3, 1);
    assert.equal((await reconcileCli(dbName, ["--resume", "--all"])).code, 0);
    assert.equal(await db.collection(CLEANUPS).countDocuments({ phase: { $ne: "done" } }), 1);
    await W.requireMethod(new RecordLinkService({ db, connection }), "runCleanups")({ until: "idle" });
    assert.equal((await reconcileCli(dbName, ["--verify", "--all"])).code, 0);
  });

  test("I4 dangling cell IDs (no row, no live record): exit 1, and --apply NEVER creates a row to the deleted record", { todo: "D1/I4: desired() / reconcile skip IDs with no live target" }, async () => {
    const { db, dbName, ts, hs } = await linked();
    await db.collection(COLLECTION).deleteOne({ fromRecordId: hs[0]._id });
    await db.collection("records").deleteOne({ _id: ts[0]._id });
    const v = await reconcileCli(dbName, ["--verify", "--all"]);
    assert.equal(v.code, 1);
    await reconcileCli(dbName, ["--apply", "--all", "--pause-ms", "0"]);
    assert.equal(await rowsTo(db, ts[0]._id), 0, "backfill / repair never re-creates a link to a deleted target");
  });

  test("I6 jobs healthy: a job pending > 15 min without progress, or attempts > 5, fails verify (exit 1) and is listed by ID for SYSTEM_ADMIN", { todo: "C3.1-4 / E: I6" }, async () => {
    const { db, dbName, target } = await linked({ cleanups: true });
    const old = new Date(Date.now() - 16 * 60 * 1000);
    const { insertedId } = await db.collection(CLEANUPS).insertOne({ v: 1, kind: "board", subject: { boardId: target._id }, key: `board:${hex(target._id)}`, phase: "inbound", cursor: null, counts: { rows: 0, cells: 0, activity: 0 }, attempts: 6, lastError: "WriteConflict", actor: ACTOR, leaseOwner: null, leaseUntil: null, createdAt: old, updatedAt: old, doneAt: null });
    const v = await reconcileCli(dbName, ["--verify", "--all"]);
    assert.equal(v.code, 1);
    assert.deepEqual(v.out.invariants.I6, { stalled: 1, held: 1, jobIds: [hex(insertedId)] });
  });

  test("verify reports each invariant separately (I1–I6) so the runbook knows which repair applies", { todo: "E: per-invariant output" }, async () => {
    const { dbName } = await linked();
    const v = await reconcileCli(dbName, ["--verify", "--all"]);
    assert.deepEqual(Object.keys(v.out.invariants || {}).sort(), ["I1", "I2", "I3", "I4", "I5", "I6"]);
  });

  test("explain: cleanup job queries use IXSCAN on `pending` and `uniq_key` (no collection scan)", { todo: "C3.1-4: ensureRecordLinkCleanups" }, async () => {
    const { ensureRecordLinkCleanups } = requireCleanup();
    const { db } = await world.fresh();
    await ensureRecordLinkCleanups(db);
    const jobs = db.collection(CLEANUPS);
    assert.ok(usesIndex(await jobs.find({ phase: { $in: ["inbound", "outbound", "final"] }, leaseUntil: { $lt: new Date() } }).explain("queryPlanner"), "pending"));
    assert.ok(usesIndex(await jobs.find({ key: "board:x" }).explain("queryPlanner"), "uniq_key"));
  });
});
