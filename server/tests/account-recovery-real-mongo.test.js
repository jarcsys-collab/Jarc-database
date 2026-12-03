// scripts/account-recovery.js on a REAL MongoDB: the isolated local test instance (loopback 127.0.0.1:27027 only; node
// scripts/migration-test-db.js start), in a throwaway database (jarc_migration_test_t<12 hex>) dropped afterwards. Proves the real
// multi-document transaction: the conditional account update, the sessions deletion, the audit entry and the account epoch commit
// together; a concurrent change to the account makes the apply refuse with NOTHING written; dry run and rerun write nothing; the
// CLI entry point (main) works end to end against the instance. Skipped when that instance isn't running. Never reads server/.env;
// synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto"), fs = require("fs"), net = require("net"), path = require("path");
const { MongoClient, ObjectId } = require("mongodb");
const { ensureDatabase, COLLECTIONS } = require("../src/db/bootstrap");
const { jarcAdminStatus } = require("../src/auth/accounts");
const recovery = require("../scripts/account-recovery");

const ENV_FILE = path.resolve(__dirname, "..", "..", ".env.migration-test");
function localUri() {
  if (process.env.JARC_MIGRATION_TEST_MONGODB_URI) return process.env.JARC_MIGRATION_TEST_MONGODB_URI;
  if (!fs.existsSync(ENV_FILE)) return null;
  const match = /^\s*JARC_MIGRATION_TEST_MONGODB_URI\s*=\s*(\S+)/m.exec(fs.readFileSync(ENV_FILE, "utf8"));
  return match ? match[1] : null;
}
const portOpen = () => new Promise((resolve) => { const s = net.connect({ host: "127.0.0.1", port: 27027 }); s.once("connect", () => { s.end(); resolve(true); }); s.once("error", () => resolve(false)); setTimeout(() => { s.destroy(); resolve(false); }, 1000); });
const TENANT = "0a0a0a0a-0000-4000-8000-0000000000aa";
const REASON = "Synthetic recovery drill (real MongoDB)";

