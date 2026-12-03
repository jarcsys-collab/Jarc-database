// External API keys after offboarding: the NEXT read and the NEXT write with a key are refused after (a) Employee Management P3
// suspend, (b) P3 revoke access, (c) Account Management block (staged mode only; under ACCOUNT_MANAGEMENT=off the block route
// doesn't exist), (d) the key's revocation, (e) its expiry; and no API administrator power bypasses eligibility (a suspended or
// blocked API administrator can't list everyone's keys, revoke others', read all activity, use the Explorer or create keys).
// Run under ACCOUNT_MANAGEMENT off AND staged. The real app (Entra sign-in, P3 with the read-only fake directory) on the
// in-memory FakeMongoClient; synthetic people only, invented IDs. Writes are checked with authorizeWrite (the write routes are the
// routes agent's); reads go through the real /api/v1/external API with the key.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { createEmployees, profileId } = require("../src/employees");
const { EmployeeFakeClient, syntheticPeople, COLLECTION, DB_NAME, TEST_ID_KEY } = require("./support/employee-fake");
const { COLLECTIONS } = require("../src/db/bootstrap");

const KEY = crypto.randomBytes(32);
const WRITE_ON = Object.freeze({ enabled: true, ratePerMinute: 30, maxBodyBytes: 32768 });
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }];
const RW = ["read", "records.write"];
const EMP = "/api/v1/admin/employees";
const PEOPLE = ["root", "adm", "adm2", "adm3", "sue", "rex", "bo", "kev", "exa", "olga", "gus"];
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();

// accountPermissions as the release wires it: auth/accounts.js mayCreateApiKeys(user, mode) (branch apiw-acct) bound to the
// configured mode. Reproduced here from its contract: true only when mode is staged/enforced, users.status active,
// account.status active and account.apiKeys === true.
const mayCreateApiKeys = (user, mode) => (mode === "staged" || mode === "enforced") && user?.status === "active" && user?.account?.status === "active" && user?.account?.apiKeys === true;

