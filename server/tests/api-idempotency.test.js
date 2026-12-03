// Durable Idempotency-Key handling for external API record creates (services/api-idempotency-service.js), in memory: the fake
// MongoDB with the real repositories and the real RecordService, and an injected clock. Every branch of the reservation /
// replay / in-progress / stale-takeover / client-error cleanup algorithm (02-WRITE-API-DESIGN.md §4). Races and the real
// unique and TTL indexes are proven on a real MongoDB in api-idempotency-real-mongo.test.js. Synthetic data only.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { FakeMongoClient } = require("./support/fake-mongo");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase, COLLECTIONS, INDEXES, FEATURE_COLLECTIONS } = require("../src/db/bootstrap");
const { createDataLayer } = require("../src/data-layer");
const { MemoryFileStore } = require("../src/files/file-store");
const { ApiIdempotencyService, canonicalJson, payloadHash, checkKey, LEASE_MS, RETENTION_MS, RETRY_GUIDANCE } = require("../src/services/api-idempotency-service");
const { ApiError } = require("../src/middleware/errors");

const silent = { log() {}, info() {}, warn() {}, error() {} };
const START = Date.UTC(2026, 11, 3, 1, 0, 0);

async function world() {
  const fake = new FakeMongoClient();
  const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
  await connection.connect();
  await ensureDatabase(connection.db);
  const db = connection.db;
  const dl = createDataLayer({ connection, logger: silent, fileStore: new MemoryFileStore(), environment: "test" });
  const clock = { t: START };
  const service = new ApiIdempotencyService({ repos: dl.repos, logger: silent, now: () => new Date(clock.t) });
  const user = { _id: new ObjectId(), tenantId: "t", source: "entra", status: "active", displayName: "Synthetic Owner", createdAt: new Date() };
  await db.collection("users").insertOne(user);
  const actor = { userId: user._id, kind: "entra", isSystemAdmin: false, displayName: user.displayName };
  const ws = await dl.services.workspaces.create({ name: "Synthetic idempotency" }, actor);
  const columns = [{ key: "serial", label: "Item", type: "text", required: true }];
  const board = await dl.services.boards.create(ws._id, { name: "Synthetic A", columns }, actor);
  const other = await dl.services.boards.create(ws._id, { name: "Synthetic B", columns }, actor);
  const tokenId = new ObjectId();
  const calls = [];
  const creator = (payload, boardId = board._id) => async (id) => { calls.push(id); return dl.services.records.create(boardId, payload, actor, undefined, { id }); };
  const run = (key, payload, { token = tokenId, boardId = board._id, create = creator(payload, boardId) } = {}) => service.runCreate({ tokenId: token, key, boardId, payload }, create);
  const count = () => db.collection(COLLECTIONS.records).countDocuments({});
  const reservation = (key, token = tokenId) => db.collection(COLLECTIONS.apiIdempotencyKeys).findOne({ tokenId: token, key });
  // A reservation as a request that stopped part-way would have left it.
  const leave = async (key, payload, { at = START, recordId = new ObjectId(), boardId = board._id } = {}) => {
    const doc = { _id: new ObjectId(), tokenId, key, boardId, operation: "record.create", payloadHash: payloadHash(payload), recordId, state: "pending", status: null, createdAt: new Date(at), updatedAt: new Date(at), expiresAt: new Date(at + RETENTION_MS) };
    await db.collection(COLLECTIONS.apiIdempotencyKeys).insertOne(doc);
    return doc;
  };
  return { db, dl, clock, service, actor, board, other, tokenId, calls, creator, run, count, reservation, leave };
}
const payload = (serial = "S-1") => ({ values: { serial } });
const code = (c) => (e) => e instanceof ApiError && e.code === c;

