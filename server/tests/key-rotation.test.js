// Key rotation for two stored secrets, with SYNTHETIC keys made here (crypto.randomBytes) and the fake database only:
//   A) JARC_API_TOKEN_KEY_PREVIOUS: tokens stored under the retired key keep working and are re-hashed under the current key;
//      EMPLOYEE_ID_KEY keeps profile IDs stable (or not) independently of the API token key.
//   B) GOOGLE_DRIVE_TOKEN_KEY_PREVIOUS: the stored Drive refresh token is read with the retired key and re-encrypted.
// Unset, both behave exactly as before (a03345c). Never a real key, token, database or Google call.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient, entraEnv } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FakeMongoClient } = require("./support/fake-mongo");
const { ENV: DRIVE_ENV } = require("./support/mock-google-drive");
const { ENV: MONDAY_ENV } = require("./support/mock-monday");
const { loadConfig, loadGoogleDriveConfig, loadMondayConfig, ConfigError } = require("../src/config");
const { generateToken, digestOf, keyIdOf } = require("../src/auth/api-token");
const { ApiTokenService } = require("../src/services/api-token-service");
const { Access } = require("../src/auth/access");
const { ApiTokenRepository } = require("../src/repositories/mongo/api-token-repository");
const { IntegrationRepository } = require("../src/repositories/mongo/integration-repository");
const { GoogleDriveService } = require("../src/integrations/google-drive/service");
const { encrypt, decrypt } = require("../src/integrations/monday/secrets");
const { profileId } = require("../src/employees/ids");
const keyStatus = require("../scripts/api-token-key-status");
const driveScript = require("../scripts/drive-token-reencrypt");

const OLD = crypto.randomBytes(32), NEW = crypto.randomBytes(32), OTHER = crypto.randomBytes(32);
const b64 = (key) => key.toString("base64");
const quiet = { log() {}, error() {}, warn() {} };
const inDays = (n) => new Date(Date.now() + n * 86400000);
const freshDb = () => new FakeMongoClient().db("jarc_database");

// ---------------------------------------------------------------- A) API token key
describe("API token key rotation: configuration", () => {
  const on = (extra = {}) => entraEnv({ JARC_FEATURE_API_TOKENS: "true", JARC_API_TOKEN_KEY: b64(NEW), ...extra });
  const fails = (env, pattern) => assert.throws(() => loadConfig(env), (e) => e instanceof ConfigError && pattern.test(e.message));
  test("unset: no previous key (behaviour of a03345c)", () => {
    const c = loadConfig(on());
    assert.equal(c.apiTokens.previousKey, null);
    assert.ok(c.apiTokens.key.equals(NEW));
  });
  test("set: accepted, hidden from keys and JSON", () => {
    const c = loadConfig(on({ JARC_API_TOKEN_KEY_PREVIOUS: b64(OLD) }));
    assert.ok(c.apiTokens.previousKey.equals(OLD));
    assert.ok(!Object.keys(c.apiTokens).includes("previousKey"));
    const dump = JSON.stringify(c);
    for (const key of [OLD, NEW]) { assert.ok(!dump.includes(b64(key))); assert.ok(!dump.includes(key.toString("hex"))); }
  });
  test("previous == current, wrong length, or without a current key: startup stops", () => {
    fails(on({ JARC_API_TOKEN_KEY_PREVIOUS: b64(NEW) }), /JARC_API_TOKEN_KEY_PREVIOUS must differ from JARC_API_TOKEN_KEY/);
    fails(on({ JARC_API_TOKEN_KEY_PREVIOUS: "c2hvcnQ=" }), /JARC_API_TOKEN_KEY_PREVIOUS must be 32 random bytes/);
    fails(entraEnv({ JARC_API_TOKEN_KEY_PREVIOUS: b64(OLD) }), /JARC_API_TOKEN_KEY_PREVIOUS needs JARC_API_TOKEN_KEY/);
    // The service refuses the same mistakes when wired directly.
    const service = new ApiTokenService({ repos: {}, connection: null, logger: quiet });
    assert.throws(() => service.configure({ key: NEW, previousKey: Buffer.from(NEW), access: new Access({}), tenantId: "t" }), /different 32-byte key/);
    assert.throws(() => service.configure({ key: NEW, previousKey: Buffer.alloc(16), access: new Access({}), tenantId: "t" }), /different 32-byte key/);
  });
});

