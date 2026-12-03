// Operator recovery of a WRONGLY CLAIMED Super Admin (scripts/account-recovery.js; JARC-External-API-Assessment 04 §9), proved
// through the REAL app over HTTP on the in-memory database: ACCOUNT_MANAGEMENT staged throughout, a blocked bystander, Employee
// Management P3, API keys. The script's run() is called on the same database the app uses (what the operator's run does to the
// stored documents); the app is "restarted" on that database when the JARC_SUPER_ADMIN_* identity changes (a redeploy). Synthetic
// people and invented IDs only; no network, no real database, no production. The real-MongoDB transaction is proved separately in
// account-recovery-real-mongo.test.js.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { SessionClient, startApp } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FakeMongoClient } = require("./support/fake-mongo");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase } = require("../src/db/bootstrap");
const { createDataLayer } = require("../src/data-layer");
const { MemoryFileStore } = require("../src/files/file-store");
const { createEntraVerifier } = require("../src/auth/entra-token");
const { createEmployees, profileId } = require("../src/employees");
const { jarcAdminStatus } = require("../src/auth/accounts");
const { EmployeeFakeClient, syntheticPeople, COLLECTION, DB_NAME, TEST_ID_KEY } = require("./support/employee-fake");
const recovery = require("../scripts/account-recovery");

const BASE = "/api/v1/admin/employees";
const KEY = Buffer.alloc(32, 9);
const CLAIM = { confirm: "I AM THE SUPER ADMIN" };
const REASON = "Synthetic recovery drill";
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }];
// wrong: claims Super Admin by mistake (JARC.Admin, configured at first). right: the legitimate administrator (JARC.Admin).
// owner: Employee Management + API administrator (JARC.Admin). blk: blocked bystander with a key. other: ordinary employee.
const KEYS = ["wrong", "right", "owner", "blk", "other"];
const JARC_ADMINS = new Set(["wrong", "right", "owner"]);
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
const code = (res) => res.body?.error?.code;
const ok = (res, label) => assert.ok(res.status < 400, `${label}: expected success, got ${res.status} ${res.text?.slice(0, 300)}`);

async function boot(issuer, world, configured) {
  const { P, docs, fake } = world;
  const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake, monitor: null });
  await connection.connect();
  await ensureDatabase(connection.db);
  const logger = { errors: [], error(...a) { this.errors.push(a.join(" ")); }, warn() {}, info() {} };
  const dataLayer = createDataLayer({ connection, logger, fileStore: new MemoryFileStore(), environment: "test" });
  const config = Object.defineProperty({ enabled: true, collection: COLLECTION, dbName: DB_NAME, tenantId: issuer.config.tenantId, viewerObjectIds: [], adminObjectIds: [P.owner.oid], accessAdmin: true }, "uri", { value: "mongodb://directory.invalid", enumerable: false });
  const employees = createEmployees({ config, createClient: () => new EmployeeFakeClient({ docs }), idKey: TEST_ID_KEY, logger });
  const started = await startApp({
    dataLayer, logger, employees, employeeWriteLimiter: () => true,
    auth: { mode: "entra", entra: issuer.config, verify: createEntraVerifier({ ...issuer.config, keySet: issuer.keySet }) },
    accessPolicy: "development_shared", betaOpenEditing: true,
    accounts: { mode: "staged", superAdmin: configured ? { tenantId: issuer.config.tenantId, objectId: P[configured].oid } : null },
    apiTokens: { key: KEY, adminObjectIds: [P.wrong.oid, P.owner.oid, P.blk.oid], issuePerHour: 1000, failedAuth: { perWindow: 1000, windowMs: 60000 } }
  });
  return { ...started, db: connection.db, ctx: { db: connection.db, withTransaction: (fn) => connection.withTransaction(fn) }, close: async () => { await started.close(); await employees.close(); } };
}

