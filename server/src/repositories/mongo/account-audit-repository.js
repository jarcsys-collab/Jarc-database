// accountAudit collection (Phase M4.3): an append-only history of account changes — creation, sign-ins, approval,
// role changes, workspace access changes, blocking and reactivation — with who did it, when, and the previous and new
// values. Entries are never updated or deleted by JARC. They hold IDs, role and status names and a display-name
// snapshot of the administrator; never tokens, cookies, session IDs, IP addresses or device details.
const { COLLECTIONS } = require("../../db/bootstrap");
const { ACCOUNT_EPOCH, QUIET_AUDIT, bump } = require("../../realtime/access-epoch");

const ACCOUNT_ACTIONS = ["account.created", "account.signed_in", "account.approved", "account.role_changed", "account.blocked", "account.reactivated", "account.workspace_assigned", "account.workspace_role_changed", "account.workspace_removed", "account.super_admin_bootstrapped", "account.api_keys_changed",
  // Operator recovery (scripts/account-recovery.js, 04 §9): a wrongly claimed Super Admin removed by an approved operator run
  // (actorUserId null, actorName = the operator, source "operator_script", reason). Increments the account epoch like any change.
  "account.super_admin_removed_by_operator"];
// Employee Management P3 (Access Administration, employees/access-admin.js): the owner's account and membership actions, and
// every refused P3 write (employee.access.rejected). P4-0 O5: employee.sessions.ended (End sessions: the count in changes, no
// session IDs or tokens).
const EMPLOYEE_ACTIONS = Object.freeze(["employee.access.granted", "employee.access.provisioned", "employee.access.suspended", "employee.access.restored", "employee.access.revoked", "employee.membership.added", "employee.membership.role_changed", "employee.membership.removed", "employee.access.rejected", "employee.sessions.ended"]);
// JARC_ADMIN_POLICY observe / list (auth/admin-policy.js, EM spec 52 §10): a fresh sign-in that passed the would-be list policy.
// Written only while observe or list is configured; target = actor = the person (their JARC user ID; no object ID or tenant).
// Like sign-ins, left out of the per-person history lists below.
const ADMIN_POLICY_ACTIONS = Object.freeze(["admin_policy.readiness_verified"]);
const ACTIONS = Object.freeze([...ACCOUNT_ACTIONS, ...EMPLOYEE_ACTIONS, ...ADMIN_POLICY_ACTIONS]);
const QUIET = Object.freeze(["account.signed_in", ...ADMIN_POLICY_ACTIONS]);
const HISTORY_MAX_TIME_MS = 5000; // listForTarget with excluded workspaces: a server-side time bound
// The P3 fields, each checked here (allow-listed values only), so no request body can reach the collection:
//   result     "ok" | "rejected"
//   reason     the administrator's reason text (at most 500 characters, no control characters)
//   code       a rejection code (A–Z and "_")
//   source     "employee_management" | "operator_script" (account-recovery.js only)
//   targetRef  the opaque directory profile ID (employees/ids.js), for someone who may not have a users document yet
//   attempted  the action that was refused (grant | suspend | restore | revoke | membership_add | membership_role | membership_remove
//              | end_sessions)
const ATTEMPTS = Object.freeze(["grant", "suspend", "restore", "revoke", "membership_add", "membership_role", "membership_remove", "end_sessions"]);
const P3_FIELDS = Object.freeze({
  result: (v) => v === "ok" || v === "rejected",
  reason: (v) => typeof v === "string" && v.length >= 1 && v.length <= 500 && !/[\u0000-\u001f\u007f]/.test(v),
  code: (v) => typeof v === "string" && /^[A-Z_]{1,40}$/.test(v),
  source: (v) => v === "employee_management" || v === "operator_script",
  targetRef: (v) => typeof v === "string" && /^[A-Za-z0-9_-]{22}$/.test(v),
  attempted: (v) => ATTEMPTS.includes(v)
});

