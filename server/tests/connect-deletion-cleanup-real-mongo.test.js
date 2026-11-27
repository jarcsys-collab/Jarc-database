// Connect deletion cleanup, path by path (doc 25 §19.4 rows 1–13), against the local test MongoDB (127.0.0.1:27027 only; throwaway
// databases; skipped when the instance isn't running; never server/.env).
// Passing tests: what the prototype (RecordLinkService @ 4743bcf) already guarantees. `todo` tests: the C3.1-4 behaviour; the ones
// marked D<n> FAIL on the prototype today (doc 25 §19.2) and must pass before Connect activation (G5).
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const W = require("./support/connect-cleanup-world");
const { RecordLinkService, BOUNDS, COLLECTION } = require("../src/relations/record-links");

const { boards, rec, cellOf, versionOf, rowsTo, cellsPointingAt, seedInbound, ACTOR, hex, requireMethod } = W;

describe("Connect deletion cleanup per path (local test MongoDB)", { concurrency: false }, async () => {
  const world = await W.openWorld({ prefix: "cd" });
  if (!world) { test("local test instance not running: SKIPPED, nothing proven here", { skip: true }, () => {}); return; }
  before(() => world.connect());
  after(() => world.close());

  // ---- Row 1: single record delete ------------------------------------------------------------------------------------------
  test("row 1: deleteRecord pulls the ID from every source cell and removes its rows in one transaction; other links stay; repair never re-creates the link", async () => {
    const { db, connection } = await world.fresh();
    const { host, target } = boards();
    const t = rec(target), t2 = rec(target), h1 = rec(host, { client: [] }), h2 = rec(host, { client: [] });
    await db.collection("records").insertMany([t, t2, h1, h2]);
    const links = new RecordLinkService({ db, connection });
    await links.setLinks(host, h1._id, "client", [hex(t._id), hex(t2._id)], 1);
    await links.setLinks(host, h2._id, "client", [hex(t._id)], 1);
    const r = await links.deleteRecord(target._id, t._id, { expectedVersion: 1 });
    assert.equal(r.pulled, 2);
    assert.equal(r.more, false);
    assert.deepEqual(await cellOf(db, h1._id), [hex(t2._id)], "the valid link to t2 is preserved");
    assert.deepEqual(await cellOf(db, h2._id), []);
    assert.equal(await rowsTo(db, t._id), 0);
    assert.equal(await rowsTo(db, t2._id), 1, "new / other valid relationships are preserved");
    assert.deepEqual(await links.reconcile(host), { scanned: 2, missing: 0, extra: 0, applied: false });
    await links.reconcile(host, { apply: true });
    assert.equal(await rowsTo(db, t._id), 0, "backfill / repair never re-creates a link to the deleted record");
  });

  test("row 1: a record with no links — delete pulls nothing and touches no other record", async () => {
    const { db, connection } = await world.fresh();
    const { host, target } = boards();
    const t = rec(target), h = rec(host, { client: [] });
    await db.collection("records").insertMany([t, h]);
    const r = await new RecordLinkService({ db, connection }).deleteRecord(target._id, t._id, { expectedVersion: 1 });
    assert.deepEqual(r, { own: 0, pulled: 0, more: false });
    assert.equal(await versionOf(db, h._id), 1);
  });

  test("row 1, D3: every cell changed by the cascade gets ONE record.updated entry on its own board — IDs only, actor = the deleter", { todo: "D3 / C3.1-4: cascade activity (principle 6) in link-cleanup.js" }, async () => {
    const { db, connection } = await world.fresh();
    const { host, target } = boards();
    const t = rec(target), h1 = rec(host, { client: [] }), h2 = rec(host, { client: [] });
    await db.collection("records").insertMany([t, h1, h2]);
    const links = new RecordLinkService({ db, connection });
    for (const h of [h1, h2]) await links.setLinks(host, h._id, "client", [hex(t._id)], 1);
    await links.deleteRecord(target._id, t._id, { expectedVersion: 1, actor: ACTOR });
    const entries = await db.collection("activities").find({ action: "record.updated", recordId: { $in: [h1._id, h2._id] } }).toArray();
    assert.equal(entries.length, 2, "one entry per changed source record");
    for (const e of entries) {
      assert.equal(hex(e.boardId), hex(host._id), "on the source record's own board");
      assert.deepEqual(e.changes, [{ field: "values.client", from: [hex(t._id)], to: [] }], "IDs only");
      assert.equal(hex(e.actorUserId), hex(ACTOR.userId));
      assert.equal(e.summary, "Linked record deleted");
      assert.doesNotMatch(JSON.stringify(e), /"serial"|"x"/, "no names or cell values");
    }
  });

  test("row 1, D2: a repeated cascade (crash-retry shape: a stale row re-read) bumps no version — pulls are filtered by the ID", { todo: "D2: cascade filter must include \"values.<k>\": id (principle 4)" }, async () => {
    const { db, connection } = await world.fresh();
    const { host, target } = boards();
    const t = rec(target), h = rec(host, { client: [] });
    await db.collection("records").insertMany([t, h]);
    const links = new RecordLinkService({ db, connection });
    await links.setLinks(host, h._id, "client", [hex(t._id)], 1);
    await links.deleteRecord(target._id, t._id, { expectedVersion: 1 });
    assert.equal(await versionOf(db, h._id), 3);
    // The same work again (a batch redone after a crash finds a row the first run already handled).
    await db.collection(COLLECTION).insertOne({ v: 1, fromBoardId: host._id, fromRecordId: h._id, columnKey: "client", toBoardId: target._id, toRecordId: t._id, origin: "cell", createdAt: new Date() });
    await links.onRecordDeleted(t._id);
    assert.equal(await versionOf(db, h._id), 3, "D2: no second bump (an editor holding version 3 must not get a spurious 409)");
    assert.equal(await rowsTo(db, t._id), 0);
  });

  test("row 1, D4: a record linking the deleted ID from two Connect columns is written ONCE (one version bump, one bulkWrite)", { todo: "D4: group rows by fromRecordId → one update per source record" }, async () => {
    const { db, connection } = await world.fresh();
    const { host, target } = boards({ extraConnect: ["billTo"] });
    const t = rec(target), h = rec(host, { client: [], billTo: [] });
    await db.collection("records").insertMany([t, h]);
    const links = new RecordLinkService({ db, connection });
    await links.setLinks(host, h._id, "client", [hex(t._id)], 1);
    await links.setLinks(host, h._id, "billTo", [hex(t._id)], 2);
    let updateOnes = 0;
    const real = links.records.updateOne.bind(links.records);
    links.records.updateOne = (...a) => { updateOnes += 1; return real(...a); };
    await links.deleteRecord(target._id, t._id, { expectedVersion: 1 });
    assert.deepEqual([await cellOf(db, h._id, "client"), await cellOf(db, h._id, "billTo")], [[], []]);
    assert.equal(await versionOf(db, h._id), 4, "D4: one bump for the two columns");
    assert.ok(updateOnes <= 1, `D4: no per-row updateOne loop (one grouped write per source record; saw ${updateOnes})`);
  });

  // ---- All-or-job at the immediate limit ----------------------------------------------------------------------------------------
  test(`all-or-job: exactly ${BOUNDS.cascade} inbound links are all pulled inside the delete transaction`, async () => {
    const { db, connection } = await world.fresh();
    const { host, target } = boards();
    const t = rec(target);
    await db.collection("records").insertOne(t);
    const links = new RecordLinkService({ db, connection });
    await seedInbound(db, links, host, t, BOUNDS.cascade);
    const r = await links.deleteRecord(target._id, t._id, { expectedVersion: 1 });
    assert.equal(r.pulled, BOUNDS.cascade);
    assert.equal(r.more, false);
    assert.equal(await rowsTo(db, t._id), 0);
    assert.equal(await cellsPointingAt(db, [t._id]), 0);
  });

  test(`all-or-job: ${BOUNDS.cascade + 1} inbound links → NOTHING pulled in the transaction, one durable job, the worker finishes, rows = cells`, { todo: "C3.1-4: all-or-job (principle 3) + recordLinkCleanups + runCleanups" }, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target } = boards();
    const t = rec(target);
    await db.collection("records").insertOne(t);
    const links = new RecordLinkService({ db, connection });
    await seedInbound(db, links, host, t, BOUNDS.cascade + 1);
    await links.deleteRecord(target._id, t._id, { expectedVersion: 1, actor: ACTOR });
    assert.equal(await rowsTo(db, t._id), BOUNDS.cascade + 1, "untouched in the transaction (the outcome never depends on where a limit cut a list)");
    assert.equal(await db.collection(W.CLEANUPS).countDocuments({ kind: "records", phase: { $ne: "done" } }), 1);
    await requireMethod(links, "runCleanups")({ until: "idle" });
    assert.equal(await rowsTo(db, t._id), 0);
    assert.equal(await cellsPointingAt(db, [t._id]), 0);
    assert.deepEqual(await links.reconcile(host), { scanned: BOUNDS.cascade + 1, missing: 0, extra: 0, applied: false });
  });

  // ---- Row 2 / 8 / 10 / 11: many records at once (bulk, move originals, import removal, monday rollback) -------------------------
  test("rows 2/8/10/11, D8: deleteRecords removes a batch and pulls every inbound link in the same transaction (≤ the limit), skipping already-deleted IDs", { todo: "D8 / C3.1-4: RecordLinkService.deleteRecords" }, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target } = boards();
    const t1 = rec(target), t2 = rec(target), keep = rec(target), h = rec(host, { client: [] });
    await db.collection("records").insertMany([t1, t2, keep, h]);
    const links = new RecordLinkService({ db, connection });
    await links.setLinks(host, h._id, "client", [hex(t1._id), hex(t2._id), hex(keep._id)], 1);
    const deleteRecords = requireMethod(links, "deleteRecords");
    const r = await deleteRecords(target._id, [t1._id, t2._id, new ObjectId()], { actor: ACTOR });
    assert.equal(r.deleted, 2, "an unknown / already-deleted ID is skipped");
    assert.equal(r.job, null);
    assert.deepEqual(await cellOf(db, h._id), [hex(keep._id)]);
    assert.equal(await versionOf(db, h._id), 3, "one bump for two pulled IDs");
    // A guard (import removal / monday rollback: only version-1 imported records) is applied inside the transaction.
    const v2 = rec(target);
    v2.version = 2;
    await db.collection("records").insertOne(v2);
    const g = await deleteRecords(target._id, [v2._id], { actor: ACTOR, guard: { version: 1 } });
    assert.equal(g.deleted, 0, "a record changed since import is kept");
  });

  test("row 2: a bulk delete whose TOTAL inbound exceeds the limit inserts ONE records job for the whole batch (recordIds ≤ 5,000)", { todo: "C3.1-4: all-or-job for bulk deletes" }, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target } = boards();
    const ts = [rec(target), rec(target), rec(target)];
    await db.collection("records").insertMany(ts);
    const links = new RecordLinkService({ db, connection, limits: { immediate: 10 } });
    for (const t of ts) await seedInbound(db, links, host, t, 4); // 12 > 10
    await requireMethod(links, "deleteRecords")(target._id, ts.map((t) => t._id), { actor: ACTOR });
    const jobs = await db.collection(W.CLEANUPS).find({}).toArray();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].kind, "records");
    assert.deepEqual(jobs[0].subject.recordIds.map(hex).sort(), ts.map((t) => hex(t._id)).sort());
    assert.equal(await W.rowsToBoard(db, target._id), 12, "nothing pulled in the transaction");
  });

  // ---- Row 3: archive is not deletion -----------------------------------------------------------------------------------------
  test("row 3: archiving a linked record cascades nothing (links stay) and the archived record can't be newly linked", async () => {
    const { db, connection } = await world.fresh();
    const { host, target } = boards();
    const t = rec(target), h = rec(host, { client: [] }), h2 = rec(host, { client: [] });
    await db.collection("records").insertMany([t, h, h2]);
    const links = new RecordLinkService({ db, connection });
    await links.setLinks(host, h._id, "client", [hex(t._id)], 1);
    await db.collection("records").updateOne({ _id: t._id }, { $set: { archived: true }, $inc: { version: 1 } });
    assert.deepEqual(await cellOf(db, h._id), [hex(t._id)]);
    assert.equal(await rowsTo(db, t._id), 1);
    assert.equal(await versionOf(db, h._id), 2, "no write to the source record");
    await assert.rejects(() => links.setLinks(host, h2._id, "client", [hex(t._id)], 1), (e) => e.status === 400 && /archived/.test(e.message));
    // Unarchive: nothing to restore, nothing lost.
    await db.collection("records").updateOne({ _id: t._id }, { $set: { archived: false } });
    assert.deepEqual(await links.reconcile(host), { scanned: 2, missing: 0, extra: 0, applied: false });
  });

  // ---- Row 4 / 5: board and workspace delete ------------------------------------------------------------------------------------
  test("row 4, D1: after a board delete the IDs are pulled from source cells too — verify reports nothing missing and repair re-creates nothing", { todo: "D1: board job pulls source cells; desired() skips a column whose target board is gone" }, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target } = boards();
    const t1 = rec(target), t2 = rec(target), h = rec(host, { client: [] });
    await db.collection("boards").insertMany([host, target]);
    await db.collection("records").insertMany([t1, t2, h]);
    const links = new RecordLinkService({ db, connection });
    await links.setLinks(host, h._id, "client", [hex(t1._id), hex(t2._id)], 1);
    // The board delete (board-service.delete): records + board document in one transaction, the cleanup hook in the same session.
    await connection.withTransaction(async (session) => {
      await db.collection("records").deleteMany({ boardId: target._id }, { session });
      await db.collection("boards").deleteOne({ _id: target._id }, { session });
      await links.onBoardDeleted(target._id, { session, actor: ACTOR });
    });
    if (typeof links.runCleanups === "function") await links.runCleanups({ until: "idle" });
    assert.deepEqual(await cellOf(db, h._id), [], "D1: source cells no longer hold IDs of the deleted board");
    assert.equal((await links.reconcile(host)).missing, 0, "D1: --verify must not report 'missing' for ever");
    await links.reconcile(host, { apply: true });
    assert.equal(await rowsTo(db, t1._id), 0, "D1: --apply never re-creates rows pointing at deleted records");
  });

  test("row 5: workspace delete — one board job per board (IDs listed in the transaction); links WITHIN the workspace need no pulls", { todo: "D7 / C3.1-4: workspace-service lists board IDs always; onBoardDeleted per board" }, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target } = boards();
    target.workspaceId = host.workspaceId; // both boards in one workspace
    const outside = boards().host;
    outside.columns[1].link.boardId = hex(target._id);
    const t = rec(target), h = rec(host, { client: [] }), o = rec(outside, { client: [] });
    await db.collection("boards").insertMany([host, target, outside]);
    await db.collection("records").insertMany([t, h, o]);
    const links = new RecordLinkService({ db, connection });
    await links.setLinks(host, h._id, "client", [hex(t._id)], 1);
    await links.setLinks(outside, o._id, "client", [hex(t._id)], 1);
    await connection.withTransaction(async (session) => {
      for (const b of [host, target]) await links.onBoardDeleted(b._id, { session, actor: ACTOR });
      await db.collection("records").deleteMany({ workspaceId: host.workspaceId }, { session });
      await db.collection("boards").deleteMany({ workspaceId: host.workspaceId }, { session });
    });
    assert.equal(await db.collection(W.CLEANUPS).countDocuments({ kind: "board" }), 2, "one board job per board");
    await requireMethod(links, "runCleanups")({ until: "idle" });
    assert.deepEqual(await cellOf(db, o._id), [], "the outside board's link into the workspace is pulled");
    assert.equal(await db.collection(COLLECTION).countDocuments({}), 0, "outbound rows of the deleted boards are gone");
  });

  // ---- Row 6: Connect column delete ---------------------------------------------------------------------------------------------
  test("row 6: a Connect column delete removes its rows INSIDE the deleting transaction (an aborted delete leaves cells and rows together)", { todo: "C3.1-4: onColumnDeleted(boardId, key, { session, actor })" }, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target } = boards();
    const t = rec(target), h = rec(host, { client: [] });
    await db.collection("records").insertMany([t, h]);
    const links = new RecordLinkService({ db, connection });
    await links.setLinks(host, h._id, "client", [hex(t._id)], 1);
    await assert.rejects(connection.withTransaction(async (session) => {
      await db.collection("records").updateMany({ boardId: host._id }, { $unset: { "values.client": "" } }, { session });
      await links.onColumnDeleted(host._id, "client", { session, actor: ACTOR });
      throw new Error("abort");
    }), /abort/);
    assert.deepEqual(await cellOf(db, h._id), [hex(t._id)], "rolled back: the cell is still there");
    assert.equal(await rowsTo(db, t._id), 1, "and so is its row (rows never cleaned without their cells, principle 1)");
    await connection.withTransaction(async (session) => {
      await db.collection("records").updateMany({ boardId: host._id }, { $unset: { "values.client": "" } }, { session });
      await links.onColumnDeleted(host._id, "client", { session, actor: ACTOR });
    });
    assert.equal(await rowsTo(db, t._id), 0);
  });

  // ---- Row 12 / 13 ------------------------------------------------------------------------------------------------------------
  test("row 13: Undo of a deleted record re-creates it with a NEW ID — inbound links are not restored (documented), outbound ones re-validate", async () => {
    const { db, connection } = await world.fresh();
    const { host, target } = boards();
    const t = rec(target), h = rec(host, { client: [] });
    await db.collection("records").insertMany([t, h]);
    const links = new RecordLinkService({ db, connection });
    await links.setLinks(host, h._id, "client", [hex(t._id)], 1);
    await links.deleteRecord(target._id, t._id, { expectedVersion: 1 });
    const restored = { ...rec(target), values: { serial: t.values.serial } };
    await db.collection("records").insertOne(restored);
    assert.deepEqual(await cellOf(db, h._id), []);
    assert.equal(await rowsTo(db, restored._id), 0);
  });
});
