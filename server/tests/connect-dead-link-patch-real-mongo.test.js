// Regression (owner release blocker, 2026-12-04): a PATCH that sends back a Connect cell holding a link to a DELETED linked record
// must save (200) with the dead link removed and counted, never 500, through BOTH the session API and an API key, on the real
// single writer (RecordLinkService.stageCells in the record's transaction) with Connect ON: on the real local MongoDB, and on the in-memory fake.
// Local test MongoDB only (127.0.0.1:27027 single-node replica set; a throwaway jarc_migration_test_* database removed afterwards;
// skipped when the instance isn't running; never server/.env). Synthetic people and data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { MongoClient, ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const W = require("./support/connect-cleanup-world");
const { RecordLinkStatus, ensureRecordLinks, COLLECTION } = require("../src/relations/record-links");
const LC = require("../src/relations/link-cleanup");

const KEY = crypto.randomBytes(32);
const WRITE = { enabled: true, ratePerMinute: 1000, maxBodyBytes: 32 * 1024 };

describe("Connect ON, real MongoDB: PATCH with a link to a deleted record", { concurrency: false }, async () => {
  const uri = W.localUri();
  if (!uri || !(await W.portOpen())) { test("local test instance not running: SKIPPED, nothing proven here", { skip: true }, () => {}); return; }
  assert.match(uri, /^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//, "never anything but this machine");

  let client, issuer, app, owner, dbName, s, ws, T, H;
  const db = () => client.db(dbName);
  const stored = (id) => db().collection("records").findOne({ _id: new ObjectId(id) });
  const rowsFrom = (id) => db().collection(COLLECTION).countDocuments({ fromRecordId: new ObjectId(id) });
  const external = (secret, url, body) => fetch(`${app.url}/api/v1/external${url}`, { method: "PATCH", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }, body: JSON.stringify(body) })
    .then(async (res) => { const text = await res.text(); return { status: res.status, body: text ? JSON.parse(text) : null, text }; });
  // A host record linking three targets; then one target is deleted (a) through the app's own delete route (its cascade) or
  // (b) directly, as a dead pointer the cascade hasn't reached (the tolerant write's case).
  const fixture = async (name) => {
    const ts = (await s.request("POST", `/api/v1/boards/${T.id}/records/batch`, { records: [0, 1, 2].map((i) => ({ values: { serial: `${name} T${i}` } })) })).body.items.map((r) => r.id);
    const h = (await s.request("POST", `/api/v1/boards/${H.id}/records`, { values: { serial: `${name} H`, client: ts } })).body.record;
    assert.ok(h, "host created");
    return { ts, h };
  };

  before(async () => {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    issuer = await createTokenIssuer();
    dbName = `jarc_migration_test_dl${crypto.randomBytes(6).toString("hex")}`;
    await ensureRecordLinks(client.db(dbName));
    await LC.ensureRecordLinkCleanups(client.db(dbName));
    const wrapper = { connect: async () => {}, close: async () => {}, startSession: (...a) => client.startSession(...a), db: () => client.db(dbName) };
    app = await startEntraApp({ issuer, fake: wrapper, features: { connectBoards: true }, relations: new RecordLinkStatus({ ok: true, jobs: true }), apiTokens: { key: KEY, issuePerHour: 1000, maxActive: 1000, write: WRITE } });
    owner = issuer.person("Synthetic Dead Link Owner", { admin: true });
    app.dataLayer.services.apiTokens.adminObjectIds = Object.freeze([owner.oid.toLowerCase()]);
    s = new SessionClient(app.url, app.entra.appOrigin);
    assert.equal((await s.signIn(owner)).status, 201);
    ws = (await s.request("POST", "/api/v1/workspaces", { name: "Synthetic dead link space" })).body.workspace;
    const mk = async (n, columns) => (await s.request("POST", `/api/v1/workspaces/${ws.id}/boards`, { name: n, columns: [{ key: "serial", label: "Item", type: "text", required: true }, ...columns] })).body.board;
    T = await mk("Synthetic dead link targets", []);
    H = await mk("Synthetic dead link host", [{ key: "amount", label: "Amount", type: "number" }, { key: "client", label: "Client", type: "connect", link: { boardId: T.id }, multiple: true }]);
  });
  after(async () => {
    await app?.close().catch(() => {});
    const d = client.db(dbName);
    for (const c of await d.listCollections({}, { nameOnly: true }).toArray().catch(() => [])) await d.collection(c.name).drop().catch(() => {});
    await client?.close();
  });

  test("session PATCH sending back a dead pointer: 200, the link removed and counted ({ client: 1 }), rows match the cell", async () => {
    const { ts, h } = await fixture("Session");
    await db().collection("records").deleteOne({ _id: new ObjectId(ts[1]) });
    const res = await s.request("PATCH", `/api/v1/records/${h.id}`, { expectedVersion: h.version, values: { client: ts, amount: 1 } });
    assert.equal(res.status, 200, `${res.status} ${JSON.stringify(res.body)} ${JSON.stringify(app.logger.errors.slice(-3))}`);
    assert.deepEqual(res.body.droppedLinks, { client: 1 });
    assert.deepEqual((await stored(h.id)).values.client, [ts[0], ts[2]]);
    assert.equal(await db().collection(COLLECTION).countDocuments({ fromRecordId: new ObjectId(h.id) }), 2);
  });

  test("session: the app's own delete cleans the cell and rows at once; a stale PATCH re-sending that ID is refused (4xx), never 500", async () => {
    const { ts, h } = await fixture("Cascade");
    const target = await stored(ts[2]);
    const del = await s.request("DELETE", `/api/v1/records/${ts[2]}?expectedVersion=${target.version}`);
    assert.ok([200, 204].includes(del.status), `${del.status} ${JSON.stringify(del.body)}`);
    const now = await stored(h.id);
    assert.deepEqual(now.values.client, [ts[0], ts[1]], "the delete's cascade removed the link from the cell");
    assert.equal(await rowsFrom(h.id), 2, "and its index row");
    // A client holding the stale cell re-sends the deleted ID at the current version: that ID is no longer stored, so it is a NEW
    // link to a record that doesn't exist: refused, nothing written.
    const res = await s.request("PATCH", `/api/v1/records/${h.id}`, { expectedVersion: now.version, values: { client: ts } });
    assert.ok(res.status >= 400 && res.status < 500, `${res.status} ${JSON.stringify(res.body)} ${JSON.stringify(app.logger.errors.slice(-3))}`);
    const after = await stored(h.id);
    assert.equal(after.version, now.version, "nothing written");
    assert.deepEqual(after.values.client, [ts[0], ts[1]]);
    assert.equal(await rowsFrom(h.id), 2);
  });

  test("API key PATCH sending back a dead pointer: 200 with droppedLinks per column it sent, never 500", async () => {
    const { ts, h } = await fixture("Key");
    const issued = await s.request("POST", "/api/v1/me/api-tokens", { name: "Synthetic dead link key", workspaceId: ws.id, boardIds: [H.id, T.id], scopes: ["read", "records.write"], expiresAt: new Date(Date.now() + 30 * 86400000).toISOString() });
    assert.equal(issued.status, 201, JSON.stringify(issued.body));
    await db().collection("records").deleteOne({ _id: new ObjectId(ts[0]) });
    const res = await external(issued.body.secret, `/records/${h.id}`, { expectedVersion: h.version, values: { client: ts } });
    assert.equal(res.status, 200, `${res.text} ${JSON.stringify(app.logger.errors.slice(-3))}`);
    assert.deepEqual(res.body.record.values.client, [ts[1], ts[2]]);
    assert.deepEqual(res.body.droppedLinks, { client: 1 }, "the key is told, per column it sent (counts only)");
    assert.deepEqual((await stored(h.id)).values.client, [ts[1], ts[2]]);
    assert.equal(await rowsFrom(h.id), 2, "index rows match the cell");
  });
});

