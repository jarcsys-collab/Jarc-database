// G4 conversion engine PROTOTYPE (src/conversion/*) on the in-memory fake MongoDB: the state machine, bounded batches, crash
// and resume, lease loss, cancellation with restore, publication, undo that skips later edits, the per-column write lock and
// one active job per column. Synthetic data only. The fake's transactions roll back on error but are NOT isolated, so the
// concurrent race and the write fence ($$NOW) are proved on the real local MongoDB (conversion-engine-mongo.test.js).
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase } = require("../src/db/bootstrap");
const { FakeMongoClient } = require("./support/fake-mongo");
const { ensureConversionCollections, CONVERSION_INDEXES } = require("../src/conversion/collections");
const { ConversionEngine, TRANSITIONS, TERMINAL } = require("../src/conversion/engine");
const { MIN_GRACE_MS, assertColumnsWritable } = require("../src/conversion/write-guard");
const { scenarios } = require("./support/conversion-fixture");

async function fakeEnv() {
  const fake = new FakeMongoClient();
  const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
  await connection.connect();
  await ensureDatabase(connection.db);
  await ensureConversionCollections(connection.db);
  return { db: connection.db, connection, fake };
}

describe("conversion engine (fake MongoDB)", () => {
  for (const [name, run] of Object.entries(scenarios)) test(name, async () => run(await fakeEnv()));

  test("collections and indexes are idempotent", async () => {
    const env = await fakeEnv();
    const again = await ensureConversionCollections(env.db);
    assert.deepEqual(again.created, []);
    assert.equal(again.indexes, 5);
    const jobs = await env.db.collection("columnConversionJobs").listIndexes().toArray();
    assert.ok(jobs.some((i) => i.name === "uniq_active_board" && i.unique && i.partialFilterExpression.active === true && JSON.stringify(i.key) === JSON.stringify({ boardId: 1 })));
    assert.ok(!jobs.some((i) => i.name === "uniq_active_column"), "the per-column index is replaced (implied by per-board)");
    assert.equal(Object.values(CONVERSION_INDEXES).flat().length, 5);
  });

  test("the state machine: terminal states have no exits, every exit is a known state", () => {
    for (const [from, exits] of Object.entries(TRANSITIONS)) {
      if (TERMINAL.has(from) && from !== "done") assert.deepEqual(exits, [], from);
      for (const to of exits) assert.ok(TRANSITIONS[to], `${from} → ${to}`);
    }
    assert.deepEqual(TRANSITIONS.done, ["undone"]);
  });

  test("a grace shorter than the write fence is refused", () => {
    assert.throws(() => new ConversionEngine({ connection: {}, options: { graceMs: MIN_GRACE_MS - 1 } }), /graceMs/);
    assert.doesNotThrow(() => new ConversionEngine({ connection: {}, options: { graceMs: MIN_GRACE_MS } }));
  });

  test("the guard names locked columns only", () => {
    const board = { columnMeta: { a: { rev: 1 }, b: { lock: { jobId: "x" } } } };
    assert.doesNotThrow(() => assertColumnsWritable(board, ["a", "c"]));
    assert.throws(() => assertColumnsWritable(board, ["a", "b"]), (e) => e.code === "COLUMN_CONVERTING" && e.details.columns.join() === "b");
  });
});