describe("Idempotency-Key validation and payload hashing", () => {
  test("missing key → 400 IDEMPOTENCY_KEY_REQUIRED; malformed → 400 VALIDATION_ERROR; 1–128 of [A-Za-z0-9._:-] accepted", () => {
    for (const k of [undefined, null, ""]) assert.throws(() => checkKey(k), (e) => e.status === 400 && e.code === "IDEMPOTENCY_KEY_REQUIRED");
    for (const k of ["a b", "x".repeat(129), "ü", "a/b", "a\nb", 12, ["a"], "{}"]) assert.throws(() => checkKey(k), (e) => e.status === 400 && e.code === "VALIDATION_ERROR", String(k));
    for (const k of ["a", "x".repeat(128), "A.b_c:d-1", "550e8400-e29b-41d4-a716-446655440000"]) assert.equal(checkKey(k), k);
  });

  test("runCreate refuses a bad key before touching the database", async () => {
    const w = await world();
    await assert.rejects(w.run(undefined, payload()), code("IDEMPOTENCY_KEY_REQUIRED"));
    await assert.rejects(w.run("bad key", payload()), code("VALIDATION_ERROR"));
    assert.equal(await w.db.collection(COLLECTIONS.apiIdempotencyKeys).countDocuments({}), 0);
    assert.equal(w.calls.length, 0);
  });

  test("canonical JSON sorts keys at every depth and keeps array order; the hash is SHA-256 hex", () => {
    assert.equal(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } }), '{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}');
    assert.equal(payloadHash({ values: { a: 1, b: 2 }, groupId: "g" }), payloadHash({ groupId: "g", values: { b: 2, a: 1 } }));
    assert.notEqual(payloadHash({ v: [1, 2] }), payloadHash({ v: [2, 1] }));
    assert.equal(canonicalJson({ a: undefined, b: 1 }), '{"b":1}');
    assert.match(payloadHash({}), /^[0-9a-f]{64}$/);
  });
});

describe("runCreate: create, replay, reuse", () => {
  test("first use creates one record with the pre-assigned _id; the reservation is done, 201, kept 24 h", async () => {
    const w = await world();
    const result = await w.run("k-1", payload());
    assert.equal(result.replayed, false);
    const stored = await w.reservation("k-1");
    assert.ok(result.record._id.equals(stored.recordId) && w.calls[0].equals(stored.recordId), "the create callback received the reserved id");
    assert.equal(stored.state, "done"); assert.equal(stored.status, 201); assert.equal(stored.operation, "record.create");
    assert.ok(stored.boardId.equals(w.board._id));
    assert.equal(stored.expiresAt.getTime() - stored.createdAt.getTime(), 24 * 60 * 60 * 1000);
    assert.equal(stored.payloadHash, payloadHash(payload()));
    assert.deepEqual(Object.keys(stored).sort(), ["_id", "boardId", "createdAt", "expiresAt", "key", "operation", "payloadHash", "recordId", "state", "status", "tokenId", "updatedAt"]);
    assert.equal(await w.count(), 1);
  });

  test("same key + same payload (keys in another order) → replay of the same record; create is not called again", async () => {
    const w = await world();
    const first = await w.run("k-1", { values: { serial: "S-1" }, groupId: undefined });
    w.clock.t += 60 * 1000;
    const again = await w.run("k-1", { values: { serial: "S-1" } });
    assert.equal(again.replayed, true);
    assert.ok(again.record._id.equals(first.record._id));
    assert.equal(w.calls.length, 1);
    assert.equal(await w.count(), 1);
  });

  test("the replay returns the record as stored now (edited, archived)", async () => {
    const w = await world();
    const first = await w.run("k-1", payload());
    await w.dl.services.records.update(first.record._id, { expectedVersion: 1, archived: true, values: { serial: "S-1 edited" } }, w.actor);
    const again = await w.run("k-1", payload());
    assert.equal(again.replayed, true);
    assert.equal(again.record.archived, true); assert.equal(again.record.values.serial, "S-1 edited"); assert.equal(again.record.version, 2);
  });

  test("done, but the record was deleted since → 409 IDEMPOTENCY_KEY_REUSED (record_deleted); nothing is recreated", async () => {
    const w = await world();
    const first = await w.run("k-1", payload());
    await w.db.collection(COLLECTIONS.records).deleteOne({ _id: first.record._id });
    await assert.rejects(w.run("k-1", payload()), (e) => e.status === 409 && e.code === "IDEMPOTENCY_KEY_REUSED" && e.details?.reason === "record_deleted");
    assert.equal(await w.count(), 0);
    assert.equal(w.calls.length, 1);
  });

  test("same key with a different payload or another board → 409 IDEMPOTENCY_KEY_REUSED; nothing written", async () => {
    const w = await world();
    await w.run("k-1", payload("S-1"));
    await assert.rejects(w.run("k-1", payload("S-2")), (e) => e.status === 409 && e.code === "IDEMPOTENCY_KEY_REUSED" && e.details === undefined);
    await assert.rejects(w.run("k-1", payload("S-1"), { boardId: w.other._id }), code("IDEMPOTENCY_KEY_REUSED"));
    assert.equal(await w.count(), 1);
    assert.equal(w.calls.length, 1);
  });

  test("a different payload is refused even while the first request is still pending", async () => {
    const w = await world();
    await w.leave("k-1", payload("S-1"));
    await assert.rejects(w.run("k-1", payload("S-2")), code("IDEMPOTENCY_KEY_REUSED"));
  });

  test("keys are per API token: another token's identical key creates its own record", async () => {
    const w = await world();
    await w.run("k-1", payload());
    const other = await w.run("k-1", payload(), { token: new ObjectId() });
    assert.equal(other.replayed, false);
    assert.equal(await w.count(), 2);
  });

  test("bad arguments are programming errors (TypeError), not API errors", async () => {
    const w = await world();
    await assert.rejects(w.service.runCreate({ tokenId: "x", key: "k", boardId: w.board._id, payload: {} }, async () => {}), TypeError);
    await assert.rejects(w.service.runCreate({ tokenId: w.tokenId, key: "k", boardId: w.board._id.toHexString(), payload: {} }, async () => {}), TypeError);
    await assert.rejects(w.service.runCreate({ tokenId: w.tokenId, key: "k", boardId: w.board._id, payload: {} }), TypeError);
  });
});

