// F2 (review of the Connect-on-R5 merge, owner decision 2026-12-07, option A): Connect's delete, move and link-setting paths use
// R5's record-version rule (conversion/record-version.js) instead of an exact version compare.
//   ACCEPTED: only conversion writes to OTHER columns happened since the person's read (conversionRun covers every version since).
//   REFUSED (409, nothing written): a person's change since the read; a conversion of the very column a link write names; a move
//   whose originals changed (by anyone, a conversion included) after the copies were built (pinned to the version read).
// Permission refusals are unchanged by the rule (checked before any version question).
// Local test MongoDB only (127.0.0.1:27027; throwaway databases; skipped when not running; never server/.env). Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const W = require("./support/connect-cleanup-world");
const { createDataLayer } = require("../src/data-layer");
const { RecordLinkService } = require("../src/relations/record-links");
const { RelatedService } = require("../src/services/related-service");
const { moveRecords } = require("../src/services/record-move");
const { conversionWrite } = require("../src/conversion/record-version");

const { hex, fakeCtx } = W;
const ACTOR = Object.freeze({ ...W.ACTOR, kind: "entra" });
const SERIAL = { key: "serial", type: "text", label: "Item", required: true };
const board = (name, columns, ws = new ObjectId()) => ({ _id: new ObjectId(), workspaceId: ws, name, version: 1, columns: [SERIAL, ...columns], groups: [{ id: "g_main", name: "Main" }], archived: false });
const connect = (key, target, label = key) => ({ key, type: "connect", label, multiple: true, link: { boardId: hex(target._id) } });
const rec = (b, values = {}, over = {}) => ({ _id: new ObjectId(), boardId: b._id, workspaceId: b.workspaceId, values: { serial: "x", ...values }, groupId: "g_main", position: 0, archived: false, pinned: false, version: 1, createdAt: new Date(), updatedAt: new Date(), ...over });

