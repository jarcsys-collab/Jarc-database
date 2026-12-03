// External API WRITE routes (design contract 02-WRITE-API-DESIGN §2 and §5): POST /external/boards/:boardId/records,
// PATCH /external/records/:recordId, POST /external/records/:recordId/archive. The real app with Entra sign-in on the fake MongoDB,
// synthetic data only. Everything is real: write-key issuance, tokens.authorizeWrite, services.idempotency and the session write
// path (services/record-writes.js). authorizeWrite is only observed (spy), and idempotency is only wrapped (a gate, to hold writes
// in flight) or replaced to inject its error answers (fault injection for the routes' handling).
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { COLLECTIONS } = require("../src/db/bootstrap");
const { ApiError } = require("../src/middleware/errors");
const { writeMethodOf } = require("../src/routes/external-api");
const { payloadHash, LEASE_MS, RETENTION_MS } = require("../src/services/api-idempotency-service");
const { loadApiWriteConfig } = require("../src/config");

const KEY = crypto.randomBytes(32);
const COLUMNS = [
  { key: "serial", label: "Item", type: "text", required: true }, { key: "group", label: "Group", type: "group" },
  { key: "status", label: "Status", type: "status", options: ["New", "Done"] }, { key: "amount", label: "Amount", type: "number" },
  { key: "owner", label: "Owner", type: "owner" }, { key: "due", label: "Due", type: "date" }
];
const WRITE = { enabled: true, ratePerMinute: 30, maxBodyBytes: 32 * 1024 };
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
const code = (res) => res.body?.error?.code;

let issuer, people;
function grantApiAdmin(target, ...persons) {
  const service = target.dataLayer.services.apiTokens;
  service.adminObjectIds = Object.freeze([...new Set([...(service.adminObjectIds || []), ...persons.map((p) => p.oid.toLowerCase())])]);
}

// Observes the REAL tokens.authorizeWrite(doc, board, operation): records each call and its result; changes nothing.
function spyAuthorizeWrite(target) {
  const service = target.dataLayer.services.apiTokens;
  const real = service.authorizeWrite.bind(service);
  const calls = [];
  service.authorizeWrite = async (doc, board, operation) => {
    const call = { operation, boardId: String(board._id), tokenId: String(doc._id), docIsKey: Boolean(doc.publicId && doc.scopes) };
    calls.push(call);
    const result = await real(doc, board, operation);
    call.actor = result.actor;
    return result;
  };
  return calls;
}
// Holds every create inside the REAL idempotency service until the gate opens (to keep writes in flight).
function gateIdempotency(target, gate) {
  const service = target.dataLayer.services.idempotency;
  const real = service.runCreate.bind(service);
  service.runCreate = async (input, create) => real(input, async (recordId) => { await gate.wait(); return create(recordId); });
}

async function startWith(options = {}) {
  const app = await startEntraApp({ issuer, apiTokens: { key: KEY, issuePerHour: 1000, maxActive: 1000, write: WRITE, ...(options.apiTokens || {}) }, ...(options.features ? { features: options.features } : {}) });
  grantApiAdmin(app, people.sysadmin, people.admin, people.member, people.viewer);
  const clients = new Map();
  const browserOf = async (person) => {
    if (!clients.has(person.name)) { const c = new SessionClient(app.url, app.entra.appOrigin); assert.equal((await c.signIn(person)).status, 201); clients.set(person.name, c); }
    return clients.get(person.name);
  };
  const as = async (person, method, url, body) => (await browserOf(person)).request(method, url, body);
  const userId = async (person) => (await as(person, "GET", "/api/v1/me")).body.user.id;
  // Requests from an integration: no cookie, no CSRF token, no Origin. body: an object (sent as JSON) or raw text.
  const call = async (token, url, { method = "GET", body, headers = {} } = {}) => {
    const init = { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers } };
    if (body !== undefined) { init.body = typeof body === "string" ? body : JSON.stringify(body); if (!Object.keys(headers).some((h) => h.toLowerCase() === "content-type")) init.headers["Content-Type"] = "application/json"; }
    const res = await fetch(`${app.url}/api/v1/external${url}`, init);
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers, text };
  };
  const workspace = async (name) => {
    const ws = (await as(people.sysadmin, "POST", "/api/v1/workspaces", { name })).body.workspace;
    for (const [k, role] of [["admin", "WORKSPACE_ADMIN"], ["member", "MEMBER"], ["viewer", "VIEWER"]]) {
      assert.equal((await as(people.sysadmin, "POST", `/api/v1/workspaces/${ws.id}/members`, { userId: await userId(people[k]), role })).status, 201);
    }
    const makeBoard = async (boardName) => {
      const board = (await as(people.sysadmin, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: boardName, columns: COLUMNS })).body.board;
      const records = (await as(people.sysadmin, "POST", `/api/v1/boards/${board.id}/records/batch`, { records: [{ values: { serial: "S1", status: "New", amount: 1 } }] })).body.items;
      return { board, records };
    };
    return { ws, one: await makeBoard("Alpha"), two: await makeBoard("Beta") };
  };
  // A key for these boards, issued through the real API: write: true asks for ["read", "records.write"].
  const key = async (person, f, boards, { write = true, name = "Sync job" } = {}) => {
    const res = await as(person, "POST", "/api/v1/me/api-tokens", { name, workspaceId: f.ws.id, boardIds: boards.map((b) => b.board.id), scopes: write ? ["read", "records.write"] : ["read"], expiresAt: inDays(30) });
    assert.equal(res.status, 201, res.text);
    assert.equal(res.body.token.access, write ? "read_write" : "read");
    return { secret: res.body.secret, id: res.body.token.id };
  };
  // Changes a person's role in a workspace directly (as an administrator would later, after the key was issued).
  const setRole = async (f, person, role) => {
    const user = await app.db.collection(COLLECTIONS.users).findOne({ _id: new ObjectId(await userId(person)) });
    const changed = await app.db.collection(COLLECTIONS.workspaceMembers).updateOne({ workspaceId: new ObjectId(f.ws.id), userId: user._id }, { $set: { role } });
    assert.equal(changed.matchedCount, 1, "the membership exists");
  };
  const setColumns = async (boardId, extra) => {
    const board = await app.db.collection(COLLECTIONS.boards).findOne({ _id: new ObjectId(boardId) });
    await app.db.collection(COLLECTIONS.boards).updateOne({ _id: board._id }, { $set: { columns: [...board.columns, ...extra] } });
  };
  return { app, as, userId, call, workspace, key, setColumns, setRole };
}

const create = (t, secret, boardId, body, idemKey = crypto.randomUUID()) => t.call(secret, `/boards/${boardId}/records`, { method: "POST", body, headers: { "Idempotency-Key": idemKey } });

before(async () => {
  issuer = await createTokenIssuer();
  people = { sysadmin: issuer.person("Sys Admin", { admin: true }), admin: issuer.person("Wanda Admin"), member: issuer.person("Manny Member"), viewer: issuer.person("Vic Viewer") };
});

