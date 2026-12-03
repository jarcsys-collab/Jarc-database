// Staged-mode recovery (JARC-External-API-Assessment 04-STAGED-MODE-PACKAGE §7–§8), proved through the REAL app over HTTP:
// Entra sign-in with the local test issuer, ACCOUNT_MANAGEMENT staged / off, the Super Admin bootstrap, Employee Management P3
// (Suspend / Revoke guard, End sessions), API keys (read, write attempt, API administrator revoke). The app is "restarted" by
// closing it and starting a new one on the SAME in-memory database with another configuration (what a redeploy with changed
// variables does). Synthetic people and invented IDs only; no network, no real database, no production.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { SessionClient, startApp } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FakeMongoClient } = require("./support/fake-mongo");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase } = require("../src/db/bootstrap");
const { createDataLayer } = require("../src/data-layer");
const { MemoryFileStore } = require("../src/files/file-store");
const { createEntraVerifier } = require("../src/auth/entra-token");
const { createEmployees, profileId } = require("../src/employees");
const { EmployeeFakeClient, syntheticPeople, COLLECTION, DB_NAME, TEST_ID_KEY } = require("./support/employee-fake");

const BASE = "/api/v1/admin/employees";
const KEY = Buffer.alloc(32, 7);
const CLAIM = { confirm: "I AM THE SUPER ADMIN" };
const REASON = "Synthetic recovery drill";
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }];
// root: the configured Super Admin identity (JARC.Admin). owner: Employee Management administrator and API administrator, with
// JARC.Admin (the "other usable recognised JARC administrator" End sessions needs). other: an ordinary employee. blk: blocked in
// staged. sus: blocked in staged AND suspended through P3. blk / sus are API administrators only so they can hold a key of their own.
const KEYS = ["root", "owner", "other", "blk", "sus"];
const JARC_ADMINS = new Set(["root", "owner"]);
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
const code = (res) => res.body?.error?.code;
const ok = (res, label) => assert.ok(res.status < 400, `${label}: expected success, got ${res.status} ${res.text?.slice(0, 300)}`);

function newWorld(issuer, seed) {
  const P = Object.fromEntries(KEYS.map((k) => [k, issuer.person(`Synthetic ${k[0].toUpperCase()}${k.slice(1)}`, JARC_ADMINS.has(k) ? { admin: true } : {})]));
  const docs = syntheticPeople(KEYS.length, { seed });
  KEYS.forEach((k, i) => { docs[i].user_id = P[k].oid; docs[i].user_type = "Member"; docs[i].account_enabled = true; });
  return { P, docs, fake: new FakeMongoClient() };
}

// One start of the server on the world's database. mode: ACCOUNT_MANAGEMENT; superAdmin: whether JARC_SUPER_ADMIN_* are set.
async function boot(issuer, world, { mode, superAdmin }) {
  const { P, docs, fake } = world;
  const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
  await connection.connect();
  await ensureDatabase(connection.db);
  const logger = { errors: [], error(...a) { this.errors.push(a.join(" ")); }, warn() {}, info() {} };
  const dataLayer = createDataLayer({ connection, logger, fileStore: new MemoryFileStore(), environment: "test" });
  const config = Object.defineProperty({ enabled: true, collection: COLLECTION, dbName: DB_NAME, tenantId: issuer.config.tenantId, viewerObjectIds: [], adminObjectIds: [P.owner.oid], accessAdmin: true }, "uri", { value: "mongodb://directory.invalid", enumerable: false });
  const employees = createEmployees({ config, createClient: () => new EmployeeFakeClient({ docs }), idKey: TEST_ID_KEY, logger });
  const accounts = mode === "off" ? (superAdmin ? { mode: "off", superAdmin: { tenantId: issuer.config.tenantId, objectId: P.root.oid } } : null) : { mode, superAdmin: superAdmin ? { tenantId: issuer.config.tenantId, objectId: P.root.oid } : null };
  const started = await startApp({
    dataLayer, logger, employees, employeeWriteLimiter: () => true,
    auth: { mode: "entra", entra: issuer.config, verify: createEntraVerifier({ ...issuer.config, keySet: issuer.keySet }) },
    accessPolicy: "development_shared", betaOpenEditing: true, ...(accounts ? { accounts } : {}),
    apiTokens: { key: KEY, adminObjectIds: [P.root.oid, P.owner.oid, P.blk.oid, P.sus.oid], issuePerHour: 1000, failedAuth: { perWindow: 1000, windowMs: 60000 }, write: { enabled: true, ratePerMinute: 100, maxBodyBytes: 32 * 1024 } }
  });
  return { ...started, db: connection.db, close: async () => { await started.close(); await employees.close(); } };
}

