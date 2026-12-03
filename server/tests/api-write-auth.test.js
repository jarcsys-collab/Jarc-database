// External API WRITE access: scopes, who may issue records.write keys, authorizeWrite on every write request (design contract
// 02-WRITE-API-DESIGN.md §3) and who may create and administer keys (03-OFFBOARDING-DESIGN.md §9). The real app with Entra
// sign-in on the fake MongoDB, synthetic names only: it never connects to a real database. The "May create API keys" permission
// (accountPermissions) is a stub here. No Microsoft Graph status check in this release. The write ROUTES are not part of this
// file (routes agent); authorizeWrite is called on the service directly. Offboarding: api-write-auth-offboarding.test.js.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient, entraEnv } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FakeMongoClient } = require("./support/fake-mongo");
const { loadConfig, loadApiWriteConfig, describeApiWrite, ConfigError } = require("../src/config");
const { COLLECTIONS } = require("../src/db/bootstrap");
const { capabilitiesFor, CAP } = require("../src/auth/capabilities");
const { accessOf } = require("../src/services/api-token-service");

const KEY = crypto.randomBytes(32);
const WRITE_ON = Object.freeze({ enabled: true, ratePerMinute: 30, maxBodyBytes: 32768 });
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }];
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
const RW = ["read", "records.write"];
const sc = (r) => [r.status, r.code];

// A stub of accountPermissions: granted holds lower-case object IDs.
function permissionStub() {
  const stub = { granted: new Set() };
  stub.mayCreateApiKeys = (user) => stub.granted.has(String(user?.entraObjectId || "").toLowerCase());
  stub.grant = (...ps) => ps.forEach((p) => stub.granted.add(p.oid.toLowerCase()));
  stub.ungrant = (...ps) => ps.forEach((p) => stub.granted.delete(p.oid.toLowerCase()));
  return stub;
}

// One app per describe; helpers bound to it.
function harness() {
  const h = { clients: new Map(), perms: permissionStub() };
  h.apiTokens = (extra = {}) => ({ key: KEY, issuePerHour: 1000, maxActive: 1000, write: WRITE_ON, accountPermissions: h.perms, ...extra });
  h.browser = async (p, target = h.app) => { const k = `${target.url}|${p.name}`; if (!h.clients.has(k)) { const c = new SessionClient(target.url, target.entra.appOrigin); assert.equal((await c.signIn(p)).status, 201); h.clients.set(k, c); } return h.clients.get(k); };
  h.as = async (p, m, u, b, target = h.app) => (await h.browser(p, target)).request(m, u, b);
  h.userId = async (p, target = h.app) => new ObjectId((await h.as(p, "GET", "/api/v1/me", undefined, target)).body.user.id);
  h.service = (target = h.app) => target.dataLayer.services.apiTokens;
  h.admins = (target, ...ps) => { h.service(target).adminObjectIds = Object.freeze(ps.map((p) => p.oid.toLowerCase())); };
  h.setWrite = (target, enabled) => { const s = h.service(target); s.write = Object.freeze({ ...s.write, enabled }); };
  h.issue = (p, boardIds, { scopes = RW, name = "Write check key", target = h.app } = {}) => h.as(p, "POST", "/api/v1/me/api-tokens", { name, boardIds, scopes, expiresAt: inDays(30) }, target);
  h.doc = async (id, target = h.app) => target.db.collection(COLLECTIONS.apiTokens).findOne({ _id: new ObjectId(id) });
  h.users = (target = h.app) => target.db.collection(COLLECTIONS.users);
  h.audit = (target = h.app) => target.db.collection(COLLECTIONS.apiTokenAudit);
  // authorizeWrite → { ok, code, status, value }
  h.authorizeWrite = async (tokenId, boardId, operation = "record.create", target = h.app) => {
    try { return { ok: true, value: await h.service(target).authorizeWrite(await h.doc(tokenId, target), { _id: new ObjectId(boardId) }, operation) }; }
    catch (error) { return { ok: false, code: error.code, status: error.status, message: error.message, details: error.details, error }; }
  };
  return h;
}

