// C3.1-4 deletion cleanup through the REAL app (doc 25 §19.4): every route deletion path cleans Connect links through the one
// RecordLinkService while JARC_FEATURE_CONNECT_BOARDS is on — and with the switch OFF nothing changes: no command on recordLinks or
// recordLinkCleanups, no transaction added to the single record delete, neither collection created (MongoDB command monitoring, as
// record-links-dual-write.test.js proves for the write paths). Also the System Health part (administrators only; counts only).
//
// Real app (Entra sign-in) on the local test MongoDB only (127.0.0.1:27027 single-node replica set, URI from the git-ignored
// .env.migration-test; throwaway jarc_migration_test_* databases removed afterwards; skipped when the instance isn't running;
// never server/.env). Synthetic people and data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { MongoClient, ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const W = require("./support/connect-cleanup-world");
const { RecordLinkService, RecordLinkStatus, ensureRecordLinks, COLLECTION } = require("../src/relations/record-links");
const LC = require("../src/relations/link-cleanup");
const { writeMetrics } = require("../src/monitoring/write-metrics");
const { QUEUE_MAX_WAIT_MS } = require("../src/conversion/write-guard");

const JOBS = LC.CLEANUP_COLLECTION;

describe("C3.1-4 deletion paths through the app: wired while on, untouched while off", { concurrency: false }, async () => {
  const uri = W.localUri();
  if (!uri || !(await W.portOpen())) { test("local test instance not running: SKIPPED, nothing proven here", { skip: true }, () => {}); return; }
  assert.match(uri, /^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//, "never anything but this machine");

  let client, issuer, on, off, offFresh, people;
  const dbNames = [], commands = [], sessions = new Map();
  const as = async (app, p, method, url, body) => {
    const k = `${app.url}|${p.oid}`;
    if (!sessions.has(k)) { const c = new SessionClient(app.url, app.entra.appOrigin); assert.equal((await c.signIn(p)).status, 201); sessions.set(k, c); }
    return sessions.get(k).request(method, url, body);
  };
  const wrapper = (dbName) => ({ connect: async () => {}, close: async () => {}, startSession: (...a) => client.startSession(...a), db: () => client.db(dbName) });
  const newDb = () => { const n = `jarc_migration_test_w${crypto.randomBytes(6).toString("hex")}`; dbNames.push(n); return n; };
  const watch = async (dbName, fn) => { const start = commands.length; const result = await fn(); return { result, seen: commands.slice(start).filter((c) => c.db === dbName) }; };
  const connectCommands = (seen) => seen.filter((c) => c.coll === COLLECTION || c.coll === JOBS);
  const db = () => client.db(on.dbName);
  const worker = () => new RecordLinkService({ db: db(), connection: on.connection, limits: { pauseMS: 0 } });
  const cell = async (id, key = "client") => (await db().collection("records").findOne({ _id: new ObjectId(id) }))?.values?.[key];

  // A target board with n records and a host board whose Connect column "client" links them (made through the ON app).
  const world = async (app, n = 3, name = "W") => {
    const ws = (await as(app, people.owner, "POST", "/api/v1/workspaces", { name: `${name} space` })).body.workspace;
    const target = (await as(app, people.owner, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: `${name} targets`, columns: [{ key: "serial", label: "Item", type: "text", required: true }] })).body.board;
    const ts = (await as(app, people.owner, "POST", `/api/v1/boards/${target.id}/records/batch`, { records: Array.from({ length: n }, (_, i) => ({ values: { serial: `T${i}` } })) })).body.items.map((r) => r.id);
    const hws = (await as(app, people.owner, "POST", "/api/v1/workspaces", { name: `${name} hosts` })).body.workspace;
    const host = (await as(app, people.owner, "POST", `/api/v1/workspaces/${hws.id}/boards`, { name: `${name} host`, columns: [{ key: "serial", label: "Item", type: "text", required: true }, { key: "client", label: "Clients", type: "connect", link: { boardId: target.id }, multiple: true }] })).body.board;
    const hs = [];
    for (let i = 0; i < 2; i += 1) hs.push((await as(app, people.owner, "POST", `/api/v1/boards/${host.id}/records`, { values: { serial: `H${i}`, client: ts } })).body.record.id);
    return { ws, target, ts, hws, host, hs };
  };

  before(async () => {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, monitorCommands: true });
    // lsid / txnNumber: which session and which transaction of it a command belongs to; filter / projection of a find; the
    // activity actions an insert writes (to tell the record.deleted entry apart).
    client.on("commandStarted", (e) => {
      const c = e.command || {}, lsid = c.lsid?.id;
      commands.push({
        db: e.databaseName, name: e.commandName, coll: typeof c[e.commandName] === "string" ? c[e.commandName] : null, txn: c.autocommit === false,
        lsid: lsid ? Buffer.from(lsid._bsontype === "Binary" ? lsid.buffer : lsid).toString("hex") : null, txnNumber: c.txnNumber == null ? null : String(c.txnNumber),
        filter: e.commandName === "find" ? c.filter : null, projection: e.commandName === "find" ? c.projection ?? null : null,
        actions: e.commandName === "insert" ? (c.documents || []).map((d) => d.action) : null
      });
    });
    await client.connect();
    issuer = await createTokenIssuer();
    const onDb = newDb();
    await ensureRecordLinks(client.db(onDb));
    await LC.ensureRecordLinkCleanups(client.db(onDb)); // A1 extended (the explicit script's step)
    on = await startEntraApp({ issuer, fake: wrapper(onDb), features: { connectBoards: true }, relations: new RecordLinkStatus({ ok: true, jobs: true }) });
    on.dbName = onDb;
    off = await startEntraApp({ issuer, fake: wrapper(onDb), features: { connectBoards: false } });
    const freshDb = newDb();
    offFresh = await startEntraApp({ issuer, fake: wrapper(freshDb), features: { connectBoards: false } });
    offFresh.dbName = freshDb;
    people = { owner: issuer.person("Owner Person", { admin: true }) };
  });
  after(async () => {
    for (const app of [on, off, offFresh]) await app?.close().catch(() => {});
    for (const n of dbNames) { const d = client.db(n); for (const c of await d.listCollections({}, { nameOnly: true }).toArray().catch(() => [])) await d.collection(c.name).drop().catch(() => {}); }
    await client?.close();
  });

  // ---- Switch OFF ------------------------------------------------------------------------------------------------------------------
  test("SWITCH OFF over existing Connect data: record / bulk / column / board / workspace deletes send NO command to recordLinks or recordLinkCleanups; the single delete stays outside a transaction; cells keep their IDs (as before)", async () => {
    const w = await world(on, 4, "Off");
    const rowsBefore = await db().collection(COLLECTION).countDocuments();
    const { result, seen } = await watch(on.dbName, async () => {
      const r1 = await as(off, people.owner, "DELETE", `/api/v1/records/${w.ts[0]}?expectedVersion=1`);
      const r2 = await as(off, people.owner, "POST", `/api/v1/boards/${w.target.id}/records/delete`, { records: [{ id: w.ts[1], expectedVersion: 1 }] });
      const hostNow = (await as(off, people.owner, "GET", `/api/v1/boards/${w.host.id}`)).body.board;
      const r3 = await as(off, people.owner, "DELETE", `/api/v1/boards/${w.host.id}/columns/client?expectedVersion=${hostNow.version}`);
      const targetNow = (await as(off, people.owner, "GET", `/api/v1/boards/${w.target.id}`)).body.board;
      const r4 = await as(off, people.owner, "DELETE", `/api/v1/boards/${w.target.id}?expectedVersion=${targetNow.version}`);
      const r5 = await as(off, people.owner, "DELETE", `/api/v1/workspaces/${w.hws.id}?expectedVersion=1`);
      return [r1, r2, r3, r4, r5];
    });
    assert.deepEqual(result.map((r) => r.status), [200, 200, 200, 200, 200], JSON.stringify(result.map((r) => r.body)));
    assert.deepEqual(result[0].body, { deleted: true }, "no new response field while off");
    assert.equal(result[1].body.linksRemoved, undefined);
    assert.deepEqual(connectCommands(seen).map((c) => `${c.name}:${c.coll}`), [], "switch off: neither collection is touched");
    const recordDeletes = seen.filter((c) => c.coll === "records" && c.name === "delete");
    assert.ok(recordDeletes.length >= 2);
    assert.equal(recordDeletes[0].txn, false, "the single record delete runs exactly as before (no transaction added)");
    assert.equal(await db().collection(COLLECTION).countDocuments(), rowsBefore, "rows untouched while off (reconcile / the switch-on path handle them later)");
    assert.equal(await db().collection(JOBS).countDocuments({}), 0, "no job queued while off");
  });

  test("SWITCH OFF on a database without the Connect collections (production today): every deletion path works and neither collection is created", async () => {
    const fresh = client.db(offFresh.dbName);
    const { result, seen } = await watch(offFresh.dbName, async () => {
      const ws = (await as(offFresh, people.owner, "POST", "/api/v1/workspaces", { name: "Plain" })).body.workspace;
      const b = (await as(offFresh, people.owner, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Plain", columns: [{ key: "serial", label: "Item", type: "text", required: true }, { key: "note", label: "Note", type: "text" }] })).body.board;
      const recs = (await as(offFresh, people.owner, "POST", `/api/v1/boards/${b.id}/records/batch`, { records: [{ values: { serial: "1" } }, { values: { serial: "2" } }, { values: { serial: "3" } }] })).body.items;
      const d1 = await as(offFresh, people.owner, "DELETE", `/api/v1/records/${recs[0].id}?expectedVersion=1`);
      const d2 = await as(offFresh, people.owner, "POST", `/api/v1/boards/${b.id}/records/delete`, { records: [{ id: recs[1].id, expectedVersion: 1 }] });
      const d3 = await as(offFresh, people.owner, "DELETE", `/api/v1/boards/${b.id}/columns/note?expectedVersion=1`);
      const d4 = await as(offFresh, people.owner, "DELETE", `/api/v1/boards/${b.id}?expectedVersion=2`);
      const d5 = await as(offFresh, people.owner, "DELETE", `/api/v1/workspaces/${ws.id}?expectedVersion=1`);
      return [d1, d2, d3, d4, d5];
    });
    assert.deepEqual(result.map((r) => r.status), [200, 200, 200, 200, 200], JSON.stringify(result.map((r) => r.body)));
    assert.deepEqual(connectCommands(seen), []);
    assert.deepEqual((await fresh.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).filter((n) => n === COLLECTION || n === JOBS), [], "never created");
    const health = await as(offFresh, people.owner, "GET", "/api/v1/admin/system-health");
    assert.equal(health.status, 200);
    assert.equal("relationCleanup" in health.body.jobs, false, "System Health has no cleanup part while the switch is off");
  });

  // ---- Switch ON ---------------------------------------------------------------------------------------------------------------------
  test("DELETE /records/:id: the ID is pulled from every source cell and its rows go IN the delete transaction (activity IDs only); linksRemoved counts only viewable boards", async () => {
    const w = await world(on, 2, "Rec");
    const { result, seen } = await watch(on.dbName, () => as(on, people.owner, "DELETE", `/api/v1/records/${w.ts[0]}?expectedVersion=1`));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body, { deleted: true, linksRemoved: 2 });
    for (const h of w.hs) assert.deepEqual(await cell(h), [w.ts[1]]);
    assert.equal(await db().collection(COLLECTION).countDocuments({ toRecordId: new ObjectId(w.ts[0]) }), 0);
    // Outside the transaction: exactly ONE Connect command, the G-1 plan read (record-links.js deletionScope: the source boards of
    // links to this record, read before the transaction so their R4 board turns are taken up front in ascending _id). Read-only.
    // It runs once per plan attempt: a link saved from a board outside the plan meanwhile aborts the attempt (nothing written)
    // and re-plans with one more read, up to REPLANS (5) attempts under concurrent link writes. Nothing races here: one attempt.
    const outside = connectCommands(seen).filter((c) => !c.txn);
    assert.equal(outside.length, 1, `one Connect command outside the transaction: ${JSON.stringify(outside.map((c) => `${c.name}:${c.coll}`))}`);
    assert.equal(outside[0].coll, COLLECTION);
    assert.equal(outside[0].name, "find", "the plan read is a read");
    assert.deepEqual(outside[0].projection, { _id: 0, fromBoardId: 1 }, "it reads only the source board IDs");
    assert.deepEqual(outside[0].filter?.toRecordId?.$in?.map(String), [w.ts[0]], "of the links TO the deleted record");
    // Everything else: inside ONE transaction (same session, same txnNumber) with the record delete and its record.deleted entry.
    const inside = connectCommands(seen).filter((c) => c.txn);
    assert.ok(inside.some((c) => c.coll === COLLECTION && c.name === "delete"), "the link rows were deleted");
    const recordDelete = seen.filter((c) => c.coll === "records" && c.name === "delete");
    assert.equal(recordDelete.length, 1);
    assert.equal(recordDelete[0].txn, true, "the record delete runs in a transaction");
    const pulls = seen.filter((c) => c.coll === "records" && c.name === "update");
    assert.ok(pulls.length > 0 && pulls.every((c) => c.txn), "the source cells were pulled in a transaction");
    const deletedEntry = seen.filter((c) => c.coll === "activities" && c.name === "insert" && c.actions.includes("record.deleted"));
    assert.equal(deletedEntry.length, 1);
    const txnOf = (c) => `${c.lsid}|${c.txnNumber}`;
    assert.ok(recordDelete[0].lsid && recordDelete[0].txnNumber, "the record delete carries its session and transaction number");
    for (const c of [...inside, ...pulls, ...deletedEntry]) assert.equal(txnOf(c), txnOf(recordDelete[0]), `${c.name}:${c.coll} in the record delete's transaction (same lsid and txnNumber)`);
    const entries = await db().collection("activities").find({ action: "record.updated", recordId: { $in: w.hs.map((h) => new ObjectId(h)) }, summary: "Linked record deleted" }).toArray();
    assert.equal(entries.length, 2);
    for (const e of entries) assert.doesNotMatch(JSON.stringify(e.changes), /T\d/, "IDs only");
    assert.equal((await db().collection("activities").countDocuments({ action: "record.deleted", recordId: new ObjectId(w.ts[0]) })), 1);
    const stale = await as(on, people.owner, "DELETE", `/api/v1/records/${w.ts[1]}?expectedVersion=9`);
    assert.equal(stale.status, 409, "a stale version is still 409 CONFLICT (not a 404)");
  });

  test("DELETE /records/:id: a failure inside the delete transaction AFTER the link writes rolls back everything (record, cells, rows, entries; no job); the next delete works", async () => {
    const w = await world(on, 2, "Fault");
    const ts0 = new ObjectId(w.ts[0]);
    assert.equal(await db().collection(COLLECTION).countDocuments({ toRecordId: ts0 }), 2, "two links to the record before");
    // The record.deleted entry is the LAST write of the delete transaction (record-service.js delete): fail it, inside the session.
    // R4's per-board queue (write-guard queueTurn) lets a waiter through after QUEUE_MAX_WAIT_MS even when a turn is never released,
    // so "the next delete succeeds" alone can't prove the failed delete released its board turns. Its process metrics can: a
    // waiter let through by the limit counts queue.timeouts; every top-level turn records one queue.wait sample.
    assert.equal(writeMetrics.enabled, true, "the write metrics are recording");
    const queueNow = () => { const s = writeMetrics.snapshot(); return { timeouts: s.counters["queue.timeouts"].total, turns: s.timings["queue.wait"].all?.count ?? 0 }; };
    const q0 = queueNow();
    const activities = on.dataLayer.services.records.repos.activities;
    const append = activities.append, own = Object.prototype.hasOwnProperty.call(activities, "append");
    activities.append = async (entry, options = {}) => {
      if (entry?.action === "record.deleted" && options.session) throw new Error("injected failure after the link writes");
      return append.call(activities, entry, options);
    };
    let failed;
    try { failed = await watch(on.dbName, () => as(on, people.owner, "DELETE", `/api/v1/records/${w.ts[0]}?expectedVersion=1`)); }
    finally { if (own) activities.append = append; else delete activities.append; }
    assert.equal(failed.result.status, 500, JSON.stringify(failed.result.body));
    // The link writes really ran (in the transaction) before the failure.
    assert.ok(failed.seen.some((c) => c.coll === "records" && c.name === "delete" && c.txn), "the record delete ran in the transaction");
    assert.ok(failed.seen.some((c) => c.coll === "records" && c.name === "update" && c.txn), "the source cells were pulled in the transaction");
    assert.ok(failed.seen.some((c) => c.coll === COLLECTION && c.name === "delete" && c.txn), "the link rows were deleted in the transaction");
    assert.ok(!failed.seen.some((c) => [COLLECTION, JOBS, "records"].includes(c.coll) && ["insert", "update", "delete", "findAndModify"].includes(c.name) && !c.txn), "no Connect / record write outside the transaction");
    // Nothing persisted.
    const kept = await db().collection("records").findOne({ _id: ts0 });
    assert.ok(kept, "the record still exists");
    assert.equal(kept.version, 1);
    for (const h of w.hs) {
      assert.deepEqual(await cell(h), w.ts, "the source cells keep the ID");
      assert.equal((await db().collection("records").findOne({ _id: new ObjectId(h) })).version, 1, "no version bump on the source records");
    }
    assert.equal(await db().collection(COLLECTION).countDocuments({ toRecordId: ts0 }), 2, "the link rows are intact");
    assert.equal(await db().collection("activities").countDocuments({ recordId: { $in: w.hs.map((h) => new ObjectId(h)) }, summary: "Linked record deleted" }), 0, "no link activity entry");
    assert.equal(await db().collection("activities").countDocuments({ action: "record.deleted", recordId: ts0 }), 0, "no record.deleted entry");
    assert.equal(await db().collection(JOBS).countDocuments({ "subject.recordIds": ts0 }), 0, "no cleanup job");
    const q1 = queueNow();
    assert.ok(q1.turns - q0.turns >= 2, "the failed delete took its board turns in R4's queue (the target board and the host board)");
    assert.equal(q1.timeouts, q0.timeouts, "the failed delete waited for no turn past the limit");
    // Nothing left held (board turns released): the same delete, on the same boards, takes its turns at once and cleans up.
    const startedAt = Date.now();
    const again = await as(on, people.owner, "DELETE", `/api/v1/records/${w.ts[0]}?expectedVersion=1`);
    const tookMs = Date.now() - startedAt;
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.deepEqual(again.body, { deleted: true, linksRemoved: 2 });
    for (const h of w.hs) assert.deepEqual(await cell(h), [w.ts[1]]);
    assert.equal(await db().collection(COLLECTION).countDocuments({ toRecordId: ts0 }), 0);
    const q2 = queueNow();
    assert.ok(q2.turns - q1.turns >= 2, "the follow-up delete went through the same boards' queue turns");
    assert.equal(q2.timeouts, q0.timeouts, "no queue wait reached QUEUE_MAX_WAIT_MS: the failed delete left no board turn held");
    assert.ok(tookMs < QUEUE_MAX_WAIT_MS, `the follow-up delete did not wait out the queue limit (${tookMs} ms)`);
  });

  test("POST /boards/:id/records/delete (bulk, group delete, move originals): one transaction for the whole batch; > the immediate limit → ONE records job", async () => {
    const w = await world(on, 3, "Bulk");
    const res = await as(on, people.owner, "POST", `/api/v1/boards/${w.target.id}/records/delete`, { records: [{ id: w.ts[0], expectedVersion: 1 }, { id: w.ts[1], expectedVersion: 1 }, { id: new ObjectId().toHexString(), expectedVersion: 1 }] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body, { deleted: 2, alreadyDeleted: 1, linksRemoved: 4 });
    for (const h of w.hs) assert.deepEqual(await cell(h), [w.ts[2]]);
    // Over the limit (service level, same wiring): the batch commits, nothing pulled, one job; the worker finishes it.
    const records = on.dataLayer.services.records;
    const before = records.recordLinks;
    records.recordLinks = new RecordLinkService({ db: db(), connection: on.connection, status: new RecordLinkStatus({ ok: true }), limits: { immediate: 1 } });
    try { await records.deleteMany(new ObjectId(w.target.id), { records: [{ id: w.ts[2], expectedVersion: 1 }] }, { userId: new ObjectId(), displayName: "Synthetic" }); }
    finally { records.recordLinks = before; }
    assert.equal(await db().collection(JOBS).countDocuments({ kind: "records", phase: { $ne: "done" }, "subject.recordIds": new ObjectId(w.ts[2]) }), 1);
    for (const h of w.hs) assert.deepEqual(await cell(h), [w.ts[2]], "all-or-job: untouched in the transaction");
    await worker().runCleanups({ until: "idle" });
    for (const h of w.hs) assert.deepEqual(await cell(h), []);
  });

  test("DELETE /boards/:id and DELETE /workspaces/:id: a board job per board in the deleting transaction; the worker pulls every link into them", async () => {
    const a = await world(on, 2, "BoardDel"), b = await world(on, 2, "WsDel");
    const t = (await as(on, people.owner, "GET", `/api/v1/boards/${a.target.id}`)).body.board;
    assert.equal((await as(on, people.owner, "DELETE", `/api/v1/boards/${a.target.id}?expectedVersion=${t.version}`)).status, 200);
    assert.equal(await db().collection(JOBS).countDocuments({ key: `board:${a.target.id}` }), 1);
    assert.equal((await as(on, people.owner, "DELETE", `/api/v1/workspaces/${b.ws.id}?expectedVersion=1`)).status, 200);
    assert.equal(await db().collection(JOBS).countDocuments({ key: `board:${b.target.id}` }), 1, "D7: the workspace's boards were listed and queued");
    await worker().runCleanups({ until: "idle" });
    for (const h of [...a.hs, ...b.hs]) assert.deepEqual(await cell(h), [], "no cell keeps an ID of a deleted board (D1)");
    assert.equal(await db().collection(COLLECTION).countDocuments({ toBoardId: { $in: [new ObjectId(a.target.id), new ObjectId(b.target.id)] } }), 0);
  });

  test("DELETE /boards/:id/columns/:key on a Connect column: its rows go in the column-delete transaction; re-adding the retired key while its job runs is 409 CLEANUP_PENDING", async () => {
    const w = await world(on, 2, "Col");
    let host = (await as(on, people.owner, "GET", `/api/v1/boards/${w.host.id}`)).body.board;
    const column = host.columns.find((c) => c.key === "client");
    const del = await as(on, people.owner, "DELETE", `/api/v1/boards/${w.host.id}/columns/client?expectedVersion=${host.version}`);
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.equal(await db().collection(COLLECTION).countDocuments({ fromBoardId: new ObjectId(w.host.id) }), 0);
    // A column job still running for that key (e.g. more rows than the immediate limit): Undo's re-add is refused until it is done.
    const now = new Date();
    await db().collection(JOBS).insertOne({ ...LC.newJob("column", { boardId: new ObjectId(w.host.id), columnKey: "client" }, LC.jobKey.column(w.host.id, "client"), null, now) });
    host = (await as(on, people.owner, "GET", `/api/v1/boards/${w.host.id}`)).body.board;
    const readd = await as(on, people.owner, "POST", `/api/v1/boards/${w.host.id}/columns`, { expectedVersion: host.version, column: { key: "client", label: column.label, type: "connect", link: column.link, multiple: true } });
    assert.equal(readd.status, 409, JSON.stringify(readd.body));
    assert.equal(readd.body.error.code, "CLEANUP_PENDING");
    await worker().runCleanups({ until: "idle" });
    const again = await as(on, people.owner, "POST", `/api/v1/boards/${w.host.id}/columns`, { expectedVersion: host.version, column: { key: "client", label: column.label, type: "connect", link: column.link, multiple: true } });
    assert.equal(again.status, 201, JSON.stringify(again.body));
  });

  test("POST /imports/:id/remove-board and the monday rollback go through deleteRecords / cleanupInbound (service level; D8)", async () => {
    const w = await world(on, 2, "Imp");
    const links = new RecordLinkService({ db: db(), connection: on.connection });
    // The removal's exact call shape (import-job-service runRemoval): version-1 records with the import's legacyId only.
    await db().collection("records").updateOne({ _id: new ObjectId(w.ts[0]) }, { $set: { legacyId: "import:abc:1" } });
    const r = await links.deleteRecords(new ObjectId(w.target.id), [new ObjectId(w.ts[0]), new ObjectId(w.ts[1])], { guard: { version: 1, legacyId: { $regex: "^import:abc:" } }, actor: { userId: new ObjectId(), displayName: "Importer" } });
    assert.equal(r.deleted, 1, "only the import's own unchanged record");
    for (const h of w.hs) assert.deepEqual(await cell(h), [w.ts[1]], "its inbound links pulled in the same transaction");
  });

  test("review M-1: a record created (single / batch) while its board is deleted is removed THROUGH the cleanup — its rows go with it (no orphan rows if the board job's outbound phase already ran)", async () => {
    const w = await world(on, 2, "M1");
    const records = on.dataLayer.services.records;
    const boards = records.repos.boards, real = boards.workspaceOf;
    const hostId = new ObjectId(w.host.id), actor = { userId: new ObjectId(), displayName: "Creator" };
    // Rows whose source record no longer exists (I2 orphans), apart from the two hosts the world made.
    const known = w.hs.map((h) => new ObjectId(h));
    const orphans = () => db().collection(COLLECTION).countDocuments({ fromBoardId: hostId, fromRecordId: { $nin: known } });
    boards.workspaceOf = async (id, ...rest) => (String(id) === w.host.id && !rest[0]?.session ? null : real.call(boards, id, ...rest)); // the board is gone at the settle read
    try {
      await assert.rejects(() => records.create(hostId, { values: { serial: "late", client: [w.ts[0]] } }, actor, {}, { links: records.recordLinks }), (e) => e.status === 404);
      assert.equal(await orphans(), 0, "single create: its rows are removed with it");
      await assert.rejects(() => records.createMany(hostId, { records: [{ values: { serial: "late1", client: [w.ts[0]] } }, { values: { serial: "late2", client: [w.ts[1]] } }] }, actor, {}, { links: records.recordLinks }), (e) => e.status === 404);
      assert.equal(await orphans(), 0, "batch create: its rows are removed with it");
    } finally { boards.workspaceOf = real; }
    assert.equal(await db().collection("records").countDocuments({ boardId: hostId, "values.serial": { $in: ["late", "late1", "late2"] } }), 0, "the late records are removed");
    // The board was only FAKED gone: the batch path's deleteByBoard also removed the world's two hosts, whose rows a real board
    // delete's job would remove. Remove them here so the --verify test below sees a consistent database.
    await db().collection(COLLECTION).deleteMany({ fromBoardId: hostId, fromRecordId: { $in: known } });
  });

  test("reconcile --verify reports 0 after every path above (the concurrent races are in connect-deletion-concurrency.test.js)", async () => {
    await worker().runCleanups({ until: "idle" });
    const v = await W.reconcileCli(on.dbName, ["--verify", "--all"]);
    assert.equal(v.code, 0, JSON.stringify(v.out));
  });

  test("System Health (administrators): relationCleanup with counts, words and job IDs only — no board / record IDs, names or values", async () => {
    const res = await as(on, people.owner, "GET", "/api/v1/admin/system-health");
    assert.equal(res.status, 200);
    const part = res.body.jobs.relationCleanup;
    assert.ok(part && part.enabled === true && part.ready === true, JSON.stringify(part));
    assert.ok(["healthy", "degraded", "unavailable"].includes(part.status));
    assert.equal(typeof part.jobs.completed24h, "number");
    assert.ok(part.jobs.completed24h >= 1);
    const text = JSON.stringify(part);
    const boards = await db().collection("boards").find({}, { projection: { _id: 1 } }).toArray();
    const recs = await db().collection("records").find({}, { projection: { _id: 1 }, limit: 200 }).toArray();
    for (const id of [...boards, ...recs].map((d) => d._id.toHexString())) assert.ok(!text.includes(id), "no board or record ID");
    assert.doesNotMatch(text, /Owner Person|Synthetic|Importer|"T\d|"H\d/, "no names or values");
  });

  test("System Health part isolation: a failing cleanup summary is { unavailable } and never hides the rest of the page", async () => {
    const links = on.app.locals.recordLinks;
    const real = links.healthSummary;
    links.healthSummary = async () => { throw Object.assign(new Error("boom secret"), { code: "CLEANUP_DOWN" }); };
    try {
      const res = await as(on, people.owner, "GET", "/api/v1/admin/system-health");
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.jobs.relationCleanup, { unavailable: true, error: "CLEANUP_DOWN" });
      assert.ok(res.body.server && res.body.database, "the rest is intact");
      assert.doesNotMatch(JSON.stringify(res.body), /boom secret/);
    } finally { links.healthSummary = real; }
  });
});