const signIn = async (app, person, opts) => { const c = new SessionClient(app.url, issuer_.config.appOrigin); const r = await c.signIn(person, opts); return { c, r }; };
let issuer_;
const external = async (app, token, url, { method = "GET", body, headers = {} } = {}) => {
  const init = { method, headers: { Authorization: `Bearer ${token}`, ...headers } };
  if (body !== undefined) { init.body = JSON.stringify(body); init.headers["Content-Type"] = "application/json"; }
  const res = await fetch(`${app.url}/api/v1/external${url}`, init);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, text };
};
// A client whose cookies were issued by an earlier start of the server, now pointed at the new one.
const moved = (c, app) => { c.base = app.url; return c; };

describe("Staged recovery (04 §7–§8): stored Super Admin, End sessions, key revocation, blocked accounts, staged → off", () => {
  let issuer, W, app, P;
  const S = {}; // clients and IDs carried between the steps (they run in order)
  const idOf = (k) => profileId(TEST_ID_KEY, P[k].oid);
  const userOf = (k) => app.db.collection("users").findOne({ entraObjectId: P[k].oid });
  const row = async (c, name) => (await c.request("GET", `/api/v1/accounts?q=${encodeURIComponent(name)}`)).body.items[0];
  const manage = (c, k) => c.request("GET", `${BASE}/all/records/${idOf(k)}/manage-access`);
  const p3 = async (c, k, action, extra = {}) => {
    const m = (await manage(c, k)).body;
    return c.request("POST", `${BASE}/all/records/${idOf(k)}/access`, { action, expectedState: m.account.state, expectedVersion: m.version, reason: REASON, ...(action === "revoke" ? { confirm: "REVOKE" } : {}), ...extra });
  };
  const read = (k) => external(app, S.keys[k].secret, `/boards/${S.board.id}/records`);
  const write = (k) => external(app, S.keys[k].secret, `/boards/${S.board.id}/records`, { method: "POST", body: { values: { serial: "via key" } }, headers: { "Idempotency-Key": `k-${Math.random().toString(36).slice(2)}` } });
  // E: the blocked ordinary employee stays out on every path while staged is on.
  const assertBlkOut = async (label) => {
    const again = await signIn(app, P.blk);
    assert.deepEqual([again.r.status, code(again.r)], [403, "ACCOUNT_DISABLED"], `${label}: blk new sign-in`);
    const old = await moved(S.blkOld, app).request("GET", "/api/v1/auth/session");
    assert.equal(old.status, 401, `${label}: blk pre-block session`);
    const key = await read("blk");
    assert.deepEqual([key.status, code(key)], [403, "TOKEN_OWNER_DISABLED"], `${label}: blk API key`);
    return { signIn: again.r.status, session: old.status, key: key.status };
  };
  const restart = async (cfg) => { await app.close(); app = await boot(issuer, W, cfg); };

  before(async () => {
    issuer = await createTokenIssuer(); issuer_ = issuer;
    W = newWorld(issuer, "stgrec"); P = W.P;
    app = await boot(issuer, W, { mode: "staged", superAdmin: true });
  });
  after(async () => { await app?.close(); });

  test("setup (staged + JARC_SUPER_ADMIN_*): claim, approve, keys, block blk and sus, P3-suspend sus", async () => {
    for (const k of ["owner", "other", "blk", "sus"]) { const { c, r } = await signIn(app, P[k]); ok(r, `sign-in ${k}`); S[k] = c; }
    const root = await signIn(app, P.root); ok(root.r, "root");
    S.root = root.c;
    assert.equal((await S.root.request("GET", "/api/v1/auth/session")).body.accountManagement.canClaimSuperAdmin, true);
    const claimed = await S.root.request("POST", "/api/v1/accounts/bootstrap", CLAIM);
    ok(claimed, "bootstrap");
    assert.deepEqual([claimed.body.account.status, claimed.body.account.role], ["active", "SUPER_ADMIN"]);
    S.ws = (await S.root.request("POST", "/api/v1/workspaces", { name: "Synthetic Recovery WS" })).body.workspace;
    S.board = (await S.root.request("POST", `/api/v1/workspaces/${S.ws.id}/boards`, { name: "Synthetic Board", columns: COLUMNS })).body.board;
    ok(await S.root.request("POST", `/api/v1/boards/${S.board.id}/records`, { values: { serial: "Synthetic item 1" } }), "record");
    for (const name of ["Synthetic Other", "Synthetic Blk", "Synthetic Sus"]) {
      const r = await row(S.root, name);
      ok(await S.root.request("POST", `/api/v1/accounts/${r.id}/approve`, { role: "EDITOR", expectedVersion: r.version }), `approve ${name}`);
    }
    // Keys: two read-only keys and one read/write key for root (D: each is checked), one each for blk and sus (E/F).
    S.keys = {};
    for (const [k, c, name, scopes] of [["root1", S.root, "Root key 1"], ["root2", S.root, "Root key 2"], ["rootW", S.root, "Root write key", ["read", "records.write"]], ["blk", S.blk, "Blk key"], ["sus", S.sus, "Sus key"]]) {
      const res = await c.request("POST", "/api/v1/me/api-tokens", { name, workspaceId: S.ws.id, boardIds: [S.board.id], scopes: scopes || ["read"], expiresAt: inDays(30) });
      assert.equal(res.status, 201, `${name}: ${res.text}`);
      S.keys[k] = { id: res.body.token.id, secret: res.body.secret };
    }
    for (const k of ["root1", "root2", "rootW", "blk", "sus"]) assert.equal((await read(k)).status, 200, `${k} reads before anything`);
    const first = await write("rootW");
    assert.equal(first.status, 201, `the read/write key writes before anything: ${first.text}`);
    // Block blk and sus (Account Management, staged).
    S.blkOld = S.blk;
    for (const name of ["Synthetic Blk", "Synthetic Sus"]) {
      const r = await row(S.root, name);
      ok(await S.root.request("POST", `/api/v1/accounts/${r.id}/block`, { expectedVersion: r.version, confirm: "BLOCK" }), `block ${name}`);
    }
    // sus is also suspended through P3 (users.status).
    const suspended = await p3(S.owner, "sus", "suspend");
    assert.equal(suspended.status, 200, suspended.text);
    assert.equal((await userOf("sus")).status, "suspended");
    await assertBlkOut("setup");
  });

  test("A: restart staged WITHOUT JARC_SUPER_ADMIN_*: the stored SUPER_ADMIN keeps every Account Management power; P3 Suspend/Revoke refused TARGET_JARC_ADMIN (basis super_admin)", async () => {
    await restart({ mode: "staged", superAdmin: false });
    const root = moved(S.root, app);
    const session = (await root.request("GET", "/api/v1/auth/session")).body;
    assert.deepEqual([session.accountManagement.mode, session.accountManagement.canManage, session.accountManagement.canClaimSuperAdmin], ["staged", true, false], "the session made before the restart still works and manages");
    assert.equal((await root.request("POST", "/api/v1/accounts/bootstrap", CLAIM)).status, 403, "no further bootstrap");
    const powers = async (c, label) => {
      const list = await c.request("GET", "/api/v1/accounts");
      assert.equal(list.status, 200, `${label}: list`);
      let r = await row(c, "Synthetic Other");
      const member = await c.request("PUT", `/api/v1/accounts/${r.id}/workspaces/${S.ws.id}`, { role: "VIEWER" });
      ok(member, `${label}: membership`);
      r = await row(c, "Synthetic Other");
      const keys = await c.request("POST", `/api/v1/accounts/${r.id}/api-keys`, { apiKeys: !r.apiKeys, expectedVersion: r.version });
      ok(keys, `${label}: apiKeys grant/remove`);
      r = await row(c, "Synthetic Other");
      ok(await c.request("POST", `/api/v1/accounts/${r.id}/block`, { expectedVersion: r.version, confirm: "BLOCK" }), `${label}: block a non-admin`);
      r = await row(c, "Synthetic Other");
      assert.equal(r.status, "blocked");
      ok(await c.request("POST", `/api/v1/accounts/${r.id}/reactivate`, { expectedVersion: r.version }), `${label}: reactivate`);
      ok(await c.request("DELETE", `/api/v1/accounts/${r.id}/workspaces/${S.ws.id}`), `${label}: remove membership`);
    };
    await powers(root, "JARC.Admin session from before the restart");
    // P3: Suspend and Revoke of the stored Super Admin are refused.
    for (const action of ["suspend", "revoke"]) {
      const res = await p3(moved(S.owner, app), "root", action);
      assert.deepEqual([res.status, code(res), res.body.error.details?.basis], [409, "TARGET_JARC_ADMIN", "super_admin"], action);
    }
    // Isolate the stored account: root signs in again WITHOUT JARC.Admin (the role observation is cleared, the new session has no claim).
    const noRole = await signIn(app, P.root, { claims: { roles: [] } });
    ok(noRole.r, "root without JARC.Admin");
    S.rootNoRole = noRole.c;
    assert.equal(noRole.r.body.isSystemAdmin, false);
    await powers(S.rootNoRole, "session WITHOUT JARC.Admin");
    const u = await userOf("root");
    assert.ok(u.adminRoleClearedAt > u.adminRoleSeenAt, "the role is no longer observed");
    const view = (await manage(moved(S.owner, app), "root")).body;
    assert.equal(view.account.jarcAdministrator, "super_admin");
    for (const action of ["suspend", "revoke"]) {
      const res = await p3(S.owner, "root", action);
      assert.deepEqual([res.status, code(res), res.body.error.details?.basis], [409, "TARGET_JARC_ADMIN", "super_admin"], `${action} without the role`);
    }
    assert.equal((await userOf("root")).status, "active");
    await assertBlkOut("A");
  });

  test("C: End sessions on the stored Super Admin (staged, no identity vars): old sessions refused, a new sign-in works, their API keys keep working", async () => {
    const owner = moved(S.owner, app);
    const before = await app.db.collection("sessions").countDocuments({ userId: (await userOf("root"))._id });
    assert.ok(before >= 2);
    const ended = await owner.request("POST", `${BASE}/all/records/${idOf("root")}/end-sessions`, { reason: REASON });
    assert.equal(ended.status, 200, ended.text);
    assert.equal(ended.body.result.sessionsEnded, before);
    for (const c of [S.root, S.rootNoRole]) {
      const res = await moved(c, app).request("GET", "/api/v1/auth/session");
      assert.equal(res.status, 401, "old session refused");
      assert.equal((await c.request("GET", "/api/v1/accounts")).status, 401);
    }
    assert.equal((await userOf("root")).status, "active", "not suspended");
    const fresh = await signIn(app, P.root, { claims: { roles: [] } });
    assert.equal(fresh.r.status, 201, "new sign-in");
    S.root2 = fresh.c;
    assert.equal((await S.root2.request("GET", "/api/v1/accounts")).status, 200, "and the stored Super Admin manages accounts again");
    for (const k of ["root1", "root2"]) assert.equal((await read(k)).status, 200, `${k} still reads after End sessions`);
    for (const k of ["root1", "root2"]) {
      const w = await write(k);
      assert.deepEqual([w.status, code(w)], [403, "INSUFFICIENT_SCOPE"], `${k} write: authenticated, refused only for scope (read-only keys)`);
    }
    const w = await write("rootW");
    assert.equal(w.status, 201, `the read/write key still writes after End sessions (sessions and keys are separate): ${w.text}`);
    await assertBlkOut("C");
  });

  test("D: an API administrator revokes the Super Admin's keys: the next read and write with each key are refused (401 TOKEN_REVOKED)", async () => {
    const owner = moved(S.owner, app);
    for (const k of ["root1", "root2", "rootW"]) {
      const res = await owner.request("POST", `/api/v1/me/api-tokens/${S.keys[k].id}/revoke`);
      assert.equal(res.status, 200, res.text);
      assert.equal(res.body.token.status, "revoked");
    }
    const written = await app.db.collection("records").countDocuments({ "values.serial": "via key" });
    for (const k of ["root1", "root2", "rootW"]) {
      const r = await read(k), w = await write(k);
      assert.deepEqual([r.status, code(r)], [401, "TOKEN_REVOKED"], `${k} read`);
      assert.deepEqual([w.status, code(w)], [401, "TOKEN_REVOKED"], `${k} write`);
    }
    assert.equal(await app.db.collection("records").countDocuments({ "values.serial": "via key" }), written, "the revoked read/write key wrote nothing");
    assert.equal((await S.root2.request("GET", "/api/v1/accounts")).status, 200, "revoking keys doesn't touch the session");
    await assertBlkOut("D");
  });

  test("B: ACCOUNT_MANAGEMENT off (identity vars unset): Account Management routes 404, no accountManagement in the session; P3 still refuses (basis super_admin)", async () => {
    await restart({ mode: "off", superAdmin: false });
    const root = moved(S.root2, app);
    const session = await root.request("GET", "/api/v1/auth/session");
    assert.equal(session.status, 200, "the root session survives the restart");
    assert.equal(session.body.accountManagement, undefined);
    assert.equal(session.body.account, undefined);
    const r = (await app.db.collection("users").findOne({ entraObjectId: P.other.oid }))._id.toHexString();
    for (const [method, path, body] of [["GET", "/accounts"], ["GET", `/accounts/${r}`], ["POST", `/accounts/${r}/block`, { expectedVersion: 0, confirm: "BLOCK" }], ["POST", `/accounts/${r}/api-keys`, { apiKeys: true, expectedVersion: 0 }], ["PUT", `/accounts/${r}/workspaces/${S.ws.id}`, { role: "VIEWER" }], ["POST", "/accounts/bootstrap", CLAIM]]) {
      assert.equal((await root.request(method, `/api/v1${path}`, body)).status, 404, `${method} ${path}`);
    }
    const stored = (await userOf("root")).account;
    assert.deepEqual([stored.status, stored.role], ["active", "SUPER_ADMIN"], "the stored claim is still in the database");
    const owner = moved(S.owner, app);
    assert.equal((await manage(owner, "root")).body.account.jarcAdministrator, "super_admin");
    for (const action of ["suspend", "revoke"]) {
      const res = await p3(owner, "root", action);
      assert.deepEqual([res.status, code(res), res.body.error.details?.basis], [409, "TARGET_JARC_ADMIN", "super_admin"], `off: ${action}`);
    }
  });

  test("F: staged → off REOPENS the blocked account (sign-in, new session, key); the P3-suspended one stays out", async () => {
    // Still off (previous step). blk: blocked under staged only.
    const again = await signIn(app, P.blk);
    assert.equal(again.r.status, 201, `blk signs in again: ${again.r.text}`);
    assert.equal((await again.c.request("GET", "/api/v1/workspaces")).status, 200, "and uses JARC");
    assert.equal((await moved(S.blkOld, app).request("GET", "/api/v1/auth/session")).status, 401, "the pre-block session stays gone (the block deleted it)");
    assert.equal((await read("blk")).status, 200, "blk's API key works again");
    assert.equal((await userOf("blk")).account.status, "blocked", "the stored account still says blocked: off just doesn't read it");
    // sus: blocked AND P3-suspended.
    const sus = await signIn(app, P.sus);
    assert.deepEqual([sus.r.status, code(sus.r)], [403, "ACCOUNT_DISABLED"], "suspended: refused in off too");
    const key = await read("sus");
    assert.deepEqual([key.status, code(key)], [403, "TOKEN_OWNER_DISABLED"], "suspended owner's key refused in off");
    // Back to staged: blk is blocked again (the stored block applies; the session made under off ends at its next request).
    await restart({ mode: "staged", superAdmin: false });
    assert.deepEqual([(await moved(again.c, app).request("GET", "/api/v1/workspaces")).status], [403], "the session opened under off is refused once staged is back");
    assert.equal((await read("blk")).status, 403);
  });
});

