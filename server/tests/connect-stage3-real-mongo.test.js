// Connect one-way, stage 3 (doc 25 §17 task list): C3.0-b no NEW links to archived boards / workspaces, C3.1-5 backlinks, C3.1-3
// paced orphan scan — through the REAL app (Entra sign-in) where a route is involved. With JARC_FEATURE_CONNECT_BOARDS OFF nothing
// changes: the backlinks route doesn't exist (404), /related carries no `archived` marker, and no command reaches recordLinks /
// recordLinkCleanups / workspaces from those reads (MongoDB command monitoring).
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
const CLI = require("../scripts/record-links-reconcile");

const JOBS = LC.CLEANUP_COLLECTION;
const stages = (plan) => { const out = []; const walk = (n) => { if (!n || typeof n !== "object") return; if (n.stage) out.push(n.stage); for (const v of Object.values(n)) if (v && typeof v === "object") walk(v); }; walk(plan); return out; };
const indexNames = (plan) => { const out = []; const walk = (n) => { if (!n || typeof n !== "object") return; if (n.indexName) out.push(n.indexName); for (const v of Object.values(n)) if (v && typeof v === "object") walk(v); }; walk(plan); return out; };

describe("Connect stage 3: C3.0-b archived targets, C3.1-5 backlinks, C3.1-3 paced orphan scan", { concurrency: false }, async () => {
  const uri = W.localUri();
  if (!uri || !(await W.portOpen())) { test("local test instance not running: SKIPPED, nothing proven here", { skip: true }, () => {}); return; }
  assert.match(uri, /^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//, "never anything but this machine");

  let client, issuer, on, off, people, dbName, status;
  const commands = [], sessions = new Map();
  const as = async (app, p, method, url, body) => {
    const k = `${app.url}|${p.oid}`;
    if (!sessions.has(k)) { const c = new SessionClient(app.url, app.entra.appOrigin); assert.equal((await c.signIn(p)).status, 201); sessions.set(k, c); }
    return sessions.get(k).request(method, url, body);
  };
  const watch = async (fn) => { const start = commands.length; const result = await fn(); return { result, seen: commands.slice(start).filter((c) => c.db === dbName) }; };
  const db = () => client.db(dbName);
  const id = async (p) => (await as(on, p, "GET", "/api/v1/me")).body.user.id;
  const member = async (ws, p, role) => assert.equal((await as(on, people.owner, "POST", `/api/v1/workspaces/${ws.id}/members`, { userId: await id(p), role })).status, 201);
  const boardOf = async (b) => (await as(on, people.owner, "GET", `/api/v1/boards/${b.id}`)).body.board;
  const conn = (key, b) => ({ key, label: key, type: "connect", link: { boardId: b.id }, multiple: true });
  const cols = (extra = []) => [{ key: "serial", label: "Item", type: "text", required: true }, ...extra];

  // wsA (editor MEMBER): targets T, host H (Connect client → T). wsB (editor: nothing): hidden S (Connect src → T). wsC (editor
  // MEMBER): destination D (Connect client → T) for the move.
  const world = async (name) => {
    const mkWs = async (n) => (await as(on, people.owner, "POST", "/api/v1/workspaces", { name: `${name} ${n}` })).body.workspace;
    const wsA = await mkWs("A"), wsB = await mkWs("B"), wsC = await mkWs("C");
    await member(wsA, people.editor, "MEMBER"); await member(wsC, people.editor, "MEMBER");
    const mk = async (ws, n, columns) => (await as(on, people.owner, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: `${name} ${n}`, columns: cols(columns) })).body.board;
    const T = await mk(wsA, "targets", []);
    const ts = (await as(on, people.owner, "POST", `/api/v1/boards/${T.id}/records/batch`, { records: ["T0", "T1", "T2", "T3"].map((serial) => ({ values: { serial } })) })).body.items.map((r) => r.id);
    const H = await mk(wsA, "host", [conn("client", T), { key: "count", label: "Count", type: "mirror", mirror: { via: "client", column: "serial", show: "count" } }]);
    const S = await mk(wsB, "hidden", [conn("src", T)]);
    const D = await mk(wsC, "dest", [conn("client", T)]);
    const h0 = (await as(on, people.owner, "POST", `/api/v1/boards/${H.id}/records`, { values: { serial: "H0", client: [ts[0], ts[1]] } })).body.record;
    const h1 = (await as(on, people.owner, "POST", `/api/v1/boards/${H.id}/records`, { values: { serial: "H1", client: [ts[0]] } })).body.record;
    const s0 = (await as(on, people.owner, "POST", `/api/v1/boards/${S.id}/records`, { values: { serial: "Secret S0", src: [ts[0]] } })).body.record;
    return { wsA, wsB, wsC, T, ts, H, S, D, h0, h1, s0 };
  };

  before(async () => {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, monitorCommands: true });
    client.on("commandStarted", (e) => commands.push({ db: e.databaseName, name: e.commandName, coll: typeof e.command?.[e.commandName] === "string" ? e.command[e.commandName] : null }));
    await client.connect();
    issuer = await createTokenIssuer();
    dbName = `jarc_migration_test_s3${crypto.randomBytes(6).toString("hex")}`;
    await ensureRecordLinks(client.db(dbName));
    await LC.ensureRecordLinkCleanups(client.db(dbName));
    const wrapper = { connect: async () => {}, close: async () => {}, startSession: (...a) => client.startSession(...a), db: () => client.db(dbName) };
    status = new RecordLinkStatus({ ok: true, jobs: true });
    on = await startEntraApp({ issuer, fake: wrapper, features: { connectBoards: true }, relations: status });
    off = await startEntraApp({ issuer, fake: wrapper, features: { connectBoards: false } });
    people = { owner: issuer.person("Owner Person", { admin: true }), editor: issuer.person("Host Editor") };
  });
  after(async () => {
    for (const app of [on, off]) await app?.close().catch(() => {});
    const d = client.db(dbName);
    for (const c of await d.listCollections({}, { nameOnly: true }).toArray().catch(() => [])) await d.collection(c.name).drop().catch(() => {});
    await client?.close();
  });

  // ---- Switch off
  test("SWITCH OFF: no backlinks route (404), /related has no `archived` marker for an archived target, no recordLinks / jobs / workspaces command", async () => {
    const w = await world("Off");
    assert.equal((await as(on, people.owner, "PATCH", `/api/v1/boards/${w.T.id}`, { expectedVersion: (await boardOf(w.T)).version, archived: true })).status, 200);
    const { result, seen } = await watch(async () => [
      await as(off, people.owner, "GET", `/api/v1/records/${w.ts[0]}/backlinks`),
      await as(off, people.owner, "GET", `/api/v1/boards/${w.H.id}/related?ids=${w.h0.id},${w.h1.id}`),
      await as(off, people.owner, "PATCH", `/api/v1/records/${w.h1.id}`, { expectedVersion: w.h1.version, values: { client: [w.ts[0], w.ts[2]] } })
    ]);
    const [back, rel, write] = result;
    assert.equal(back.status, 404, "no backlinks route while off");
    assert.equal(rel.status, 200);
    assert.equal(rel.body.archived, undefined);
    assert.equal(Object.keys(rel.body.linked.client).length, 2, "existing links read as before");
    assert.equal(write.status, 400, "Connect writes refused while off, as before");
    assert.doesNotMatch(write.body.error.message, /archived/);
    assert.deepEqual(seen.filter((c) => c.coll === COLLECTION || c.coll === JOBS || c.coll === "workspaces").map((c) => `${c.name}:${c.coll}`), []);
  });

  // ---- C3.0-b
  test("ON C3.0-b: archived target BOARD — new links 400 connect-archived (cell + new column); kept / removed links 200 (single and bulk); /related marks `archived` and still names the links", async () => {
    const w = await world("ArchB");
    assert.equal((await as(on, people.owner, "PATCH", `/api/v1/boards/${w.T.id}`, { expectedVersion: (await boardOf(w.T)).version, archived: true })).status, 200);
    const add = await as(on, people.owner, "PATCH", `/api/v1/records/${w.h1.id}`, { expectedVersion: w.h1.version, values: { client: [w.ts[0], w.ts[2]] } });
    assert.equal(add.status, 400, JSON.stringify(add.body));
    assert.equal(add.body.error.details.reason, "connect-archived");
    assert.match(add.body.error.message, /archived/);
    const create = await as(on, people.owner, "POST", `/api/v1/boards/${w.H.id}/records`, { values: { serial: "H2", client: [w.ts[3]] } });
    assert.equal(create.status, 400);
    assert.equal(create.body.error.details.reason, "connect-archived");
    const keep = await as(on, people.owner, "PATCH", `/api/v1/records/${w.h1.id}`, { expectedVersion: w.h1.version, values: { client: [w.ts[0]] } });
    assert.equal(keep.status, 200, "resending the stored links is not a new link");
    const shrink = await as(on, people.owner, "PATCH", `/api/v1/boards/${w.H.id}/records`, { items: [{ id: w.h0.id, expectedVersion: w.h0.version, values: { client: [w.ts[1]] } }] });
    assert.equal(shrink.status, 200, JSON.stringify(shrink.body));
    assert.deepEqual(shrink.body.items[0].values.client, [w.ts[1]]);
    const grow = await as(on, people.owner, "PATCH", `/api/v1/boards/${w.H.id}/records`, { items: [{ id: w.h0.id, expectedVersion: shrink.body.items[0].version, values: { client: [w.ts[1], w.ts[2]] } }] });
    assert.equal(grow.status, 400);
    assert.equal(grow.body.error.details.reason, "connect-archived");
    const rel = await as(on, people.owner, "GET", `/api/v1/boards/${w.H.id}/related?ids=${w.h0.id},${w.h1.id}`);
    assert.deepEqual(rel.body.archived, ["client"]);
    assert.deepEqual(Object.keys(rel.body.linked.client).sort(), [w.ts[0], w.ts[1]].sort(), "existing links stay readable");
    assert.deepEqual(rel.body.restricted, []);
    const host = await boardOf(w.H);
    const column = await as(on, people.owner, "POST", `/api/v1/boards/${w.H.id}/columns`, { expectedVersion: host.version, column: conn("again", w.T) });
    assert.equal(column.status, 400);
    assert.equal(column.body.error.details.reason, "connect-archived");
    // rows = cells after the refusals (nothing half-written)
    const r = await new RecordLinkService({ db: db(), connection: on.connection }).reconcile({ _id: new ObjectId(w.H.id), columns: host.columns });
    assert.equal(r.missing + r.extra, 0);
    // restored → linkable again
    assert.equal((await as(on, people.owner, "PATCH", `/api/v1/boards/${w.T.id}`, { expectedVersion: (await boardOf(w.T)).version, archived: false })).status, 200);
    const again = await as(on, people.owner, "PATCH", `/api/v1/records/${w.h1.id}`, { expectedVersion: keep.body.record.version, values: { client: [w.ts[0], w.ts[2]] } });
    assert.equal(again.status, 200);
  });

  test("ON C3.0-b: archived target WORKSPACE — new links refused (workspace message), marker on /related; a reader who can't open the target still gets 403 first (no archive oracle)", async () => {
    const w = await world("ArchW");
    const wsT = (await as(on, people.owner, "GET", `/api/v1/workspaces/${w.wsA.id}`)).body.workspace;
    // A hidden-target board for the editor: S's workspace B. The editor's host board X in wsC links S.
    const X = (await as(on, people.owner, "POST", `/api/v1/workspaces/${w.wsC.id}/boards`, { name: "ArchW X", columns: cols([conn("hid", w.S)]) })).body.board;
    const x0 = (await as(on, people.owner, "POST", `/api/v1/boards/${X.id}/records`, { values: { serial: "X0" } })).body.record;
    const wsB = (await as(on, people.owner, "GET", `/api/v1/workspaces/${w.wsB.id}`)).body.workspace;
    assert.equal((await as(on, people.owner, "PATCH", `/api/v1/workspaces/${w.wsB.id}`, { expectedVersion: wsB.version, archived: true })).status, 200);
    const hidden = await as(on, people.editor, "PATCH", `/api/v1/records/${x0.id}`, { expectedVersion: x0.version, values: { hid: [w.s0.id] } });
    assert.equal(hidden.status, 403, "authorization first: the archive state of a board the editor can't open is never revealed");
    assert.doesNotMatch(JSON.stringify(hidden.body), /archived/);
    assert.equal((await as(on, people.owner, "PATCH", `/api/v1/workspaces/${w.wsA.id}`, { expectedVersion: wsT.version, archived: true })).status, 200);
    const add = await as(on, people.editor, "PATCH", `/api/v1/records/${w.h1.id}`, { expectedVersion: w.h1.version, values: { client: [w.ts[0], w.ts[3]] } });
    assert.equal(add.status, 400, JSON.stringify(add.body));
    assert.equal(add.body.error.details.reason, "connect-archived");
    assert.match(add.body.error.message, /archived workspace/);
    const rel = await as(on, people.owner, "GET", `/api/v1/boards/${w.H.id}/related?ids=${w.h0.id}`);
    assert.deepEqual(rel.body.archived, ["client"]);
    assert.equal(Object.keys(rel.body.linked.client).length, 2);
    // A Connect column on D (wsC, not archived) linking T (archived workspace) can't be created.
    const col = await as(on, people.owner, "POST", `/api/v1/boards/${w.D.id}/columns`, { expectedVersion: (await boardOf(w.D)).version, column: conn("more", w.T) });
    assert.equal(col.status, 400);
    assert.equal(col.body.error.details.reason, "connect-archived");
    assert.equal((await as(on, people.owner, "PATCH", `/api/v1/workspaces/${w.wsA.id}`, { expectedVersion: (await as(on, people.owner, "GET", `/api/v1/workspaces/${w.wsA.id}`)).body.workspace.version, archived: false })).status, 200);
  });

  test("ON C3.0-b: the server-side move CARRIES links to an archived board (they are not new links)", async () => {
    const w = await world("ArchMv");
    assert.equal((await as(on, people.owner, "PATCH", `/api/v1/boards/${w.T.id}`, { expectedVersion: (await boardOf(w.T)).version, archived: true })).status, 200);
    const move = await as(on, people.owner, "POST", `/api/v1/boards/${w.H.id}/records/move`, { targetBoardId: w.D.id, records: [{ id: w.h0.id, expectedVersion: w.h0.version }] });
    assert.equal(move.status, 200, JSON.stringify(move.body));
    assert.deepEqual(move.body.items[0].values.client.sort(), [w.ts[0], w.ts[1]].sort());
  });

  test("ON review 32 M-2: the server move refuses a destination in an archived WORKSPACE (400 move-archived, workspace) after the permission checks — a mover who can't open it gets 403 / 404 first; nothing written", async () => {
    const w = await world("ArchWMv");
    const archive = async (ws) => { const doc = (await as(on, people.owner, "GET", `/api/v1/workspaces/${ws.id}`)).body.workspace; assert.equal((await as(on, people.owner, "PATCH", `/api/v1/workspaces/${ws.id}`, { expectedVersion: doc.version, archived: true })).status, 200); };
    await archive(w.wsB); await archive(w.wsC);
    const before = await db().collection("records").countDocuments();
    const hidden = await as(on, people.editor, "POST", `/api/v1/boards/${w.H.id}/records/move`, { targetBoardId: w.S.id, records: [{ id: w.h0.id, expectedVersion: w.h0.version }] });
    assert.ok([403, 404].includes(hidden.status), `authorization first: the archive state of a board the mover can't open is never revealed (${hidden.status})`);
    assert.doesNotMatch(JSON.stringify(hidden.body), /archived/i);
    const move = await as(on, people.editor, "POST", `/api/v1/boards/${w.H.id}/records/move`, { targetBoardId: w.D.id, records: [{ id: w.h0.id, expectedVersion: w.h0.version }] });
    assert.equal(move.status, 400, JSON.stringify(move.body));
    assert.equal(move.body.error.details.reason, "move-archived");
    assert.equal(move.body.error.details.archived, "workspace");
    assert.equal(await db().collection("records").countDocuments(), before, "nothing written");
    assert.equal((await as(on, people.owner, "GET", `/api/v1/records/${w.h0.id}`)).status, 200, "the original stays");
  });

  // ---- C3.1-5 backlinks
  test("ON C3.1-5 backlinks: owner sees every source; the editor sees only boards they can open — the hidden board is absent with no count, no marker, no ID", async () => {
    const w = await world("Back");
    const owner = await as(on, people.owner, "GET", `/api/v1/records/${w.ts[0]}/backlinks`);
    assert.equal(owner.status, 200, JSON.stringify(owner.body));
    assert.deepEqual(owner.body.items.map((i) => `${i.boardName}|${i.columnKey}|${i.name}`).sort(), [`Back host|client|H0`, `Back host|client|H1`, `Back hidden|src|Secret S0`].sort());
    assert.equal(owner.body.partial, undefined);
    const item = owner.body.items.find((i) => i.name === "H0");
    assert.deepEqual(Object.keys(item).sort(), ["archived", "boardId", "boardName", "columnKey", "columnLabel", "recordId", "name"].sort());
    assert.equal(item.boardId, w.H.id); assert.equal(item.recordId, w.h0.id); assert.equal(item.archived, false); assert.equal(item.columnLabel, "client");
    const editor = await as(on, people.editor, "GET", `/api/v1/records/${w.ts[0]}/backlinks`);
    assert.equal(editor.status, 200);
    assert.deepEqual(editor.body.items.map((i) => i.name).sort(), ["H0", "H1"]);
    assert.deepEqual(Object.keys(editor.body).sort(), ["items"], "no partial, no restricted marker, no count");
    const text = JSON.stringify(editor.body);
    for (const leak of [w.S.id, w.s0.id, "Secret", "hidden", "src"]) assert.doesNotMatch(text, new RegExp(leak), `nothing of the hidden board (${leak})`);
    // A record whose only inbound link is from the hidden board: the editor gets exactly what a record with none gets.
    const lone = (await as(on, people.owner, "POST", `/api/v1/boards/${w.S.id}/records`, { values: { serial: "Secret S1", src: [w.ts[2]] } })).body.record;
    assert.ok(lone);
    assert.deepEqual((await as(on, people.editor, "GET", `/api/v1/records/${w.ts[2]}/backlinks`)).body, (await as(on, people.editor, "GET", `/api/v1/records/${w.ts[3]}/backlinks`)).body);
    // Record view is required on the record itself: the hidden board's record is 404 for the editor.
    assert.equal((await as(on, people.editor, "GET", `/api/v1/records/${w.s0.id}/backlinks`)).status, 404);
    // Unknown query parameters are refused like elsewhere.
    assert.equal((await as(on, people.owner, "GET", `/api/v1/records/${w.ts[0]}/backlinks?x=1`)).status, 400);
  });

  test("ON C3.1-5 backlinks: cells are the truth — orphan / stale / retired / wrong-board rows are skipped; archived sources flagged; no Mirror values", async () => {
    const w = await world("Truth");
    const links = db().collection(COLLECTION);
    const row = (o) => ({ _id: new ObjectId(), v: 1, origin: "cell", createdAt: new Date(), toBoardId: new ObjectId(w.T.id), toRecordId: new ObjectId(w.ts[3]), ...o });
    const planted = [
      row({ fromBoardId: new ObjectId(w.H.id), fromRecordId: new ObjectId(), columnKey: "client" }), // orphan: no source record
      row({ fromBoardId: new ObjectId(w.H.id), fromRecordId: new ObjectId(w.h1.id), columnKey: "client" }), // stale: h1's cell has no ts[3]
      row({ fromBoardId: new ObjectId(w.H.id), fromRecordId: new ObjectId(w.h0.id), columnKey: "gone" }), // retired column
      row({ fromBoardId: new ObjectId(w.H.id), fromRecordId: new ObjectId(w.h0.id), columnKey: "client", toBoardId: new ObjectId(w.D.id) }) // wrong board
    ];
    await links.insertMany(planted);
    assert.deepEqual((await as(on, people.owner, "GET", `/api/v1/records/${w.ts[3]}/backlinks`)).body, { items: [] });
    await as(on, people.owner, "PATCH", `/api/v1/records/${w.h1.id}`, { expectedVersion: w.h1.version, archived: true });
    const back = (await as(on, people.owner, "GET", `/api/v1/records/${w.ts[0]}/backlinks`)).body;
    assert.equal(back.items.find((i) => i.name === "H1").archived, true);
    assert.doesNotMatch(JSON.stringify(back), /"count"|"values"/, "names only, no Mirror values");
    await links.deleteMany({ _id: { $in: planted.map((r) => r._id) } }); // the scan test below counts the whole collection
  });

  test("ON C3.1-5 backlinks: bounded to 200 visible rows with partial \"limit\"; rows from hidden boards never count towards it (no oracle)", async () => {
    const w = await world("Many");
    const batch = async (b, key, n, target, prefix) => { const r = await as(on, people.owner, "POST", `/api/v1/boards/${b.id}/records/batch`, { records: Array.from({ length: n }, (_, i) => ({ values: { serial: `${prefix}${i}`, [key]: [target] } })) }); assert.equal(r.status, 201, JSON.stringify(r.body).slice(0, 300)); };
    await batch(w.H, "client", 201, w.ts[1], "M"); // + h0 → 202 visible rows to ts[1]
    const owner = (await as(on, people.owner, "GET", `/api/v1/records/${w.ts[1]}/backlinks`)).body;
    assert.equal(owner.items.length, 200);
    assert.equal(owner.partial, "limit");
    await batch(w.S, "src", 250, w.ts[2], "Q"); // 250 hidden rows to ts[2]
    const editor = (await as(on, people.editor, "GET", `/api/v1/records/${w.ts[2]}/backlinks`)).body;
    assert.deepEqual(editor, { items: [] }, "hidden rows: no partial, no count");
    assert.equal((await as(on, people.owner, "GET", `/api/v1/records/${w.ts[2]}/backlinks`)).body.partial, "limit");
  });

  test("ON C3.1-5 backlinks: the reads use to_record (DISTINCT_SCAN / IXSCAN, no COLLSCAN, no in-memory SORT); at most 4 + B commands; link index not ready → unavailable, no recordLinks command", async () => {
    const w = await world("Plan");
    const to = new ObjectId(w.ts[0]);
    const distinct = await db().command({ explain: { distinct: COLLECTION, key: "fromBoardId", query: { toRecordId: to } }, verbosity: "queryPlanner" });
    assert.ok(indexNames(distinct.queryPlanner.winningPlan).includes("to_record"), JSON.stringify(distinct.queryPlanner.winningPlan));
    assert.ok(!stages(distinct.queryPlanner.winningPlan).includes("COLLSCAN"));
    const find = await db().collection(COLLECTION).find({ toRecordId: to, fromBoardId: { $in: [new ObjectId(w.H.id), new ObjectId(w.S.id)] } }, { sort: { fromBoardId: 1 }, limit: 201, hint: "to_record", projection: { _id: 0, fromBoardId: 1, fromRecordId: 1, columnKey: 1, toBoardId: 1 } }).explain("queryPlanner");
    const s = stages(find.queryPlanner.winningPlan);
    assert.ok(s.includes("IXSCAN") && !s.includes("COLLSCAN") && !s.includes("SORT"), s.join(","));
    assert.ok(indexNames(find.queryPlanner.winningPlan).every((n) => n === "to_record"));
    const { result, seen } = await watch(() => as(on, people.owner, "GET", `/api/v1/records/${w.ts[0]}/backlinks`));
    assert.equal(result.status, 200);
    const linkCmds = seen.filter((c) => c.coll === COLLECTION).map((c) => c.name);
    assert.deepEqual(linkCmds.sort(), ["distinct", "find"], "one distinct + one find on recordLinks");
    const sourceReads = seen.filter((c) => c.coll === "records" && c.name === "find").length;
    assert.ok(sourceReads <= 3, `record reads: the record itself + one per visible source board (${sourceReads})`);
    status.set({ ok: false, reason: "index-missing:to_record" });
    try {
      const { result: un, seen: unSeen } = await watch(() => as(on, people.owner, "GET", `/api/v1/records/${w.ts[0]}/backlinks`));
      assert.deepEqual(un.body, { items: [], status: "unavailable" });
      assert.deepEqual(unSeen.filter((c) => c.coll === COLLECTION), []);
    } finally { status.set({ ok: true, reason: null }); }
  });

  // ---- C3.1-3 paced orphan scan
  test("C3.1-3 scanOrphans: classifies every row (orphan / foreign / stale / retired / dangling / pending), report-only by default, resumable cursor, paced, apply deletes orphans only", async () => {
    const w = await world("Scan");
    const links = db().collection(COLLECTION);
    const svc = new RecordLinkService({ db: db(), connection: on.connection });
    const row = (o) => ({ _id: new ObjectId(), v: 1, origin: "cell", createdAt: new Date(), toBoardId: new ObjectId(w.T.id), toRecordId: new ObjectId(w.ts[3]), ...o });
    const goneBoard = new ObjectId();
    const planted = [
      row({ fromBoardId: new ObjectId(w.H.id), fromRecordId: new ObjectId(), columnKey: "client" }), // orphan
      row({ fromBoardId: goneBoard, fromRecordId: new ObjectId(), columnKey: "client" }), // orphan of a board that no longer exists
      row({ fromBoardId: new ObjectId(w.S.id), fromRecordId: new ObjectId(w.h0.id), columnKey: "src" }), // foreign: h0 is on H
      row({ fromBoardId: new ObjectId(w.H.id), fromRecordId: new ObjectId(w.h1.id), columnKey: "client" }), // stale
      row({ fromBoardId: new ObjectId(w.H.id), fromRecordId: new ObjectId(w.h0.id), columnKey: "gone" }) // retired
    ];
    await links.insertMany(planted);
    await db().collection("records").deleteOne({ _id: new ObjectId(w.ts[1]) }); // dangling: h0 → ts[1] (no cascade)
    const total = await links.countDocuments();
    const cells = JSON.stringify(await db().collection("records").find({}, { sort: { _id: 1 } }).toArray());
    const full = await svc.scanOrphans({});
    assert.equal(full.done, true); assert.equal(full.cursor, null);
    assert.equal(full.scanned, total);
    assert.deepEqual({ orphans: full.orphans, foreign: full.foreign, stale: full.stale, retired: full.retired, dangling: full.dangling, pending: full.pending, deleted: full.deleted }, { orphans: 2, foreign: 1, stale: 1, retired: 1, dangling: 1, pending: 0, deleted: 0 });
    assert.equal(await links.countDocuments(), total, "report-only: nothing deleted");
    // Resumable: 7 rows per batch, 2 batches per run, continue from the cursor until done → same counts, every row once.
    const sum = { scanned: 0, orphans: 0, foreign: 0, stale: 0, retired: 0, dangling: 0 };
    let from = null, runs = 0;
    for (;;) {
      const part = await svc.scanOrphans({ from, batch: 7, maxBatches: 2 });
      runs += 1;
      for (const k of Object.keys(sum)) sum[k] += part[k];
      if (part.done) break;
      assert.match(CLI.formatCursor(part.cursor), /^[0-9a-f]{24}:[A-Za-z0-9_-]+:([0-9a-f]{24}|-)$/);
      from = CLI.parseCursor(CLI.formatCursor(part.cursor));
      assert.ok(runs <= total);
    }
    assert.ok(runs >= Math.ceil(total / 14));
    assert.deepEqual(sum, { scanned: total, orphans: 2, foreign: 1, stale: 1, retired: 1, dangling: 1 });
    // Paced: n batches → n − 1 pauses.
    const t0 = Date.now();
    const paced = await svc.scanOrphans({ boardId: w.H.id, batch: 2, pauseMS: 40 });
    assert.ok(paced.batches >= 3);
    assert.ok(Date.now() - t0 >= 40 * (paced.batches - 1) - 5, "pauses between batches");
    // A pending cleanup job's coverage: never drift.
    const covered = await svc.scanOrphans({ cover: { covers: (r) => r.columnKey === "gone" } });
    assert.equal(covered.retired, 0); assert.equal(covered.pending, 1);
    // Apply: only the orphans go; cells untouched; the rest stays reported.
    const applied = await svc.scanOrphans({ apply: true });
    assert.equal(applied.deleted, 2);
    assert.equal(await links.countDocuments(), total - 2);
    assert.equal(JSON.stringify(await db().collection("records").find({}, { sort: { _id: 1 } }).toArray()), cells, "no cell changed");
    const after = await svc.scanOrphans({});
    assert.deepEqual([after.orphans, after.foreign, after.stale, after.retired, after.dangling], [0, 1, 1, 1, 1]);
    // Without transactions apply refuses.
    await assert.rejects(new RecordLinkService({ db: db() }).scanOrphans({ apply: true }), (e) => e.status === 503);
    // reconcile's I2 now comes from the paced scan (no $lookup): one orphan planted on H again.
    await links.insertOne(row({ fromBoardId: new ObjectId(w.H.id), fromRecordId: new ObjectId(), columnKey: "client" }));
    const hostColumns = (await boardOf(w.H)).columns;
    const start = commands.length;
    const rec = await svc.reconcile({ _id: new ObjectId(w.H.id), columns: hostColumns });
    assert.equal(rec.orphans, 1);
    assert.deepEqual(commands.slice(start).filter((c) => c.db === dbName && c.name === "aggregate"), [], "no $lookup aggregate");
  });

  test("C3.1-3 scan reads by index: from_board_column IXSCAN in _id order (no SORT, no COLLSCAN) and DISTINCT_SCAN for boards / keys", async () => {
    const b = new ObjectId();
    const find = await db().collection(COLLECTION).find({ fromBoardId: b, columnKey: "client", _id: { $gt: new ObjectId() } }, { sort: { _id: 1 }, limit: 200, hint: "from_board_column" }).explain("queryPlanner");
    const s = stages(find.queryPlanner.winningPlan);
    assert.ok(s.includes("IXSCAN") && !s.includes("SORT") && !s.includes("COLLSCAN"), s.join(","));
    for (const [key, query] of [["fromBoardId", {}], ["columnKey", { fromBoardId: b }]]) {
      const plan = (await db().command({ explain: { distinct: COLLECTION, key, query }, verbosity: "queryPlanner" })).queryPlanner.winningPlan;
      assert.ok(stages(plan).includes("DISTINCT_SCAN"), `${key}: ${stages(plan).join(",")}`);
      assert.ok(indexNames(plan).includes("from_board_column"));
    }
  });

  test("C3.1-3 CLI --orphans: report-only exit codes (1 drift, 3 not finished, 0 clean), cursor round trip, options only with --orphans, fails closed before setup", async () => {
    assert.throws(() => CLI.parseArgs(["--verify", "--all", "--local", "--db", "x", "--max-batches", "2"]), /go with --orphans/);
    assert.throws(() => CLI.parseArgs(["--orphans", "--all", "--local", "--db", "x", "--from", "nope"]), /--from/);
    assert.throws(() => CLI.parseArgs(["--orphans", "--all", "--local", "--db", "x", "--batch", "501"]), /--batch/);
    const args = CLI.parseArgs(["--orphans", "--all", "--local", "--db", "x", "--from", `${"a".repeat(24)}:client:-`, "--max-batches", "3", "--batch", "50", "--delete-orphans"]);
    assert.deepEqual([args.mode, args.from, args.maxBatches, args.batch, args.deleteOrphans], ["orphans", { boardId: "a".repeat(24), columnKey: "client", after: null }, 3, 50, true]);
    const drift = await CLI.run(db(), on.connection, { mode: "orphans", pauseMS: 0 });
    assert.equal(drift.exitCode, 1);
    assert.equal(drift.complete, true);
    assert.ok(drift.orphans.foreign >= 1);
    assert.equal(drift.orphans.deleteOrphans, false);
    const partial = await CLI.run(db(), on.connection, { mode: "orphans", pauseMS: 0, batch: 1, maxBatches: 1 });
    assert.equal(partial.complete, false);
    assert.match(partial.next, /^[0-9a-f]{24}:[A-Za-z0-9_-]+:([0-9a-f]{24}|-)$/);
    assert.ok([1, 3].includes(partial.exitCode));
    // A clean, separate database: exit 0; before setup: not ready, exit 1, nothing created.
    const cleanName = `${dbName}c`;
    const clean = client.db(cleanName);
    try {
      const notReady = await CLI.run(clean, on.connection, { mode: "orphans" });
      assert.equal(notReady.ready, false); assert.equal(notReady.exitCode, 1);
      assert.deepEqual(await clean.listCollections().toArray(), []);
      await ensureRecordLinks(clean);
      const ok = await CLI.run(clean, on.connection, { mode: "orphans" });
      assert.equal(ok.exitCode, 0); assert.equal(ok.complete, true); assert.equal(ok.next, null);
    } finally { for (const c of await clean.listCollections({}, { nameOnly: true }).toArray().catch(() => [])) await clean.collection(c.name).drop().catch(() => {}); }
  });
});
