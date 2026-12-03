// C3.1-4 server-side record move (services/record-move.js, doc 25 §19.4 row 8, §17 finding 6) on the local test MongoDB: relationship
// integrity in ONE transaction through the single writer — source + destination permissions, column compatibility, no unauthorized
// linked value ever copied, carried links (archived kept, deleted dropped, every ID guarded), the inbound links of the old IDs pulled,
// recordLinks rows = cells, activity IDs only — and refusals that write nothing; concurrency with deletes and employee edits.
// Local test MongoDB only (127.0.0.1:27027; throwaway databases; skipped when not running; never server/.env). Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const W = require("./support/connect-cleanup-world");
const { createDataLayer } = require("../src/data-layer");
const { RecordLinkService, COLLECTION } = require("../src/relations/record-links");
const { RelatedService } = require("../src/services/related-service");
const { moveRecords, moveValues } = require("../src/services/record-move");

const { hex, fakeCtx } = W;
const ACTOR = Object.freeze({ ...W.ACTOR, kind: "entra" });
const ITER = Number(process.env.JARC_CLEANUP_RACE_ITERATIONS || 25);
const SPREAD = 60; // ms: the other writer starts somewhere across the move's preparation and transaction (both orders occur)
const SERIAL = { key: "serial", type: "text", label: "Item", required: true };

const board = (name, columns, ws = new ObjectId()) => ({ _id: new ObjectId(), workspaceId: ws, name, version: 1, columns: [SERIAL, ...columns], groups: [{ id: "g_main", name: "Main" }], archived: false });
const connect = (key, target, label = key) => ({ key, type: "connect", label, multiple: true, link: { boardId: hex(target._id) } });
const rec = (b, values = {}, over = {}) => ({ _id: new ObjectId(), boardId: b._id, workspaceId: b.workspaceId, values: { serial: "x", ...values }, groupId: "g_main", position: 0, archived: false, pinned: false, version: 1, createdAt: new Date(), updatedAt: new Date(), ...over });

