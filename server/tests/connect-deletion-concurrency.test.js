// Connect deletion cleanup under CONCURRENCY (doc 25 §19.5), local test MongoDB only (127.0.0.1:27027; throwaway databases;
// skipped when not running; never server/.env). Random races are kept small by default (JARC_CLEANUP_RACE_ITERATIONS, default
// 25) so this file never competes with a running benchmark; the 150-iteration proof is a staging / checkpoint setting.
// After every iteration: no committed link to a removed record, rows = cells, no employee edit lost.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const W = require("./support/connect-cleanup-world");
const { RecordLinkService } = require("../src/relations/record-links");

const { boards, rec, cellOf, versionOf, rowsTo, rowsToBoard, cellsPointingAt, seedInbound, ACTOR, hex, sleep, requireMethod, CLEANUPS } = W;
const ITERATIONS = Number(process.env.JARC_CLEANUP_RACE_ITERATIONS || 25);
const jitter = () => sleep(Math.floor(Math.random() * 12));

// An employee's save as the browser does it: read the record, write at that version; on 409 / a refused link reload and retry.
async function employeeEdit(db, connection, id, change, { tries = 8 } = {}) {
  for (let i = 0; i < tries; i += 1) {
    const doc = await db.collection("records").findOne({ _id: id });
    const res = await connection.withTransaction((session) => db.collection("records").updateOne({ _id: id, version: doc.version }, { $set: change(doc), $inc: { version: 1 } }, { session }));
    if (res.matchedCount === 1) return i;
    await jitter();
  }
  throw new Error("edit never applied");
}

