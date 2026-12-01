// C3.0-a `broken` and the C3.1-4 server-side move through the REAL app (Entra sign-in) — and with JARC_FEATURE_CONNECT_BOARDS OFF
// nothing changes: a deleted target board still reads as restricted (no `broken`, no brokenColumns), the move route doesn't exist
// (404), and no command reaches recordLinks / recordLinkCleanups (MongoDB command monitoring).
// Local test MongoDB only (127.0.0.1:27027 single-node replica set; throwaway jarc_migration_test_* databases removed afterwards;
// skipped when the instance isn't running; never server/.env). Synthetic people and data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { MongoClient, ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const W = require("./support/connect-cleanup-world");
const { RecordLinkService, RecordLinkStatus, ensureRecordLinks, COLLECTION } = require("../src/relations/record-links");
const LC = require("../src/relations/link-cleanup");

const JOBS = LC.CLEANUP_COLLECTION;

describe("C3.0-a broken + C3.1-4 move through the app: on vs off", { concurrency: false }, async () => {
  const uri = W.localUri();
  if (!uri || !(await W.portOpen())) { test("local test instance not running: SKIPPED, nothing proven here", { skip: true }, () => {}); return; }
  assert.match(uri, /^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//, "never anything but this machine");

  let client, issuer, on, off, people, dbName;
  const commands = [], sessions = new Map();
  const as = async (app, p, method, url, body) => {
    const k = `${app.url}|${p.oid}`;
    if (!sessions.has(k)) { const c = new SessionClient(app.url, app.entra.appOrigin); assert.equal((await c.signIn(p)).status, 201); sessions.set(k, c); }
    return sessions.get(k).request(method, url, body);
  };
  const watch = async (fn) => { const start = commands.length; const result = await fn(); return { result, seen: commands.slice(start).filter((c) => c.db === dbName) }; };
  const connectCommands = (seen) => seen.filter((c) => c.coll === COLLECTION || c.coll === JOBS);
  const db = () => client.db(dbName);

  // Targets T (records ts), host H (Connect "client" → T, records hs linking ts), destination D (same Connect), elsewhere X → H.
  const world = async (name) => {
    const ws = (await as(on, people.owner, "POST", "/api/v1/workspaces", { name: `${name} space` })).body.workspace;
    const mk = async (n, columns) => (await as(on, people.owner, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: `${name} ${n}`, columns: [{ key: "serial", label: "Item", type: "text", required: true }, ...columns] })).body.board;
    const T = await mk("targets", []);
    const ts = (await as(on, people.owner, "POST", `/api/v1/boards/${T.id}/records/batch`, { records: [{ values: { serial: "T0" } }, { values: { serial: "T1" } }] })).body.items.map((r) => r.id);
    const conn = (key, b) => ({ key, label: key, type: "connect", link: { boardId: b.id }, multiple: true });
    const H = await mk("host", [conn("client", T), { key: "count", label: "Count", type: "mirror", mirror: { via: "client", column: "serial", show: "count" } }]);
    const D = await mk("dest", [conn("client", T), { key: "count", label: "Count", type: "mirror", mirror: { via: "client", column: "serial", show: "count" } }]);
    const X = await mk("elsewhere", [conn("src", H)]);
    const hs = [];
    for (let i = 0; i < 2; i += 1) hs.push((await as(on, people.owner, "POST", `/api/v1/boards/${H.id}/records`, { values: { serial: `H${i}`, client: ts } })).body.record);
    const x = (await as(on, people.owner, "POST", `/api/v1/boards/${X.id}/records`, { values: { serial: "X0", src: [hs[0].id] } })).body.record;
    return { ws, T, ts, H, D, X, hs, x };
  };

  before(async () => {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, monitorCommands: true });
    client.on("commandStarted", (e) => commands.push({ db: e.databaseName, name: e.commandName, coll: typeof e.command?.[e.commandName] === "string" ? e.command[e.commandName] : null }));
    await client.connect();
    issuer = await createTokenIssuer();
    dbName = `jarc_migration_test_br${crypto.randomBytes(6).toString("hex")}`;
    await ensureRecordLinks(client.db(dbName));
    await LC.ensureRecordLinkCleanups(client.db(dbName));
    const wrapper = { connect: async () => {}, close: async () => {}, startSession: (...a) => client.startSession(...a), db: () => client.db(dbName) };
    on = await startEntraApp({ issuer, fake: wrapper, features: { connectBoards: true }, relations: new RecordLinkStatus({ ok: true, jobs: true }) });
    off = await startEntraApp({ issuer, fake: wrapper, features: { connectBoards: false } });
    people = { owner: issuer.person("Owner Person", { admin: true }) };
  });
  after(async () => {
    for (const app of [on, off]) await app?.close().catch(() => {});
    const d = client.db(dbName);
    for (const c of await d.listCollections({}, { nameOnly: true }).toArray().catch(() => [])) await d.collection(c.name).drop().catch(() => {});
    await client?.close();
  });

  test("SWITCH OFF: a deleted target board reads exactly as before (restricted, no `broken`, no brokenColumns); the move route is 404; no Connect command", async () => {
    const w = await world("Off");
    await db().collection("boards").deleteOne({ _id: new ObjectId(w.T.id) }); // gone, cells untouched (as a pre-C3.1 delete)
    const { result, seen } = await watch(async () => [
      await as(off, people.owner, "GET", `/api/v1/boards/${w.H.id}/related?ids=${w.hs.map((h) => h.id).join(",")}`),
      await as(off, people.owner, "GET", `/api/v1/boards/${w.H.id}/records`),
      await as(off, people.owner, "POST", `/api/v1/boards/${w.H.id}/records/move`, { targetBoardId: w.D.id, records: [{ id: w.hs[0].id, expectedVersion: w.hs[0].version }] })
    ]);
    const [rel, list, move] = result;
    assert.equal(rel.status, 200);
    assert.ok(rel.body.restricted.includes("client"));
    assert.equal(rel.body.broken, undefined);
    assert.deepEqual(rel.body.unavailableReasons, {});
    assert.equal(list.status, 200);
    assert.ok(list.body.restrictedColumns.includes("client"));
    assert.equal(list.body.brokenColumns, undefined);
    assert.equal(move.status, 404, "no move route while off");
    assert.equal(await db().collection("records").countDocuments({ boardId: new ObjectId(w.D.id) }), 0);
    assert.deepEqual(connectCommands(seen).map((c) => `${c.name}:${c.coll}`), []);
  });

  test("ON: /related lists `broken` (not restricted; Mirrors connect-broken), the records page carries brokenColumns, no IDs served; new links 400 connect-broken, clearing 200", async () => {
    const w = await world("On");
    await db().collection("boards").deleteOne({ _id: new ObjectId(w.T.id) });
    const rel = await as(on, people.owner, "GET", `/api/v1/boards/${w.H.id}/related?ids=${w.hs.map((h) => h.id).join(",")}`);
    assert.equal(rel.status, 200);
    assert.deepEqual(rel.body.broken, ["client"]);
    assert.deepEqual(rel.body.restricted, []);
    assert.equal(rel.body.unavailableReasons.client, "broken");
    assert.equal(rel.body.unavailableReasons.count, "connect-broken");
    const list = await as(on, people.owner, "GET", `/api/v1/boards/${w.H.id}/records`);
    assert.deepEqual(list.body.brokenColumns, ["client"]);
    for (const id of w.ts) assert.doesNotMatch(JSON.stringify([rel.body, list.body]), new RegExp(id), "IDs of the deleted board's records are never served");
    const add = await as(on, people.owner, "PATCH", `/api/v1/records/${w.hs[1].id}`, { expectedVersion: w.hs[1].version, values: { client: [w.ts[0]] } });
    assert.equal(add.status, 400);
    assert.equal(add.body.error.details.reason, "connect-broken");
    const clear = await as(on, people.owner, "PATCH", `/api/v1/records/${w.hs[1].id}`, { expectedVersion: w.hs[1].version, values: { client: [] } });
    assert.equal(clear.status, 200, JSON.stringify(clear.body));
    assert.equal(await db().collection(COLLECTION).countDocuments({ fromRecordId: new ObjectId(w.hs[1].id) }), 0, "clearing removed its rows");
    // Review 32 M-4: a move drops the broken column's dead IDs SILENTLY — no droppedLinks count (doc 17), no IDs served.
    const move = await as(on, people.owner, "POST", `/api/v1/boards/${w.H.id}/records/move`, { targetBoardId: w.D.id, records: [{ id: w.hs[0].id, expectedVersion: w.hs[0].version }] });
    assert.equal(move.status, 200, JSON.stringify(move.body));
    assert.equal("droppedLinks" in move.body, false, "no count for a broken column");
    for (const id of w.ts) assert.doesNotMatch(JSON.stringify(move.body), new RegExp(id));
  });

  test("ON: POST /boards/:id/records/move — one transaction, new IDs, links carried, the inbound link pulled (linksRemoved for viewable boards), rows = cells; mismatch refused with nothing written", async () => {
    const w = await world("Mv");
    const move = await as(on, people.owner, "POST", `/api/v1/boards/${w.H.id}/records/move`, { targetBoardId: w.D.id, records: [{ id: w.hs[0].id, expectedVersion: w.hs[0].version }] });
    assert.equal(move.status, 200, JSON.stringify(move.body));
    assert.equal(move.body.moved.length, 1);
    assert.equal(move.body.moved[0].from, w.hs[0].id);
    assert.equal(move.body.items[0].id, move.body.moved[0].to);
    assert.deepEqual(move.body.items[0].values.client, w.ts);
    assert.equal(move.body.linksRemoved, 1);
    assert.equal((await as(on, people.owner, "GET", `/api/v1/records/${w.hs[0].id}`)).status, 404);
    assert.deepEqual((await as(on, people.owner, "GET", `/api/v1/records/${w.x.id}`)).body.record.values.src, []);
    const links = new RecordLinkService({ db: db(), connection: on.connection });
    for (const b of [w.H, w.D, w.X]) { const r = await links.reconcile({ _id: new ObjectId(b.id), columns: (await db().collection("boards").findOne({ _id: new ObjectId(b.id) })).columns }); assert.equal(r.missing + r.extra, 0); }
    // A destination whose "client" links another board: refused, nothing written.
    const other = (await as(on, people.owner, "POST", `/api/v1/workspaces/${w.ws.id}/boards`, { name: "Other", columns: [{ key: "serial", label: "Item", type: "text", required: true }, { key: "client", label: "client", type: "connect", link: { boardId: w.X.id }, multiple: true }] })).body.board;
    const before = await db().collection("records").countDocuments();
    const bad = await as(on, people.owner, "POST", `/api/v1/boards/${w.H.id}/records/move`, { targetBoardId: other.id, records: [{ id: w.hs[1].id, expectedVersion: w.hs[1].version }] });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.details.reason, "move-relation-mismatch");
    assert.equal(await db().collection("records").countDocuments(), before);
    const unknown = await as(on, people.owner, "POST", `/api/v1/boards/${w.H.id}/records/move`, { targetBoardId: w.D.id, records: [{ id: w.hs[1].id, expectedVersion: w.hs[1].version }], extra: 1 });
    assert.equal(unknown.status, 400, "unknown body fields are refused");
  });

  test("owner decision 2026-12-01: the tombstone read (ActivityRepository.deletedBoards) on real MongoDB — board.deleted entries only, newest first, bounded", async () => {
    const { ActivityRepository } = require("../src/repositories/mongo/activity-repository");
    const repo = new ActivityRepository(db());
    const gone = new ObjectId(), other = new ObjectId(), ws1 = new ObjectId(), ws2 = new ObjectId();
    await db().collection("activities").insertMany([
      { boardId: gone, workspaceId: ws1, action: "board.deleted", entityType: "board", createdAt: new Date(Date.now() - 60000) },
      { boardId: gone, workspaceId: ws2, action: "board.deleted", entityType: "board", createdAt: new Date() },
      { boardId: gone, workspaceId: ws1, action: "board.updated", entityType: "board", createdAt: new Date() },
      { boardId: other, workspaceId: ws1, action: "board.created", entityType: "board", createdAt: new Date() }
    ]);
    const rows = await repo.deletedBoards([gone, other]);
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => String(r.boardId) === String(gone) && !("_id" in r) && !("action" in r)));
    assert.equal(String(rows[0].workspaceId), String(ws2), "newest first");
    assert.deepEqual(await repo.deletedBoards([]), []);
  });
});
