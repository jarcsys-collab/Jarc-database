// TEST-ONLY fixture for the G4 conversion engine prototype (src/conversion/*): synthetic boards, a controllable clock, and
// the scenarios shared by the in-memory fake (tests/conversion-engine.test.js) and the local real MongoDB
// (tests/conversion-engine-mongo.test.js). Synthetic data only: option labels "a" / "b" / "c" and generated numbers.
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { COLLECTIONS } = require("../../src/db/bootstrap");
const { CONVERSION_COLLECTIONS: CC } = require("../../src/conversion/collections");
const { ConversionEngine, Crash } = require("../../src/conversion/engine");
const { GuardedRecordWriter, notePendingDefaults } = require("../../src/conversion/write-guard");

const ACTOR = Object.freeze({ userId: new ObjectId("64b000000000000000000001"), displayName: "Synthetic Admin" });
const LETTERS = ["a", "b", "c"];

function clock(start = Date.UTC(2026, 10, 26, 8, 0, 0)) {
  const c = { t: start, now: () => new Date(c.t), advance: (ms) => { c.t += ms; }, sleep: async (ms) => { c.t += ms; } };
  return c;
}

// cell(i): the stored value of record i (undefined = no value for the key).
async function makeBoard(db, { records = 250, column = { key: "kind", label: "Kind", type: "dropdown", options: [...LETTERS] }, cell = (i) => (i % 25 === 0 ? undefined : i % 10 === 0 ? "" : LETTERS[i % 3]), at = new Date(Date.UTC(2026, 9, 1)) } = {}) {
  const boardId = new ObjectId(), workspaceId = new ObjectId();
  const board = { _id: boardId, workspaceId, name: "Synthetic conversion board", columns: [{ key: "serial", label: "Item", type: "text", required: true }, { key: "note", label: "Note", type: "text" }, column], groups: [{ id: "grp_synth01", name: "Group", position: 1000 }], version: 1, createdAt: at, updatedAt: at };
  await db.collection(COLLECTIONS.boards).insertOne(board);
  const docs = Array.from({ length: records }, (_, i) => {
    const values = { serial: `Synthetic ${i}`, note: "" };
    const v = cell(i);
    if (v !== undefined) values[column.key] = v;
    return { _id: new ObjectId(), workspaceId, boardId, values, groupId: "grp_synth01", position: i * 1000, archived: false, pinned: false, createdBy: null, updatedBy: null, createdAt: at, updatedAt: at, version: 1 };
  });
  for (let i = 0; i < docs.length; i += 2000) await db.collection(COLLECTIONS.records).insertMany(docs.slice(i, i + 2000));
  return { boardId, workspaceId, key: column.key, ids: docs.map((d) => d._id), originals: docs.map((d) => d.values[column.key]) };
}

const BASE_OPTIONS = Object.freeze({ allowShortGrace: true, graceMs: 1000, pauseMs: 0, idlePauseMs: 0, batchSize: 100 });
const engineFor = (connection, c, { options = {}, instanceId = "instance-A", ...rest } = {}) => new ConversionEngine({ connection, now: c.now, sleep: c.sleep, instanceId, options: { ...BASE_OPTIONS, ...options }, ...rest });

const board = (db, id) => db.collection(COLLECTIONS.boards).findOne({ _id: id });
const cells = async (db, b) => { const rows = await db.collection(COLLECTIONS.records).find({ boardId: b.boardId }, { sort: { _id: 1 } }).toArray(); return new Map(rows.map((r) => [r._id.toHexString(), r])); };
const toMulti = (v) => (v === undefined ? undefined : v === "" ? [] : [v]);

async function startMulti(engine, db, b) {
  const preview = await engine.preview({ boardId: b.boardId, key: b.key, target: { type: "dropdown", multiple: true } });
  assert.equal(preview.allowed, true);
  const current = await board(db, b.boardId);
  return { preview, job: await engine.start({ boardId: b.boardId, key: b.key, target: { type: "dropdown", multiple: true }, expectedVersion: current.version, previewToken: preview.previewToken, actor: ACTOR }) };
}