describe("runCreate: pending reservations (in progress, crash recovery, stale takeover)", () => {
  test("pending and younger than 30 s, no record yet → 409 IDEMPOTENCY_IN_PROGRESS with retryAfter 2", async () => {
    const w = await world();
    await w.leave("k-1", payload());
    w.clock.t += LEASE_MS - 1;
    await assert.rejects(w.run("k-1", payload()), (e) => e.status === 409 && e.code === "IDEMPOTENCY_IN_PROGRESS" && e.retryAfter === 2 && e.details.retryAfterSeconds === 2);
    assert.equal(w.calls.length, 0);
    assert.equal(await w.count(), 0);
  });

  test("crash after the record insert, before mark-done → the retry replays (even within 30 s) and marks done", async () => {
    const w = await world();
    const left = await w.leave("k-1", payload());
    await w.dl.services.records.create(w.board._id, payload(), w.actor, undefined, { id: left.recordId });
    w.clock.t += 1000;
    const again = await w.run("k-1", payload());
    assert.equal(again.replayed, true);
    assert.ok(again.record._id.equals(left.recordId));
    assert.equal((await w.reservation("k-1")).state, "done");
    assert.equal(w.calls.length, 0); assert.equal(await w.count(), 1);
  });

  test("crash before the record insert, lease expired (≥ 30 s) → takeover creates exactly one record with the reserved _id", async () => {
    const w = await world();
    const left = await w.leave("k-1", payload());
    w.clock.t += LEASE_MS;
    const result = await w.run("k-1", payload());
    assert.equal(result.replayed, false);
    assert.ok(result.record._id.equals(left.recordId), "the reserved id, so a late original writer would collide on _id");
    const stored = await w.reservation("k-1");
    assert.equal(stored.state, "done"); assert.ok(stored._id.equals(left._id)); assert.equal(stored.updatedAt.getTime(), START + LEASE_MS);
    assert.equal(await w.count(), 1);
  });

  test("two takeovers of one stale reservation: only the one whose conditional update wins creates; the other is IN_PROGRESS", async () => {
    const w = await world();
    const left = await w.leave("k-1", payload());
    w.clock.t += LEASE_MS + 5;
    const repo = w.dl.repos.apiIdempotency, real = repo.takeOver.bind(repo);
    // Another request takes it over between this one's read and its update.
    repo.takeOver = async (id, seen, now) => { await w.db.collection(COLLECTIONS.apiIdempotencyKeys).updateOne({ _id: id }, { $set: { updatedAt: new Date(now.getTime() - 1) } }); return real(id, seen, now); };
    await assert.rejects(w.run("k-1", payload()), code("IDEMPOTENCY_IN_PROGRESS"));
    assert.equal(w.calls.length, 0);
    assert.ok((await w.reservation("k-1"))._id.equals(left._id));
  });

  test("a slow original writer finishing after a takeover collides on _id → treated as created → replay; one record", async () => {
    const w = await world();
    const left = await w.leave("k-1", payload());
    w.clock.t += LEASE_MS;
    await w.run("k-1", payload());
    // The original request (it had the same recordId) now runs its create through the service path.
    const late = await w.service.execute({ ...left }, w.creator(payload()));
    assert.equal(late.replayed, true);
    assert.ok(late.record._id.equals(left.recordId));
    assert.equal(await w.count(), 1);
  });

  test("create throws a duplicate _id although no record is found (another unique index) → the error propagates", async () => {
    const w = await world();
    const dup = Object.assign(new Error("E11000 other index"), { code: 11000 });
    await assert.rejects(w.run("k-1", payload(), { create: async () => { throw dup; } }), (e) => e === dup);
    assert.equal((await w.reservation("k-1")).state, "pending", "not a client error: the reservation stays for a later retry");
  });
});

