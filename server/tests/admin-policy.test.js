// JARC_ADMIN_POLICY prototype (auth/admin-policy.js; EM plan 52). Pure, synthetic GUIDs only, no MongoDB.
// Wired on authz-config-prep: the W1-W9 cases below run against the real app on the fake MongoDB.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { parseAdminPolicy, effectiveAdminClaim, AdminPolicyObserver, emergencyReadiness } = require("../src/auth/admin-policy");

const T = "00000000-0000-4000-8000-00000000000f";
const A = "00000000-0000-4000-8000-0000000000a1", B = "00000000-0000-4000-8000-0000000000b2", C = "00000000-0000-4000-8000-0000000000c3";
const OTHER_T = "00000000-0000-4000-8000-0000000000ee";
class ConfigError extends Error {}
const parse = (env, extra = {}) => parseAdminPolicy(env, { tenantId: T, superAdminObjectId: A, ErrorClass: ConfigError, ...extra });

describe("parsing", () => {
  test("unset / empty → claim; the list is ignored (not parsed) under claim, so recovery can't be blocked", () => {
    assert.equal(parse({}).mode, "claim");
    assert.equal(parse({ JARC_ADMIN_POLICY: "" }).mode, "claim");
    const p = parse({ JARC_ADMIN_POLICY: "claim", JARC_ADMIN_OIDS: "not-a-guid" });
    assert.equal(p.mode, "claim"); assert.equal(p.listIgnored, true); assert.equal(p.objectIds.size, 0);
  });
  test("any other value refuses start-up", () => {
    for (const bad of ["CLAIM", "List", " list", "on", "true", "shadow:list", 1]) assert.throws(() => parse({ JARC_ADMIN_POLICY: bad }), ConfigError);
  });
  test("observe / list: GUIDs only, 2..20 distinct, duplicates collapsed", () => {
    for (const mode of ["observe", "list"]) {
      assert.throws(() => parse({ JARC_ADMIN_POLICY: mode }), /at least 2/);
      assert.throws(() => parse({ JARC_ADMIN_POLICY: mode, JARC_ADMIN_OIDS: A }), /at least 2/);
      assert.throws(() => parse({ JARC_ADMIN_POLICY: mode, JARC_ADMIN_OIDS: `${A},${A.toUpperCase()}` }), /at least 2/);
      assert.throws(() => parse({ JARC_ADMIN_POLICY: mode, JARC_ADMIN_OIDS: `${A},someone@example.com` }), /GUIDs/);
      const many = Array.from({ length: 21 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`).concat(A).join(",");
      assert.throws(() => parse({ JARC_ADMIN_POLICY: mode, JARC_ADMIN_OIDS: many }), /at most 20/);
      const p = parse({ JARC_ADMIN_POLICY: mode, JARC_ADMIN_OIDS: ` ${A}; ${B.toUpperCase()} ,${B}` });
      assert.equal(p.objectIds.size, 2); assert.equal(p.duplicates, 1);
    }
  });
  test("list needs the configured Super Admin object ID, listed; observe only reports it", () => {
    assert.throws(() => parse({ JARC_ADMIN_POLICY: "list", JARC_ADMIN_OIDS: `${B},${C}` }), /JARC_SUPER_ADMIN_OBJECT_ID/);
    assert.throws(() => parse({ JARC_ADMIN_POLICY: "list", JARC_ADMIN_OIDS: `${A},${B}` }, { superAdminObjectId: null }), /JARC_SUPER_ADMIN_OBJECT_ID/);
    assert.equal(parse({ JARC_ADMIN_POLICY: "observe", JARC_ADMIN_OIDS: `${B},${C}` }).superAdminListed, false);
  });
  test("observe / list without a tenant refuse start-up", () => {
    assert.throws(() => parse({ JARC_ADMIN_POLICY: "list", JARC_ADMIN_OIDS: `${A},${B}` }, { tenantId: null }), /ENTRA_TENANT_ID/);
  });
  test("error messages never echo a listed value", () => {
    try { parse({ JARC_ADMIN_POLICY: "list", JARC_ADMIN_OIDS: `${A},bad-${B}` }); } catch (e) { assert.ok(!e.message.includes(A) && !e.message.includes(B)); }
  });
});

describe("decisions", () => {
  const list = parse({ JARC_ADMIN_POLICY: "list", JARC_ADMIN_OIDS: `${A},${B}` });
  const observe = parse({ JARC_ADMIN_POLICY: "observe", JARC_ADMIN_OIDS: `${A},${B}` });
  const claim = parse({});
  const cases = [
    { who: "claim + listed", id: { claim: true, tenantId: T, objectId: A }, claim: true, observe: true, list: true },
    { who: "claim + listed (upper case)", id: { claim: true, tenantId: T.toUpperCase(), objectId: B.toUpperCase() }, claim: true, observe: true, list: true },
    { who: "claim, not listed", id: { claim: true, tenantId: T, objectId: C }, claim: true, observe: true, list: false },
    { who: "listed, no claim (list alone never grants)", id: { claim: false, tenantId: T, objectId: A }, claim: false, observe: false, list: false },
    { who: "listed OID, other tenant", id: { claim: true, tenantId: OTHER_T, objectId: A }, claim: true, observe: true, list: false },
    { who: "claim not strictly true", id: { claim: "true", tenantId: T, objectId: A }, claim: false, observe: false, list: false }
  ];
  for (const c of cases) test(c.who, () => {
    assert.equal(effectiveAdminClaim(claim, c.id), c.claim);
    assert.equal(effectiveAdminClaim(observe, c.id), c.observe);
    assert.equal(effectiveAdminClaim(list, c.id), c.list);
  });
  test("claim and observe are identical to the raw claim for every input (observe never changes a decision)", () => {
    for (const c of cases) assert.equal(effectiveAdminClaim(observe, c.id), effectiveAdminClaim(claim, c.id));
    assert.equal(effectiveAdminClaim(null, { claim: true }), true);
  });
});

describe("observe counters", () => {
  test("two counts only, no identifiers; non-observe modes count nothing", () => {
    const o = new AdminPolicyObserver(parse({ JARC_ADMIN_POLICY: "observe", JARC_ADMIN_OIDS: `${A},${B}` }));
    o.observe({ claim: true, tenantId: T, objectId: A }); o.observe({ claim: true, tenantId: T, objectId: C }); o.observe({ claim: false, tenantId: T, objectId: C });
    o.observe(undefined);
    const out = o.drain();
    assert.deepEqual(out, { would_keep: 1, would_drop: 1 });
    assert.ok(!JSON.stringify(out).match(/[0-9a-f]{8}-/));
    assert.deepEqual(o.drain(), { would_keep: 0, would_drop: 0 });
    const l = new AdminPolicyObserver(parse({ JARC_ADMIN_POLICY: "list", JARC_ADMIN_OIDS: `${A},${B}` }));
    l.observe({ claim: true, tenantId: T, objectId: C });
    assert.deepEqual(l.drain(), { would_keep: 0, would_drop: 0 });
  });
});

describe("emergency readiness", () => {
  const policy = parse({ JARC_ADMIN_POLICY: "observe", JARC_ADMIN_OIDS: `${A},${B},${C}` });
  const now = new Date("2026-12-15T00:00:00Z"), day = 24 * 3600 * 1000;
  const u = (oid, extra) => ({ tenantId: T, entraObjectId: oid, status: "active", adminRoleSeenAt: new Date(now - day), ...extra });
  const SUPER = { tenantId: T, objectId: A };
  const ready = (users, extra = {}) => emergencyReadiness(policy, users, { now, superAdmin: SUPER, ...extra });
  test("ready only with >= 2 distinct listed, usable people seen with the claim recently, the designated Super Admin among them", () => {
    assert.equal(ready([u(A), u(A)]).ready, false);
    assert.equal(ready([u(A), u(B)]).ready, true);
    assert.equal(ready([u(B), u(C)]).ready, false, "two usable, but not the designated Super Admin");
    assert.equal(ready([u(B), u(C)]).superAdminReady, false);
    assert.equal(emergencyReadiness(policy, [u(A), u(B)], { now }).ready, false, "no Super Admin configured: never ready");
    assert.equal(ready([u(A), u(B, { adminRoleClearedAt: new Date(now - 1000) })]).ready, false);
    assert.equal(ready([u(A), u(B, { adminRoleSeenAt: new Date(now - 40 * day) })]).ready, false);
    assert.equal(ready([u(A), u(B, { status: "disabled" })]).ready, false);
    assert.equal(ready([u(A), u(B, { status: "suspended" })]).ready, false, "P3 suspended");
    assert.equal(ready([u(A), u(B, { account: { status: "blocked" } })]).ready, false);
    assert.equal(ready([u(A), u(B, { account: { status: "pending" } })], { accountMode: "enforced" }).ready, false, "pending under enforced");
    assert.equal(ready([u(A), u(B, { tenantId: OTHER_T })]).ready, false);
    assert.deepEqual(Object.keys(ready([u(A)])).sort(), ["listed", "observedWithClaim", "ready", "superAdminReady"]);
  });
});

// Wiring (spec 52 §7 W1-W9): the real app with Entra sign-in on the fake MongoDB, synthetic people only.
describe("wiring", () => {
  const { startEntraApp, SessionClient, entraEnv } = require("./helpers");
  const { createTokenIssuer } = require("./support/entra-tokens");
  const { FakeMongoClient } = require("./support/fake-mongo");
  const { openStream } = require("./support/sse-client");
  const { loadConfig } = require("../src/config");
  const { adminFlags, describeAdminPolicy } = require("../src/auth/admin-policy");
  const { jarcAdminStatus, jarcAdminRefusal } = require("../src/auth/accounts");
  const { Access } = require("../src/auth/access");
  const { AccessAdminService } = require("../src/employees/access-admin");
  const { checkProductionApproval } = require("../src/migration/monday/production-target");
  const { ObjectId } = require("mongodb");
  const LIVE = { pollMs: 50, overlapMs: 2000, timings: { session: 100, access: 150, heartbeat: 1000 } };
  const HOUR = 3600 * 1000;
  let issuer, fake, people, policyFor;
  const apps = [];
  const start = async (adminPolicy, extra = {}) => { const a = await startEntraApp({ issuer, fake, live: LIVE, app: adminPolicy ? { adminPolicy } : {}, ...extra }); apps.push(a); return a; };
  // The same browser session (cookies + CSRF) presented to another app instance on the same database: no re-sign-in.
  const carry = (client, target) => { const c = new SessionClient(target.url, target.entra.appOrigin); c.cookies = new Map(client.cookies); c.csrf = client.csrf; return c; };
  const sessionOf = async (c) => (await c.request("GET", "/api/v1/auth/session")).body;
  const cookieOf = (client) => [...client.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  let claimApp, browsers;

  before(async () => {
    issuer = await createTokenIssuer();
    fake = new FakeMongoClient();
    people = { lia: issuer.person("Lia Listed", { admin: true }), sam: issuer.person("Sam Second", { admin: true }), una: issuer.person("Una Unlisted", { admin: true }), eve: issuer.person("Eve Employee"), lee: issuer.person("Lee Listed No Claim") };
    policyFor = (mode, list = [people.lia, people.sam, people.lee]) => parseAdminPolicy({ JARC_ADMIN_POLICY: mode, JARC_ADMIN_OIDS: list.map((p) => p.oid).join(",") }, { tenantId: issuer.config.tenantId, superAdminObjectId: people.lia.oid });
    claimApp = await start(null);
    browsers = {};
    for (const [k, p] of Object.entries(people)) { const c = new SessionClient(claimApp.url, claimApp.entra.appOrigin); assert.equal((await c.signIn(p)).status, 201); browsers[k] = c; }
  });
  after(async () => { for (const a of apps) await a.close(); });

  test("W1/W7 read-time policy: existing sessions change on their next request, and recovery to claim restores them", async () => {
    assert.deepEqual([(await sessionOf(browsers.una)).isSystemAdmin, (await sessionOf(browsers.lia)).isSystemAdmin], [true, true], "claim: today");
    const listApp = await start(policyFor("list"));
    const una = carry(browsers.una, listApp), lia = carry(browsers.lia, listApp), lee = carry(browsers.lee, listApp);
    assert.equal((await sessionOf(una)).isSystemAdmin, false, "unlisted claim-holder: not admin, without signing in again");
    assert.equal((await sessionOf(lia)).isSystemAdmin, true, "listed claim-holder: admin");
    assert.equal((await sessionOf(lee)).isSystemAdmin, false, "listed without the claim: the list alone never grants");
    // Recovery: a restart with claim (the list may stay set, even broken) → today's behaviour for the same sessions.
    const back = await start(parseAdminPolicy({ JARC_ADMIN_POLICY: "claim", JARC_ADMIN_OIDS: "not-a-guid" }, { tenantId: issuer.config.tenantId }));
    assert.equal((await sessionOf(carry(browsers.una, back))).isSystemAdmin, true);
    assert.doesNotThrow(() => loadConfig(entraEnv({ JARC_ADMIN_POLICY: "claim", JARC_ADMIN_OIDS: "broken" })));
    assert.throws(() => loadConfig(entraEnv({ JARC_ADMIN_POLICY: "list", JARC_ADMIN_OIDS: "broken" })), (e) => e.name === "ConfigError" && !e.message.includes("broken"));
  });

  test("W2 list: an unlisted claim-holder loses every administrator right (session, workspaces, admin pages, imports, workspace create)", async () => {
    const listApp = await start(policyFor("list"));
    const una = carry(browsers.una, listApp), lia = carry(browsers.lia, listApp);
    const ws = await lia.request("POST", "/api/v1/workspaces", { name: "Admin-made" });
    assert.equal(ws.status, 201, "a listed admin can create workspaces (role_based)");
    assert.deepEqual((await una.request("GET", "/api/v1/workspaces")).body.items.map((w) => w.id).filter((id) => id === ws.body.workspace.id), [], "no SYSTEM_ADMIN visibility");
    assert.equal((await una.request("GET", `/api/v1/workspaces/${ws.body.workspace.id}`)).status, 404);
    assert.equal((await una.request("POST", "/api/v1/workspaces", { name: "Nope" })).status, 403);
    assert.equal((await una.request("GET", "/api/v1/admin/system-health")).status, 403);
    assert.equal((await una.request("GET", "/api/v1/admin/activity")).status, 403);
    assert.equal((await una.request("POST", "/api/v1/imports", {})).status, 403);
    assert.equal((await lia.request("GET", "/api/v1/admin/system-health")).status, 200);
    const me = (await una.request("GET", "/api/v1/me")).body;
    assert.equal(me.isSystemAdmin, false);
  });

  test("W2 observe: every response identical to claim; only two counters move; System Health shows counts, no IDs", async () => {
    const observeApp = await start(policyFor("observe"));
    const una = carry(browsers.una, observeApp);
    const strip = (b) => { const { csrfToken, expiresAt, idleExpiresAt, ...rest } = b; return rest; };
    assert.deepEqual(strip(await sessionOf(una)), strip(await sessionOf(carry(browsers.una, claimApp))));
    // A fresh sign-in is what the observer counts.
    for (const p of [people.una, people.lia, people.eve]) { const c = new SessionClient(observeApp.url, observeApp.entra.appOrigin); assert.equal((await c.signIn(p)).status, 201); }
    const lia = new SessionClient(observeApp.url, observeApp.entra.appOrigin); await lia.signIn(people.lia);
    const health = (await lia.request("GET", "/api/v1/admin/system-health")).body.access.adminPolicy;
    assert.equal(health.mode, "observe");
    assert.deepEqual(health.observed, { would_keep: 2, would_drop: 1 });
    assert.equal(health.listed, 3);
    assert.deepEqual(Object.keys(health.readiness).sort(), ["fresh", "listed", "observedWithClaim", "ready", "superAdminReady"]);
    assert.deepEqual(Object.keys(health.readiness.fresh).sort(), ["listStartable", "ready", "superAdminVerified", "verified", "windowHours"]);
    assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(JSON.stringify(health)), "no object IDs");
  });

  test("W3 hasAdminAppRole is the effective value: bootstrap eligibility refused for an unlisted claim-holder; SSE has no refresh loop", async () => {
    const listApp = await start(policyFor("list"));
    const svc = listApp.dataLayer.services.accounts;
    const una = await listApp.db.collection("users").findOne({ entraObjectId: people.una.oid });
    const session = await listApp.db.collection("sessions").findOne({ userId: una._id });
    svc.configure({ mode: "staged", superAdmin: { tenantId: issuer.config.tenantId, objectId: people.una.oid, email: null }, entra: listApp.entra, environment: "test", adminPolicy: policyFor("list") });
    svc.tracking = true;
    const refused = await svc.eligibility({ kind: "entra", userId: una._id }, session);
    assert.ok(refused.problems.some((p) => /JARC\.Admin/.test(p)), JSON.stringify(refused.problems));
    svc.configure({ mode: "staged", superAdmin: { tenantId: issuer.config.tenantId, objectId: people.una.oid, email: null }, entra: listApp.entra, environment: "test", adminPolicy: null });
    const allowed = await svc.eligibility({ kind: "entra", userId: una._id }, session);
    assert.ok(!allowed.problems.some((p) => /JARC\.Admin/.test(p)), "claim: the same session carries it");
    // The account service's own grant check reads actor.hasAdminAppRole, which the session middleware now sets effectively.
    assert.throws(() => svc.checkGrant({ hasAdminAppRole: false }, "SUPER_ADMIN", "GRANT SUPER ADMIN"), /JARC\.Admin/);
    // Live updates: the stream compares effective with effective → stays open (no refresh loop) for an unlisted claim-holder.
    const c = carry(browsers.una, listApp);
    const stream = await openStream(`${listApp.url}/api/v1/events`, { headers: { Cookie: cookieOf(c) } });
    try {
      assert.ok(await stream.waitFor((m) => m.event === "ready"));
      await new Promise((r) => setTimeout(r, 500)); // five session checks
      assert.equal(stream.ended, false, "not refreshed in a loop");
    } finally { await stream.close(); }
  });

  test("W4 fresh authentication keeps the RAW claim in every mode (stricter for unlisted claim-holders)", async () => {
    for (const mode of ["claim", "observe", "list"]) {
      const a = await start(mode === "claim" ? null : policyFor(mode));
      for (const p of [people.una, people.lia]) {
        const c = new SessionClient(a.url, a.entra.appOrigin); assert.equal((await c.signIn(p)).status, 201);
        const user = await a.db.collection("users").findOne({ entraObjectId: p.oid });
        for (const s of await a.db.collection("sessions").find({ userId: user._id }).toArray()) await a.db.collection("sessions").updateOne({ _id: s._id }, { $set: { createdAt: new Date(s.createdAt.getTime() - 2 * HOUR) } });
        const res = await c.request("POST", "/api/v1/imports", {});
        assert.equal(res.body?.error?.code, "REAUTH_REQUIRED", `${mode} ${p.name}`);
      }
      const e = new SessionClient(a.url, a.entra.appOrigin); await e.signIn(people.eve);
      assert.notEqual((await e.request("POST", "/api/v1/imports", {})).body?.error?.code, "REAUTH_REQUIRED", "no claim: never gated");
    }
  });

  test("W5 protection: listed people are TARGET_JARC_ADMIN; LAST_USABLE_JARC_ADMIN counts effective admins only in list", async () => {
    const user = (p, extra = {}) => ({ _id: new ObjectId(), tenantId: issuer.config.tenantId, entraObjectId: p.oid, status: "active", ...extra });
    assert.equal(jarcAdminStatus({ user: user(people.lee), listed: true }), "listed");
    assert.equal(jarcAdminRefusal("listed"), "TARGET_JARC_ADMIN");
    assert.equal(jarcAdminStatus({ user: user(people.una, { adminRoleSeenAt: new Date() }) }), "role", "raw claim still protected");
    assert.equal(jarcAdminStatus({ user: user(people.eve, { adminRoleClearedAt: new Date() }) }), "not_seen");
    const target = user(people.lia, { adminRoleSeenAt: new Date() });
    const candidates = { unlistedRole: user(people.una, { adminRoleSeenAt: new Date() }), listedNoClaim: user(people.lee), listedRole: user(people.sam, { adminRoleSeenAt: new Date() }) };
    // The two guard methods on their own (the full service needs Employee Management): same fields the constructor sets.
    const service = (adminPolicy, list) => Object.assign(Object.create(AccessAdminService.prototype), {
      repos: { users: { listJarcAdminCandidates: async () => list }, sessions: { listLiveAdminSessions: async () => [], listLiveForUser: async () => [] } },
      access: new Access({}), tenantId: issuer.config.tenantId, superAdmin: null, now: () => new Date(),
      adminPolicy: adminPolicy && adminPolicy.mode !== "claim" ? adminPolicy : null
    });
    const other = (policy, list) => service(policy, list).otherUsableJarcAdmin(target);
    assert.equal(String(await other(null, [candidates.unlistedRole])), String(candidates.unlistedRole._id), "claim: a recorded claim counts (today)");
    assert.equal(await other(policyFor("list"), [candidates.unlistedRole]), null, "list: an unlisted claim-holder is not an effective admin");
    assert.equal(await other(policyFor("list"), [candidates.listedNoClaim]), null, "list: listed alone is not an effective admin");
    assert.equal(String(await other(policyFor("list"), [candidates.listedNoClaim, candidates.listedRole])), String(candidates.listedRole._id));
    assert.equal(String(await other(policyFor("observe"), [candidates.unlistedRole])), String(candidates.unlistedRole._id), "observe: today's decision");
    assert.equal(await service(policyFor("observe"), []).jarcAdminKind(user(people.lee), null, null), "listed", "listed people are protected (observe and list)");
    assert.equal(await service(null, []).jarcAdminKind(user(people.lee), null, null), "unknown", "claim: today");
  });

  test("W6 ACCOUNT_MANAGEMENT=enforced: isSystemAdmin is the active Super Admin account in every policy; hasAdminAppRole narrowed in list", () => {
    const session = { isSystemAdmin: true, tenantId: issuer.config.tenantId, objectId: people.una.oid };
    const superAccount = { legacy: false, status: "active", role: "SUPER_ADMIN" }, member = { legacy: false, status: "active", role: "MEMBER" };
    for (const policy of [null, policyFor("observe"), policyFor("list")]) {
      assert.equal(adminFlags(policy, { session, accountMode: "enforced", account: superAccount }).isSystemAdmin, true);
      assert.equal(adminFlags(policy, { session, accountMode: "enforced", account: member }).isSystemAdmin, false);
    }
    assert.equal(adminFlags(policyFor("list"), { session, accountMode: "enforced", account: superAccount }).hasAdminAppRole, false, "unlisted");
    assert.equal(adminFlags(null, { session, accountMode: "enforced", account: superAccount }).hasAdminAppRole, true);
    assert.deepEqual({ ...adminFlags(null, { session: { isSystemAdmin: "yes" } }) }, { hasAdminAppRole: true, isSystemAdmin: true }, "claim: Boolean(stored claim), exactly today's rule");
  });

  test("W8 config: parsed with ConfigError, unset = claim; the start-up line names the mode and counts only", () => {
    assert.equal(loadConfig(entraEnv({})).adminPolicy.mode, "claim");
    const tenant = entraEnv({}).ENTRA_TENANT_ID;
    const env = entraEnv({ JARC_ADMIN_POLICY: "list", JARC_ADMIN_OIDS: `${A},${B},${A}`, JARC_SUPER_ADMIN_TENANT_ID: tenant, JARC_SUPER_ADMIN_OBJECT_ID: A });
    const config = loadConfig(env);
    assert.equal(config.adminPolicy.mode, "list");
    const line = describeAdminPolicy(config.adminPolicy);
    assert.equal(line, "JARC_ADMIN_POLICY=list, listed administrators: 2 (1 duplicate entries ignored)");
    assert.throws(() => loadConfig({ ...env, JARC_SUPER_ADMIN_OBJECT_ID: C }), (e) => e.name === "ConfigError" && /JARC_SUPER_ADMIN_OBJECT_ID/.test(e.message));
    assert.throws(() => loadConfig({ ...env, JARC_ADMIN_POLICY: "List" }), (e) => e.name === "ConfigError");
    assert.equal(describeAdminPolicy(loadConfig(entraEnv({ JARC_ADMIN_OIDS: A })).adminPolicy), "JARC_ADMIN_POLICY=claim (JARC_ADMIN_OIDS set but ignored under claim)");
    assert.throws(() => loadConfig({ JARC_ADMIN_POLICY: "observe", JARC_ADMIN_OIDS: `${A},${B}` }), /ENTRA_TENANT_ID/, "dev sign-in can't use observe/list");
  });

  test("W9 migration CLI: in list mode the operator must also be listed; a broken process policy refuses", () => {
    const approval = { kind: "monday-migration-approval", version: 3, scope: "production" };
    const operatorAuth = (p) => ({ tid: issuer.config.tenantId, oid: p.oid, roles: ["JARC.Admin"], auth_time: Date.now() / 1000 });
    const policyProblem = (problems) => problems.some((x) => /JARC_ADMIN_POLICY/.test(x));
    assert.equal(policyProblem(checkProductionApproval(approval, { operatorAuth: operatorAuth(people.una), adminPolicy: policyFor("list") })), true);
    assert.equal(policyProblem(checkProductionApproval(approval, { operatorAuth: operatorAuth(people.lia), adminPolicy: policyFor("list") })), false);
    assert.equal(policyProblem(checkProductionApproval(approval, { operatorAuth: operatorAuth(people.una), adminPolicy: policyFor("observe") })), false, "observe changes nothing");
    assert.equal(policyProblem(checkProductionApproval(approval, { operatorAuth: operatorAuth(people.una), adminPolicy: null })), false, "claim");
    const saved = { ...process.env };
    try {
      process.env.JARC_ADMIN_POLICY = "list"; process.env.JARC_ADMIN_OIDS = "broken";
      assert.equal(policyProblem(checkProductionApproval(approval, { operatorAuth: operatorAuth(people.lia) })), true, "invalid → refused, never claim");
    } finally { for (const k of ["JARC_ADMIN_POLICY", "JARC_ADMIN_OIDS"]) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
  });
});
