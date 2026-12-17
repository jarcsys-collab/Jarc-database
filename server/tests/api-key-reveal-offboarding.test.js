// Viewing an API key again (JARC_API_TOKEN_REVEAL_KEY) when its owner loses access, through the REAL routes and the REAL
// eligibility checks (nothing here is stubbed, and no repository is called in place of a route):
//   1. Employee Management → Suspend / Restore / Revoke access (POST /api/v1/admin/employees/all/records/:id/access), with the
//      real app, Access Administration on, Fabric Data on and encrypted copies on.
//   2. Account Management (ACCOUNT_MANAGEMENT=enforced) → Block / Reactivate (POST /api/v1/accounts/:id/block), with the real
//      "May create API keys" grant.
// In both, the person's board key and Fabric key are created and viewed through the routes first; afterwards the board reveal
// route and the Fabric reveal route refuse them, nothing carries the key, and the service's own eligibility check (what a
// request that got past the session check would meet) refuses on the stored account as those routes left it.
// Synthetic people and keys made here only (crypto.randomBytes); fake MongoDB, fake directory, fake Fabric; no key is printed.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { isDeepStrictEqual } = require("node:util");
const { ObjectId } = require("mongodb");
const { SessionClient, startApp, startEntraApp, entraEnv } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FakeMongoClient } = require("./support/fake-mongo");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase, COLLECTIONS } = require("../src/db/bootstrap");
const { createDataLayer } = require("../src/data-layer");
const { MemoryFileStore } = require("../src/files/file-store");
const { createEntraVerifier } = require("../src/auth/entra-token");
const { loadConfig } = require("../src/config");
const { createEmployees, profileId } = require("../src/employees");
const { createFabricData, fabricLimiter, canReadFabric, canReadFabricSensitive, canManageFabricApi, canOverseeFabricApi } = require("../src/fabric");
const { FabricTokenService } = require("../src/services/api-token-service");
const { SEALED_FIELD } = require("../src/auth/api-token-seal");
const { EmployeeFakeClient, syntheticPeople, COLLECTION, DB_NAME, TEST_ID_KEY } = require("./support/employee-fake");
const { FabricFakeClient, ID_ONLY } = require("./support/fabric-fake");

const KEY = crypto.randomBytes(32), REVEAL = crypto.randomBytes(32);
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }];
const SECRET_PART = /^jarc_[0-9a-f]{24}_(.{43})$/;
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
const BOARD_KEYS = "/api/v1/me/api-tokens", FABRIC_KEYS = "/api/v1/fabric/api-tokens";
const SHOWN = (secret) => ({ available: true, secret });
// A comparison whose values may hold a key: exactly as strict as assert.deepStrictEqual (every field, no extra ones), but a
// failure reports only the message, never the values, so a synthetic key is never written to the test log.
const quietEqual = (actual, expected, message = "the values are equal (not printed: they may hold a key)") => assert.equal(isDeepStrictEqual(actual, expected), true, message);
// No part of the key is in this text: the whole key, its secret part, and 16-character windows of it.
function assertNoSecret(text, secret, label) {
  const part = SECRET_PART.exec(secret)[1];
  assert.ok(!text.includes(secret), `${label}: not the key`);
  assert.ok(!text.includes(part), `${label}: not its secret part`);
  for (let i = 0; i + 16 <= part.length; i += 8) assert.ok(!text.includes(part.slice(i, i + 16)), `${label}: no piece of the secret`);
}
function makeLogger() {
  const lines = [];
  const push = (level) => (...args) => lines.push(`${level} ${args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : typeof a === "string" ? a : JSON.stringify(a))).join(" ")}`);
  return { lines, errors: lines, error: push("error"), warn: push("warn"), info: push("info") };
}
// Fabric Data on, over the fake Fabric database: `admins` are readers and Fabric API administrators (no oversight).
function fabricOf(admins) {
  const oids = admins.map((p) => p.oid).join(",");
  const config = loadConfig(entraEnv({ JARC_FEATURE_FABRIC_DATA: "true", FABRIC_MONGODB_URI: "mongodb://fabric.invalid", FABRIC_MONGODB_DB_NAME: "FabricTestDb", FABRIC_DATA_READER_OIDS: oids, FABRIC_API_ADMIN_OIDS: oids })).fabricData;
  const stack = createFabricData({ config, logger: { warn() {}, error() {} }, createClient: () => new FabricFakeClient({ docs: [], indexes: ID_ONLY }) });
  return { config, stack, option: { config, service: stack.service, values: stack.values, limiter: fabricLimiter({ perWindow: 100000 }) } };
}
// The Fabric token service exactly as routes/fabric-api-tokens.js builds it (app.js: the same permission functions and config).
const fabricServiceOf = (tokens, config, tenantId) => new FabricTokenService({ tokens, permissions: {
  isApiAdmin: (identity) => canManageFabricApi(identity, config, tenantId), isApiOversight: (identity) => canOverseeFabricApi(identity, config, tenantId),
  isReader: (identity) => canReadFabric(identity, config, tenantId), isSensitiveReader: (identity) => canReadFabricSensitive(identity, config, tenantId)
} });

