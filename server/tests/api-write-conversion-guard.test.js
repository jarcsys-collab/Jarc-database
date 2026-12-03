// R4 (G4 write guard) x external API writes (production 629315f): POST /external/boards/:boardId/records, PATCH
// /external/records/:recordId and POST /external/records/:recordId/archive go through services/record-writes.js into the same
// record-service create / update as the session API, so a conversion lock fences them exactly like session writes:
//   - a value for the converting column → 409 COLUMN_CONVERTING (passed through unchanged by the route), nothing written;
//   - other columns, and archive (names no column), proceed, as for the session API (conversion-guard.test.js);
//   - a lock set AFTER validation, before the commit, is caught in the same transaction (O9 counter condition);
//   - a refused first create releases its Idempotency-Key reservation (4xx, nothing written): the same key works afterwards;
//   - the reservation / settle writes run OUTSIDE any transaction, and the record write is not nested in another transaction
//     (gate rule 4 / GateNestingError can't trigger on this path).
// The real app with Entra sign-in on the fake MongoDB; the lock is written by hand as the R5 engine would. Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { COLLECTIONS } = require("../src/db/bootstrap");
const guard = require("../src/conversion/write-guard");
const { enclosingSessions } = require("../src/db/tx-context");

const KEY = crypto.randomBytes(32);
const COLUMNS = [
  { key: "serial", label: "Item", type: "text", required: true }, { key: "group", label: "Group", type: "group" },
  { key: "status", label: "Status", type: "status", options: ["New", "Done"] }, { key: "amount", label: "Amount", type: "number" }
];
const WRITE = { enabled: true, ratePerMinute: 1000, maxBodyBytes: 32 * 1024 };
const code = (res) => res.body?.error?.code;