for (const mode of ["off", "staged"]) {
  describe(`offboarding with ACCOUNT_MANAGEMENT=${mode}`, () => {
    let issuer, P, app, employees, board, ids = {};
    const clients = new Map();
    const browser = async (k) => { if (!clients.has(k)) { const c = new SessionClient(app.url, app.entra.appOrigin); assert.equal((await c.signIn(P[k])).status, 201, `sign-in ${k}`); clients.set(k, c); } return clients.get(k); };
    const as = async (k, m, u, b) => (await browser(k)).request(m, u, b);
    const service = () => app.dataLayer.services.apiTokens;
    const setAdmins = (...ks) => { service().adminObjectIds = Object.freeze(ks.map((k) => P[k].oid.toLowerCase())); };
    const users = () => app.db.collection(COLLECTIONS.users);
    const doc = (id) => app.db.collection(COLLECTIONS.apiTokens).findOne({ _id: new ObjectId(id) });
    const sessionActor = async (k) => { const u = await users().findOne({ _id: ids[k] }); return { kind: "entra", userId: u._id, tenantId: u.tenantId, entraObjectId: u.entraObjectId, displayName: u.displayName }; };
    // Under off only API administrators may create keys: subjects are made administrators just while their key is issued
    // (a key's validity never depends on it). Under staged the subject's account is granted "May create API keys".
    const issueFor = async (k, scopes = RW) => {
      if (mode === "off") setAdmins("adm", "adm2", "adm3", k);
      try {
        const res = await as(k, "POST", "/api/v1/me/api-tokens", { name: `Key of ${k}`, boardIds: [board.id], scopes, expiresAt: inDays(30) });
        assert.equal(res.status, 201, res.text);
        return res.body;
      } finally { if (mode === "off") setAdmins("adm", "adm2", "adm3"); }
    };
    const read = async (secret) => { const res = await fetch(`${app.url}/api/v1/external/boards/${board.id}`, { headers: { Authorization: `Bearer ${secret}` } }); const body = await res.json().catch(() => null); return [res.status, body?.error?.code ?? null]; };
    const write = async (tokenId) => { try { await service().authorizeWrite(await doc(tokenId), { _id: new ObjectId(board.id) }, "record.create"); return [200, null]; } catch (e) { return [e.status, e.code]; } };
    const manage = (k) => as("root", "GET", `${EMP}/all/records/${profileId(TEST_ID_KEY, P[k].oid)}/manage-access`);
    const p3 = async (k, action, extra = {}) => {
      const loaded = (await manage(k)).body;
      const res = await as("root", "POST", `${EMP}/all/records/${profileId(TEST_ID_KEY, P[k].oid)}/access`, { action, expectedState: loaded.account.state, expectedVersion: loaded.version, ...extra });
      assert.equal(res.status, 200, res.text);
    };
    const block = async (k) => {
      const row = (await as("root", "GET", "/api/v1/accounts")).body.items.find((a) => a.id === ids[k].toHexString());
      const res = await as("root", "POST", `/api/v1/accounts/${ids[k].toHexString()}/block`, { expectedVersion: row.version, confirm: "BLOCK" });
      assert.equal(res.status, 200, res.text);
    };
    const working = async (body) => { assert.deepEqual(await read(body.secret), [200, null], "reads before"); assert.deepEqual(await write(body.token.id), [200, null], "writes before"); };

    before(async () => {
      issuer = await createTokenIssuer();
      P = Object.fromEntries(PEOPLE.map((k) => [k, issuer.person(`Synthetic ${k[0].toUpperCase()}${k.slice(1)}`, k === "root" ? { admin: true } : {})]));
      const docs = syntheticPeople(PEOPLE.length, { seed: `apiw-${mode}` });
      PEOPLE.forEach((k, i) => { docs[i].user_id = P[k].oid; docs[i].user_type = "Member"; docs[i].account_enabled = true; });
      const config = Object.defineProperty({ enabled: true, collection: COLLECTION, dbName: DB_NAME, tenantId: issuer.config.tenantId, viewerObjectIds: [], adminObjectIds: [P.root.oid], accessAdmin: true }, "uri", { value: "mongodb://directory.invalid", enumerable: false });
      employees = createEmployees({ config, createClient: () => new EmployeeFakeClient({ docs }), idKey: TEST_ID_KEY, logger: { info() {}, warn() {}, error() {} } });
      const accountPermissions = { mayCreateApiKeys: (user) => mayCreateApiKeys(user, mode) };
      app = await startEntraApp({
        issuer, accessPolicy: "development_shared", betaOpenEditing: true,
        ...(mode === "staged" ? { accounts: { mode: "staged", superAdmin: { tenantId: issuer.config.tenantId, objectId: P.root.oid } } } : {}),
        apiTokens: { key: KEY, issuePerHour: 1000, maxActive: 1000, write: WRITE_ON, accountPermissions },
        app: { employees }
      });
      setAdmins("adm", "adm2", "adm3");
      for (const k of PEOPLE) { await browser(k); ids[k] = (await users().findOne({ entraObjectId: P[k].oid.toLowerCase() }) || await users().findOne({ entraObjectId: P[k].oid }))._id; }
      if (mode === "staged") {
        assert.equal((await as("root", "POST", "/api/v1/accounts/bootstrap", { confirm: "I AM THE SUPER ADMIN" })).status, 200);
        for (const k of PEOPLE.filter((x) => x !== "root")) await users().updateOne({ _id: ids[k] }, { $set: { account: { status: "active", role: "EDITOR", version: 1, apiKeys: true } } });
      }
      const ws = (await as("root", "POST", "/api/v1/workspaces", { name: `Offboarding ${mode}` })).body.workspace;
      board = (await as("root", "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Offboarding Board", columns: COLUMNS })).body.board;
    });
    after(async () => { await app?.close(); await employees?.close(); });

    test("(a) Employee Management suspend: the next read and the next write are refused", async () => {
      const key = await issueFor("sue");
      await working(key);
      await p3("sue", "suspend", { reason: "Synthetic leave" });
      assert.deepEqual(await read(key.secret), [403, "TOKEN_OWNER_DISABLED"]);
      assert.deepEqual(await write(key.token.id), [403, "TOKEN_OWNER_DISABLED"]);
    });

    test("(b) Employee Management revoke access: the next read and the next write are refused", async () => {
      const key = await issueFor("rex");
      await working(key);
      await p3("rex", "revoke", { reason: "Synthetic offboarding", confirm: "REVOKE" });
      assert.deepEqual(await read(key.secret), [401, "TOKEN_REVOKED"]);
      assert.deepEqual(await write(key.token.id), [401, "TOKEN_REVOKED"]);
    });

    if (mode === "staged") {
      test("(c) Account Management block (staged): the next read and the next write are refused", async () => {
        const key = await issueFor("bo");
        await working(key);
        await block("bo");
        assert.deepEqual(await read(key.secret), [403, "TOKEN_OWNER_DISABLED"]);
        assert.deepEqual(await write(key.token.id), [403, "TOKEN_OWNER_DISABLED"]);
      });

      test("staged: mayCreateApiKeys allows an ordinary user only while granted", async () => {
        await users().updateOne({ _id: ids.gus }, { $set: { "account.apiKeys": false } });
        const denied = await as("gus", "POST", "/api/v1/me/api-tokens", { name: "x", boardIds: [board.id], scopes: ["read"], expiresAt: inDays(30) });
        assert.deepEqual([denied.status, denied.body.error.code], [403, "API_KEY_CREATION_NOT_PERMITTED"]);
        await users().updateOne({ _id: ids.gus }, { $set: { "account.apiKeys": true } });
        assert.equal((await as("gus", "POST", "/api/v1/me/api-tokens", { name: "x", boardIds: [board.id], scopes: RW, expiresAt: inDays(30) })).status, 201);
        await users().updateOne({ _id: ids.gus }, { $set: { "account.status": "pending" } });
        assert.equal((await as("gus", "GET", "/api/v1/me/api-tokens/options")).body.error.code, "API_KEY_CREATION_NOT_PERMITTED", "granted but not active");
        await users().updateOne({ _id: ids.gus }, { $set: { "account.status": "active" } });
      });
    } else {
      test("(c) off: Account Management block doesn't exist (404), and the grant flag gives nothing", async () => {
        const res = await as("root", "POST", `/api/v1/accounts/${ids.bo.toHexString()}/block`, { expectedVersion: 0, confirm: "BLOCK" });
        assert.equal(res.status, 404);
        await users().updateOne({ _id: ids.gus }, { $set: { account: { status: "active", role: "EDITOR", version: 1, apiKeys: true } } });
        const denied = await as("gus", "POST", "/api/v1/me/api-tokens", { name: "x", boardIds: [board.id], scopes: ["read"], expiresAt: inDays(30) });
        assert.deepEqual([denied.status, denied.body.error.code], [403, "API_KEY_CREATION_NOT_PERMITTED"], "off: only API administrators create keys");
        // A stored blocked account is ignored while Account Management is off (as for reads).
        const key = await issueFor("bo");
        await users().updateOne({ _id: ids.bo }, { $set: { account: { status: "blocked", role: "EDITOR", version: 2 } } });
        await working(key);
      });
    }

    test("(d) the key's revocation: the next read and the next write are refused", async () => {
      const key = await issueFor("kev");
      await working(key);
      assert.equal((await as("kev", "POST", `/api/v1/me/api-tokens/${key.token.id}/revoke`)).status, 200);
      assert.deepEqual(await read(key.secret), [401, "TOKEN_REVOKED"]);
      assert.deepEqual(await write(key.token.id), [401, "TOKEN_REVOKED"]);
    });

    test("(e) the key's expiry: the next read and the next write are refused", async () => {
      const key = await issueFor("exa");
      await working(key);
      await app.db.collection(COLLECTIONS.apiTokens).updateOne({ _id: new ObjectId(key.token.id) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      assert.deepEqual(await read(key.secret), [401, "TOKEN_EXPIRED"]);
      assert.deepEqual(await write(key.token.id), [401, "TOKEN_EXPIRED"]);
    });

    test("no administrator bypass: a suspended (and, staged, a blocked) API administrator is refused every admin action and creation", async () => {
      const olgas = await issueFor("olga");
      const svc = service();
      const offboarded = [["adm2", () => p3("adm2", "suspend", { reason: "Synthetic leave" })]];
      if (mode === "staged") offboarded.push(["adm3", () => block("adm3")]);
      for (const [k, offboard] of offboarded) {
        const actor = await sessionActor(k);
        assert.equal(svc.isAdmin(actor), true, `${k} is still on JARC_API_ADMIN_OIDS`);
        assert.equal((await svc.listResponse(actor)).isKeyAdmin, true, "before: an administrator");
        await offboard();
        // Their own session no longer works at all...
        assert.ok([401, 403].includes((await as(k, "GET", "/api/v1/me/api-tokens")).status), `${k}: session refused`);
        // ...and the service refuses every power directly, whatever the session layer did.
        const refusal = async (work) => { try { await work(); return "allowed"; } catch (e) { return `${e.status} ${e.code}`; } };
        assert.equal(await refusal(() => svc.list(actor)), "403 FORBIDDEN", `${k}: list all`);
        assert.equal(await refusal(() => svc.listResponse(actor)), "403 FORBIDDEN");
        assert.equal(await refusal(() => svc.activity(actor)), "403 FORBIDDEN", "all activity");
        assert.equal(await refusal(() => svc.revoke(actor, new ObjectId(olgas.token.id))), "403 FORBIDDEN", "revoke another's key");
        assert.equal(await refusal(() => svc.requireKeyAdmin(actor)), "403 FORBIDDEN", "API Explorer");
        assert.equal(await refusal(() => svc.options(actor)), "403 API_KEY_CREATION_NOT_PERMITTED");
        assert.equal(await refusal(() => svc.create(actor, { name: "x", boardIds: [board.id], scopes: ["read"], expiresAt: inDays(30) })), "403 API_KEY_CREATION_NOT_PERMITTED");
        assert.equal(await refusal(() => svc.rotate(actor, new ObjectId(olgas.token.id), {})), "403 API_KEY_CREATION_NOT_PERMITTED");
        assert.equal(await svc.mayCreateKeys(actor), false);
      }
      assert.equal((await doc(olgas.token.id)).revokedAt, null, "the other person's key is untouched");
      assert.deepEqual(await read(olgas.secret), [200, null]);
    });
  });
}