describe("C3.1-4 server-side record move (local test MongoDB)", { concurrency: false }, async () => {
  test("moveValues (pure): compatible columns only; Connect must link the SAME board; Mirror never copied; files refused", () => {
    const T = board("T", []), O = board("O", []);
    const S = board("S", [{ key: "note", type: "text", label: "Note" }, connect("client", T), { key: "m", type: "mirror", label: "M", mirror: { via: "client", column: "serial", show: "count" } }]);
    const ok = board("D", [{ key: "note", type: "text", label: "Note" }, connect("client", T)]);
    const doc = rec(S, { note: "n", client: [hex(new ObjectId())], m: "" });
    assert.deepEqual(Object.keys(moveValues(S, ok, [doc])[0].values).sort(), ["client", "note", "serial"]);
    assert.throws(() => moveValues(S, board("D", [connect("client", O)]), [doc]), (e) => e.details?.reason === "move-relation-mismatch");
    assert.throws(() => moveValues(S, board("D", [connect("client", T)]), [doc]), (e) => e.details?.reason === "move-columns" && e.details.columns.includes("note"));
    assert.throws(() => moveValues(S, board("D", [{ key: "note", type: "text" }, { key: "client", type: "text" }]), [doc]), (e) => e.details?.reason === "move-relation-mismatch");
    const F = board("F", [{ key: "files", type: "files", label: "Files" }]);
    assert.throws(() => moveValues(F, board("D", [{ key: "files", type: "files" }]), [rec(F, { files: [{ id: "a" }] })]), (e) => e.details?.reason === "move-files");
  });

  const world = await W.openWorld({ prefix: "mv" });
  if (!world) { test("local test instance not running: SKIPPED, nothing proven here", { skip: true }, () => {}); return; }
  before(() => world.connect());
  after(() => world.close());

  // T (targets) ← S.client, D.client; X.src → S (links INTO the records being moved).
  const setup = async ({ destColumns = null, pause = null } = {}) => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const dl = createDataLayer({ connection, logger: { error() {}, warn() {}, info() {}, log() {} } });
    const links = new RecordLinkService({ db, connection, limits: { pauseMS: 0 }, pause });
    dl.attachRecordLinks(links);
    const T = board("Targets", []);
    const S = board("Source", [{ key: "note", type: "text", label: "Note" }, connect("client", T, "Client")]);
    const D = board("Dest", destColumns ? destColumns(T) : [{ key: "note", type: "text", label: "Note" }, connect("client", T, "Client")]);
    const X = board("Elsewhere", [connect("src", S, "Source link")]);
    await db.collection("boards").insertMany([T, S, D, X]);
    const t1 = rec(T, { serial: "t1" }), t2 = rec(T, { serial: "t2" }), tA = rec(T, { serial: "tA" }, { archived: true });
    const s1 = rec(S, { serial: "s1", note: "first", client: [hex(t1._id), hex(t2._id), hex(tA._id)] }), s2 = rec(S, { serial: "s2", client: [hex(t1._id)] });
    const x1 = rec(X, { serial: "x1", src: [hex(s1._id)] });
    await db.collection("records").insertMany([t1, t2, tA, s1, s2, x1]);
    for (const b of [S, X]) await links.reconcile(b, { apply: true }); // rows from the cells
    const related = new RelatedService({ repos: dl.services.records.repos, access: null, relations: null, broken: true });
    const move = (ids, { ctx = fakeCtx([T, S, D, X]), versions = null, target = D } = {}) => moveRecords({ records: dl.services.records, links, related, ctx, source: S, target, items: ids.map((d) => ({ id: d._id, expectedVersion: versions?.get(hex(d._id)) ?? d.version })), actor: ACTOR, people: { everyone: true } });
    const clean = async () => { for (const b of [S, D, X]) { const r = await links.reconcile(b); assert.equal(r.missing + r.extra, 0, `rows = cells on ${b.name}: ${JSON.stringify(r)}`); } };
    const snapshot = async () => ({ records: await db.collection("records").find({}, { projection: { _id: 1, version: 1, values: 1, boardId: 1 } }).sort({ _id: 1 }).toArray(), rows: await db.collection(COLLECTION).countDocuments(), activity: await db.collection("activities").countDocuments(), jobs: await db.collection(W.CLEANUPS).countDocuments() });
    return { db, dl, links, T, S, D, X, t1, t2, tA, s1, s2, x1, move, clean, snapshot };
  };

  test("move: one transaction — new IDs on the destination with their links CARRIED (archived kept), originals gone, inbound links of the old IDs pulled, rows = cells, activity IDs only", async () => {
    const w = await setup();
    const r = await w.move([w.s1, w.s2]);
    assert.equal(r.moved.length, 2);
    assert.deepEqual(r.moved.map((m) => m.from), [hex(w.s1._id), hex(w.s2._id)]);
    assert.equal(await w.db.collection("records").countDocuments({ _id: { $in: [w.s1._id, w.s2._id] } }), 0, "originals deleted");
    const [n1, n2] = await Promise.all(r.moved.map((m) => w.db.collection("records").findOne({ _id: new ObjectId(m.to) })));
    assert.equal(hex(n1.boardId), hex(w.D._id));
    assert.deepEqual(n1.values.client, [hex(w.t1._id), hex(w.t2._id), hex(w.tA._id)], "the archived linked record is kept: it was already linked (archive is not deletion)");
    assert.equal(n1.values.note, "first");
    assert.deepEqual(n2.values.client, [hex(w.t1._id)]);
    assert.deepEqual(r.dropped, {});
    assert.deepEqual(await W.cellOf(w.db, w.x1._id, "src"), [], "the link INTO the old record is pulled (its column links the old board: can't be re-pointed)");
    assert.equal(await W.versionOf(w.db, w.x1._id), 2);
    assert.equal(r.pulledByBoard.get(hex(w.X._id)), 1);
    assert.equal(await w.db.collection(COLLECTION).countDocuments({ $or: [{ fromRecordId: { $in: [w.s1._id, w.s2._id] } }, { toRecordId: { $in: [w.s1._id, w.s2._id] } }] }), 0, "no row of an old ID left");
    assert.equal(await w.db.collection(COLLECTION).countDocuments({ fromBoardId: w.D._id }), 4, "rows of the copies written by the single writer");
    await w.clean();
    const acts = await w.db.collection("activities").find({}).toArray();
    assert.deepEqual(acts.filter((a) => a.action === "record.deleted").map((a) => a.summary), ["Moved to another board", "Moved to another board"]);
    assert.deepEqual(acts.filter((a) => a.action === "record.created").map((a) => a.summary), ["Moved from another board", "Moved from another board"]);
    const pulled = acts.find((a) => a.action === "record.updated");
    assert.equal(pulled.summary, "Linked record moved");
    assert.deepEqual(pulled.changes, [{ field: "values.src", from: [hex(w.s1._id)], to: [] }], "IDs only");
    assert.doesNotMatch(JSON.stringify(acts), /"first"|"s1"|"t1"|"x1"/, "no names or values in any entry");
    assert.equal(await w.db.collection(W.CLEANUPS).countDocuments(), 0, "fits the immediate limit: no job");
  });

  test("carried IDs of deleted records are DROPPED (tolerant, counted in droppedLinks), never re-linked", async () => {
    const w = await setup();
    await w.db.collection("records").deleteOne({ _id: w.t2._id }); // deleted without cleanup (pre-C3.1 data)
    const r = await w.move([w.s1]);
    const n1 = await w.db.collection("records").findOne({ _id: new ObjectId(r.moved[0].to) });
    assert.deepEqual(n1.values.client, [hex(w.t1._id), hex(w.tA._id)]);
    assert.deepEqual(r.dropped, { client: 1 });
    assert.equal(await W.rowsTo(w.db, w.t2._id), 0, "s1's own (dangling) row to t2 went with s1; the copy has none");
  });

  for (const [name, arrange, check] of [
    ["destination Connect links ANOTHER board → 400 move-relation-mismatch", { destColumns: () => [{ key: "note", type: "text", label: "Note" }, { key: "client", type: "connect", label: "Client", multiple: true, link: { boardId: hex(new ObjectId()) } }] }, (e) => e.status === 400 && e.details?.reason === "move-relation-mismatch"],
    ["destination lacks a column holding a value → 400 move-columns (keys only)", { destColumns: (T) => [connect("client", T, "Client")] }, (e) => e.status === 400 && e.details?.reason === "move-columns" && e.details.columns.join() === "note"]
  ]) {
    test(`refused, nothing written: ${name}`, async () => {
      const w = await setup(arrange);
      const before = await w.snapshot();
      await assert.rejects(w.move([w.s1]), check);
      assert.deepEqual(await w.snapshot(), before);
    });
  }

  test("refused, nothing written: a Connect column the mover can't open holds a value (403, no IDs / names in the error) — links are never copied or silently lost", async () => {
    const w = await setup();
    const before = await w.snapshot();
    const ctx = fakeCtx([w.T, w.S, w.D, w.X], { visible: (b) => b.name !== "Targets" });
    await assert.rejects(w.move([w.s1], { ctx }), (e) => e.status === 403 && !JSON.stringify({ m: e.message, d: e.details }).match(new RegExp(`${hex(w.t1._id)}|${hex(w.T._id)}|Targets`)));
    assert.deepEqual(await w.snapshot(), before);
    // A record WITHOUT a value in that column moves (nothing of the restricted board is copied or lost).
    await w.db.collection("records").updateOne({ _id: w.s2._id }, { $set: { "values.client": [] } });
    await w.links.reconcile(w.S, { apply: true });
    const r = await w.move([{ ...w.s2 }], { ctx });
    assert.equal(r.moved.length, 1);
  });

  test("refused, nothing written: stale version (409), same board (400), a record with updates (400 move-comments), archived destination (400)", async () => {
    const w = await setup();
    const before = await w.snapshot();
    await assert.rejects(w.move([w.s1], { versions: new Map([[hex(w.s1._id), 7]]) }), (e) => e.status === 409);
    await assert.rejects(w.move([w.s1], { target: w.S }), (e) => e.details?.reason === "move-same-board");
    await assert.rejects(w.move([w.s1], { target: { ...w.D, archived: true } }), (e) => e.details?.reason === "move-archived");
    // Review 32 M-2: a board in an archived workspace counts as archived (checked before and again inside the transaction).
    await w.db.collection("workspaces").insertOne({ _id: w.D.workspaceId, name: "Dest space", archived: true });
    await assert.rejects(w.move([w.s1]), (e) => e.details?.reason === "move-archived" && e.details.archived === "workspace");
    await w.db.collection("workspaces").deleteOne({ _id: w.D.workspaceId });
    // ... and archived after the first check, before the transaction: the in-transaction read refuses it.
    const write = w.links.write.bind(w.links);
    w.links.write = async (fn, ...rest) => { await w.db.collection("workspaces").updateOne({ _id: w.D.workspaceId }, { $set: { name: "Dest space", archived: true } }, { upsert: true }); return write(fn, ...rest); };
    await assert.rejects(w.move([w.s1]), (e) => e.details?.reason === "move-archived" && e.details.archived === "workspace");
    w.links.write = write;
    await w.db.collection("workspaces").deleteOne({ _id: w.D.workspaceId });
    assert.deepEqual(await w.snapshot(), before);
    await w.db.collection("comments").insertOne({ _id: new ObjectId(), boardId: w.S._id, recordId: w.s1._id, body: "hi", deletedAt: null });
    await assert.rejects(w.move([w.s1]), (e) => e.details?.reason === "move-comments");
    assert.equal(await w.db.collection("records").countDocuments({ boardId: w.D._id }), 0);
  });

  test("destination board deleted between the checks and the transaction → 404 inside the transaction (board guard), nothing written", async () => {
    const w = await setup();
    await w.db.collection("boards").deleteOne({ _id: w.D._id }); // the caller's D (read before) is now stale
    const before = await w.snapshot();
    await assert.rejects(w.move([w.s1]), (e) => e.status === 404);
    assert.deepEqual(await w.snapshot(), before);
  });

  test("broken source column (its linked board was deleted, C3.0-a): its dead IDs are dropped SILENTLY (no droppedLinks count, M-4), the rest moves", async () => {
    const w = await setup();
    await w.db.collection("boards").deleteOne({ _id: w.T._id });
    const r = await w.move([w.s1], { ctx: fakeCtx([w.S, w.D, w.X]) });
    const n1 = await w.db.collection("records").findOne({ _id: new ObjectId(r.moved[0].to) });
    assert.ok(!(n1.values.client || []).length);
    assert.deepEqual(r.dropped, {}, "review 32 M-4: no count for a broken column (doc 17: no count for a column the mover can't read)");
    assert.deepEqual(r.movedTogether, {});
  });

  test("review 32 M-1: links BETWEEN records moved together (a column linking the source board) are removed with their own count (movedTogether), not as links to deleted records", async () => {
    const { db, connection } = await world.fresh({ cleanups: true });
    const dl = createDataLayer({ connection, logger: { error() {}, warn() {}, info() {}, log() {} } });
    const links = new RecordLinkService({ db, connection, limits: { pauseMS: 0 } });
    dl.attachRecordLinks(links);
    const S = board("Source", []);
    S.columns.push(connect("peer", S, "Peer"));
    const D = board("Dest", [connect("peer", S, "Peer")]);
    await db.collection("boards").insertMany([S, D]);
    const s2 = rec(S, { serial: "s2" }), s3 = rec(S, { serial: "s3" }), s1 = rec(S, { serial: "s1", peer: [hex(s2._id), hex(s3._id)] });
    await db.collection("records").insertMany([s1, s2, s3]);
    await links.reconcile(S, { apply: true });
    const related = new RelatedService({ repos: dl.services.records.repos, access: null, relations: null, broken: true });
    const r = await moveRecords({ records: dl.services.records, links, related, ctx: fakeCtx([S, D]), source: S, target: D, items: [s1, s2].map((d) => ({ id: d._id, expectedVersion: d.version })), actor: ACTOR, people: { everyone: true } });
    const n1 = await db.collection("records").findOne({ _id: new ObjectId(r.moved[0].to) });
    assert.deepEqual(n1.values.peer, [hex(s3._id)], "the link to the co-moved s2 is removed; the link to s3 (still on the source board) is carried");
    assert.deepEqual(r.movedTogether, { peer: 1 });
    assert.deepEqual(r.dropped, {}, "not counted as a link to a deleted record");
    for (const b of [S, D]) { const c = await links.reconcile(b); assert.equal(c.missing + c.extra, 0); }
  });

  test(`concurrency (${ITER}×): move ∥ delete of a linked target record — never a committed link to a record whose delete committed first; rows = cells`, async (t) => {
    const outcomes = { moveFirst: 0, deleteFirst: 0, moveRefused: 0 };
    for (let i = 0; i < ITER; i += 1) {
      const w = await setup();
      const [m, d] = await Promise.allSettled([
        w.move([w.s1]),
        (async () => { await new Promise((res) => setTimeout(res, Math.random() * SPREAD)); return w.links.deleteRecord(w.T._id, w.t1._id, { expectedVersion: 1, actor: ACTOR }); })()
      ]);
      assert.equal(d.status, "fulfilled", String(d.reason));
      if (m.status === "rejected") { assert.ok([409].includes(m.reason?.status), String(m.reason)); outcomes.moveRefused += 1; }
      const holders = await w.db.collection("records").countDocuments({ "values.client": hex(w.t1._id) });
      assert.equal(holders, 0, "no cell anywhere still links the deleted record");
      assert.equal(await W.rowsTo(w.db, w.t1._id), 0);
      if (m.status === "fulfilled") { const n1 = await w.db.collection("records").findOne({ _id: new ObjectId(m.value.moved[0].to) }); if (m.value.dropped.client) outcomes.deleteFirst += 1; else outcomes.moveFirst += 1; assert.ok(!n1.values.client.includes(hex(w.t1._id))); }
      await w.clean();
    }
    assert.equal(outcomes.moveFirst + outcomes.deleteFirst + outcomes.moveRefused, ITER, JSON.stringify(outcomes));
    t.diagnostic(`outcomes ${JSON.stringify(outcomes)}`);
  });

  test(`review 32 M-3 concurrency (${ITER}×): move ∥ an update (comment) posted on the moved record — never a committed update left on the deleted old ID`, async (t) => {
    const outcomes = { moveFirst: 0, commentFirst: 0 };
    for (let i = 0; i < ITER; i += 1) {
      const w = await setup();
      const [m, c] = await Promise.allSettled([
        w.move([w.s1]),
        (async () => { await new Promise((res) => setTimeout(res, Math.random() * SPREAD)); return w.dl.services.comments.create(ACTOR, { record: w.s1, board: w.S }, { body: "posted during the move" }); })()
      ]);
      const onOld = await w.db.collection("comments").countDocuments({ recordId: w.s1._id });
      const oldExists = await w.db.collection("records").countDocuments({ _id: w.s1._id });
      assert.equal([m, c].filter((x) => x.status === "fulfilled").length, 1, `exactly one wins: ${m.status} ${m.reason || ""} / ${c.status} ${c.reason || ""}`);
      if (m.status === "fulfilled") { outcomes.moveFirst += 1; assert.equal(c.reason?.status, 404, String(c.reason)); assert.equal(onOld, 0, "no update on the deleted old ID"); assert.equal(oldExists, 0); }
      else { outcomes.commentFirst += 1; assert.equal(m.reason?.details?.reason, "move-comments", String(m.reason)); assert.equal(onOld, 1); assert.equal(oldExists, 1); assert.equal(await w.db.collection("records").countDocuments({ boardId: w.D._id }), 0); }
      await w.clean();
    }
    t.diagnostic(`outcomes ${JSON.stringify(outcomes)}`);
  });

  test(`concurrency (${ITER}×): move ∥ an employee edit of the moved record — exactly one wins; a moved copy never loses a committed edit`, async (t) => {
    let moved = 0, edited = 0;
    for (let i = 0; i < ITER; i += 1) {
      const w = await setup();
      const [m, e] = await Promise.allSettled([
        w.move([w.s1]),
        (async () => { await new Promise((res) => setTimeout(res, Math.random() * SPREAD / 3)); return w.dl.services.records.update(w.s1._id, { expectedVersion: 1, values: { note: "edited" } }, ACTOR, { everyone: true }); })()
      ]);
      assert.equal([m, e].filter((x) => x.status === "fulfilled").length, 1, `exactly one wins: ${m.status}/${e.status} ${m.reason || ""} ${e.reason || ""}`);
      if (m.status === "fulfilled") { moved += 1; const n1 = await w.db.collection("records").findOne({ _id: new ObjectId(m.value.moved[0].to) }); assert.equal(n1.values.note, "first"); assert.equal(await w.db.collection("records").countDocuments({ _id: w.s1._id }), 0); }
      else { edited += 1; assert.equal((await w.db.collection("records").findOne({ _id: w.s1._id })).values.note, "edited"); assert.equal(await w.db.collection("records").countDocuments({ boardId: w.D._id }), 0); }
      await w.clean();
    }
    assert.equal(moved + edited, ITER);
    t.diagnostic(`moved ${moved} / edited ${edited}`);
  });
});