// The same dead-pointer PATCH on the in-memory fake MongoDB (the suite's default database): the single writer removes the dead
// link's index row with bulkWrite deleteMany, which the fake must emulate (without it this answered 500 INTERNAL_ERROR).
describe("Connect ON, fake MongoDB: PATCH with a link to a deleted record", () => {
  const { FakeMongoClient } = require("./support/fake-mongo");
  let app, s, T, H;
  before(async () => {
    const issuer = await createTokenIssuer();
    const owner = issuer.person("Synthetic Fake Dead Link Owner", { admin: true });
    app = await startEntraApp({ issuer, fake: new FakeMongoClient(), features: { connectBoards: true }, relations: { status: () => ({ ok: true }) } });
    s = new SessionClient(app.url, app.entra.appOrigin);
    assert.equal((await s.signIn(owner)).status, 201);
    const ws = (await s.request("POST", "/api/v1/workspaces", { name: "Synthetic fake dead link space" })).body.workspace;
    const mk = async (n, columns) => (await s.request("POST", `/api/v1/workspaces/${ws.id}/boards`, { name: n, columns: [{ key: "serial", label: "Item", type: "text", required: true }, ...columns] })).body.board;
    T = await mk("Synthetic fake targets", []);
    H = await mk("Synthetic fake host", [{ key: "client", label: "Client", type: "connect", link: { boardId: T.id }, multiple: true }]);
  });
  after(async () => { await app?.close(); });

  test("session PATCH sending back a dead pointer: 200, the link removed and counted, index rows match the cell", async () => {
    assert.ok(app.app.locals.recordLinks, "the single writer is in use (Connect on, index ready)");
    const ts = (await s.request("POST", `/api/v1/boards/${T.id}/records/batch`, { records: [0, 1, 2].map((i) => ({ values: { serial: `Fake T${i}` } })) })).body.items.map((r) => r.id);
    const h = (await s.request("POST", `/api/v1/boards/${H.id}/records`, { values: { serial: "Fake H", client: ts } })).body.record;
    await app.db.collection("records").deleteOne({ _id: new ObjectId(ts[1]) });
    const res = await s.request("PATCH", `/api/v1/records/${h.id}`, { expectedVersion: h.version, values: { client: ts } });
    assert.equal(res.status, 200, `${res.status} ${JSON.stringify(res.body)} ${JSON.stringify(app.logger.errors.slice(-3))}`);
    assert.deepEqual(res.body.droppedLinks, { client: 1 });
    assert.deepEqual((await app.db.collection("records").findOne({ _id: new ObjectId(h.id) })).values.client, [ts[0], ts[2]]);
    const rows = await app.db.collection(COLLECTION).find({ fromRecordId: new ObjectId(h.id) }).toArray();
    assert.deepEqual(rows.map((r) => r.toRecordId.toHexString()).sort(), [ts[0], ts[2]].sort(), "index rows match the cell");
  });
});