describe("API token key rotation: verify", () => {
  // The real repository on the fake database; the service with the given keys.
  function setup({ key = NEW, previousKey = OLD, rehashSettleMs = 0 } = {}) {
    const db = freshDb(), repo = new ApiTokenRepository(db);
    const service = new ApiTokenService({ repos: { apiTokens: repo }, connection: null, logger: quiet }).configure({ key, previousKey, access: new Access({}), tenantId: "t", rehashSettleMs });
    const seen = [];
    const digestWith = service.digestWith.bind(service);
    service.digestWith = (k, token) => { seen.push(k.equals(NEW) ? "new" : k.equals(OLD) ? "old" : "other"); return digestWith(k, token); };
    return { db, repo, service, seen };
  }
  async function storeToken(repo, key, extra = {}) {
    const { publicId, token, digest } = generateToken(key);
    const doc = { _id: new ObjectId(), publicId, digest, name: "Synthetic integration", ownerUserId: new ObjectId(), workspaceId: new ObjectId(), boardIds: [], scopes: ["read"], createdAt: new Date(), expiresAt: inDays(30), revokedAt: null, lastUsedAt: null, requestCount: 0, ...extra };
    await repo.insert(doc);
    return { token, doc };
  }
  const audits = (db) => db.collection("apiTokenAudit").find({}).toArray();
  const stored = (db, id) => db.collection("apiTokens").findOne({ _id: id });

  test("a token stored under the previous key works, is re-hashed under the current key, and audited once without secrets", async () => {
    const { db, repo, service } = setup();
    const { token, doc } = await storeToken(repo, OLD);
    const verified = await service.verify(token);
    assert.equal(String(verified._id), String(doc._id));
    const after_ = await stored(db, doc._id);
    assert.equal(after_.digest, digestOf(NEW, token));
    assert.equal(after_.digestKeyId, keyIdOf(NEW));
    const entries = await audits(db);
    assert.deepEqual(entries.map((e) => e.action), ["token.rehashed"]);
    assert.equal(entries[0].expiresAt, undefined, "a lifecycle entry: kept");
    const text = JSON.stringify(entries);
    for (const secret of [token, doc.digest, after_.digest, b64(OLD), b64(NEW)]) assert.ok(!text.includes(secret));
    // Next use: the current key matches, nothing more is written.
    await service.verify(token);
    assert.equal((await audits(db)).length, 1);
  });

  test("concurrent first uses re-hash once (conditional update), and every request is authenticated", async () => {
    const { db, repo, service } = setup();
    const { token, doc } = await storeToken(repo, OLD);
    const results = await Promise.all(Array.from({ length: 6 }, () => service.verify(token)));
    assert.ok(results.every((r) => String(r._id) === String(doc._id)));
    assert.equal((await stored(db, doc._id)).digest, digestOf(NEW, token));
    assert.equal((await audits(db)).filter((e) => e.action === "token.rehashed").length, 1);
    // The repository's own guard: a stale old digest changes nothing.
    assert.equal(await repo.rehashDigest(doc._id, doc.digest, digestOf(NEW, token), keyIdOf(NEW)), false);
  });

  test("current-key tokens are unaffected (no write, no audit)", async () => {
    const { db, repo, service } = setup();
    const { token, doc } = await storeToken(repo, NEW, { digestKeyId: keyIdOf(NEW) });
    await service.verify(token);
    assert.equal((await stored(db, doc._id)).digest, doc.digest);
    assert.equal((await audits(db)).length, 0);
  });

  test("timing: with a previous key, both digests are worked out for every presented token (match, unknown, wrong)", async () => {
    const { repo, service, seen } = setup();
    const { token } = await storeToken(repo, NEW);
    await service.verify(token);
    assert.deepEqual(seen.splice(0), ["new", "old"], "current-key match");
    const unknown = generateToken(NEW).token;
    await assert.rejects(service.verify(unknown), (e) => e.status === 401 && e.code === "INVALID_TOKEN");
    assert.deepEqual(seen.splice(0), ["new", "old"], "no document");
    const wrong = token.slice(0, -4) + (token.endsWith("AAAA") ? "BBBB" : "AAAA");
    await assert.rejects(service.verify(wrong), (e) => e.status === 401 && e.code === "INVALID_TOKEN");
    assert.deepEqual(seen.splice(0), ["new", "old"], "wrong secret");
  });

  test("unset previous key: one digest, and an old-key token is 401 exactly as before", async () => {
    const { db, repo, service, seen } = setup({ previousKey: null });
    const { token, doc } = await storeToken(repo, OLD);
    await assert.rejects(service.verify(token), (e) => e.status === 401 && e.code === "INVALID_TOKEN");
    assert.deepEqual(seen, ["new"]);
    assert.equal((await stored(db, doc._id)).digest, doc.digest);
  });

  test("unknown token and wrong secret stay 401 with a previous key; a token under neither key is 401 and untouched", async () => {
    const { db, repo, service } = setup();
    await assert.rejects(service.verify(generateToken(OLD).token), (e) => e.status === 401 && e.code === "INVALID_TOKEN");
    const { token, doc } = await storeToken(repo, OTHER);
    await assert.rejects(service.verify(token), (e) => e.status === 401 && e.code === "INVALID_TOKEN");
    assert.equal((await stored(db, doc._id)).digest, doc.digest);
    assert.deepEqual((await audits(db)).map((e) => e.action), ["token.auth_failed"]);
  });

  test("revoked or expired tokens on the previous key are refused as before and not re-hashed", async () => {
    const { db, repo, service } = setup();
    const revoked = await storeToken(repo, OLD, { revokedAt: new Date() });
    await assert.rejects(service.verify(revoked.token), (e) => e.code === "TOKEN_REVOKED");
    const expired = await storeToken(repo, OLD, { expiresAt: new Date(Date.now() - 1000) });
    await assert.rejects(service.verify(expired.token), (e) => e.code === "TOKEN_EXPIRED");
    assert.equal((await stored(db, revoked.doc._id)).digest, revoked.doc.digest);
    assert.equal((await stored(db, expired.doc._id)).digest, expired.doc.digest);
  });

  test("a Fabric token is re-hashed too, and its audit entry carries product fabric", async () => {
    const { db, repo, service } = setup();
    const { token, doc } = await storeToken(repo, OLD, { product: "fabric", workspaceId: undefined, scopes: ["fabric.sales.read"] });
    await service.verify(token);
    assert.equal((await stored(db, doc._id)).digest, digestOf(NEW, token));
    const [entry] = await audits(db);
    assert.equal(entry.action, "token.rehashed"); assert.equal(entry.product, "fabric");
  });

  test("a failing save doesn't refuse the request (the token is still valid); the next use tries again", async () => {
    const { db, repo, service } = setup();
    const { token, doc } = await storeToken(repo, OLD);
    const real = repo.rehashDigest.bind(repo);
    repo.rehashDigest = async () => { throw Object.assign(new Error("synthetic"), { name: "MongoNetworkError" }); };
    assert.equal(String((await service.verify(token))._id), String(doc._id));
    assert.equal((await stored(db, doc._id)).digest, doc.digest);
    repo.rehashDigest = real;
    await service.verify(token);
    assert.equal((await stored(db, doc._id)).digest, digestOf(NEW, token));
  });

  test("settle window after start: a previous-key token is authenticated but not re-hashed (no write, no audit) until it ends", async () => {
    const { db, repo, service } = setup({ rehashSettleMs: 10 * 60 * 1000 });
    const { token, doc } = await storeToken(repo, OLD);
    assert.equal(String((await service.verify(token))._id), String(doc._id));
    assert.equal((await stored(db, doc._id)).digest, digestOf(OLD, token), "an overlapping old-key instance still accepts it");
    assert.equal((await audits(db)).length, 0);
    // Meanwhile a single-key old instance (previous key unset, the code being replaced) keeps working on the same database.
    const oldInstance = new ApiTokenService({ repos: { apiTokens: repo }, connection: null, logger: quiet }).configure({ key: OLD, access: new Access({}), tenantId: "t" });
    assert.equal(String((await oldInstance.verify(token))._id), String(doc._id));
    service.rehashAfter = 0; // the window has passed
    await service.verify(token);
    assert.equal((await stored(db, doc._id)).digest, digestOf(NEW, token));
    assert.equal((await audits(db)).filter((a) => a.action === "token.rehashed").length, 1);
  });
  test("default settle window is 10 minutes (production never configures it)", () => {
    const service = new ApiTokenService({ repos: { apiTokens: new ApiTokenRepository(freshDb()) }, connection: null, logger: quiet });
    const before_ = Date.now();
    service.configure({ key: NEW, previousKey: OLD, access: new Access({}), tenantId: "t" });
    assert.ok(service.rehashAfter >= before_ + 10 * 60 * 1000 && service.rehashAfter <= Date.now() + 10 * 60 * 1000);
  });

  test("rollback matrix on one stored database (single-key code = previous key unset)", async () => {
    const { repo, service } = setup();
    const rehashed = await storeToken(repo, OLD), untouched = await storeToken(repo, OLD);
    await service.verify(rehashed.token); // now on NEW
    const single = (key) => setup({ key, previousKey: null }).service;
    const asRollback = async (key, token) => { const s = single(key); s.repos = { apiTokens: repo }; return s.verify(token).then(() => "ok", (e) => e.status); };
    assert.equal(await asRollback(NEW, rehashed.token), "ok", "a03345c + NEW key: re-hashed token works");
    assert.equal(await asRollback(NEW, untouched.token), 401, "a03345c + NEW key: not yet re-hashed token fails");
    assert.equal(await asRollback(OLD, rehashed.token), 401, "a03345c + OLD key: re-hashed token fails");
    assert.equal(await asRollback(OLD, untouched.token), "ok", "a03345c + OLD key: not yet re-hashed token works");
    assert.equal(await service.verify(untouched.token).then(() => "ok"), "ok", "this code with both keys: everything works");
  });

  test("new tokens record digestKeyId; the status script counts live tokens by key without writing", async () => {
    const { db, repo, service } = setup();
    const issued = service.newDocument({ name: "n", ownerUserId: new ObjectId(), workspaceIds: [new ObjectId()], boardIds: [], expiresAt: inDays(5), now: new Date() });
    assert.equal(issued.doc.digestKeyId, keyIdOf(NEW));
    await repo.insert(issued.doc);
    await storeToken(repo, OLD); // legacy (no digestKeyId)
    const viaPrevious = await storeToken(repo, OLD); await service.verify(viaPrevious.token); // now current
    await storeToken(repo, OLD, { digestKeyId: keyIdOf(OLD) }); // previous
    await storeToken(repo, OLD, { digestKeyId: keyIdOf(OLD), product: "fabric" });
    await storeToken(repo, OLD, { revokedAt: new Date() }); // not live
    const before_ = JSON.stringify(await db.collection("apiTokens").find({}).toArray());
    const lines = [];
    const counts = await keyStatus.main({ MONGODB_URI: "mongodb://fake.invalid", MONGODB_DB_NAME: "jarc_database", JARC_API_TOKEN_KEY: b64(NEW), JARC_API_TOKEN_KEY_PREVIOUS: b64(OLD) }, { createClient: () => ({ connect: async () => {}, db: () => db, close: async () => {} }), log: (l) => lines.push(l) });
    assert.deepEqual(counts.board, { current: 2, previous: 1, legacy: 1, other: 0, total: 4 });
    assert.deepEqual(counts.fabric, { current: 0, previous: 1, legacy: 0, other: 0, total: 1 });
    assert.equal(JSON.stringify(await db.collection("apiTokens").find({}).toArray()), before_, "read-only");
    assert.ok(!lines.join("\n").includes(b64(NEW)) && !lines.join("\n").includes(keyIdOf(NEW)), "no key or key ID printed");
  });
});

