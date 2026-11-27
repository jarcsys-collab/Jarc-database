// PROTOTYPE, NOT WIRED (EM plan 49 §8, verification spec 52). JARC_ADMIN_POLICY = claim | observe | list, with JARC_ADMIN_OIDS.
// Nothing reads this module yet: config/index.js, auth/session.js and routes/auth.js are unchanged.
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
// Pure and worker-safe: no I/O, no requires.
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
}

// Emergency-administrator readiness, counts only (System Health / observe report). users: stored users documents.
// ready: >= 2 distinct listed people whose JARC.Admin claim was recorded at a sign-in within maxAgeMs (adminRoleSeenAt, not
// cleared since) and who are usable (status active, account not blocked).
function emergencyReadiness(policy, users, { now = new Date(), maxAgeMs = 30 * 24 * 3600 * 1000 } = {}) {
  if (!policy || policy.mode === "claim") return { listed: 0, observedWithClaim: 0, ready: false };
  const seen = new Set();
  for (const u of users || []) {
    if (!listed(policy, { tenantId: u?.tenantId, objectId: u?.entraObjectId })) continue;
    if (u.status !== "active" || u.account?.status === "blocked") continue;
    const at = u.adminRoleSeenAt, cleared = u.adminRoleClearedAt;
    if (!(at instanceof Date) || (cleared instanceof Date && cleared > at) || now - at > maxAgeMs) continue;
    seen.add(String(u.entraObjectId).toLowerCase());
  }
  return { listed: policy.objectIds.size, observedWithClaim: seen.size, ready: seen.size >= MIN_ADMINS };
}

module.exports = { MODES, MIN_ADMINS, MAX_ADMINS, parseAdminPolicy, effectiveAdminClaim, AdminPolicyObserver, emergencyReadiness };
