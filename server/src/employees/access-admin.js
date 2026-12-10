// Employee Management P3 (Access Administration): the Employee Management administrator (EMPLOYEE_ADMIN_OIDS) grants, suspends,
// restores and revokes a person's JARC access and manages their workspace memberships, from the directory profile. Only with
// JARC_FEATURE_EMPLOYEE_ACCESS_ADMIN=true (config.employees.accessAdmin); router.js mounts the paths and refuses everyone else.
//
// Layers (P3 contract §1). Microsoft Entra ID is never written: the directory snapshot is read-only. What changes:
//   users.status       active / suspended / revoked. Every server check is `=== "active"`, so suspended and revoked refuse
//                      sign-in, sessions, live updates and API / Fabric tokens with no other change.
//   users documents    created only for someone not registered: Grant pre-provisions an active document, Revoke writes a
//                      revoked one so the first sign-in is refused instead of auto-provisioned. Never deleted.
//   workspaceMembers   through the existing MembershipService (its transaction, duplicate and last-admin guards).
//
// State machine (§2): not_registered → grant → active | revoke → revoked; active → suspend → suspended | revoke → revoked;
// suspended → restore → active | revoke → revoked; revoked → grant → active. A users.status written outside P3 (any other value,
// shown "disabled") may be restored or revoked. Anything else is 409 INVALID_TRANSITION.
//
// Each account action is one transaction: the administrator is re-read (still active), the target is read by its identity
// (configured tenant + the directory object ID, both lower case: never from the request), its users.accessVersion must equal
// expectedVersion, the change is a conditional findOneAndUpdate on { _id, status, accessVersion }, revoking also revokes the
// person's active JARC API and Fabric API tokens (each recorded in the token audit, as an API administrator's revoke is), and the
// accountAudit entry is appended. Sessions end after the commit. The access index (jarc-access.js) is invalidated after every
// write.
//
// Guards (§3): self-lockout (nobody suspends or revokes their own account), the last Employee Management administrator (a listed
// administrator can't be suspended or revoked when no other listed administrator would stay active), the members-route
// authority for memberships (access.workspace(actor, ws, "WORKSPACE_ADMIN", { membershipOnly: true }); no new policy).
// Every refused write is recorded as employee.access.rejected with a code and the attempted action, never the request body.
//
// P4-0 lockout guards (suspend / revoke of an ACTIVE person, inside the same transaction):
//   LAST_USABLE_WORKSPACE_ADMIN (409)  the person is a usable WORKSPACE_ADMIN (auth/accounts.js usableWorkspaceAdmin) of a
//                      workspace where no other usable admin would remain; the error names those workspaces. Every workspace
//                      where the person is an active admin has its membersVersion touched (as MembershipService does), so a
//                      concurrent suspend of a co-admin or a concurrent demote conflicts with this change (one is retried, then
//                      refused). The LAST_WORKSPACE_ADMIN_OF warning stays.
//   TARGET_JARC_ADMIN (409)  the person is a RECOGNISED JARC administrator (auth/accounts.js jarcAdminStatus): an active Super
//                      Admin account, the configured JARC_SUPER_ADMIN_* identity, or the JARC.Admin app role seen at their last
//                      recorded sign-in (users.adminRoleSeenAt) or carried by a live session (read in the transaction, and the
//                      access index). No exception (D-H2): not even an acting JARC administrator may suspend or revoke one, so no
//                      P3 path can remove the last usable JARC administrator.
//   ADMIN_STATUS_UNKNOWN (409)  fail closed (D-H2): no sign-in since this change recorded the role either way (no adminRoleSeenAt,
//                      no adminRoleClearedAt) and no live session, so JARC can't tell whether the person is a JARC administrator.
//                      The person signs in to JARC once (their role is then recorded), or IT disables them in Microsoft Entra ID.
//
// P4-0 O5 End sessions (POST /:ds/records/:id/end-sessions { reason }): deletes every JARC session of ONE person and closes their
// live streams; users.status, memberships and API tokens are not changed (the person can sign in again while Microsoft lets them).
// One transaction: the administrator is re-read (still active), the target is read by identity, self is refused
// (SELF_END_SESSIONS), a RECOGNISED JARC administrator only while at least one OTHER usable recognised administrator remains
// (LAST_USABLE_JARC_ADMIN; usable: users.status active, account not blocked; enforced: an active Super Admin only). The target's
// and that other administrator's users documents are touched (accessActionAt), so two concurrent End sessions that each rely on
// the other conflict (one is retried, then decided again). An UNKNOWN status is allowed (reversible, never escalating). The
// sessions are deleted and employee.sessions.ended is appended in the same transaction; after the commit onSessionsEnded(userId)
// re-checks that person's open live streams at once (routes/events.js; every other instance closes them at its next 30 s check).
//
// No raw IDs leave the server: the person is the opaque profile ID, a workspace is workspaceRef (HMAC of its _id with the profile
// ID key), history cursors are encrypted. Logs carry error classes only.
const crypto = require("crypto");
const { ObjectId } = require("mongodb");
const { ApiError } = require("../middleware/errors");
const { accountOf, usableWorkspaceAdmin, jarcAdminStatus, jarcAdminMessage, jarcAdminRefusal, JARC_ADMIN_MESSAGES, RECOGNISED_ADMIN, WORKSPACE_CAP, WORKSPACE_RANK, adminRoleHeld } = require("../auth/accounts");
const { listedIdentity } = require("../auth/admin-policy");
const { accessTransaction } = require("../auth/access-change");
const ADMIN_STATUS_UNKNOWN_MESSAGE = JARC_ADMIN_MESSAGES.unknown;
const { ROLES } = require("../repositories/mongo/membership-repository");
const { FABRIC_PRODUCT } = require("../repositories/mongo/api-token-repository");
const { ID_PATTERN } = require("./ids");
const { employeeError, describe } = require("./errors");

const SOURCE = "employee_management";
const CONTROL = /[\u0000-\u001f\u007f]/;
const REF_PATTERN = /^[A-Za-z0-9_-]{22}$/;
const ACCOUNT_ACTIONS = Object.freeze(["grant", "suspend", "restore", "revoke"]);
const CONFIRM_REVOKE = "REVOKE";
const ENTRA_DISABLED_REASON = "Disabled in Microsoft Entra ID";
const TOKEN_REVOKE_REASON = "JARC access revoked in Employee Management";
const TOKEN_LIST_MAX = 5000; // active tokens per owner and product (the issue limit keeps the real number far lower)
const STATES = Object.freeze(["not_registered", "active", "suspended", "revoked", "disabled"]);
const HISTORY = Object.freeze({ defaultLimit: 50, maxLimit: 100, maxCursor: 200 });
// A JARC API key entirely in workspaces this administrator may not see (members-only metadata privacy; Fabric keys have none).
const keyHidden = (doc, hidden) => { if (!hidden?.size) return false; const spaces = (Array.isArray(doc.workspaceIds) && doc.workspaceIds.length ? doc.workspaceIds : [doc.workspaceId]).filter(Boolean); return spaces.length > 0 && spaces.every((w) => hidden.has(String(w.toHexString ? w.toHexString() : w).toLowerCase())); };
// state → action → new users.status
const TRANSITIONS = Object.freeze({
  not_registered: Object.freeze({ grant: "active", revoke: "revoked" }),
  active: Object.freeze({ suspend: "suspended", revoke: "revoked" }),
  suspended: Object.freeze({ restore: "active", revoke: "revoked" }),
  revoked: Object.freeze({ grant: "active" }),
  disabled: Object.freeze({ restore: "active", revoke: "revoked" })
});
const AUDIT_ACTION = Object.freeze({ grant: "employee.access.granted", suspend: "employee.access.suspended", restore: "employee.access.restored", revoke: "employee.access.revoked" });
const MEMBERSHIP_ONLY = Object.freeze({ membershipOnly: true });

