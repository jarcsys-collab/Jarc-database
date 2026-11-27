// JARC_ADMIN_POLICY = claim | observe | list, with JARC_ADMIN_OIDS (EM plan 49 §8, verification spec 52). Unset = claim = today.
// Wired (authz-config-prep): config/index.js parses it (ConfigError on any violation); adminFlags() below is THE one function that
// turns a stored session into the request's administrator flags, used by routes/auth.js (sign-in), auth/session.js (every
// request, stillSystemAdmin), routes/events.js (live-update change detection) and services/account-service.js (bootstrap). The
// migration CLI (migration/monday/production-target.js) applies listedIdentity() to the operator in list mode.
//
//   claim    (unset / empty) today's behaviour: a JARC administrator is a session whose ID token carried ENTRA_ADMIN_ROLE.
//            JARC_ADMIN_OIDS is IGNORED (not even parsed), so recovery to claim can never be blocked by a bad list.
//   observe  as claim for every decision; each claim-holder is classified would_keep / would_drop and only those two counts
//            are kept (no IDs, OIDs, names or tenants).
//   list     administrator = the claim AND the verified identity (tenant + object ID) in JARC_ADMIN_OIDS. The list alone never
//            grants anything.
// observe / list need a valid list: GUIDs only, 2..20 distinct entries; list also needs JARC_SUPER_ADMIN_OBJECT_ID set and listed.
// Any violation throws (the caller wraps it as ConfigError: start-up stops; Railway keeps the previous deployment serving).
//
// Pure and worker-safe: no I/O; the only require is auth/accounts.js (pure, no I/O either).
//
// Rules kept (spec 52 §2): the STORED claim stays raw (sessions.isSystemAdmin, users.adminRoleSeenAt); the policy is applied at
// READ time, so a restart with a new policy changes every existing session on its next request (no re-sign-in, no migration) and
// recovery to claim restores administrators at once. Fresh authentication (adminFreshUntil) keeps reading the raw claim (it can
// only add REAUTH_REQUIRED). ACCOUNT_MANAGEMENT=enforced: isSystemAdmin is the active Super Admin account in every mode; the
// policy narrows hasAdminAppRole (granting SUPER_ADMIN, the bootstrap) only.
const { isActiveSuperAdmin } = require("./accounts");
const MODES = Object.freeze(["claim", "observe", "list"]);
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MIN_ADMINS = 2;
const MAX_ADMINS = 20;

function parseAdminPolicy(env = {}, { tenantId = null, superAdminObjectId = null, ErrorClass = Error } = {}) {
  const raw = env.JARC_ADMIN_POLICY;
  const mode = raw === undefined || raw === null || raw === "" ? "claim" : raw;
  if (typeof mode !== "string" || !MODES.includes(mode)) throw new ErrorClass("JARC_ADMIN_POLICY must be claim, observe or list.");
  if (mode === "claim") return Object.freeze({ mode, tenantId: null, objectIds: Object.freeze(new Set()), listIgnored: Boolean(env.JARC_ADMIN_OIDS) });
  if (typeof tenantId !== "string" || !GUID.test(tenantId.toLowerCase())) throw new ErrorClass("JARC_ADMIN_POLICY needs ENTRA_TENANT_ID.");
  const ids = String(env.JARC_ADMIN_OIDS || "").split(/[\s,;]+/).filter(Boolean).map((id) => id.toLowerCase());
  if (ids.some((id) => !GUID.test(id))) throw new ErrorClass("JARC_ADMIN_OIDS must list Microsoft Entra object IDs (GUIDs), separated by commas.");
  const unique = new Set(ids);
  if (unique.size < MIN_ADMINS) throw new ErrorClass(`JARC_ADMIN_POLICY=${mode} needs at least ${MIN_ADMINS} different people in JARC_ADMIN_OIDS.`);
  if (unique.size > MAX_ADMINS) throw new ErrorClass(`JARC_ADMIN_OIDS can list at most ${MAX_ADMINS} people.`);
  const owner = typeof superAdminObjectId === "string" && superAdminObjectId ? superAdminObjectId.toLowerCase() : null;
  if (mode === "list" && (!owner || !unique.has(owner))) throw new ErrorClass("JARC_ADMIN_POLICY=list needs JARC_SUPER_ADMIN_OBJECT_ID set and included in JARC_ADMIN_OIDS.");
  return Object.freeze({ mode, tenantId: tenantId.toLowerCase(), objectIds: Object.freeze(unique), duplicates: ids.length - unique.size, superAdminListed: Boolean(owner && unique.has(owner)) });
}

// Frozen Set: Object.freeze does not stop add(), so membership is read through this helper only.
const listed = (policy, identity) => Boolean(policy && policy.tenantId && identity
  && typeof identity.tenantId === "string" && identity.tenantId.toLowerCase() === policy.tenantId
  && typeof identity.objectId === "string" && policy.objectIds.has(identity.objectId.toLowerCase()));

