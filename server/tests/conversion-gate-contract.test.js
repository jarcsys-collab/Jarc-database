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
  test("rule 4: a guarded board write from a second session while the first is still in its transaction on that held board throws GateNestingError at once", async () => {
    const a = new ObjectId(), b = new ObjectId(), writes = [];
    const db = { collection: () => ({ updateOne: async (filter, update, { session }) => { writes.push(session.name); return { matchedCount: 1 }; } }) };
    const tx = (name) => { let open = true; return { name, inTransaction: () => open, end() { open = false; } }; };
    const outer = tx("outer"), inner = tx("inner"), other = tx("other");
    await guard.onBoards([a, b], async () => {
      await guard.countColumnWrites(db, a, ["x"], { session: outer });
      await guard.countColumnWrites(db, a, ["y"], { session: outer }); // the outer session passed down: fine
      await assert.rejects(guard.countColumnWrites(db, a, ["y"], { session: inner }), (e) => e instanceof guard.GateNestingError && e.code === "GATE_NESTED_TRANSACTION");
      await guard.countColumnWrites(db, b, ["y"], { session: inner }); // another board document: fine
      outer.end();
      await guard.countColumnWrites(db, a, ["z"], { session: other }); // the first transaction is over: a new one may write
    });
    assert.deepEqual(writes, ["outer", "outer", "inner", "other"]);
    // Outside the gate nothing is tracked (employee writes, the engine): no false refusals.
    const loose = tx("loose");
    await guard.countColumnWrites(db, a, ["x"], { session: tx("first") });
    await guard.countColumnWrites(db, a, ["x"], { session: loose });
  });
});
