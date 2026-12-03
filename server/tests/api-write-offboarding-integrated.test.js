// External API WRITES after offboarding, through the REAL integrated release wiring: the real app (Entra sign-in, Employee
// Management P3 with the read-only fake directory, Account Management), the real /api/v1/external write routes, the real
// tokens.authorizeWrite, the real idempotency service and the real record service, on the in-memory FakeMongoClient. Write access
// comes from the real configuration (loadApiWriteConfig({ JARC_FEATURE_API_WRITE: "true" })) and the app's own "May create API
// keys" wiring (auth/accounts.js mayCreateApiKeys bound to the configured mode; no stub). Every key is a genuine read/write key
// (["read","records.write"]); every case uses a fresh owner and key. Synthetic people and invented IDs only.
//
// (0) baseline: create (201), update with expectedVersion (200) and archive (200) succeed. Then, each separately: (a) P3 suspend,
// (b) P3 revoke access, (c) Account Management block (staged), (d) the key's revocation, (e) its expiry (the clock moves past it),
// (f) the owner loses board write permission (Workspace role MEMBER -> VIEWER). The NEXT read and the NEXT create, update and
// archive get the intended code (never 405, never INSUFFICIENT_SCOPE), and nothing changes: the board's record count, the target
// record (version, values, archived), the activity count and the idempotency collection. (g) Under ACCOUNT_MANAGEMENT=off the block
// route doesn't exist and (a), (b), (d), (e), (f) still refuse.
const { test, describe, before, after, mock } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { createEmployees, profileId } = require("../src/employees");
const { EmployeeFakeClient, syntheticPeople, COLLECTION, DB_NAME, TEST_ID_KEY } = require("./support/employee-fake");
const { COLLECTIONS } = require("../src/db/bootstrap");
const { loadApiWriteConfig } = require("../src/config");

const KEY = crypto.randomBytes(32);
const WRITE = loadApiWriteConfig({ JARC_FEATURE_API_WRITE: "true" });
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "amount", label: "Amount", type: "number" }];
const RW = ["read", "records.write"];
const EMP = "/api/v1/admin/employees";
const PEOPLE = ["root", "ben", "sue", "rex", "bo", "kev", "exa", "fay"];
const DAY = 86400000;
const inDays = (n) => new Date(Date.now() + n * DAY).toISOString();