class AccountAuditRepository {
  constructor(db) { this.db = db; this.collection = db.collection(COLLECTIONS.accountAudit); }

  // changes: [{ field, from, to }]; actorUserId null for the person's own sign-in. extra: the P3 fields above (an invalid value
  // is a programming error and throws; nothing else is stored).
  async append({ action, targetUserId, actorUserId = null, actorName = null, changes = [], workspaceId = null, at = new Date(), ...extra }, { session } = {}) {
    if (!ACTIONS.includes(action)) throw new TypeError(`Unknown account audit action: ${action}`);
    const fields = {};
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined || v === null) continue;
      if (!Object.hasOwn(P3_FIELDS, k) || !P3_FIELDS[k](v)) throw new TypeError(`Account audit field not allowed: ${String(k).slice(0, 40)}`);
      fields[k] = v;
    }
    const doc = { action, targetUserId, actorUserId, actorName, changes, ...(workspaceId ? { workspaceId } : {}), ...fields, at };
    await this.collection.insertOne(doc, { session });
    // live-auth-fix: an account change (anything but a sign-in, a creation or a refused attempt) increments liveAccountEpoch in the
    // SAME session/transaction (realtime/access-epoch.js): live streams then re-check their sessions, without timestamps.
    if (!QUIET_AUDIT.includes(action)) await bump(this.db, ACCOUNT_EPOCH, session);
    return doc;
  }

  // P3 history (Employee Management): one person's entries, newest first, keyset-paged on (at, _id). targetUserId (null for
  // someone never registered) or targetRef (their profile ID: entries written before a users document existed). Sign-ins are
  // left out. before: { at: Date, id: ObjectId } from the previous page's last entry.
  // excludeWorkspaceIds (members-only metadata privacy; owner decision on history pagination): entries about these workspaces are
  // filtered out IN THE QUERY, so a page holds up to `limit` visible entries whatever was skipped (uniform page shape, no scan loop
  // in the app). Still bounded: the same `limit`, plus maxTimeMS while anything is excluded. Entries without a workspace are kept.
  listForTarget({ targetUserId = null, targetRef = null, before = null, limit = 50, excludeWorkspaceIds = null }) {
    const who = [...(targetUserId ? [{ targetUserId }] : []), ...(targetRef ? [{ targetRef }] : [])];
    if (!who.length) throw new Error("listForTarget needs targetUserId or targetRef.");
    const and = [{ $or: who }, { action: { $nin: [...QUIET] } }];
    if (before) and.push({ $or: [{ at: { $lt: before.at } }, { at: before.at, _id: { $lt: before.id } }] });
    const excluded = Array.isArray(excludeWorkspaceIds) && excludeWorkspaceIds.length ? excludeWorkspaceIds : null;
    if (excluded) and.push({ workspaceId: { $nin: excluded } });
    return this.collection.find({ $and: and }, { sort: { at: -1, _id: -1 }, limit: Math.min(Math.max(1, limit), 101), ...(excluded ? { maxTimeMS: HISTORY_MAX_TIME_MS } : {}) }).toArray();
  }

  // Newest first. Sign-ins are left out unless asked for (they are frequent and say little).
  listForUser(targetUserId, { limit = 100, signIns = false } = {}) {
    const filter = signIns ? { targetUserId } : { targetUserId, action: { $nin: [...QUIET] } };
    return this.collection.find(filter, { sort: { at: -1 }, limit }).toArray();
  }

  // Entries of one action since a time, newest first, bounded (admin-policy readiness: index "time").
  listRecent(action, since, { limit = 200 } = {}) {
    if (!ACTIONS.includes(action)) throw new TypeError(`Unknown account audit action: ${action}`);
    return this.collection.find({ at: { $gte: since }, action }, { sort: { at: -1 }, limit: Math.min(Math.max(1, limit), 500) }).toArray();
  }
}

module.exports = { AccountAuditRepository, ACTIONS, EMPLOYEE_ACTIONS, ATTEMPTS };