describe("write routes, switched on", () => {
  let t, calls;
  before(async () => { t = await startWith(); calls = spyAuthorizeWrite(t.app); });
  after(async () => { await t.app.close(); });

  test("method guard: only the three write routes accept a non-GET method", async () => {
    assert.equal(writeMethodOf("/boards/abc/records"), "POST");
    assert.equal(writeMethodOf("/records/abc"), "PATCH");
    assert.equal(writeMethodOf("/records/abc/archive"), "POST");
    assert.equal(writeMethodOf("/records/abc/columns"), null);
    const f = await t.workspace("Guard");
    const { secret } = await t.key(people.admin, f, [f.one]);
    const rid = f.one.records[0].id;
    for (const [method, url, allow] of [["PUT", `/records/${rid}`, "GET, HEAD, PATCH"], ["DELETE", `/records/${rid}`, "GET, HEAD, PATCH"], ["POST", `/records/${rid}`, "GET, HEAD, PATCH"], ["OPTIONS", `/records/${rid}`, "GET, HEAD, PATCH"], ["PATCH", `/boards/${f.one.board.id}/records`, "GET, HEAD, POST"], ["PATCH", `/records/${rid}/archive`, "GET, HEAD, POST"], ["POST", "/me", "GET, HEAD"], ["DELETE", `/boards/${f.one.board.id}`, "GET, HEAD"]]) {
      const res = await t.call(secret, url, { method });
      assert.deepEqual([res.status, code(res), res.headers.get("allow")], [405, "METHOD_NOT_ALLOWED", allow], `${method} ${url}`);
    }
    const me = await t.call(secret, "/me");
    assert.deepEqual([me.status, me.body.token.scopes, me.body.token.access], [200, ["read", "records.write"], "read_write"], "reads unchanged; /me shows access");
    const ro = await t.key(people.admin, f, [f.one], { write: false });
    assert.deepEqual((await t.call(ro.secret, "/me")).body.token.access, "read");
  });

  test("create: 201 with the read API's record shape, owner + via in Activity, audit entry, live via the activity log", async () => {
    const f = await t.workspace("Create");
    const k = await t.key(people.admin, f, [f.one], { name: "ERP sync" });
    const adminId = await t.userId(people.admin);
    const res = await create(t, k.secret, f.one.board.id, { values: { serial: "API-1", status: "Done", amount: 5, owner: [`user:${adminId}`] } });
    assert.equal(res.status, 201, res.text);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const read = await t.call(k.secret, `/records/${res.body.record.id}`);
    assert.deepEqual(res.body, read.body, "same shape as GET /records/:id");
    assert.deepEqual(res.body.record.values, { serial: "API-1", group: null, status: "Done", amount: 5, owner: [`user:${adminId}`], due: "" });
    assert.equal(res.body.record.version, 1);
    assert.deepEqual([calls.at(-1).operation, calls.at(-1).docIsKey, calls.at(-1).actor.isSystemAdmin, calls.at(-1).actor.kind], ["record.create", true, false, "api_token_owner"], "the real authorizeWrite gets the key document");
    const stored = await t.app.db.collection(COLLECTIONS.records).findOne({ _id: new ObjectId(res.body.record.id) });
    assert.equal(String(stored.createdBy), adminId, "written as the key's owner");
    const entry = await t.app.db.collection(COLLECTIONS.activities).findOne({ recordId: stored._id, action: "record.created" });
    assert.deepEqual([String(entry.actorUserId), entry.actorName, entry.via.kind, String(entry.via.tokenId), entry.via.tokenName], [adminId, "Wanda Admin", "api_token", k.id, "ERP sync"]);
    assert.ok(entry.loggedAt, "in the activity log the live stream reads");
    const history = await t.as(people.member, "GET", `/api/v1/boards/${f.one.board.id}/activity`);
    const shown = history.body.items.find((a) => a.recordId === res.body.record.id);
    assert.deepEqual(shown.via, { kind: "api_token", tokenName: "ERP sync" }, "the session Activity names the key, never its ID");
    const plain = history.body.items.find((a) => a.recordId !== res.body.record.id);
    assert.equal(plain?.via, undefined, "browser changes carry no via");
    await new Promise((r) => setTimeout(r, 20));
    // Review M1: a successful write adds nothing to the key audit (the record's Activity above is the record of the change).
    const audit = await t.app.db.collection(COLLECTIONS.apiTokenAudit).find({ tokenId: new ObjectId(k.id) }).toArray();
    assert.deepEqual(audit.filter((a) => /^api_token\.write\.record_/.test(a.action)), [], "no per-success audit entry");
  });

  test("idempotency: same key + payload → 200 replay with the header; another payload → 409; key required and well formed", async () => {
    const f = await t.workspace("Idem");
    const { secret } = await t.key(people.admin, f, [f.one, f.two]);
    const first = await create(t, secret, f.one.board.id, { values: { serial: "Once" } }, "order-42");
    const again = await create(t, secret, f.one.board.id, { values: { serial: "Once" } }, "order-42");
    assert.deepEqual([first.status, again.status, again.headers.get("idempotency-replayed")], [201, 200, "true"]);
    assert.deepEqual(again.body, first.body);
    assert.equal(first.headers.get("idempotency-replayed"), null);
    assert.equal((await t.app.db.collection(COLLECTIONS.records).find({ boardId: new ObjectId(f.one.board.id) }).toArray()).filter((r) => r.values.serial === "Once").length, 1);
    const reused = await create(t, secret, f.one.board.id, { values: { serial: "Other" } }, "order-42");
    assert.deepEqual([reused.status, code(reused)], [409, "IDEMPOTENCY_KEY_REUSED"]);
    for (const headers of [{}, { "Idempotency-Key": "" }, { "Idempotency-Key": "has space" }, { "Idempotency-Key": "x".repeat(129) }]) {
      const res = await t.call(secret, `/boards/${f.one.board.id}/records`, { method: "POST", body: { values: { serial: "K" } }, headers });
      assert.deepEqual([res.status, code(res)], [400, "IDEMPOTENCY_KEY_REQUIRED"], JSON.stringify(headers));
    }
  });

  test("idempotency wiring: IN_PROGRESS gets Retry-After; a replayed record of another board is 409 REUSED; checks run before a replay", async () => {
    const f = await t.workspace("Idem wiring");
    const { secret } = await t.key(people.admin, f, [f.one, f.two]);
    const services = t.app.dataLayer.services, real = services.idempotency;
    try {
      services.idempotency = { async runCreate() { const e = new ApiError(409, "IDEMPOTENCY_IN_PROGRESS", "in progress"); e.retryAfter = 2; throw e; } };
      const busy = await create(t, secret, f.one.board.id, { values: { serial: "B" } });
      assert.deepEqual([busy.status, code(busy), busy.headers.get("retry-after")], [409, "IDEMPOTENCY_IN_PROGRESS", "2"]);
      const elsewhere = await t.app.db.collection(COLLECTIONS.records).findOne({ _id: new ObjectId(f.two.records[0].id) });
      services.idempotency = { async runCreate() { return { replayed: true, record: elsewhere }; } };
      const wrong = await create(t, secret, f.one.board.id, { values: { serial: "B" } });
      assert.deepEqual([wrong.status, code(wrong)], [409, "IDEMPOTENCY_KEY_REUSED"]);
      // An owner who is now only a VIEWER never reaches runCreate (a replay must not bypass the MEMBER check).
      let reached = false;
      services.idempotency = { async runCreate() { reached = true; return { replayed: true, record: elsewhere }; } };
      const m = await t.key(people.member, f, [f.one]);
      await t.setRole(f, people.member, "VIEWER");
      assert.equal(code(await create(t, m.secret, f.one.board.id, { values: { serial: "B" } })), "WRITE_NOT_PERMITTED");
      assert.equal(reached, false);
    } finally { services.idempotency = real; await t.setRole(f, people.member, "MEMBER"); }
  });

  test("refusals: read-only key, revoked key, out-of-scope board, owner now a viewer, read-only board", async () => {
    const f = await t.workspace("Refuse"), other = await t.workspace("Refuse other");
    const ro = await t.key(people.admin, f, [f.one], { write: false });
    const res = await create(t, ro.secret, f.one.board.id, { values: { serial: "X" } });
    assert.deepEqual([res.status, code(res)], [403, "INSUFFICIENT_SCOPE"]);
    await new Promise((r) => setTimeout(r, 20));
    const refused = await t.app.db.collection(COLLECTIONS.apiTokenAudit).find({ tokenId: new ObjectId(ro.id), action: "api_token.write.refused" }).toArray();
    assert.deepEqual(refused.map((a) => a.reason), ["INSUFFICIENT_SCOPE"], "refusals are audited by the routes (authorizeWrite audits nothing)");
    const gone = await t.key(people.admin, f, [f.one]);
    assert.equal((await t.as(people.admin, "POST", `/api/v1/me/api-tokens/${gone.id}/revoke`)).status, 200);
    const revoked = await create(t, gone.secret, f.one.board.id, { values: { serial: "X" } });
    assert.deepEqual([revoked.status, code(revoked)], [401, "TOKEN_REVOKED"]);
    const k = await t.key(people.admin, f, [f.one]);
    for (const boardId of [f.two.board.id, other.one.board.id, new ObjectId().toHexString()]) {
      const out = await create(t, k.secret, boardId, { values: { serial: "X" } });
      assert.deepEqual([out.status, code(out)], [404, "NOT_FOUND"], "outside the key = missing");
    }
    const outRecord = await t.call(k.secret, `/records/${f.two.records[0].id}`, { method: "PATCH", body: { expectedVersion: 1, values: { amount: 2 } } });
    assert.deepEqual([outRecord.status, code(outRecord)], [404, "NOT_FOUND"]);
    // A viewer can't be issued a write key; a member whose role drops to VIEWER afterwards is refused on the next request.
    const viewerIssue = await t.as(people.viewer, "POST", "/api/v1/me/api-tokens", { name: "V", workspaceId: f.ws.id, boardIds: [f.one.board.id], scopes: ["read", "records.write"], expiresAt: inDays(30) });
    assert.deepEqual([viewerIssue.status, viewerIssue.body.error.code], [403, "WRITE_NOT_PERMITTED"]);
    const v = await t.key(people.member, f, [f.one]);
    await t.setRole(f, people.member, "VIEWER");
    try {
      const viewer = await create(t, v.secret, f.one.board.id, { values: { serial: "X" } });
      assert.deepEqual([viewer.status, code(viewer)], [403, "WRITE_NOT_PERMITTED"]);
      const viewerPatch = await t.call(v.secret, `/records/${f.one.records[0].id}`, { method: "PATCH", body: { expectedVersion: 1, values: { amount: 2 } } });
      assert.deepEqual([viewerPatch.status, code(viewerPatch)], [403, "WRITE_NOT_PERMITTED"]);
    } finally { await t.setRole(f, people.member, "MEMBER"); }
    await t.app.db.collection(COLLECTIONS.boards).updateOne({ _id: new ObjectId(f.one.board.id) }, { $set: { source: { kind: "monday", readOnly: true } } });
    try {
      const sync = await create(t, k.secret, f.one.board.id, { values: { serial: "X" } });
      assert.deepEqual([sync.status, code(sync)], [403, "WRITE_NOT_PERMITTED"]);
    } finally { await t.app.db.collection(COLLECTIONS.boards).updateOne({ _id: new ObjectId(f.one.board.id) }, { $unset: { source: "" } }); }
    assert.equal((await t.app.db.collection(COLLECTIONS.records).find({ boardId: new ObjectId(f.one.board.id) }).toArray()).filter((r) => r.values.serial === "X").length, 0, "nothing written");
  });

  test("values: unknown fields and columns, unsupported types, unknown labels, People only as existing users", async () => {
    const f = await t.workspace("Values");
    await t.setColumns(f.one.board.id, [{ key: "docs", label: "Docs", type: "files" }, { key: "linked", label: "Linked", type: "connect", link: { boardId: f.two.board.id } }, { key: "echo", label: "Echo", type: "mirror", mirror: { via: "linked", column: "serial" } }]);
    const { secret } = await t.key(people.admin, f, [f.one, f.two]);
    const bad = async (body, status, errorCode, pattern) => {
      const res = await create(t, secret, f.one.board.id, body);
      assert.deepEqual([res.status, code(res)], [status, errorCode], `${JSON.stringify(body)} ${res.text}`);
      if (pattern) assert.match(res.body.error.message, pattern);
      return res;
    };
    await bad({ values: { serial: "A" }, archived: true }, 400, "VALIDATION_ERROR", /Unknown field "archived"/);
    await bad({ values: { serial: "A" }, position: 1 }, 400, "VALIDATION_ERROR", /Unknown field/);
    await bad({ serial: "A" }, 400, "VALIDATION_ERROR", /Unknown field/);
    await bad({}, 400, "VALIDATION_ERROR", /values is required/);
    await bad({ values: { serial: "A", nope: 1 } }, 400, "VALIDATION_ERROR", /isn't a column/);
    await bad({ values: { serial: "A", group: "x" } }, 400, "VALIDATION_ERROR", /groupId/);
    const files = await bad({ values: { serial: "A", docs: "" } }, 400, "UNSUPPORTED_COLUMN");
    assert.deepEqual(files.body.error.details, { columnId: "docs", type: "files" });
    await bad({ values: { serial: "A", echo: null } }, 400, "UNSUPPORTED_COLUMN");
    await bad({ values: { serial: "A", status: "Brand new label" } }, 400, "VALIDATION_ERROR", /isn't an option/);
    await bad({ values: { serial: "A", status: 3 } }, 400, "VALIDATION_ERROR", /isn't an option/);
    await bad({ values: { serial: "A", owner: ["Some Name"] } }, 400, "VALIDATION_ERROR", /user:/);
    await bad({ values: { serial: "A", owner: `user:${new ObjectId().toHexString()}` } }, 400, "VALIDATION_ERROR", /People value/);
    await bad({ values: { serial: "A", due: "2026-02-30" } }, 400, "VALIDATION_ERROR");
    await bad({ values: { serial: "A" }, groupId: "grp_doesnotexist" }, 400, "VALIDATION_ERROR", /groupId/);
    await bad({ values: { serial: "A", __proto__x: 1, "$where": 1 } }, 400, "VALIDATION_ERROR");
    const board = await t.app.db.collection(COLLECTIONS.boards).findOne({ _id: new ObjectId(f.one.board.id) });
    const ok = await create(t, secret, f.one.board.id, { groupId: board.groups[0].id, values: { serial: "Fine", status: "", owner: [], docs: undefined } });
    assert.equal(ok.status, 201, ok.text);
    assert.equal(ok.body.record.groupId, board.groups[0].id);
    assert.deepEqual((await t.app.db.collection(COLLECTIONS.boards).findOne({ _id: board._id })).columns.find((c) => c.key === "status").options, ["New", "Done"], "no option added");
  });

  test("Connect (switched on in this app): links only to records of a board the key also covers", async () => {
    const f = await t.workspace("Links");
    await t.setColumns(f.one.board.id, [{ key: "linked", label: "Linked", type: "connect", link: { boardId: f.two.board.id } }]);
    const both = await t.key(people.admin, f, [f.one, f.two]);
    const ok = await create(t, both.secret, f.one.board.id, { values: { serial: "L1", linked: [f.two.records[0].id] } });
    assert.deepEqual([ok.status, ok.body.record.values.linked], [201, [f.two.records[0].id]], ok.text);
    const missing = await create(t, both.secret, f.one.board.id, { values: { serial: "L2", linked: [new ObjectId().toHexString()] } });
    assert.deepEqual([missing.status, code(missing)], [400, "VALIDATION_ERROR"]);
    // The owner can see Beta, but this key doesn't cover it: refused, and nothing about Beta's records is told.
    const oneOnly = await t.key(people.admin, f, [f.one]);
    const outside = await create(t, oneOnly.secret, f.one.board.id, { values: { serial: "L3", linked: [f.two.records[0].id] } });
    assert.deepEqual([outside.status, code(outside)], [403, "WRITE_NOT_PERMITTED"], outside.text);
  });

  test("update: expectedVersion required, 200 with the new version, 409 VERSION_CONFLICT with currentVersion", async () => {
    const f = await t.workspace("Update");
    const k = await t.key(people.admin, f, [f.one], { name: "Updater" });
    const rid = f.one.records[0].id;
    const patch = (body) => t.call(k.secret, `/records/${rid}`, { method: "PATCH", body });
    assert.equal(code(await patch({ values: { amount: 2 } })), "VALIDATION_ERROR");
    assert.equal(code(await patch({ expectedVersion: "1", values: { amount: 2 } })), "VALIDATION_ERROR");
    assert.equal(code(await patch({ expectedVersion: 1 })), "VALIDATION_ERROR");
    assert.equal(code(await patch({ expectedVersion: 1, values: { amount: 2 }, archived: true })), "VALIDATION_ERROR");
    assert.equal(code(await patch({ expectedVersion: 1, values: { status: "Nope" } })), "VALIDATION_ERROR");
    const ok = await patch({ expectedVersion: 1, values: { amount: 2, status: "Done" } });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual([ok.body.record.version, ok.body.record.values.amount, ok.body.record.values.status], [2, 2, "Done"]);
    assert.deepEqual(ok.body, (await t.call(k.secret, `/records/${rid}`)).body);
    assert.equal(calls.at(-1).operation, "record.edit");
    const stale = await patch({ expectedVersion: 1, values: { amount: 3 } });
    assert.deepEqual([stale.status, code(stale), stale.body.error.details], [409, "VERSION_CONFLICT", { currentVersion: 2 }]);
    const entry = await t.app.db.collection(COLLECTIONS.activities).findOne({ recordId: new ObjectId(rid), action: "record.updated" });
    assert.deepEqual([entry.via.tokenName, entry.changes.map((c) => c.field).sort()], ["Updater", ["values.amount", "values.status"]]);
  });

  test("archive: 200 archived, then 409 ALREADY_ARCHIVED; archived records can still be edited", async () => {
    const f = await t.workspace("Archive");
    const { secret } = await t.key(people.admin, f, [f.one]);
    const rid = f.one.records[0].id;
    assert.equal(code(await t.call(secret, `/records/${rid}/archive`, { method: "POST", body: {} })), "VALIDATION_ERROR");
    assert.equal(code(await t.call(secret, `/records/${rid}/archive`, { method: "POST", body: { expectedVersion: 1, values: {} } })), "VALIDATION_ERROR");
    const stale = await t.call(secret, `/records/${rid}/archive`, { method: "POST", body: { expectedVersion: 7 } });
    assert.deepEqual([stale.status, code(stale)], [409, "VERSION_CONFLICT"]);
    const ok = await t.call(secret, `/records/${rid}/archive`, { method: "POST", body: { expectedVersion: 1 } });
    assert.deepEqual([ok.status, ok.body.record.archived, ok.body.record.version], [200, true, 2], ok.text);
    assert.equal(calls.at(-1).operation, "record.archive");
    const again = await t.call(secret, `/records/${rid}/archive`, { method: "POST", body: { expectedVersion: 2 } });
    assert.deepEqual([again.status, code(again)], [409, "ALREADY_ARCHIVED"]);
    const edit = await t.call(secret, `/records/${rid}`, { method: "PATCH", body: { expectedVersion: 2, values: { amount: 9 } } });
    assert.deepEqual([edit.status, edit.body.record.archived], [200, true]);
  });

  test("bodies: JSON only (415), at most 32 KB (413), malformed JSON (400); reads take no body parser", async () => {
    const f = await t.workspace("Bodies");
    const { secret } = await t.key(people.admin, f, [f.one]);
    const url = `/boards/${f.one.board.id}/records`;
    const form = await t.call(secret, url, { method: "POST", body: "values=1", headers: { "Content-Type": "application/x-www-form-urlencoded", "Idempotency-Key": "k1" } });
    assert.deepEqual([form.status, code(form)], [415, "UNSUPPORTED_MEDIA_TYPE"]);
    const none = await t.call(secret, url, { method: "POST", headers: { "Idempotency-Key": "k2" } });
    assert.deepEqual([none.status, code(none)], [415, "UNSUPPORTED_MEDIA_TYPE"]);
    const big = await create(t, secret, f.one.board.id, { values: { serial: "x".repeat(33 * 1024) } });
    assert.deepEqual([big.status, code(big)], [413, "PAYLOAD_TOO_LARGE"]);
    const broken = await t.call(secret, url, { method: "POST", body: "{\"values\":", headers: { "Idempotency-Key": "k3" } });
    assert.deepEqual([broken.status, code(broken)], [400, "VALIDATION_ERROR"]);
    const unauth = await t.call(null, url, { method: "POST", body: { values: { serial: "x" } } });
    assert.equal(unauth.status, 401);
  });
});

describe("review fixes: audit volume (M1) and idempotent retries after a board change (L1)", () => {
  let t;
  // Limits raised only so that 250 writes fit in one minute; everything else is the real wiring.
  before(async () => { t = await startWith({ apiTokens: { perMinute: 1000, write: { ...WRITE, ratePerMinute: 600 } } }); });
  after(async () => { await t.app.close(); });

  test("M1: 250 successful writes add no audit entries and don't push token.created / revoked / auth_failed out of API Activity", async () => {
    const f = await t.workspace("Volume");
    const busy = await t.key(people.admin, f, [f.one], { name: "Busy sync" });
    const old = await t.key(people.admin, f, [f.one], { name: "Old sync" });
    const wrong = `${old.secret.slice(0, -4)}${old.secret.endsWith("AAAA") ? "BBBB" : "AAAA"}`;
    assert.equal((await t.call(wrong, "/me")).status, 401, "a wrong secret: token.auth_failed");
    assert.equal((await t.as(people.admin, "POST", `/api/v1/me/api-tokens/${old.id}/revoke`)).status, 200);
    await new Promise((r) => setTimeout(r, 50));
    const audit = t.app.db.collection(COLLECTIONS.apiTokenAudit);
    const before_ = await audit.countDocuments({});
    for (let i = 0; i < 250; i += 1) {
      const res = await create(t, busy.secret, f.one.board.id, { values: { serial: `Bulk ${i}` } });
      assert.equal(res.status, 201, res.text);
    }
    const rid = f.one.records[0].id;
    assert.equal((await t.call(busy.secret, `/records/${rid}`, { method: "PATCH", body: { expectedVersion: 1, values: { amount: 7 } } })).status, 200);
    assert.equal((await t.call(busy.secret, `/records/${rid}/archive`, { method: "POST", body: { expectedVersion: 2 } })).status, 200);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(await audit.countDocuments({}), before_, "no audit entry for any of the 252 successful writes");
    const events = (await t.as(people.admin, "GET", "/api/v1/me/api-tokens/activity")).body.items;
    const has = (action, id) => events.some((e) => e.action === action && e.token?.id === id);
    assert.ok(has("token.created", busy.id) && has("token.created", old.id), "creations still listed");
    assert.ok(has("token.revoked", old.id), "the revocation still listed");
    assert.ok(has("token.auth_failed", old.id), "the failed authentication still listed");
    assert.ok(!events.some((e) => /^api_token\.write\.record_/.test(e.action)));
    // Usage is still visible on the key itself.
    const stored = await t.app.db.collection(COLLECTIONS.apiTokens).findOne({ _id: new ObjectId(busy.id) });
    assert.ok(stored.lastUsedAt, "lastUsedAt recorded");
    // Refused writes are still audited (throttled: one entry for two refusals).
    const ro = await t.key(people.admin, f, [f.one], { write: false });
    for (let i = 0; i < 2; i += 1) assert.equal(code(await create(t, ro.secret, f.one.board.id, { values: { serial: "No" } })), "INSUFFICIENT_SCOPE");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(await audit.countDocuments({ tokenId: new ObjectId(ro.id), action: "api_token.write.refused" }), 1);
  });

  test("L1: a retry with the same Idempotency-Key replays even after the column option it used was removed; another body is 409", async () => {
    const f = await t.workspace("Retry");
    const { secret } = await t.key(people.admin, f, [f.one]);
    const body = { values: { serial: "Order 7", status: "Done" } };
    const first = await create(t, secret, f.one.board.id, body, "order-7");
    assert.equal(first.status, 201, first.text);
    // The board changes after the first success: the "Done" option is removed.
    const boards = t.app.db.collection(COLLECTIONS.boards);
    const board = await boards.findOne({ _id: new ObjectId(f.one.board.id) });
    await boards.updateOne({ _id: board._id }, { $set: { columns: board.columns.map((c) => (c.key === "status" ? { ...c, options: (c.options || []).filter((o) => (o?.label ?? o) !== "Done") } : c)) } });
    const fresh = await create(t, secret, f.one.board.id, body);
    assert.deepEqual([fresh.status, code(fresh)], [400, "VALIDATION_ERROR"], "the value is invalid now for a NEW create");
    const retry = await create(t, secret, f.one.board.id, body, "order-7");
    assert.deepEqual([retry.status, retry.headers.get("idempotency-replayed")], [200, "true"], retry.text);
    assert.equal(retry.body.record.id, first.body.record.id, "the record created the first time");
    const other = await create(t, secret, f.one.board.id, { values: { serial: "Order 8", status: "Done" } }, "order-7");
    assert.deepEqual([other.status, code(other)], [409, "IDEMPOTENCY_KEY_REUSED"], "a different body with the same key");
    assert.match(other.body.error.message, /Use a new key for a new record\. If this was a retry of an earlier create, reconcile before using a new key\.$/);
    const elsewhere = await t.key(people.admin, f, [f.one, f.two]);
    const first2 = await create(t, elsewhere.secret, f.one.board.id, { values: { serial: "B1" } }, "move-1");
    assert.equal(first2.status, 201);
    const wrongBoard = await create(t, elsewhere.secret, f.two.board.id, { values: { serial: "B1" } }, "move-1");
    assert.deepEqual([wrongBoard.status, code(wrongBoard)], [409, "IDEMPOTENCY_KEY_REUSED"], "the same key on another board");
    assert.equal(await t.app.db.collection(COLLECTIONS.records).countDocuments({ "values.serial": "Order 7" }), 1, "never a duplicate");
  });
});

describe("LOW-2: a retry with the same Idempotency-Key never becomes a 400 or a second record", () => {
  let t;
  before(async () => { t = await startWith({ apiTokens: { perMinute: 1000, write: { ...WRITE, ratePerMinute: 600, inFlightPerKey: 50 } } }); });
  after(async () => { await t.app.close(); });
  const records = () => t.app.db.collection(COLLECTIONS.records);
  const reservations = () => t.app.db.collection(COLLECTIONS.apiIdempotencyKeys);
  const GUIDANCE = /retry the same request with the same Idempotency-Key after Retry-After seconds; do not use a new key/i;
  const inProgress = (res) => res.status === 409 && code(res) === "IDEMPOTENCY_IN_PROGRESS" && res.headers.get("retry-after") === "2" && GUIDANCE.test(res.body.error.message);
  const dropOption = async (boardId, label) => {
    const board = await t.app.db.collection(COLLECTIONS.boards).findOne({ _id: new ObjectId(boardId) });
    await t.app.db.collection(COLLECTIONS.boards).updateOne({ _id: board._id }, { $set: { columns: board.columns.map((c) => (c.key === "status" ? { ...c, options: (c.options || []).filter((o) => (o?.label ?? o) !== label) } : c)) } });
  };
  // A reservation as a request that stopped part-way would leave it (the route's payload is { values } here).
  const leave = async (tokenId, key, boardId, body, { ageMs = 0 } = {}) => {
    const at = new Date(Date.now() - ageMs);
    const doc = { _id: new ObjectId(), tokenId: new ObjectId(tokenId), key, boardId: new ObjectId(boardId), operation: "record.create", payloadHash: payloadHash({ values: body.values }), recordId: new ObjectId(), state: "pending", status: null, createdAt: at, updatedAt: at, expiresAt: new Date(at.getTime() + RETENTION_MS) };
    await reservations().insertOne(doc);
    return doc;
  };

  test("concurrent creates with one key and body: exactly one record; each answer is 201, a 200 replay or 409 IN_PROGRESS + Retry-After", async () => {
    const f = await t.workspace("Concurrent");
    const { secret } = await t.key(people.admin, f, [f.one]);
    const body = { values: { serial: "Burst", status: "Done" } };
    const answers = await Promise.all(Array.from({ length: 12 }, () => create(t, secret, f.one.board.id, body, "burst-1")));
    const ids = new Set();
    for (const res of answers) {
      if (res.status === 201) { assert.equal(res.headers.get("idempotency-replayed"), null); ids.add(res.body.record.id); }
      else if (res.status === 200) { assert.equal(res.headers.get("idempotency-replayed"), "true"); ids.add(res.body.record.id); }
      else assert.ok(inProgress(res), `${res.status} ${res.text}`);
    }
    assert.equal(answers.filter((r) => r.status === 201).length, 1, "exactly one create");
    assert.equal(ids.size, 1, "every success is the same record");
    assert.equal(await records().countDocuments({ "values.serial": "Burst" }), 1);
    // Held inside create: every concurrent retry is IN_PROGRESS; once it finishes, a retry replays.
    let open;
    const gate = { opened: false, waiters: [], wait() { return this.opened ? Promise.resolve() : new Promise((r) => this.waiters.push(r)); } };
    open = () => { gate.opened = true; gate.waiters.splice(0).forEach((r) => r()); };
    const real = t.app.dataLayer.services.idempotency.runCreate;
    gateIdempotency(t.app, gate);
    try {
      const first = create(t, secret, f.one.board.id, { values: { serial: "Held" } }, "held-1");
      await new Promise((r) => setTimeout(r, 100));
      const busy = await Promise.all(Array.from({ length: 6 }, () => create(t, secret, f.one.board.id, { values: { serial: "Held" } }, "held-1")));
      assert.ok(busy.every(inProgress), busy.map((r) => `${r.status} ${r.text}`).join("\n"));
      open();
      assert.equal((await first).status, 201);
    } finally { open(); t.app.dataLayer.services.idempotency.runCreate = real; }
    const after_ = await create(t, secret, f.one.board.id, { values: { serial: "Held" } }, "held-1");
    assert.deepEqual([after_.status, after_.headers.get("idempotency-replayed")], [200, "true"]);
    assert.equal(await records().countDocuments({ "values.serial": "Held" }), 1);
  });

  test("pending with its record written (mark-done failed), then an option removed: the retry is a 200 replay, not a 400", async () => {
    const f = await t.workspace("Mark-done");
    const { secret, id } = await t.key(people.admin, f, [f.one]);
    const repo = t.app.dataLayer.repos.apiIdempotency, real = repo.markDone;
    const body = { values: { serial: "Order 9", status: "Done" } };
    repo.markDone = async () => { throw new Error("synthetic mark-done failure"); };
    let first;
    try { first = await create(t, secret, f.one.board.id, body, "order-9"); } finally { repo.markDone = real; }
    assert.equal(first.status, 201, first.text);
    assert.equal((await reservations().findOne({ tokenId: new ObjectId(id), key: "order-9" })).state, "pending");
    await dropOption(f.one.board.id, "Done");
    assert.equal(code(await create(t, secret, f.one.board.id, body)), "VALIDATION_ERROR", "the values are invalid now for a new key");
    const retry = await create(t, secret, f.one.board.id, body, "order-9");
    assert.deepEqual([retry.status, retry.headers.get("idempotency-replayed")], [200, "true"], retry.text);
    assert.equal(retry.body.record.id, first.body.record.id);
    assert.equal((await reservations().findOne({ tokenId: new ObjectId(id), key: "order-9" })).state, "done", "finished by the retry");
    assert.equal(await records().countDocuments({ "values.serial": "Order 9" }), 1);
  });

  test("LOW-A race: A holds the key inside create, an option is removed, retry B with the same key → 409 IN_PROGRESS (never 400), then a 200 replay", async () => {
    const f = await t.workspace("Race");
    const { secret } = await t.key(people.admin, f, [f.one]);
    const body = { values: { serial: "Order 13", status: "Done" } };
    const service = t.app.dataLayer.services.idempotency, realRun = service.runCreate, realPre = service.preflight;
    const latch = () => { let fire; const p = new Promise((r) => { fire = r; }); return { p, fire }; };
    const aPreflighted = latch(), aGo = latch(), aInside = latch(), aFinish = latch(), bPreflighted = latch(), bGo = latch();
    // The exact window: A read the board (with "Done") and found no reservation; the option is removed; B reads the board
    // (without "Done") and ALSO finds no reservation; only then does A reserve the key and enter create (held there); then B goes on.
    let pre = 0, run = 0;
    service.preflight = async (input) => {
      const n = ++pre, answer = await realPre.call(service, input);
      if (n === 1) { aPreflighted.fire(); await aGo.p; }
      if (n === 2) { bPreflighted.fire(); await bGo.p; }
      return answer;
    };
    service.runCreate = async (input, make) => realRun.call(service, input, async (recordId) => {
      if (++run === 1) { aInside.fire(); await aFinish.p; }
      return make(recordId);
    });
    try {
      const a = create(t, secret, f.one.board.id, body, "order-13");
      await aPreflighted.p;
      await dropOption(f.one.board.id, "Done");
      const bPending = create(t, secret, f.one.board.id, body, "order-13");
      await bPreflighted.p; // B's preflight found no reservation
      aGo.fire();
      await aInside.p; // A has reserved the key and is inside create
      bGo.fire();
      const b = await bPending;
      assert.ok(inProgress(b), `B must be IN_PROGRESS, never 400: ${b.status} ${b.text}`);
      aFinish.fire();
      const first = await a;
      assert.equal(first.status, 201, first.text);
      const again = await create(t, secret, f.one.board.id, body, "order-13");
      assert.deepEqual([again.status, again.headers.get("idempotency-replayed"), again.body.record.id], [200, "true", first.body.record.id]);
      assert.equal(await records().countDocuments({ "values.serial": "Order 13" }), 1, "never a second record");
    } finally { aGo.fire(); bGo.fire(); aFinish.fire(); service.preflight = realPre; service.runCreate = realRun; }
  });

  test("the documented list-and-compare lookup (columns + includeArchived + updatedSince) works on the real records list; a value filter doesn't exist", async () => {
    const f = await t.workspace("Lookup");
    const { secret } = await t.key(people.admin, f, [f.one]);
    const firstAttemptAt = new Date(Date.now() - 1000);
    const made = await create(t, secret, f.one.board.id, { values: { serial: "ORDER-1042" } });
    assert.equal(made.status, 201);
    assert.equal((await t.call(secret, `/records/${made.body.record.id}/archive`, { method: "POST", body: { expectedVersion: 1 } })).status, 200);
    const since = new Date(firstAttemptAt.getTime() - 60000).toISOString();
    const list = await t.call(secret, `/boards/${f.one.board.id}/records?${new URLSearchParams({ columns: "serial", includeArchived: "true", updatedSince: since, limit: "500" })}`);
    assert.equal(list.status, 200, list.text);
    assert.ok(list.body.items.some((r) => r.id === made.body.record.id && r.values.serial === "ORDER-1042"), "found, archived included");
    const filtered = await t.call(secret, `/boards/${f.one.board.id}/records?serial=ORDER-1042`);
    assert.equal(filtered.status, 400, "no filter by value: the docs say list and compare");
  });

  test("a brand-new invalid body → 400 with no reservation left behind and nothing written", async () => {
    const f = await t.workspace("Invalid");
    const { secret, id } = await t.key(people.admin, f, [f.one]);
    for (const [k, body] of [["bad-1", { values: { serial: "Bad", status: "Nope" } }], ["bad-2", { values: { nope: 1 } }], ["bad-3", { values: [] }]]) {
      const res = await create(t, secret, f.one.board.id, body, k);
      assert.deepEqual([res.status, code(res)], [400, "VALIDATION_ERROR"], `${k} ${res.text}`);
      assert.equal(await reservations().findOne({ tokenId: new ObjectId(id), key: k }), null, `${k}: released`);
    }
    assert.equal(await records().countDocuments({ boardId: new ObjectId(f.one.board.id), "values.serial": "Bad" }), 0);
    // The same key with a fixed body then creates normally.
    assert.equal((await create(t, secret, f.one.board.id, { values: { serial: "Good", status: "New" } }, "bad-1")).status, 201);
  });

  test("pending, no record, lease running (with an option removed meanwhile): 409 IN_PROGRESS + Retry-After + same-key guidance", async () => {
    const f = await t.workspace("Lease");
    const { secret, id } = await t.key(people.admin, f, [f.one]);
    const body = { values: { serial: "Order 10", status: "Done" } };
    const left = await leave(id, "order-10", f.one.board.id, body, { ageMs: 1000 });
    await dropOption(f.one.board.id, "Done");
    const res = await create(t, secret, f.one.board.id, body, "order-10");
    assert.ok(inProgress(res), `${res.status} ${res.text}`);
    assert.equal(res.body.error.details.retryAfterSeconds, 2);
    const stored = await reservations().findOne({ _id: left._id });
    assert.equal(stored.state, "pending"); assert.equal(stored.updatedAt.getTime(), left.updatedAt.getTime(), "the lease is not taken");
    assert.equal(await records().countDocuments({ "values.serial": "Order 10" }), 0);
  });

  test("pending, no record, lease expired: the retry takes it over and creates the reserved record; invalid values now → 400, reservation kept", async () => {
    const f = await t.workspace("Takeover");
    const { secret, id } = await t.key(people.admin, f, [f.one]);
    const body = { values: { serial: "Order 11", status: "New" } };
    const left = await leave(id, "order-11", f.one.board.id, body, { ageMs: LEASE_MS + 1000 });
    const res = await create(t, secret, f.one.board.id, body, "order-11");
    assert.equal(res.status, 201, res.text);
    assert.equal(res.body.record.id, left.recordId.toHexString(), "the reserved _id");
    assert.equal((await reservations().findOne({ _id: left._id })).state, "done");
    // The same, but the option it uses was removed while it was stale: taken over and refused by the values check, but the
    // reservation is KEPT under its recordId (the stalled first attempt might still write it), and the retry is IN_PROGRESS.
    const bad = { values: { serial: "Order 12", status: "Done" } };
    const stale = await leave(id, "order-12", f.one.board.id, bad, { ageMs: LEASE_MS + 1000 });
    await dropOption(f.one.board.id, "Done");
    const refused = await create(t, secret, f.one.board.id, bad, "order-12");
    assert.deepEqual([refused.status, code(refused)], [400, "VALIDATION_ERROR"], refused.text);
    const kept = await reservations().findOne({ _id: stale._id });
    assert.ok(kept && kept.state === "pending" && kept.recordId.equals(stale.recordId), "never released after a takeover");
    assert.ok(inProgress(await create(t, secret, f.one.board.id, bad, "order-12")), "the same key answers for the earlier attempt");
    assert.equal(await records().countDocuments({ _id: stale.recordId }), 0);
    assert.equal(await records().countDocuments({ "values.serial": { $in: ["Order 11", "Order 12"] } }), 1);
  });

  test("a revoked or expired key, or an owner who lost MEMBER, is refused before any replay (preflight is never reached)", async () => {
    const f = await t.workspace("Refused replay");
    const service = t.app.dataLayer.services.idempotency, real = service.preflight;
    let reached = 0;
    service.preflight = async (...args) => { reached += 1; return real.apply(service, args); };
    try {
      const body = { values: { serial: "R" } };
      const m = await t.key(people.member, f, [f.one]);
      assert.equal((await create(t, m.secret, f.one.board.id, body, "r-1")).status, 201);
      await leave(m.id, "r-2", f.one.board.id, body, { ageMs: 1000 });
      reached = 0;
      await t.setRole(f, people.member, "VIEWER");
      try {
        for (const k of ["r-1", "r-2"]) assert.deepEqual(await create(t, m.secret, f.one.board.id, body, k).then((r) => [r.status, code(r)]), [403, "WRITE_NOT_PERMITTED"], k);
      } finally { await t.setRole(f, people.member, "MEMBER"); }
      const revoked = await t.key(people.admin, f, [f.one]);
      assert.equal((await create(t, revoked.secret, f.one.board.id, body, "r-3")).status, 201);
      const expired = await t.key(people.admin, f, [f.one]);
      assert.equal((await create(t, expired.secret, f.one.board.id, body, "r-4")).status, 201);
      reached = 0;
      assert.equal((await t.as(people.admin, "POST", `/api/v1/me/api-tokens/${revoked.id}/revoke`)).status, 200);
      assert.deepEqual(await create(t, revoked.secret, f.one.board.id, body, "r-3").then((r) => [r.status, code(r)]), [401, "TOKEN_REVOKED"]);
      await t.app.db.collection(COLLECTIONS.apiTokens).updateOne({ _id: new ObjectId(expired.id) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      assert.deepEqual(await create(t, expired.secret, f.one.board.id, body, "r-4").then((r) => [r.status, code(r)]), [401, "TOKEN_EXPIRED"]);
      assert.equal(reached, 0, "no replay lookup for a refused request");
    } finally { service.preflight = real; }
  });

  test("another body or board with the key → 409 REUSED, whether the first attempt is done or still pending", async () => {
    const f = await t.workspace("Reused");
    const { secret, id } = await t.key(people.admin, f, [f.one, f.two]);
    const body = { values: { serial: "Q1" } };
    assert.equal((await create(t, secret, f.one.board.id, body, "q-done")).status, 201);
    await leave(id, "q-pend", f.one.board.id, body, { ageMs: 1000 });
    for (const k of ["q-done", "q-pend"]) {
      assert.deepEqual(await create(t, secret, f.one.board.id, { values: { serial: "Q2" } }, k).then((r) => [r.status, code(r)]), [409, "IDEMPOTENCY_KEY_REUSED"], k);
      assert.deepEqual(await create(t, secret, f.two.board.id, body, k).then((r) => [r.status, code(r)]), [409, "IDEMPOTENCY_KEY_REUSED"], k);
    }
    assert.equal(await records().countDocuments({ "values.serial": { $in: ["Q1", "Q2"] } }), 1);
  });
});

describe("limits and the switch", () => {
  test("write limiter per key (429 + Retry-After) leaves reads alone; at most 2 writes in flight per key", async () => {
    const t = await startWith({ apiTokens: { write: { ...WRITE, ratePerMinute: 3 } } });
    let release;
    const gate = { open: false, waiters: [], wait() { return this.open ? Promise.resolve() : new Promise((r) => this.waiters.push(r)); } };
    release = () => { gate.open = true; gate.waiters.splice(0).forEach((r) => r()); };
    try {
      gateIdempotency(t.app, gate);
      const f = await t.workspace("Limits");
      const a = await t.key(people.admin, f, [f.one]);
      // Two writes held inside the create; a third at the same time is refused at once.
      const held = [create(t, a.secret, f.one.board.id, { values: { serial: "H1" } }), create(t, a.secret, f.one.board.id, { values: { serial: "H2" } })];
      await new Promise((r) => setTimeout(r, 100));
      const third = await create(t, a.secret, f.one.board.id, { values: { serial: "H3" } });
      assert.deepEqual([third.status, code(third), third.headers.get("retry-after")], [429, "RATE_LIMITED", "1"]);
      release();
      assert.deepEqual((await Promise.all(held)).map((r) => r.status), [201, 201]);
      // Three writes counted this minute (two held + the refused third): the fourth is over the limit; reads are not.
      const over = await create(t, a.secret, f.one.board.id, { values: { serial: "H4" } });
      assert.deepEqual([over.status, code(over)], [429, "RATE_LIMITED"]);
      assert.ok(Number(over.headers.get("retry-after")) >= 1);
      assert.equal(over.headers.get("x-ratelimit-limit"), "3");
      assert.equal((await t.call(a.secret, "/me")).status, 200, "reads keep their own limit");
      const b = await t.key(people.admin, f, [f.one]);
      assert.equal((await create(t, b.secret, f.one.board.id, { values: { serial: "Other key" } })).status, 201, "per key");
    } finally { release(); await t.app.close(); }
  });

  test("Connect switched off: Connect values are UNSUPPORTED_COLUMN", async () => {
    const t = await startWith({ features: { connectBoards: false } });
    try {
      const f = await t.workspace("Connect off");
      await t.setColumns(f.one.board.id, [{ key: "linked", label: "Linked", type: "connect", link: { boardId: f.two.board.id } }]);
      const { secret } = await t.key(people.admin, f, [f.one, f.two]);
      const res = await create(t, secret, f.one.board.id, { values: { serial: "A", linked: [f.two.records[0].id] } });
      assert.deepEqual([res.status, code(res), res.body.error.details], [400, "UNSUPPORTED_COLUMN", { columnId: "linked", type: "connect" }]);
      assert.match(res.body.error.message, /Connect is switched off/);
    } finally { await t.app.close(); }
  });

  test("switched off (or not configured): 403 WRITE_DISABLED, reads unchanged", async () => {
    for (const write of [{ ...WRITE, enabled: false }, null]) {
      const t = await startWith({ apiTokens: { write } });
      try {
        const f = await t.workspace("Off");
        const issue = await t.as(people.admin, "POST", "/api/v1/me/api-tokens", { name: "W", workspaceId: f.ws.id, boardIds: [f.one.board.id], scopes: ["read", "records.write"], expiresAt: inDays(30) });
        assert.deepEqual([issue.status, issue.body.error.code], [403, "WRITE_DISABLED"], "no write key is issued while off");
        // A write key issued while writing was on (its stored scopes), then the switch turned off.
        const { secret, id } = await t.key(people.admin, f, [f.one], { write: false });
        await t.app.db.collection(COLLECTIONS.apiTokens).updateOne({ _id: new ObjectId(id) }, { $set: { scopes: ["read", "records.write"] } });
        const res = await create(t, secret, f.one.board.id, { values: { serial: "No" } });
        assert.deepEqual([res.status, code(res)], [403, "WRITE_DISABLED"]);
        const patch = await t.call(secret, `/records/${f.one.records[0].id}`, { method: "PATCH", body: { expectedVersion: 1, values: { amount: 2 } } });
        assert.equal(code(patch), "WRITE_DISABLED");
        assert.equal((await t.call(secret, `/records/${f.one.records[0].id}`)).body.record.version, 1);
      } finally { await t.app.close(); }
    }
  });
});

// JARC_FEATURE_API_WRITE=restricted + JARC_API_WRITE_BOARD_IDS (config/index.js loadApiWriteConfig): writes only on the listed
// boards, for every key and owner (API administrators included); reads unchanged. The list comes from the real configuration
// loader; a "restart" with another list is the service configured again as server start-up does (configure).
describe("restricted writes: only the boards in JARC_API_WRITE_BOARD_IDS", () => {
  let t;
  before(async () => { t = await startWith(); });
  after(async () => { await t.app.close(); });
  const records = () => t.app.db.collection(COLLECTIONS.records);
  const reservations = () => t.app.db.collection(COLLECTIONS.apiIdempotencyKeys);
  const publicIdOf = async (boardId) => (await t.app.db.collection(COLLECTIONS.boards).findOne({ _id: new ObjectId(boardId) })).publicId;
  // The token service as server start-up configures it with these settings (write: the real loader's output).
  const restart = (env) => {
    const s = t.app.dataLayer.services.apiTokens;
    const write = { ...loadApiWriteConfig(env), inFlightPerKey: 50 };
    s.configure({ key: s.key, access: s.access, tenantId: s.tenantId, adminObjectIds: s.adminObjectIds, maxActive: s.maxActive, write, accountPermissions: s.accountPermissions });
    return write;
  };
  const restrict = (list) => restart({ JARC_FEATURE_API_WRITE: "restricted", JARC_API_WRITE_BOARD_IDS: list });
  const allBoards = () => restart({ JARC_FEATURE_API_WRITE: "true" });
  const notAllowed = (res) => [res.status, code(res)];
  const NOT_ALLOWED = [403, "WRITE_BOARD_NOT_ALLOWED"];

  test("create, update and archive: allowed on a listed board (by _id, any case), 403 elsewhere with nothing written; reads unchanged", async () => {
    const f = await t.workspace("Restricted A");
    const k = await t.key(people.admin, f, [f.one, f.two]);
    const ro = await t.key(people.admin, f, [f.one, f.two], { write: false });
    restrict(` ${f.one.board.id.toUpperCase()} `);
    try {
      const ok = await create(t, k.secret, f.one.board.id, { values: { serial: "Listed" } });
      assert.equal(ok.status, 201, ok.text);
      const before_ = { records: await records().countDocuments({ boardId: new ObjectId(f.two.board.id) }), reservations: await reservations().countDocuments({}) };
      const refused = await create(t, k.secret, f.two.board.id, { values: { serial: "Unlisted" } }, "unlisted-1");
      assert.deepEqual(notAllowed(refused), NOT_ALLOWED);
      assert.match(refused.body.error.message, /limited to specific boards/);
      assert.equal(await records().countDocuments({ boardId: new ObjectId(f.two.board.id) }), before_.records, "no record created");
      assert.equal(await reservations().countDocuments({}), before_.reservations, "no idempotency reservation left behind");
      assert.equal(await reservations().countDocuments({ key: "unlisted-1" }), 0);
      // Update and archive: the record's CURRENT board decides.
      const rTwo = f.two.records[0].id, rOne = f.one.records[0].id;
      assert.deepEqual(notAllowed(await t.call(k.secret, `/records/${rTwo}`, { method: "PATCH", body: { expectedVersion: 1, values: { amount: 9 } } })), NOT_ALLOWED);
      assert.deepEqual(notAllowed(await t.call(k.secret, `/records/${rTwo}/archive`, { method: "POST", body: { expectedVersion: 1 } })), NOT_ALLOWED);
      const unchanged = await records().findOne({ _id: new ObjectId(rTwo) });
      assert.deepEqual([unchanged.version, unchanged.values.amount, Boolean(unchanged.archived)], [1, 1, false], "nothing changed on the unlisted board");
      const patched = await t.call(k.secret, `/records/${rOne}`, { method: "PATCH", body: { expectedVersion: 1, values: { amount: 3 } } });
      assert.deepEqual([patched.status, patched.body.record.values.amount], [200, 3], patched.text);
      const archived = await t.call(k.secret, `/records/${rOne}/archive`, { method: "POST", body: { expectedVersion: 2 } });
      assert.deepEqual([archived.status, archived.body.record.archived], [200, true], archived.text);
      // Reads: the write key and a read key still read both boards.
      for (const secret of [k.secret, ro.secret]) {
        for (const b of [f.one, f.two]) assert.equal((await t.call(secret, `/boards/${b.board.id}/records`)).status, 200, b.board.name);
        assert.equal((await t.call(secret, `/records/${rTwo}`)).status, 200);
      }
      // A read-only key is still INSUFFICIENT_SCOPE (its own answer), never anything else.
      assert.deepEqual(notAllowed(await create(t, ro.secret, f.one.board.id, { values: { serial: "RO" } })), [403, "INSUFFICIENT_SCOPE"]);
      // The refusal is audited like other write refusals.
      await new Promise((r) => setTimeout(r, 20));
      const audit = await t.app.db.collection(COLLECTIONS.apiTokenAudit).find({ tokenId: new ObjectId(k.id), action: "api_token.write.refused" }).toArray();
      assert.ok(audit.some((a) => a.reason === "WRITE_BOARD_NOT_ALLOWED"));
    } finally { allBoards(); }
  });

  test("a board listed by its number; a record moved off the listed board is refused; API administrators are not exempt", async () => {
    const f = await t.workspace("Restricted B");
    const k = await t.key(people.admin, f, [f.one, f.two]);
    const sys = await t.key(people.sysadmin, f, [f.one, f.two]);
    const number = await publicIdOf(f.two.board.id);
    assert.equal(typeof number, "number", "boards have numbers here");
    restrict(String(number));
    try {
      assert.equal((await create(t, k.secret, f.two.board.id, { values: { serial: "By number" } })).status, 201);
      assert.deepEqual(notAllowed(await create(t, k.secret, f.one.board.id, { values: { serial: "No" } })), NOT_ALLOWED);
      // The system administrator, who is also an API administrator here, is refused the same way.
      assert.ok(t.app.dataLayer.services.apiTokens.adminObjectIds.includes(people.sysadmin.oid.toLowerCase()));
      assert.deepEqual(notAllowed(await create(t, sys.secret, f.one.board.id, { values: { serial: "Admin" } })), NOT_ALLOWED);
      assert.equal((await create(t, sys.secret, f.two.board.id, { values: { serial: "Admin ok" } })).status, 201);
      // A record on the listed board, then moved to the unlisted one (both in the key): refused there.
      const rid = f.two.records[0].id;
      assert.equal((await t.call(k.secret, `/records/${rid}`, { method: "PATCH", body: { expectedVersion: 1, values: { amount: 4 } } })).status, 200);
      await records().updateOne({ _id: new ObjectId(rid) }, { $set: { boardId: new ObjectId(f.one.board.id) } });
      assert.deepEqual(notAllowed(await t.call(k.secret, `/records/${rid}`, { method: "PATCH", body: { expectedVersion: 2, values: { amount: 5 } } })), NOT_ALLOWED);
      assert.deepEqual(notAllowed(await t.call(k.secret, `/records/${rid}/archive`, { method: "POST", body: { expectedVersion: 2 } })), NOT_ALLOWED);
      assert.equal((await records().findOne({ _id: new ObjectId(rid) })).version, 2);
    } finally { allBoards(); }
  });

  test("idempotent replay: done or pending reservations are refused once the board leaves the list (403, never a 200 replay)", async () => {
    const f = await t.workspace("Restricted replay");
    const k = await t.key(people.admin, f, [f.one, f.two]);
    const body = { values: { serial: "Replay" } };
    restrict(`${f.one.board.id},${f.two.board.id}`);
    try {
      const first = await create(t, k.secret, f.two.board.id, body, "replay-1");
      assert.equal(first.status, 201, first.text);
      const again = await create(t, k.secret, f.two.board.id, body, "replay-1");
      assert.deepEqual([again.status, again.headers.get("idempotency-replayed")], [200, "true"], "replays while listed");
      // A pending reservation as a request that stopped part-way would leave it.
      const at = new Date();
      await reservations().insertOne({ _id: new ObjectId(), tokenId: new ObjectId(k.id), key: "replay-2", boardId: new ObjectId(f.two.board.id), operation: "record.create", payloadHash: payloadHash({ values: body.values }), recordId: new ObjectId(), state: "pending", status: null, createdAt: at, updatedAt: at, expiresAt: new Date(at.getTime() + RETENTION_MS) });
      const snapshot = JSON.stringify(await reservations().find({ tokenId: new ObjectId(k.id) }).sort({ key: 1 }).toArray());
      // "Restart" with the list no longer containing that board.
      restrict(f.one.board.id);
      for (const key of ["replay-1", "replay-2"]) {
        const res = await create(t, k.secret, f.two.board.id, body, key);
        assert.deepEqual(notAllowed(res), NOT_ALLOWED, key);
        assert.equal(res.headers.get("idempotency-replayed"), null);
      }
      assert.equal(JSON.stringify(await reservations().find({ tokenId: new ObjectId(k.id) }).sort({ key: 1 }).toArray()), snapshot, "reservations untouched");
      assert.equal(await records().countDocuments({ "values.serial": "Replay" }), 1);
    } finally { allBoards(); }
  });

  test("issuance and rotation: write keys only for listed boards; read-only keys unaffected; /options marks unlisted boards", async () => {
    const f = await t.workspace("Restricted issue");
    const issue = (boards, scopes) => t.as(people.admin, "POST", "/api/v1/me/api-tokens", { name: "Issue", workspaceId: f.ws.id, boardIds: boards.map((b) => b.board.id), scopes, expiresAt: inDays(30) });
    const before_ = await issue([f.one, f.two], ["read", "records.write"]);
    assert.equal(before_.status, 201);
    restrict(f.one.board.id);
    try {
      const refused = await issue([f.one, f.two], ["read", "records.write"]);
      assert.deepEqual([refused.status, refused.body.error.code, refused.body.error.details], [403, "WRITE_BOARD_NOT_ALLOWED", { boardIds: [f.two.board.id] }]);
      // Multi-workspace request shape too (no workspaceId).
      const multi = await t.as(people.admin, "POST", "/api/v1/me/api-tokens", { name: "Multi", boardIds: [f.two.board.id], scopes: ["read", "records.write"], expiresAt: inDays(30) });
      assert.deepEqual([multi.status, multi.body.error.code], [403, "WRITE_BOARD_NOT_ALLOWED"]);
      assert.equal((await issue([f.one], ["read", "records.write"])).status, 201);
      assert.equal((await issue([f.one, f.two], ["read"])).status, 201, "read-only keys unaffected");
      // Rotation of a write key that keeps an unlisted board: refused, the old key untouched.
      const rotate = await t.as(people.admin, "POST", `/api/v1/me/api-tokens/${before_.body.token.id}/rotate`, {});
      assert.deepEqual([rotate.status, rotate.body.error.code], [403, "WRITE_BOARD_NOT_ALLOWED"]);
      assert.equal((await t.app.db.collection(COLLECTIONS.apiTokens).findOne({ _id: new ObjectId(before_.body.token.id) })).rotatedToId, null);
      const options = (await t.as(people.admin, "GET", "/api/v1/me/api-tokens/options")).body;
      assert.deepEqual([options.writeAvailable, options.writeBoardsRestricted], [true, true]);
      const ws = options.workspaces.find((w) => w.id === f.ws.id);
      assert.deepEqual(ws.boards.map((b) => [b.id, b.canWrite]), [[f.one.board.id, true], [f.two.board.id, false]]);
      assert.ok(!JSON.stringify(options).includes("JARC_API_WRITE_BOARD_IDS"));
    } finally { allBoards(); }
    // "true" again: everything as before (no writeBoardsRestricted, both boards writable, rotation works).
    const options = (await t.as(people.admin, "GET", "/api/v1/me/api-tokens/options")).body;
    assert.equal(options.writeBoardsRestricted, undefined);
    assert.deepEqual(options.workspaces.find((w) => w.id === f.ws.id).boards.map((b) => b.canWrite), [true, true]);
    assert.equal((await t.as(people.admin, "POST", `/api/v1/me/api-tokens/${before_.body.token.id}/rotate`, {})).status, 201);
  });

  test("authorizeWrite directly: the board check comes after the switch and scope checks, before owner and role checks", async () => {
    const f = await t.workspace("Restricted order");
    const k = await t.key(people.member, f, [f.one, f.two]);
    const s = t.app.dataLayer.services.apiTokens;
    const doc = await t.app.db.collection(COLLECTIONS.apiTokens).findOne({ _id: new ObjectId(k.id) });
    restrict(f.one.board.id);
    try {
      const outcome = (d, boardId) => s.authorizeWrite(d, { _id: new ObjectId(boardId) }, "record.edit").then(() => "ok", (e) => e.code);
      assert.equal(await outcome(doc, f.one.board.id), "ok");
      assert.equal(await outcome(doc, f.two.board.id), "WRITE_BOARD_NOT_ALLOWED");
      assert.equal(await outcome({ ...doc, scopes: ["read"] }, f.two.board.id), "INSUFFICIENT_SCOPE", "scope first");
      // A board outside the key AND outside the list: the list answers first (it says nothing about the board).
      assert.equal(await outcome(doc, new ObjectId().toHexString()), "WRITE_BOARD_NOT_ALLOWED");
      // An owner who lost MEMBER: still the board answer on an unlisted board (no owner or role read before it).
      await t.setRole(f, people.member, "VIEWER");
      try {
        assert.equal(await outcome(doc, f.two.board.id), "WRITE_BOARD_NOT_ALLOWED");
        assert.equal(await outcome(doc, f.one.board.id), "WRITE_NOT_PERMITTED");
      } finally { await t.setRole(f, people.member, "MEMBER"); }
      const ws = s.write;
      s.write = Object.freeze({ ...ws, enabled: false });
      try { assert.equal(await outcome(doc, f.two.board.id), "WRITE_DISABLED", "switch first"); } finally { s.write = ws; }
    } finally { allBoards(); }
  });

  test("review L1: the record's board changes between the route's check and the write → 403 at the write point, nothing written", async () => {
    const f = await t.workspace("Restricted race");
    const k = await t.key(people.admin, f, [f.one, f.two]);
    const s = t.app.dataLayer.services.apiTokens, real = s.authorizeWrite;
    let moveTo = null;
    // Lets the route's check pass on the listed board, then moves the record to the unlisted one before writes.update re-reads it.
    s.authorizeWrite = async function (...args) {
      const result = await real.apply(this, args);
      if (moveTo) { await records().updateOne({ _id: moveTo.id }, { $set: { boardId: moveTo.board } }); moveTo = null; }
      return result;
    };
    restrict(f.one.board.id);
    try {
      for (const [i, [path, body]] of [[`/values`, { expectedVersion: 1, values: { amount: 7 } }], ["/archive", { expectedVersion: 1 }]].entries()) {
        const rec = (await create(t, k.secret, f.one.board.id, { values: { serial: `Race ${i}`, amount: 1 } })).body.record;
        moveTo = { id: new ObjectId(rec.id), board: new ObjectId(f.two.board.id) };
        const url = path === "/archive" ? `/records/${rec.id}/archive` : `/records/${rec.id}`;
        const res = await t.call(k.secret, url, { method: path === "/archive" ? "POST" : "PATCH", body });
        assert.equal(moveTo, null, "the record was moved after the route's check");
        assert.deepEqual(notAllowed(res), NOT_ALLOWED, `${path}: ${res.text}`);
        const stored = await records().findOne({ _id: new ObjectId(rec.id) });
        assert.deepEqual([stored.version, stored.values.amount, Boolean(stored.archived)], [1, 1, false], `${path}: nothing written`);
        assert.equal(await t.app.db.collection(COLLECTIONS.activities).countDocuments({ recordId: stored._id, action: "record.updated" }), 0);
      }
      // Not restricted ("true"): the same move changes nothing about the answer (the write goes ahead as before).
      allBoards();
      const rec = (await create(t, k.secret, f.one.board.id, { values: { serial: "Race true", amount: 1 } })).body.record;
      moveTo = { id: new ObjectId(rec.id), board: new ObjectId(f.two.board.id) };
      const res = await t.call(k.secret, `/records/${rec.id}`, { method: "PATCH", body: { expectedVersion: 1, values: { amount: 8 } } });
      assert.equal(res.status, 200, res.text);
    } finally { s.authorizeWrite = real; allBoards(); }
  });
});