describe("API token key rotation: the real app", () => {
  let issuer;
  before(async () => { issuer = await createTokenIssuer(); });
  test("wired from the app's settings: an old-key token keeps working through the external API after the key changes", async () => {
    const fake = new FakeMongoClient();
    const oldApp = await startEntraApp({ issuer, fake, apiTokens: { key: OLD, issuePerHour: 1000, maxActive: 1000 } });
    const admin = issuer.person("Rota Admin", { admin: true });
    const client = new SessionClient(oldApp.url, oldApp.entra.appOrigin); assert.equal((await client.signIn(admin)).status, 201);
    oldApp.dataLayer.services.apiTokens.adminObjectIds = Object.freeze([admin.oid.toLowerCase()]);
    const ws = (await client.request("POST", "/api/v1/workspaces", { name: "Rotation" })).body.workspace;
    const board = (await client.request("POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Rot", columns: [{ key: "serial", label: "Item", type: "text", required: true }] })).body.board;
    const created = await client.request("POST", "/api/v1/me/api-tokens", { name: "Synthetic", workspaceId: ws.id, boardIds: [board.id], scopes: ["read"], expiresAt: inDays(10).toISOString() });
    assert.equal(created.status, 201);
    const secret = created.body.secret;
    await oldApp.close();

    const call = async (target) => (await fetch(`${target.url}/api/v1/external/me`, { headers: { Authorization: `Bearer ${secret}` } })).status;
    // Default settle window: an old-key token works but is NOT re-hashed yet (an overlapping old instance would still accept it).
    const settling = await startEntraApp({ issuer, fake, apiTokens: { key: NEW, previousKey: OLD, issuePerHour: 1000 } });
    assert.equal(await call(settling), 200);
    assert.equal((await settling.db.collection("apiTokens").findOne({})).digest, digestOf(OLD, secret), "not re-hashed during the settle window");
    await settling.close();
    const rotated = await startEntraApp({ issuer, fake, apiTokens: { key: NEW, previousKey: OLD, issuePerHour: 1000, rehashSettleMs: 0 } });
    assert.equal(await call(rotated), 200);
    const doc = await rotated.db.collection("apiTokens").findOne({});
    assert.equal(doc.digest, digestOf(NEW, secret));
    await rotated.close();
    const newOnly = await startEntraApp({ issuer, fake, apiTokens: { key: NEW, issuePerHour: 1000 } });
    assert.equal(await call(newOnly), 200, "after re-hash, the new key alone (a03345c with the NEW key) works");
    await newOnly.close();
  });
});

