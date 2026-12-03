// C3.1-1 dual-write (doc 25 §4, §13 C3.1-1, §13.1 "record-links-dual-write"): every Connect cell write of the session API (single /
// batch create, single / bulk update — the paths undo, duplicate and the browser move-copy use) goes through the ONE
// RecordLinkService writer: guard + tolerant drop + cell + recordLinks rows (+ activity) in ONE transaction; cells stay the source
// of truth. With JARC_FEATURE_CONNECT_BOARDS off, or with writes that carry no Connect key, Connect adds NOTHING (no recordLinks
// command, nothing added to R4's write): the only transactions are R4's own — every create (records insert + the O9 counter
// update of the board) and a PATCH of a counted column (versioned update + counter); a PATCH of a non-counted field stays a single
// non-transactional update — proven by MongoDB command monitoring (exact command lists and the counter update's operators).
//
// Real app (Entra sign-in) on the local test MongoDB only (127.0.0.1:27027 single-node replica set, URI from the git-ignored
// .env.migration-test; throwaway jarc_migration_test_* databases removed afterwards; skipped when the instance isn't running;
// never server/.env). Synthetic people and data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto"), fs = require("fs"), path = require("path");
const { MongoClient, ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const W = require("./support/connect-cleanup-world");
const { RecordLinkService, RecordLinkStatus, ensureRecordLinks, COLLECTION, BOUNDS, DIRECT_GATE } = require("../src/relations/record-links");

const SRC = path.join(__dirname, "..", "src");

describe("C3.1-1 single relationship writer: dual-write on real MongoDB", { concurrency: false }, async () => {
  const uri = W.localUri();
  if (!uri || !(await W.portOpen())) { test("local test instance not running: SKIPPED, nothing proven here", { skip: true }, () => {}); return; }
  assert.match(uri, /^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//, "never anything but this machine");

  let client, issuer, on, off, offFresh, notReady, people, ws, wsT, target, host, targets;
  const dbNames = [];
  const commands = []; // { db, name, coll, txn }
  const sessions = new Map();
  const as = async (app, p, method, url, body) => {
    const k = `${app.url}|${p.oid}`;
    if (!sessions.has(k)) { const c = new SessionClient(app.url, app.entra.appOrigin); assert.equal((await c.signIn(p)).status, 201); sessions.set(k, c); }
    return sessions.get(k).request(method, url, body);
  };
  const wrapper = (dbName) => ({ connect: async () => {}, close: async () => {}, startSession: (...a) => client.startSession(...a), db: () => client.db(dbName) });
  const newDb = () => { const n = `jarc_migration_test_t${crypto.randomBytes(6).toString("hex")}`; dbNames.push(n); return n; };
  // The commands sent to one database while fn runs.
  const watch = async (dbName, fn) => { const start = commands.length; const result = await fn(); return { result, seen: commands.slice(start).filter((c) => c.db === dbName) }; };
  const linkCommands = (seen) => seen.filter((c) => c.coll === COLLECTION);
  // R4's write transactions (as `name:collection`), and the proof that each board update in them is ONLY the O9 counter of `note`.
  const txnCommands = (seen) => seen.filter((c) => c.txn).map((c) => `${c.name}:${c.coll}`);
  const assertOnlyNoteCounter = (seen) => {
    const boardUpdates = seen.filter((c) => c.coll === "boards" && c.name === "update");
    assert.ok(boardUpdates.length > 0, "the counted writes updated the board");
    for (const c of boardUpdates) {
      assert.equal(c.txn, true, "the board counter update runs inside the record's transaction");
      assert.deepEqual(c.updates, [{ $inc: { "columnMeta.note.writes": 1 } }], "the board update is the O9 write counter of the written column and nothing else");
    }
  };
  const db = () => client.db(on.dbName);
  const rows = (filter = {}) => db().collection(COLLECTION).countDocuments(filter);
  const recordDoc = (id) => db().collection("records").findOne({ _id: new ObjectId(id) });
  const hostBoard = () => db().collection("boards").findOne({ _id: new ObjectId(host.id) });
  const reconcile = async () => new RecordLinkService({ db: db(), connection: on.connection }).reconcile(await hostBoard());
  const createHost = (app, p, values) => as(app, p, "POST", `/api/v1/boards/${host.id}/records`, { values: { serial: "H", ...values } });

  before(async () => {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, monitorCommands: true });
    // updates: the update documents of an `update` command (to prove what a board update in R4's transaction writes).
    client.on("commandStarted", (e) => commands.push({ db: e.databaseName, name: e.commandName, coll: typeof e.command?.[e.commandName] === "string" ? e.command[e.commandName] : null, txn: e.command?.autocommit === false, updates: e.commandName === "update" ? (e.command.updates || []).map((u) => u.u) : null }));
    await client.connect();
    issuer = await createTokenIssuer();
    // ON: Connect on, index created by the explicit setup (A1 shape) and checked ready.
    const onDb = newDb();
    await ensureRecordLinks(client.db(onDb));
    on = await startEntraApp({ issuer, fake: wrapper(onDb), features: { connectBoards: true }, relations: new RecordLinkStatus({ ok: true }) });
    on.dbName = onDb;
    // OFF on the SAME data (the switch turned off over existing Connect data) and NOT READY on the same data.
    off = await startEntraApp({ issuer, fake: wrapper(onDb), features: { connectBoards: false } });
    notReady = await startEntraApp({ issuer, fake: wrapper(onDb), features: { connectBoards: true }, relations: new RecordLinkStatus({ ok: false, reason: "missing" }) });
    // OFF on a fresh database (production today: no recordLinks collection at all).
    const freshDb = newDb();
    offFresh = await startEntraApp({ issuer, fake: wrapper(freshDb), features: { connectBoards: false } });
    offFresh.dbName = freshDb;
    people = { owner: issuer.person("Owner Person", { admin: true }), a: issuer.person("Employee Alpha") };
    ws = (await as(on, people.owner, "POST", "/api/v1/workspaces", { name: "Host space" })).body.workspace;
    wsT = (await as(on, people.owner, "POST", "/api/v1/workspaces", { name: "Target space" })).body.workspace;
    await as(on, people.owner, "POST", `/api/v1/workspaces/${ws.id}/members`, { userId: (await as(on, people.a, "GET", "/api/v1/me")).body.user.id, role: "MEMBER" });
    target = (await as(on, people.owner, "POST", `/api/v1/workspaces/${wsT.id}/boards`, { name: "Clients", columns: [{ key: "serial", label: "Client", type: "text", required: true }] })).body.board;
    targets = (await as(on, people.owner, "POST", `/api/v1/boards/${target.id}/records/batch`, { records: Array.from({ length: 120 }, (_, i) => ({ values: { serial: `C${i}` } })) })).body.items.map((r) => r.id);
    host = (await as(on, people.owner, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Projects", columns: [{ key: "serial", label: "Project", type: "text", required: true }, { key: "note", label: "Note", type: "text" }, { key: "client", label: "Clients", type: "connect", link: { boardId: target.id }, multiple: true }] })).body.board;
    assert.ok(host?.id, "host board with a Connect column");
  });
  after(async () => {
    for (const app of [on, off, notReady, offFresh]) await app?.close().catch(() => {});
    for (const n of dbNames) { const d = client.db(n); for (const c of await d.listCollections({}, { nameOnly: true }).toArray().catch(() => [])) await d.collection(c.name).drop().catch(() => {}); }
    await client?.close();
  });

  // ---- Dual-write ------------------------------------------------------------------------------------------------------------
  test("create: cell and rows written together in ONE transaction (every recordLinks write inside it); rows = cells", async () => {
    const { result: res, seen } = await watch(on.dbName, () => createHost(on, people.owner, { client: [targets[0], targets[1]] }));
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual(res.body.record.values.client, [targets[0], targets[1]]);
    assert.equal(res.body.record.version, 1);
    assert.equal(await rows({ fromRecordId: new ObjectId(res.body.record.id) }), 2);
    const writes = linkCommands(seen).filter((c) => ["update", "insert", "delete"].includes(c.name));
    assert.ok(writes.length >= 1, "rows were written");
    assert.ok(linkCommands(seen).every((c) => c.txn), "every recordLinks command ran inside the write transaction");
    assert.ok(seen.some((c) => c.coll === "records" && c.name === "insert" && c.txn), "the record insert is in the same transaction");
    assert.deepEqual(await reconcile(), { scanned: 1, missing: 0, extra: 0, applied: false });
  });

  test("batch create (the path of undo / duplicate / move-copy): every record's rows in the batch's transaction; rows = cells", async () => {
    const res = await as(on, people.owner, "POST", `/api/v1/boards/${host.id}/records/batch`, { records: [{ values: { serial: "B1", client: [targets[2]] } }, { values: { serial: "B2", client: [targets[2], targets[3]] } }, { values: { serial: "B3" } }] });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(await rows({ toRecordId: new ObjectId(targets[2]) }), 2);
    const r = await reconcile();
    assert.equal(r.missing + r.extra, 0);
  });

  test("single PATCH: links + another field → ONE version bump, rows follow the cell, ONE activity entry with IDs only (D2 / D3 of the write path)", async () => {
    const made = (await createHost(on, people.owner, { client: [targets[4], targets[5]] })).body.record;
    const res = await as(on, people.owner, "PATCH", `/api/v1/records/${made.id}`, { expectedVersion: 1, values: { client: [targets[5], targets[6]], note: "changed" } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.record.version, 2, "one write, one bump");
    assert.equal((await recordDoc(made.id)).version, 2);
    const linked = (await db().collection(COLLECTION).find({ fromRecordId: new ObjectId(made.id) }).toArray()).map((r) => r.toRecordId.toHexString()).sort();
    assert.deepEqual(linked, [targets[5], targets[6]].sort());
    const entries = await db().collection("activities").find({ action: "record.updated", recordId: new ObjectId(made.id) }).toArray();
    assert.equal(entries.length, 1);
    const linkChange = entries[0].changes.find((c) => c.field === "values.client");
    assert.deepEqual(linkChange, { field: "values.client", from: [targets[4], targets[5]], to: [targets[5], targets[6]] }, "IDs only");
    assert.doesNotMatch(JSON.stringify(linkChange), /C\d/, "no linked record names");
    const r = await reconcile();
    assert.equal(r.missing + r.extra, 0);
  });

  test("bulk PATCH: rows of every record follow; one bump each; rows = cells", async () => {
    const a = (await createHost(on, people.owner, { client: [targets[7]] })).body.record, b = (await createHost(on, people.owner, {})).body.record;
    const res = await as(on, people.owner, "PATCH", `/api/v1/boards/${host.id}/records`, { items: [{ id: a.id, expectedVersion: 1, values: { client: [] } }, { id: b.id, expectedVersion: 1, values: { client: [targets[8], targets[9]] } }] });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.items.map((i) => i.version), [2, 2]);
    assert.equal(await rows({ fromRecordId: new ObjectId(a.id) }), 0);
    assert.equal(await rows({ fromRecordId: new ObjectId(b.id) }), 2);
    const r = await reconcile();
    assert.equal(r.missing + r.extra, 0);
  });

  // ---- Link guard inside the transaction (TOCTOU fix) ---------------------------------------------------------------------------
  test("guard: a new link to an archived record or to a record not on the linked board → 400; nothing written (no record, no row, no bump)", async () => {
    await db().collection("records").updateOne({ _id: new ObjectId(targets[110]) }, { $set: { archived: true } });
    const before = { records: await db().collection("records").countDocuments({ boardId: new ObjectId(host.id) }), rows: await rows() };
    const archived = await createHost(on, people.owner, { client: [targets[110]] });
    assert.equal(archived.status, 400); assert.equal(archived.body.error.code, "VALIDATION_ERROR"); assert.match(archived.body.error.message, /archived/);
    const missing = await createHost(on, people.owner, { client: [new ObjectId().toHexString()] });
    assert.equal(missing.status, 400); assert.match(missing.body.error.message, /isn't on the linked board/);
    const wrongBoard = await createHost(on, people.owner, { client: [host.id] }); // a board ID, not a record of the target board
    assert.equal(wrongBoard.status, 400);
    assert.deepEqual({ records: await db().collection("records").countDocuments({ boardId: new ObjectId(host.id) }), rows: await rows() }, before);
    const made = (await createHost(on, people.owner, { client: [targets[10]] })).body.record;
    const upd = await as(on, people.owner, "PATCH", `/api/v1/records/${made.id}`, { expectedVersion: 1, values: { client: [targets[10], targets[110]], note: "x" } });
    assert.equal(upd.status, 400);
    const doc = await recordDoc(made.id);
    assert.deepEqual([doc.version, doc.values.client, doc.values.note || null], [1, [targets[10]], null], "the whole write refused: no partial note change");
    assert.equal(await rows({ fromRecordId: new ObjectId(made.id) }), 1);
  });

  test("tolerant write: a stored ID whose record is gone is dropped inside the transaction and reported (droppedLinks); rows follow", async () => {
    const made = (await createHost(on, people.owner, { client: [targets[11], targets[12]] })).body.record;
    await db().collection("records").deleteOne({ _id: new ObjectId(targets[12]) }); // deleted without the (C3.1-4) cascade
    const res = await as(on, people.owner, "PATCH", `/api/v1/records/${made.id}`, { expectedVersion: 1, values: { client: [targets[11], targets[12]], note: "kept" } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.droppedLinks, { client: 1 });
    assert.deepEqual(res.body.record.values.client, [targets[11]]);
    assert.equal(await rows({ fromRecordId: new ObjectId(made.id) }), 1);
    // Re-adding the gone ID is a NEW link: refused (only stored IDs are dropped tolerantly).
    assert.equal((await as(on, people.owner, "PATCH", `/api/v1/records/${made.id}`, { expectedVersion: 2, values: { client: [targets[11], targets[12]] } })).status, 400);
    const other = (await createHost(on, people.owner, { client: [targets[11], targets[13]] })).body.record;
    await db().collection("records").deleteOne({ _id: new ObjectId(targets[13]) });
    const bulk = await as(on, people.owner, "PATCH", `/api/v1/boards/${host.id}/records`, { items: [{ id: other.id, expectedVersion: 1, values: { client: [targets[11], targets[13]] } }] });
    assert.equal(bulk.status, 200, JSON.stringify(bulk.body)); assert.deepEqual(bulk.body.droppedLinks, { client: 1 });
    assert.equal(await rows({ fromRecordId: new ObjectId(other.id) }), 1);
  });

  test(`caps: > ${BOUNDS.write} link changes in one request → 400 and nothing written; ≤ 100 per cell stays enforced`, async () => {
    const before = { records: await db().collection("records").countDocuments({ boardId: new ObjectId(host.id) }), rows: await rows() };
    const hundred = targets.slice(0, 100);
    const res = await as(on, people.owner, "POST", `/api/v1/boards/${host.id}/records/batch`, { records: Array.from({ length: Math.floor(BOUNDS.write / 100) + 1 }, (_, i) => ({ values: { serial: `Cap${i}`, client: hundred } })) });
    assert.equal(res.status, 400, JSON.stringify(res.body)); assert.match(res.body.error.message, new RegExp(`At most ${BOUNDS.write}`));
    const cell = await createHost(on, people.owner, { client: targets.slice(0, 101) });
    assert.equal(cell.status, 400);
    assert.deepEqual({ records: await db().collection("records").countDocuments({ boardId: new ObjectId(host.id) }), rows: await rows() }, before);
  });

  test("concurrent edits converge: 8 parallel link saves on different records + 4 racing on one record (one wins, the rest 409) → rows = cells", async () => {
    const many = await Promise.all(Array.from({ length: 8 }, () => createHost(on, people.owner, {})));
    const one = (await createHost(on, people.owner, {})).body.record;
    const results = await Promise.all([
      ...many.map((m, i) => as(on, people.owner, "PATCH", `/api/v1/records/${m.body.record.id}`, { expectedVersion: 1, values: { client: [targets[20 + i], targets[30 + i]] } })),
      ...[0, 1, 2, 3].map((i) => as(on, people.owner, "PATCH", `/api/v1/records/${one.id}`, { expectedVersion: 1, values: { client: [targets[40 + i]] } }))
    ]);
    assert.deepEqual(results.slice(0, 8).map((r) => r.status), Array(8).fill(200));
    const racing = results.slice(8).map((r) => r.status).sort();
    assert.deepEqual(racing, [200, 409, 409, 409], `one winner on the same record (${racing})`);
    const winner = (await recordDoc(one.id)).values.client;
    assert.equal(await rows({ fromRecordId: new ObjectId(one.id) }), 1);
    assert.equal((await db().collection(COLLECTION).findOne({ fromRecordId: new ObjectId(one.id) })).toRecordId.toHexString(), winner[0]);
    const r = await reconcile();
    assert.equal(r.missing + r.extra, 0);
  });

  // ---- Permissions (S0-B rules: authorize first, before any value or database check) ---------------------------------------------
  test("S0-B: a host editor who can't open the linked board → 403 on link AND on clear, before any recordLinks or linked-record read", async () => {
    const made = (await createHost(on, people.owner, { client: [targets[50]] })).body.record;
    const { result, seen } = await watch(on.dbName, async () => [
      await createHost(on, people.a, { client: [targets[51]] }),
      await as(on, people.a, "PATCH", `/api/v1/records/${made.id}`, { expectedVersion: 1, values: { client: [] } }),
      await as(on, people.a, "PATCH", `/api/v1/boards/${host.id}/records`, { items: [{ id: made.id, expectedVersion: 1, values: { client: null } }] }),
      await as(on, people.a, "POST", `/api/v1/boards/${host.id}/records/batch`, { records: [{ values: { serial: "N", client: [new ObjectId().toHexString()] } }] })
    ]);
    assert.deepEqual(result.map((r) => r.status), [403, 403, 403, 403]);
    assert.ok(result.every((r) => r.body.error.code === "FORBIDDEN"));
    assert.equal(linkCommands(seen).length, 0, "no recordLinks command");
    assert.ok(!seen.some((c) => c.coll === "records" && c.txn), "no write transaction was opened");
    assert.deepEqual((await recordDoc(made.id)).values.client, [targets[50]]);
    // The same person editing another field of that record: allowed, and the link cell is untouched.
    const note = await as(on, people.a, "PATCH", `/api/v1/records/${made.id}`, { expectedVersion: 1, values: { note: "by a" } });
    assert.equal(note.status, 200);
    assert.equal(note.body.record.values.client, undefined, "the restricted cell is left out of the response");
  });

  // ---- Nothing changes without a Connect key / with the switch off --------------------------------------------------------------
  test("D-C-2: writes without a Connect key on a board WITH Connect columns: no recordLinks command; only R4's own transactions (create, counted PATCH); a non-counted PATCH stays non-transactional", async () => {
    const { result, seen } = await watch(on.dbName, async () => {
      const c = await createHost(on, people.owner, { note: "plain" });
      const u = await as(on, people.owner, "PATCH", `/api/v1/records/${c.body.record.id}`, { expectedVersion: 1, values: { note: "plain 2" } });
      return [c, u];
    });
    assert.deepEqual(result.map((r) => r.status), [201, 200]);
    assert.deepEqual(linkCommands(seen).map((c) => `${c.name}:${c.txn}`), []);
    assert.deepEqual(txnCommands(seen), ["insert:records", "update:boards", "findAndModify:records", "update:boards"],
      "the only transactions are R4's: the create (insert + counter) and the counted PATCH (versioned update + counter) — no recordLinks, no activity, nothing else");
    assertOnlyNoteCounter(seen);
    // A PATCH of a non-counted field (the Item column, never convertible): one versioned update, no transaction, no board update.
    const plain = await watch(on.dbName, () => as(on, people.owner, "PATCH", `/api/v1/records/${result[0].body.record.id}`, { expectedVersion: 2, values: { serial: "H renamed" } }));
    assert.equal(plain.result.status, 200, JSON.stringify(plain.result.body));
    assert.deepEqual(linkCommands(plain.seen), [], "no recordLinks command");
    assert.deepEqual(txnCommands(plain.seen), [], "a non-counted single PATCH opens no transaction");
    assert.ok(plain.seen.some((c) => c.coll === "records" && c.name === "findAndModify" && !c.txn), "the record was written by one non-transactional versioned update");
    assert.ok(!plain.seen.some((c) => c.coll === "boards" && c.name === "update"), "no board update (nothing counted)");
  });

  test("SWITCH OFF over existing Connect data: Connect keys refused (400) before anything; other writes work; recordLinks is never touched", async () => {
    const made = (await createHost(on, people.owner, { client: [targets[60]] })).body.record;
    const rowsBefore = await rows();
    // Sign in to the OFF app first, so the watched windows hold only the requests below (no sign-in writes).
    assert.equal((await as(off, people.owner, "GET", "/api/v1/me")).status, 200);
    // The four Connect writes, watched on their own: refused before anything is written.
    const refused = await watch(on.dbName, async () => [
      await createHost(off, people.owner, { client: [targets[61]] }),
      await as(off, people.owner, "PATCH", `/api/v1/records/${made.id}`, { expectedVersion: 1, values: { client: [] } }),
      await as(off, people.owner, "PATCH", `/api/v1/boards/${host.id}/records`, { items: [{ id: made.id, expectedVersion: 1, values: { client: [targets[62]] } }] }),
      await as(off, people.owner, "POST", `/api/v1/boards/${host.id}/records/batch`, { records: [{ values: { serial: "N", client: [targets[63]] } }] })
    ]);
    assert.deepEqual(refused.result.map((r) => r.status), [400, 400, 400, 400]);
    for (const r of refused.result) assert.match(r.body.error.message, /switched off/);
    const WRITES = new Set(["insert", "update", "delete", "findAndModify"]);
    assert.deepEqual(refused.seen.filter((c) => [COLLECTION, "records", "boards", "activities"].includes(c.coll) && WRITES.has(c.name)).map((c) => `${c.name}:${c.coll}`), [],
      "the refused writes sent no write command (records, boards, activities, recordLinks)");
    assert.deepEqual(txnCommands(refused.seen), [], "the refused writes opened no transaction");
    // The other writes work, with R4's transactions only (create; counted PATCH), and a non-counted PATCH stays non-transactional.
    const { result, seen } = await watch(on.dbName, async () => [
      await createHost(off, people.owner, { note: "off" }),
      await as(off, people.owner, "PATCH", `/api/v1/records/${made.id}`, { expectedVersion: 1, values: { note: "off edit" } }),
      await as(off, people.owner, "GET", `/api/v1/boards/${host.id}/records`)
    ]);
    assert.deepEqual(result.map((r) => r.status), [201, 200, 200]);
    assert.deepEqual(txnCommands(seen), ["insert:records", "update:boards", "findAndModify:records", "update:boards"],
      "the only transactions are R4's: the create (insert + counter) and the counted PATCH (versioned update + counter)");
    assertOnlyNoteCounter(seen);
    const plain = await watch(on.dbName, () => as(off, people.owner, "PATCH", `/api/v1/records/${made.id}`, { expectedVersion: 2, values: { serial: "H off" } }));
    assert.equal(plain.result.status, 200, JSON.stringify(plain.result.body));
    assert.deepEqual(txnCommands(plain.seen), [], "a non-counted single PATCH opens no transaction");
    assert.ok(plain.seen.some((c) => c.coll === "records" && c.name === "findAndModify" && !c.txn), "one non-transactional versioned update");
    assert.ok(!plain.seen.some((c) => c.coll === "boards" && c.name === "update"), "no board update (nothing counted)");
    assert.equal([...refused.seen, ...seen, ...plain.seen].filter((c) => c.coll === COLLECTION).length, 0, "no command of any kind on recordLinks while the switch is off");
    assert.equal(await rows(), rowsBefore);
    assert.deepEqual((await recordDoc(made.id)).values.client, [targets[60]], "existing links keep reading as they are");
  });

  test("SWITCH OFF on a database without recordLinks (production today): every record write works; the collection is never created or named", async () => {
    const fresh = client.db(offFresh.dbName);
    const { result, seen } = await watch(offFresh.dbName, async () => {
      const w = (await as(offFresh, people.owner, "POST", "/api/v1/workspaces", { name: "Plain" })).body.workspace;
      const b = (await as(offFresh, people.owner, "POST", `/api/v1/workspaces/${w.id}/boards`, { name: "Plain", columns: [{ key: "serial", label: "Item", type: "text", required: true }, { key: "note", label: "Note", type: "text" }] })).body.board;
      const one = await as(offFresh, people.owner, "POST", `/api/v1/boards/${b.id}/records`, { values: { serial: "1" } });
      const batch = await as(offFresh, people.owner, "POST", `/api/v1/boards/${b.id}/records/batch`, { records: [{ values: { serial: "2" } }, { values: { serial: "3" } }] });
      const patch = await as(offFresh, people.owner, "PATCH", `/api/v1/records/${one.body.record.id}`, { expectedVersion: 1, values: { note: "n" } });
      const bulk = await as(offFresh, people.owner, "PATCH", `/api/v1/boards/${b.id}/records`, { items: batch.body.items.map((i) => ({ id: i.id, expectedVersion: 1, values: { note: "m" } })) });
      const del = await as(offFresh, people.owner, "DELETE", `/api/v1/records/${one.body.record.id}?expectedVersion=2`);
      return [one, batch, patch, bulk, del];
    });
    assert.deepEqual(result.map((r) => r.status), [201, 201, 200, 200, 200]);
    assert.deepEqual(linkCommands(seen).map((c) => `${c.name}:${c.txn}`), []);
    assert.deepEqual(await fresh.listCollections({ name: COLLECTION }).toArray(), [], "never created");
  });

  test("NOT READY (index check failed): Connect writes 503 RELATIONS_UNAVAILABLE before anything; recordLinks untouched; other writes work", async () => {
    const { result, seen } = await watch(on.dbName, async () => [await createHost(notReady, people.owner, { client: [targets[70]] }), await createHost(notReady, people.owner, { note: "fine" })]);
    assert.deepEqual(result.map((r) => r.status), [503, 201]);
    assert.equal(result[0].body.error.code, "RELATIONS_UNAVAILABLE");
    assert.deepEqual(linkCommands(seen).map((c) => `${c.name}:${c.txn}`), []);
  });

  // ---- Atomicity (service level: a failure after the cell write leaves nothing) ------------------------------------------------
  test("atomicity: a failure after the cell write (rows step) rolls back the cell, the version and the activity entry", async () => {
    const made = (await createHost(on, people.owner, { client: [targets[80]] })).body.record;
    const records = on.dataLayer.services.records;
    const links = new RecordLinkService({ db: db(), connection: on.connection });
    links.syncRecords = async () => { throw new Error("injected after the cell write"); };
    const actor = { userId: new ObjectId(), displayName: "Synthetic" };
    await assert.rejects(records.update(new ObjectId(made.id), { expectedVersion: 1, values: { client: [targets[81]], note: "lost" } }, actor, { everyone: true }, { links, report: {} }), /injected/);
    const doc = await recordDoc(made.id);
    assert.deepEqual([doc.version, doc.values.client, doc.values.note || null], [1, [targets[80]], null]);
    assert.equal(await db().collection("activities").countDocuments({ recordId: new ObjectId(made.id), action: "record.updated" }), 0);
    await assert.rejects(records.createMany(new ObjectId(host.id), { records: [{ values: { serial: "Z", client: [targets[82]] } }] }, actor, { everyone: true }, { links, report: {} }), /injected/);
    assert.equal(await db().collection("records").countDocuments({ "values.serial": "Z" }), 0);
    assert.equal(await rows({ toRecordId: new ObjectId(targets[82]) }), 0);
  });

  // ---- G4 seam ---------------------------------------------------------------------------------------------------------------------
  test("G4 seam: every relationship write runs through gate.onBoard(<host board id>) (the pass-through until R4)", async () => {
    assert.equal(DIRECT_GATE.kind, "direct");
    const calls = [];
    const gate = { kind: "spy", onBoard: (boardId, fn) => { calls.push(boardId); return fn(); } };
    const links = new RecordLinkService({ db: db(), connection: on.connection, gate });
    const actor = { userId: new ObjectId(), displayName: "Synthetic" };
    const records = on.dataLayer.services.records;
    const made = await records.create(new ObjectId(host.id), { values: { serial: "G", client: [targets[90]] } }, actor, { everyone: true }, { links, report: {} });
    await records.update(made._id, { expectedVersion: 1, values: { client: [targets[91]] } }, actor, { everyone: true }, { links, report: {} });
    await records.createMany(new ObjectId(host.id), { records: [{ values: { serial: "G2", client: [targets[92]] } }] }, actor, { everyone: true }, { links, report: {} });
    await records.updateMany(new ObjectId(host.id), { items: [{ id: made._id.toHexString(), expectedVersion: 2, values: { client: [] } }] }, actor, { everyone: true }, { links, report: {} });
    await links.setLinks(await hostBoard(), made._id, "client", [targets[93]], 3);
    assert.deepEqual(calls, Array(5).fill(host.id));
    await records.update(made._id, { expectedVersion: 4, values: { note: "no link" } }, actor, { everyone: true }, { links, report: {} });
    assert.equal(calls.length, 5, "a write without a Connect key doesn't enter the gate");
  });

  // G-1 (R4 merged): the app's RecordLinkService takes write-guard boardGate. Here a spy wraps it to see the board turns.
  test("G4: relationship writes take the board's turn in R4's per-board queue; a value for a converting column refuses the write before any row (409 COLUMN_CONVERTING); a link-only write proceeds and is never counted", async () => {
    const guard = require("../src/conversion/write-guard");
    assert.equal(on.app.locals.recordLinks?.gate, guard.boardGate, "the app's single writer uses R4's gate");
    const entered = [];
    const gate = {
      kind: "r4-spy",
      onBoard: (b, fn, o) => guard.boardGate.onBoard(b, () => { entered.push(guard.heldBoardIds()); return fn(); }, o),
      onBoards: (ids, fn, o) => guard.boardGate.onBoards(ids, () => { entered.push(guard.heldBoardIds()); return fn(); }, o)
    };
    const links = new RecordLinkService({ db: db(), connection: on.connection, gate });
    const actor = { userId: new ObjectId(), displayName: "Synthetic" };
    const records = on.dataLayer.services.records;
    const hostId = new ObjectId(host.id);
    const made = await records.create(hostId, { values: { serial: "R4", client: [targets[94]] } }, actor, { everyone: true }, { links, report: {} });
    assert.deepEqual(entered, [[host.id]], "one turn of the host board's R4 queue");
    const jobId = new ObjectId();
    await db().collection(guard.CONVERSION_JOBS).insertOne({ _id: jobId, boardId: hostId, columnKey: "note", active: true, state: "applying", pendingDefaults: [] });
    await db().collection("boards").updateOne({ _id: hostId }, { $set: { "columnMeta.note.lock": { jobId, kind: "convert", since: new Date(), to: "number", writes: 0 } } });
    try {
      const rowsBefore = await rows({ fromRecordId: made._id });
      await assert.rejects(records.update(made._id, { expectedVersion: 1, values: { client: [targets[95]], note: "x" } }, actor, { everyone: true }, { links, report: {} }), (e) => e.code === "COLUMN_CONVERTING");
      assert.equal(await rows({ fromRecordId: made._id }), rowsBefore, "no recordLinks row written");
      assert.equal(await rows({ toRecordId: new ObjectId(targets[95]) }), 0);
      const kept = await recordDoc(made._id.toHexString());
      assert.deepEqual([kept.version, kept.values.client], [1, [targets[94]]], "nothing written");
      // Connect is never locked or counted: a link-only write proceeds while Note converts.
      const ok = await records.update(made._id, { expectedVersion: 1, values: { client: [targets[96]] } }, actor, { everyone: true }, { links, report: {} });
      assert.equal(ok.version, 2);
      assert.equal(await rows({ toRecordId: new ObjectId(targets[96]) }), 1);
      const meta = (await hostBoard()).columnMeta || {};
      assert.equal(meta.note.lock.writes, 0, "the converting column's counter never moves");
      assert.equal(meta.client, undefined, "a Connect cell is never counted");
    } finally {
      await db().collection("boards").updateOne({ _id: hostId }, { $unset: { "columnMeta.note.lock": "" } });
      await db().collection(guard.CONVERSION_JOBS).updateOne({ _id: jobId }, { $set: { active: false, state: "done" } });
    }
  });

  // ---- Static: one writer ----------------------------------------------------------------------------------------------------------
  test("single writer: only relations/record-links.js names the collection; every record write path stages then syncs through it", () => {
    const files = fs.readdirSync(SRC, { recursive: true }).map(String).filter((f) => f.endsWith(".js"));
    // The collection NAME as a string literal (services hold a `recordLinks` service property since C3.1-4).
    const naming = files.filter((f) => new RegExp(`["'\x60]${COLLECTION}["'\x60]`).test(fs.readFileSync(path.join(SRC, f), "utf8"))).map((f) => f.split(path.sep).join("/"));
    assert.deepEqual(naming, ["relations/record-links.js"]);
    const rs = fs.readFileSync(path.join(SRC, "services", "record-service.js"), "utf8");
    assert.equal((rs.match(/links\.stageCells\(/g) || []).length, 4, "create, update, createMany, updateMany");
    assert.equal((rs.match(/links\.syncRecords\(/g) || []).length, 4);
    const routes = fs.readFileSync(path.join(SRC, "routes", "resources.js"), "utf8");
    // 629315f: the single create / PATCH routes moved into services/record-writes.js (shared with the external API): 2 + 2.
    const shared = fs.readFileSync(path.join(SRC, "services", "record-writes.js"), "utf8");
    assert.equal((routes.match(/authorizeOnly: Boolean\(linkOpts\.links\)/g) || []).length, 2, "batch create / bulk update routes");
    assert.equal((shared.match(/authorizeOnly: Boolean\(linkOpts\.links\)/g) || []).length, 2, "single create / update (session and external API)");
  });
});