// ---- Scenarios. env: { db, connection } (fresh database per scenario is not needed: every scenario makes its own board).
const scenarios = {
  async convertToDone({ db, connection }) {
    const c = clock(), b = await makeBoard(db), engine = engineFor(connection, c);
    const { preview, job } = await startMulti(engine, db, b);
    const changed = b.originals.filter((v) => v !== undefined).length;
    assert.equal(preview.rewrites, changed);
    assert.equal(preview.engine.path, "J");
    const locked = await board(db, b.boardId);
    assert.ok(locked.columnMeta[b.key].lock.jobId.equals(job._id));
    assert.equal(locked.columns.find((x) => x.key === b.key).multiple, undefined, "the old definition stays published while the job runs");
    const done = await engine.run(job._id);
    assert.equal(done.state, "done");
    assert.equal(done.active, undefined);
    assert.equal(done.counts.changed, changed);
    assert.equal(done.counts.total, b.ids.length);
    assert.equal(await db.collection(CC.backups).countDocuments({ jobId: job._id }), changed);
    const after = await board(db, b.boardId);
    assert.equal(after.columns.find((x) => x.key === b.key).multiple, true);
    assert.equal(after.columnMeta[b.key].lock, undefined);
    assert.equal(after.columnMeta[b.key].rev, 1);
    assert.equal(after.version, locked.version + 1);
    const rows = await cells(db, b);
    b.ids.forEach((id, i) => { const r = rows.get(id.toHexString()); assert.deepEqual(r.values[b.key], toMulti(b.originals[i])); assert.equal(r.version, b.originals[i] === undefined ? 1 : 2); });
    const activity = await db.collection(COLLECTIONS.activities).findOne({ boardId: b.boardId, action: "column.type_changed" });
    assert.match(activity.summary, /values rewritten/);
    const status = await engine.status(job._id);
    assert.equal(status.undoAvailable, true);
    assert.equal(status.percent, 100);
    return { b, job: done, engine, c };
  },

  async blockedLeavesEverything({ db, connection }) {
    const c = clock(), engine = engineFor(connection, c);
    const b = await makeBoard(db, { records: 120, column: { key: "qty", label: "Qty", type: "text" }, cell: (i) => (i === 7 ? "1,234" : i === 9 ? "00123" : String(i)) });
    const preview = await engine.preview({ boardId: b.boardId, key: b.key, target: { type: "number" } });
    assert.equal(preview.allowed, false);
    assert.equal(preview.incompatible, 2);
    assert.ok(preview.examples.every((e) => /^[9a,.]*$/.test(e)), "examples are masked");
    // A refused preview's token can never start a job (the token binds "allowed").
    await assert.rejects(engine.start({ boardId: b.boardId, key: b.key, target: { type: "number" }, previewToken: preview.previewToken, actor: ACTOR }), (e) => e.status === 400 && e.code === "CONVERSION_REFUSED");
    assert.equal(await db.collection(CC.jobs).countDocuments({ boardId: b.boardId }), 0);
    // Values that stop fitting AFTER an allowed preview (written by code that ignores the counter, e.g. an older release):
    // the check after the grace period blocks the job, nothing is written.
    await db.collection(COLLECTIONS.records).updateMany({ _id: { $in: [b.ids[7], b.ids[9]] } }, { $set: { "values.qty": "5" } });
    const ok = await engine.preview({ boardId: b.boardId, key: b.key, target: { type: "number" } });
    assert.equal(ok.allowed, true);
    await db.collection(COLLECTIONS.records).updateOne({ _id: b.ids[7] }, { $set: { "values.qty": "1,234" } });
    await db.collection(COLLECTIONS.records).updateOne({ _id: b.ids[9] }, { $set: { "values.qty": "00123" } });
    const job = await engine.start({ boardId: b.boardId, key: b.key, target: { type: "number" }, previewToken: ok.previewToken, actor: ACTOR });
    const end = await engine.run(job._id);
    assert.equal(end.state, "blocked");
    assert.equal(end.counts.unresolved, 2);
    assert.equal(end.reasons.leadingZero, 1);
    const after = await board(db, b.boardId);
    assert.equal(after.columns.find((x) => x.key === b.key).type, "text");
    assert.equal(after.columnMeta[b.key].lock, undefined);
    assert.equal(await db.collection(CC.backups).countDocuments({ jobId: job._id }), 0);
    const rows = await cells(db, b);
    b.ids.forEach((id, i) => assert.equal(rows.get(id.toHexString()).values[b.key], b.originals[i]));
  },

  // O9: a write to the converting column after the preview makes the START refuse (409 PREVIEW_STALE, nothing locked).
  async stalePreviewRefusedAtStart({ db, connection }) {
    const c = clock(), engine = engineFor(connection, c), writer = new GuardedRecordWriter({ connection });
    const b = await makeBoard(db, { records: 30, column: { key: "qty", label: "Qty", type: "text" }, cell: (i) => String(i) });
    const preview = await engine.preview({ boardId: b.boardId, key: b.key, target: { type: "number" } });
    await writer.update({ boardId: b.boardId, recordId: b.ids[3], expectedVersion: 1, values: { qty: "77" } });
    await assert.rejects(engine.start({ boardId: b.boardId, key: b.key, target: { type: "number" }, previewToken: preview.previewToken, actor: ACTOR }), (e) => e.status === 409 && e.code === "PREVIEW_STALE" && /Refresh the preview/.test(e.message));
    assert.equal(await db.collection(CC.jobs).countDocuments({ boardId: b.boardId }), 0);
    assert.equal((await board(db, b.boardId)).columnMeta.qty.lock, undefined);
    const fresh = await engine.preview({ boardId: b.boardId, key: b.key, target: { type: "number" } });
    assert.notEqual(fresh.previewToken, preview.previewToken);
    const job = await engine.start({ boardId: b.boardId, key: b.key, target: { type: "number" }, previewToken: fresh.previewToken, actor: ACTOR });
    assert.equal((await engine.run(job._id)).state, "done", "a refreshed preview starts");
  },

  // O9: edits of OTHER columns, new records without a value for the column, and deletions never make the preview stale.
  async otherWritesKeepThePreview({ db, connection }) {
    const c = clock(), engine = engineFor(connection, c), writer = new GuardedRecordWriter({ connection });
    const b = await makeBoard(db, { records: 30, column: { key: "qty", label: "Qty", type: "text" }, cell: (i) => String(i) });
    const preview = await engine.preview({ boardId: b.boardId, key: b.key, target: { type: "number" } });
    await writer.update({ boardId: b.boardId, recordId: b.ids[2], expectedVersion: 1, values: { note: "other column" } });
    await writer.create({ boardId: b.boardId, values: { serial: "Added after the preview", note: "" } });
    await db.collection(COLLECTIONS.records).deleteOne({ _id: b.ids[5] });
    await db.collection(COLLECTIONS.boards).updateOne({ _id: b.boardId }, { $set: { name: "Renamed board" }, $inc: { version: 1 } }); // board version moves
    const job = await engine.start({ boardId: b.boardId, key: b.key, target: { type: "number" }, previewToken: preview.previewToken, actor: ACTOR });
    // ... and during the grace period too (the old rule blocked any change of the board's records).
    await writer.update({ boardId: b.boardId, recordId: b.ids[4], expectedVersion: 1, values: { note: "during grace" } });
    await writer.create({ boardId: b.boardId, values: { serial: "Added during grace" } });
    const end = await engine.run(job._id);
    assert.equal(end.state, "done", JSON.stringify(end.reasons));
    assert.equal((await board(db, b.boardId)).columns.find((x) => x.key === "qty").type, "number");
  },

  // Defence in depth: the write counter moved under the lock (only code that ignores the lock can do that) → blocked.
  async counterMovedUnderLockBlocks({ db, connection }) {
    const c = clock(), engine = engineFor(connection, c);
    const b = await makeBoard(db, { records: 30, column: { key: "qty", label: "Qty", type: "text" }, cell: (i) => String(i) });
    const preview = await engine.preview({ boardId: b.boardId, key: b.key, target: { type: "number" } });
    const job = await engine.start({ boardId: b.boardId, key: b.key, target: { type: "number" }, previewToken: preview.previewToken, actor: ACTOR });
    await db.collection(COLLECTIONS.boards).updateOne({ _id: b.boardId }, { $inc: { "columnMeta.qty.writes": 1 } });
    const end = await engine.run(job._id);
    assert.equal(end.state, "blocked");
    assert.equal(end.reasons.PREVIEW_STALE, 1);
    assert.equal(await db.collection(CC.backups).countDocuments({ jobId: job._id }), 0, "nothing written");
  },

  async lockRefusesWritesToTheColumnOnly({ db, connection }) {
    const c = clock(), engine = engineFor(connection, c), b = await makeBoard(db, { records: 40 });
    const writer = new GuardedRecordWriter({ connection });
    const { job } = await startMulti(engine, db, b);
    await assert.rejects(writer.update({ boardId: b.boardId, recordId: b.ids[1], expectedVersion: 1, values: { [b.key]: "b" } }), (e) => e.status === 409 && e.code === "COLUMN_CONVERTING");
    await writer.update({ boardId: b.boardId, recordId: b.ids[1], expectedVersion: 1, values: { note: "other column" } });
    await assert.rejects(writer.create({ boardId: b.boardId, values: { serial: "New", [b.key]: "a" } }), (e) => e.code === "COLUMN_CONVERTING");
    await engine.run(job._id, { maxSteps: 3 }); // still locked mid-job
    await assert.rejects(writer.update({ boardId: b.boardId, recordId: b.ids[2], expectedVersion: 1, values: { [b.key]: "c" } }), (e) => e.code === "COLUMN_CONVERTING");
    assert.equal((await engine.run(job._id)).state, "done");
    const rec = (await cells(db, b)).get(b.ids[2].toHexString());
    await writer.update({ boardId: b.boardId, recordId: b.ids[2], expectedVersion: rec.version, values: { [b.key]: ["a", "b"] } }); // the new type
  },

  async crashMidBatchResumes({ db, connection }) {
    const c = clock(), b = await makeBoard(db, { records: 350 });
    let batches = 0;
    const a = engineFor(connection, c, { instanceId: "instance-A", faults: (p) => { if (p === "apply:afterRecords" && ++batches === 2) throw new Crash(p); } });
    const { job } = await startMulti(a, db, b);
    await assert.rejects(a.run(job._id), (e) => e instanceof Crash);
    const mid = await db.collection(CC.jobs).findOne({ _id: job._id });
    assert.equal(mid.state, "applying");
    assert.equal(mid.counts.scanned, 100, "only the first batch committed; the crashed one rolled back entirely");
    assert.equal(await db.collection(CC.backups).countDocuments({ jobId: job._id }), mid.counts.changed);
    const bEngine = engineFor(connection, c, { instanceId: "instance-B" });
    assert.equal(await bEngine.claim(job._id), null, "the lease of the dead instance is still valid");
    c.advance(61000);
    const done = await bEngine.run(job._id);
    assert.equal(done.state, "done");
    assert.equal(done.counts.takeovers, 1);
    const changed = b.originals.filter((v) => v !== undefined).length;
    assert.equal(done.counts.changed, changed);
    assert.equal(await db.collection(CC.backups).countDocuments({ jobId: job._id }), changed, "no duplicate or missing backups");
    const rows = await cells(db, b);
    b.ids.forEach((id, i) => { const r = rows.get(id.toHexString()); assert.deepEqual(r.values[b.key], toMulti(b.originals[i])); assert.equal(r.version, b.originals[i] === undefined ? 1 : 2, "each record rewritten exactly once"); });
  },

  async crashBeforePublishCommitResumes({ db, connection }) {
    const c = clock(), b = await makeBoard(db, { records: 60 });
    const a = engineFor(connection, c, { faults: (p) => { if (p === "publish:beforeCommit") throw new Crash(p); } });
    const { job } = await startMulti(a, db, b);
    const lockedVersion = (await board(db, b.boardId)).version;
    await assert.rejects(a.run(job._id), (e) => e instanceof Crash);
    const mid = await board(db, b.boardId);
    assert.equal(mid.version, lockedVersion, "the publish transaction rolled back");
    assert.ok(mid.columnMeta[b.key].lock);
    c.advance(61000);
    assert.equal((await engineFor(connection, c, { instanceId: "instance-B" }).run(job._id)).state, "done");
    const after = await board(db, b.boardId);
    assert.equal(after.version, lockedVersion + 1);
    assert.equal(await db.collection(COLLECTIONS.activities).countDocuments({ boardId: b.boardId, action: "column.type_changed" }), 1);
  },

  async lostLeaseWritesNothing({ db, connection }) {
    const c = clock(), b = await makeBoard(db, { records: 150 });
    const a = engineFor(connection, c), other = engineFor(connection, c, { instanceId: "instance-B" });
    const { job } = await startMulti(a, db, b);
    await a.run(job._id, { maxSteps: 3 }); // grace → checking → applying (one batch)
    const claimedByA = await a.claim(job._id);
    c.advance(61000);
    await other.claim(job._id);
    const before = await db.collection(CC.jobs).findOne({ _id: job._id });
    const result = await a.stepSafe(claimedByA);
    assert.equal(result.stop, true);
    const afterJob = await db.collection(CC.jobs).findOne({ _id: job._id });
    assert.deepEqual(afterJob.counts, before.counts);
    assert.equal(afterJob.leaseOwner, "instance-B");
  },

  async cancelRestoresOriginals({ db, connection }) {
    const c = clock(), b = await makeBoard(db, { records: 260 });
    const engine = engineFor(connection, c);
    const { job } = await startMulti(engine, db, b);
    await engine.run(job._id, { maxSteps: 4 }); // grace (wait), grace → checking, checking → applying, one batch
    const mid = await db.collection(CC.jobs).findOne({ _id: job._id });
    assert.equal(mid.state, "applying");
    assert.ok(mid.counts.changed > 0);
    await engine.cancel(job._id);
    const end = await engine.run(job._id);
    assert.equal(end.state, "cancelled");
    assert.equal(end.counts.restored, mid.counts.changed);
    const after = await board(db, b.boardId);
    assert.equal(after.columns.find((x) => x.key === b.key).multiple, undefined);
    assert.equal(after.columnMeta[b.key].lock, undefined);
    assert.equal(after.columnMeta[b.key].rev, undefined, "the definition never changed");
    const rows = await cells(db, b);
    b.ids.forEach((id, i) => assert.deepEqual(rows.get(id.toHexString()).values[b.key], b.originals[i]));
    assert.equal(await db.collection(CC.backups).countDocuments({ jobId: job._id }), mid.counts.changed, "backups are kept until their TTL");
  },

  async undoSkipsLaterEdits({ db, connection }) {
    const { b, job, engine, c } = await scenarios.convertToDone({ db, connection });
    const writer = new GuardedRecordWriter({ connection });
    const rows = await cells(db, b);
    const r1 = b.ids[1], r2 = b.ids[2]; // originals "b" and "c"
    await writer.update({ boardId: b.boardId, recordId: r1, expectedVersion: rows.get(r1.toHexString()).version, values: { [b.key]: ["a"] } });
    await writer.update({ boardId: b.boardId, recordId: r2, expectedVersion: rows.get(r2.toHexString()).version, values: { [b.key]: ["a", "b"] } });
    const p1 = await engine.undoPreview(job._id);
    assert.equal(p1.allowed, false, "a kept value that doesn't fit the old type blocks the undo");
    assert.equal(p1.skipped, 2);
    assert.equal(p1.unresolved, 1);
    let v = (await board(db, b.boardId)).version;
    const blocked = await engine.run((await engine.startUndo(job._id, { actor: ACTOR, expectedVersion: v }))._id);
    assert.equal(blocked.state, "blocked");
    assert.equal((await db.collection(CC.jobs).findOne({ _id: job._id })).state, "done", "a blocked undo leaves the conversion in place");
    const fresh = await cells(db, b);
    await writer.update({ boardId: b.boardId, recordId: r2, expectedVersion: fresh.get(r2.toHexString()).version, values: { [b.key]: ["b"] } });
    const p2 = await engine.undoPreview(job._id);
    assert.equal(p2.allowed, true);
    v = (await board(db, b.boardId)).version;
    const undo = await engine.run((await engine.startUndo(job._id, { actor: ACTOR, expectedVersion: v }))._id);
    assert.equal(undo.state, "done");
    assert.equal(undo.counts.skipped, 2);
    assert.deepEqual(undo.conflictIds.map(String).sort(), [r1, r2].map(String).sort());
    assert.equal((await db.collection(CC.jobs).findOne({ _id: job._id })).state, "undone");
    const after = await board(db, b.boardId);
    assert.equal(after.columns.find((x) => x.key === b.key).multiple, undefined);
    assert.equal(after.columnMeta[b.key].rev, 2);
    const final = await cells(db, b);
    b.ids.forEach((id, i) => {
      const value = final.get(id.toHexString()).values[b.key];
      if (id.equals(r1)) assert.equal(value, "a", "the later edit is kept (as the old type)");
      else if (id.equals(r2)) assert.equal(value, "b");
      else assert.deepEqual(value, b.originals[i], "restored exactly");
    });
    assert.equal(await db.collection(COLLECTIONS.activities).countDocuments({ boardId: b.boardId, action: "column.type_restored" }), 1);
    await assert.rejects(engine.undoPreview(job._id), (e) => e.code === "UNDO_UNAVAILABLE");
    c.advance(1);
  },

  async undoWindowAndRev({ db, connection }) {
    const { job, engine, c } = await scenarios.convertToDone({ db, connection });
    c.advance(7 * 86400000 + 1);
    await assert.rejects(engine.undoPreview(job._id), (e) => e.code === "UNDO_EXPIRED");
  },

  async oneActiveJobPerBoard({ db, connection }) {
    const c = clock(), engine = engineFor(connection, c), b = await makeBoard(db, { records: 20 });
    const { job } = await startMulti(engine, db, b);
    const token = "0".repeat(32);
    await assert.rejects(engine.start({ boardId: b.boardId, key: b.key, target: { type: "text" }, previewToken: token, actor: ACTOR }), (e) => e.status === 409 && e.code === "COLUMN_BUSY");
    await assert.rejects(engine.start({ boardId: b.boardId, key: "note", target: { type: "number" }, previewToken: token, actor: ACTOR }), (e) => e.status === 409 && e.code === "BOARD_BUSY");
    // The database invariant on its own (as if the board lock were bypassed): a second ACTIVE job on the board — for the same
    // column or ANOTHER one — is refused by uniq_active_board.
    const doc = await db.collection(CC.jobs).findOne({ _id: job._id });
    await assert.rejects(db.collection(CC.jobs).insertOne({ ...doc, _id: new ObjectId() }), (e) => e.code === 11000);
    await assert.rejects(db.collection(CC.jobs).insertOne({ ...doc, _id: new ObjectId(), columnKey: "note" }), (e) => e.code === 11000);
    assert.equal((await engine.run(job._id)).state, "done");
    const p = await engine.preview({ boardId: b.boardId, key: b.key, target: { type: "dropdown", multiple: false } });
    const next = await engine.start({ boardId: b.boardId, key: b.key, target: { type: "dropdown", multiple: false }, previewToken: p.previewToken, actor: ACTOR });
    assert.equal(next.state, "grace", "a finished job frees the board");
  },

  // Reviewer finding 1: a job that FAILED during checking must re-run the check on resume (never apply with to = null).
  async failedCheckResumesIntoTheCheck({ db, connection }) {
    const c = clock(), b = await makeBoard(db, { records: 30 }), engine = engineFor(connection, c);
    const { job } = await startMulti(engine, db, b);
    const realCheck = engine.check.bind(engine);
    engine.check = async () => { throw Object.assign(new Error("t"), { code: 50, codeName: "MaxTimeMSExpired" }); };
    const failed = await engine.run(job._id);
    assert.equal(failed.state, "failed"); assert.equal(failed.resumeState, "checking"); assert.equal(failed.to, null);
    engine.check = realCheck;
    // Lock-ignoring code moved the column's counter meanwhile: the re-run check must notice it.
    await db.collection(COLLECTIONS.boards).updateOne({ _id: b.boardId }, { $inc: { [`columnMeta.${b.key}.writes`]: 1 } });
    const resumed = await engine.resume(job._id, ACTOR);
    assert.equal(resumed.state, "checking");
    const end = await engine.run(job._id, { maxSteps: 50 });
    assert.equal(end.state, "blocked"); assert.equal(end.reasons.PREVIEW_STALE, 1);
    assert.equal(await db.collection(CC.backups).countDocuments({ jobId: job._id }), 0, "no cell rewritten");
    assert.equal(await db.collection(COLLECTIONS.records).countDocuments({ boardId: b.boardId, [`values.${b.key}`]: { $type: "array" } }), 0);
    assert.equal((await board(db, b.boardId)).columnMeta[b.key].lock, undefined, "the column is not left locked");
    // Without staleness the resumed check completes and the job publishes with its checked definition.
    const b2 = await makeBoard(db, { records: 30 });
    const { job: j2 } = await startMulti(engine, db, b2);
    engine.check = async () => { throw Object.assign(new Error("t"), { code: 50 }); };
    assert.equal((await engine.run(j2._id)).state, "failed");
    engine.check = realCheck;
    await engine.resume(j2._id, ACTOR);
    const done = await engine.run(j2._id, { maxSteps: 200 });
    assert.equal(done.state, "done"); assert.ok(done.to && done.to.multiple === true);
  },

  // An older resume rule could leave a job in applying without a definition: the engine checks first, never applies.
  async applyingWithoutDefinitionChecksFirst({ db, connection }) {
    const c = clock(), b = await makeBoard(db, { records: 30 }), engine = engineFor(connection, c);
    const { job } = await startMulti(engine, db, b);
    c.advance(5000);
    await db.collection(CC.jobs).updateOne({ _id: job._id }, { $set: { state: "applying", to: null } });
    const done = await engine.run(job._id, { maxSteps: 200 });
    assert.equal(done.state, "done"); assert.ok(done.to);
  },

  // O10: records created during the job without the column (cell absent): converted board stays consistent, undo leaves them.
  async newRecordsWithoutTheColumn({ db, connection }) {
    const c = clock(), b = await makeBoard(db, { records: 150 }), engine = engineFor(connection, c), writer = new GuardedRecordWriter({ connection });
    const { job } = await startMulti(engine, db, b);
    const early = await writer.create({ boardId: b.boardId, values: { serial: "During grace" } });
    await engine.run(job._id, { maxSteps: 4 }); // part-way through applying
    const mid = await writer.create({ boardId: b.boardId, values: { serial: "During applying", note: "x" } });
    await assert.rejects(writer.create({ boardId: b.boardId, values: { serial: "Explicit", [b.key]: "a" } }), (e) => e.code === "COLUMN_CONVERTING");
    const done = await engine.run(job._id);
    assert.equal(done.state, "done");
    for (const id of [early._id, mid._id]) assert.equal((await db.collection(COLLECTIONS.records).findOne({ _id: id })).values[b.key], undefined, "absent is valid in the new type");
    const undo = await engine.undoPreview(job._id);
    assert.equal(undo.allowed, true); assert.equal(undo.newSince, 2);
    const u = await engine.startUndo(job._id, { actor: ACTOR, expectedVersion: (await board(db, b.boardId)).version });
    assert.equal((await engine.run(u._id)).state, "done");
    for (const id of [early._id, mid._id]) assert.equal((await db.collection(COLLECTIONS.records).findOne({ _id: id })).values[b.key], undefined, "undo skips them");
    assert.equal((await board(db, b.boardId)).columns.find((x) => x.key === b.key).multiple, undefined, "schema restored");
  },

  // O10: a converting column WITH a default. New records are created without it and noted on the job; at publish they get
  // the old default converted like every other cell (with a backup, so undo restores the old default); on cancel they get
  // the old default. Never dropped.
  async pendingDefaultsPublishUndoAndCancel({ db, connection }) {
    const col = { key: "kind", label: "Kind", type: "dropdown", options: ["a", "b", "c"], defaultValue: "a" };
    const c = clock(), engine = engineFor(connection, c);
    const create = async (boardId, jobId, serial) => {
      const doc = { _id: new ObjectId(), workspaceId: new ObjectId(), boardId, values: { serial }, groupId: "grp_synth01", position: 0, archived: false, pinned: false, createdAt: c.now(), updatedAt: c.now(), version: 1 };
      await connection.withTransaction(async (session) => { await db.collection(COLLECTIONS.records).insertOne(doc, { session }); await notePendingDefaults(db, [{ key: "kind", jobId }], [doc._id], { session }); });
      return doc._id;
    };
    const b = await makeBoard(db, { records: 40, column: col });
    const { job } = await startMulti(engine, db, b);
    const ids = [await create(b.boardId, job._id, "P1"), await create(b.boardId, job._id, "P2")];
    const done = await engine.run(job._id);
    assert.equal(done.state, "done"); assert.equal(done.counts.defaults, 2);
    for (const id of ids) assert.deepEqual((await db.collection(COLLECTIONS.records).findOne({ _id: id })).values.kind, ["a"], "the default, converted");
    assert.equal(await db.collection(CC.backups).countDocuments({ jobId: job._id }), done.counts.changed + 2);
    const u = await engine.startUndo(job._id, { actor: ACTOR, expectedVersion: (await board(db, b.boardId)).version });
    assert.equal((await engine.run(u._id)).state, "done");
    for (const id of ids) assert.equal((await db.collection(COLLECTIONS.records).findOne({ _id: id })).values.kind, "a", "undo restores the old default");
    // Cancel: the old default, no backup.
    const b2 = await makeBoard(db, { records: 40, column: col });
    const { job: j2 } = await startMulti(engine, db, b2);
    const id2 = await create(b2.boardId, j2._id, "P3");
    await engine.cancel(j2._id);
    assert.equal((await engine.run(j2._id)).state, "cancelled");
    assert.equal((await db.collection(COLLECTIONS.records).findOne({ _id: id2 })).values.kind, "a");
    // Publishing: no new note can be added (the creating transaction is refused, the browser reloads).
    const b3 = await makeBoard(db, { records: 5, column: col });
    const { job: j3 } = await startMulti(engine, db, b3);
    await db.collection(CC.jobs).updateOne({ _id: j3._id }, { $set: { state: "publishing" } });
    await assert.rejects(create(b3.boardId, j3._id, "Late"), (e) => e.code === "CONFLICT");
    assert.equal(await db.collection(COLLECTIONS.records).countDocuments({ boardId: b3.boardId, "values.serial": "Late" }), 0);
  },

  async actorLostPausesThenResumes({ db, connection }) {
    const c = clock(), b = await makeBoard(db, { records: 220 });
    let allowed = true;
    const engine = engineFor(connection, c, { canConvert: async () => allowed });
    const { job } = await startMulti(engine, db, b);
    await engine.run(job._id, { maxSteps: 3 });
    allowed = false;
    const paused = await engine.run(job._id);
    assert.equal(paused.state, "paused");
    assert.equal(paused.lastError.code, "ACTOR_LOST");
    assert.ok((await board(db, b.boardId)).columnMeta[b.key].lock, "the lock is held while paused");
    allowed = true;
    await engine.resume(job._id, ACTOR);
    assert.equal((await engine.run(job._id)).state, "done");
  },

  async lockIgnoringWriterFailsVerifyThenCancel({ db, connection }) {
    const c = clock(), b = await makeBoard(db, { records: 120 });
    const engine = engineFor(connection, c);
    const { job } = await startMulti(engine, db, b);
    await engine.run(job._id, { maxSteps: 4 }); // first batch applied (records 0–99)
    const victim = b.ids[1];
    await db.collection(COLLECTIONS.records).updateOne({ _id: victim }, { $set: { [`values.${b.key}`]: "c" } }); // old code ignoring the lock
    const failed = await engine.run(job._id);
    assert.equal(failed.state, "failed");
    assert.equal(failed.lastError.code, "VERIFY");
    assert.equal((await board(db, b.boardId)).columns.find((x) => x.key === b.key).multiple, undefined, "never published over a leftover");
    await engine.cancel(job._id);
    const end = await engine.run(job._id);
    assert.equal(end.state, "cancelled");
    assert.ok(end.conflictIds.some((id) => id.equals(victim)));
    assert.equal((await cells(db, b)).get(victim.toHexString()).values[b.key], "c", "a conflicting cell is reported, never overwritten");
  },

  async metadataOnlyPath({ db, connection }) {
    const c = clock(), engine = engineFor(connection, c);
    const b = await makeBoard(db, { records: 150, column: { key: "qty", label: "Qty", type: "text" }, cell: (i) => (i % 4 ? String(i * 3) : undefined) });
    const preview = await engine.preview({ boardId: b.boardId, key: b.key, target: { type: "number" } });
    assert.equal(preview.engine.path, "M");
    const v = (await board(db, b.boardId)).version;
    const end = await engine.run((await engine.start({ boardId: b.boardId, key: b.key, target: { type: "number" }, expectedVersion: v, previewToken: preview.previewToken, actor: ACTOR }))._id);
    assert.equal(end.state, "done");
    assert.equal(end.counts.changed, 0);
    assert.equal((await board(db, b.boardId)).columns.find((x) => x.key === b.key).type, "number");
  }
};

module.exports = { ACTOR, clock, makeBoard, engineFor, board, cells, toMulti, startMulti, scenarios };