// What both worlds do with one app: sign people in, create and view keys through the routes, and look at what is stored.
function world(target, origin, tenantId, fabricConfig) {
  const clients = new Map();
  const clientOf = async (person) => {
    if (!clients.has(person.name)) { const c = new SessionClient(target.url, origin); assert.equal((await c.signIn(person)).status, 201, `sign-in ${person.name}`); clients.set(person.name, c); }
    return clients.get(person.name);
  };
  const as = async (person, method, path, body) => (await clientOf(person)).request(method, path, body);
  const userOf = (person) => target.db.collection("users").findOne({ tenantId, entraObjectId: person.oid });
  const stored = (id) => target.db.collection(COLLECTIONS.apiTokens).findOne({ _id: new ObjectId(id) });
  const audits = (id, action) => target.db.collection(COLLECTIONS.apiTokenAudit).find({ tokenId: new ObjectId(id) }).toArray().then((list) => list.filter((e) => e.action === action));
  const boardKey = async (person, f, name) => { const res = await as(person, "POST", BOARD_KEYS, { name, workspaceId: f.ws.id, boardIds: [f.board.id], scopes: ["read"], expiresAt: inDays(30) }); assert.equal(res.status, 201, `${person.name} creates a board key`); return res.body; };
  const fabricKey = async (person, name) => { const res = await as(person, "POST", FABRIC_KEYS, { name, scopes: ["fabric.sales.read"], expiresAt: inDays(30) }); assert.equal(res.status, 201, `${person.name} creates a Fabric key`); return res.body; };
  const viewBoard = (person, id) => as(person, "POST", `${BOARD_KEYS}/${id}/secret`, {});
  const viewFabric = (person, id) => as(person, "POST", `${FABRIC_KEYS}/${id}/secret`, {});
  const use = async (secret) => (await fetch(`${target.url}/api/v1/external/me`, { headers: { Authorization: `Bearer ${secret}` } })).status;
  const tokens = target.dataLayer.services.apiTokens, fabricService = fabricServiceOf(tokens, fabricConfig, tenantId);
  // The actor a request of this person's carried (auth/session.js), for asking the services directly: the question a request
  // that got past the session check would ask. Nothing is replaced: the real services read the real stored account.
  const actorOf = async (person) => { const user = await userOf(person); return Object.freeze({ userId: user._id, kind: "entra", isSystemAdmin: false, hasAdminAppRole: false, account: null, sessionId: new ObjectId(), tenantId, entraObjectId: person.oid, displayName: user.displayName || null }); };
  const refusedByService = async (person, keys, label) => {
    const actor = await actorOf(person);
    // "Your JARC account can't use API keys." is requireOwner's refusal (not the Fabric administrator check's, which this
    // person still passes: shownByService below proved the same call answers for them while they are eligible).
    const ineligible = (error) => error.status === 403 && error.code === "FORBIDDEN" && /JARC account can't use API keys/.test(error.message) && !error.message.includes("jarc_");
    await assert.rejects(tokens.viewSecret(actor, new ObjectId(keys.board.token.id)), ineligible, `${label}: the board key service refuses an ineligible owner`);
    await assert.rejects(fabricService.viewSecret(actor, new ObjectId(keys.fabric.token.id)), ineligible, `${label}: the Fabric key service refuses an ineligible owner`);
  };
  // The same two calls while the person is eligible: they answer with the key (so a later refusal is the eligibility check's).
  const shownByService = async (person, keys) => {
    const actor = await actorOf(person);
    quietEqual(await tokens.viewSecret(actor, new ObjectId(keys.board.token.id)), SHOWN(keys.board.secret));
    quietEqual(await fabricService.viewSecret(actor, new ObjectId(keys.fabric.token.id)), SHOWN(keys.fabric.secret));
  };
  // Both reveal routes for a person who is no longer let in: refused, with nothing of either key in the answer.
  const refusedByRoutes = async (person, keys, label, client) => {
    const c = client || await clientOf(person);
    for (const [name, path] of [["board", `${BOARD_KEYS}/${keys.board.token.id}/secret`], ["Fabric", `${FABRIC_KEYS}/${keys.fabric.token.id}/secret`]]) {
      const res = await c.request("POST", path, {});
      assert.ok([401, 403].includes(res.status), `${label}: the ${name} reveal route refuses (${res.status})`);
      assert.deepEqual(Object.keys(res.body || {}), ["error"], `${label}: only an error`);
      for (const made of [keys.board, keys.fabric]) assertNoSecret(res.text || "", made.secret, `${label}: the ${name} route's answer`);
    }
  };
  const created = async (person, f, label) => {
    const keys = { board: await boardKey(person, f, `${label} board key`), fabric: await fabricKey(person, `${label} Fabric key`) };
    quietEqual((await viewBoard(person, keys.board.token.id)).body, SHOWN(keys.board.secret), "the owner sees their board key");
    quietEqual((await viewFabric(person, keys.fabric.token.id)).body, SHOWN(keys.fabric.secret), "the owner sees their Fabric key");
    for (const made of [keys.board, keys.fabric]) assert.ok((await stored(made.token.id))[SEALED_FIELD], "an encrypted copy is stored");
    assert.equal(await use(keys.board.secret), 200);
    await shownByService(person, keys);
    return keys;
  };
  const viewsOf = async (keys) => [(await audits(keys.board.token.id, "token.secret_viewed")).length, (await audits(keys.fabric.token.id, "token.secret_viewed")).length];
  return { clients, clientOf, as, userOf, stored, audits, viewBoard, viewFabric, use, created, refusedByService, refusedByRoutes, viewsOf };
}

