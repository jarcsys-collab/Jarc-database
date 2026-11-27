// Owner decision E (EM spec 52 §10): the 30-day observed role is evidence, not proof. Before JARC_ADMIN_POLICY=list, at least two
// listed people incl. the designated Super Admin must complete a FRESH Microsoft sign-in that passes adminFlags() under the
// would-be list policy; each is recorded as an accountAudit entry (user IDs only). Observe mode: records and reports, never decides.
// Synthetic GUIDs and people only. Nothing is activated anywhere.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { parseAdminPolicy, wouldBeListPolicy, readinessVerified, freshAdminReadiness, READINESS_ACTION, READINESS_WINDOW_MS } = require("../src/auth/admin-policy");

const T = "00000000-0000-4000-8000-00000000000f";
const A = "00000000-0000-4000-8000-0000000000a1", B = "00000000-0000-4000-8000-0000000000b2", C = "00000000-0000-4000-8000-0000000000c3";
const OTHER_T = "00000000-0000-4000-8000-0000000000ee";
class ConfigError extends Error {}
const parse = (env, extra = {}) => parseAdminPolicy(env, { tenantId: T, superAdminObjectId: A, ErrorClass: ConfigError, ...extra });

describe("fresh-authentication readiness (pure)", () => {
  const observe = parse({ JARC_ADMIN_POLICY: "observe", JARC_ADMIN_OIDS: `${A},${B},${C}` });
  const now = new Date("2026-12-15T12:00:00Z"), HOUR = 3600 * 1000;
  const SUPER = { tenantId: T, objectId: A };
  const ids = { [A]: new ObjectId(), [B]: new ObjectId(), [C]: new ObjectId() };
  const user = (oid, extra = {}) => ({ _id: ids[oid] || new ObjectId(), tenantId: T, entraObjectId: oid, status: "active", ...extra });
  const ver = (oid, ago = HOUR, extra = {}) => ({ action: READINESS_ACTION, targetUserId: ids[oid], at: new Date(now - ago), ...extra });
  const report = (verifications, users, extra = {}) => freshAdminReadiness(observe, { verifications, users, superAdmin: SUPER, now, ...extra });

  test("the would-be list policy: same list; none under claim or when list mode would refuse to start", () => {
    assert.equal(wouldBeListPolicy(observe).mode, "list");
    assert.equal(wouldBeListPolicy(parse({})), null);
    assert.equal(wouldBeListPolicy(parse({ JARC_ADMIN_POLICY: "observe", JARC_ADMIN_OIDS: `${B},${C}` })), null, "Super Admin not listed: list would refuse");
    const list = parse({ JARC_ADMIN_POLICY: "list", JARC_ADMIN_OIDS: `${A},${B}` });
    assert.equal(wouldBeListPolicy(list), list);
  });

  test("a sign-in verifies only with the fresh claim, listed (tenant-qualified), active and not blocked", () => {
    const s = (oid, extra = {}) => ({ isSystemAdmin: true, tenantId: T, objectId: oid, ...extra });
    const D = "00000000-0000-4000-8000-0000000000d4";
    assert.equal(readinessVerified(observe, { session: s(A), user: user(A) }), true);
    assert.equal(readinessVerified(observe, { session: s(A, { isSystemAdmin: false }), user: user(A) }), false, "revoked Entra role: the fresh token has no claim");
    assert.equal(readinessVerified(observe, { session: s(D), user: user(D) }), false, "unlisted");
    assert.equal(readinessVerified(observe, { session: s(A, { tenantId: OTHER_T }), user: user(A) }), false, "other tenant");
    assert.equal(readinessVerified(observe, { session: s(A), user: user(A, { status: "suspended" }) }), false, "disabled / suspended");
    assert.equal(readinessVerified(observe, { session: s(A), user: user(A), account: { legacy: false, status: "blocked" } }), false, "blocked");
    assert.equal(readinessVerified(observe, { session: s(A), user: user(A), account: { legacy: false, status: "pending" }, accountMode: "enforced" }), false, "pending under enforced");
    assert.equal(readinessVerified(parse({}), { session: s(A), user: user(A) }), false, "claim: nothing is recorded");
  });

  test("ready = >= 2 distinct fresh verifications incl. the Super Admin, each still valid now", () => {
    const users = [user(A), user(B), user(C)];
    assert.equal(report([ver(A), ver(B)], users).ready, true);
    assert.deepEqual(Object.keys(report([], users)).sort(), ["listStartable", "ready", "superAdminVerified", "verified", "windowHours"]);
    assert.equal(report([ver(B), ver(C)], users).ready, false, "not the Super Admin");
    assert.equal(report([ver(A), ver(A, 2 * HOUR)], users).ready, false, "one person twice");
    assert.equal(report([ver(A), ver(B, READINESS_WINDOW_MS + HOUR)], users).ready, false, "stale: older than the window");
    assert.equal(report([ver(A), ver(B)], [user(A), user(B, { adminRoleClearedAt: new Date(now - 10 * 60 * 1000) })]).ready, false, "a later sign-in without the role (revoked in Entra)");
    assert.equal(report([ver(A), ver(B)], [user(A), user(B, { adminRoleClearedAt: new Date(now - 2 * HOUR) })]).ready, true, "cleared before, verified after");
    assert.equal(report([ver(A), ver(B)], [user(A), user(B, { status: "revoked" })]).ready, false, "disabled since");
    assert.equal(report([ver(A), ver(B)], [user(A), user(B, { account: { status: "blocked" } })]).ready, false, "blocked since");
    const shrunk = parse({ JARC_ADMIN_POLICY: "observe", JARC_ADMIN_OIDS: `${A},${C}` });
    assert.equal(freshAdminReadiness(shrunk, { verifications: [ver(A), ver(B)], users, superAdmin: SUPER, now }).ready, false, "removed from the list since");
    assert.equal(report([ver(A), ver(B, -HOUR)], users).ready, false, "a future timestamp never counts");
    assert.equal(report([ver(A), { ...ver(B), action: "account.signed_in" }], users).ready, false, "only the readiness action");
    assert.equal(report([ver(A), ver(B)], [user(A), user(B, { tenantId: OTHER_T })]).ready, false, "tenant-qualified");
    assert.equal(freshAdminReadiness(parse({}), { verifications: [ver(A), ver(B)], users }).ready, false, "claim: never");
    assert.equal(freshAdminReadiness(observe, { verifications: [ver(A), ver(B)], users, now }).ready, false, "no Super Admin configured: never");
  });
});