// The effective JARC.Admin flag. claim: the stored claim (session.isSystemAdmin === true). list: claim AND listed.
function effectiveAdminClaim(policy, { claim, tenantId, objectId } = {}) {
  if (claim !== true) return false;
  if (!policy || policy.mode !== "list") return true;
  return listed(policy, { tenantId, objectId });
}

// THE effective administrator decision for one stored session (or { isSystemAdmin, tenantId, objectId } of a fresh sign-in).
// → { hasAdminAppRole, isSystemAdmin }. claim / observe: exactly today's rule (Boolean(session.isSystemAdmin)).
function adminFlags(policy, { session, accountMode = "off", account = null } = {}) {
  const hasAdminAppRole = effectiveAdminClaim(policy, { claim: Boolean(session?.isSystemAdmin), tenantId: session?.tenantId, objectId: session?.objectId });
  return Object.freeze({ hasAdminAppRole, isSystemAdmin: accountMode === "enforced" ? isActiveSuperAdmin(account) : hasAdminAppRole });
}
// Whether the list names this verified identity (observe and list; always false under claim). Protection and readiness only:
// being listed never grants anything.
const listedIdentity = (policy, identity) => Boolean(policy && policy.mode !== "claim") && listed(policy, identity);

// The start-up log line: mode and counts only, never an object ID or a tenant.
function describeAdminPolicy(policy) {
  if (!policy || policy.mode === "claim") return `JARC_ADMIN_POLICY=claim${policy?.listIgnored ? " (JARC_ADMIN_OIDS set but ignored under claim)" : ""}`;
  return `JARC_ADMIN_POLICY=${policy.mode}, listed administrators: ${policy.objectIds.size}${policy.duplicates ? ` (${policy.duplicates} duplicate entries ignored)` : ""}`;
}