describe("EMPLOYEE_ID_KEY", () => {
  const OID = "00000000-0000-4000-8000-0000000000c3";
  const on = (extra = {}) => entraEnv({ JARC_FEATURE_EMPLOYEES: "true", EMPLOYEE_DIRECTORY_COLLECTION: "DirectorySnapshot", FABRIC_MONGODB_URI: "mongodb://directory.invalid", FABRIC_MONGODB_DB_NAME: "SyntheticDirectoryDb", ...extra });
  test("unset: the profile ID key is JARC_API_TOKEN_KEY (unchanged behaviour)", () => {
    const c = loadConfig(on({ JARC_API_TOKEN_KEY: b64(OLD) }));
    assert.ok(c.employees.idKey.equals(OLD));
    assert.equal(profileId(c.employees.idKey, OID), profileId(OLD, OID));
  });
  test("pinned to the old value: profile IDs stay the same while JARC_API_TOKEN_KEY rotates", () => {
    const before_ = loadConfig(on({ JARC_API_TOKEN_KEY: b64(OLD) }));
    const after_ = loadConfig(on({ JARC_API_TOKEN_KEY: b64(NEW), JARC_API_TOKEN_KEY_PREVIOUS: b64(OLD), JARC_FEATURE_API_TOKENS: "true", EMPLOYEE_ID_KEY: b64(OLD) }));
    assert.equal(profileId(after_.employees.idKey, OID), profileId(before_.employees.idKey, OID));
    assert.ok(after_.apiTokens.key.equals(NEW));
    // Without the pin, a rotation changes them (the deliberate "rotate both" choice).
    const unpinned = loadConfig(on({ JARC_API_TOKEN_KEY: b64(NEW) }));
    assert.notEqual(profileId(unpinned.employees.idKey, OID), profileId(OLD, OID));
  });
  test("its own key works without JARC_API_TOKEN_KEY; a bad value stops startup even while the directory is off; never serialised", () => {
    const c = loadConfig(on({ EMPLOYEE_ID_KEY: b64(OTHER) }));
    assert.ok(c.employees.idKey.equals(OTHER));
    assert.ok(!JSON.stringify(c).includes(b64(OTHER)));
    assert.throws(() => loadConfig(entraEnv({ EMPLOYEE_ID_KEY: "c2hvcnQ=" })), /EMPLOYEE_ID_KEY must be 32 random bytes/);
    assert.throws(() => loadConfig(on({})), /needs .*JARC_API_TOKEN_KEY/);
  });
});