describe("configuration", () => {
  test("JARC_FEATURE_API_WRITE and JARC_API_WRITE_RATE_PER_MINUTE: defaults and refused values; no Graph setting needed", () => {
    const off = loadConfig({});
    assert.deepEqual({ ...off.apiTokens.write }, { enabled: false, ratePerMinute: 30, maxBodyBytes: 32768, boardIds: null });
    assert.deepEqual({ ...off.apiTokens }, { enabled: false, perMinute: 120, adminObjectIds: [] }, "the enumerable shape is unchanged");
    const on = loadApiWriteConfig({ JARC_FEATURE_API_WRITE: "true", JARC_API_WRITE_RATE_PER_MINUTE: "600" });
    assert.deepEqual({ ...on }, { enabled: true, ratePerMinute: 600, maxBodyBytes: 32768, boardIds: null });
    assert.equal(loadConfig({ JARC_FEATURE_API_WRITE: "true" }).apiTokens.write.enabled, true, "starts without any status-check setting");
    assert.equal(loadConfig({ JARC_FEATURE_API_WRITE: "false" }).apiTokens.write.enabled, false);
    assert.equal(loadConfig({ JARC_FEATURE_API_WRITE: "" }).apiTokens.write.enabled, false);
    for (const bad of ["TRUE", "yes", "1", "on", "Restricted", "RESTRICTED", " restricted"]) assert.throws(() => loadConfig({ JARC_FEATURE_API_WRITE: bad }), (e) => e instanceof ConfigError && /JARC_FEATURE_API_WRITE must be true, restricted or false/.test(e.message));
    for (const bad of ["0", "601", "2.5", "x"]) assert.throws(() => loadConfig({ JARC_API_WRITE_RATE_PER_MINUTE: bad }), /JARC_API_WRITE_RATE_PER_MINUTE must be a whole number from 1 to 600/);
    for (const gone of ["JARC_ENTRA_STATUS_CHECK", "JARC_API_WRITE_OWNER_SIGNIN_DAYS", "JARC_API_WRITE_DIRECTORY_GATE", "JARC_API_WRITE_MAX_DIRECTORY_AGE_HOURS"]) assert.doesNotThrow(() => loadConfig({ [gone]: "nonsense" }), `${gone} is not read`);
    const prod = loadConfig(entraEnv({ NODE_ENV: "production", JARC_FEATURE_API_TOKENS: "true", JARC_API_TOKEN_KEY: KEY.toString("base64") }));
    assert.equal(prod.apiTokens.write.enabled, false, "off in production unless switched on");
  });

  test("JARC_FEATURE_API_WRITE=restricted and JARC_API_WRITE_BOARD_IDS: accepted forms, refused forms, never a fallback to every board", () => {
    const A = "aaaaaaaaaaaaaaaaaaaaaaaa", B = "0123456789abcdef01234567";
    const load = (value, list, extra = {}) => loadApiWriteConfig({ ...(value === undefined ? {} : { JARC_FEATURE_API_WRITE: value }), ...(list === undefined ? {} : { JARC_API_WRITE_BOARD_IDS: list }), ...extra });
    const restrictedErr = (re) => (e) => e instanceof ConfigError && re.test(e.message);
    // Accepted: _id (any case, stored lower), numbers, spaces around entries; whole loadConfig too.
    const r = load("restricted", ` ${A.toUpperCase()} ,100012,  ${B}, 7 `);
    assert.equal(r.enabled, true);
    assert.deepEqual([...r.boardIds.objectIds], [A, B]);
    assert.deepEqual([...r.boardIds.publicIds], [100012, 7]);
    assert.ok(Object.isFrozen(r.boardIds) && Object.isFrozen(r.boardIds.objectIds) && Object.isFrozen(r.boardIds.publicIds));
    assert.equal(loadConfig({ JARC_FEATURE_API_WRITE: "restricted", JARC_API_WRITE_BOARD_IDS: "100001" }).apiTokens.write.boardIds.publicIds[0], 100001);
    assert.equal(load("restricted", "999999999999").boardIds.publicIds[0], 999999999999, "12 digits");
    const twenty = Array.from({ length: 20 }, (_, i) => String(100001 + i)).join(",");
    assert.equal(load("restricted", twenty).boardIds.publicIds.length, 20);
    // restricted without a list.
    for (const list of [undefined, "", "   ", "\t"]) assert.throws(() => load("restricted", list), restrictedErr(/restricted needs JARC_API_WRITE_BOARD_IDS/), JSON.stringify(list));
    // Invalid lists (whatever the switch says, a non-empty list is checked).
    for (const value of ["restricted", "false", undefined, ""]) {
      for (const bad of [`${A},,${B}`, `${A},`, `,${A}`, `${A}, ,${B}`, "abc", `${A}0`, "1234567890123", "-5", "1.5", "0x10", `${A};${B}`, `${A} ${B}`, `${A},${A.toUpperCase()}`, "100012,100012", "7, 7", `${twenty},100099`]) {
        assert.throws(() => load(value, bad), restrictedErr(/JARC_API_WRITE_BOARD_IDS must list 1 to 20 different boards/), `${value} / ${bad}`);
      }
    }
    // true + a list: ambiguous, refused (and the message points at restricted).
    assert.throws(() => load("true", A), restrictedErr(/JARC_FEATURE_API_WRITE=true can't be combined with JARC_API_WRITE_BOARD_IDS.*restricted/));
    assert.throws(() => loadConfig({ JARC_FEATURE_API_WRITE: "true", JARC_API_WRITE_BOARD_IDS: "100001" }), ConfigError);
    // true with an empty list = unset: every board.
    for (const list of ["", "  "]) assert.deepEqual({ ...load("true", list) }, { enabled: true, ratePerMinute: 30, maxBodyBytes: 32768, boardIds: null });
    // Off with a valid list: inert (no boardIds), and the startup line says so.
    for (const value of [undefined, "", "false"]) {
      const off = load(value, `${A},100012`);
      assert.deepEqual({ ...off }, { enabled: false, ratePerMinute: 30, maxBodyBytes: 32768, boardIds: null });
      assert.match(describeApiWrite(off), /^API writes: off \(JARC_API_WRITE_BOARD_IDS is set but inert/);
    }
    // Startup lines: counts only, never an ID.
    assert.equal(describeApiWrite(load(undefined)), "API writes: off.");
    assert.equal(describeApiWrite(load("true")), "API writes: on (all boards).");
    assert.equal(describeApiWrite(load("restricted", A)), "API writes: restricted to 1 board.");
    const line = describeApiWrite(load("restricted", `${A},100012,${B}`));
    assert.equal(line, "API writes: restricted to 3 boards.");
    assert.ok(!line.includes(A) && !line.includes("100012"));
  });

  test("capabilities: write capabilities only for records.write tokens, never more than the owner's role", () => {
    const read = capabilitiesFor({ boardRole: "EDITOR", mode: "token", scopes: ["read"] });
    assert.deepEqual([...read].sort(), [CAP.BOARD_VIEW, CAP.RECORD_VIEW].sort());
    assert.deepEqual([...capabilitiesFor({ boardRole: "OWNER", mode: "token" })].sort(), [CAP.BOARD_VIEW, CAP.RECORD_VIEW].sort(), "no scopes: read-only");
    const write = capabilitiesFor({ boardRole: "EDITOR", mode: "token", scopes: RW });
    assert.deepEqual([...write].sort(), [CAP.BOARD_VIEW, CAP.RECORD_VIEW, CAP.RECORD_CREATE, CAP.RECORD_EDIT_VALUES].sort());
    assert.deepEqual([...capabilitiesFor({ boardRole: "VIEWER", mode: "token", scopes: RW })].sort(), [CAP.BOARD_VIEW, CAP.RECORD_VIEW].sort(), "a VIEWER owner gives no write");
    assert.deepEqual([...capabilitiesFor({ boardRole: "OWNER", mode: "token", scopes: RW, readOnly: true })].sort(), [CAP.BOARD_VIEW, CAP.RECORD_VIEW].sort(), "read-only board");
    assert.equal(accessOf(["read"]), "read");
    assert.equal(accessOf(RW), "read_write");
  });
});

describe("role-based access: issuance and authorizeWrite", () => {
  const h = harness();
  let issuer, people, w1, w2, b1, b1b, b2, ro, ids;

  before(async () => {
    issuer = await createTokenIssuer();
    h.app = await startEntraApp({ issuer, apiTokens: h.apiTokens() });
    people = { sys: issuer.person("Sys Admin", { admin: true }), ana: issuer.person("Ana Apiadmin"), vic: issuer.person("Vic Viewer Granted"), nat: issuer.person("Nat Notgranted"), gil: issuer.person("Gil Granted") };
    h.admins(h.app, people.ana);
    h.perms.grant(people.vic, people.gil);
    ids = {};
    for (const [k, p] of Object.entries(people)) ids[k] = await h.userId(p);
    w1 = (await h.as(people.sys, "POST", "/api/v1/workspaces", { name: "Write One" })).body.workspace;
    w2 = (await h.as(people.sys, "POST", "/api/v1/workspaces", { name: "Write Two" })).body.workspace;
    const board = async (ws, name) => (await h.as(people.sys, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name, columns: COLUMNS })).body.board;
    b1 = await board(w1, "Alpha"); b1b = await board(w1, "Alpha Two"); ro = await board(w1, "Synced"); b2 = await board(w2, "Beta");
    await h.app.db.collection(COLLECTIONS.boards).updateOne({ _id: new ObjectId(ro.id) }, { $set: { source: { readOnly: true, provider: "synthetic" } } });
    const member = async (ws, who, role) => assert.equal((await h.as(people.sys, "POST", `/api/v1/workspaces/${ws.id}/members`, { userId: ids[who].toHexString(), role })).status, 201);
    await member(w1, "ana", "MEMBER"); await member(w2, "ana", "VIEWER");
    await member(w1, "vic", "VIEWER"); await member(w1, "nat", "MEMBER"); await member(w1, "gil", "MEMBER");
  });
  after(async () => { await h.app?.close(); });

  test("issuance: scopes are exactly [\"read\"] or [\"read\", \"records.write\"]", async () => {
    for (const scopes of [["records.write"], ["records.write", "read"], ["read", "read"], ["read", "records.write", "records.write"], ["read", "records.write", "x"], ["write"], [], "read", null]) {
      const res = await h.issue(people.ana, [b1.id], { scopes });
      assert.equal(res.status, 400, JSON.stringify(scopes));
      assert.match(res.body.error.message, /read-only|records\.write/);
    }
    const read = await h.issue(people.ana, [b1.id], { scopes: ["read"] });
    assert.equal(read.status, 201);
    assert.deepEqual([read.body.token.scopes, read.body.token.access], [["read"], "read"]);
  });

  test("issuance: records.write with Member write on every chosen board; scope audited and listed", async () => {
    const res = await h.issue(people.ana, [b1.id, b1b.id]);
    assert.equal(res.status, 201, res.text);
    assert.deepEqual([res.body.token.scopes, res.body.token.access], [RW, "read_write"]);
    const stored = await h.doc(res.body.token.id);
    assert.deepEqual(stored.scopes, RW);
    const audit = await h.audit().find({ tokenId: stored._id }).toArray();
    assert.deepEqual(audit.map((a) => [a.action, a.scopes, a.access]), [["token.created", RW, "read_write"]]);
    const list = await h.as(people.ana, "GET", "/api/v1/me/api-tokens");
    assert.deepEqual(list.body.items.filter((t) => t.id === res.body.token.id).map((t) => [t.scopes, t.access, t.mine]), [[RW, "read_write", true]]);
    const activity = await h.as(people.ana, "GET", "/api/v1/me/api-tokens/activity");
    const created = activity.body.items.find((e) => e.token?.id === res.body.token.id && e.action === "token.created");
    assert.deepEqual([created.scopes, created.access], [RW, "read_write"]);
  });

  test("issuance refusals: flag off, lacking write on one board, Viewer board role, read-only board", async () => {
    h.setWrite(h.app, false);
    try {
      const off = await h.issue(people.ana, [b1.id]);
      assert.deepEqual([off.status, off.body.error.code], [403, "WRITE_DISABLED"]);
      assert.equal((await h.issue(people.ana, [b1.id], { scopes: ["read"] })).status, 201, "read keys unaffected");
    } finally { h.setWrite(h.app, true); }
    const mixed = await h.issue(people.ana, [b1.id, b2.id]);
    assert.deepEqual([mixed.status, mixed.body.error.code, mixed.body.error.details], [403, "WRITE_NOT_PERMITTED", { boardIds: [b2.id] }]);
    assert.equal((await h.issue(people.ana, [b1.id, b2.id], { scopes: ["read"] })).status, 201, "the same boards read-only: fine");
    // A granted person who is only a VIEWER of the board can't give a key write on it (a read key is fine).
    const viewer = await h.issue(people.vic, [b1.id]);
    assert.deepEqual([viewer.status, viewer.body.error.code], [403, "WRITE_NOT_PERMITTED"]);
    assert.equal((await h.issue(people.vic, [b1.id], { scopes: ["read"] })).status, 201);
    const synced = await h.issue(people.ana, [ro.id]);
    assert.deepEqual([synced.status, synced.body.error.code, synced.body.error.details], [403, "WRITE_NOT_PERMITTED", { boardIds: [ro.id] }]);
  });

  test("options: canCreateKeys, isKeyAdmin, writeAvailable, writeReason, write and each board's canWrite", async () => {
    const on = (await h.as(people.ana, "GET", "/api/v1/me/api-tokens/options")).body;
    assert.deepEqual([on.canCreateKeys, on.isKeyAdmin, on.writeAvailable, on.writeReason], [true, true, true, null]);
    assert.deepEqual(on.write, { ratePerMinute: 30, maxBodyBytes: 32768 });
    assert.deepEqual(on.limits, { boardsPerToken: 100, maxLifetimeYears: 5 });
    const boards = new Map(on.workspaces.flatMap((w) => w.boards.map((b) => [b.id, b.canWrite])));
    assert.deepEqual([boards.get(b1.id), boards.get(b1b.id), boards.get(ro.id), boards.get(b2.id)], [true, true, false, false]);
    const gil = (await h.as(people.gil, "GET", "/api/v1/me/api-tokens/options")).body;
    assert.deepEqual([gil.canCreateKeys, gil.isKeyAdmin, gil.writeAvailable], [true, false, true]);
    h.setWrite(h.app, false);
    try {
      const off = (await h.as(people.ana, "GET", "/api/v1/me/api-tokens/options")).body;
      assert.deepEqual([off.writeAvailable, off.writeReason], [false, "WRITE_DISABLED"]);
      assert.ok(off.workspaces.every((w) => w.boards.every((b) => !("canWrite" in b))));
    } finally { h.setWrite(h.app, true); }
    // Without the create permission there are no options at all (writeAvailable = flag on && canCreateKeys).
    const nat = await h.as(people.nat, "GET", "/api/v1/me/api-tokens/options");
    assert.deepEqual([nat.status, nat.body.error.code], [403, "API_KEY_CREATION_NOT_PERMITTED"]);
    assert.equal(h.service().writeUnavailableReason(false), "API_KEY_CREATION_NOT_PERMITTED");
  });

  test("rotation keeps scopes exactly; a write key's rotation is re-checked (flag, status)", async () => {
    const w = (await h.issue(people.ana, [b1.id])).body.token;
    const rotated = await h.as(people.ana, "POST", `/api/v1/me/api-tokens/${w.id}/rotate`, { graceHours: 0 });
    assert.equal(rotated.status, 201, rotated.text);
    assert.deepEqual([rotated.body.token.scopes, rotated.body.token.access], [RW, "read_write"]);
    const audit = await h.audit().findOne({ tokenId: new ObjectId(w.id), action: "token.rotated" });
    assert.deepEqual([audit.scopes, audit.access], [RW, "read_write"]);
    const r = (await h.issue(people.ana, [b1.id], { scopes: ["read"] })).body.token;
    const rr = await h.as(people.ana, "POST", `/api/v1/me/api-tokens/${r.id}/rotate`, { graceHours: 0 });
    assert.deepEqual(rr.body.token.scopes, ["read"], "a read key is never upgraded");
    const w2 = (await h.issue(people.ana, [b1.id])).body.token;
    h.setWrite(h.app, false);
    try {
      const refused = await h.as(people.ana, "POST", `/api/v1/me/api-tokens/${w2.id}/rotate`, { graceHours: 0 });
      assert.deepEqual([refused.status, refused.body.error.code], [403, "WRITE_DISABLED"]);
      assert.equal((await h.doc(w2.id)).rotatedToId, null, "the old key is untouched");
    } finally { h.setWrite(h.app, true); }
    // Lost Member write on the board: refused, never silently downgraded to a read key.
    const members = h.app.db.collection(COLLECTIONS.workspaceMembers), where = { workspaceId: new ObjectId(w1.id), userId: ids.ana };
    await members.updateOne(where, { $set: { role: "VIEWER" } });
    try {
      const refused = await h.as(people.ana, "POST", `/api/v1/me/api-tokens/${w2.id}/rotate`, { graceHours: 0 });
      assert.deepEqual([refused.status, refused.body.error.code], [403, "WRITE_NOT_PERMITTED"]);
      assert.equal((await h.doc(w2.id)).rotatedToId, null, "never silently downgraded");
    } finally { await members.updateOne(where, { $set: { role: "MEMBER" } }); }
  });

  test("authorizeWrite: the owner's session-equivalent actor with via, for each operation", async () => {
    const t = (await h.issue(people.gil, [b1.id, b1b.id])).body.token;
    for (const op of ["record.create", "record.edit", "record.archive"]) {
      const r = await h.authorizeWrite(t.id, b1.id, op);
      assert.equal(r.ok, true, r.message);
      const { actor, board, role } = r.value;
      assert.equal(actor.userId.toHexString(), ids.gil.toHexString());
      assert.equal(actor.isSystemAdmin, false);
      assert.equal(actor.kind, "api_token_owner");
      assert.deepEqual({ ...actor.via, tokenId: actor.via.tokenId.toHexString() }, { kind: "api_token", tokenId: t.id, tokenName: "Write check key" });
      assert.ok(Object.isFrozen(actor) && Object.isFrozen(actor.via));
      assert.equal(actor.tenantId, undefined); assert.equal(actor.entraObjectId, undefined);
      assert.equal(board._id.toHexString(), b1.id);
      assert.equal(role, "MEMBER");
    }
    await assert.rejects(() => h.service().authorizeWrite({}, { _id: new ObjectId(b1.id) }, "record.delete"), /unknown operation/);
  });

  test("authorizeWrite: check order key → owner eligible → board permission; nothing audited", async () => {
    const t = (await h.issue(people.gil, [b1.id])).body.token;
    const auditBefore = await h.audit().countDocuments({ tokenId: new ObjectId(t.id) });
    const users = h.users(), members = h.app.db.collection(COLLECTIONS.workspaceMembers), where = { workspaceId: new ObjectId(w1.id), userId: ids.gil };
    // Owner suspended AND lost Member: the owner check answers first.
    await users.updateOne({ _id: ids.gil }, { $set: { status: "suspended" } });
    await members.updateOne(where, { $set: { role: "VIEWER" } });
    try {
      assert.equal((await h.authorizeWrite(t.id, b2.id)).code, "NOT_FOUND", "a board outside the key: key check first");
      assert.equal((await h.authorizeWrite(t.id, b1.id)).code, "TOKEN_OWNER_DISABLED", "owner before board permission");
      await users.updateOne({ _id: ids.gil }, { $set: { status: "active" } });
      assert.equal((await h.authorizeWrite(t.id, b1.id)).code, "WRITE_NOT_PERMITTED");
    } finally { await users.updateOne({ _id: ids.gil }, { $set: { status: "active" } }); await members.updateOne(where, { $set: { role: "MEMBER" } }); }
    // Another tenant's stored person: not eligible.
    const saved = await users.findOne({ _id: ids.gil });
    await users.updateOne({ _id: ids.gil }, { $set: { tenantId: "00000000-0000-4000-8000-0000000000ff" } });
    try { assert.equal((await h.authorizeWrite(t.id, b1.id)).code, "TOKEN_OWNER_DISABLED"); }
    finally { await users.updateOne({ _id: ids.gil }, { $set: { tenantId: saved.tenantId } }); }
    assert.equal((await h.authorizeWrite(t.id, b1.id)).ok, true, "restored: writes again");
    assert.equal(await h.audit().countDocuments({ tokenId: new ObjectId(t.id) }), auditBefore, "authorizeWrite writes no audit entry");
  });

  test("authorizeWrite refusals: flag, scope, board; revocation and expiry act immediately", async () => {
    const t = (await h.issue(people.ana, [b1.id])).body.token;
    h.setWrite(h.app, false);
    try { assert.deepEqual(sc(await h.authorizeWrite(t.id, b1.id)), [403, "WRITE_DISABLED"]); }
    finally { h.setWrite(h.app, true); }
    const read = (await h.issue(people.ana, [b1.id], { scopes: ["read"] })).body.token;
    assert.deepEqual(sc(await h.authorizeWrite(read.id, b1.id)), [403, "INSUFFICIENT_SCOPE"]);
    assert.deepEqual(sc(await h.authorizeWrite(t.id, b1b.id)), [404, "NOT_FOUND"], "a board of the same workspace that isn't in the key");
    assert.deepEqual(sc(await h.authorizeWrite(t.id, new ObjectId().toHexString())), [404, "NOT_FOUND"]);
    const rev = (await h.issue(people.ana, [b1.id])).body.token;
    assert.equal((await h.authorizeWrite(rev.id, b1.id)).ok, true);
    assert.equal((await h.as(people.ana, "POST", `/api/v1/me/api-tokens/${rev.id}/revoke`)).status, 200);
    assert.deepEqual(sc(await h.authorizeWrite(rev.id, b1.id)), [401, "TOKEN_REVOKED"], "revocation: the very next write");
    const exp = (await h.issue(people.ana, [b1.id])).body.token;
    await h.app.db.collection(COLLECTIONS.apiTokens).updateOne({ _id: new ObjectId(exp.id) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    assert.deepEqual(sc(await h.authorizeWrite(exp.id, b1.id)), [401, "TOKEN_EXPIRED"]);
  });

  test("authorizeWrite: JARC suspension is immediate; API-administrator and create permission play no part", async () => {
    const t = (await h.issue(people.gil, [b1.id])).body.token;
    assert.equal((await h.authorizeWrite(t.id, b1.id)).ok, true);
    await h.users().updateOne({ _id: ids.gil }, { $set: { status: "suspended" } });
    try { assert.deepEqual(sc(await h.authorizeWrite(t.id, b1.id)), [403, "TOKEN_OWNER_DISABLED"]); }
    finally { await h.users().updateOne({ _id: ids.gil }, { $set: { status: "active" } }); }
    assert.equal((await h.authorizeWrite(t.id, b1.id)).ok, true, "reactivated: writes again");
    // An API administrator's key keeps writing after they leave the list, as a granted person's after the grant is withdrawn.
    const a = (await h.issue(people.ana, [b1.id])).body.token;
    h.admins(h.app);
    h.perms.ungrant(people.gil);
    try {
      assert.equal((await h.authorizeWrite(a.id, b1.id)).ok, true);
      assert.equal((await h.authorizeWrite(t.id, b1.id)).ok, true);
    } finally { h.admins(h.app, people.ana); h.perms.grant(people.gil); }
  });

  test("authorizeWrite follows the owner's CURRENT role and the board: downgraded, removed, read-only, moved", async () => {
    const t = (await h.issue(people.gil, [b1.id, b1b.id])).body.token;
    const members = h.app.db.collection(COLLECTIONS.workspaceMembers);
    const where = { workspaceId: new ObjectId(w1.id), userId: ids.gil };
    await members.updateOne(where, { $set: { role: "VIEWER" } });
    try {
      assert.deepEqual(sc(await h.authorizeWrite(t.id, b1.id)), [403, "WRITE_NOT_PERMITTED"]);
      assert.ok((await h.service().authorize(await h.doc(t.id))).actor, "still reads as a VIEWER");
    } finally { await members.updateOne(where, { $set: { role: "MEMBER" } }); }
    await members.updateOne(where, { $set: { status: "removed" } });
    try { assert.deepEqual(sc(await h.authorizeWrite(t.id, b1.id)), [404, "NOT_FOUND"]); }
    finally { await members.updateOne(where, { $set: { status: "active" } }); }
    const boards = h.app.db.collection(COLLECTIONS.boards);
    await boards.updateOne({ _id: new ObjectId(b1b.id) }, { $set: { source: { readOnly: true, provider: "synthetic" } } });
    try { assert.deepEqual(sc(await h.authorizeWrite(t.id, b1b.id)), [403, "WRITE_NOT_PERMITTED"]); }
    finally { await boards.updateOne({ _id: new ObjectId(b1b.id) }, { $unset: { source: "" } }); }
    assert.equal((await h.authorizeWrite(t.id, b1b.id)).ok, true);
    await boards.updateOne({ _id: new ObjectId(b1b.id) }, { $set: { workspaceId: new ObjectId(w2.id) } });
    try { assert.deepEqual(sc(await h.authorizeWrite(t.id, b1b.id)), [404, "NOT_FOUND"], "moved out of the key's workspace"); }
    finally { await boards.updateOne({ _id: new ObjectId(b1b.id) }, { $set: { workspaceId: new ObjectId(w1.id) } }); }
  });

  test("a JARC.Admin owner without a Member membership gets no write: issuance acts as the owner's own role", async () => {
    await h.as(people.sys, "POST", `/api/v1/workspaces/${w2.id}/members`, { userId: ids.sys.toHexString(), role: "VIEWER" });
    await h.app.db.collection(COLLECTIONS.workspaceMembers).updateMany({ workspaceId: new ObjectId(w2.id), userId: ids.sys }, { $set: { role: "VIEWER", status: "active" } });
    h.perms.grant(people.sys);
    try {
      const res = await h.issue(people.sys, [b2.id]);
      assert.deepEqual([res.status, res.body.error?.code], [403, "WRITE_NOT_PERMITTED"], res.text);
    } finally { h.perms.ungrant(people.sys); }
  });
});

describe("who may create and administer keys (03-OFFBOARDING-DESIGN.md §9)", () => {
  const h = harness();
  let issuer, people, ids, ws, board;
  const list = async (p) => (await h.as(p, "GET", "/api/v1/me/api-tokens")).body;
  const activityIds = async (p) => new Set((await h.as(p, "GET", "/api/v1/me/api-tokens/activity")).body.items.map((e) => e.token?.id).filter(Boolean));

  before(async () => {
    issuer = await createTokenIssuer();
    h.app = await startEntraApp({ issuer, apiTokens: h.apiTokens() });
    people = { sys: issuer.person("Sys Admin", { admin: true }), adm: issuer.person("Ada Keyadmin"), gina: issuer.person("Gina Granted"), olga: issuer.person("Olga Othergranted"), ned: issuer.person("Ned Notgranted"), exa: issuer.person("Exa Exgrantee") };
    h.admins(h.app, people.adm);
    h.perms.grant(people.gina, people.olga, people.exa);
    ids = {};
    for (const [k, p] of Object.entries(people)) ids[k] = await h.userId(p);
    ws = (await h.as(people.sys, "POST", "/api/v1/workspaces", { name: "Keys Space" })).body.workspace;
    board = (await h.as(people.sys, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Keys Board", columns: COLUMNS })).body.board;
    for (const who of ["adm", "gina", "olga", "ned", "exa"]) assert.equal((await h.as(people.sys, "POST", `/api/v1/workspaces/${ws.id}/members`, { userId: ids[who].toHexString(), role: "MEMBER" })).status, 201);
  });
  after(async () => { await h.app?.close(); });

  test("an active user without the grant: 403 API_KEY_CREATION_NOT_PERMITTED on create, rotate and options (direct API)", async () => {
    for (const scopes of [["read"], RW]) {
      const res = await h.issue(people.ned, [board.id], { scopes });
      assert.deepEqual([res.status, res.body.error.code], [403, "API_KEY_CREATION_NOT_PERMITTED"], JSON.stringify(scopes));
    }
    const legacy = await h.as(people.ned, "POST", "/api/v1/me/api-tokens", { name: "x", workspaceId: ws.id, boardIds: [board.id], scopes: ["read"], expiresAt: inDays(30) });
    assert.equal(legacy.body.error.code, "API_KEY_CREATION_NOT_PERMITTED", "the one-workspace request shape too");
    const options = await h.as(people.ned, "GET", "/api/v1/me/api-tokens/options");
    assert.deepEqual([options.status, options.body.error.code], [403, "API_KEY_CREATION_NOT_PERMITTED"]);
    const someone = (await h.issue(people.gina, [board.id], { scopes: ["read"] })).body.token;
    const rotate = await h.as(people.ned, "POST", `/api/v1/me/api-tokens/${someone.id}/rotate`, {});
    assert.deepEqual([rotate.status, rotate.body.error.code], [403, "API_KEY_CREATION_NOT_PERMITTED"]);
    // Their own (empty) list and activity work; the API Explorer stays for administrators.
    assert.deepEqual(await list(people.ned), { items: [], isKeyAdmin: false, canCreateKeys: false });
    assert.equal((await h.as(people.ned, "GET", "/api/v1/me/api-tokens/activity")).status, 200);
    assert.equal((await activityIds(people.ned)).size, 0);
    const explorer = await h.as(people.ned, "GET", `/api/v1/me/api-explorer/boards/${board.id}`);
    assert.deepEqual([explorer.status, explorer.body.error.code], [403, "API_ADMIN_REQUIRED"]);
    // Not injected: nobody but the API administrators may create keys.
    const svc = h.service(), wired = svc.accountPermissions;
    svc.accountPermissions = null;
    try {
      assert.equal((await h.issue(people.gina, [board.id], { scopes: ["read"] })).body.error.code, "API_KEY_CREATION_NOT_PERMITTED");
      assert.equal((await h.issue(people.adm, [board.id], { scopes: ["read"] })).status, 201, "an API administrator still may");
    } finally { svc.accountPermissions = wired; }
    // A failing permission check denies.
    svc.accountPermissions = { mayCreateApiKeys() { throw new Error("synthetic failure"); } };
    try { assert.equal((await h.issue(people.gina, [board.id], { scopes: ["read"] })).body.error.code, "API_KEY_CREATION_NOT_PERMITTED"); }
    finally { svc.accountPermissions = wired; }
  });

  test("an eligible granted ordinary user creates, uses, rotates and revokes their own keys", async () => {
    const read = await h.issue(people.gina, [board.id], { scopes: ["read"], name: "Gina read" });
    const write = await h.issue(people.gina, [board.id], { name: "Gina write" });
    assert.deepEqual([read.status, write.status], [201, 201], write.text);
    assert.deepEqual(write.body.token.access, "read_write");
    assert.equal((await h.authorizeWrite(write.body.token.id, board.id)).ok, true);
    assert.ok((await h.service().authorize(await h.doc(read.body.token.id))).actor);
    const mine = await list(people.gina);
    assert.deepEqual([mine.isKeyAdmin, mine.canCreateKeys], [false, true]);
    assert.ok(mine.items.length >= 2 && mine.items.every((t) => t.mine && t.owner.id === ids.gina.toHexString()), "own keys only");
    assert.equal(mine.items.find((t) => t.id === write.body.token.id).canRotate, true);
    const rotated = await h.as(people.gina, "POST", `/api/v1/me/api-tokens/${write.body.token.id}/rotate`, { graceHours: 0 });
    assert.equal(rotated.status, 201, rotated.text);
    assert.deepEqual(rotated.body.token.scopes, RW);
    assert.equal((await h.authorizeWrite(rotated.body.token.id, board.id)).ok, true);
    const revoked = await h.as(people.gina, "POST", `/api/v1/me/api-tokens/${rotated.body.token.id}/revoke`);
    assert.deepEqual([revoked.status, revoked.body.token.status], [200, "revoked"]);
    assert.equal((await h.authorizeWrite(rotated.body.token.id, board.id)).code, "TOKEN_REVOKED");
    const seen = await activityIds(people.gina);
    assert.ok(seen.has(write.body.token.id) && seen.has(read.body.token.id));
  });

  test("a non-administrator can't list, rotate or revoke another person's key (404); an administrator can list and revoke", async () => {
    const olgas = (await h.issue(people.olga, [board.id], { name: "Olga write" })).body.token;
    assert.ok(!(await list(people.gina)).items.some((t) => t.id === olgas.id), "not listed");
    assert.ok(!(await activityIds(people.gina)).has(olgas.id), "not in their activity");
    const rotate = await h.as(people.gina, "POST", `/api/v1/me/api-tokens/${olgas.id}/rotate`, {});
    assert.deepEqual([rotate.status, rotate.body.error.code], [404, "NOT_FOUND"]);
    const revoke = await h.as(people.gina, "POST", `/api/v1/me/api-tokens/${olgas.id}/revoke`);
    assert.deepEqual([revoke.status, revoke.body.error.code], [404, "NOT_FOUND"]);
    assert.equal((await h.as(people.ned, "POST", `/api/v1/me/api-tokens/${olgas.id}/revoke`)).status, 404, "without the grant too");
    assert.equal((await h.as(people.gina, "POST", `/api/v1/me/api-tokens/${new ObjectId()}/revoke`)).status, 404, "same as an unknown key");
    assert.equal((await h.doc(olgas.id)).revokedAt, null, "untouched");
    assert.equal((await h.authorizeWrite(olgas.id, board.id)).ok, true);
    // The administrator sees every owner's keys and activity, and may revoke anyone's (recorded), but rotates only their own.
    const all = await list(people.adm);
    assert.deepEqual([all.isKeyAdmin, all.canCreateKeys], [true, true]);
    const row = all.items.find((t) => t.id === olgas.id);
    assert.deepEqual([row.mine, row.canRotate, row.owner.id], [false, false, ids.olga.toHexString()]);
    assert.ok((await activityIds(people.adm)).has(olgas.id));
    assert.equal((await h.as(people.adm, "POST", `/api/v1/me/api-tokens/${olgas.id}/rotate`, {})).status, 404, "rotation: own keys only");
    const byAdmin = await h.as(people.adm, "POST", `/api/v1/me/api-tokens/${olgas.id}/revoke`);
    assert.deepEqual([byAdmin.status, byAdmin.body.token.status, byAdmin.body.token.revokedBy.id], [200, "revoked", ids.adm.toHexString()]);
    assert.equal((await h.authorizeWrite(olgas.id, board.id)).code, "TOKEN_REVOKED");
  });

  test("an ex-grantee keeps an existing key working and can revoke it, but can't create, rotate or see the options", async () => {
    const key = (await h.issue(people.exa, [board.id], { name: "Exa write" })).body.token;
    h.perms.ungrant(people.exa);
    try {
      assert.equal((await h.issue(people.exa, [board.id], { scopes: ["read"] })).body.error.code, "API_KEY_CREATION_NOT_PERMITTED");
      assert.equal((await h.as(people.exa, "GET", "/api/v1/me/api-tokens/options")).body.error.code, "API_KEY_CREATION_NOT_PERMITTED");
      assert.equal((await h.as(people.exa, "POST", `/api/v1/me/api-tokens/${key.id}/rotate`, {})).body.error.code, "API_KEY_CREATION_NOT_PERMITTED");
      assert.equal((await h.authorizeWrite(key.id, board.id)).ok, true, "the existing key still writes");
      assert.ok((await h.service().authorize(await h.doc(key.id))).actor, "and reads");
      const own = await list(people.exa);
      assert.deepEqual([own.canCreateKeys, own.isKeyAdmin], [false, false]);
      assert.deepEqual(own.items.map((t) => [t.id, t.mine, t.canRotate, t.status]), [[key.id, true, false, "active"]]);
      assert.ok((await activityIds(people.exa)).has(key.id));
      const revoked = await h.as(people.exa, "POST", `/api/v1/me/api-tokens/${key.id}/revoke`);
      assert.deepEqual([revoked.status, revoked.body.token.status], [200, "revoked"]);
      assert.equal((await h.authorizeWrite(key.id, board.id)).code, "TOKEN_REVOKED");
    } finally { h.perms.grant(people.exa); }
  });
});

describe("open access, members-only and validation workspaces", () => {
  const h = harness();
  let issuer, fake, people, seed, open, listed, synth, oBoard, lBoard, sBoard, keys;

  const start = (membersOnly) => startEntraApp({ issuer, fake, accessPolicy: "development_shared", apiTokens: h.apiTokens(), app: membersOnly ? { membersOnly } : {} });

  before(async () => {
    issuer = await createTokenIssuer();
    fake = new FakeMongoClient();
    people = { sys: issuer.person("Sys Admin", { admin: true }), nora: issuer.person("Nora Nomember"), wade: issuer.person("Wade Wsadmin"), mia: issuer.person("Mia Member") };
    h.perms.grant(people.nora, people.wade, people.mia);
    seed = await start(null);
    for (const p of Object.values(people)) await h.browser(p, seed);
    const mk = async (name) => (await h.as(people.sys, "POST", "/api/v1/workspaces", { name }, seed)).body.workspace;
    const mkBoard = async (w, name) => (await h.as(people.sys, "POST", `/api/v1/workspaces/${w.id}/boards`, { name, columns: COLUMNS }, seed)).body.board;
    open = await mk("Open Write Space"); listed = await mk("Listed Write Space"); synth = await mk("ZZ-SYNTH-Write Validation");
    oBoard = await mkBoard(open, "Open Board"); lBoard = await mkBoard(listed, "Listed Board"); sBoard = await mkBoard(synth, "Synth Board");
    const add = async (w, p, role) => assert.equal((await h.as(people.sys, "POST", `/api/v1/workspaces/${w.id}/members`, { userId: (await h.userId(p, seed)).toHexString(), role }, seed)).status, 201);
    await add(listed, people.wade, "WORKSPACE_ADMIN"); await add(synth, people.wade, "WORKSPACE_ADMIN"); await add(listed, people.mia, "VIEWER");
    // Keys issued BEFORE the workspaces were listed (open access: everyone could write there then).
    const make = async (p, boardIds) => { const r = await h.issue(p, boardIds, { target: seed }); assert.equal(r.status, 201, r.text); return r.body.token.id; };
    keys = { noraOpen: await make(people.nora, [oBoard.id]), noraListed: await make(people.nora, [lBoard.id]), wadeListed: await make(people.wade, [lBoard.id]), wadeSynth: await make(people.wade, [sBoard.id]), miaListed: await make(people.mia, [lBoard.id]) };
    h.app = await start({ workspaceIds: [listed.id, synth.id], tokenIssuance: "workspace_admins" });
  });
  after(async () => { await h.app?.close(); await seed?.close(); });

  test("open access: an employee without a membership writes like their session (WORKSPACE_ADMIN through shared access)", async () => {
    const r = await h.authorizeWrite(keys.noraOpen, oBoard.id);
    assert.equal(r.ok, true, r.message);
    assert.equal(r.value.role, "WORKSPACE_ADMIN");
    assert.equal(r.value.actor.isSystemAdmin, false);
    const issued = await h.issue(people.nora, [oBoard.id]);
    assert.equal(issued.status, 201, "issuance under open access needs no membership");
  });

  test("members-only: only a real Member (or above) membership writes; a non-member gets 404, a Viewer 403", async () => {
    assert.equal((await h.authorizeWrite(keys.wadeListed, lBoard.id)).ok, true);
    assert.deepEqual(sc(await h.authorizeWrite(keys.noraListed, lBoard.id)), [404, "NOT_FOUND"]);
    assert.deepEqual(sc(await h.authorizeWrite(keys.miaListed, lBoard.id)), [403, "WRITE_NOT_PERMITTED"]);
  });

  test("validation (ZZ-SYNTH) workspace: closed to every write key, even its Workspace admin's (nothing audited here)", async () => {
    assert.deepEqual(sc(await h.authorizeWrite(keys.wadeSynth, sBoard.id)), [403, "WRITE_NOT_PERMITTED"]);
    assert.equal(await h.audit().countDocuments({ tokenId: new ObjectId(keys.wadeSynth), action: { $ne: "token.created" } }), 0);
  });

  test("issuance in listed workspaces follows the members-only rules first (validation never; workspace admins only)", async () => {
    assert.equal((await h.issue(people.wade, [sBoard.id])).status, 400, "the validation workspace isn't issuable at all");
    const wade = await h.issue(people.wade, [lBoard.id]);
    assert.equal(wade.status, 201, wade.text);
    assert.deepEqual(wade.body.token.scopes, RW);
    assert.equal((await h.issue(people.mia, [lBoard.id])).status, 400, "a Viewer can't issue in a listed workspace");
    assert.equal((await h.issue(people.nora, [lBoard.id])).status, 400, "a non-member: as if it didn't exist");
  });
});