describe("runCreate: failures", () => {
  test("a client error (4xx) from create deletes the reservation: a new key works; the same key and payload are refused again", async () => {
    const w = await world();
    await assert.rejects(w.run("k-1", { values: {} }), (e) => e.status === 400);
    assert.equal(await w.reservation("k-1"), null);
    await assert.rejects(w.run("k-1", { values: {} }), (e) => e.status === 400, "same key, same bad body: fails again (not IN_PROGRESS)");
    const fixed = await w.run("k-2", payload());
    assert.equal(fixed.replayed, false);
    assert.equal(await w.count(), 1);
  });

  test("a 4xx after the record was written keeps the reservation (never a second record for the key)", async () => {
    const w = await world();
    const refused = new ApiError(403, "WRITE_NOT_PERMITTED", "synthetic");
    const create = async (id) => { await w.dl.services.records.create(w.board._id, payload(), w.actor, undefined, { id }); throw refused; };
    await assert.rejects(w.run("k-1", payload(), { create }), (e) => e === refused);
    assert.equal((await w.reservation("k-1")).state, "pending");
    const again = await w.run("k-1", payload());
    assert.equal(again.replayed, true);
    assert.equal(await w.count(), 1);
  });

  test("a server error (5xx / unknown) keeps the reservation pending: IN_PROGRESS for 30 s, then the retry takes over", async () => {
    const w = await world();
    let fail = true;
    const create = async (id) => { if (fail) throw new Error("synthetic outage"); return w.dl.services.records.create(w.board._id, payload(), w.actor, undefined, { id }); };
    await assert.rejects(w.run("k-1", payload(), { create }), /synthetic outage/);
    assert.equal((await w.reservation("k-1")).state, "pending");
    fail = false;
    await assert.rejects(w.run("k-1", payload(), { create }), code("IDEMPOTENCY_IN_PROGRESS"));
    w.clock.t += LEASE_MS;
    const result = await w.run("k-1", payload(), { create });
    assert.equal(result.replayed, false);
    assert.equal(await w.count(), 1);
  });

  test("mark-done failing still answers 201 (created); the next retry recovers through the record and replays", async () => {
    const w = await world();
    const repo = w.dl.repos.apiIdempotency, real = repo.markDone.bind(repo);
    repo.markDone = async () => { throw new Error("synthetic mark-done failure"); };
    const first = await w.run("k-1", payload());
    assert.equal(first.replayed, false);
    assert.equal((await w.reservation("k-1")).state, "pending");
    repo.markDone = real;
    const again = await w.run("k-1", payload());
    assert.equal(again.replayed, true); assert.ok(again.record._id.equals(first.record._id));
    assert.equal((await w.reservation("k-1")).state, "done");
    assert.equal(await w.count(), 1);
  });

  test("a reservation insert failing for another reason propagates; nothing is created", async () => {
    const w = await world();
    w.dl.repos.apiIdempotency.insert = async () => { throw new Error("synthetic insert failure"); };
    await assert.rejects(w.run("k-1", payload()), /synthetic insert failure/);
    assert.equal(w.calls.length, 0);
  });

  test("the blocking reservation vanished between the insert and the read (expired) → reserves again and creates", async () => {
    const w = await world();
    const repo = w.dl.repos.apiIdempotency, real = repo.insert.bind(repo);
    let first = true;
    repo.insert = async (doc) => { if (first) { first = false; throw Object.assign(new Error("E11000"), { code: 11000 }); } return real(doc); };
    const result = await w.run("k-1", payload());
    assert.equal(result.replayed, false);
    assert.equal(await w.count(), 1);
  });

  test("in memory, 20 concurrent identical creates → 1 record, the rest replay or IN_PROGRESS", async () => {
    const w = await world();
    const settled = await Promise.allSettled(Array.from({ length: 20 }, () => w.run("k-par", payload())));
    const created = settled.filter((s) => s.status === "fulfilled" && !s.value.replayed).length;
    const others = settled.filter((s) => (s.status === "fulfilled" && s.value.replayed) || (s.status === "rejected" && s.reason.code === "IDEMPOTENCY_IN_PROGRESS")).length;
    assert.equal(created, 1); assert.equal(others, 19);
    assert.equal(await w.count(), 1);
  });
});

