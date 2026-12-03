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
  // The server's variables as `railway run` would inject them (synthetic): staged, identity = the right person.
  const serverEnv = (over = {}) => {
    const env = { NODE_ENV: "production", DATA_STORE: "mongodb", MONGODB_URI: "mongodb://fake.invalid", MONGODB_DB_NAME: "jarc_database", AUTH_MODE: "entra", ENTRA_TENANT_ID: issuer.config.tenantId, ENTRA_SPA_CLIENT_ID: "22222222-2222-2222-2222-222222222222", ENTRA_REDIRECT_URI: "https://jarc.example.invalid/", ACCOUNT_MANAGEMENT: "staged", JARC_SUPER_ADMIN_TENANT_ID: issuer.config.tenantId, JARC_SUPER_ADMIN_OBJECT_ID: P.right.oid, ...over };
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
    return env;
  };
  const wrongIdentity = () => ({ tenantId: issuer.config.tenantId.toLowerCase(), objectId: P.wrong.oid.toLowerCase() });
  const rec = (over = {}, envOver = {}) => recovery.run(app.ctx, args(over), undefined, serverEnv(envOver));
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
      [{ expectRole: "ADMIN" }, "EXPECTED_ROLE_MUST_BE_SUPER_ADMIN"],
      [{ configuredIdentity: wrongIdentity() }, "CONFIGURED_IDENTITY_IS_TARGET", { JARC_SUPER_ADMIN_OBJECT_ID: P.wrong.oid }],
      [{ apply: true, expectedVersion: wrongVersion - 1, confirm: recovery.confirmPhrase(S.wrongId) }, "VERSION_MISMATCH"],
      [{ apply: true, expectedVersion: wrongVersion, confirm: "yes" }, "CONFIRMATION_MISMATCH"],
      [{ apply: true, user: blkId, expectedVersion: (await userOf("blk")).account.version, confirm: recovery.confirmPhrase(blkId) }, "TARGET_NOT_ACTIVE_SUPER_ADMIN"]
    ];
    for (const [over, expected, envOver] of cases) {
      const { exitCode, output } = await rec(over, envOver);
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
    // --db / connection: bound to the checked environment's configuration; a throwaway test database only with --local on loopback
    // (exit 1, refused before any connection: the ports below have nothing listening).
    const cli = ["--user", S.wrongId, "--expect-role", "SUPER_ADMIN", "--operator", "Op", "--reason", "R", "--account-management", "staged", "--configured-identity", `${issuer.config.tenantId}:${P.right.oid}`, "--uri-env", "X"];
    const cfg = (uri) => ({ ...serverEnv(), MONGODB_URI: uri, X: uri });
    // The configuration preflight's refusals follow the connection's (main runs both before connecting).
    for (const [db, env, expected] of [
      ["other_app", cfg("mongodb://127.0.0.1:1/?directConnection=true"), ["DATABASE_DIFFERS_FROM_CONFIG"]],
      ["jarc_migration_test_tabc", cfg("mongodb://127.0.0.1:1/?directConnection=true"), ["DATABASE_DIFFERS_FROM_CONFIG"]],
      ["jarc_migration_test_t0123456789ab", cfg("mongodb://127.0.0.1:1/?directConnection=true"), ["DATABASE_DIFFERS_FROM_CONFIG"]], // throwaway: --local only
      ["other_app", cfg("mongodb://127.0.0.1:1"), ["DATABASE_DIFFERS_FROM_CONFIG", "REMOTE_CONFIRM_MISMATCH"]], // no directConnection: not loopback
      ["jarc_migration_test_t0123456789ab", cfg("mongodb://db.example.invalid:1"), ["DATABASE_DIFFERS_FROM_CONFIG", "REMOTE_CONFIRM_MISMATCH"]],
      ["JARC_DATABASE", cfg("mongodb://db.example.invalid:1"), ["DATABASE_DIFFERS_FROM_CONFIG", "REMOTE_CONFIRM_MISMATCH"]],
      ["jarc_database", { X: "mongodb://127.0.0.1:1" }, ["DATA_STORE_NOT_MONGODB", "AUTH_MODE_NOT_ENTRA", "ACCOUNT_MANAGEMENT_FLAG_DISAGREES", "CONFIGURED_IDENTITY_FLAG_DISAGREES", "ACCOUNT_MANAGEMENT_NOT_STAGED"]], // no server configuration here
      ["jarc_database", { ...serverEnv(), DATA_STORE: "memory", X: "mongodb://127.0.0.1:1" }, ["CONNECTION_NOT_CONFIGURED", "CONFIGURATION_INVALID", "ACCOUNT_MANAGEMENT_NOT_STAGED"]] // entra + memory: doesn't load
    ]) {
      lines.length = 0;
      assert.equal(await recovery.main([...cli, "--db", db, "--remote-confirm", db], (s) => lines.push(s), env), 1, db);
      const out = JSON.parse(lines[0]);
      assert.deepEqual([out.refusals, out.applied, out.targetFound], [expected, false, undefined], db);
      assert.ok(!lines[0].includes("mongodb://"), "the connection string is never printed");
    }
    assert.equal(await snapshot(), before, "nothing changed");
  });

  test("ACTIVE_KEYS_REMAIN: refused (dry run and apply, no override) while the target owns an active key; nothing written", async () => {
    const before = await snapshot();
    for (const over of [{}, { apply: true, expectedVersion: (await userOf("wrong")).account.version, confirm: recovery.confirmPhrase(S.wrongId) }]) {
      const { exitCode, output } = await rec(over);
      assert.equal(exitCode, 1);
      assert.deepEqual(output.refusals, ["ACTIVE_KEYS_REMAIN"]);
      assert.equal(output.activeKeysOwned, 1);
      assert.match(output.nextStep, /API administrator revoke them/);
    }
    assert.equal(await snapshot(), before);
    // The runbook: an API administrator revokes the target's keys first.
    ok(await moved(S.owner).request("POST", `/api/v1/me/api-tokens/${S.keyIds.wrong}/revoke`), "API admin revokes");
    const k = await external(S.keys.wrong);
    assert.deepEqual([k.status, code(k)], [401, "TOKEN_REVOKED"]);
  });

  test("configuration preflight: the environment, parsed by the app's own loader, decides; staged only; flags must agree; a failed preflight reads nothing", async () => {
    const before = await snapshot();
    const cases = [
      [{}, { ACCOUNT_MANAGEMENT: "enforced", NODE_ENV: "test" }, ["ACCOUNT_MANAGEMENT_FLAG_DISAGREES", "ACCOUNT_MANAGEMENT_NOT_STAGED"]],
      [{ accountManagement: "enforced" }, { ACCOUNT_MANAGEMENT: "enforced", NODE_ENV: "test" }, ["ACCOUNT_MANAGEMENT_NOT_STAGED"]],
      [{ accountManagement: "enforced" }, {}, ["ACCOUNT_MANAGEMENT_FLAG_DISAGREES", "ACCOUNT_MANAGEMENT_NOT_STAGED"]],
      [{ accountManagement: "off" }, { ACCOUNT_MANAGEMENT: undefined }, ["ACCOUNT_MANAGEMENT_NOT_STAGED"]],
      [{}, { ACCOUNT_MANAGEMENT: undefined }, ["ACCOUNT_MANAGEMENT_FLAG_DISAGREES", "ACCOUNT_MANAGEMENT_NOT_STAGED"]],
      [{}, { ACCOUNT_MANAGEMENT: "enforced" }, ["CONFIGURATION_INVALID", "ACCOUNT_MANAGEMENT_NOT_STAGED"]], // production refuses enforced
      [{}, { ACCOUNT_MANAGEMENT: "on" }, ["CONFIGURATION_INVALID", "ACCOUNT_MANAGEMENT_NOT_STAGED"]],
      [{}, { JARC_SUPER_ADMIN_OBJECT_ID: undefined }, ["CONFIGURATION_INVALID", "ACCOUNT_MANAGEMENT_NOT_STAGED"]], // half an identity
      [{}, { JARC_SUPER_ADMIN_TENANT_ID: "0f0f0f0f-0000-4000-8000-0000000000ff" }, ["CONFIGURATION_INVALID", "ACCOUNT_MANAGEMENT_NOT_STAGED"]], // cross-tenant
      [{}, { ENTRA_TENANT_ID: undefined }, ["CONFIGURATION_INVALID", "ACCOUNT_MANAGEMENT_NOT_STAGED"]],
      [{}, { JARC_SUPER_ADMIN_TENANT_ID: undefined, JARC_SUPER_ADMIN_OBJECT_ID: undefined }, ["CONFIGURED_IDENTITY_FLAG_DISAGREES"]],
      [{ configuredIdentity: null }, {}, ["CONFIGURED_IDENTITY_FLAG_DISAGREES"]],
      [{ configuredIdentity: wrongIdentity() }, {}, ["CONFIGURED_IDENTITY_FLAG_DISAGREES"]], // the operator's statement no longer decides
      [{}, { JARC_SUPER_ADMIN_OBJECT_ID: P.wrong.oid }, ["CONFIGURED_IDENTITY_FLAG_DISAGREES"]] // vars point at the target, flag says otherwise
    ];
    for (const [over, envOver, expected] of cases) {
      const { exitCode, output } = await rec(over, envOver);
      assert.equal(exitCode, 1, JSON.stringify(envOver));
      assert.deepEqual(output.refusals, expected, JSON.stringify([over, envOver]));
      assert.equal(output.targetFound, undefined, "nothing read from the database");
      assert.ok(Object.values(output.preflight).every((v) => typeof v === "boolean"), "booleans only");
    }
    // Upper-case identity in the environment and the flag: same validation and normalisation as the app (accepted).
    const upper = await rec({ configuredIdentity: { tenantId: issuer.config.tenantId.toUpperCase(), objectId: P.right.oid.toUpperCase() } }, { JARC_SUPER_ADMIN_OBJECT_ID: P.right.oid.toUpperCase() });
    assert.deepEqual([upper.exitCode, upper.output.refusals], [0, []]);
    assert.deepEqual(upper.output.preflight, { configurationValid: true, authModeEntra: true, accountManagementStaged: true, superAdminIdentityConfigured: true, accountManagementFlagMatches: true, configuredIdentityFlagMatches: true });
    // The loader's message is never printed (it could echo a value).
    assert.ok(!JSON.stringify((await rec({}, { ENTRA_TENANT_ID: "not-a-guid-secretish" })).output).includes("secretish"));
    assert.equal(await snapshot(), before, "nothing changed");
  });

  test("dry run (default): eligible, reports counts / booleans only, changes nothing", async () => {
    const before = await snapshot();
    const { exitCode, output } = await rec();
    assert.equal(exitCode, 0);
    assert.equal(output.targetTenantMatchesEntra, true);
    assert.deepEqual([output.dryRun, output.eligible, output.applied, output.targetIsActiveSuperAdmin, output.apiKeysGrant, output.adminRoleRecordedAsHeld, output.configuredIdentityIsTarget, output.configuredIdentityHasUser, output.otherUsableSuperAdmins, output.activeKeysOwned], [true, true, false, true, true, true, false, true, 0, 0]);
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
    const { exitCode, output } = await rec({ apply: true, expectedVersion: S.version, confirm: recovery.confirmPhrase(S.wrongId) });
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
      const { exitCode, output } = await rec(over);
      assert.deepEqual([exitCode, output.alreadyRemoved, output.applied], [0, true, false]);
    }
    // L4: already removed, but the identity variables (environment and flag, tenant in another case) now point at the target: refused.
    const wrongUpper = { tenantId: issuer.config.tenantId.toUpperCase(), objectId: P.wrong.oid };
    for (const over of [{}, { apply: true, expectedVersion: S.version, confirm: recovery.confirmPhrase(S.wrongId) }]) {
      const { exitCode, output } = await rec({ ...over, configuredIdentity: wrongUpper }, { JARC_SUPER_ADMIN_TENANT_ID: issuer.config.tenantId.toUpperCase(), JARC_SUPER_ADMIN_OBJECT_ID: P.wrong.oid.toUpperCase() });
      assert.deepEqual([exitCode, output.alreadyRemoved, output.refusals], [1, true, ["CONFIGURED_IDENTITY_IS_TARGET"]]);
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
    // Keys: revoked before the script (runbook), still refused.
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

describe("--entra-admin-role-removed and the target's tenant (in-memory)", () => {
  const TENANT = "0a0a0a0a-0000-4000-8000-000000000001";
  const ENV = { NODE_ENV: "production", DATA_STORE: "mongodb", MONGODB_URI: "mongodb://fake.invalid", MONGODB_DB_NAME: "jarc_database", AUTH_MODE: "entra", ENTRA_TENANT_ID: TENANT, ENTRA_SPA_CLIENT_ID: "22222222-2222-2222-2222-222222222222", ENTRA_REDIRECT_URI: "https://jarc.example.invalid/", ACCOUNT_MANAGEMENT: "staged" };
  const world = async () => {
    const fake = new FakeMongoClient();
    const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake, monitor: null });
    await connection.connect();
    await ensureDatabase(connection.db);
    return { connection, db: connection.db, ctx: { db: connection.db, withTransaction: (fn) => connection.withTransaction(fn) } };
  };
  const base = (id) => ({ user: id.toHexString(), expectRole: "SUPER_ADMIN", operator: "Synthetic Operator", reason: REASON, accountManagement: "staged", configuredIdentity: null, entraAdminRoleRemoved: true });

  test("a stored Super Admin of ANOTHER tenant than ENTRA_TENANT_ID is refused (TARGET_TENANT_MISMATCH), nothing written", async () => {
    const { connection, db, ctx } = await world();
    const id = new ObjectId();
    await db.collection("users").insertOne({ _id: id, source: "entra", tenantId: "0e0e0e0e-0000-4000-8000-0000000000ee", entraObjectId: "0b0b0b0b-0000-4000-8000-000000000003", displayName: "Synthetic Foreign", status: "active", account: { status: "active", role: "SUPER_ADMIN", version: 2 } });
    for (const extra of [{}, { apply: true, expectedVersion: 2, confirm: recovery.confirmPhrase(id.toHexString()) }]) {
      const { exitCode, output } = await recovery.run(ctx, { ...base(id), ...extra }, undefined, ENV);
      assert.equal(exitCode, 1);
      assert.deepEqual(output.refusals, ["TARGET_TENANT_MISMATCH"]);
      assert.equal(output.targetTenantMatchesEntra, false);
    }
    assert.equal((await db.collection("users").findOne({ _id: id })).account.role, "SUPER_ADMIN");
    assert.equal(await db.collection("accountAudit").countDocuments({}), 0);
    await connection.close();
  });

  test("held observation cleared in the same transaction; P3 basis becomes not_seen; audited", async () => {
    const { connection, db, ctx } = await world();
    const id = new ObjectId(), at = new Date(Date.now() - 60000);
    await db.collection("users").insertOne({ _id: id, source: "entra", tenantId: TENANT, entraObjectId: "0b0b0b0b-0000-4000-8000-000000000002", displayName: "Synthetic Claimer", status: "active", adminRoleSeenAt: at, account: { status: "active", role: "SUPER_ADMIN", version: 3, apiKeys: false } });
    assert.equal(jarcAdminStatus({ user: await db.collection("users").findOne({ _id: id }) }), "super_admin");
    const { exitCode, output } = await recovery.run(ctx, { ...base(id), apply: true, expectedVersion: 3, confirm: recovery.confirmPhrase(id.toHexString()) }, undefined, ENV);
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

describe("connection binding: the database changed is the one the checked environment configures (no connection is made)", () => {
  const TENANT = "0a0a0a0a-0000-4000-8000-000000000001";
  const REMOTE = "mongodb+srv://synthetic:secretish@cluster0.example.invalid/?retryWrites=true";
  const ENV = { NODE_ENV: "production", DATA_STORE: "mongodb", MONGODB_URI: REMOTE, MONGODB_DB_NAME: "jarc_database", AUTH_MODE: "entra", ENTRA_TENANT_ID: TENANT, ENTRA_SPA_CLIENT_ID: "22222222-2222-2222-2222-222222222222", ENTRA_REDIRECT_URI: "https://jarc.example.invalid/", ACCOUNT_MANAGEMENT: "staged" };
  const THROWAWAY = "jarc_migration_test_t0123456789ab";
  const BYPASS = ["mongodb+srv://u:p@cluster.mongodb.net/?appName=x@localhost", "mongodb://u:p@db.example.invalid/?authSource=admin@localhost", "mongodb+srv://localhost/", "mongodb://localhost,db.example.invalid/", "mongodb://127.0.0.1.example.invalid/", "not a connection string"];
  // Loopback = exactly one loopback host AND directConnection=true (driver topology Single: no member discovery).
  const REAL_LOCAL = "mongodb://synthetic:pw@127.0.0.1:27027/?authSource=admin&replicaSet=jarcmigtest&directConnection=true"; // the local test instance's shape
  const LOOPBACK = ["mongodb://u:p@[::1]:27027/?directConnection=true", "mongodb://[::1]/?directConnection=true", "mongodb://u:p@127.0.0.1:27027/?directConnection=true", "mongodb://LOCALHOST:27027/?authSource=admin&directConnection=true", REAL_LOCAL];
  const a = (over = {}) => ({ local: false, uriEnv: "MONGODB_URI", db: "jarc_database", remoteConfirm: "jarc_database", apply: false, ...over });
  const target = (over, envOver = {}, localUri) => recovery.connectionTarget(a(over), { ...ENV, ...envOver }, localUri);
  const booleansOnly = (c) => assert.ok(Object.values(c).every((v) => typeof v === "boolean"), "booleans only");
  const cli = ["--user", "0123456789abcdef01234567", "--expect-role", "SUPER_ADMIN", "--operator", "Op", "--reason", "R", "--account-management", "staged", "--configured-identity", "none"];

  test("accepted: the configured MONGODB_URI / MONGODB_DB_NAME with --remote-confirm of that name (the runbook's command)", () => {
    const t = target();
    assert.deepEqual(t.refusals, []);
    assert.equal(t.uri, REMOTE);
    assert.deepEqual(t.connection, { local: false, mongodbConfigured: true, connectionMatchesConfig: true, databaseMatchesConfig: true, loopback: false, remoteConfirmed: true });
  });

  test("mismatched environment and database: refused", () => {
    for (const [over, envOver, expected] of [
      [{ uriEnv: "OTHER_URI" }, { OTHER_URI: "mongodb+srv://synthetic:secretish@other.example.invalid/" }, ["CONNECTION_DIFFERS_FROM_CONFIG"]], // checks one, writes another
      [{ uriEnv: "OTHER_URI" }, { OTHER_URI: "mongodb://127.0.0.1:27027/" }, ["CONNECTION_DIFFERS_FROM_CONFIG"]],
      [{ uriEnv: "UNSET_URI" }, {}, ["CONNECTION_DIFFERS_FROM_CONFIG"]],
      [{ db: "jarc_other", remoteConfirm: "jarc_other" }, {}, ["DATABASE_DIFFERS_FROM_CONFIG", "REMOTE_CONFIRM_MISMATCH"]],
      [{ db: THROWAWAY, remoteConfirm: THROWAWAY }, {}, ["DATABASE_DIFFERS_FROM_CONFIG", "REMOTE_CONFIRM_MISMATCH"]], // throwaway: --local only
      [{ db: THROWAWAY }, { MONGODB_URI: "mongodb://127.0.0.1:27027/?directConnection=true" }, ["DATABASE_DIFFERS_FROM_CONFIG"]], // even on loopback
      [{ remoteConfirm: null }, {}, ["REMOTE_CONFIRM_MISMATCH"]],
      [{ remoteConfirm: "JARC_DATABASE" }, {}, ["REMOTE_CONFIRM_MISMATCH"]],
      [{}, { DATA_STORE: "memory" }, ["CONNECTION_NOT_CONFIGURED"]], // entra needs mongodb: the configuration doesn't load
      [{}, { DATA_STORE: "memory", NODE_ENV: "test", AUTH_MODE: undefined, ACCOUNT_MANAGEMENT: undefined }, ["DATA_STORE_NOT_MONGODB"]],
      [{}, { DATA_STORE: undefined, NODE_ENV: "test", AUTH_MODE: undefined, ACCOUNT_MANAGEMENT: undefined }, ["DATA_STORE_NOT_MONGODB"]],
      [{}, { DATA_STORE: "postgres" }, ["CONNECTION_NOT_CONFIGURED"]],
      [{}, { MONGODB_URI: undefined }, ["CONNECTION_NOT_CONFIGURED"]],
      [{}, { MONGODB_DB_NAME: "other_db" }, ["CONNECTION_NOT_CONFIGURED"]]
    ]) {
      const env = { ...envOver };
      const t = recovery.connectionTarget(a(over), Object.fromEntries(Object.entries({ ...ENV, ...env }).filter(([, v]) => v !== undefined)));
      assert.deepEqual(t.refusals, expected, JSON.stringify([over, envOver]));
      assert.equal(t.uri, null);
      booleansOnly(t.connection);
    }
    // Loopback configured: no --remote-confirm needed (but still bound to the configuration).
    assert.deepEqual(target({ remoteConfirm: null }, { MONGODB_URI: "mongodb://127.0.0.1:27027/?directConnection=true" }).refusals, []);
    assert.deepEqual(target({ remoteConfirm: null }, { MONGODB_URI: "mongodb://127.0.0.1:27027/" }).refusals, ["REMOTE_CONFIRM_MISMATCH"], "no directConnection: confirm");
  });

  test("bypass strings are not loopback: remote confirmation still required, and never accepted for --local", () => {
    for (const uri of BYPASS) {
      const remote = target({ remoteConfirm: null }, { MONGODB_URI: uri });
      assert.ok(remote.refusals.includes("REMOTE_CONFIRM_MISMATCH") || remote.refusals.includes("CONNECTION_NOT_CONFIGURED") || remote.refusals.includes("CONNECTION_STRING_UNREADABLE"), `${uri}: ${remote.refusals}`);
      assert.equal(remote.connection.loopback, false, uri);
      const local = target({ local: true, uriEnv: null, db: THROWAWAY, remoteConfirm: null }, {}, () => uri);
      assert.deepEqual([local.refusals, local.uri, local.connection.loopback], [["LOCAL_NOT_LOOPBACK"], null, false], uri);
    }
  });

  test("--local: [::1], 127.0.0.1 and localhost accepted with a throwaway database only; never jarc_database, never without a local instance", () => {
    for (const uri of LOOPBACK) {
      const t = target({ local: true, uriEnv: null, db: THROWAWAY, remoteConfirm: null }, {}, () => uri);
      assert.deepEqual([t.refusals, t.uri, t.connection.loopback], [[], uri, true], uri);
    }
    assert.deepEqual(target({ local: true, uriEnv: null, db: "jarc_database" }, {}, () => LOOPBACK[0]).refusals, ["LOCAL_DATABASE_NOT_THROWAWAY"]);
    assert.deepEqual(target({ local: true, uriEnv: null, db: "jarc_migration_test_tabc" }, {}, () => LOOPBACK[0]).refusals, ["LOCAL_DATABASE_NOT_THROWAWAY"]);
    assert.deepEqual(target({ local: true, uriEnv: null, db: THROWAWAY }, {}, () => null).refusals, ["CONNECTION_NOT_CONFIGURED"]);
  });

  test("main: every refusal exits 1 before any connection (nothing read or written) and prints booleans and codes only", async () => {
    const cases = [
      [[...cli, "--uri-env", "OTHER_URI", "--db", "jarc_database", "--remote-confirm", "jarc_database"], { ...ENV, OTHER_URI: "mongodb://127.0.0.1:1/" }, ["CONNECTION_DIFFERS_FROM_CONFIG"]],
      [[...cli, "--uri-env", "MONGODB_URI", "--db", "jarc_other", "--remote-confirm", "jarc_database"], ENV, ["DATABASE_DIFFERS_FROM_CONFIG"]],
      [[...cli, "--uri-env", "MONGODB_URI", "--db", "jarc_database"], ENV, ["REMOTE_CONFIRM_MISMATCH"]],
      [[...cli, "--uri-env", "MONGODB_URI", "--db", "jarc_database", "--remote-confirm", "jarc_database"], { ...ENV, DATA_STORE: "memory" }, ["CONNECTION_NOT_CONFIGURED", "CONFIGURATION_INVALID", "ACCOUNT_MANAGEMENT_NOT_STAGED"]],
      [[...cli, "--uri-env", "MONGODB_URI", "--db", "jarc_database", "--remote-confirm", "jarc_database"], { NODE_ENV: "test", DATA_STORE: "memory", MONGODB_URI: REMOTE }, ["DATA_STORE_NOT_MONGODB", "AUTH_MODE_NOT_ENTRA", "ACCOUNT_MANAGEMENT_FLAG_DISAGREES", "ACCOUNT_MANAGEMENT_NOT_STAGED"]],
      ...BYPASS.map((uri) => [[...cli, "--local", "--db", THROWAWAY, "--apply", "--expected-version", "1", "--confirm", "x"], ENV, ["LOCAL_NOT_LOOPBACK"], () => uri]),
      [[...cli, "--local", "--db", "jarc_database"], ENV, ["LOCAL_DATABASE_NOT_THROWAWAY"], () => "mongodb://[::1]:1/?directConnection=true"]
    ];
    for (const [argv, env, expected, localUri] of cases) {
      const lines = [];
      assert.equal(await recovery.main(argv, (s) => lines.push(s), env, localUri), 1, JSON.stringify(argv));
      const out = JSON.parse(lines[0]);
      assert.deepEqual([out.refusals, out.applied, out.targetFound], [expected, false, undefined], JSON.stringify(argv));
      booleansOnly(out.connection);
      assert.ok(!/mongodb:|mongodb\+srv|secretish|example\.invalid|localhost|::1/.test(lines.join("\n")), "the connection string is never printed");
    }
  });

  test("shared helper (record-links-collection.js): the driver's parser decides loopback; its --remote-confirm rule and --local follow", () => {
    const rl = require("../scripts/record-links-collection");
    for (const uri of BYPASS) {
      assert.equal(rl.isLoopback(uri), false, uri);
      assert.throws(() => rl.connectionString({ uriEnv: "X", db: "d", remoteConfirm: null }, { X: uri }), /not a local database|can't be read/, uri);
      assert.throws(() => rl.connectionString({ local: true, db: "d", remoteConfirm: null }, {}, () => uri), /must point at this machine|can't be read/, uri);
    }
    for (const uri of LOOPBACK) {
      assert.equal(rl.isLoopback(uri), true, uri);
      assert.equal(rl.connectionString({ uriEnv: "X", db: "d", remoteConfirm: null }, { X: uri }), uri);
      assert.equal(rl.connectionString({ local: true, db: "d" }, {}, () => uri), uri);
    }
    assert.equal(rl.connectionString({ uriEnv: "X", db: "d", remoteConfirm: "d" }, { X: BYPASS[0] }), BYPASS[0], "remote with confirmation");
  });

  // LOW-A: loopback hosts whose OPTIONS can still send the driver elsewhere (or an impossible port) are not local.
  // Each with directConnection=true, so the option (or port) alone is what makes it not local.
  const OPTION_BYPASS = [
    "mongodb://127.0.0.1:27027/?proxyHost=proxy.example.invalid&directConnection=true", "mongodb://localhost/?PROXYHOST=proxy.example.invalid&proxyPort=1080&directConnection=true",
    "mongodb://localhost/?proxyPort=1080&directConnection=true", "mongodb://localhost/?proxyUsername=a&directConnection=true", "mongodb://localhost/?ProxyPassword=b&directConnection=true",
    "mongodb://localhost/?loadBalanced=true&directConnection=true", "mongodb://[::1]/?LOADBALANCED=TRUE&directConnection=true",
    "mongodb://localhost/?replicaSet=rs&directConnection=true&directConnection=false", "mongodb://localhost/?REPLICASET=rs&DIRECTCONNECTION=TRUE", // driver: only "true"
    "mongodb://localhost:0/?directConnection=true", "mongodb://localhost:65536/?directConnection=true", "mongodb://127.0.0.1:99999/?directConnection=true"
  ];
  const OPTION_LOCAL = [REAL_LOCAL, "mongodb://localhost/?REPLICASET=rs&DirectConnection=true", "mongodb://localhost:65535/?loadBalanced=false&directConnection=true", "mongodb://[::1]:1/?directConnection=true"];

  test("INFO-a: --local needs exactly ONE loopback host with directConnection=true; the real local test string is accepted", async () => {
    const rl = require("../scripts/record-links-collection");
    const refused = ["mongodb://localhost/", "mongodb://localhost/?directConnection=false", "mongodb://localhost,127.0.0.1/", "mongodb://localhost,127.0.0.1/?directConnection=true",
      "mongodb://localhost:27027/?replicaSet=rs", "mongodb://u:p@127.0.0.1:27027/?authSource=admin&replicaSet=jarcmigtest", "mongodb://localhost/?directConnection=TRUE", "mongodb://localhost/?directConnection="];
    for (const uri of refused) {
      assert.equal(rl.isLoopback(uri), false, uri);
      assert.deepEqual(target({ local: true, uriEnv: null, db: THROWAWAY, remoteConfirm: null }, {}, () => uri).refusals, ["LOCAL_NOT_LOOPBACK"], uri);
      assert.throws(() => rl.connectionString({ local: true, db: "d" }, {}, () => uri), /must point at this machine/, uri);
      assert.throws(() => rl.connectionString({ uriEnv: "X", db: "d", remoteConfirm: null }, { X: uri }), /not a local database/, uri);
      const lines = [];
      assert.equal(await recovery.main([...cli, "--local", "--db", THROWAWAY], (s) => lines.push(s), ENV, () => uri), 1, uri);
      assert.deepEqual(JSON.parse(lines[0]).refusals, ["LOCAL_NOT_LOOPBACK"], uri);
    }
    const ok = target({ local: true, uriEnv: null, db: THROWAWAY, remoteConfirm: null }, {}, () => REAL_LOCAL);
    assert.deepEqual([ok.refusals, ok.uri, ok.connection.loopback], [[], REAL_LOCAL, true]);
    assert.equal(rl.connectionString({ local: true, db: "d" }, {}, () => REAL_LOCAL), REAL_LOCAL);
    assert.equal(rl.connectionString({ uriEnv: "X", db: "d", remoteConfirm: null }, { X: REAL_LOCAL }), REAL_LOCAL, "record-links callers: no --remote-confirm needed");
    assert.deepEqual(rl.connectionHosts(REAL_LOCAL), { readable: true, srv: false, hosts: ["127.0.0.1:27027"], proxied: false, loadBalanced: false, directConnection: true, loopback: true });
  });

  test("driver evidence (installed mongodb, no connection): directConnection=true → one host, topology Single, members a primary reports are NOT added", () => {
    const { MongoClient, ObjectId: Oid } = require("mongodb");
    const lib = require("path").dirname(require.resolve("mongodb"));
    const { Topology } = require(require("path").join(lib, "sdam", "topology"));
    const { ServerDescription } = require(require("path").join(lib, "sdam", "server_description"));
    const hello = { ok: 1, isWritablePrimary: true, setName: "jarcmigtest", hosts: ["127.0.0.1:27027", "member.example.invalid:27017"], minWireVersion: 0, maxWireVersion: 25, setVersion: 1, electionId: new Oid() };
    const describe = (uri) => {
      const client = new MongoClient(uri); // parses the options; connect() is never called
      const topology = new Topology(client, client.options.hosts, client.options); // not connected
      const after = topology.description.update(new ServerDescription("127.0.0.1:27027", hello));
      return { direct: client.options.directConnection, hosts: client.options.hosts.length, type: topology.description.type, afterType: after.type, afterServers: [...after.servers.keys()] };
    };
    assert.deepEqual(describe(REAL_LOCAL), { direct: true, hosts: 1, type: "Single", afterType: "Single", afterServers: ["127.0.0.1:27027"] });
    // Control: the same string WITHOUT directConnection discovers the reported member (what the rule now refuses).
    assert.deepEqual(describe(REAL_LOCAL.replace("&directConnection=true", "")), { direct: false, hosts: 1, type: "ReplicaSetNoPrimary", afterType: "ReplicaSetWithPrimary", afterServers: ["127.0.0.1:27027", "member.example.invalid:27017"] });
    // The parser itself refuses directConnection with several hosts, with SRV, with loadBalanced, and any spelling but "true"/"false".
    for (const [uri, message] of [
      ["mongodb://localhost,127.0.0.1/?directConnection=true", /exactly one host/], ["mongodb+srv://localhost/?directConnection=true", /SRV URI does not support directConnection/],
      ["mongodb://localhost/?directConnection=true&loadBalanced=true", /loadBalanced option not supported when directConnection/], ["mongodb://localhost/?directConnection=TRUE", /must be either "true" or "false"/]
    ]) assert.throws(() => new MongoClient(uri), message, uri);
  });

  test("LOW-A: proxy options, loadBalanced=true, directConnection other than \"true\" and ports outside 1–65535 are not local (both scripts)", async () => {
    const rl = require("../scripts/record-links-collection");
    for (const uri of OPTION_BYPASS) {
      assert.equal(rl.isLoopback(uri), false, uri);
      const local = target({ local: true, uriEnv: null, db: THROWAWAY, remoteConfirm: null }, {}, () => uri);
      assert.deepEqual([local.refusals, local.uri], [["LOCAL_NOT_LOOPBACK"], null], uri);
      const remote = target({ remoteConfirm: null }, { MONGODB_URI: uri });
      assert.deepEqual([remote.refusals, remote.connection.loopback], [["REMOTE_CONFIRM_MISMATCH"], false], uri);
      assert.throws(() => rl.connectionString({ uriEnv: "X", db: "d", remoteConfirm: null }, { X: uri }), /not a local database/, uri);
      assert.throws(() => rl.connectionString({ local: true, db: "d" }, {}, () => uri), /must point at this machine/, uri);
      const lines = [];
      assert.equal(await recovery.main([...cli, "--local", "--db", THROWAWAY], (s) => lines.push(s), ENV, () => uri), 1, uri);
      assert.deepEqual(JSON.parse(lines[0]).refusals, ["LOCAL_NOT_LOOPBACK"], uri);
    }
    for (const uri of OPTION_LOCAL) {
      assert.equal(rl.isLoopback(uri), true, uri);
      assert.deepEqual(target({ local: true, uriEnv: null, db: THROWAWAY, remoteConfirm: null }, {}, () => uri).refusals, [], uri);
      assert.equal(rl.connectionString({ local: true, db: "d" }, {}, () => uri), uri);
    }
    const h = rl.connectionHosts("mongodb://localhost/?proxyHost=p&loadBalanced=true&replicaSet=rs");
    assert.deepEqual([h.proxied, h.loadBalanced, h.directConnection, h.loopback], [true, true, false, false]);
  });

  test("INFO-1: a refused configuration preflight exits 1 in main BEFORE any connection (the target alone would be accepted)", async () => {
    // --local on a loopback port with nothing listening: a connection attempt would throw, not return 1.
    for (const [envOver, expected] of [
      [{ ACCOUNT_MANAGEMENT: "enforced", NODE_ENV: "test" }, ["ACCOUNT_MANAGEMENT_FLAG_DISAGREES", "ACCOUNT_MANAGEMENT_NOT_STAGED"]],
      [{ ENTRA_TENANT_ID: "not-a-guid" }, ["CONFIGURATION_INVALID", "ACCOUNT_MANAGEMENT_NOT_STAGED"]],
      [{ JARC_SUPER_ADMIN_TENANT_ID: TENANT, JARC_SUPER_ADMIN_OBJECT_ID: "0b0b0b0b-0000-4000-8000-000000000009" }, ["CONFIGURED_IDENTITY_FLAG_DISAGREES"]]
    ]) {
      const lines = [];
      assert.equal(await recovery.main([...cli, "--local", "--db", THROWAWAY], (s) => lines.push(s), { ...ENV, ...envOver }, () => "mongodb://127.0.0.1:1/?directConnection=true"), 1, JSON.stringify(envOver));
      const out = JSON.parse(lines[0]);
      assert.deepEqual([out.refusals, out.connection.loopback, out.targetFound], [expected, true, undefined], JSON.stringify(envOver));
      assert.ok(Object.values(out.preflight).every((v) => typeof v === "boolean"));
    }
    // --uri-env with a configuration that binds (loopback, so no --remote-confirm needed) but a flag that disagrees.
    const lines = [];
    const env = { ...ENV, MONGODB_URI: "mongodb://127.0.0.1:1/?directConnection=true" };
    assert.equal(await recovery.main([...cli.slice(0, -2), "--configured-identity", `${TENANT}:0b0b0b0b-0000-4000-8000-000000000009`, "--uri-env", "MONGODB_URI", "--db", "jarc_database"], (s) => lines.push(s), env), 1);
    assert.deepEqual(JSON.parse(lines[0]).refusals, ["CONFIGURED_IDENTITY_FLAG_DISAGREES"]);
  });

  test("INFO-2: an unknown option echoes only a \"--\" option name (truncated); any other argument is not shown", async () => {
    const base = [...cli, "--local", "--db", THROWAWAY];
    const long = `--${"x".repeat(80)}`;
    assert.throws(() => recovery.parseArgs([...base, long]), (e) => e.message === `Unknown option ${long.slice(0, 40)}`);
    for (const stray of ["mongodb+srv://synthetic:secretish@cluster0.example.invalid/", "secretish", "-secretish", "—secretish"]) {
      assert.throws(() => recovery.parseArgs([...base, stray]), (e) => e.message === "Unknown argument (not shown).", stray);
      const lines = [];
      assert.equal(await recovery.main([...base, stray], (s) => lines.push(s), ENV, () => "mongodb://127.0.0.1:1/?directConnection=true"), 2);
      assert.ok(!lines.join("").includes("secretish"), stray);
    }
  });
});
