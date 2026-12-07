// Review 34 M4: conversion recovery no longer reads every board on every run. A run reads the boards of active or recently
// changed jobs plus ONE page of a rolling full sweep (started at most every recoveryFullSweepMs, continued page by page),
// so the boards read per run are bounded while every board is still looked at. Fake MongoDB, synthetic data.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase, COLLECTIONS } = require("../src/db/bootstrap");
const { FakeMongoClient } = require("./support/fake-mongo");
const { ensureConversionCollections, CONVERSION_COLLECTIONS: CC } = require("../src/conversion/collections");
const { clock, engineFor } = require("./support/conversion-fixture");

test("recovery reads at most one sweep page of boards per run (+ job boards); an orphan lock anywhere is still repaired within one full sweep", async () => {
  const fake = new FakeMongoClient();
  const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
  await connection.connect();
  await ensureDatabase(connection.db); await ensureConversionCollections(connection.db);
  const db = connection.db, boards = db.collection(COLLECTIONS.boards);
  // 25 boards with column metadata (every board written after R4 has some); the orphan lock sits on the last one.
  const ids = Array.from({ length: 25 }, () => new ObjectId()).sort((a, b) => (a.toHexString() < b.toHexString() ? -1 : 1));
  await boards.insertMany(ids.map((_id) => ({ _id, workspaceId: new ObjectId(), name: "Synthetic", columns: [], groups: [], columnMeta: { note: { writes: 3 } }, version: 1 })));
  const last = ids.at(-1);
  await boards.updateOne({ _id: last }, { $set: { "columnMeta.note.lock": { jobId: new ObjectId(), kind: "convert", since: new Date(), to: "number", writes: 3 } } });
  const c = clock(), engine = engineFor(connection, c, { options: { recoverySweepPage: 10, recoveryFullSweepMs: 60 * 60000 } });
  // Count the boards each run reads.
  let read = 0;
  const realFind = engine.boards.find.bind(engine.boards);
  engine.boards.find = (q, opts) => { const cursor = realFind(q, opts); const toArray = cursor.toArray.bind(cursor); cursor.toArray = async () => { const rows = await toArray(); read += rows.length; return rows; }; return cursor; };
  const runs = [];
  for (let i = 0; i < 3; i += 1) { read = 0; const r = await engine.recoverNow(); runs.push({ read, repaired: r.repaired.length }); }
  assert.deepEqual(runs.map((r) => r.read), [10, 10, 5], "one page per run, never all 25");
  assert.deepEqual(runs.map((r) => r.repaired), [0, 0, 1], "the orphan on the last board is repaired when the sweep reaches it");
  assert.equal((await boards.findOne({ _id: last })).columnMeta.note.lock, undefined);
  // The sweep is complete: the next runs read no board until the next full sweep is due.
  read = 0; await engine.recoverNow(); assert.equal(read, 0);
  // A lock whose job just ended (a recent job) is repaired at once, without waiting for the sweep.
  const jobId = new ObjectId(), board = ids[3];
  await db.collection(CC.jobs).insertOne({ _id: jobId, boardId: board, columnKey: "note", kind: "convert", state: "cancelled", active: false, updatedAt: c.now() });
  await boards.updateOne({ _id: board }, { $set: { "columnMeta.note.lock": { jobId, kind: "convert", since: c.now(), to: "number", writes: 3 } } });
  read = 0;
  const r = await engine.recoverNow();
  assert.equal(r.repaired.length, 1); assert.equal(read, 1, "only that job's board was read");
  // An hour later the next full sweep starts again.
  c.advance(60 * 60000); read = 0; await engine.recoverNow(); assert.equal(read, 11, "one sweep page + the board of the job that ended within the last day");
});