describe("preflight: an existing reservation is answered before the values are checked (LOW-2)", () => {
  const pre = (w, key, p, { boardId = w.board._id, token = w.tokenId } = {}) => w.service.preflight({ tokenId: token, key, boardId, payload: p });

  test("no reservation → null (the caller runs runCreate, which checks the values inside create); a bad key is refused first", async () => {
    const w = await world();
    assert.equal(await pre(w, "k-none", payload()), null);
    await assert.rejects(pre(w, "bad key", payload()), code("VALIDATION_ERROR"));
    await assert.rejects(w.service.preflight({ tokenId: "x", key: "k", boardId: w.board._id, payload: {} }), TypeError);
  });

  test("done → replay of the stored record; its record deleted → 409 REUSED (record_deleted)", async () => {
    const w = await world();
    const first = await w.run("k-1", payload());
    const again = await pre(w, "k-1", payload());
    assert.equal(again.replayed, true); assert.ok(again.record._id.equals(first.record._id));
    await w.db.collection(COLLECTIONS.records).deleteOne({ _id: first.record._id });
    await assert.rejects(pre(w, "k-1", payload()), (e) => e.code === "IDEMPOTENCY_KEY_REUSED" && e.details?.reason === "record_deleted");
    assert.equal(await w.count(), 0);
  });

  test("pending with its record already written (mark-done failed) → marked done now and replayed, even within the lease", async () => {
    const w = await world();
    const left = await w.leave("k-1", payload());
    await w.dl.services.records.create(w.board._id, payload(), w.actor, undefined, { id: left.recordId });
    w.clock.t += 1000;
    const again = await pre(w, "k-1", payload());
    assert.equal(again.replayed, true); assert.ok(again.record._id.equals(left.recordId));
    assert.equal((await w.reservation("k-1")).state, "done");
    assert.equal(await w.count(), 1);
  });

  test("pending, no record, lease running → 409 IN_PROGRESS with retryAfter and the same-key guidance; nothing changes", async () => {
    const w = await world();
    const left = await w.leave("k-1", payload());
    w.clock.t += LEASE_MS - 1;
    await assert.rejects(pre(w, "k-1", payload()), (e) => e.status === 409 && e.code === "IDEMPOTENCY_IN_PROGRESS" && e.retryAfter === 2 && e.details.retryAfterSeconds === 2
      && e.message.includes(RETRY_GUIDANCE) && /same Idempotency-Key after Retry-After seconds; do not use a new key/.test(e.message));
    const stored = await w.reservation("k-1");
    assert.equal(stored.state, "pending"); assert.equal(stored.updatedAt.getTime(), left.updatedAt.getTime());
    assert.equal(await w.count(), 0);
  });

  test("pending, no record, lease expired → { takeover: true } without touching the reservation; runCreate then takes it over", async () => {
    const w = await world();
    const left = await w.leave("k-1", payload());
    w.clock.t += LEASE_MS;
    assert.deepEqual(await pre(w, "k-1", payload()), { takeover: true });
    assert.equal((await w.reservation("k-1")).updatedAt.getTime(), START, "preflight takes nothing over itself");
    const result = await w.run("k-1", payload());
    assert.equal(result.replayed, false); assert.ok(result.record._id.equals(left.recordId));
    assert.equal(await w.count(), 1);
  });

  test("expired lease taken over, then the values are refused (4xx in create) → 400, but the reservation is KEPT (same recordId)", async () => {
    const w = await world();
    const left = await w.leave("k-1", payload());
    w.clock.t += LEASE_MS;
    const invalid = new ApiError(400, "VALIDATION_ERROR", "synthetic: an option removed since");
    await assert.rejects(w.run("k-1", payload(), { create: async () => { throw invalid; } }), (e) => e === invalid);
    const kept = await w.reservation("k-1");
    assert.ok(kept && kept._id.equals(left._id) && kept.recordId.equals(left.recordId), "never released after a takeover");
    assert.equal(kept.state, "pending"); assert.equal(kept.updatedAt.getTime(), START + LEASE_MS, "the takeover's lease");
    await assert.rejects(w.run("k-1", payload()), code("IDEMPOTENCY_IN_PROGRESS"), "within the new lease");
    assert.equal(await w.count(), 0);
  });

  test("409 messages: REUSED says to reconcile before a new key if it was a retry; record_deleted says to decide, then a new key", async () => {
    const w = await world();
    const first = await w.run("k-m", payload("S-1"));
    await assert.rejects(w.run("k-m", payload("S-2")), (e) => e.code === "IDEMPOTENCY_KEY_REUSED" && e.message === "This Idempotency-Key was already used with a different request. Use a new key for a new record. If this was a retry of an earlier create, reconcile before using a new key.");
    await w.db.collection(COLLECTIONS.records).deleteOne({ _id: first.record._id });
    await assert.rejects(w.run("k-m", payload("S-1")), (e) => e.code === "IDEMPOTENCY_KEY_REUSED" && e.details?.reason === "record_deleted" && e.message === "The record created with this Idempotency-Key no longer exists (it was deleted). Decide whether to create it again; if so, use a new key.");
  });

  test("another payload or board → 409 REUSED, for done and pending reservations alike", async () => {
    const w = await world();
    await w.run("k-done", payload("S-1"));
    await w.leave("k-pend", payload("S-1"));
    for (const key of ["k-done", "k-pend"]) {
      await assert.rejects(pre(w, key, payload("S-2")), (e) => e.code === "IDEMPOTENCY_KEY_REUSED" && e.details === undefined, key);
      await assert.rejects(pre(w, key, payload("S-1"), { boardId: w.other._id }), code("IDEMPOTENCY_KEY_REUSED"), key);
    }
    assert.equal(await w.count(), 1);
  });
});