describe("Connect deletion cleanup concurrency (local test MongoDB)", { concurrency: false }, async () => {
  const world = await W.openWorld({ prefix: "cr" });
  if (!world) { test("local test instance not running: SKIPPED, nothing proven here", { skip: true }, () => {}); return; }
  before(() => world.connect());
  after(() => world.close());

  test(`link save ∥ record delete (${ITERATIONS}×): never a committed link to the deleted record; rows = cells`, async () => {
    const { db, connection } = await world.fresh();
    const { host, target } = boards();
    const links = new RecordLinkService({ db, connection });
    const outcome = { linkedThenPulled: 0, refused: 0 };
    for (let i = 0; i < ITERATIONS; i += 1) {
      const t = rec(target), h = rec(host, { client: [] });
      await db.collection("records").insertMany([t, h]);
      const [save] = await Promise.allSettled([
        (async () => { await jitter(); return links.setLinks(host, h._id, "client", [hex(t._id)], 1); })(),
        (async () => { await jitter(); return links.deleteRecord(target._id, t._id); })()
      ]);
      if (save.status === "fulfilled") outcome.linkedThenPulled += 1; else { assert.equal(save.reason.status, 400); outcome.refused += 1; }
      assert.equal(await db.collection("records").countDocuments({ _id: t._id }), 0);
      assert.ok(!(await cellOf(db, h._id)).includes(hex(t._id)), `iteration ${i}: no link to the deleted record`);
      assert.equal(await rowsTo(db, t._id), 0);
    }
    assert.deepEqual(await links.reconcile(host), { scanned: ITERATIONS, missing: 0, extra: 0, applied: false });
    assert.equal(outcome.linkedThenPulled + outcome.refused, ITERATIONS);
  });

  test(`cascade ∥ employee edit of ANOTHER field on the source record (${ITERATIONS}×): the edit is never lost, the pull is never lost`, async () => {
    const { db, connection } = await world.fresh();
    const { host, target } = boards();
    const links = new RecordLinkService({ db, connection });
    for (let i = 0; i < ITERATIONS; i += 1) {
      const t = rec(target), h = rec(host, { client: [] });
      await db.collection("records").insertMany([t, h]);
      await links.setLinks(host, h._id, "client", [hex(t._id)], 1);
      await Promise.all([
        (async () => { await jitter(); return employeeEdit(db, connection, h._id, () => ({ "values.serial": `edited-${i}` })); })(),
        (async () => { await jitter(); return links.deleteRecord(target._id, t._id); })()
      ]);
      const after = await db.collection("records").findOne({ _id: h._id });
      assert.equal(after.values.serial, `edited-${i}`, "cleanup never overwrites a concurrent employee edit");
      assert.deepEqual(after.values.client, []);
      assert.equal(after.version, 4, "link + edit + pull: each applied exactly once");
    }
  });

  test(`cascade ∥ employee adding a NEW valid link to the same cell (${ITERATIONS}×): the new link survives, the deleted one goes`, async () => {
    const { db, connection } = await world.fresh();
    const { host, target } = boards();
    const links = new RecordLinkService({ db, connection });
    for (let i = 0; i < ITERATIONS; i += 1) {
      const t = rec(target), t2 = rec(target), h = rec(host, { client: [] });
      await db.collection("records").insertMany([t, t2, h]);
      await links.setLinks(host, h._id, "client", [hex(t._id)], 1);
      const employee = async () => {
        for (let k = 0; k < 8; k += 1) {
          const doc = await db.collection("records").findOne({ _id: h._id });
          try { return await links.setLinks(host, h._id, "client", [...new Set([...(doc.values.client || []), hex(t2._id)])], doc.version); }
          catch (e) { if (![400, 409].includes(e.status)) throw e; await jitter(); }
        }
        throw new Error("never saved");
      };
      await Promise.all([(async () => { await jitter(); return employee(); })(), (async () => { await jitter(); return links.deleteRecord(target._id, t._id); })()]);
      assert.deepEqual(await cellOf(db, h._id), [hex(t2._id)]);
      assert.equal(await rowsTo(db, t2._id), 1, "the new valid relationship is preserved");
      assert.equal(await rowsTo(db, t._id), 0);
    }
  });

  test(`relationship repair ∥ record delete (${ITERATIONS}×): reconcile --apply never resurrects a link to the deleted record`, async () => {
    const { db, connection } = await world.fresh();
    const { host, target } = boards();
    const links = new RecordLinkService({ db, connection });
    for (let i = 0; i < ITERATIONS; i += 1) {
      const t = rec(target), t2 = rec(target), h = rec(host, { client: [] }), d = rec(host, { client: [] });
      await db.collection("records").insertMany([t, t2, h, d]);
      await links.setLinks(host, h._id, "client", [hex(t._id)], 1);
      await links.setLinks(host, d._id, "client", [hex(t2._id)], 1);
      await db.collection("recordLinks").deleteOne({ fromRecordId: d._id }); // drift elsewhere, so the repair has work to do
      await Promise.all([(async () => { await jitter(); return links.reconcile(host, { apply: true }); })(), (async () => { await jitter(); return links.deleteRecord(target._id, t._id); })()]);
      assert.equal(await rowsTo(db, t._id), 0, `iteration ${i}`);
      assert.ok(!(await cellOf(db, h._id)).includes(hex(t._id)));
      await db.collection("records").deleteMany({ _id: { $in: [h._id, d._id, t2._id] } });
      await db.collection("recordLinks").deleteMany({ fromRecordId: { $in: [h._id, d._id] } });
    }
  });

  test("D6: a link save racing a Connect column delete is refused 409 — no cell and no rows for the deleted key", { todo: "D6: setLinks re-reads the host board's columns inside the transaction" }, async () => {
    const { db, connection } = await world.fresh();
    const { host, target } = boards();
    const t = rec(target), h = rec(host, { client: [] });
    await db.collection("boards").insertMany([host, target]);
    await db.collection("records").insertMany([t, h]);
    const stale = { ...host, columns: host.columns.map((c) => ({ ...c })) }; // the board the link save validated against, before the delete committed
    // board-schema-service.deleteColumn: column gone, key retired, cells $unset, version bumped.
    await connection.withTransaction(async (session) => {
      await db.collection("boards").updateOne({ _id: host._id }, { $pull: { columns: { key: "client" } }, $push: { retiredColumns: { key: "client", type: "connect", at: new Date() } }, $inc: { version: 1 } }, { session });
      await db.collection("records").updateMany({ boardId: host._id }, { $unset: { "values.client": "" }, $inc: { version: 1 } }, { session });
    });
    const links = new RecordLinkService({ db, connection });
    const version = await versionOf(db, h._id);
    await assert.rejects(() => links.setLinks(stale, h._id, "client", [hex(t._id)], version), (e) => e.status === 409 && e.code === "CONFLICT");
    assert.equal(await cellOf(db, h._id), undefined, "D6: no cell written for the deleted key");
    assert.equal(await rowsTo(db, t._id), 0, "D6: no rows for the deleted key");
  });

  test(`board deletion ∥ link saves into the board (${ITERATIONS}×): the board job pulls every link that committed; none to its records remains`, { todo: "D1/D5 / C3.1-4: onBoardDeleted in the board-delete transaction + runCleanups" }, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    for (let i = 0; i < ITERATIONS; i += 1) {
      const { host, target } = boards();
      const ts = [rec(target), rec(target)], h = rec(host, { client: [] });
      await db.collection("boards").insertMany([host, target]);
      await db.collection("records").insertMany([...ts, h]);
      const links = new RecordLinkService({ db, connection });
      await Promise.allSettled([
        (async () => { await jitter(); return links.setLinks(host, h._id, "client", ts.map((t) => hex(t._id)), 1); })(),
        (async () => { await jitter(); return connection.withTransaction(async (session) => {
          await db.collection("records").deleteMany({ boardId: target._id }, { session });
          await db.collection("boards").deleteOne({ _id: target._id }, { session });
          await links.onBoardDeleted(target._id, { session, actor: ACTOR });
        }); })()
      ]);
      await requireMethod(links, "runCleanups")({ until: "idle" });
      assert.equal(await cellsPointingAt(db, ts.map((t) => t._id)), 0, `iteration ${i}`);
      assert.equal(await rowsToBoard(db, target._id), 0);
    }
  });

  test("workspace deletion ∥ link saves from another workspace: every board job runs; nothing points into the deleted workspace", { todo: "D7 / C3.1-4" }, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const a = boards(), b = boards();
    b.target.workspaceId = a.target.workspaceId; // two target boards in one workspace
    b.host.columns[1].link.boardId = hex(b.target._id);
    const ta = rec(a.target), tb = rec(b.target), ha = rec(a.host, { client: [] }), hb = rec(b.host, { client: [] });
    await db.collection("records").insertMany([ta, tb, ha, hb]);
    const links = new RecordLinkService({ db, connection });
    const ws = a.target.workspaceId;
    await Promise.allSettled([
      links.setLinks(a.host, ha._id, "client", [hex(ta._id)], 1),
      links.setLinks(b.host, hb._id, "client", [hex(tb._id)], 1),
      (async () => { await jitter(); return connection.withTransaction(async (session) => {
        for (const boardId of [a.target._id, b.target._id]) await links.onBoardDeleted(boardId, { session, actor: ACTOR });
        await db.collection("records").deleteMany({ workspaceId: ws }, { session });
      }); })()
    ]);
    await requireMethod(links, "runCleanups")({ until: "idle" });
    assert.equal(await cellsPointingAt(db, [ta._id, tb._id]), 0);
    assert.equal(await db.collection("recordLinks").countDocuments({}), 0);
  });

  test("cleanup job ∥ employee edits on the source records: every edit kept, every pull applied (WriteConflict → retry, never a lost update)", { todo: "C3.1-4: runCleanups" }, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target } = boards();
    const t = rec(target);
    await db.collection("records").insertOne(t);
    const links = new RecordLinkService({ db, connection, limits: { immediate: 5, batch: 4, pauseMS: 0 } });
    const hosts = await seedInbound(db, links, host, t, 20);
    await links.deleteRecord(target._id, t._id, { actor: ACTOR });
    await Promise.all([requireMethod(links, "runCleanups")({ until: "idle" }), ...hosts.map((h, i) => (async () => { await jitter(); return employeeEdit(db, connection, h._id, () => ({ "values.serial": `e${i}` })); })())]);
    const docs = await db.collection("records").find({ _id: { $in: hosts.map((h) => h._id) } }).toArray();
    for (const [i, h] of hosts.entries()) { const d = docs.find((x) => x._id.equals(h._id)); assert.equal(d.values.serial, `e${i}`); assert.deepEqual(d.values.client, []); assert.equal(d.version, 3); }
  });

  test("two workers ∥ one job ∥ employee edits: no double processing, no lost update", { todo: "C3.1-4: lease" }, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target } = boards();
    const t = rec(target);
    await db.collection("records").insertOne(t);
    const mk = (workerId) => new RecordLinkService({ db, connection, workerId, limits: { immediate: 5, batch: 3, pauseMS: 0 } });
    const hosts = await seedInbound(db, mk("seed"), host, t, 17);
    await mk("w0").deleteRecord(target._id, t._id, { actor: ACTOR });
    await Promise.all([requireMethod(mk("w1"), "runCleanups")({ until: "idle" }), requireMethod(mk("w2"), "runCleanups")({ until: "idle" }), employeeEdit(db, connection, hosts[0]._id, () => ({ "values.serial": "kept" }))]);
    assert.equal((await db.collection("records").findOne({ _id: hosts[0]._id })).values.serial, "kept");
    assert.equal(await db.collection("activities").countDocuments({ recordId: { $in: hosts.map((h) => h._id) } }), 17);
  });

  test("reconcile --apply ∥ a running job: rows covered by the job are reported `pending`, not drift, and never repaired", { todo: "C3.1-4: reconcile pending" }, async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const { host, target } = boards();
    const t = rec(target);
    await db.collection("records").insertOne(t);
    const links = new RecordLinkService({ db, connection, limits: { immediate: 5, batch: 5, pauseMS: 0 } });
    await seedInbound(db, links, host, t, 12);
    await links.deleteRecord(target._id, t._id, { actor: ACTOR });
    const report = await links.reconcile(host);
    assert.equal(report.pending, 12);
    assert.equal(report.missing, 0);
    assert.equal(report.extra, 0);
    await links.reconcile(host, { apply: true });
    assert.equal(await rowsTo(db, t._id), 12, "reconcile leaves the job's rows to the job");
    await Promise.all([links.reconcile(host, { apply: true }), requireMethod(links, "runCleanups")({ until: "idle" })]);
    assert.equal(await rowsTo(db, t._id), 0);
    assert.deepEqual(await links.reconcile(host), { scanned: 12, missing: 0, extra: 0, pending: 0, applied: false });
    assert.equal(await db.collection(CLEANUPS).countDocuments({ phase: { $ne: "done" } }), 0);
  });
});