const MESSAGES = Object.freeze({
  INVALID_TRANSITION: "This change isn't possible from the person's current JARC access. Reload and try again.",
  CONFLICT: "Someone else changed this person's JARC access. Reload and try again.",
  SELF_LOCKOUT: "You can't suspend or revoke your own JARC access.",
  LAST_EMPLOYEE_ADMIN: "This person is an Employee Management administrator, and no other administrator would keep JARC access.",
  NOT_REGISTERED: "This person has no JARC account. Grant JARC access first.",
  ACCOUNT_NOT_ACTIVE: "This person's JARC access isn't active. Restore or grant it first.",
  ALREADY_MEMBER: "This person is already a member of that workspace.",
  NOT_MEMBER: "This person isn't a member of that workspace.",
  LAST_WORKSPACE_ADMIN: "A workspace needs at least one admin. Make someone else an admin of that workspace first.",
  WORKSPACE_ADMIN_REQUIRED: "Only that workspace's admins (or a JARC administrator) can manage its members.",
  WORKSPACE_NOT_FOUND: "That workspace doesn't exist.",
  ROLE_NOT_ALLOWED: "That role isn't allowed for this person's JARC account.",
  LAST_USABLE_WORKSPACE_ADMIN: "This person is the only usable Workspace admin of a workspace. Make someone else an admin of it first.",
  TARGET_JARC_ADMIN: "This person is recognised as a JARC administrator, so their access can't be suspended or revoked here.",
  ADMIN_STATUS_UNKNOWN: ADMIN_STATUS_UNKNOWN_MESSAGE,
  SELF_END_SESSIONS: "You can't end your own JARC sessions here. Use Sign out instead.",
  LAST_USABLE_JARC_ADMIN: "This person is the only usable JARC administrator JARC recognises, so their sessions can't be ended here. Another JARC administrator must sign in to JARC first."
});
const STATUS = Object.freeze({ INVALID_TRANSITION: 409, CONFLICT: 409, SELF_LOCKOUT: 403, LAST_EMPLOYEE_ADMIN: 409, NOT_REGISTERED: 409, ACCOUNT_NOT_ACTIVE: 409, ALREADY_MEMBER: 409, NOT_MEMBER: 404, LAST_WORKSPACE_ADMIN: 409, WORKSPACE_ADMIN_REQUIRED: 403, WORKSPACE_NOT_FOUND: 404, ROLE_NOT_ALLOWED: 400, LAST_USABLE_WORKSPACE_ADMIN: 409, TARGET_JARC_ADMIN: 409, ADMIN_STATUS_UNKNOWN: 409, SELF_END_SESSIONS: 403, LAST_USABLE_JARC_ADMIN: 409 });
// O5: what the End sessions confirmation says (the UI shows the same words).
const END_SESSIONS_NOTE = "This signs them out of JARC now. It does not suspend the account: if their Microsoft account is still active they can sign in again. API keys are separate: revoke them in Developer → API Keys and Fabric Data → API Management.";
const soleAdminMessage = (names) => `This person is the only usable Workspace admin of: ${names.join(", ")}. Make someone else an admin of ${names.length === 1 ? "that workspace" : "those workspaces"} first.`;
// restricted: the administrator can't see every listed workspace (review I-1): one fixed wording, no names or counts, pointing to
// a JARC administrator (who can see every workspace and add a co-admin first). The same text whichever workspaces are involved.
const RESTRICTED_SOLE_ADMIN = "This person is the only usable Workspace admin of a workspace, so Suspend and Revoke are refused here. Ask a JARC administrator to complete it.";
const soleAdminText = (names, restricted = false) => (restricted ? RESTRICTED_SOLE_ADMIN : names.length ? soleAdminMessage(names) : MESSAGES.LAST_USABLE_WORKSPACE_ADMIN);
const SOLE_ADMIN_UNNAMED_WARNING = "This person is the only usable Workspace admin of a workspace. Suspend and Revoke are refused until someone else is an admin of it.";
const ENTRA_DISABLED_WARNING = "This Microsoft account is disabled, but the JARC access is still active: an open JARC session (up to 8 hours) and their API tokens keep working until JARC access is suspended, or until an API administrator revokes the tokens in Developer → API Keys. Nothing is changed automatically.";
// The same warning for an administrator who can't see every listed workspace: some keys may not be visible to them anywhere.
const ENTRA_DISABLED_WARNING_RESTRICTED = "This Microsoft account is disabled, but the JARC access is still active: an open JARC session (up to 8 hours) and their API tokens keep working until JARC access is suspended or revoked. Nothing is changed automatically. If Suspend or Revoke is refused here, ask a JARC administrator to complete it; End sessions signs them out now.";
// TARGET_JARC_ADMIN / ADMIN_STATUS_UNKNOWN with the basis in words (auth/accounts.js jarcAdminMessage); details.basis is the kind.
// account.jarcAdministratorLabel, per jarcAdminStatus kind: worded as what JARC saw, never as Microsoft Entra ID now.
const JARC_ADMIN_LABEL = Object.freeze({
  super_admin: "JARC administrator: active Super Admin account",
  configured: "JARC administrator: the configured Super Admin",
  role: "JARC administrator role seen at their last sign-in",
  listed: "JARC emergency administrator (JARC_ADMIN_OIDS)",
  not_seen: "JARC administrator role not seen at their last sign-in",
  unknown: "JARC administrator role unknown: no sign-in recorded since this check was introduced"
});
const p3Error = (code, kind) => (kind && (code === "TARGET_JARC_ADMIN" || code === "ADMIN_STATUS_UNKNOWN") ? new ApiError(STATUS[code], code, jarcAdminMessage(kind), { basis: kind }) : new ApiError(STATUS[code], code, MESSAGES[code]));
const invalid = (message, path) => new ApiError(400, "VALIDATION_ERROR", message, path ? { path } : undefined);