describe("external API writes under the R4 write guard", () => {
  let issuer, admin, app, browser, secret, board, wsId;
  const boards = () => app.db.collection(COLLECTIONS.boards);
  const records = () => app.db.collection(COLLECTIONS.records);
  const reservations = () => app.db.collection(COLLECTIONS.apiIdempotencyKeys);
  const meta = async () => (await boards().findOne({ _id: new ObjectId(board.id) })).columnMeta || {};
  const call = async (url, { method = "GET", body, headers = {} } = {}) => {
    const res = await fetch(`${app.url}/api/v1/external${url}`, { method, headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json", ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, text };
  };
  const create = (values, idemKey = crypto.randomUUID()) => call(`/boards/${board.id}/records`, { method: "POST", body: { values }, headers: { "Idempotency-Key": idemKey } });
  const patch = (rec, values) => call(`/records/${rec._id}`, { method: "PATCH", body: { expectedVersion: rec.version, values } });
  const archive = (rec) => call(`/records/${rec._id}/archive`, { method: "POST", body: { expectedVersion: rec.version } });
  const fresh = (id) => records().findOne({ _id: new ObjectId(String(id)) });
  // What the R5 engine does at start (written by hand here, as in conversion-guard.test.js).
  async function lock(key, to = "text") {
    const jobId = new ObjectId();
    await app.db.collection(guard.CONVERSION_JOBS).insertOne({ _id: jobId, boardId: new ObjectId(board.id), columnKey: key, active: true, state: "applying", pendingDefaults: [] });
    await boards().updateOne({ _id: new ObjectId(board.id) }, { $set: { [`columnMeta.${key}.lock`]: { jobId, kind: "convert", since: new Date(), to, writes: 0 } }, $inc: { version: 1 } });
  }
  const unlock = (key) => boards().updateOne({ _id: new ObjectId(board.id) }, { $unset: { [`columnMeta.${key}.lock`]: "" } });
  const newRecord = async (serial) => {
    const res = await create({ serial, status: "New", amount: 1 });
    assert.equal(res.status, 201, res.text);
    return fresh(res.body.record.id);
  };

  before(async () => {
    issuer = await createTokenIssuer();
    admin = issuer.person("Sys Admin", { admin: true });
    app = await startEntraApp({ issuer, apiTokens: { key: KEY, issuePerHour: 1000, maxActive: 1000, write: WRITE } });
    const service = app.dataLayer.services.apiTokens;
    service.adminObjectIds = Object.freeze([admin.oid.toLowerCase()]);
    browser = new SessionClient(app.url, app.entra.appOrigin);
    assert.equal((await browser.signIn(admin)).status, 201);
    wsId = (await browser.request("POST", "/api/v1/workspaces", { name: "R4 API" })).body.workspace.id;
    board = (await browser.request("POST", `/api/v1/workspaces/${wsId}/boards`, { name: "Guarded", columns: COLUMNS })).body.board;
    const issued = await browser.request("POST", "/api/v1/me/api-tokens", { name: "Sync job", workspaceId: wsId, boardIds: [board.id], scopes: ["read", "records.write"], expiresAt: new Date(Date.now() + 30 * 86400000).toISOString() });
    assert.equal(issued.status, 201, issued.text);
    secret = issued.body.secret;
  });
  after(async () => { await app?.close(); });

  test("no lock: external creates and edits are counted writes (O9 counter moves), exactly as session writes", async () => {
    const before = await meta();
    const rec = await newRecord("Counted");
    const res = await patch(rec, { status: "Done" });
    assert.equal(res.status, 200, res.text);
    const now = await meta();
    assert.equal((now.status?.writes || 0) - (before.status?.writes || 0), 2, "create + edit of Status counted");
    assert.equal((now.amount?.writes || 0) - (before.amount?.writes || 0), 1, "create of Amount counted");
  });

  test("lock on Amount: PATCH naming it → 409 COLUMN_CONVERTING, nothing written; other columns and archive proceed", async () => {
    const rec = await newRecord("Locked edit");
    await lock("amount");
    try {
      let res = await patch(rec, { amount: 7 });
      assert.deepEqual([res.status, code(res)], [409, "COLUMN_CONVERTING"], res.text);
      assert.match(res.body.error.message, /Amount is being converted/);
      let stored = await fresh(rec._id);
      assert.deepEqual([stored.values.amount, stored.version], [1, rec.version], "nothing written");
      const writesBefore = (await meta()).amount.writes || 0;
      res = await patch(rec, { status: "Done" });
      assert.equal(res.status, 200, "another column proceeds");
      assert.equal((await meta()).amount.writes || 0, writesBefore, "the locked column's counter never moves while locked");
      stored = await fresh(rec._id);
      res = await archive(stored);
      assert.equal(res.status, 200, "archive names no column: allowed, as on the session API");
      assert.equal((await fresh(rec._id)).archived, true);
    } finally { await unlock("amount"); }
  });

  test("lock on Amount: create with it → 409, reservation released, same key succeeds after the conversion; create without it → 201", async () => {
    await lock("amount");
    const idemKey = crypto.randomUUID();
    try {
      const count = await records().countDocuments({ boardId: new ObjectId(board.id) });
      let res = await create({ serial: "Blocked", amount: 3 }, idemKey);
      assert.deepEqual([res.status, code(res)], [409, "COLUMN_CONVERTING"], res.text);
      assert.equal(await records().countDocuments({ boardId: new ObjectId(board.id) }), count, "no record");
      assert.equal(await reservations().countDocuments({ key: idemKey }), 0, "a refused first attempt leaves no reservation");
      res = await create({ serial: "Unrelated", status: "New" });
      assert.equal(res.status, 201, res.text);
    } finally { await unlock("amount"); }
    const res = await create({ serial: "Blocked", amount: 3 }, idemKey);
    assert.equal(res.status, 201, `the same key works once the conversion is over: ${res.text}`);
  });

  test("a lock set after validation, before the commit, is caught in the write's own transaction (create and PATCH)", async () => {
    const rec = await newRecord("Race");
    const service = app.dataLayer.services.records;
    const real = service.checkPeople;
    // checkPeople runs after the values were validated against the unlocked board and before the transaction.
    service.checkPeople = async function (...args) { service.checkPeople = real; await lock("amount"); return real.apply(this, args); };
    try {
      const res = await patch(rec, { amount: 9 });
      assert.deepEqual([res.status, code(res)], [409, "COLUMN_CONVERTING"], res.text);
      assert.deepEqual([(await fresh(rec._id)).values.amount, (await fresh(rec._id)).version], [1, rec.version], "aborted: nothing written");
    } finally { service.checkPeople = real; await unlock("amount"); }
    service.checkPeople = async function (...args) { service.checkPeople = real; await lock("amount"); return real.apply(this, args); };
    const idemKey = crypto.randomUUID();
    try {
      const count = await records().countDocuments({ boardId: new ObjectId(board.id) });
      const res = await create({ serial: "Race create", amount: 4 }, idemKey);
      assert.deepEqual([res.status, code(res)], [409, "COLUMN_CONVERTING"], res.text);
      assert.equal(await records().countDocuments({ boardId: new ObjectId(board.id) }), count, "aborted: no record");
      assert.equal(await reservations().countDocuments({ key: idemKey }), 0, "reservation released");
    } finally { service.checkPeople = real; await unlock("amount"); }
  });

  test("idempotency reservation / settle run outside any transaction; the record write is the only (non-nested) transaction", async () => {
    const repo = app.dataLayer.repos.apiIdempotency;
    const seen = [];
    const wrapped = ["insert", "findByTokenKey", "markDone", "release", "takeOver"].map((name) => {
      const real = repo[name];
      repo[name] = async function (...args) { seen.push([name, enclosingSessions().length]); return real.apply(this, args); };
      return [name, real];
    });
    const conn = app.dataLayer.connection || app.connection;
    const realTx = conn.withTransaction;
    const depths = [];
    conn.withTransaction = function (fn, opts) { depths.push(enclosingSessions().length); return realTx.call(this, fn, opts); };
    try {
      const idemKey = crypto.randomUUID();
      let res = await create({ serial: "Nested?", status: "New", amount: 2 }, idemKey);
      assert.equal(res.status, 201, res.text);
      res = await create({ serial: "Nested?", status: "New", amount: 2 }, idemKey);
      assert.equal(res.status, 200, "replay");
      res = await create({ serial: "Bad", amount: "not a number" });
      assert.equal(res.status, 400, "a refused fresh create releases its reservation");
    } finally {
      for (const [name, real] of wrapped) repo[name] = real;
      conn.withTransaction = realTx;
    }
    assert.ok(seen.some(([n]) => n === "insert") && seen.some(([n]) => n === "markDone") && seen.some(([n]) => n === "release"), JSON.stringify(seen));
    assert.deepEqual(seen.filter(([, depth]) => depth !== 0), [], "no reservation write inside a transaction");
    assert.ok(depths.length >= 1, "the counted create used a transaction");
    assert.deepEqual(depths.filter((d) => d !== 0), [], "never started inside another transaction");
  });
});
