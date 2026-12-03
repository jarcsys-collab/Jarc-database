// G-1 (doc 37 / doc 25 §20.7): Connect's relationship writes run in R4's per-board queue. The app's RecordLinkService takes
// write-guard boardGate as its gate; several boards are taken in ONE R4 onBoards call (ascending, one operation scope); a deletion
// whose plan missed a board re-plans when R4 reports it (GATE_SCOPE, asked); cleanup record writes go through connectOnlyUpdate
// (Connect cells only, never counted); the destination of a record move is a create under the write guard (lock → 409
// COLUMN_CONVERTING, nothing moved; otherwise counted, O9). In-memory (fake MongoDB); the real-Mongo halves are in
// connect-deletion-g4 / record-links-dual-write. Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { ObjectId } = require("mongodb");
const guard = require("../src/conversion/write-guard");
const { RecordLinkService } = require("../src/relations/record-links");
const { FakeMongoClient } = require("./support/fake-mongo");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");

const SRC = path.join(__dirname, "..", "src");
const read = (f) => fs.readFileSync(path.join(SRC, f), "utf8");
const hex = () => new ObjectId().toHexString();

describe("G-1: Connect writes in R4's per-board queue", () => {
  test("connectOnlyUpdate: Connect cells + version + updatedAt only; anything else throws", () => {
    const ok = { $pull: { "values.client": { $in: ["a"] } }, $inc: { version: 1 }, $set: { updatedAt: new Date() } };
    assert.equal(guard.connectOnlyUpdate(ok, ["client"]), ok);
    assert.doesNotThrow(() => guard.connectOnlyUpdate({ $unset: { "values.client": "" }, $inc: { version: 1 } }, ["client"]));
    for (const bad of [
      { $pull: { "values.amount": { $in: ["a"] } } }, // a convertible column would bypass O9
      { $set: { "values.client": [] } },
      { $set: { archived: true } },
      { $inc: { "columnMeta.amount.writes": 1 } },
      { $push: { "values.client": "a" } }
    ]) assert.throws(() => guard.connectOnlyUpdate(bad, ["client"]), TypeError, JSON.stringify(bad));
  });

  test("the cleanup writers use it; board-document writes inside the gate name their session (rule 4)", () => {
    const links = read("relations/record-links.js"), cleanup = read("relations/link-cleanup.js"), move = read("services/record-move.js");
    assert.equal((links.match(/connectOnlyUpdate\(\{ \$pull:/g) || []).length, 2, "pullRows and repairDeadCells");
    // The other Connect-only writers are listed in write-guard's comment (review of e8f9584, item 5).
    assert.match(read("conversion/write-guard.js"), /setLinks: \$set of ONE cell[\s\S]*the linkGuard guards/);
    assert.match(links, /noteBoardSession\(board\._id, session\)/, "guardColumns");
    assert.match(cleanup, /require\("\.\.\/conversion\/write-guard"\)/);
    assert.match(cleanup, /connectOnlyUpdate\(\{ \$unset:/, "the column final pass");
    assert.match(move, /noteBoardSession\(target\._id, session\)/);
    assert.match(move, /countColumnWrites\(links\.db, target\._id/);
    assert.match(read("app.js"), /gate: require\("\.\/conversion\/write-guard"\)\.boardGate/);
    assert.match(read("services/record-writes.js"), /gate: boardGate/);
  });

  test("onBoards through R4's gate: ONE operation scope holding every board (ascending), Connect's own scope too", async () => {
    const svc = new RecordLinkService({ db: new FakeMongoClient().db("g1"), gate: guard.boardGate });
    const [a, b] = [hex(), hex()];
    let seen = null;
    await svc.onBoards([b, a, b], async () => { seen = guard.heldBoardIds(); await svc.onBoard(a, async () => {}); await svc.onBoard(b, async () => {}); });
    assert.deepEqual(seen, [a, b].sort(), "R4 holds both boards in one scope");
    assert.deepEqual(guard.heldBoardIds(), [], "released after");
  });

  test("a board R4 refuses inside a deletion (GATE_SCOPE) is added to the plan and the operation runs again with it held", async () => {
    const svc = new RecordLinkService({ db: new FakeMongoClient().db("g1"), gate: guard.boardGate });
    const [home, other] = [hex(), hex()];
    const attempts = [];
    const out = await svc.onDeletion(home, [], async () => {
      attempts.push(guard.heldBoardIds());
      return guard.onBoardQueue(other, async () => "done"); // a counted write on another board, from inside the deletion
    });
    assert.equal(out, "done");
    assert.deepEqual(attempts, [[home], [home, other].sort()]);
  });

  // Review of e8f9584, item 4: a cleanup batch takes its boards' turns BEFORE its transaction opens (never waits inside one).
  // The column job's final cell pass runs on the fake ($unset); the pull phases ($pull) are proven on real MongoDB.
  test("cleanup worker: the batch's boards are taken in one gate call before the transaction; no gate wait inside it", async () => {
    const { MongoConnection } = require("../src/db/connection");
    const fake = new FakeMongoClient();
    const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
    await connection.connect();
    const db = connection.db;
    const events = [];
    let inTx = false;
    const tx = connection.withTransaction.bind(connection);
    connection.withTransaction = (fn, opts) => tx(async (session) => { events.push("tx-open"); inTx = true; try { return await fn(session); } finally { inTx = false; } }, opts);
    const gate = {
      kind: "r4-spy",
      onBoard: (b, fn, o) => { events.push(`onBoard${inTx ? "-in-tx" : ""}:${b}`); return guard.boardGate.onBoard(b, fn, o); },
      onBoards: (ids, fn, o) => { events.push(`onBoards${inTx ? "-in-tx" : ""}:${ids.join(",")}`); return guard.boardGate.onBoards(ids, () => { events.push(`held:${guard.heldBoardIds().join(",")}`); return fn(); }, o); },
      held: guard.boardGate.held
    };
    const svc = new RecordLinkService({ db, connection, gate, limits: { batch: 10, pauseMS: 0 } });
    const boardId = new ObjectId(), now = new Date();
    await db.collection("boards").insertOne({ _id: boardId, columns: [{ key: "serial", type: "text" }], version: 2 });
    await db.collection("records").insertMany([1, 2].map((n) => ({ _id: new ObjectId(), boardId, values: { serial: `S${n}`, gone: [hex()] }, version: 1 })));
    await db.collection("recordLinkCleanups").insertOne({ _id: new ObjectId(), v: 1, kind: "column", subject: { boardId, columnKey: "gone" }, key: `column:${boardId.toHexString()}:gone`, phase: "final", cursor: null, counts: { rows: 0, cells: 0, activity: 0 }, attempts: 0, lastError: null, actor: null, leaseOwner: null, leaseUntil: null, createdAt: now, updatedAt: now, doneAt: null });
    await svc.runCleanups({ until: "idle" });
    assert.equal(await db.collection("records").countDocuments({ boardId, "values.gone": { $exists: true } }), 0, "the final pass emptied the retired cells");
    assert.ok(!events.some((e) => e.includes("-in-tx")), `no gate call inside a transaction: ${events.join(" ")}`);
    const first = events.indexOf(`onBoards:${boardId.toHexString()}`);
    assert.ok(first >= 0 && first < events.indexOf("tx-open"), `the board is taken before the transaction opens: ${events.join(" ")}`);
    assert.equal(events[first + 1], `held:${boardId.toHexString()}`);
    assert.deepEqual(guard.heldBoardIds(), []);
    assert.match(fs.readFileSync(path.join(SRC, "relations", "link-cleanup.js"), "utf8"), /svc\.onBoards\(boards, \(\) => runBatchIn\(svc, jobId, limits\)\)/);
  });

  describe("record move destination under the write guard (session API, Connect on)", () => {
    let app, browser, ws, from, to;
    const READY = { status: () => ({ ok: true }) };
    const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "amount", label: "Amount", type: "number" }];
    const boards = () => app.db.collection("boards");
    const meta = async (id) => (await boards().findOne({ _id: new ObjectId(id) })).columnMeta || {};
    const seed = async (serial) => (await browser.request("POST", `/api/v1/boards/${from.id}/records`, { values: { serial, amount: 2 } })).body.record;
    const move = (rec) => browser.request("POST", `/api/v1/boards/${from.id}/records/move`, { targetBoardId: to.id, records: [{ id: rec.id, expectedVersion: rec.version }] });

    before(async () => {
      const issuer = await createTokenIssuer();
      app = await startEntraApp({ issuer, features: { connectBoards: true }, relations: READY });
      browser = new SessionClient(app.url, app.entra.appOrigin);
      assert.equal((await browser.signIn(issuer.person("Synthetic Move Admin", { admin: true }))).status, 201);
      ws = (await browser.request("POST", "/api/v1/workspaces", { name: "Synthetic G1 Move" })).body.workspace;
      from = (await browser.request("POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Synthetic From", columns: COLUMNS })).body.board;
      to = (await browser.request("POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Synthetic To", columns: COLUMNS })).body.board;
    });
    after(async () => { await app?.close(); });

    test("no lock: the moved copies' convertible columns are counted on the destination (O9)", async () => {
      const before = (await meta(to.id)).amount?.writes || 0;
      const res = await move(await seed("Synthetic moved"));
      assert.equal(res.status, 200, res.text);
      assert.equal(((await meta(to.id)).amount?.writes || 0) - before, 1);
    });

    test("a converting column on the destination: 409 COLUMN_CONVERTING, nothing moved, the original kept", async () => {
      const rec = await seed("Synthetic blocked move");
      const jobId = new ObjectId();
      await app.db.collection(guard.CONVERSION_JOBS).insertOne({ _id: jobId, boardId: new ObjectId(to.id), columnKey: "amount", active: true, state: "applying", pendingDefaults: [] });
      await boards().updateOne({ _id: new ObjectId(to.id) }, { $set: { "columnMeta.amount.lock": { jobId, kind: "convert", since: new Date(), to: "text", writes: 0 } } });
      try {
        const count = await app.db.collection("records").countDocuments({ boardId: new ObjectId(to.id) });
        const res = await move(rec);
        assert.deepEqual([res.status, res.body?.error?.code], [409, "COLUMN_CONVERTING"], res.text);
        assert.equal(await app.db.collection("records").countDocuments({ boardId: new ObjectId(to.id) }), count, "nothing moved");
        assert.ok(await app.db.collection("records").findOne({ _id: new ObjectId(rec.id) }), "the original is kept");
      } finally {
        await boards().updateOne({ _id: new ObjectId(to.id) }, { $unset: { "columnMeta.amount.lock": "" } });
      }
    });

    // Review of e8f9584, item 8 (O10): a destination column with a default that is being converted. The moved copy carries no
    // value for it, so the move proceeds; the default is NOT written now (it would be in the old type) — the copy's ID is added to
    // the conversion job's pendingDefaults, in the move's transaction, and gets the default when the conversion ends.
    test("a converting destination column WITH A DEFAULT: the move proceeds, the default is deferred to the job (pendingDefaults)", async () => {
      const dest = (await browser.request("POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Synthetic To Default", columns: [...COLUMNS, { key: "note", label: "Note", type: "text", defaultValue: "Synthetic default" }] })).body.board;
      assert.ok(dest?.id, "destination board with a default");
      const control = await seed("Synthetic default control");
      const ok = await browser.request("POST", `/api/v1/boards/${from.id}/records/move`, { targetBoardId: dest.id, records: [{ id: control.id, expectedVersion: control.version }] });
      assert.equal(ok.status, 200, ok.text);
      assert.equal(ok.body.items[0].values.note, "Synthetic default", "no conversion: the default is written at once (control)");
      const rec = await seed("Synthetic deferred default");
      const jobId = new ObjectId();
      const jobs = app.db.collection(guard.CONVERSION_JOBS);
      await jobs.insertOne({ _id: jobId, boardId: new ObjectId(dest.id), columnKey: "note", active: true, state: "applying", pendingDefaults: [] });
      await boards().updateOne({ _id: new ObjectId(dest.id) }, { $set: { "columnMeta.note.lock": { jobId, kind: "convert", since: new Date(), to: "number", writes: 0 } } });
      try {
        const res = await browser.request("POST", `/api/v1/boards/${from.id}/records/move`, { targetBoardId: dest.id, records: [{ id: rec.id, expectedVersion: rec.version }] });
        assert.equal(res.status, 200, res.text);
        const newId = res.body.moved[0].to;
        const copy = await app.db.collection("records").findOne({ _id: new ObjectId(newId) });
        assert.ok(copy, "the copy exists on the destination");
        assert.equal(copy.values.note, undefined, "the default is deferred (not written in the old type)");
        assert.equal(copy.values.serial, "Synthetic deferred default");
        assert.equal(await app.db.collection("records").findOne({ _id: new ObjectId(rec.id) }), null, "the original moved");
        assert.deepEqual((await jobs.findOne({ _id: jobId })).pendingDefaults.map(String), [newId], "the copy is pending the default");
        assert.equal((await boards().findOne({ _id: new ObjectId(dest.id) })).columnMeta.note.lock.writes, 0, "the locked column's counter never moves");
      } finally {
        await boards().updateOne({ _id: new ObjectId(dest.id) }, { $unset: { "columnMeta.note.lock": "" } });
      }
    });
  });
});