const hex = (id) => (id && typeof id.toHexString === "function" ? id.toHexString() : String(id));
const iso = (d) => (d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : null);
const lower = (v) => (typeof v === "string" ? v.toLowerCase() : null);
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const stateOf = (user) => (!user ? "not_registered" : ["active", "suspended", "revoked"].includes(user.status) ? user.status : "disabled");
const versionOf = (user) => (user && Number.isSafeInteger(user.accessVersion) && user.accessVersion > 0 ? user.accessVersion : 0);
const byName = (a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base", numeric: true }) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const isLastAdminError = (error) => error?.status === 400 && /needs at least one admin/i.test(String(error.message || ""));
const primitive = (v) => (v === null || ["string", "number", "boolean"].includes(typeof v) ? (typeof v === "string" ? v.slice(0, 200) : v) : null);

function body(raw, allowed) {
  if (!isPlain(raw)) throw invalid("Send a JSON object.");
  for (const key of Object.keys(raw)) if (!allowed.includes(key)) throw invalid("Unknown field in the request.", "body");
  return raw;
}
// Reason: 3 to 500 characters after trimming, no control characters (line breaks included).
function reasonOf(value, required) {
  if (value === undefined || value === null) { if (required) throw invalid("A reason is required (3 to 500 characters).", "reason"); return null; }
  if (typeof value !== "string") throw invalid("reason must be text.", "reason");
  const t = value.trim();
  if (t.length < 3 || t.length > 500 || CONTROL.test(t)) throw invalid("The reason must be 3 to 500 characters, without line breaks or control characters.", "reason");
  return t;
}
function roleOf(value) { if (!ROLES.includes(value)) throw invalid(`role must be one of: ${ROLES.join(", ")}.`, "role"); return value; }
function refOf(value) { if (typeof value !== "string" || !REF_PATTERN.test(value)) throw p3Error("WORKSPACE_NOT_FOUND"); return value; }

class AccessAdminService {
  // employees: createEmployees(...) ({ service, snapshot, config }); jarcAccess: the JarcAccessIndex; repos / connection /
  // services: dataLayer (users, memberships, workspaces, sessions, accountAudit, apiTokens; services.members); access: the app's
  // Access; tenantId: ENTRA_TENANT_ID; superAdmin (P4-0, optional): the configured JARC_SUPER_ADMIN_* identity { tenantId,
  // objectId } (config accounts.superAdmin), protected by TARGET_JARC_ADMIN.
  // onSessionsEnded (O5, optional): (userId) → void, called after End sessions commits (app.js: re-check that person's live streams).
  constructor({ employees, jarcAccess, repos, connection, members, access, tenantId, superAdmin = null, adminPolicy = null, idKey = employees?.snapshot?.idKey, logger = console, now = () => new Date(), onSessionsEnded = null }) {
    if (!employees?.service || !employees?.snapshot) throw new Error("AccessAdminService needs createEmployees(...).");
    if (!jarcAccess || typeof jarcAccess.invalidate !== "function") throw new Error("AccessAdminService needs the JARC access index.");
    for (const r of ["users", "memberships", "workspaces", "sessions", "accountAudit", "apiTokens"]) if (!repos?.[r]) throw new Error("AccessAdminService needs the JARC repositories.");
    if (!connection || typeof connection.withTransaction !== "function") throw new Error("AccessAdminService needs the database connection.");
    if (!members) throw new Error("AccessAdminService needs the membership service.");
    if (!access || typeof access.shared !== "boolean") throw new Error("AccessAdminService needs the app's Access instance.");
    if (!tenantId) throw new Error("AccessAdminService needs the tenant ID.");
    if (!Buffer.isBuffer(idKey) || idKey.length < 16) throw new Error("AccessAdminService needs the profile ID key.");
    Object.assign(this, { employees, jarcAccess, repos, connection, members, access, logger, now, onSessionsEnded: typeof onSessionsEnded === "function" ? onSessionsEnded : null });
    this.tenantId = lower(tenantId);
    // JARC_ADMIN_POLICY (auth/admin-policy.js; null = claim): listed people are protected (kind "listed"); in list mode only
    // EFFECTIVE administrators (claim seen or live AND listed) count as the other usable JARC administrator.
    this.adminPolicy = adminPolicy && adminPolicy.mode !== "claim" ? adminPolicy : null;
    this.superAdmin = superAdmin && superAdmin.objectId ? Object.freeze({ tenantId: lower(superAdmin.tenantId), objectId: lower(superAdmin.objectId) }) : null;
    Object.defineProperty(this, "keys", { enumerable: false, value: Object.freeze({
      workspace: crypto.createHmac("sha256", idKey).update("jarc-employee-workspace-ref:v1").digest(),
      cursor: crypto.createHmac("sha256", idKey).update("jarc-employee-history-cursor:v1").digest()
    }) });
  }

  // The listed Employee Management administrators (lower case, read each time: the list comes from configuration).
  adminOids() { return (this.employees.config.adminObjectIds || []).map(lower).filter(Boolean); }
  workspaceRef(id) { return crypto.createHmac("sha256", this.keys.workspace).update(hex(id)).digest("base64url").slice(0, 22); }

  // ---- Target: a directory record in the current snapshot, in a dataset this administrator may read.
  async target(dsName, id, access) {
    const ds = this.employees.service.dataset(dsName, access);
    if (typeof id !== "string" || !ID_PATTERN.test(id)) throw employeeError("NOT_FOUND");
    const snap = await this.employees.snapshot.current();
    const record = snap.byId.get(id);
    if (!record || !ds.base(record)) throw employeeError("NOT_FOUND");
    const oid = snap.oidById.get(id);
    if (!oid) throw employeeError("NOT_FOUND");
    return { ds, snap, record, oid };
  }
  findUser(oid, session) { return this.repos.users.findEntraIdentity(this.tenantId, oid, session ? { session } : {}); }
  // Workspace metadata privacy (owner decision 2026-12-01; auth/access.js hiddenWorkspaceIds): the listed workspaces this
  // administrator may not see. They are left out entirely: no row, reference, name or count anywhere in Access Administration.
  // Nothing listed: empty, no read.
  hiddenFor(actor) { return typeof this.access.hiddenWorkspaceIds === "function" ? this.access.hiddenWorkspaceIds(actor) : null; }
  async workspaces(hidden = null) { return (await this.repos.workspaces.listForAccessIndex()).filter((w) => !hidden?.size || !hidden.has(hex(w._id).toLowerCase())).map((w) => ({ _id: w._id, name: typeof w.name === "string" && w.name.trim() ? w.name.trim().slice(0, 200) : "Untitled workspace", archived: w.archived === true, ref: this.workspaceRef(w._id) })); }
  // A hidden workspace's reference answers exactly like an unknown one (WORKSPACE_NOT_FOUND).
  async workspaceByRef(ref, hidden = null) {
    const found = (await this.workspaces(hidden)).find((w) => w.ref === ref);
    if (!found) throw p3Error("WORKSPACE_NOT_FOUND");
    return found;
  }

  // ---- Guards (shared by the GET's actions list and the writes).
  // → null when allowed, else the refusal code. ctx: { state, isSelf, isEmployeeAdmin, othersActive, jarcAdmin?, soleAdminOf? }
  // (the P4-0 parts apply to an ACTIVE person only: suspending or revoking someone already locked out removes nothing).
  // jarcAdmin: the jarcAdminStatus kind. A recognised JARC administrator is always refused (no actor exception, D-H2 a); an unknown
  // status is refused too (fail closed, D-H2 c).
  refusal(action, ctx) {
    if (!TRANSITIONS[ctx.state]?.[action]) return "INVALID_TRANSITION";
    if (action === "suspend" || action === "revoke") {
      if (ctx.isSelf) return "SELF_LOCKOUT";
      if (ctx.isEmployeeAdmin && ctx.othersActive < 1) return "LAST_EMPLOYEE_ADMIN";
      const admin = ctx.state === "active" ? jarcAdminRefusal(ctx.jarcAdmin) : null;
      if (admin) return admin;
      if (ctx.state === "active" && ctx.soleAdminOf?.length) return "LAST_USABLE_WORKSPACE_ADMIN";
    }
    return null;
  }
  // P4-0: auth/accounts.js jarcAdminStatus for this person: "super_admin" | "configured" | "role" | "not_seen" | "unknown". Live
  // sessions: read directly (in the transaction when given), plus the access index entry's live JARC.Admin flag. Only stored JARC
  // data and configuration: never the directory snapshot, never a guess.
  async jarcAdminKind(user, entry, session) {
    if (!user) return "unknown";
    const live = user.tenantId && user.entraObjectId ? await this.repos.sessions.listLiveForUser(user._id, { tenantId: user.tenantId, objectId: user.entraObjectId }, this.now(), session ? { session } : {}) : [];
    return jarcAdminStatus({ user, superAdmin: this.superAdmin, liveSessions: entry?.jarcAdmin === "yes" ? [...live, { isSystemAdmin: true }] : live, listed: listedIdentity(this.adminPolicy, { tenantId: user.tenantId, objectId: user.entraObjectId }) });
  }
  // P4-0: the workspaces (IDs) where this person is a usable admin and no other usable admin would remain. Reads in the
  // transaction when given; touch: also increment each of the person's admin workspaces' membersVersion (writes only).
  async soleUsableAdminOf(user, session, { touch = false } = {}) {
    const mode = this.access.accountMode;
    if (!user || !usableWorkspaceAdmin(user, mode)) return [];
    const ids = [...new Map((await this.repos.memberships.listActiveAdminRowsForUser(user._id, session ? { session } : {})).map((r) => [hex(r.workspaceId), r.workspaceId])).values()];
    const sole = [];
    for (const ws of ids) {
      if (touch) await this.repos.workspaces.touchMembers(ws, { session });
      const { usable } = await this.members.countUsableAdmins(ws, { session, exceptUserId: user._id, accountMode: mode });
      if (usable === 0) sole.push(ws);
    }
    return sole;
  }
  // The JARC access index entry of this record (live JARC.Admin sessions), or null when the index can't be read.
  async indexEntry(snap, record) {
    try { const index = await this.jarcAccess.current(); return { index, entry: this.jarcAccess.entryOf(snap, index, record) }; } catch (error) { if (error?.code !== "EMPLOYEES_UNAVAILABLE") throw error; return { index: null, entry: null }; }
  }
  othersActive(oid, session) { return this.repos.users.countActiveIdentities(this.tenantId, this.adminOids().filter((x) => x !== oid), session ? { session } : {}); }

  // O5: the _id of one OTHER usable recognised JARC administrator (null: none). The same jarcAdminStatus as the guards, over the
  // candidates (recorded role, active Super Admin, configured identity, a live JARC.Admin session bound to the user's identity).
  // Usable: users.status active and the account not blocked; under ACCOUNT_MANAGEMENT=enforced only an active Super Admin acts as
  // a JARC administrator, so only that kind counts. Reads in the transaction when given.
  async otherUsableJarcAdmin(user, session) {
    const opt = session ? { session } : {};
    const live = await this.repos.sessions.listLiveAdminSessions(this.now(), opt);
    const liveIds = [...new Map(live.map((s) => [hex(s.userId), s.userId])).values()];
    const candidates = await this.repos.users.listJarcAdminCandidates({ exceptId: user._id, superAdmin: this.superAdmin, userIds: liveIds, ...opt });
    const mode = this.access.accountMode;
    for (const c of candidates) {
      if (c.status !== "active") continue;
      const account = accountOf(c);
      if (mode !== "off" && !account.legacy && account.status === "blocked") continue;
      const own = live.filter((s) => hex(s.userId) === hex(c._id) && s.tenantId === c.tenantId && s.objectId === c.entraObjectId).map(() => ({ isSystemAdmin: true }));
      const kind = jarcAdminStatus({ user: c, superAdmin: this.superAdmin, liveSessions: own });
      if (mode === "enforced") { if (kind === "super_admin") return c._id; continue; }
      // list: an effective administrator only (the claim, recorded or live, AND listed), never someone the list alone names.
      if (this.adminPolicy?.mode === "list") { if ((adminRoleHeld(c) || own.length > 0) && listedIdentity(this.adminPolicy, { tenantId: c.tenantId, objectId: c.entraObjectId })) return c._id; continue; }
      if (RECOGNISED_ADMIN.includes(kind)) return c._id;
    }
    return null;
  }
  // O5: null when End sessions is allowed for this person, else the refusal code (shared by the GET's actions list and the write).
  async endSessionsRefusal(user, isSelf, kind, session) {
    if (isSelf) return { code: "SELF_END_SESSIONS" };
    if (!user) return { code: "NOT_REGISTERED" };
    if (!RECOGNISED_ADMIN.includes(kind)) return null;
    const other = await this.otherUsableJarcAdmin(user, session);
    return other ? { other } : { code: "LAST_USABLE_JARC_ADMIN" };
  }

  // ---- GET /:ds/records/:id/manage-access
  async manageAccess(dsName, id, access, actor) {
    const { snap, record, oid } = await this.target(dsName, id, access);
    const now = this.now();
    const user = await this.findUser(oid);
    const state = stateOf(user);
    const isSelf = Boolean(user && user._id.equals(actor.userId)) || (lower(actor.entraObjectId) === oid && lower(actor.tenantId) === this.tenantId);
    const isEmployeeAdmin = this.adminOids().includes(oid);
    const othersActive = isEmployeeAdmin ? await this.othersActive(oid) : 1;
    const entraEnabled = typeof record.values.accountEnabled === "boolean" ? record.values.accountEnabled : null;
    // Effective roles and live sessions come from the access index (refreshed after every P3 write).
    const { entry, index } = await this.indexEntry(snap, record);
    const hidden = await this.hiddenFor(actor);
    const [workspaces, memberships, mine, jarcActive, fabricActive, liveSessions] = await Promise.all([
      this.workspaces(hidden),
      user ? this.repos.memberships.listForUser(user._id) : [],
      actor.isSystemAdmin ? [] : this.repos.memberships.listForUser(actor.userId),
      // A viewer with hidden workspaces: keys entirely in them are not counted (they are invisible to that viewer everywhere).
      user ? (hidden?.size ? this.repos.apiTokens.listActiveForOwner(user._id, now, { limit: TOKEN_LIST_MAX }).then((docs) => docs.filter((d) => !keyHidden(d, hidden)).length) : this.repos.apiTokens.countActive(user._id, now)) : 0,
      user ? this.repos.apiTokens.countActive(user._id, now, { product: FABRIC_PRODUCT }) : 0,
      // Read directly (not from the index, which may be up to a minute old): whether the person is signed in right now.
      user && state === "active" ? this.repos.sessions.countLiveForUser(user._id, { tenantId: user.tenantId, objectId: user.entraObjectId }, now) : 0
    ]);
    const memberOf = new Map(memberships.map((m) => [hex(m.workspaceId), m]));
    const myRole = new Map(mine.map((m) => [hex(m.workspaceId), this.access.effective(actor, m.role)]));
    const effective = new Map((entry?.workspaces || []).map((w) => [w.key, w.effectiveRole]));
    const usable = state === "active";
    const shared = this.access.shared;
    const rows = [];
    for (const w of workspaces) {
      const m = memberOf.get(hex(w._id)) || null;
      // The membership guard's own rule (services/membership-service.js guarded): demoting or removing this row would be refused.
      let lastAdmin = false;
      if (m && m.role === "WORKSPACE_ADMIN" && m.status === "active") {
        const { rows: others, usable: usableOthers } = await this.members.countUsableAdmins(w._id, { exceptMemberId: m._id, accountMode: this.access.accountMode });
        lastAdmin = others === 0 || usableOthers === 0;
      }
      rows.push({
        workspaceRef: w.ref, name: w.name, archived: w.archived,
        membership: m ? { role: m.role, status: m.status === "active" ? "active" : "invited" } : null,
        // Members-only workspaces: shared access doesn't reach them (access.js roleIn); only the membership counts.
        sharedRole: usable && shared && !this.access.membersOnlyWorkspace?.(w._id) ? "WORKSPACE_ADMIN" : null,
        effectiveRole: usable ? (effective.get(hex(w._id)) ?? (shared && !this.access.membersOnlyWorkspace?.(w._id) ? "WORKSPACE_ADMIN" : m?.role ?? null)) : null,
        canManage: Boolean(actor.isSystemAdmin) || myRole.get(hex(w._id)) === "WORKSPACE_ADMIN",
        lastAdmin
      });
    }
    rows.sort(byName);
    // Workspaces where this person is the only USABLE Workspace admin (P4-0, the same count the writes use): suspending or
    // revoking them is refused (LAST_USABLE_WORKSPACE_ADMIN); the warning names them.
    // The refusal counts EVERY such workspace (safety). Owner MO1 fix 3: an administrator who can't see every listed workspace
    // (hidden non-empty) gets the generic wording with NO names and no count, whichever workspaces are involved, so the wording
    // never tells a hidden workspace apart from a visible one. Unrestricted administrators: named, as before.
    const names = new Map(workspaces.map((w) => [hex(w._id), w.name]));
    const soleIds = await this.soleUsableAdminOf(user, null);
    const soleAdminOf = hidden?.size ? [] : soleIds.map((id) => names.get(hex(id)) ?? "Untitled workspace");
    soleAdminOf.sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base", numeric: true }));
    const soleAdminWarning = soleIds.length ? { code: "LAST_WORKSPACE_ADMIN_OF", message: soleAdminOf.length ? `This person is the only usable Workspace admin of: ${soleAdminOf.join(", ")}. Suspend and Revoke are refused until someone else is an admin of ${soleAdminOf.length === 1 ? "that workspace" : "those workspaces"}.` : hidden?.size ? RESTRICTED_SOLE_ADMIN : SOLE_ADMIN_UNNAMED_WARNING, workspaces: soleAdminOf } : null;
    const jarcAdmin = user ? await this.jarcAdminKind(user, entry, null) : null;
    const ctx = { state, isSelf, isEmployeeAdmin, othersActive, jarcAdmin, soleAdminOf: soleIds };
    const actions = ACCOUNT_ACTIONS.map((action) => {
      const code = this.refusal(action, ctx);
      const ending = action === "suspend" || action === "revoke";
      return code ? { action, allowed: false, code, reason: code === "LAST_USABLE_WORKSPACE_ADMIN" ? soleAdminText(soleAdminOf, Boolean(hidden?.size)) : code === "TARGET_JARC_ADMIN" || code === "ADMIN_STATUS_UNKNOWN" ? jarcAdminMessage(jarcAdmin) : MESSAGES[code] } : { action, allowed: true, ...(ending ? { reasonRequired: true } : {}), ...(action === "revoke" ? { confirm: CONFIRM_REVOKE } : {}), ...(ending && soleAdminWarning ? { warnings: [soleAdminWarning] } : {}) };
    });
    // O5 End sessions: for a registered person only (someone without a JARC account has no session). Unknown status: allowed.
    if (user) {
      const refused = await this.endSessionsRefusal(user, isSelf, jarcAdmin, null);
      actions.push(refused?.code ? { action: "end_sessions", allowed: false, code: refused.code, reason: MESSAGES[refused.code] } : { action: "end_sessions", allowed: true, reasonRequired: true, note: END_SESSIONS_NOTE });
    }
    const snapshot = this.employees.snapshot.meta();
    const warnings = [];
    if (soleAdminWarning) warnings.push(soleAdminWarning);
    // JARC administrator (P4-0, jarcAdminKind): an active Super Admin account, the configured Super Admin identity, or the JARC.Admin
    // role seen at their last sign-in or in a live session: Suspend and Revoke are refused (TARGET_JARC_ADMIN), for every
    // administrator. Unknown (nothing recorded since this change, no live session): refused too (ADMIN_STATUS_UNKNOWN).
    if (usable && jarcAdminRefusal(jarcAdmin) === "TARGET_JARC_ADMIN") warnings.push({ code: "TARGET_JARC_ADMIN", message: `${JARC_ADMIN_LABEL[jarcAdmin]}. Suspend and Revoke are refused, so JARC always keeps its administrators.` });
    if (usable && jarcAdmin === "unknown") warnings.push({ code: "ADMIN_STATUS_UNKNOWN", message: jarcAdminMessage("unknown") });
    if (record.values.accountType === "Guest") warnings.push({ code: "TARGET_GUEST", message: "This is a guest account from another organisation. Check before granting it JARC access." });
    if (snapshot.stale) warnings.push({ code: "SNAPSHOT_STALE", message: "The directory snapshot is out of date. Actions still work, but check the person's Microsoft account details before changing their access." });
    if (entraEnabled === false && usable) warnings.push({ code: "ENTRA_DISABLED_WITH_ACCESS", message: hidden?.size ? ENTRA_DISABLED_WARNING_RESTRICTED : ENTRA_DISABLED_WARNING });
    if (state === "not_registered" && shared) warnings.push({ code: "SHARED_FIRST_SIGN_IN", message: "Shared access is on: if Microsoft lets this person sign in to JARC, their first sign-in makes them a Workspace admin in every workspace. Revoke blocks that first sign-in." });
    if (state === "suspended") warnings.push({ code: "TOKENS_RETURN_ON_RESTORE", message: "While suspended, this person's API tokens are refused. Restoring access makes unexpired tokens usable again." });
    if (state === "revoked") warnings.push({ code: "MEMBERSHIPS_INERT", message: "Access is revoked. Workspace memberships are kept but grant nothing. Granting access again doesn't bring back revoked API tokens." });
    if (isEmployeeAdmin) warnings.push({ code: "EMPLOYEE_ADMIN", message: "This person is an Employee Management administrator. The last active administrator can't be suspended or revoked." });
    if (index?.truncated) warnings.push({ code: "INDEX_TRUNCATED", message: "JARC holds more records than this view reads at once, so the effective roles may be incomplete." });
    if (!index) warnings.push({ code: "INDEX_UNAVAILABLE", message: "Effective roles and live sessions can't be read right now." });
    return {
      id: record.id, version: versionOf(user),
      account: {
        state, provisioned: Boolean(user && user.provisionedAt instanceof Date && !(user.lastLoginAt instanceof Date)), signedInNow: liveSessions > 0,
        isSelf, isEmployeeAdmin, entraEnabled,
        // P4-0: what JARC's records say about the JARC administrator role (a past observation, never a live Entra check).
        ...(user ? { jarcAdministrator: jarcAdmin, jarcAdministratorLabel: JARC_ADMIN_LABEL[jarcAdmin] } : {}),
        statusChangedAt: user ? iso(user.statusChangedAt) : null, statusReason: user && typeof user.statusReason === "string" ? user.statusReason : null,
        ...(entraEnabled === false ? { suggestedSuspendReason: ENTRA_DISABLED_REASON } : {})
      },
      actions,
      // Review 55 R-3: for EVERY restricted administrator (whether or not hidden keys exist) the JARC count is a lower bound.
      tokens: { jarcActive, fabricActive, ...(hidden?.size ? { jarcActiveAtLeast: true } : {}) },
      workspaces: rows,
      sharedAccess: { on: shared, note: shared ? "Shared access is on: every signed-in employee is a Workspace admin in every workspace. Removing or demoting a membership takes away only member management and comment moderation; only Suspend and Revoke remove access." : "Shared access is off: workspace memberships decide what this person can see and change." },
      warnings,
      // L3 (EM plan 49 §3.1, P4-1): the access summary after a switch to role_based, from the same projection as the S0 inventory.
      // Only with JARC_FEATURE_EMPLOYEE_ROLE_INVENTORY on (absent otherwise: the tab is byte-for-byte as before).
      ...(this.employees.config?.roleInventory === true ? { afterSwitch: afterSwitchOf({ usable, shared, entry, visibleKeys: new Set(workspaces.map((w) => hex(w._id))) }) } : {}),
      snapshot: { stale: snapshot.stale, ...(snapshot.staleReason ? { staleReason: snapshot.staleReason } : {}), ingestedAt: snapshot.ingestedAt, checkedAt: snapshot.checkedAt }
    };
  }

  // ---- Rejections: recorded best-effort after the refusal (outside any rolled-back transaction).
  async rejected(error, ctx, actor, attempted) {
    if (!(error instanceof ApiError) || error.status >= 500 || error.status === 429) return;
    try {
      await this.repos.accountAudit.append({ action: "employee.access.rejected", targetUserId: ctx.targetUserId ?? null, actorUserId: actor.userId, actorName: actor.displayName ?? null, changes: [], workspaceId: ctx.workspaceId ?? null, result: "rejected", code: /^[A-Z_]{1,40}$/.test(error.code) ? error.code : "REJECTED", source: SOURCE, targetRef: ctx.targetRef ?? null, attempted, at: this.now() });
    } catch (e) {
      this.logger.error?.(`[employees] couldn't record a refused access change: ${describe(e)}`);
    }
  }
  async guard(attempted, actor, ctx, fn) {
    try { return await fn(); } catch (error) { await this.rejected(error, ctx, actor, attempted); throw error; }
  }

  // ---- POST /:ds/records/:id/access { action, expectedVersion, reason?, confirm? }
  async changeAccess(dsName, id, raw, access, actor) {
    const ctx = { targetRef: typeof id === "string" && ID_PATTERN.test(id) ? id : null };
    const attempted = isPlain(raw) && ACCOUNT_ACTIONS.includes(raw.action) ? raw.action : null;
    return this.guard(attempted, actor, ctx, async () => {
      const b = body(raw, ["action", "expectedState", "expectedVersion", "reason", "confirm"]);
      if (!ACCOUNT_ACTIONS.includes(b.action)) throw invalid(`action must be one of: ${ACCOUNT_ACTIONS.join(", ")}.`, "action");
      const action = b.action;
      if (!STATES.includes(b.expectedState)) throw invalid(`expectedState must be the state you loaded (${STATES.join(", ")}).`, "expectedState");
      if (!Number.isSafeInteger(b.expectedVersion) || b.expectedVersion < 0) throw invalid("expectedVersion must be the version you loaded (a whole number).", "expectedVersion");
      const reason = reasonOf(b.reason, action === "suspend" || action === "revoke");
      if (action === "revoke" ? b.confirm !== CONFIRM_REVOKE : b.confirm !== undefined) throw invalid(action === "revoke" ? `Type ${CONFIRM_REVOKE} to confirm.` : "confirm is only used to revoke.", "confirm");
      const { snap, record, oid } = await this.target(dsName, id, access);
      const now = this.now();
      const isEmployeeAdmin = this.adminOids().includes(oid);
      const ending = action === "suspend" || action === "revoke";
      // Live JARC.Admin sessions (the access index, read before the transaction; a sign-in since then also wrote adminRoleSeenAt,
      // which the transaction reads) and the workspace names for LAST_USABLE_WORKSPACE_ADMIN.
      const { entry } = ending ? await this.indexEntry(snap, record) : { entry: null };
      const hidden = ending ? await this.hiddenFor(actor) : null;
      const names = ending ? new Map((await this.workspaces(hidden)).map((w) => [hex(w._id), w.name])) : new Map();
      const done = await accessTransaction(this.connection, this.logger, "employee access change", async (session) => {
        const me = await this.repos.users.findByIdIn(actor.userId, { session });
        if (!me || me.status !== "active") throw employeeError("EMPLOYEES_FORBIDDEN");
        const user = await this.findUser(oid, session);
        ctx.targetUserId = user?._id ?? null;
        const state = stateOf(user);
        const isSelf = Boolean(user && user._id.equals(actor.userId));
        if (state !== b.expectedState || versionOf(user) !== b.expectedVersion) throw p3Error("CONFLICT");
        const othersActive = isEmployeeAdmin && ending ? await this.othersActive(oid, session) : 1;
        // The JARC administrator status, read in the transaction (the target's users document and live sessions), so a sign-in
        // with JARC.Admin that commits meanwhile (it writes adminRoleSeenAt on this same document) conflicts with this change.
        const jarcAdmin = ending && state === "active" ? await this.jarcAdminKind(user, entry, session) : null;
        const code = this.refusal(action, { state, isSelf, isEmployeeAdmin, othersActive, jarcAdmin });
        if (code) throw p3Error(code, jarcAdmin);
        // P4-0: the person's admin workspaces are touched (membersVersion) before the usable-admin count, so this change conflicts
        // with a concurrent membership change or a concurrent suspend / revoke of a co-admin there.
        if (ending && state === "active") {
          const sole = await this.soleUsableAdminOf(user, session, { touch: true });
          if (sole.length) {
            // Refused whatever this administrator may see; a restricted administrator gets no names at all (soleAdminText, fix 3).
            const list = (hidden?.size ? [] : sole).map((x) => names.get(hex(x)) ?? "Untitled workspace").sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base", numeric: true }));
            throw new ApiError(409, "LAST_USABLE_WORKSPACE_ADMIN", soleAdminText(list, Boolean(hidden?.size)), { workspaces: list });
          }
        }
        // Two Employee Management administrators acting on each other at once conflict on this write (one transaction is retried,
        // then refused). (A recognised JARC administrator never gets this far: TARGET_JARC_ADMIN above.)
        if (isEmployeeAdmin) await this.repos.users.touchAccessActor(actor.userId, now, { session });
        const to = TRANSITIONS[state][action];
        let doc;
        if (!user) {
          // ACCOUNT_MANAGEMENT staged / enforced: a pending account with no role, exactly as a first sign-in creates one
          // (user-repository.js signInFromEntra trackAccounts), recorded as account.created. Off: no account (as today).
          const tracking = this.access.accountMode !== "off";
          try {
            doc = await this.repos.users.provisionEntra({ tenantId: this.tenantId, entraObjectId: oid, displayName: record.values.displayName || null, email: record.values.mail || null, status: to, reason, by: actor.userId, now, trackAccounts: tracking }, { session });
          } catch (error) { if (error?.code === 11000) throw p3Error("CONFLICT"); throw error; }
          if (tracking) await this.repos.accountAudit.append({ action: "account.created", targetUserId: doc._id, actorUserId: actor.userId, actorName: actor.displayName ?? null, changes: [{ field: "status", from: null, to: "pending" }], at: now }, { session });
        } else {
          doc = await this.repos.users.setAccessStatus(user._id, { fromStatus: user.status, expectedVersion: b.expectedVersion, status: to, reason, now }, { session });
          if (!doc) throw p3Error("CONFLICT");
        }
        ctx.targetUserId = doc._id;
        const tokens = action === "revoke" && user ? await this.revokeTokens(doc._id, actor, now, session, hidden) : { jarc: 0, fabric: 0 };
        const auditAction = !user && action === "grant" ? "employee.access.provisioned" : AUDIT_ACTION[action];
        await this.repos.accountAudit.append({ action: auditAction, targetUserId: doc._id, actorUserId: actor.userId, actorName: actor.displayName ?? null, changes: [{ field: "status", from: user ? user.status : null, to }], result: "ok", reason, source: SOURCE, targetRef: record.id, at: now }, { session });
        return { userId: doc._id, from: state, to, tokens };
      });
      // After the commit: every session ends at once (each request would refuse it anyway, auth/session.js).
      let sessionsEnded = 0;
      if (done.to !== "active") {
        try { sessionsEnded = await this.repos.sessions.removeForUser(done.userId); } catch (error) { this.logger.error?.(`[employees] couldn't end sessions after an access change: ${describe(error)}`); }
      }
      // A second sweep after the commit: a token issued while the transaction ran (the owner was still active then) is revoked
      // and audited the same way. Best-effort: the owner is revoked, so such a token is refused on use anyway.
      if (done.to === "revoked" && action === "revoke" && done.from !== "not_registered") {
        try {
          const late = await this.revokeTokens(done.userId, actor, this.now(), undefined, await this.hiddenFor(actor));
          done.tokens.jarc += late.jarc; done.tokens.fabric += late.fabric;
        } catch (error) { this.logger.error?.(`[employees] couldn't finish revoking tokens after an access change: ${describe(error)}`); }
      }
      this.jarcAccess.invalidate();
      return { manageAccess: await this.manageAccess(dsName, id, access, actor), result: { action, from: done.from, to: done.to, sessionsEnded, tokensRevoked: { ...done.tokens, ...(action === "revoke" && (await this.hiddenFor(actor))?.size ? { jarcAtLeast: true } : {}) } } };
    });
  }

  // ---- POST /:ds/records/:id/end-sessions { reason } (O5): one person per request; see the header.
  async endSessions(dsName, id, raw, access, actor) {
    const ctx = { targetRef: typeof id === "string" && ID_PATTERN.test(id) ? id : null };
    return this.guard("end_sessions", actor, ctx, async () => {
      const b = body(raw, ["reason"]);
      const reason = reasonOf(b.reason, true);
      const { snap, record, oid } = await this.target(dsName, id, access);
      // Live JARC.Admin sessions known to the access index (read before the transaction, as changeAccess does).
      const { entry } = await this.indexEntry(snap, record);
      const now = this.now();
      const done = await accessTransaction(this.connection, this.logger, "end sessions", async (session) => {
        const me = await this.repos.users.findByIdIn(actor.userId, { session });
        if (!me || me.status !== "active") throw employeeError("EMPLOYEES_FORBIDDEN");
        const user = await this.findUser(oid, session);
        ctx.targetUserId = user?._id ?? null;
        const isSelf = Boolean(user && user._id.equals(actor.userId)) || (lower(actor.entraObjectId) === oid && lower(actor.tenantId) === this.tenantId);
        const kind = user ? await this.jarcAdminKind(user, entry, session) : "unknown";
        const refused = await this.endSessionsRefusal(user, isSelf, kind, session);
        if (refused?.code) throw p3Error(refused.code);
        // Concurrency: the administrator this decision relied on, and the target, are written in this transaction, so a concurrent
        // End sessions of that administrator (which relies on this target) or a sign-in recording their role conflicts with it.
        if (refused?.other) await this.repos.users.touchAccessActor(refused.other, now, { session });
        await this.repos.users.touchAccessActor(user._id, now, { session });
        const ended = await this.repos.sessions.removeForUser(user._id, { session });
        await this.repos.accountAudit.append({ action: "employee.sessions.ended", targetUserId: user._id, actorUserId: actor.userId, actorName: actor.displayName ?? null, changes: [{ field: "sessions", from: ended, to: 0 }], result: "ok", reason, source: SOURCE, targetRef: record.id, at: now }, { session });
        return { userId: user._id, ended };
      });
      // After the commit: this person's open live streams are re-checked now (their session is gone, so each ends with
      // "session-ended"); best-effort, the streams' own 30 s check closes them anyway.
      const signalFailed = (error) => this.logger.error?.(`[employees] couldn't signal the live streams after ending sessions: ${describe(error)}`);
      try { await Promise.resolve(this.onSessionsEnded?.(done.userId)).catch(signalFailed); } catch (error) { signalFailed(error); }
      this.jarcAccess.invalidate();
      return { manageAccess: await this.manageAccess(dsName, id, access, actor), result: { action: "end_sessions", sessionsEnded: done.ended } };
    });
  }

  // The person's active JARC API and Fabric API tokens are revoked in the same transaction, through the token repository's own
  // revoke (revokedAt + revokedByUserId) and audit (token.revoked with a reason), exactly as an API administrator's revoke.
  // Only the active tokens are read (revokedAt null, not expired), each product on its own, in the transaction.
  // hidden (members-only metadata privacy): EVERY key is revoked, hidden ones included; only the count reported to this
  // administrator leaves out keys entirely in workspaces they may not see.
  async revokeTokens(ownerUserId, actor, now, session, hidden = null) {
    const counts = { jarc: 0, fabric: 0 };
    for (const product of [undefined, FABRIC_PRODUCT]) {
      const docs = await this.repos.apiTokens.listActiveForOwner(ownerUserId, now, { limit: TOKEN_LIST_MAX, ...(product ? { product } : {}), ...(session ? { session } : {}) });
      for (const d of docs) {
        if (d.revokedAt || !(d.expiresAt > now)) continue;
        const revoked = await this.repos.apiTokens.revokeAny(d._id, actor.userId, now, { session, ...(product ? { product } : {}) });
        if (!revoked) continue;
        await this.repos.apiTokens.appendAudit({ action: "token.revoked", tokenId: d._id, ownerUserId, actorUserId: actor.userId, actorName: actor.displayName ?? null, workspaceId: revoked.workspaceId ?? null, workspaceIds: revoked.workspaceIds ?? null, reason: TOKEN_REVOKE_REASON, product: product ?? null, at: now }, { session });
        if (product || !keyHidden(d, hidden)) counts[product ? "fabric" : "jarc"] += 1;
      }
    }
    return counts;
  }

  // ---- Memberships (MembershipService; the members route's authority check).
  async membershipTarget(dsName, id, access, ctx, { requireActive = false } = {}) {
    const t = await this.target(dsName, id, access);
    const user = await this.findUser(t.oid);
    ctx.targetUserId = user?._id ?? null;
    if (!user) throw p3Error("NOT_REGISTERED");
    if (requireActive && user.status !== "active") throw p3Error("ACCOUNT_NOT_ACTIVE");
    return { ...t, user };
  }
  async authority(actor, workspace, ctx) {
    ctx.workspaceId = workspace._id;
    const me = await this.repos.users.findById(actor.userId);
    if (!me || me.status !== "active") throw employeeError("EMPLOYEES_FORBIDDEN");
    try { await this.access.workspace(actor, workspace._id, "WORKSPACE_ADMIN", MEMBERSHIP_ONLY); } catch (error) {
      if (error?.status === 403 || error?.status === 404) throw p3Error(error.status === 404 ? "WORKSPACE_NOT_FOUND" : "WORKSPACE_ADMIN_REQUIRED");
      throw error;
    }
  }
  // ACCOUNT_MANAGEMENT=enforced only (as routes/members.js): approved accounts, and no role above the account's cap.
  assignable(user, role) {
    if (!this.access.enforced) return;
    const account = accountOf(user);
    if (account.legacy) return;
    if (account.status !== "active" || WORKSPACE_RANK[role] > WORKSPACE_RANK[WORKSPACE_CAP[account.role]]) throw p3Error("ROLE_NOT_ALLOWED");
  }
  // The MembershipService change and its accountAudit entry in ONE transaction (the service runs in the outer session), so an
  // audit failure rolls the membership change back.
  async membershipChange(action, actor, user, record, workspace, changes, apply) {
    await accessTransaction(this.connection, this.logger, "employee membership change", async (session) => {
      await apply(session);
      await this.repos.accountAudit.append({ action, targetUserId: user._id, actorUserId: actor.userId, actorName: actor.displayName ?? null, changes, workspaceId: workspace._id, result: "ok", source: SOURCE, targetRef: record.id, at: this.now() }, { session });
    });
  }

  // POST /:ds/records/:id/memberships { workspaceRef, role }
  async addMembership(dsName, id, raw, access, actor) {
    const ctx = { targetRef: typeof id === "string" && ID_PATTERN.test(id) ? id : null };
    return this.guard("membership_add", actor, ctx, async () => {
      const b = body(raw, ["workspaceRef", "role"]);
      const role = roleOf(b.role);
      const ref = refOf(b.workspaceRef);
      const { record, user } = await this.membershipTarget(dsName, id, access, ctx, { requireActive: true });
      const workspace = await this.workspaceByRef(ref, await this.hiddenFor(actor));
      await this.authority(actor, workspace, ctx);
      this.assignable(user, role);
      await this.membershipChange("employee.membership.added", actor, user, record, workspace, [{ field: "workspaceRole", from: null, to: role }], async (session) => {
        try { await this.members.add(workspace._id, { userId: hex(user._id), role }, actor, { session }); } catch (error) {
          if (error?.status === 409) throw p3Error("ALREADY_MEMBER");
          if (error?.status === 400) throw p3Error("ACCOUNT_NOT_ACTIVE");
          if (error?.status === 404) throw p3Error("NOT_REGISTERED");
          throw error;
        }
      });
      this.jarcAccess.invalidate();
      return { manageAccess: await this.manageAccess(dsName, id, access, actor) };
    });
  }

  // PATCH /:ds/records/:id/memberships/:workspaceRef { role }
  async changeMembership(dsName, id, refParam, raw, access, actor) {
    const ctx = { targetRef: typeof id === "string" && ID_PATTERN.test(id) ? id : null };
    return this.guard("membership_role", actor, ctx, async () => {
      const b = body(raw, ["role"]);
      const role = roleOf(b.role);
      const ref = refOf(refParam);
      const { record, user } = await this.membershipTarget(dsName, id, access, ctx);
      const workspace = await this.workspaceByRef(ref, await this.hiddenFor(actor));
      await this.authority(actor, workspace, ctx);
      const current = await this.repos.memberships.findActive(workspace._id, user._id);
      if (!current) throw p3Error("NOT_MEMBER");
      if (current.role !== role) {
        this.assignable(user, role);
        await this.membershipChange("employee.membership.role_changed", actor, user, record, workspace, [{ field: "workspaceRole", from: current.role, to: role }], async (session) => {
          try { await this.members.changeRole(workspace._id, current._id, { role }, actor, { session, accountMode: this.access.accountMode }); } catch (error) {
            if (isLastAdminError(error)) throw p3Error("LAST_WORKSPACE_ADMIN");
            if (error?.status === 404) throw p3Error("NOT_MEMBER");
            throw error;
          }
        });
        this.jarcAccess.invalidate();
      }
      return { manageAccess: await this.manageAccess(dsName, id, access, actor) };
    });
  }

  // DELETE /:ds/records/:id/memberships/:workspaceRef
  async removeMembership(dsName, id, refParam, raw, access, actor) {
    const ctx = { targetRef: typeof id === "string" && ID_PATTERN.test(id) ? id : null };
    return this.guard("membership_remove", actor, ctx, async () => {
      if (raw !== undefined && !(isPlain(raw) && !Object.keys(raw).length)) throw invalid("This request takes no body.", "body");
      const ref = refOf(refParam);
      const { record, user } = await this.membershipTarget(dsName, id, access, ctx);
      const workspace = await this.workspaceByRef(ref, await this.hiddenFor(actor));
      await this.authority(actor, workspace, ctx);
      const current = await this.repos.memberships.findActive(workspace._id, user._id);
      if (!current) throw p3Error("NOT_MEMBER");
      await this.membershipChange("employee.membership.removed", actor, user, record, workspace, [{ field: "workspaceRole", from: current.role, to: null }], async (session) => {
        try { await this.members.remove(workspace._id, current._id, actor, { session, accountMode: this.access.accountMode }); } catch (error) {
          if (isLastAdminError(error)) throw p3Error("LAST_WORKSPACE_ADMIN");
          if (error?.status === 404) throw p3Error("NOT_MEMBER");
          throw error;
        }
      });
      this.jarcAccess.invalidate();
      return { manageAccess: await this.manageAccess(dsName, id, access, actor) };
    });
  }

  // ---- GET /:ds/records/:id/access-history?limit=1..100&before=<cursor>
  // Cursor: AES-256-GCM over { at, id } of the page's last entry, bound to the profile ID (so it can't be replayed for another
  // person) and opaque (no entry ID is readable from it).
  encodeCursor(entry, ref) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", this.keys.cursor, iv);
    c.setAAD(Buffer.from(ref));
    const data = Buffer.concat([c.update(JSON.stringify({ t: entry.at.getTime(), i: hex(entry._id) })), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), data]).toString("base64url");
  }
  decodeCursor(text, ref) {
    const bad = () => invalid("before is not valid.", "before");
    if (typeof text !== "string" || !text.length || text.length > HISTORY.maxCursor || !/^[A-Za-z0-9_-]+$/.test(text)) throw bad();
    try {
      const raw = Buffer.from(text, "base64url");
      const d = crypto.createDecipheriv("aes-256-gcm", this.keys.cursor, raw.subarray(0, 12));
      d.setAAD(Buffer.from(ref));
      d.setAuthTag(raw.subarray(12, 28));
      const { t, i } = JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8"));
      if (!Number.isSafeInteger(t) || typeof i !== "string" || !/^[0-9a-f]{24}$/.test(i)) throw bad();
      return { at: new Date(t), id: ObjectId.createFromHexString(i) };
    } catch { throw bad(); }
  }
  async history(dsName, id, query, access, actor = null) {
    const q = query || {};
    for (const key of Object.keys(q)) {
      if (key !== "limit" && key !== "before") throw invalid("Unknown parameter.", "query");
      if (typeof q[key] !== "string") throw invalid("Each parameter can be given once.", "query");
    }
    let limit = HISTORY.defaultLimit;
    if (q.limit !== undefined) {
      if (!/^\d{1,3}$/.test(q.limit) || Number(q.limit) < 1 || Number(q.limit) > HISTORY.maxLimit) throw invalid(`limit must be a whole number from 1 to ${HISTORY.maxLimit}.`, "limit");
      limit = Number(q.limit);
    }
    const { record, oid } = await this.target(dsName, id, access);
    const before = q.before !== undefined ? this.decodeCursor(q.before, record.id) : null;
    const user = await this.findUser(oid);
    // Members-only metadata privacy (hiddenFor): entries about a workspace this administrator may not see are left out entirely
    // (not "Deleted workspace", not counted). Owner decision (review 55 F-2, the scan-loop disclosure is NOT accepted): they are
    // excluded IN THE DATABASE QUERY (listForTarget excludeWorkspaceIds), so every page is exactly what an unrestricted page is: up
    // to `limit` visible entries, nextBefore only when another visible entry exists, a short page only at the proven end. No app
    // scan loop, so neither the page shape, the item count nor the number of reads depends on hidden entries. Bounded: one read of
    // limit + 1, with maxTimeMS. Residual (documented, EM 53 §12.6): the database's own time to skip excluded entries.
    const hidden = await this.hiddenFor(actor);
    const excluded = hidden?.size ? [...hidden].flatMap((id) => [ObjectId.createFromHexString(id), id]) : null;
    // Doc 55 F-3: the query's time limit (maxTimeMS) answers 503 HISTORY_TIMEOUT with no partial data — the same answer for every
    // viewer class (any viewer's query that hits a server time limit gets it).
    let rows;
    try { rows = await this.repos.accountAudit.listForTarget({ targetUserId: user?._id ?? null, targetRef: record.id, before, limit: limit + 1, ...(excluded ? { excludeWorkspaceIds: excluded } : {}) }); }
    catch (error) {
      if (error?.code === 50 || error?.codeName === "MaxTimeMSExpired") throw new ApiError(503, "HISTORY_TIMEOUT", "The access history is taking too long to load. Try again in a moment.");
      throw error;
    }
    const more = rows.length > limit, shown = rows.slice(0, limit), anchor = shown.at(-1);
    const names = shown.some((r) => r.workspaceId) ? new Map((await this.workspaces(hidden)).map((w) => [hex(w._id), w.name])) : new Map();
    const items = shown.map((r) => ({
      at: iso(r.at), action: r.action, result: r.result === "rejected" ? "rejected" : "ok",
      actor: typeof r.actorName === "string" ? r.actorName.slice(0, 200) : r.actorUserId ? null : "JARC",
      changes: Array.isArray(r.changes) ? r.changes.slice(0, 10).map((c) => ({ field: typeof c?.field === "string" ? c.field.slice(0, 60) : null, from: primitive(c?.from ?? null), to: primitive(c?.to ?? null) })) : [],
      ...(typeof r.reason === "string" ? { reason: r.reason } : {}),
      ...(typeof r.code === "string" ? { code: r.code } : {}),
      ...(typeof r.attempted === "string" ? { attempted: r.attempted } : {}),
      ...(r.workspaceId ? { workspace: names.get(hex(r.workspaceId)) ?? "Deleted workspace" } : {})
    }));
    return { id: record.id, items, nextBefore: more && anchor ? this.encodeCursor(anchor, record.id) : null };
  }
}

// L3: what this person keeps if shared access is switched off, over the workspaces this administrator can see (visibleKeys). After the
// switch a person keeps SYSTEM_ADMIN (the index's JARC administrator "yes") or their real active membership (capped when
// enforced: the index's `explicit`); an unregistered or unusable person keeps nothing. JARC.Admin "unknown" counts as no.
function afterSwitchOf({ usable, shared, entry, visibleKeys }) {
  const sys = Boolean(usable && entry?.sys);
  let today = 0, after = 0;
  for (const w of entry?.workspaces || []) {
    if (!visibleKeys.has(w.key)) continue;
    if (usable && w.effectiveRole) today += 1;
    if (usable && (sys || w.explicit)) after += 1;
  }
  return { sharedOn: Boolean(shared), workspacesToday: today, workspacesAfter: after, none: after === 0, ...(entry?.jarcAdmin === "unknown" && usable ? { adminRoleUnknown: true } : {}) };
}

module.exports = { AccessAdminService, TRANSITIONS, CONFIRM_REVOKE, ENTRA_DISABLED_REASON, MESSAGES, END_SESSIONS_NOTE };