describe("Employee Management (Access Administration): Suspend, Restore and Revoke access, with encrypted key copies on", () => {
  const BASE = "/api/v1/admin/employees";
  const NAMES = ["manager", "sysadmin", "leaver", "paused"];
  let issuer, P, app, w, f, fabric, employees;
  const idOf = (k) => profileId(TEST_ID_KEY, P[k].oid);
  const manage = (k) => w.as(P.manager, "GET", `${BASE}/all/records/${idOf(k)}/manage-access`);
  const act = async (k, action, extra = {}) => { const loaded = (await manage(k)).body; return w.as(P.manager, "POST", `${BASE}/all/records/${idOf(k)}/access`, { action, ...extra, expectedState: loaded.account.state, expectedVersion: loaded.version }); };

  before(async () => {
    issuer = await createTokenIssuer();
    P = { manager: issuer.person("Synthetic Manager"), sysadmin: issuer.person("Synthetic Sysadmin", { admin: true }), leaver: issuer.person("Synthetic Leaver"), paused: issuer.person("Synthetic Paused") };
    const fake = new FakeMongoClient();
    const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
    await connection.connect();
    await ensureDatabase(connection.db);
    const logger = makeLogger();
    const dataLayer = createDataLayer({ connection, logger, fileStore: new MemoryFileStore(), environment: "test" });
    const docs = syntheticPeople(NAMES.length, { seed: "key-reveal" });
    NAMES.forEach((k, i) => { docs[i].user_id = P[k].oid; docs[i].user_type = "Member"; docs[i].account_enabled = true; });
    const config = Object.defineProperty({ enabled: true, collection: COLLECTION, dbName: DB_NAME, tenantId: issuer.config.tenantId, viewerObjectIds: [], adminObjectIds: [P.manager.oid], accessAdmin: true }, "uri", { value: "mongodb://directory.invalid", enumerable: false });
    employees = createEmployees({ config, createClient: () => new EmployeeFakeClient({ docs }), idKey: TEST_ID_KEY, logger });
    fabric = fabricOf([P.leaver, P.paused]);
    // The two owners are JARC API administrators (JARC_API_ADMIN_OIDS): with Account Management off that is who may create keys.
    const started = await startApp({
      dataLayer, logger, employees, employeeWriteLimiter: () => true, fabricData: fabric.option,
      auth: { mode: "entra", entra: issuer.config, verify: createEntraVerifier({ ...issuer.config, keySet: issuer.keySet }) },
      accessPolicy: "development_shared", betaOpenEditing: true,
      apiTokens: { key: KEY, revealKey: REVEAL, adminObjectIds: [P.leaver.oid.toLowerCase(), P.paused.oid.toLowerCase()], issuePerHour: 1000, maxActive: 1000, viewPerMinute: 1000 }
    });
    app = { ...started, logger, db: connection.db, dataLayer };
    w = world(app, issuer.config.appOrigin, issuer.config.tenantId, fabric.config);
    for (const person of Object.values(P)) await w.clientOf(person);
    const ws = (await w.as(P.sysadmin, "POST", "/api/v1/workspaces", { name: "Synthetic Offboarding" })).body.workspace;
    const board = (await w.as(P.sysadmin, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Synthetic board", columns: COLUMNS })).body.board;
    f = { ws, board };
  });
  after(async () => { await app?.close(); await employees?.close(); await fabric?.stack.close(); });

  test("Suspend: both reveal routes refuse the owner and the real eligibility check refuses them; nothing is revoked; Restore brings the same keys back", async () => {
    const keys = await w.created(P.paused, f, "Paused");
    const viewsBefore = await w.viewsOf(keys);
    const old = await w.clientOf(P.paused);
    const suspended = await act("paused", "suspend", { reason: "Synthetic leave of absence" });
    assert.equal(suspended.status, 200);
    assert.equal(suspended.body.manageAccess.account.state, "suspended");
    assert.equal((await w.userOf(P.paused)).status, "suspended", "the stored account, as the route left it");
    // The session they had: refused by both reveal routes.
    await w.refusedByRoutes(P.paused, keys, "suspended (the session they had)", old);
    // A new sign-in is refused, so there is no new session to ask with either.
    const again = new SessionClient(app.url, issuer.config.appOrigin);
    assert.equal((await again.signIn(P.paused)).status, 403);
    await w.refusedByRoutes(P.paused, keys, "suspended (after a refused sign-in)", again);
    // The services' own check, on the stored account: not an eligible owner.
    await w.refusedByService(P.paused, keys, "suspended");
    // Suspending revokes nothing (TOKENS_RETURN_ON_RESTORE): the keys are refused while suspended, and their copies stay.
    assert.ok(suspended.body.manageAccess.warnings.some((warning) => warning.code === "TOKENS_RETURN_ON_RESTORE"));
    for (const made of [keys.board, keys.fabric]) { const doc = await w.stored(made.token.id); assert.equal(doc.revokedAt, null); assert.ok(doc[SEALED_FIELD], "the copy stays (encrypted) while suspended"); assertNoSecret(JSON.stringify(doc), made.secret, "the stored document"); }
    assert.notEqual(await w.use(keys.board.secret), 200, "the key itself is refused while its owner is suspended");
    assert.deepEqual(await w.viewsOf(keys), viewsBefore, "nothing was shown, so nothing was audited as viewed");
    // Restored: they sign in again and see the same keys.
    assert.equal((await act("paused", "restore")).status, 200);
    w.clients.delete(P.paused.name);
    quietEqual((await w.viewBoard(P.paused, keys.board.token.id)).body, SHOWN(keys.board.secret));
    quietEqual((await w.viewFabric(P.paused, keys.fabric.token.id)).body, SHOWN(keys.fabric.secret));
    assert.equal(await w.use(keys.board.secret), 200);
    for (const made of [keys.board, keys.fabric]) assertNoSecret(app.logger.lines.join("\n"), made.secret, "the log");
  });

  test("Revoke access (offboarding): the route revokes both keys and deletes both encrypted copies; the reveal routes and the eligibility check refuse; nothing comes back with access", async () => {
    const keys = await w.created(P.leaver, f, "Leaver");
    const viewsBefore = await w.viewsOf(keys);
    const old = await w.clientOf(P.leaver);
    const managerId = String((await w.userOf(P.manager))._id);
    const revoked = await act("leaver", "revoke", { reason: "Synthetic offboarding", confirm: "REVOKE" });
    assert.equal(revoked.status, 200);
    assert.deepEqual(revoked.body.result.tokensRevoked, { jarc: 1, fabric: 1 });
    assert.equal(revoked.body.manageAccess.account.state, "revoked");
    for (const made of [keys.board, keys.fabric]) assertNoSecret(revoked.text, made.secret, "the administrator's answer");
    // Stored: revoked by the administrator, and the copy went in the same update.
    for (const made of [keys.board, keys.fabric]) {
      const doc = await w.stored(made.token.id);
      assert.ok(doc.revokedAt instanceof Date, "revoked");
      assert.equal(String(doc.revokedByUserId), managerId, "by the administrator");
      assert.ok(!(SEALED_FIELD in doc), "the encrypted copy was deleted by the route's revoke");
      const entries = await w.audits(made.token.id, "token.revoked");
      assert.equal(entries.length, 1);
      assertNoSecret(JSON.stringify(entries), made.secret, "the revoke's audit entry");
    }
    assert.equal(await w.use(keys.board.secret), 401);
    // The person: no session, no sign-in, and neither reveal route answers.
    await w.refusedByRoutes(P.leaver, keys, "offboarded (the session they had)", old);
    const again = new SessionClient(app.url, issuer.config.appOrigin);
    assert.equal((await again.signIn(P.leaver)).status, 403);
    await w.refusedByRoutes(P.leaver, keys, "offboarded (after a refused sign-in)", again);
    await w.refusedByService(P.leaver, keys, "offboarded");
    assert.deepEqual(await w.viewsOf(keys), viewsBefore);
    // Access granted again later: the old keys stay revoked and can't be shown (there is nothing left to show).
    assert.equal((await act("leaver", "grant")).status, 200);
    w.clients.delete(P.leaver.name);
    for (const [view, made] of [[w.viewBoard, keys.board], [w.viewFabric, keys.fabric]]) {
      const res = await view(P.leaver, made.token.id);
      quietEqual([res.status, res.body], [200, { available: false, reason: "revoked" }], "200, revoked, and nothing else in the answer");
      assertNoSecret(res.text, made.secret, "after access was granted again");
    }
    assert.equal(await w.use(keys.board.secret), 401);
    assert.deepEqual(await w.viewsOf(keys), viewsBefore);
    for (const made of [keys.board, keys.fabric]) assertNoSecret(app.logger.lines.join("\n"), made.secret, "the log");
  });
});

describe("Account Management (ACCOUNT_MANAGEMENT=enforced): Block and Reactivate, with encrypted key copies on", () => {
  let issuer, P, app, w, f, fabric;
  const account = async (person) => (await w.as(P.root, "GET", `/api/v1/accounts/${(await w.userOf(person))._id}`)).body.account;

  before(async () => {
    issuer = await createTokenIssuer();
    P = { root: issuer.person("Root Admin", { admin: true }), emp: issuer.person("Ana Example") };
    fabric = fabricOf([P.emp]);
    app = await startEntraApp({
      issuer, accessPolicy: "development_shared", betaOpenEditing: true,
      accounts: { mode: "enforced", superAdmin: { tenantId: issuer.config.tenantId, objectId: P.root.oid, email: P.root.email } },
      // No accountPermissions here: "May create API keys" is the real grant, made through Account Management below.
      apiTokens: { key: KEY, revealKey: REVEAL, adminObjectIds: [], issuePerHour: 1000, maxActive: 1000, viewPerMinute: 1000 },
      app: { fabricData: fabric.option }
    });
    w = world(app, app.entra.appOrigin, app.entra.tenantId, fabric.config);
    assert.equal((await w.as(P.root, "POST", "/api/v1/accounts/bootstrap", { confirm: "I AM THE SUPER ADMIN" })).status < 400, true, "bootstrap");
    const ws = (await w.as(P.root, "POST", "/api/v1/workspaces", { name: "Synthetic Blocking" })).body.workspace;
    const board = (await w.as(P.root, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Synthetic board", columns: COLUMNS })).body.board;
    f = { ws, board };
    await w.clientOf(P.emp);
    let a = await account(P.emp);
    assert.equal(a.status, "pending");
    a = (await w.as(P.root, "POST", `/api/v1/accounts/${a.id}/approve`, { role: "EDITOR", expectedVersion: a.version })).body.account;
    assert.equal(a.status, "active");
    assert.ok((await w.as(P.root, "PUT", `/api/v1/accounts/${a.id}/workspaces/${ws.id}`, { role: "MEMBER" })).status < 400, "assigned to the workspace");
    a = await account(P.emp);
    const granted = await w.as(P.root, "POST", `/api/v1/accounts/${a.id}/api-keys`, { apiKeys: true, expectedVersion: a.version });
    assert.ok(granted.status < 400 && granted.body.account.apiKeys === true, "May create API keys granted");
  });
  after(async () => { await app?.close(); await fabric?.stack.close(); });

  test("the Super Admin, who is neither the owner nor a Fabric API administrator, gets nothing from either reveal route", async () => {
    const keys = await w.created(P.emp, f, "Asked for by the Super Admin");
    // An eligible JARC owner, but not a Fabric API administrator: the Fabric route refuses before any key is read.
    const res = await w.viewFabric(P.root, keys.fabric.token.id);
    assert.equal(res.status, 403);
    assert.deepEqual(Object.keys(res.body), ["error"]);
    assertNoSecret(res.text, keys.fabric.secret, "a non-administrator");
    // Another person's board key is a 404 for the Super Admin (not a JARC API administrator).
    const board = await w.viewBoard(P.root, keys.board.token.id);
    assert.equal(board.status, 404);
    assertNoSecret(board.text, keys.board.secret, "the Super Admin");
    assert.deepEqual(await w.viewsOf(keys), [2, 2], "only the owner's own views are recorded (one by the route, one by the service, each)");
  });

  test("Block: both reveal routes refuse the owner and the real eligibility check refuses them; Block revokes nothing; Reactivate brings the same keys back", async () => {
    const keys = await w.created(P.emp, f, "Blocked");
    const viewsBefore = await w.viewsOf(keys);
    const old = await w.clientOf(P.emp);
    const target = await account(P.emp);
    const blocked = await w.as(P.root, "POST", `/api/v1/accounts/${target.id}/block`, { expectedVersion: target.version, confirm: "BLOCK" });
    assert.ok(blocked.status < 400, "blocked");
    assert.equal(blocked.body.account.status, "blocked");
    for (const made of [keys.board, keys.fabric]) assertNoSecret(blocked.text, made.secret, "the Super Admin's answer");
    await w.refusedByRoutes(P.emp, keys, "blocked (the session they had)", old);
    const again = new SessionClient(app.url, app.entra.appOrigin);
    const refused = await again.signIn(P.emp);
    assert.deepEqual([refused.status, refused.body.error.code], [403, "ACCOUNT_DISABLED"]);
    await w.refusedByRoutes(P.emp, keys, "blocked (after a refused sign-in)", again);
    // The services' own check under ACCOUNT_MANAGEMENT=enforced, on the stored account: a blocked account is no eligible owner.
    assert.equal((await w.userOf(P.emp)).account.status, "blocked");
    await w.refusedByService(P.emp, keys, "blocked");
    // Blocking an account revokes no key: they are refused while it is blocked, and their encrypted copies stay as they are.
    for (const made of [keys.board, keys.fabric]) { const doc = await w.stored(made.token.id); assert.equal(doc.revokedAt, null, "Block doesn't revoke keys"); assert.ok(doc[SEALED_FIELD], "the copy stays (encrypted) while blocked"); assertNoSecret(JSON.stringify(doc), made.secret, "the stored document"); }
    assert.notEqual(await w.use(keys.board.secret), 200, "the key itself is refused while its owner is blocked");
    assert.deepEqual(await w.viewsOf(keys), viewsBefore, "nothing was shown, so nothing was audited as viewed");
    // Reactivated: they sign in again and see the same keys.
    const back = await w.as(P.root, "POST", `/api/v1/accounts/${target.id}/reactivate`, { expectedVersion: blocked.body.account.version });
    assert.ok(back.status < 400, "reactivated");
    w.clients.delete(P.emp.name);
    quietEqual((await w.viewBoard(P.emp, keys.board.token.id)).body, SHOWN(keys.board.secret));
    quietEqual((await w.viewFabric(P.emp, keys.fabric.token.id)).body, SHOWN(keys.fabric.secret));
    for (const made of [keys.board, keys.fabric]) assertNoSecret(app.logger.errors.join("\n"), made.secret, "the log");
  });
});