describe("Operator recovery of a wrongly claimed Super Admin (staged kept on, blocked bystander stays blocked)", () => {
  let issuer, W, app, P;
  const S = {};
  const moved = (c) => { c.base = app.url; return c; };
  const signIn = async (person, opts) => { const c = new SessionClient(app.url, issuer.config.appOrigin); const r = await c.signIn(person, opts); return { c, r }; };
  const userOf = (k) => app.db.collection("users").findOne({ entraObjectId: P[k].oid });
  const row = async (c, name) => (await c.request("GET", `/api/v1/accounts?q=${encodeURIComponent(name)}`)).body.items[0];
  const idOf = (k) => profileId(TEST_ID_KEY, P[k].oid);
  const manage = (c, k) => c.request("GET", `${BASE}/all/records/${idOf(k)}/manage-access`);
  const p3 = async (c, k, action) => {
    const m = (await manage(c, k)).body;
    return c.request("POST", `${BASE}/all/records/${idOf(k)}/access`, { action, expectedState: m.account.state, expectedVersion: m.version, reason: REASON, ...(action === "revoke" ? { confirm: "REVOKE" } : {}) });
  };
  const external = async (secret) => { const res = await fetch(`${app.url}/api/v1/external/boards/${S.board.id}/records`, { headers: { Authorization: `Bearer ${secret}` } }); const text = await res.text(); return { status: res.status, body: text ? JSON.parse(text) : null }; };
  const epoch = async () => Number((await app.db.collection("counters").findOne({ _id: "liveAccountEpoch" }))?.value || 0);
  const snapshot = async () => JSON.stringify({ users: await app.db.collection("users").find({}).toArray(), audit: await app.db.collection("accountAudit").countDocuments({}), sessions: await app.db.collection("sessions").countDocuments({}), members: await app.db.collection("workspaceMembers").find({}).toArray(), tokens: await app.db.collection("apiTokens").find({}).toArray(), epoch: await epoch() });
  const args = (over = {}) => ({ user: S.wrongId, expectRole: "SUPER_ADMIN", operator: "Synthetic Operator", reason: REASON, accountManagement: "staged", configuredIdentity: { tenantId: issuer.config.tenantId.toLowerCase(), objectId: P.right.oid.toLowerCase() }, entraAdminRoleRemoved: false, apply: false, expectedVersion: null, confirm: null, ...over });
  const assertBlkOut = async (label) => {
    const again = await signIn(P.blk);
    assert.deepEqual([again.r.status, code(again.r)], [403, "ACCOUNT_DISABLED"], `${label}: blk sign-in`);
    const key = await external(S.keys.blk);
    assert.deepEqual([key.status, code(key)], [403, "TOKEN_OWNER_DISABLED"], `${label}: blk key`);
    assert.equal((await userOf("blk")).account.status, "blocked", `${label}: blk stored`);
  };

  before(async () => {
    issuer = await createTokenIssuer();
    P = Object.fromEntries(KEYS.map((k) => [k, issuer.person(`Synthetic ${k[0].toUpperCase()}${k.slice(1)}`, JARC_ADMINS.has(k) ? { admin: true } : {})]));
    const docs = syntheticPeople(KEYS.length, { seed: "acctrec" });
    KEYS.forEach((k, i) => { docs[i].user_id = P[k].oid; docs[i].user_type = "Member"; docs[i].account_enabled = true; });
    W = { P, docs, fake: new FakeMongoClient() };
    app = await boot(issuer, W, "wrong");
  });
  after(async () => { await app?.close(); });

  test("setup: the wrong person claims Super Admin, approves, blocks a bystander, grants themselves API keys; keys exist", async () => {
    for (const k of ["owner", "blk", "other", "right"]) { const { c, r } = await signIn(P[k]); ok(r, k); S[k] = c; }
    const w = await signIn(P.wrong); ok(w.r, "wrong"); S.wrong = w.c;
    ok(await S.wrong.request("POST", "/api/v1/accounts/bootstrap", CLAIM), "wrong claims");
    S.wrongId = (await userOf("wrong"))._id.toHexString();
    S.ws = (await S.owner.request("POST", "/api/v1/workspaces", { name: "Synthetic Recovery WS" })).body.workspace;
    S.board = (await S.owner.request("POST", `/api/v1/workspaces/${S.ws.id}/boards`, { name: "Synthetic Board", columns: COLUMNS })).body.board;
    ok(await S.owner.request("POST", `/api/v1/boards/${S.board.id}/records`, { values: { serial: "Synthetic item" } }), "record");
    for (const name of ["Synthetic Blk", "Synthetic Other"]) { const r = await row(S.wrong, name); ok(await S.wrong.request("POST", `/api/v1/accounts/${r.id}/approve`, { role: "EDITOR", expectedVersion: r.version }), `approve ${name}`); }
    S.keys = {};
    for (const [k, c] of [["wrong", S.wrong], ["blk", S.blk]]) {
      const res = await c.request("POST", "/api/v1/me/api-tokens", { name: `${k} key`, workspaceId: S.ws.id, boardIds: [S.board.id], scopes: ["read"], expiresAt: inDays(30) });
      assert.equal(res.status, 201, res.text);
      S.keys[k] = res.body.secret; S.keyIds = { ...S.keyIds, [k]: res.body.token.id };
    }
    const b = await row(S.wrong, "Synthetic Blk");
    ok(await S.wrong.request("POST", `/api/v1/accounts/${b.id}/block`, { expectedVersion: b.version, confirm: "BLOCK" }), "block blk");
    const me = await row(S.wrong, "Synthetic Wrong");
    ok(await S.wrong.request("POST", `/api/v1/accounts/${me.id}/api-keys`, { apiKeys: true, expectedVersion: me.version }), "self apiKeys");
    await assertBlkOut("setup");
  });

  test("R1 first: restart staged with the identity pointing at the RIGHT person; the stored wrong Super Admin still manages (the problem)", async () => {
    await app.close(); app = await boot(issuer, W, "right");
    const s = (await moved(S.wrong).request("GET", "/api/v1/auth/session")).body;
    assert.deepEqual([s.accountManagement.mode, s.accountManagement.canManage], ["staged", true]);
    assert.equal((await S.wrong.request("GET", "/api/v1/accounts")).status, 200);
    const right = (await moved(S.right).request("POST", "/api/v1/accounts/bootstrap", CLAIM));
    assert.equal(right.status, 403, "the right person can't claim while a Super Admin exists");
    const p = await p3(moved(S.owner), "wrong", "suspend");
    assert.deepEqual([p.status, code(p), p.body.error.details?.basis], [409, "TARGET_JARC_ADMIN", "super_admin"]);
  });

  test("the script refuses wrong targets, states and inputs, and writes nothing", async () => {
    const before = await snapshot();
    const blkId = (await userOf("blk"))._id.toHexString(), otherId = (await userOf("other"))._id.toHexString();
    const wrongVersion = (await userOf("wrong")).account.version;
    const cases = [
      [{ user: blkId }, "TARGET_NOT_ACTIVE_SUPER_ADMIN"],
      [{ user: otherId }, "TARGET_NOT_ACTIVE_SUPER_ADMIN"],
      [{ user: new ObjectId().toHexString() }, "TARGET_NOT_FOUND"],
      [{ accountManagement: "off" }, "ACCOUNT_MANAGEMENT_NOT_TRACKING"],
      [{ expectRole: "ADMIN" }, "EXPECTED_ROLE_MUST_BE_SUPER_ADMIN"],
      [{ configuredIdentity: { tenantId: issuer.config.tenantId.toLowerCase(), objectId: P.wrong.oid.toLowerCase() } }, "CONFIGURED_IDENTITY_IS_TARGET"],
      [{ apply: true, expectedVersion: wrongVersion - 1, confirm: recovery.confirmPhrase(S.wrongId) }, "VERSION_MISMATCH"],
      [{ apply: true, expectedVersion: wrongVersion, confirm: "yes" }, "CONFIRMATION_MISMATCH"],
      [{ apply: true, user: blkId, expectedVersion: (await userOf("blk")).account.version, confirm: recovery.confirmPhrase(blkId) }, "TARGET_NOT_ACTIVE_SUPER_ADMIN"]
    ];
    for (const [over, expected] of cases) {
      const { exitCode, output } = await recovery.run(app.ctx, args(over));
      assert.equal(exitCode, 1, expected);
      assert.ok(output.refusals.includes(expected), `${expected}: ${output.refusals}`);
      assert.equal(output.applied, false);
    }
    assert.equal(await snapshot(), before, "nothing changed");
    // CLI argument checks (exit 2, before any connection).
    const lines = [];
    for (const argv of [[], ["--user", S.wrongId], ["--user", S.wrongId, "--expect-role", "SUPER_ADMIN", "--operator", "Op", "--reason", "R", "--configured-identity", "nope", "--local", "--db", "x"], ["--user", S.wrongId, "--expect-role", "SUPER_ADMIN", "--operator", "Op", "--reason", "R", "--configured-identity", "none", "--apply", "--local", "--db", "x"]]) {
      assert.equal(await recovery.main(argv, (s) => lines.push(s)), 2, JSON.stringify(argv));
    }
  });

  test("dry run (default): eligible, reports counts / booleans only, changes nothing", async () => {
    const before = await snapshot();
    const { exitCode, output } = await recovery.run(app.ctx, args());
    assert.equal(exitCode, 0);
    assert.deepEqual([output.dryRun, output.eligible, output.applied, output.targetIsActiveSuperAdmin, output.apiKeysGrant, output.adminRoleRecordedAsHeld, output.configuredIdentityIsTarget, output.configuredIdentityHasUser, output.otherUsableSuperAdmins, output.activeKeysOwned], [true, true, false, true, true, true, false, true, 0, 1]);
    assert.ok(output.sessions >= 1);
    const text = JSON.stringify(output);
    for (const secret of [S.wrongId, P.wrong.oid, P.right.oid, "Synthetic", issuer.config.tenantId]) assert.ok(!text.includes(secret), "no IDs or names in the output");
    assert.equal(await snapshot(), before, "dry run changed nothing");
    S.version = output.accountVersion;
  });

  test("apply: one transaction — account pending/no role/no apiKeys/version+1, sessions deleted, audit entry, account epoch +1; nothing else touched", async () => {
    const others = JSON.stringify(await app.db.collection("users").find({ _id: { $ne: new ObjectId(S.wrongId) } }).toArray());
    const members = JSON.stringify(await app.db.collection("workspaceMembers").find({}).toArray());
    const tokens = JSON.stringify(await app.db.collection("apiTokens").find({}).toArray());
    const e0 = await epoch(), status0 = (await userOf("wrong")).status;
    const { exitCode, output } = await recovery.run(app.ctx, args({ apply: true, expectedVersion: S.version, confirm: recovery.confirmPhrase(S.wrongId) }));
    assert.equal(exitCode, 0, JSON.stringify(output.refusals));
    assert.deepEqual([output.applied, output.auditEntriesWritten, output.adminRoleObservationCleared], [true, 1, false]);
    assert.ok(output.sessionsEnded >= 1);
    const u = await userOf("wrong");
    assert.deepEqual([u.account.status, u.account.role, u.account.apiKeys, u.account.version, u.status], ["pending", null, false, S.version + 1, status0]);
    assert.equal(await app.db.collection("sessions").countDocuments({ userId: u._id }), 0);
    assert.equal(await epoch(), e0 + 1, "liveAccountEpoch incremented once (live streams re-check)");
    const [entry] = await app.db.collection("accountAudit").find({ action: recovery.ACTION }).toArray();
    assert.ok(entry.targetUserId.equals(u._id));
    assert.deepEqual([entry.actorUserId, entry.actorName, entry.reason, entry.source], [null, "Synthetic Operator", REASON, "operator_script"]);
    assert.deepEqual(entry.changes, [{ field: "status", from: "active", to: "pending" }, { field: "role", from: "SUPER_ADMIN", to: null }, { field: "apiKeys", from: true, to: false }, { field: "sessions", from: output.sessionsEnded, to: 0 }]);
    assert.equal(JSON.stringify(await app.db.collection("users").find({ _id: { $ne: u._id } }).toArray()), others, "no other user touched");
    assert.equal(JSON.stringify(await app.db.collection("workspaceMembers").find({}).toArray()), members, "memberships untouched");
    assert.equal(JSON.stringify(await app.db.collection("apiTokens").find({}).toArray()), tokens, "keys untouched");
  });

  test("rerun is idempotent: already removed, nothing written", async () => {
    const before = await snapshot();
    for (const over of [{}, { apply: true, expectedVersion: S.version, confirm: recovery.confirmPhrase(S.wrongId) }]) {
      const { exitCode, output } = await recovery.run(app.ctx, args(over));
      assert.deepEqual([exitCode, output.alreadyRemoved, output.applied], [0, true, false]);
    }
    assert.equal(await snapshot(), before);
  });

  test("after: old session refused; a new sign-in WITH JARC.Admin has no Account Management powers and can't re-claim", async () => {
    assert.equal((await moved(S.wrong).request("GET", "/api/v1/auth/session")).status, 401, "existing session ended");
    assert.equal((await S.wrong.request("GET", "/api/v1/accounts")).status, 401);
    const again = await signIn(P.wrong);
    assert.equal(again.r.status, 201, "still an employee (staged, beta access): sign-in works");
    assert.deepEqual([again.r.body.account.status, again.r.body.account.role, again.r.body.accountManagement.canManage, again.r.body.accountManagement.canClaimSuperAdmin], ["pending", null, false, false]);
    for (const [method, path, body] of [["GET", "/accounts"], ["POST", `/accounts/${(await userOf("other"))._id}/block`, { expectedVersion: 1, confirm: "BLOCK" }], ["POST", "/accounts/bootstrap", CLAIM]]) {
      assert.equal((await again.c.request(method, `/api/v1${path}`, body)).status, 403, `${method} ${path}`);
    }
    assert.equal(await app.db.collection("users").countDocuments({ "account.role": "SUPER_ADMIN" }), 0);
    // Still JARC.Admin at this sign-in: P3 still refuses on that basis (what Entra says), not on a stored Super Admin.
    const p = await p3(moved(S.owner), "wrong", "suspend");
    assert.deepEqual([p.status, code(p), p.body.error.details?.basis], [409, "TARGET_JARC_ADMIN", "role"]);
    S.wrongAgain = again.c;
    await assertBlkOut("after apply");
  });

  test("the right person claims; keys are revoked separately; once JARC.Admin is gone in Entra, P3 Suspend works; the bystander stays blocked", async () => {
    const claimed = await moved(S.right).request("POST", "/api/v1/accounts/bootstrap", CLAIM);
    assert.equal(claimed.status, 200, claimed.text);
    assert.equal(claimed.body.account.role, "SUPER_ADMIN");
    const w = await row(S.right, "Synthetic Wrong");
    assert.deepEqual([w.status, w.role, w.apiKeys], ["pending", null, false], "the wrong person waits in the review queue");
    const history = (await S.right.request("GET", `/api/v1/accounts/${w.id}`)).body.history;
    assert.ok(history.some((h) => h.action === recovery.ACTION && h.actorName === "Synthetic Operator"), "visible in the account history");
    // Keys: still working until revoked (separate step), then refused.
    assert.equal((await external(S.keys.wrong)).status, 200, "the script doesn't revoke keys");
    ok(await moved(S.owner).request("POST", `/api/v1/me/api-tokens/${S.keyIds.wrong}/revoke`), "API admin revokes");
    const k = await external(S.keys.wrong);
    assert.deepEqual([k.status, code(k)], [401, "TOKEN_REVOKED"]);
    // The owner removed JARC.Admin in Entra. The session opened WITH the role still counts as "role" until it ends: End sessions
    // (P4-0 O5) ends it; their next sign-in carries no role, so the observation clears.
    const ended = await moved(S.owner).request("POST", `${BASE}/all/records/${idOf("wrong")}/end-sessions`, { reason: REASON });
    assert.equal(ended.status, 200, ended.text);
    assert.equal((await moved(S.wrongAgain).request("GET", "/api/v1/auth/session")).status, 401);
    const noRole = await signIn(P.wrong, { claims: { roles: [] } });
    ok(noRole.r, "sign-in without JARC.Admin");
    const sus = await p3(moved(S.owner), "wrong", "suspend");
    assert.equal(sus.status, 200, sus.text);
    assert.equal((await userOf("wrong")).status, "suspended");
    assert.equal((await noRole.c.request("GET", "/api/v1/auth/session")).status, 401, "suspended: session refused");
    await assertBlkOut("end");
    assert.equal((await moved(S.blk).request("GET", "/api/v1/auth/session")).status, 401);
  });
});

