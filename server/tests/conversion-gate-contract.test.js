// The board gate contract (JARC-Column-System-Plan/25 §20.5) on the REAL per-board write queue (conversion/write-guard.js):
// re-entrant for boards the operation already holds, several boards taken up front in ascending _id, a board outside the held
// scope refused at once (GateScopeError, never a wait), fn exactly once, and the scope ends with the callback. Connect's
// RecordLinkService({ gate }) relies on exactly this. Every wait below uses a long maxWaitMs, so a deadlock or a self-wait
// would show as a slow test instead of being hidden by the 3 s queue timeout.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const guard = require("../src/conversion/write-guard");
const { writeMetrics } = require("../src/monitoring/write-metrics");

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const LONG = { maxWaitMs: 60000 };
const waitCount = () => writeMetrics.snapshot().timings?.["queue.wait"]?.all?.count ?? 0;

describe("board gate contract (25 §20.5) on the real per-board queue", () => {
  test("same board nested 3 deep: runs at once (no self-wait), fn exactly once each, one queue turn; others still wait for the outer turn", async () => {
    const a = new ObjectId();
    const calls = [];
    const before = waitCount();
    let outsiderDone = false, startOutsider;
    // Another operation on the same board from OUTSIDE the scope (its continuation is attached here, outside the gate; work
    // started inside the callback belongs to the operation while it runs). It must wait for the outer turn.
    const outsider = new Promise((r) => { startOutsider = r; }).then(() => guard.onBoardQueue(a, async () => { outsiderDone = true; }, LONG));
    const t0 = Date.now();
    const out = await guard.onBoardQueue(a, async () => {
      calls.push("outer");
      assert.deepEqual(guard.heldBoardIds(), [a.toHexString()]);
      startOutsider();
      const inner = await guard.boardGate.onBoard(a.toHexString(), async () => {
        calls.push("inner");
        return guard.onBoardQueue(a, async () => { calls.push("innermost"); return 42; }, LONG);
      }, LONG);
      await guard.onBoards([a, a.toHexString()], async () => calls.push("onBoards-held"), LONG);
      await pause(20);
      assert.equal(outsiderDone, false, "the outsider waits while the outer turn holds the board");
      return inner;
    }, LONG);
    assert.equal(out, 42);
    assert.ok(Date.now() - t0 < 1000, "nested calls never wait for themselves");
    assert.deepEqual(calls, ["outer", "inner", "innermost", "onBoards-held"]);
    await outsider;
    assert.equal(outsiderDone, true);
    assert.equal(waitCount() - before, 2, "one queue turn for the nested operation, one for the outsider");
  });

  test("onBoards takes boards in ascending _id whatever order they are named in, and holds all of them for fn", async () => {
    const ids = [new ObjectId(), new ObjectId(), new ObjectId()].sort((x, y) => (x.toHexString() < y.toHexString() ? -1 : 1));
    const [lo, mid, hi] = ids;
    // Hold `mid` from outside. onBoards([hi, lo, mid]) must take lo first (so an outsider on lo now waits behind it), then
    // wait for mid, and only then take hi (so an outsider on hi still gets in while mid is busy).
    let releaseMid;
    const midHeld = guard.onBoardQueue(mid, () => new Promise((r) => { releaseMid = r; }), LONG);
    await pause(5);
    const order = [];
    const multi = guard.onBoards([hi, lo, mid], async () => { order.push("multi"); assert.deepEqual(guard.heldBoardIds(), [lo, mid, hi].map((x) => x.toHexString())); }, LONG);
    await pause(10);
    const loOutsider = guard.onBoardQueue(lo, async () => order.push("lo-outsider"), LONG);
    const hiOutsider = guard.onBoardQueue(hi, async () => order.push("hi-outsider"), LONG);
    await hiOutsider;
    assert.deepEqual(order, ["hi-outsider"], "hi isn't taken before mid: an outsider on hi runs while mid is busy; lo is already held");
    releaseMid();
    await Promise.all([midHeld, multi, loOutsider]);
    assert.deepEqual(order, ["hi-outsider", "multi", "lo-outsider"]);
  });

  test("cross-board A↔B 25× each way: no deadlock, never two operations on one board at once, every fn once", async () => {
    const a = new ObjectId(), b = new ObjectId();
    const inFlight = new Map([[a.toHexString(), 0], [b.toHexString(), 0]]);
    let max = 0, ran = 0;
    const op = (named) => guard.onBoards(named, async () => {
      for (const k of inFlight.keys()) { inFlight.set(k, inFlight.get(k) + 1); max = Math.max(max, inFlight.get(k)); }
      await pause(1);
      // A nested call for a held board inside the multi-board scope runs directly.
      await guard.boardGate.onBoard(named[0], async () => { ran += 1; }, LONG);
      for (const k of inFlight.keys()) inFlight.set(k, inFlight.get(k) - 1);
    }, LONG);
    const t0 = Date.now();
    await Promise.all(Array.from({ length: 25 }, () => [op([a, b]), op([b.toHexString(), a.toHexString()])]).flat());
    assert.equal(ran, 50);
    assert.equal(max, 1, "one operation per board at a time");
    assert.ok(Date.now() - t0 < 5000, "no deadlock (each wait allows 60 s, so a deadlock would show)");
  });

  test("a board outside the held scope is refused at once with GateScopeError (never waits); nothing else runs", async () => {
    const a = new ObjectId(), b = new ObjectId();
    let innerRan = false;
    await guard.onBoardQueue(a, async () => {
      const t0 = Date.now();
      await assert.rejects(guard.boardGate.onBoard(b, async () => { innerRan = true; }, LONG), (e) => e instanceof guard.GateScopeError && e.code === "GATE_SCOPE" && e.asked[0] === b.toHexString());
      await assert.rejects(guard.onBoards([a, b], async () => { innerRan = true; }, LONG), guard.GateScopeError);
      assert.ok(Date.now() - t0 < 200, "refused without waiting");
    }, LONG);
    assert.equal(innerRan, false);
    // b itself was never taken: a fresh operation gets it at once.
    const t1 = Date.now();
    await guard.onBoardQueue(b, async () => {}, LONG);
    assert.ok(Date.now() - t1 < 200);
  });

  test("the scope ends with the callback: work it left running and later calls go through the queue again; errors release every board", async () => {
    const a = new ObjectId(), b = new ObjectId();
    let late = null;
    await guard.onBoardQueue(a, async () => { late = pause(30).then(() => guard.heldBoardIds()); });
    assert.deepEqual(await late, [], "a continuation that outlives the callback holds nothing");
    await assert.rejects(guard.onBoards([a, b], async () => { throw new Error("boom"); }, LONG), /boom/);
    const t0 = Date.now();
    await Promise.all([guard.onBoardQueue(a, async () => {}, LONG), guard.onBoardQueue(b, async () => {}, LONG)]);
    assert.ok(Date.now() - t0 < 200, "both boards were released after the error");
    await assert.rejects(guard.onBoards([], async () => {}), TypeError);
  });
  test("rule 4: a guarded board write from a transaction NESTED inside the one that claimed the held board throws GateNestingError at once; a PARALLEL one proceeds", async () => {
    const { runInTransaction } = require("../src/db/tx-context");
    const a = new ObjectId(), b = new ObjectId(), writes = [];
    const db = { collection: () => ({ updateOne: async (filter, update, { session }) => { writes.push(session.name); return { matchedCount: 1 }; } }) };
    const tx = (name) => { let open = true; return { name, inTransaction: () => open, end() { open = false; } }; };
    const outer = tx("outer"), inner = tx("inner"), sibling = tx("sibling"), other = tx("other");
    await guard.onBoards([a, b], async () => {
      await Promise.all([
        runInTransaction(outer, async () => {
          await guard.countColumnWrites(db, a, ["x"], { session: outer });
          await guard.countColumnWrites(db, a, ["y"], { session: outer }); // the outer session passed down: fine
          // NESTED: started from inside the outer transaction (it encloses this one) → refused at once.
          await runInTransaction(inner, async () => {
            await assert.rejects(guard.countColumnWrites(db, a, ["y"], { session: inner }), (e) => e instanceof guard.GateNestingError && e.code === "GATE_NESTED_TRANSACTION");
            await guard.countColumnWrites(db, b, ["y"], { session: inner }); // another board document: fine
          });
        }),
        // PARALLEL: a sibling transaction in the same gate scope, not enclosed by the claimer → proceeds (MongoDB serialises).
        runInTransaction(sibling, () => guard.countColumnWrites(db, a, ["s"], { session: sibling }))
      ]);
      outer.end();
      await runInTransaction(other, () => guard.countColumnWrites(db, a, ["z"], { session: other })); // the first one is over
    });
    assert.deepEqual(writes.sort(), ["inner", "other", "outer", "outer", "sibling"]);
    // Outside the gate nothing is tracked (employee writes, the engine): no false refusals.
    const loose = tx("loose");
    await guard.countColumnWrites(db, a, ["x"], { session: tx("first") });
    await guard.countColumnWrites(db, a, ["x"], { session: loose });
  });
  test("per-operation ownership: work one operation starts IN PARALLEL on a board it holds waits its turn (one at a time), genuinely nested calls run at once, all complete in bounded time", async () => {
    const a = new ObjectId();
    let inFlight = 0, max = 0, nestedImmediate = 0;
    const t0 = Date.now();
    await guard.onBoardQueue(a, async () => {
      await Promise.all(Array.from({ length: 6 }, (_, i) => guard.onBoardQueue(a, async () => {
        inFlight += 1; max = Math.max(max, inFlight);
        const before = Date.now();
        await guard.onBoardQueue(a, async () => {}, LONG); // nested inside this sibling: its own turn is free
        if (Date.now() - before < 50) nestedImmediate += 1;
        await pause(20);
        inFlight -= 1;
      }, LONG)));
    }, LONG);
    assert.equal(max, 1, "the six parallel children ran one at a time");
    assert.equal(nestedImmediate, 6, "a nested call inside each ran at once");
    assert.ok(Date.now() - t0 < 2000, "bounded");
  });

  test("a child that throws releases its turn at once; the next one proceeds; a stalled child is passed after maxWaitMs (bounded); the operation's process-wide turn is released after an error", async () => {
    const a = new ObjectId();
    const order = [];
    await assert.rejects(guard.onBoardQueue(a, async () => {
      const results = await Promise.allSettled([
        guard.onBoardQueue(a, async () => { order.push("boom"); throw new Error("boom"); }, LONG),
        guard.onBoardQueue(a, async () => { order.push("next"); }, LONG)
      ]);
      assert.deepEqual(results.map((r) => r.status), ["rejected", "fulfilled"]);
      // Stalled child: the next one waits at most maxWaitMs, then proceeds.
      const t0 = Date.now();
      const stalled = guard.onBoardQueue(a, () => pause(1500), { maxWaitMs: 200 });
      await guard.onBoardQueue(a, async () => order.push("after-stall"), { maxWaitMs: 200 });
      assert.ok(Date.now() - t0 < 1000, `bounded wait (${Date.now() - t0} ms)`);
      await stalled;
      throw new Error("operation fails");
    }, LONG), /operation fails/);
    assert.deepEqual(order, ["boom", "next", "after-stall"]);
    const t1 = Date.now();
    await guard.onBoardQueue(a, async () => {}, LONG);
    assert.ok(Date.now() - t1 < 100, "the next operation gets the board at once");
  });

  test("independent operations (other requests) never share a turn: they wait in the process-wide queue; repeated runs, no GateNestingError", async () => {
    const a = new ObjectId(), b = new ObjectId();
    for (let run = 0; run < 10; run += 1) {
      let inA = 0, maxA = 0;
      const op = (boards) => guard.onBoards(boards, async () => {
        inA += 1; maxA = Math.max(maxA, inA);
        await Promise.all([guard.onBoardQueue(a, () => pause(2), LONG), guard.onBoardQueue(a, () => pause(2), LONG)]);
        inA -= 1;
      }, LONG);
      await Promise.all([op([a]), op([a, b]), op([b, a]), op([a])]);
      assert.equal(maxA, 1, `run ${run}: one operation on A at a time`);
    }
  });
});