describe("fresh-authentication readiness (wired: real app on the fake MongoDB)", () => {
  const { startEntraApp, SessionClient } = require("./helpers");
  const { createTokenIssuer } = require("./support/entra-tokens");
  const { FakeMongoClient } = require("./support/fake-mongo");
  const { openStream } = require("./support/sse-client");
  const LIVE = { pollMs: 50, overlapMs: 2000, timings: { session: 100, access: 150, heartbeat: 1000 } };
  const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }];
  let issuer, fake, people, policy;
  const apps = [];
  const start = async (adminPolicy, { accessPolicy, accounts, membersOnly } = {}) => {
    const a = await startEntraApp({ issuer, fake, live: LIVE, ...(accessPolicy ? { accessPolicy } : {}), ...(accounts ? { accounts } : {}), app: { ...(adminPolicy ? { adminPolicy } : {}), ...(membersOnly ? { membersOnly } : {}) } });
    apps.push(a); return a;
  };
  const signIn = async (a, p) => { const c = new SessionClient(a.url, a.entra.appOrigin); assert.equal((await c.signIn(p)).status, 201); return c; };
  const carry = (c, a) => { const n = new SessionClient(a.url, a.entra.appOrigin); n.cookies = new Map(c.cookies); n.csrf = c.csrf; return n; };
  const cookieOf = (c) => [...c.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  const entries = (a) => a.db.collection("accountAudit").find({ action: READINESS_ACTION }).toArray();
  const fresh = async (c) => (await c.request("GET", "/api/v1/admin/system-health")).body.access.adminPolicy.readiness.fresh;

  before(async () => {
    issuer = await createTokenIssuer();
    fake = new FakeMongoClient();
    people = { lia: issuer.person("Lia Super", { admin: true }), sam: issuer.person("Sam Second", { admin: true }), una: issuer.person("Una Unlisted", { admin: true }), eve: issuer.person("Eve Employee") };
    policy = (mode) => parseAdminPolicy({ JARC_ADMIN_POLICY: mode, JARC_ADMIN_OIDS: `${people.lia.oid},${people.sam.oid}` }, { tenantId: issuer.config.tenantId, superAdminObjectId: people.lia.oid });
  });
  after(async () => { for (const a of apps) await a.close(); });

  test("claim records nothing; a stale session never counts; fresh sign-ins of listed claim-holders are recorded (IDs only)", async () => {
    const claim = await start(null);
    const oldLia = await signIn(claim, people.lia);
    await signIn(claim, people.sam);
    assert.equal((await entries(claim)).length, 0, "claim: nothing");
    const obs = await start(policy("observe"), { accounts: { mode: "off", superAdmin: { tenantId: issuer.config.tenantId, objectId: people.lia.oid, email: null } } });
    // The old session presented to the observe app: requests work, no readiness is recorded (no fresh authentication).
    assert.equal((await carry(oldLia, obs).request("GET", "/api/v1/auth/session")).status, 200);
    assert.equal((await entries(obs)).length, 0, "stale session: not counted");
    const lia = await signIn(obs, people.lia);
    assert.deepEqual({ ...await fresh(lia) }, { windowHours: 24, listStartable: true, verified: 1, superAdminVerified: true, ready: false });
    await signIn(obs, people.una); await signIn(obs, people.eve);
    assert.equal((await entries(obs)).length, 1, "unlisted claim-holder and employee: nothing");
    await signIn(obs, people.sam);
    assert.equal((await fresh(lia)).ready, true, "two fresh verifications incl. the Super Admin");
    const docs = await entries(obs);
    assert.equal(docs.length, 2);
    assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(JSON.stringify(docs)), "no object IDs or tenants in the entries");
    assert.ok(docs.every((d) => String(d.targetUserId) === String(d.actorUserId)));
    const samUser = await obs.db.collection("users").findOne({ entraObjectId: people.sam.oid });
    assert.ok(!(await obs.dataLayer.repos.accountAudit.listForUser(samUser._id)).some((d) => d.action === READINESS_ACTION), "not in the per-person history");
    // Sam's role is revoked in Entra: the next sign-in carries no claim → readiness withdrawn at once.
    const samNoRole = { ...people.sam, idToken: (nonce, claims = {}) => people.sam.idToken(nonce, { roles: [], ...claims }) };
    assert.equal((await (await signIn(obs, samNoRole)).request("GET", "/api/v1/auth/session")).body.isSystemAdmin, false);
    assert.deepEqual([(await fresh(lia)).verified, (await fresh(lia)).ready], [1, false]);
    // Re-verified, then disabled: excluded even with a fresh verification.
    await signIn(obs, people.sam);
    assert.equal((await fresh(lia)).ready, true);
    await obs.db.collection("users").updateOne({ _id: samUser._id }, { $set: { status: "suspended" } });
    assert.equal((await fresh(lia)).ready, false);
    await obs.db.collection("users").updateOne({ _id: samUser._id }, { $set: { status: "active" } });
    // Observe never changes a decision: the unlisted claim-holder is still an administrator.
    assert.equal((await (await signIn(obs, people.una)).request("GET", "/api/v1/auth/session")).body.isSystemAdmin, true);
  });

  test("list on existing sessions: an unlisted claim-holder's next request and live stream lose a members-only workspace", async () => {
    const claim = await start(null, { accessPolicy: "development_shared" });
    const una = await signIn(claim, people.una), lia = await signIn(claim, people.lia);
    const ws = (await lia.request("POST", "/api/v1/workspaces", { name: "E restricted" })).body.workspace;
    const board = (await lia.request("POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "E board", columns: COLUMNS })).body.board;
    const restart = await start(policy("list"), { accessPolicy: "development_shared", membersOnly: { workspaceIds: [ws.id], tokenIssuance: "off" } });
    const u2 = carry(una, restart), l2 = carry(lia, restart);
    assert.equal((await u2.request("GET", `/api/v1/boards/${board.id}`)).status, 404, "no longer SYSTEM_ADMIN and not a member");
    assert.equal((await u2.request("GET", "/api/v1/admin/system-health")).status, 403);
    assert.equal((await l2.request("GET", `/api/v1/boards/${board.id}`)).status, 200, "the listed Super Admin keeps it");
    const stream = await openStream(`${restart.url}/api/v1/events`, { headers: { Cookie: cookieOf(u2) } });
    try {
      assert.ok(await stream.waitFor((m) => m.event === "ready"));
      const rec = (await l2.request("POST", `/api/v1/boards/${board.id}/records`, { values: { serial: "E live" } })).body.record;
      await new Promise((r) => setTimeout(r, 500));
      assert.ok(!stream.messages.some((m) => m.event === "change" && m.data.recordId === rec.id), "no event of the listed workspace");
      assert.equal(stream.ended, false, "and no refresh loop");
    } finally { await stream.close(); }
  });
});