describe("--entra-admin-role-removed: the operator's attestation clears the JARC.Admin observation (in-memory)", () => {
  test("held observation cleared in the same transaction; P3 basis becomes not_seen; audited", async () => {
    const fake = new FakeMongoClient();
    const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake, monitor: null });
    await connection.connect();
    await ensureDatabase(connection.db);
    const db = connection.db, id = new ObjectId(), at = new Date(Date.now() - 60000);
    await db.collection("users").insertOne({ _id: id, source: "entra", tenantId: "0a0a0a0a-0000-4000-8000-000000000001", entraObjectId: "0b0b0b0b-0000-4000-8000-000000000002", displayName: "Synthetic Claimer", status: "active", adminRoleSeenAt: at, account: { status: "active", role: "SUPER_ADMIN", version: 3, apiKeys: false } });
    const ctx = { db, withTransaction: (fn) => connection.withTransaction(fn) };
    const base = { user: id.toHexString(), expectRole: "SUPER_ADMIN", operator: "Synthetic Operator", reason: REASON, accountManagement: "enforced", configuredIdentity: null, entraAdminRoleRemoved: true };
    assert.equal(jarcAdminStatus({ user: await db.collection("users").findOne({ _id: id }) }), "super_admin");
    const { exitCode, output } = await recovery.run(ctx, { ...base, apply: true, expectedVersion: 3, confirm: recovery.confirmPhrase(id.toHexString()) });
    assert.equal(exitCode, 0, JSON.stringify(output.refusals));
    assert.equal(output.adminRoleObservationCleared, true);
    const u = await db.collection("users").findOne({ _id: id });
    assert.ok(u.adminRoleClearedAt > u.adminRoleSeenAt);
    assert.equal(jarcAdminStatus({ user: u }), "not_seen");
    const [entry] = await db.collection("accountAudit").find({ action: recovery.ACTION }).toArray();
    assert.deepEqual(entry.changes.at(-1), { field: "adminRoleObservation", from: "held", to: "cleared_by_operator" });
    assert.deepEqual(entry.changes.find((c) => c.field === "apiKeys"), { field: "apiKeys", from: false, to: false });
    await connection.close();
  });
});