for (const mode of ["staged", "off"]) {
  describe(`integrated write refusals after offboarding, ACCOUNT_MANAGEMENT=${mode}`, () => {
    let issuer, P, app, employees, ws, board, ids = {};
    const clients = new Map();
    const browser = async (k) => { if (!clients.has(k)) { const c = new SessionClient(app.url, app.entra.appOrigin); assert.equal((await c.signIn(P[k])).status, 201, `sign-in ${k}`); clients.set(k, c); } return clients.get(k); };
    const as = async (k, m, u, b) => (await browser(k)).request(m, u, b);
    const service = () => app.dataLayer.services.apiTokens;
    const col = (name) => app.db.collection(name);
    // Under off only API administrators may create keys (the real wiring): the owner is one just while their key is issued (a
    // key's validity never depends on it). Under staged the owner's account is granted "May create API keys".
    const issueFor = async (k) => {
      if (mode === "off") service().adminObjectIds = Object.freeze([P[k].oid.toLowerCase()]);
      try {
        const res = await as(k, "POST", "/api/v1/me/api-tokens", { name: `Integrated key of ${k}`, workspaceId: ws.id, boardIds: [board.id], scopes: RW, expiresAt: inDays(1) });
        assert.equal(res.status, 201, res.text);
        assert.equal(res.body.token.access, "read_write", "a genuine read/write key");
        return { secret: res.body.secret, id: res.body.token.id };
      } finally { if (mode === "off") service().adminObjectIds = Object.freeze([]); }
    };
    const call = async (secret, url, { method = "GET", body, headers = {} } = {}) => {
      const init = { method, headers: { Authorization: `Bearer ${secret}`, ...headers } };
      if (body !== undefined) { init.body = JSON.stringify(body); init.headers["Content-Type"] = "application/json"; }
      const res = await fetch(`${app.url}/api/v1/external${url}`, init);
      const text = await res.text();
      const parsed = text ? JSON.parse(text) : null;
      return { status: res.status, code: parsed?.error?.code ?? null, body: parsed, text };
    };
    const read = (secret) => call(secret, `/boards/${board.id}/records`);
    const create = (secret, serial) => call(secret, `/boards/${board.id}/records`, { method: "POST", body: { values: { serial, amount: 1 } }, headers: { "Idempotency-Key": crypto.randomUUID() } });
    const update = (secret, rid, expectedVersion) => call(secret, `/records/${rid}`, { method: "PATCH", body: { expectedVersion, values: { amount: 99 } } });
    const archive = (secret, rid, expectedVersion) => call(secret, `/records/${rid}/archive`, { method: "POST", body: { expectedVersion } });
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
    // Everything a refused write must leave as it was.
    const snapshot = async (rid) => {
      const r = await col(COLLECTIONS.records).findOne({ _id: new ObjectId(rid) });
      return {
        records: await col(COLLECTIONS.records).countDocuments({ boardId: new ObjectId(board.id) }),
        target: { version: r.version, values: r.values, archived: r.archived, updatedAt: r.updatedAt?.toISOString?.() ?? null },
        activities: await col(COLLECTIONS.activities).countDocuments({}),
        idempotency: await col(COLLECTIONS.apiIdempotencyKeys).countDocuments({})
      };
    };
    // A fresh owner's key that works: it reads, and it creates the record the refused update/archive will target.
    const working = async (k) => {
      const key = await issueFor(k);
      assert.equal((await read(key.secret)).status, 200, "reads before");
      const made = await create(key.secret, `Target of ${k}`);
      assert.equal(made.status, 201, `writes before: ${made.text}`);
      return { ...key, rid: made.body.record.id, version: made.body.record.version };
    };
    // The next read and the next create, update and archive after offboarding: the intended codes, and no mutation at all.
    const refused = async (key, { read: readExpected, write: writeExpected }) => {
      const before = await snapshot(key.rid);
      const r = await read(key.secret);
      assert.deepEqual([r.status, r.code], readExpected, `read: ${r.text}`);
      for (const [label, attempt] of [["create", () => create(key.secret, "Must not exist")], ["update", () => update(key.secret, key.rid, key.version)], ["archive", () => archive(key.secret, key.rid, key.version)]]) {
        const w = await attempt();
        assert.deepEqual([w.status, w.code], writeExpected, `${label}: ${w.text}`);
        assert.notEqual(w.status, 405, label);
        assert.notEqual(w.code, "INSUFFICIENT_SCOPE", label);
        assert.deepEqual(await snapshot(key.rid), before, `${label}: nothing changed`);
      }
      assert.equal(await col(COLLECTIONS.records).countDocuments({ "values.serial": "Must not exist" }), 0);
    };

    before(async () => {
      issuer = await createTokenIssuer();
      P = Object.fromEntries(PEOPLE.map((k) => [k, issuer.person(`Synthetic Integrated ${k[0].toUpperCase()}${k.slice(1)}`, k === "root" ? { admin: true } : {})]));
      const docs = syntheticPeople(PEOPLE.length, { seed: `apiw-integrated-${mode}` });
      PEOPLE.forEach((k, i) => { docs[i].user_id = P[k].oid; docs[i].user_type = "Member"; docs[i].account_enabled = true; });
      const config = Object.defineProperty({ enabled: true, collection: COLLECTION, dbName: DB_NAME, tenantId: issuer.config.tenantId, viewerObjectIds: [], adminObjectIds: [P.root.oid], accessAdmin: true }, "uri", { value: "mongodb://directory.invalid", enumerable: false });
      employees = createEmployees({ config, createClient: () => new EmployeeFakeClient({ docs }), idKey: TEST_ID_KEY, logger: { info() {}, warn() {}, error() {} } });
      assert.equal(WRITE.enabled, true, "JARC_FEATURE_API_WRITE=true");
      app = await startEntraApp({
        issuer,
        ...(mode === "staged" ? { accounts: { mode: "staged", superAdmin: { tenantId: issuer.config.tenantId, objectId: P.root.oid } } } : {}),
        apiTokens: { key: KEY, issuePerHour: 1000, maxActive: 1000, write: WRITE },
        app: { employees }
      });
      service().adminObjectIds = Object.freeze([]);
      for (const k of PEOPLE) { await browser(k); ids[k] = (await col(COLLECTIONS.users).findOne({ entraObjectId: P[k].oid.toLowerCase() }) || await col(COLLECTIONS.users).findOne({ entraObjectId: P[k].oid }))._id; }
      if (mode === "staged") {
        assert.equal((await as("root", "POST", "/api/v1/accounts/bootstrap", { confirm: "I AM THE SUPER ADMIN" })).status, 200);
        for (const k of PEOPLE.filter((x) => x !== "root")) await col(COLLECTIONS.users).updateOne({ _id: ids[k] }, { $set: { account: { status: "active", role: "EDITOR", version: 1, apiKeys: true } } });
      }
      ws = (await as("root", "POST", "/api/v1/workspaces", { name: `Integrated offboarding ${mode}` })).body.workspace;
      for (const k of PEOPLE.filter((x) => x !== "root")) assert.equal((await as("root", "POST", `/api/v1/workspaces/${ws.id}/members`, { userId: ids[k].toHexString(), role: "MEMBER" })).status, 201, k);
      board = (await as("root", "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Integrated Board", columns: COLUMNS })).body.board;
    });
    after(async () => { await app?.close(); await employees?.close(); });

    test("(0) baseline: an authorized create (201, the record exists), update with expectedVersion (200) and archive (200)", async () => {
      const key = await issueFor("ben");
      const made = await create(key.secret, "Baseline row");
      assert.equal(made.status, 201, made.text);
      const rid = made.body.record.id;
      const stored = await col(COLLECTIONS.records).findOne({ _id: new ObjectId(rid) });
      assert.deepEqual([stored.boardId.toHexString(), stored.values.serial, stored.version, stored.archived], [board.id, "Baseline row", 1, false]);
      assert.equal(await col(COLLECTIONS.apiIdempotencyKeys).countDocuments({}) >= 1, true, "the idempotency service recorded the create");
      const upd = await update(key.secret, rid, 1);
      assert.deepEqual([upd.status, upd.body?.record?.version, upd.body?.record?.values?.amount], [200, 2, 99], upd.text);
      const arc = await archive(key.secret, rid, 2);
      assert.deepEqual([arc.status, arc.body?.record?.archived, arc.body?.record?.version], [200, true, 3], arc.text);
      const after = await col(COLLECTIONS.records).findOne({ _id: new ObjectId(rid) });
      assert.deepEqual([after.version, after.values.amount, after.archived], [3, 99, true]);
    });

    test("(a) Employee Management P3 suspend: next read and writes 403 TOKEN_OWNER_DISABLED; nothing changes", async () => {
      const key = await working("sue");
      await p3("sue", "suspend", { reason: "Synthetic leave" });
      await refused(key, { read: [403, "TOKEN_OWNER_DISABLED"], write: [403, "TOKEN_OWNER_DISABLED"] });
    });

    test("(b) Employee Management P3 revoke access: next read and writes 401 TOKEN_REVOKED; nothing changes", async () => {
      const key = await working("rex");
      await p3("rex", "revoke", { reason: "Synthetic offboarding", confirm: "REVOKE" });
      await refused(key, { read: [401, "TOKEN_REVOKED"], write: [401, "TOKEN_REVOKED"] });
    });

    if (mode === "staged") {
      test("(c) Account Management block (staged): next read and writes 403 TOKEN_OWNER_DISABLED; nothing changes", async () => {
        const key = await working("bo");
        await block("bo");
        await refused(key, { read: [403, "TOKEN_OWNER_DISABLED"], write: [403, "TOKEN_OWNER_DISABLED"] });
      });
    } else {
      test("(g) ACCOUNT_MANAGEMENT=off: the Account Management block route is unavailable (404) and the key keeps working", async () => {
        const key = await working("bo");
        const res = await as("root", "POST", `/api/v1/accounts/${ids.bo.toHexString()}/block`, { expectedVersion: 0, confirm: "BLOCK" });
        assert.equal(res.status, 404, res.text);
        assert.equal((await read(key.secret)).status, 200);
        assert.equal((await update(key.secret, key.rid, key.version)).status, 200, "not blocked: nothing happened to the account");
      });
    }

    test("(d) the key's revocation (by its owner): next read and writes 401 TOKEN_REVOKED; nothing changes", async () => {
      const key = await working("kev");
      assert.equal((await as("kev", "POST", `/api/v1/me/api-tokens/${key.id}/revoke`)).status, 200);
      await refused(key, { read: [401, "TOKEN_REVOKED"], write: [401, "TOKEN_REVOKED"] });
    });

    test("(e) the key's expiry (the clock moves past it): next read and writes 401 TOKEN_EXPIRED; nothing changes", async () => {
      const key = await working("exa");
      const stored = await col(COLLECTIONS.apiTokens).findOne({ _id: new ObjectId(key.id) });
      mock.timers.enable({ apis: ["Date"], now: stored.expiresAt.getTime() + 60000 });
      try {
        assert.ok(new Date() > stored.expiresAt, "the clock is past the key's expiry");
        await refused(key, { read: [401, "TOKEN_EXPIRED"], write: [401, "TOKEN_EXPIRED"] });
      } finally { mock.timers.reset(); }
      assert.equal((await col(COLLECTIONS.apiTokens).findOne({ _id: new ObjectId(key.id) })).expiresAt.getTime(), stored.expiresAt.getTime(), "expiry came from the clock, not an edited key");
    });

    test("(f) the owner loses write permission (Workspace role MEMBER -> VIEWER): reads still work, writes 403 WRITE_NOT_PERMITTED; nothing changes", async () => {
      const key = await working("fay");
      const changed = await col(COLLECTIONS.workspaceMembers).updateOne({ workspaceId: new ObjectId(ws.id), userId: ids.fay }, { $set: { role: "VIEWER" } });
      assert.equal(changed.matchedCount, 1);
      await refused(key, { read: [200, null], write: [403, "WRITE_NOT_PERMITTED"] });
    });
  });
}