// ---------------------------------------------------------------- B) Google Drive token key
describe("Google Drive token key rotation", () => {
  const driveConfig = (extra = {}) => loadGoogleDriveConfig({ ...DRIVE_ENV, GOOGLE_DRIVE_TOKEN_KEY: b64(NEW), ...extra }, "production", "entra");
  // A Google token endpoint that only knows one synthetic refresh token.
  function google() {
    const seen = [];
    const fetch = async (url, init) => {
      if (!String(url).startsWith("https://oauth2.googleapis.com/token")) throw new Error(`unexpected ${url}`);
      const body = new URLSearchParams(init.body); seen.push(body.get("refresh_token"));
      return new Response(JSON.stringify(body.get("refresh_token") === "rt-synthetic" ? { access_token: "at-synthetic", expires_in: 3600 } : { error: "invalid_grant" }), { status: body.get("refresh_token") === "rt-synthetic" ? 200 : 400, headers: { "Content-Type": "application/json" } });
    };
    return { fetch, seen };
  }
  async function setup({ storedWith, config = driveConfig({ GOOGLE_DRIVE_TOKEN_KEY_PREVIOUS: b64(OLD) }), rewriteSettleMs = 0, db = freshDb(), seed = true }) {
    const repo = new IntegrationRepository(db), g = google();
    if (seed) await repo.set("google-drive", { status: "connected", folderId: "folder-synthetic", refreshToken: encrypt("rt-synthetic", storedWith) });
    const drive = new GoogleDriveService({ repos: { integrations: repo }, config, fetch: g.fetch, logger: quiet, sleep: async () => {}, rewriteSettleMs });
    return { db, repo, drive, g, rec: () => repo.get("google-drive") };
  }

  test("configuration: optional, must differ, hidden", () => {
    assert.equal(driveConfig().previousTokenKey, null);
    const c = driveConfig({ GOOGLE_DRIVE_TOKEN_KEY_PREVIOUS: b64(OLD) });
    assert.ok(c.previousTokenKey.equals(OLD));
    assert.ok(!Object.keys(c).includes("previousTokenKey") && !JSON.stringify(c).includes(b64(OLD)));
    assert.throws(() => driveConfig({ GOOGLE_DRIVE_TOKEN_KEY_PREVIOUS: b64(NEW) }), /must differ/);
    assert.throws(() => driveConfig({ GOOGLE_DRIVE_TOKEN_KEY_PREVIOUS: "c2hvcnQ=" }), /32 random bytes/);
  });

  test("stored under the previous key: refresh works and the token is re-encrypted with the current key", async () => {
    const { drive, g, rec } = await setup({ storedWith: OLD });
    assert.equal(await drive.accessToken(), "at-synthetic");
    assert.deepEqual(g.seen, ["rt-synthetic"]);
    const box = (await rec()).refreshToken;
    assert.equal(decrypt(box, NEW), "rt-synthetic");
    assert.throws(() => decrypt(box, OLD));
    assert.equal((await rec()).status, "connected");
  });

  test("stored under the current key: nothing is rewritten", async () => {
    const { drive, rec } = await setup({ storedWith: NEW });
    const before_ = (await rec()).refreshToken;
    assert.equal(await drive.accessToken(), "at-synthetic");
    assert.deepEqual((await rec()).refreshToken, before_);
  });

  test("neither key opens it: needs_reconnect and GDRIVE_TOKEN_KEY_MISMATCH, as before; no Google call", async () => {
    const { drive, g, rec } = await setup({ storedWith: OTHER });
    await assert.rejects(drive.accessToken(), (e) => e.status === 503 && e.code === "STORAGE_NOT_CONNECTED");
    assert.equal((await rec()).status, "needs_reconnect"); assert.equal((await rec()).lastError, "GDRIVE_TOKEN_KEY_MISMATCH");
    assert.deepEqual(g.seen, []);
  });

  test("previous key unset: a token on the old key is a key mismatch exactly as in a03345c", async () => {
    const { drive, rec } = await setup({ storedWith: OLD, config: driveConfig() });
    await assert.rejects(drive.accessToken(), (e) => e.code === "STORAGE_NOT_CONNECTED");
    assert.equal((await rec()).lastError, "GDRIVE_TOKEN_KEY_MISMATCH");
  });

  test("re-encryption is conditional: a value changed meanwhile (reconnect) is not overwritten", async () => {
    const { repo, rec } = await setup({ storedWith: OLD });
    const stale = (await rec()).refreshToken;
    await repo.set("google-drive", { refreshToken: encrypt("rt-reconnected", NEW) });
    assert.equal(await repo.replaceEncrypted("google-drive", "refreshToken", stale, encrypt("rt-synthetic", NEW)), false);
    assert.equal(decrypt((await rec()).refreshToken, NEW), "rt-reconnected");
  });

  test("settle window after start: a previous-key token is used but not re-encrypted; a new token from Google keeps that key", async () => {
    const { drive, g, rec, repo } = await setup({ storedWith: OLD, rewriteSettleMs: 10 * 60 * 1000 });
    assert.equal(await drive.accessToken(), "at-synthetic");
    assert.equal(decrypt((await rec()).refreshToken, OLD), "rt-synthetic", "still on the old key: an overlapping old instance opens it");
    // Google sends a new refresh token while settling: it is saved under the key the stored one is on (OLD), not the current one.
    drive.cached = null;
    drive.fetchImpl = async () => new Response(JSON.stringify({ access_token: "at-2", expires_in: 3600, refresh_token: "rt-rotated-by-google" }), { status: 200, headers: { "Content-Type": "application/json" } });
    assert.equal(await drive.accessToken(), "at-2");
    assert.equal(decrypt((await rec()).refreshToken, OLD), "rt-rotated-by-google");
    // After the window, the next refresh re-encrypts with the current key.
    drive.cached = null; drive.rewriteAfter = 0; drive.fetchImpl = g.fetch;
    await repo.set("google-drive", { refreshToken: encrypt("rt-synthetic", OLD) });
    assert.equal(await drive.accessToken(), "at-synthetic");
    assert.equal(decrypt((await rec()).refreshToken, NEW), "rt-synthetic");
  });

  test("a key-mismatch needs_reconnect heals when this server's key opens the stored token (status, open, refresh)", async () => {
    const { drive, repo, rec } = await setup({ storedWith: NEW });
    await repo.set("google-drive", { status: "needs_reconnect", lastError: "GDRIVE_TOKEN_KEY_MISMATCH", lastErrorAt: new Date() });
    assert.equal((await drive.status({ canManage: true })).state, "connected");
    assert.equal((await rec()).status, "connected"); assert.equal((await rec()).lastError, null);
    await repo.set("google-drive", { status: "needs_reconnect", lastError: "GDRIVE_TOKEN_KEY_MISMATCH" });
    assert.equal(await drive.isConnected(), true);
    await repo.set("google-drive", { status: "needs_reconnect", lastError: "GDRIVE_TOKEN_KEY_MISMATCH" });
    assert.equal(await drive.accessToken(), "at-synthetic");
    assert.equal((await rec()).status, "connected");
  });

  test("never healed: a revoked grant, a token no configured key opens, a disconnect, or a token replaced meanwhile", async () => {
    const revoked = await setup({ storedWith: NEW });
    await revoked.repo.set("google-drive", { status: "needs_reconnect", lastError: "GDRIVE_ACCESS_REVOKED" });
    assert.equal(await revoked.drive.isConnected(), false);
    assert.equal((await revoked.rec()).status, "needs_reconnect");
    const foreign = await setup({ storedWith: OTHER });
    await foreign.repo.set("google-drive", { status: "needs_reconnect", lastError: "GDRIVE_TOKEN_KEY_MISMATCH" });
    assert.equal(await foreign.drive.isConnected(), false);
    assert.equal((await foreign.rec()).status, "needs_reconnect");
    const gone = await setup({ storedWith: NEW });
    await gone.repo.set("google-drive", { status: "disconnected", lastError: null });
    assert.equal(await gone.drive.isConnected(), false);
    // Conditional: the heal only applies to the exact encrypted value that was checked.
    const raced = await setup({ storedWith: NEW });
    const checked = (await raced.rec()).refreshToken;
    await raced.repo.set("google-drive", { status: "needs_reconnect", lastError: "GDRIVE_TOKEN_KEY_MISMATCH", refreshToken: encrypt("rt-other", NEW) });
    assert.equal(await raced.repo.healKeyMismatch("google-drive", checked), false);
    assert.equal((await raced.rec()).status, "needs_reconnect");
  });

  test("deploy overlap: an old single-key instance and a new two-key instance on one database never leave Drive disconnected", async () => {
    const db = freshDb();
    // The new instance past its settle window (worst case) re-encrypts on first use; the old one (OLD only) still runs.
    const fresh = await setup({ storedWith: OLD, db, rewriteSettleMs: 0 });
    const old = await setup({ db, seed: false, config: driveConfig({ GOOGLE_DRIVE_TOKEN_KEY: b64(OLD) }) });
    assert.equal(await fresh.drive.accessToken(), "at-synthetic");
    assert.equal(decrypt((await fresh.rec()).refreshToken, NEW), "rt-synthetic");
    await assert.rejects(old.drive.accessToken(), (e) => e.code === "STORAGE_NOT_CONNECTED"); // old instance: mismatch
    assert.equal((await fresh.rec()).status, "needs_reconnect");
    fresh.drive.cached = null;
    assert.equal(await fresh.drive.accessToken(), "at-synthetic", "the new instance heals it on its next use");
    assert.equal((await fresh.rec()).status, "connected");
    // With the default settle window instead, nothing is re-encrypted while both run: the old instance never fails.
    const db2 = freshDb();
    const settling = await setup({ storedWith: OLD, db: db2, rewriteSettleMs: 10 * 60 * 1000 });
    const old2 = await setup({ db: db2, seed: false, config: driveConfig({ GOOGLE_DRIVE_TOKEN_KEY: b64(OLD) }) });
    assert.equal(await settling.drive.accessToken(), "at-synthetic");
    assert.equal(await old2.drive.accessToken(), "at-synthetic");
    assert.equal((await settling.rec()).status, "connected");
  });

  test("rollback and roll-forward: a key-mismatch status written by single-key code with the wrong key heals once the right key runs", async () => {
    const db = freshDb();
    const r2 = await setup({ storedWith: NEW, db, rewriteSettleMs: 0, config: driveConfig() });
    // Rolled back with the WRONG key (the OLD one, token already on NEW): mismatch, needs_reconnect.
    const wrong = await setup({ db, seed: false, config: driveConfig({ GOOGLE_DRIVE_TOKEN_KEY: b64(OLD) }) });
    await assert.rejects(wrong.drive.accessToken(), (e) => e.code === "STORAGE_NOT_CONNECTED");
    assert.equal((await r2.rec()).lastError, "GDRIVE_TOKEN_KEY_MISMATCH");
    // This code with the right key (roll forward, or the key corrected) heals it without a reconnect.
    assert.equal(await r2.drive.accessToken(), "at-synthetic");
    assert.equal((await r2.rec()).status, "connected");
  });

  test("script: dry run by default (read-only), --apply re-encrypts once, then reports current; never prints the token", async () => {
    const { db, rec } = await setup({ storedWith: OLD });
    const env = { MONGODB_URI: "mongodb://fake.invalid", MONGODB_DB_NAME: "jarc_database", GOOGLE_DRIVE_TOKEN_KEY: b64(NEW), GOOGLE_DRIVE_TOKEN_KEY_PREVIOUS: b64(OLD) };
    const lines = [], opts = { createClient: () => ({ connect: async () => {}, db: () => db, close: async () => {} }), log: (l) => lines.push(String(l)) };
    const before_ = JSON.stringify(await rec());
    const ok = { status: "connected", lastError: null };
    assert.deepEqual(await driveScript.main([], env, opts), { mode: "dry-run", state: "previous", reencrypted: false, ...ok });
    assert.equal(JSON.stringify(await rec()), before_, "dry run writes nothing");
    assert.deepEqual(await driveScript.main(["--apply"], env, opts), { mode: "apply", state: "previous", reencrypted: true, ...ok });
    assert.equal(decrypt((await rec()).refreshToken, NEW), "rt-synthetic");
    assert.deepEqual(await driveScript.main(["--apply"], env, opts), { mode: "apply", state: "current", reencrypted: false, ...ok });
    assert.deepEqual(await driveScript.main([], { ...env, GOOGLE_DRIVE_TOKEN_KEY: b64(OTHER), GOOGLE_DRIVE_TOKEN_KEY_PREVIOUS: "" }, opts), { mode: "dry-run", state: "unreadable", reencrypted: false, ...ok });
    // The status is reported, and a dry run never heals or writes, even when a key-mismatch status could be healed.
    await db.collection("integrations").updateOne({ _id: "google-drive" }, { $set: { status: "needs_reconnect", lastError: "GDRIVE_TOKEN_KEY_MISMATCH" } });
    const mismatched = JSON.stringify(await rec());
    assert.deepEqual(await driveScript.main([], env, opts), { mode: "dry-run", state: "current", reencrypted: false, status: "needs_reconnect", lastError: "GDRIVE_TOKEN_KEY_MISMATCH" });
    assert.equal(JSON.stringify(await rec()), mismatched, "dry run doesn't heal");
    assert.ok(!lines.join("\n").includes("rt-synthetic") && !lines.join("\n").includes(b64(NEW)));
    await assert.rejects(driveScript.main(["--force"], env, opts), /Unknown argument/);
  });

  test("monday.com is unaffected: its key has no previous key and Drive's previous key never opens its token", () => {
    const monday = loadMondayConfig({ ...MONDAY_ENV, GOOGLE_DRIVE_TOKEN_KEY_PREVIOUS: b64(OLD) });
    assert.equal(monday.previousTokenKey, undefined);
    const box = encrypt("monday-synthetic", monday.tokenKey);
    assert.equal(decrypt(box, monday.tokenKey), "monday-synthetic");
    assert.throws(() => decrypt(box, OLD));
  });
});