describe("G: bootstrap freshness is measured from the session's sign-in (createdAt), not from server start", () => {
  const age = async (app, userId, minutes) => {
    for (const s of await app.db.collection("sessions").find({ userId }).toArray()) await app.db.collection("sessions").updateOne({ _id: s._id }, { $set: { createdAt: new Date(Date.now() - minutes * 60 * 1000) } });
  };

  test("61 minutes since sign-in on a JUST-started server: 403 REAUTH_REQUIRED; a fresh sign-in claims", async () => {
    const issuer = await createTokenIssuer(); issuer_ = issuer;
    const W = newWorld(issuer, "stgrecg1");
    let app = await boot(issuer, W, { mode: "staged", superAdmin: true });
    try {
      const { c, r } = await signIn(app, W.P.root);
      ok(r, "root");
      const userId = (await app.db.collection("users").findOne({ entraObjectId: W.P.root.oid }))._id;
      await app.close();
      app = await boot(issuer, W, { mode: "staged", superAdmin: true }); // the server starts now
      await age(app, userId, 61);
      const stale = await moved(c, app).request("POST", "/api/v1/accounts/bootstrap", CLAIM);
      assert.deepEqual([stale.status, code(stale)], [403, "REAUTH_REQUIRED"]);
      assert.equal((await c.request("GET", "/api/v1/auth/session")).status, 200, "the session itself stays valid");
      assert.equal(await app.db.collection("users").countDocuments({ "account.role": "SUPER_ADMIN" }), 0, "nothing claimed");
      const fresh = await signIn(app, W.P.root);
      const claimed = await fresh.c.request("POST", "/api/v1/accounts/bootstrap", CLAIM);
      assert.equal(claimed.status, 200, claimed.text);
      assert.equal(claimed.body.account.role, "SUPER_ADMIN");
    } finally { await app.close(); }
  });

  test("59 minutes since sign-in, server restarted since: the claim succeeds (a restart neither resets nor shortens the window)", async () => {
    const issuer = await createTokenIssuer(); issuer_ = issuer;
    const W = newWorld(issuer, "stgrecg2");
    let app = await boot(issuer, W, { mode: "staged", superAdmin: true });
    try {
      const { c, r } = await signIn(app, W.P.root);
      ok(r, "root");
      const userId = (await app.db.collection("users").findOne({ entraObjectId: W.P.root.oid }))._id;
      await app.close();
      app = await boot(issuer, W, { mode: "staged", superAdmin: true });
      await age(app, userId, 59);
      const claimed = await moved(c, app).request("POST", "/api/v1/accounts/bootstrap", CLAIM);
      assert.equal(claimed.status, 200, claimed.text);
    } finally { await app.close(); }
  });
});