describe("INFO-C: one key, one recordId: a reservation is released only by the request that created it, never after a takeover", () => {
  const latch = () => { let fire; const p = new Promise((r) => { fire = r; }); return { p, fire }; };
  const recordIdsOf = async (w, key) => (await w.db.collection(COLLECTIONS.apiIdempotencyKeys).find({ tokenId: w.tokenId, key }).toArray()).map((r) => r.recordId.toHexString());

  test("A stalls > 30 s, B takes over and gets a 4xx, A's late insert lands, C retries → C replays A's record: exactly 1 record, 1 recordId", async () => {
    const w = await world();
    const seen = new Set();
    const aStarted = latch(), aGo = latch();
    // A: reserves fresh, then stalls inside create without writing.
    const a = w.run("k-c", payload(), { create: async (id) => { seen.add(id.toHexString()); aStarted.fire(); await aGo.p; return w.dl.services.records.create(w.board._id, payload(), w.actor, undefined, { id }); } });
    await aStarted.p;
    const reservedId = (await w.reservation("k-c")).recordId;
    w.clock.t += LEASE_MS + 1;
    // B: takes the stale reservation over; its values are refused now (4xx, nothing written).
    const invalid = new ApiError(400, "VALIDATION_ERROR", "synthetic: an option removed since");
    await assert.rejects(w.run("k-c", payload(), { create: async (id) => { seen.add(id.toHexString()); throw invalid; } }), (e) => e === invalid);
    assert.ok((await w.reservation("k-c"))?.recordId.equals(reservedId), "B did NOT release the reservation it took over");
    // A's late insert lands, under the reserved recordId.
    aGo.fire();
    const late = await a;
    assert.ok(late.record._id.equals(reservedId));
    // C: a later retry with the same key settles on A's record.
    w.clock.t += 1000;
    const c = await w.run("k-c", payload(), { create: async (id) => { seen.add(id.toHexString()); return w.dl.services.records.create(w.board._id, payload(), w.actor, undefined, { id }); } });
    assert.equal(c.replayed, true); assert.ok(c.record._id.equals(reservedId));
    assert.equal(await w.count(), 1, "exactly one record");
    assert.deepEqual([...seen], [reservedId.toHexString()], "every create attempt for the key used the same recordId");
    assert.deepEqual(await recordIdsOf(w, "k-c"), [reservedId.toHexString()], "one reservation, one recordId");
    assert.equal((await w.reservation("k-c")).state, "done");
  });

  test("the same, but A never writes: C gets IN_PROGRESS during B's lease, then takes over and creates under the SAME recordId", async () => {
    const w = await world();
    const seen = new Set();
    const left = await w.leave("k-c2", payload());
    w.clock.t += LEASE_MS + 1;
    const invalid = new ApiError(400, "VALIDATION_ERROR", "synthetic");
    await assert.rejects(w.run("k-c2", payload(), { create: async (id) => { seen.add(id.toHexString()); throw invalid; } }), (e) => e === invalid);
    const make = async (id) => { seen.add(id.toHexString()); return w.dl.services.records.create(w.board._id, payload(), w.actor, undefined, { id }); };
    await assert.rejects(w.run("k-c2", payload(), { create: make }), code("IDEMPOTENCY_IN_PROGRESS"));
    w.clock.t += LEASE_MS;
    const c = await w.run("k-c2", payload(), { create: make });
    assert.equal(c.replayed, false); assert.ok(c.record._id.equals(left.recordId));
    assert.deepEqual([...seen], [left.recordId.toHexString()]);
    assert.equal(await w.count(), 1);
  });

  test("a fresh request whose 4xx arrives after another request took its reservation over cannot release it", async () => {
    const w = await world();
    const aStarted = latch(), aGo = latch();
    const refused = new ApiError(400, "VALIDATION_ERROR", "synthetic");
    const a = w.run("k-c3", payload(), { create: async () => { aStarted.fire(); await aGo.p; throw refused; } });
    await aStarted.p;
    const reservedId = (await w.reservation("k-c3")).recordId;
    w.clock.t += LEASE_MS + 1;
    const bStarted = latch(), bGo = latch();
    const b = w.run("k-c3", payload(), { create: async (id) => { bStarted.fire(); await bGo.p; return w.dl.services.records.create(w.board._id, payload(), w.actor, undefined, { id }); } });
    await bStarted.p;
    aGo.fire();
    await assert.rejects(a, (e) => e === refused);
    assert.ok((await w.reservation("k-c3"))?.recordId.equals(reservedId), "A's conditional release did not match B's takeover");
    bGo.fire();
    assert.ok((await b).record._id.equals(reservedId));
    assert.equal(await w.count(), 1);
  });

  test("a brand-new invalid request still leaves no reservation (fresh, not taken over): the key is free again", async () => {
    const w = await world();
    const invalid = new ApiError(400, "VALIDATION_ERROR", "synthetic");
    await assert.rejects(w.run("k-c4", payload(), { create: async () => { throw invalid; } }), (e) => e === invalid);
    assert.equal(await w.reservation("k-c4"), null);
    assert.equal((await w.run("k-c4", payload())).replayed, false);
    assert.equal(await w.count(), 1);
  });

  test("invariant: create() returning a record with another _id is refused (500-class), and the reservation stays pending", async () => {
    const w = await world();
    const other = await w.dl.services.records.create(w.board._id, payload("X"), w.actor);
    await assert.rejects(w.run("k-c5", payload(), { create: async () => other }), /idempotency invariant/);
    const kept = await w.reservation("k-c5");
    assert.equal(kept.state, "pending"); assert.ok(!kept.recordId.equals(other._id));
  });
});