// observe-mode counters: two numbers per window, nothing else. Never throws, never changes a decision.
class AdminPolicyObserver {
  #counts = { would_keep: 0, would_drop: 0 };
  constructor(policy) { this.policy = policy; Object.freeze(this); }
  observe(identity) {
    try {
      if (this.policy?.mode !== "observe" || identity?.claim !== true) return;
      this.#counts[listed(this.policy, identity) ? "would_keep" : "would_drop"] += 1;
    } catch { /* never affects a sign-in */ }
  }
  drain() { const out = { ...this.#counts }; this.#counts.would_keep = 0; this.#counts.would_drop = 0; return out; }
  peek() { return { ...this.#counts }; }
}

// Emergency-administrator readiness, counts only (System Health / observe report). users: stored users documents.
// An ACTUALLY USABLE emergency administrator is a person who is ALL of:
//   1. listed: tenant + object ID in JARC_ADMIN_OIDS (tenant-qualified, case-insensitive);
//   2. usable in JARC: users.status "active" (P3 suspended / revoked and JARC-disabled are not), the account not blocked, and
//      under ACCOUNT_MANAGEMENT=enforced not pending either;
//   3. holding the claim as JARC last saw it: adminRoleSeenAt recorded by a sign-in within maxAgeMs (30 days; P4-0 evidence) and
//      not cleared by a later sign-in without the role (adminRoleClearedAt).
// ready: at least MIN_ADMINS distinct such people AND the designated Super Admin (JARC_SUPER_ADMIN_OBJECT_ID, tenant-qualified)
// among them (the existing protection rules keep that person from being suspended, revoked or blocked). JARC can't see Entra
// today: "usable" is the last observation, which is why the switch to list also needs the procedural re-sign-in (spec 52 §5).
function emergencyReadiness(policy, users, { now = new Date(), maxAgeMs = 30 * 24 * 3600 * 1000, superAdmin = null, accountMode = "off" } = {}) {
  if (!policy || policy.mode === "claim") return { listed: 0, observedWithClaim: 0, superAdminReady: false, ready: false };
  const seen = new Set();
  const owner = superAdmin && typeof superAdmin.objectId === "string" ? { tenantId: String(superAdmin.tenantId || "").toLowerCase(), objectId: superAdmin.objectId.toLowerCase() } : null;
  let ownerReady = false;
  for (const u of users || []) {
    if (!listed(policy, { tenantId: u?.tenantId, objectId: u?.entraObjectId })) continue;
    const account = u.account || null;
    if (u.status !== "active" || account?.status === "blocked" || (accountMode === "enforced" && account && account.status === "pending")) continue;
    const at = u.adminRoleSeenAt, cleared = u.adminRoleClearedAt;
    if (!(at instanceof Date) || (cleared instanceof Date && cleared > at) || now - at > maxAgeMs) continue;
    const oid = String(u.entraObjectId).toLowerCase();
    seen.add(oid);
    if (owner && owner.objectId === oid && owner.tenantId === String(u.tenantId).toLowerCase()) ownerReady = true;
  }
  return { listed: policy.objectIds.size, observedWithClaim: seen.size, superAdminReady: ownerReady, ready: seen.size >= MIN_ADMINS && ownerReady };
}

// ---- Fresh-authentication readiness (owner decision E, spec 52 §10). The 30-day evidence above is NOT proof. Before the switch
// to list, at least MIN_ADMINS listed people, the designated Super Admin among them, must each complete a FRESH Microsoft sign-in
// (within READINESS_WINDOW_MS) that passes adminFlags() under the WOULD-BE list policy. Each such sign-in is recorded as an
// accountAudit entry "admin_policy.readiness_verified" (the person's JARC user ID only: no object ID, tenant, token or session).
// Observe mode only records and reports; nothing is granted or switched. list mode keeps recording (re-verification after the
// switch, spec 52 §5 step 3).
const READINESS_WINDOW_MS = 24 * 3600 * 1000;
const READINESS_ACTION = "admin_policy.readiness_verified";

// The list-mode policy this configuration would become (same list, same tenant). null under claim, or when list mode would be
// refused at start-up (the designated Super Admin isn't listed).
function wouldBeListPolicy(policy) {
  if (!policy || policy.mode === "claim") return null;
  if (policy.mode === "list") return policy;
  return policy.superAdminListed ? Object.freeze({ ...policy, mode: "list" }) : null;
}

// Whether a sign-in that has just been verified proves an effective administrator under the would-be list policy: the fresh ID
// token carried the claim, the identity is listed (tenant-qualified), the person is active in JARC and not blocked (nor pending
// under enforced). session: the session just created ({ isSystemAdmin, tenantId, objectId }).
function readinessVerified(policy, { session, user, account = null, accountMode = "off" } = {}) {
  const list = wouldBeListPolicy(policy);
  if (!list || session?.isSystemAdmin !== true) return false;
  if (!user || user.status !== "active") return false;
  if (account && !account.legacy && (account.status === "blocked" || (accountMode === "enforced" && account.status === "pending"))) return false;
  return adminFlags(list, { session, accountMode, account }).hasAdminAppRole === true;
}

// The readiness report, counts only. verifications: accountAudit entries of READINESS_ACTION; users: the users documents they
// name. A verification counts only while ALL of: within the window; the person is still listed and usable NOW (active, not
// blocked / pending); no later sign-in cleared the claim (adminRoleClearedAt after it). ready = >= MIN_ADMINS distinct people AND
// the designated Super Admin among them AND list mode would start with this configuration.
function freshAdminReadiness(policy, { verifications = [], users = [], superAdmin = null, now = new Date(), windowMs = READINESS_WINDOW_MS, accountMode = "off" } = {}) {
  const list = wouldBeListPolicy(policy);
  const out = { windowHours: Math.round(windowMs / 3600000), listStartable: Boolean(list), verified: 0, superAdminVerified: false, ready: false };
  if (!list) return out;
  const byId = new Map((users || []).map((u) => [String(u._id), u]));
  const owner = superAdmin && typeof superAdmin.objectId === "string" ? { tenantId: String(superAdmin.tenantId || "").toLowerCase(), objectId: superAdmin.objectId.toLowerCase() } : null;
  const seen = new Set();
  for (const v of verifications || []) {
    if (v?.action !== READINESS_ACTION || !(v.at instanceof Date) || now - v.at > windowMs || v.at > now) continue;
    const u = byId.get(String(v.targetUserId));
    if (!u || !listed(list, { tenantId: u.tenantId, objectId: u.entraObjectId })) continue;
    const account = u.account || null;
    if (u.status !== "active" || account?.status === "blocked" || (accountMode === "enforced" && account && account.status === "pending")) continue;
    if (u.adminRoleClearedAt instanceof Date && u.adminRoleClearedAt > v.at) continue;
    const oid = String(u.entraObjectId).toLowerCase();
    seen.add(oid);
    if (owner && owner.objectId === oid && owner.tenantId === String(u.tenantId).toLowerCase()) out.superAdminVerified = true;
  }
  out.verified = seen.size;
  out.ready = seen.size >= MIN_ADMINS && out.superAdminVerified;
  return out;
}

module.exports = { READINESS_WINDOW_MS, READINESS_ACTION, wouldBeListPolicy, readinessVerified, freshAdminReadiness, MODES, MIN_ADMINS, MAX_ADMINS, parseAdminPolicy, effectiveAdminClaim, adminFlags, listedIdentity, describeAdminPolicy, AdminPolicyObserver, emergencyReadiness };
