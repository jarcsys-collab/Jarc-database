// JARC_ADMIN_POLICY prototype (auth/admin-policy.js; EM plan 52). Pure, synthetic GUIDs only, no MongoDB.
// The wiring cases (session.js, routes/auth.js, events.js, P4-0 guards) are PENDING (todo) until the module is wired.
const { test, describe } = require("node:test");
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
  test("ready only with >= 2 distinct listed, usable people seen with the claim recently", () => {
    assert.equal(emergencyReadiness(policy, [u(A), u(A)], { now }).ready, false);
    assert.equal(emergencyReadiness(policy, [u(A), u(B)], { now }).ready, true);
    assert.equal(emergencyReadiness(policy, [u(A), u(B, { adminRoleClearedAt: new Date(now - 1000) })], { now }).ready, false);
    assert.equal(emergencyReadiness(policy, [u(A), u(B, { adminRoleSeenAt: new Date(now - 40 * day) })], { now }).ready, false);
    assert.equal(emergencyReadiness(policy, [u(A), u(B, { status: "disabled" })], { now }).ready, false);
    assert.equal(emergencyReadiness(policy, [u(A), u(B, { tenantId: OTHER_T })], { now }).ready, false);
    assert.deepEqual(Object.keys(emergencyReadiness(policy, [u(A)], { now })).sort(), ["listed", "observedWithClaim", "ready"]);
  });
});

// PENDING until wired (spec 52 §4). Each is a real-session test with synthetic users.
describe("wiring (pending)", () => {
  for (const name of [
    "W1 session.js:168/:206 + routes/auth.js:106 use effectiveAdminClaim on the STORED raw claim (no re-sign-in needed after a policy change)",
    "W2 list: unlisted claim-holder → isSystemAdmin false on /auth/session, /workspaces, /admin/*, System Health admin flags, monday integration",
    "W3 list: hasAdminAppRole = effective (account-service.js:153, superAdminEligibility accounts.js:124) and events.js:162 compares effective with effective (no refresh loop)",
    "W4 adminFreshUntil / REAUTH_REQUIRED unchanged in every mode (raw claim; stricter for unlisted claim-holders)",
    "W5 P4-0 protection: TARGET_JARC_ADMIN for raw claim-holders AND listed people; LAST_USABLE_JARC_ADMIN counts effective admins only",
    "W6 ACCOUNT_MANAGEMENT=enforced: isSystemAdmin stays isActiveSuperAdmin(account) in every policy",
    "W7 recovery: restart with JARC_ADMIN_POLICY=claim (bad JARC_ADMIN_OIDS left in place) → today's behaviour for existing sessions",
    "W8 config/index.js wraps the parser in ConfigError; start-up log prints mode + counts only",
    "W9 production-target.js:123 (migration CLI) applies the same list in list mode"
  ]) test(name, { todo: true });
});