describe("record service pre-assigned id, wiring and bootstrap", () => {
  test("records.create uses a given ObjectId, makes one without it, and refuses anything else", async () => {
    const w = await world();
    const id = new ObjectId();
    const made = await w.dl.services.records.create(w.board._id, payload(), w.actor, undefined, { id });
    assert.ok(made._id.equals(id));
    const plain = await w.dl.services.records.create(w.board._id, payload("S-2"), w.actor);
    assert.ok(plain._id instanceof ObjectId && !plain._id.equals(id));
    await assert.rejects(w.dl.services.records.create(w.board._id, payload("S-3"), w.actor, undefined, { id: id.toHexString() }), TypeError);
    await assert.rejects(w.dl.services.records.create(w.board._id, payload("S-4"), w.actor, undefined, { id }), (e) => e.code === 11000, "a second insert with the same _id is refused by MongoDB");
    assert.equal(await w.count(), 2);
  });

  test("the data layer exposes repos.apiIdempotency and services.idempotency", async () => {
    const w = await world();
    assert.equal(typeof w.dl.services.idempotency.runCreate, "function");
    assert.equal(typeof w.dl.repos.apiIdempotency.findByTokenKey, "function");
  });

  test("bootstrap: apiIdempotencyKeys belongs to the API tokens feature, with token_key_unique and expires_ttl", async () => {
    assert.ok(FEATURE_COLLECTIONS.apiTokens.includes(COLLECTIONS.apiIdempotencyKeys));
    assert.deepEqual(INDEXES.apiIdempotencyKeys, [
      { name: "token_key_unique", key: { tokenId: 1, key: 1 }, unique: true },
      { name: "expires_ttl", key: { expiresAt: 1 }, expireAfterSeconds: 0 }
    ]);
    const fresh = async (features) => { const fake = new FakeMongoClient(); const c = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake }); await c.connect(); await ensureDatabase(c.db, { features }); return c.db; };
    const off = await fresh({ nativeForms: true, spreadsheetImports: true, apiTokens: false });
    assert.ok(!(await off.listCollections({}, { nameOnly: true }).toArray()).some((c) => c.name === COLLECTIONS.apiIdempotencyKeys), "API tokens off: nothing added");
    const on = await fresh({ nativeForms: true, spreadsheetImports: true, apiTokens: true });
    const names = (await on.collection(COLLECTIONS.apiIdempotencyKeys).listIndexes().toArray()).map((i) => i.name).sort();
    assert.deepEqual(names, ["_id_", "expires_ttl", "token_key_unique"]);
    await ensureDatabase(on, { features: { nativeForms: true, spreadsheetImports: true, apiTokens: true } });
    assert.equal((await on.collection(COLLECTIONS.apiIdempotencyKeys).listIndexes().toArray()).length, 3, "re-run adds nothing");
  });
});