describe("account-recovery on the local test MongoDB", { concurrency: false }, async () => {
  const uri = localUri();
  if (!uri || !(await portOpen())) { test("local test instance not running: SKIPPED, nothing proven here", { skip: true }, () => {}); return; }
  assert.match(uri, /^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//, "never anything but this machine");
  const dbName = `jarc_migration_test_t${crypto.randomBytes(6).toString("hex")}`;
  let client, db, ctx;
  const ids = { wrong: new ObjectId(), right: new ObjectId(), blk: new ObjectId(), other: new ObjectId() };
  const oid = (n) => `0c0c0c0c-0000-4000-8000-00000000000${n}`;
  const epoch = async () => Number((await db.collection(COLLECTIONS.counters).findOne({ _id: "liveAccountEpoch" }))?.value || 0);
  const snapshot = async () => JSON.stringify({ users: await db.collection(COLLECTIONS.users).find({}).sort({ _id: 1 }).toArray(), audit: await db.collection(COLLECTIONS.accountAudit).countDocuments({}), sessions: await db.collection(COLLECTIONS.sessions).countDocuments({}), members: await db.collection(COLLECTIONS.workspaceMembers).find({}).toArray(), tokens: await db.collection(COLLECTIONS.apiTokens).find({}).toArray(), epoch: await epoch() });
  const args = (over = {}) => ({ user: ids.wrong.toHexString(), expectRole: "SUPER_ADMIN", operator: "Synthetic Operator", reason: REASON, accountManagement: "staged", configuredIdentity: { tenantId: TENANT, objectId: oid(2) }, entraAdminRoleRemoved: true, apply: false, expectedVersion: null, confirm: null, ...over });
  // The server's variables as `railway run` would inject them (synthetic): staged, identity = the right person (oid 2).
  const ENV = { NODE_ENV: "production", DATA_STORE: "mongodb", MONGODB_URI: "mongodb://fake.invalid", MONGODB_DB_NAME: "jarc_database", AUTH_MODE: "entra", ENTRA_TENANT_ID: TENANT, ENTRA_SPA_CLIENT_ID: "22222222-2222-2222-2222-222222222222", ENTRA_REDIRECT_URI: "https://jarc.example.invalid/", ACCOUNT_MANAGEMENT: "staged", JARC_SUPER_ADMIN_TENANT_ID: TENANT, JARC_SUPER_ADMIN_OBJECT_ID: oid(2) };
  const rr = (c, over = {}, envOver = {}) => recovery.run(c, args(over), undefined, { ...ENV, ...envOver });

  before(async () => {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    db = client.db(dbName);
    await ensureDatabase(db);
    ctx = { db, withTransaction: async (fn) => { const s = client.startSession(); try { return await s.withTransaction(() => fn(s), { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } }); } finally { await s.endSession(); } } };
    const now = new Date(), seen = new Date(now - 3600000);
    const user = (id, n, name, account, extra = {}) => ({ _id: id, source: "entra", tenantId: TENANT, entraObjectId: oid(n), displayName: name, status: "active", createdAt: now, ...(account ? { account } : {}), ...extra });
    await db.collection(COLLECTIONS.users).insertMany([
      user(ids.wrong, 1, "Synthetic Wrong", { status: "active", role: "SUPER_ADMIN", version: 4, apiKeys: true, bootstrap: true }, { adminRoleSeenAt: seen }),
      user(ids.right, 2, "Synthetic Right", { status: "pending", role: null, version: 1 }, { adminRoleSeenAt: seen }),
      user(ids.blk, 3, "Synthetic Blk", { status: "blocked", role: "EDITOR", version: 3 }),
      user(ids.other, 4, "Synthetic Other", { status: "active", role: "EDITOR", version: 2 })
    ]);
    const session = (userId) => ({ _id: new ObjectId(), userId, secretHash: crypto.randomBytes(16).toString("hex"), createdAt: now, expiresAt: new Date(+now + 3600000) });
    await db.collection(COLLECTIONS.sessions).insertMany([session(ids.wrong), session(ids.wrong), session(ids.other)]);
    const token = (ownerUserId) => ({ _id: new ObjectId(), publicId: `synthetic-${crypto.randomBytes(8).toString("hex")}`, ownerUserId, revokedAt: null, expiresAt: new Date(+now + 86400000) });
    await db.collection(COLLECTIONS.apiTokens).insertMany([token(ids.wrong), token(ids.blk)]);
  });
  // The test user can't dropDatabase (readWriteAnyDatabase): this run's own throwaway database is emptied collection by collection
  // (an empty database disappears). Never another database.
  after(async () => {
    if (!client) return;
    if (db?.databaseName === dbName && /^jarc_migration_test_t[0-9a-f]{12}$/.test(dbName)) for (const c of await db.listCollections({}, { nameOnly: true }).toArray()) await db.collection(c.name).drop().catch(() => {});
    await client.close();
  });

  test("dry run and refusals write nothing", async () => {
    let before = await snapshot();
    for (const over of [{}, { apply: true, expectedVersion: 4, confirm: recovery.confirmPhrase(ids.wrong.toHexString()) }]) {
      const r = await rr(ctx, over);
      assert.deepEqual([r.exitCode, r.output.refusals, r.output.activeKeysOwned], [1, ["ACTIVE_KEYS_REMAIN"], 1], "keys first, no override");
    }
    assert.equal(await snapshot(), before);
    // An API administrator revokes the target's key (the runbook step before the script; done directly here).
    await db.collection(COLLECTIONS.apiTokens).updateOne({ ownerUserId: ids.wrong }, { $set: { revokedAt: new Date() } });
    before = await snapshot();
    const dry = await rr(ctx);
    assert.deepEqual([dry.exitCode, dry.output.eligible, dry.output.accountVersion, dry.output.sessions, dry.output.activeKeysOwned, dry.output.apiKeysGrant, dry.output.adminRoleRecordedAsHeld, dry.output.targetTenantMatchesEntra], [0, true, 4, 2, 0, true, true, true]);
    for (const [over, codeName, envOver] of [[{ user: ids.blk.toHexString() }, "TARGET_NOT_ACTIVE_SUPER_ADMIN"], [{ accountManagement: "enforced" }, "ACCOUNT_MANAGEMENT_NOT_STAGED", { ACCOUNT_MANAGEMENT: undefined }], [{ configuredIdentity: { tenantId: TENANT, objectId: oid(1) } }, "CONFIGURED_IDENTITY_IS_TARGET", { JARC_SUPER_ADMIN_OBJECT_ID: oid(1) }], [{}, "CONFIGURED_IDENTITY_FLAG_DISAGREES", { JARC_SUPER_ADMIN_OBJECT_ID: oid(1) }], [{ apply: true, expectedVersion: 3, confirm: recovery.confirmPhrase(ids.wrong.toHexString()) }, "VERSION_MISMATCH"]]) {
      const r = await rr(ctx, over, envOver);
      assert.equal(r.exitCode, 1);
      assert.ok(r.output.refusals.includes(codeName), codeName);
    }
    assert.equal(await snapshot(), before);
  });

  test("a change committed between the checks and the update makes the transaction refuse: nothing written (rolled back)", async () => {
    const before = await snapshot();
    let raced = false;
    const racing = { db, withTransaction: async (fn) => {
      if (!raced) { raced = true; await db.collection(COLLECTIONS.users).updateOne({ _id: ids.wrong }, { $set: { "account.version": 5 } }); }
      return ctx.withTransaction(fn);
    } };
    const r = await rr(racing, { apply: true, expectedVersion: 4, confirm: recovery.confirmPhrase(ids.wrong.toHexString()) });
    assert.equal(r.exitCode, 1);
    assert.ok(r.output.refusals.includes("VERSION_MISMATCH"));
    const after = JSON.parse(await snapshot()), was = JSON.parse(before);
    assert.deepEqual([after.audit, after.sessions, after.epoch], [was.audit, was.sessions, was.epoch], "no audit entry, sessions kept, epoch unchanged");
    const u = await db.collection(COLLECTIONS.users).findOne({ _id: ids.wrong });
    assert.deepEqual([u.account.status, u.account.role, u.account.apiKeys], ["active", "SUPER_ADMIN", true]);
    await db.collection(COLLECTIONS.users).updateOne({ _id: ids.wrong }, { $set: { "account.version": 4 } }); // back to the seeded state
  });

  test("apply through the CLI entry point: one real transaction; only the target changes; rerun is idempotent", async () => {
    const others = JSON.stringify(await db.collection(COLLECTIONS.users).find({ _id: { $ne: ids.wrong } }).sort({ _id: 1 }).toArray());
    const tokens = JSON.stringify(await db.collection(COLLECTIONS.apiTokens).find({}).toArray());
    const e0 = await epoch();
    const common = ["--user", ids.wrong.toHexString(), "--expect-role", "SUPER_ADMIN", "--operator", "Synthetic Operator", "--reason", REASON, "--account-management", "staged", "--configured-identity", `${TENANT}:${oid(2)}`, "--entra-admin-role-removed"];
    const argv = [...common, "--local", "--db", dbName];
    const lines = [];
    // A throwaway database is reachable only through --local (the local test instance, loopback only). --uri-env is bound to the
    // environment's own MONGODB_URI / MONGODB_DB_NAME and refuses it before connecting (nothing written).
    const env = { ...ENV, RECOVERY_TEST_URI: uri };
    const local = () => uri;
    const before0 = await snapshot();
    assert.equal(await recovery.main([...common, "--uri-env", "RECOVERY_TEST_URI", "--db", dbName, "--remote-confirm", dbName, "--apply", "--expected-version", "4", "--confirm", recovery.confirmPhrase(ids.wrong.toHexString())], (s) => lines.push(s), env, local), 1);
    assert.deepEqual(JSON.parse(lines.pop()).refusals, ["CONNECTION_DIFFERS_FROM_CONFIG", "DATABASE_DIFFERS_FROM_CONFIG", "REMOTE_CONFIRM_MISMATCH"]);
    assert.equal(await snapshot(), before0, "refused: nothing written");
    assert.equal(await recovery.main([...argv, "--apply", "--expected-version", "4", "--confirm", recovery.confirmPhrase(ids.wrong.toHexString())], (s) => lines.push(s), env, local), 0, lines.join("\n"));
    const out = JSON.parse(lines.pop());
    assert.deepEqual(out.connection, { local: true, mongodbConfigured: false, connectionMatchesConfig: false, databaseMatchesConfig: false, loopback: true, remoteConfirmed: false });
    assert.deepEqual([out.applied, out.sessionsEnded, out.adminRoleObservationCleared, out.auditEntriesWritten], [true, 2, true, 1]);
    assert.ok(!JSON.stringify(out).includes(ids.wrong.toHexString()) && !JSON.stringify(out).includes("Synthetic Wrong"), "no IDs or names");
    const u = await db.collection(COLLECTIONS.users).findOne({ _id: ids.wrong });
    assert.deepEqual([u.account.status, u.account.role, u.account.apiKeys, u.account.version, u.status], ["pending", null, false, 5, "active"]);
    assert.equal(jarcAdminStatus({ user: u }), "not_seen", "no stored Super Admin, no held JARC.Admin observation");
    assert.equal(await db.collection(COLLECTIONS.sessions).countDocuments({ userId: ids.wrong }), 0);
    assert.equal(await db.collection(COLLECTIONS.sessions).countDocuments({ userId: ids.other }), 1, "other people's sessions kept");
    assert.equal(await epoch(), e0 + 1);
    const entries = await db.collection(COLLECTIONS.accountAudit).find({ action: recovery.ACTION }).toArray();
    assert.equal(entries.length, 1);
    assert.deepEqual([entries[0].actorUserId, entries[0].actorName, entries[0].source, entries[0].reason], [null, "Synthetic Operator", "operator_script", REASON]);
    assert.equal(JSON.stringify(await db.collection(COLLECTIONS.users).find({ _id: { $ne: ids.wrong } }).sort({ _id: 1 }).toArray()), others, "no other user (the blocked one included) touched");
    assert.equal(JSON.stringify(await db.collection(COLLECTIONS.apiTokens).find({}).toArray()), tokens, "keys untouched");
    // Rerun (dry run and apply): already removed, nothing written.
    const before = await snapshot();
    for (const extra of [[], ["--apply", "--expected-version", "4", "--confirm", recovery.confirmPhrase(ids.wrong.toHexString())]]) {
      assert.equal(await recovery.main([...argv, ...extra], (s) => lines.push(s), env, local), 0);
      assert.equal(JSON.parse(lines.pop()).alreadyRemoved, true);
    }
    assert.equal(await snapshot(), before);
  });
});