describe("F2: Connect paths follow R5's record-version rule (local test MongoDB)", { concurrency: false }, async () => {
  const world = await W.openWorld({ prefix: "f2" });
  if (!world) { test("local test instance not running: SKIPPED, nothing proven here", { skip: true }, () => {}); return; }
  before(() => world.connect());
  after(() => world.close());

  const setup = async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const dl = createDataLayer({ connection, logger: { error() {}, warn() {}, info() {}, log() {} } });
    const links = new RecordLinkService({ db, connection, limits: { pauseMS: 0 } });
    dl.attachRecordLinks(links);
    const T = board("Targets", []);
    const S = board("Source", [{ key: "note", type: "text", label: "Note" }, connect("client", T, "Client")]);
    const D = board("Dest", [{ key: "note", type: "text", label: "Note" }, connect("client", T, "Client")]);
    await db.collection("boards").insertMany([T, S, D]);
    const t1 = rec(T, { serial: "t1" }), t2 = rec(T, { serial: "t2" });
    const s1 = rec(S, { serial: "s1", note: "before", client: [hex(t1._id)] }), s2 = rec(S, { serial: "s2", note: "two" });
    await db.collection("records").insertMany([t1, t2, s1, s2]);
    await links.reconcile(S, { apply: true });
    const related = new RelatedService({ repos: dl.services.records.repos, access: null, relations: null, broken: true });
    const recs = db.collection("records");
    // A conversion's write of `key` exactly as the engine records it (conversionWrite: version + 1, conversionRun extended/started).
    const convert = async (doc, key, value) => {
      const cur = await recs.findOne({ _id: doc._id });
      const w = conversionWrite(cur, key);
      const r = await recs.updateOne({ _id: doc._id, ...w.filter }, { $set: { ...w.set, [`values.${key}`]: value }, $inc: { version: 1 } });
      assert.equal(r.modifiedCount, 1);
    };
    // A person's write (no conversionRun change): moves version past run.to, which ends any run.
    const edit = async (doc, key, value) => { const r = await recs.updateOne({ _id: doc._id }, { $set: { [`values.${key}`]: value }, $inc: { version: 1 } }); assert.equal(r.modifiedCount, 1); };
    const move = (items, { ctx = fakeCtx([T, S, D]) } = {}) => moveRecords({ records: dl.services.records, links, related, ctx, source: S, target: D, items, actor: ACTOR, people: { everyone: true } });
    const snapshot = async () => ({ records: await recs.find({}, { projection: { _id: 1, version: 1, values: 1, boardId: 1, conversionRun: 1 } }).sort({ _id: 1 }).toArray(), activity: await db.collection("activities").countDocuments() });
    return { db, dl, links, T, S, D, t1, t2, s1, s2, recs, convert, edit, move, snapshot };
  };
  const refused409 = (e) => e.status === 409 && e.code === "CONFLICT";

  // ---- Move (record-move.js: R5 pre-check; originals pinned to the version the copies were built from)
  test("move ACCEPTED after a conversion-only change since the mover's read; the copy carries the CONVERTED value", async () => {
    const w = await setup();
    await w.convert(w.s1, "note", "CONVERTED");
    const r = await w.move([{ id: w.s1._id, expectedVersion: 1 }]);
    assert.equal(r.moved.length, 1);
    const copy = await w.recs.findOne({ _id: new ObjectId(r.moved[0].to) });
    assert.equal(copy.values.note, "CONVERTED", "never the value the mover saw before the conversion");
    assert.deepEqual(copy.values.client, [hex(w.t1._id)]);
    assert.equal(await w.recs.countDocuments({ _id: w.s1._id }), 0, "original deleted");
  });

  test("move REFUSED after a person's change since the read (also after a conversion run): 409, nothing written", async () => {
    for (const arrange of [async (w) => w.edit(w.s1, "note", "someone"), async (w) => { await w.convert(w.s1, "note", "C"); await w.edit(w.s1, "serial", "renamed"); }]) {
      const w = await setup();
      await arrange(w);
      const before = await w.snapshot();
      await assert.rejects(w.move([{ id: w.s1._id, expectedVersion: 1 }]), refused409);
      assert.deepEqual(await w.snapshot(), before, "nothing written");
    }
  });

  test("move originals are PINNED: deleteRecords({ pinned }) deletes nothing once the record changed after the read, even by a conversion", async () => {
    const w = await setup();
    const read = await w.recs.findOne({ _id: w.s1._id });
    await w.convert(w.s1, "note", "CONVERTED"); // between the move's read and its transaction
    const r = await w.links.deleteRecords(w.S._id, [w.s1._id], { pinned: new Map([[hex(w.s1._id), read.version]]) });
    assert.equal(r.deleted, 0);
    assert.equal(await w.recs.countDocuments({ _id: w.s1._id }), 1, "kept: its copy would have held the pre-conversion value");
    await assert.rejects(() => w.links.deleteRecords(w.S._id, [w.s1._id], { versions: new Map(), pinned: new Map() }), TypeError);
  });

  test("END TO END: a write landing between the move's read and its transaction (a conversion's or a person's) refuses the move; no stale copy, nothing lost", async () => {
    for (const late of [async (w) => w.convert(w.s1, "note", "LATE-CONVERTED"), async (w) => w.edit(w.s1, "note", "late person")]) {
      const w = await setup();
      const through = w.links.onDeletion.bind(w.links);
      // moveRecords has read the originals and built the copies; the write lands just before its transaction starts.
      w.links.onDeletion = async (...args) => { await late(w); return through(...args); };
      await assert.rejects(w.move([{ id: w.s1._id, expectedVersion: 1 }]), refused409);
      const original = await w.recs.findOne({ _id: w.s1._id });
      assert.ok(original, "the original (holding the late value) is kept");
      assert.match(String(original.values.note), /^late person$|^LATE-CONVERTED$/);
      assert.equal(await w.recs.countDocuments({ boardId: w.D._id }), 0, "no copy on the destination");
    }
  });

  test("move permission refusals are unchanged by the rule (restricted Connect values → 403 even when versions are acceptable)", async () => {
    const w = await setup();
    await w.convert(w.s1, "note", "CONVERTED");
    const before = await w.snapshot();
    const ctx = fakeCtx([w.T, w.S, w.D], { visible: (b) => hex(b._id) !== hex(w.T._id) });
    await assert.rejects(w.move([{ id: w.s1._id, expectedVersion: 1 }], { ctx }), (e) => e.status === 403);
    assert.deepEqual(await w.snapshot(), before);
  });

  // ---- Bulk delete with Connect on (record-service deleteManyNow → recordLinks.deleteRecords({ versions }))
  test("bulk delete ACCEPTED after conversion-only changes; REFUSED (409, nothing deleted) when any record had a person's change", async () => {
    const w = await setup();
    await w.convert(w.s1, "note", "CONVERTED");
    const ok = await w.dl.services.records.deleteMany(w.S._id, { records: [{ id: hex(w.s1._id), expectedVersion: 1 }] }, ACTOR);
    assert.equal(ok.deleted, 1);
    assert.equal(await w.recs.countDocuments({ _id: w.s1._id }), 0);

    const w2 = await setup();
    await w2.convert(w2.s1, "note", "CONVERTED");
    await w2.edit(w2.s2, "note", "someone");
    const before = await w2.snapshot();
    await assert.rejects(w2.dl.services.records.deleteMany(w2.S._id, { records: [{ id: hex(w2.s1._id), expectedVersion: 1 }, { id: hex(w2.s2._id), expectedVersion: 1 }] }, ACTOR), refused409);
    assert.deepEqual(await w2.snapshot(), before, "the whole batch is refused: the conversion-only record is not deleted either");
  });

  // ---- Single delete with Connect on (record-service delete → recordLinks.deleteRecord({ expectedVersion }))
  test("single delete ACCEPTED after a conversion-only change; REFUSED after a person's change (409, record kept)", async () => {
    const w = await setup();
    await w.convert(w.s1, "note", "CONVERTED");
    await w.dl.services.records.delete(w.s1._id, 1, ACTOR);
    assert.equal(await w.recs.countDocuments({ _id: w.s1._id }), 0);

    await w.edit(w.s2, "note", "someone");
    const before = await w.snapshot();
    await assert.rejects(w.dl.services.records.delete(w.s2._id, 1, ACTOR), refused409);
    assert.deepEqual(await w.snapshot(), before);
  });

  // ---- Link setting (RecordLinkService.setLinks: R5 rule naming the column; write pinned to the version read)
  test("setLinks ACCEPTED after a conversion of ANOTHER column; REFUSED after a person's change or a conversion of the SAME column", async () => {
    const w = await setup();
    await w.convert(w.s1, "note", "CONVERTED");
    const r = await w.links.setLinks(w.S, w.s1._id, "client", [hex(w.t1._id), hex(w.t2._id)], 1, { actor: ACTOR });
    assert.deepEqual(r.record.values.client, [hex(w.t1._id), hex(w.t2._id)]);
    assert.equal(r.record.values.note, "CONVERTED", "the converted cell is kept");
    assert.equal(r.record.version, 3);

    for (const arrange of [async (x) => x.edit(x.s1, "note", "someone"), async (x) => x.convert(x.s1, "client", [])]) {
      const x = await setup();
      await arrange(x);
      const before = await x.snapshot();
      await assert.rejects(x.links.setLinks(x.S, x.s1._id, "client", [hex(x.t2._id)], 1, { actor: ACTOR }), refused409);
      assert.deepEqual(await x.snapshot(), before, "stale link setting: nothing written");
    }
  });
});
