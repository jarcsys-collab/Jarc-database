#!/usr/bin/env node
// Operator recovery: remove a WRONGLY CLAIMED Super Admin (JARC-External-API-Assessment 04-STAGED-MODE-PACKAGE §9). For the one
// case no in-app route can handle: the stored Super Admin is the wrong person and no other Super Admin can demote them
// (self-changes are refused and the last usable Super Admin is protected: services/account-service.js change()). NEVER run
// against production without the owner's separate, explicit approval of that exact run. Dry-run by default.
//
//   node scripts/account-recovery.js --user <JARC user id> --expect-role SUPER_ADMIN --operator "<name>" --reason "<text>"
//        --account-management staged|enforced --configured-identity none|<tenantId>:<objectId>
//        (--local --db <name> | --uri-env <VARIABLE> --db <name> --remote-confirm <name>)
//        [--entra-admin-role-removed]
//        [--apply --expected-version <n> --confirm "REMOVE SUPER ADMIN <user id>"]
//
//   --account-management   what the server is configured with (this script can't read the server's variables): refused
//                          unless staged or enforced (under off nothing reads accounts and blocked accounts are open anyway).
//   --configured-identity  the JARC_SUPER_ADMIN_TENANT_ID:OBJECT_ID the server has NOW (or "none"). Refused when it is the target:
//                          with no Super Admin left, the target could simply claim again (accounts.js superAdminEligibility).
//                          Point it at the right person (or unset it) first (04 §8 R1). This script never bootstraps anyone.
//   --entra-admin-role-removed  the operator attests that the target's JARC.Admin app-role assignment was removed in Entra. Only
//                          then is the "JARC.Admin seen at the last sign-in" observation cleared (users.adminRoleClearedAt), so
//                          Employee Management Suspend / Revoke stops refusing them on that basis (accounts.js adminRoleHeld). A
//                          later sign-in that still carries the role records it again (fails safe).
//
// The correction (ONE transaction, conditional on the account version the dry run showed):
//   users.account: status "active" → "pending", role "SUPER_ADMIN" → null, apiKeys → false, version +1 (updatedAt = now)
//   [users.adminRoleClearedAt = now, only with --entra-admin-role-removed and only while the role is recorded as held]
//   sessions of that user deleted (signed out everywhere)
//   accountAudit "account.super_admin_removed_by_operator" (actorName = operator, reason, source "operator_script", before/after
//   in changes), which increments liveAccountEpoch in the same transaction like every account change (live streams re-check)
// Never touched: any other user, users.status, memberships, blocked accounts, API / Fabric keys (revocation is a separate step,
// 04 §8 R3: the output counts the target's active keys), configuration.
// Output: counts and booleans only (no names, emails, IDs or secrets). Exit 0: dry run eligible / applied / already removed;
// 1: refused; 2: usage error.
"use strict";
const { MongoClient, ObjectId } = require("mongodb");
const { COLLECTIONS } = require("../src/db/bootstrap");
const { AccountAuditRepository } = require("../src/repositories/mongo/account-audit-repository");
const { adminRoleHeld } = require("../src/auth/accounts");
const { connectionString } = require("./record-links-collection");

const ACTION = "account.super_admin_removed_by_operator";
const confirmPhrase = (userId) => `REMOVE SUPER ADMIN ${userId}`;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const lower = (v) => (typeof v === "string" ? v.toLowerCase() : null);
const TEXT = (max) => (v) => typeof v === "string" && v.trim().length >= 1 && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v);

class Refused extends Error { constructor(code) { super(code); this.code = code; } }

function parseArgs(argv) {
  const args = { user: null, expectRole: null, operator: null, reason: null, accountManagement: null, configuredIdentity: undefined, entraAdminRoleRemoved: false, apply: false, expectedVersion: null, confirm: null, local: false, uriEnv: null, db: null, remoteConfirm: null };
  const value = (i, name) => { const v = argv[i]; if (v === undefined) throw new Error(`${name} needs a value.`); return v; };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--user") args.user = value(++i, a);
    else if (a === "--expect-role") args.expectRole = value(++i, a);
    else if (a === "--operator") args.operator = value(++i, a);
    else if (a === "--reason") args.reason = value(++i, a);
    else if (a === "--account-management") args.accountManagement = value(++i, a);
    else if (a === "--configured-identity") args.configuredIdentity = value(++i, a);
    else if (a === "--entra-admin-role-removed") args.entraAdminRoleRemoved = true;
    else if (a === "--apply") args.apply = true;
    else if (a === "--expected-version") args.expectedVersion = Number(value(++i, a));
    else if (a === "--confirm") args.confirm = value(++i, a);
    else if (a === "--local") args.local = true;
    else if (a === "--uri-env") args.uriEnv = value(++i, a);
    else if (a === "--db") args.db = value(++i, a);
    else if (a === "--remote-confirm") args.remoteConfirm = value(++i, a);
    else throw new Error(`Unknown option ${String(a).slice(0, 40)}`);
  }
  if (!/^[0-9a-f]{24}$/.test(args.user || "")) throw new Error("--user must be a JARC user ID (24 hexadecimal characters).");
  if (!TEXT(100)(args.operator)) throw new Error("--operator is required (1–100 characters, no control characters).");
  if (!TEXT(500)(args.reason)) throw new Error("--reason is required (1–500 characters, no control characters).");
  if (args.configuredIdentity === undefined) throw new Error("--configured-identity none|<tenantId>:<objectId> is required.");
  args.configuredIdentity = parseIdentity(args.configuredIdentity);
  if (args.apply && (!Number.isInteger(args.expectedVersion) || args.expectedVersion < 1)) throw new Error("--apply needs --expected-version <n> (the account version the dry run showed).");
  if (args.local === Boolean(args.uriEnv)) throw new Error("Use --local or --uri-env <VARIABLE>.");
  if (!/^[A-Za-z0-9_-]{1,63}$/.test(args.db || "")) throw new Error("--db <name> is required.");
  return args;
}
function parseIdentity(v) {
  if (v === "none") return null;
  const [tenantId, objectId, extra] = String(v).split(":");
  if (extra !== undefined || !GUID.test(tenantId || "") || !GUID.test(objectId || "")) throw new Error("--configured-identity must be none or <tenantId>:<objectId> (two GUIDs).");
  return { tenantId: lower(tenantId), objectId: lower(objectId) };
}

// Everything the decision needs, read from the stored documents. Counts / booleans only leave this function's caller.
async function inspect(db, id, { configuredIdentity }, now, session) {
  const opts = session ? { session } : {};
  const users = db.collection(COLLECTIONS.users);
  const target = await users.findOne({ _id: id }, opts);
  const isEntra = Boolean(target && target.source === "entra");
  const account = target?.account && typeof target.account === "object" ? target.account : null;
  const activeSuperAdmin = Boolean(isEntra && account && account.status === "active" && account.role === "SUPER_ADMIN");
  const configuredIsTarget = Boolean(configuredIdentity && isEntra && lower(target.tenantId) === configuredIdentity.tenantId && lower(target.entraObjectId) === configuredIdentity.objectId);
  const configuredUser = configuredIdentity ? await users.countDocuments({ tenantId: configuredIdentity.tenantId, entraObjectId: configuredIdentity.objectId }, opts) : 0;
  return {
    target, account, activeSuperAdmin, configuredIsTarget,
    report: {
      targetFound: isEntra,
      targetIsActiveSuperAdmin: activeSuperAdmin,
      targetAccountStatus: account ? (["pending", "active", "blocked"].includes(account.status) ? account.status : "unknown") : (isEntra ? "legacy" : null),
      targetUserActive: Boolean(target && target.status === "active"),
      accountVersion: account && Number.isInteger(account.version) ? account.version : 0,
      apiKeysGrant: account?.apiKeys === true,
      adminRoleRecordedAsHeld: Boolean(target && adminRoleHeld(target)),
      sessions: target ? await db.collection(COLLECTIONS.sessions).countDocuments({ userId: id }, opts) : 0,
      activeKeysOwned: target ? await db.collection(COLLECTIONS.apiTokens).countDocuments({ ownerUserId: id, revokedAt: null, expiresAt: { $gt: now } }, opts) : 0,
      otherUsableSuperAdmins: await users.countDocuments({ _id: { $ne: id }, "account.status": "active", "account.role": "SUPER_ADMIN", status: "active" }, opts),
      configuredIdentityIsTarget: configuredIsTarget,
      configuredIdentityHasUser: configuredUser > 0
    }
  };
}

// → { exitCode, output } ; ctx: { db, withTransaction(fn(session)) }
async function run(ctx, args, now = new Date()) {
  const { db } = ctx;
  const id = new ObjectId(args.user);
  const refusals = [];
  if (!["staged", "enforced"].includes(args.accountManagement)) refusals.push("ACCOUNT_MANAGEMENT_NOT_TRACKING");
  if (args.expectRole !== "SUPER_ADMIN") refusals.push("EXPECTED_ROLE_MUST_BE_SUPER_ADMIN");
  const seen = await inspect(db, id, args, now);
  const output = { dryRun: !args.apply, applied: false, alreadyRemoved: false, ...seen.report, refusals };
  // Idempotent rerun: this script already removed this person's Super Admin role and nobody granted it again.
  if (seen.report.targetFound && !seen.activeSuperAdmin && await db.collection(COLLECTIONS.accountAudit).countDocuments({ targetUserId: id, action: ACTION }) > 0) {
    output.alreadyRemoved = true;
    return { exitCode: refusals.length ? 1 : 0, output };
  }
  if (!seen.report.targetFound) refusals.push("TARGET_NOT_FOUND");
  else if (!seen.activeSuperAdmin) refusals.push("TARGET_NOT_ACTIVE_SUPER_ADMIN"); // includes blocked, pending, legacy, other roles
  if (seen.configuredIsTarget) refusals.push("CONFIGURED_IDENTITY_IS_TARGET");
  if (args.apply) {
    if (args.expectedVersion !== seen.report.accountVersion) refusals.push("VERSION_MISMATCH");
    if (args.confirm !== confirmPhrase(args.user)) refusals.push("CONFIRMATION_MISMATCH");
  }
  output.eligible = refusals.length === 0;
  if (!args.apply || refusals.length) return { exitCode: refusals.length ? 1 : 0, output };

  const audit = new AccountAuditRepository(db);
  let result;
  try {
    result = await ctx.withTransaction(async (session) => {
      // Re-checked inside the transaction: nothing decided above is trusted.
      const again = await inspect(db, id, args, now, session);
      if (!again.activeSuperAdmin) throw new Refused("TARGET_NOT_ACTIVE_SUPER_ADMIN");
      if (again.configuredIsTarget) throw new Refused("CONFIGURED_IDENTITY_IS_TARGET");
      if (again.report.accountVersion !== args.expectedVersion) throw new Refused("VERSION_MISMATCH");
      const clearRole = args.entraAdminRoleRemoved && again.report.adminRoleRecordedAsHeld;
      const set = { "account.status": "pending", "account.role": null, "account.apiKeys": false, "account.version": args.expectedVersion + 1, "account.updatedAt": now, updatedAt: now, ...(clearRole ? { adminRoleClearedAt: now } : {}) };
      const updated = await db.collection(COLLECTIONS.users).updateOne({ _id: id, source: "entra", status: again.target.status, "account.status": "active", "account.role": "SUPER_ADMIN", "account.version": args.expectedVersion }, { $set: set }, { session });
      if (updated.matchedCount !== 1 || updated.modifiedCount !== 1) throw new Refused("VERSION_MISMATCH");
      const ended = (await db.collection(COLLECTIONS.sessions).deleteMany({ userId: id }, { session })).deletedCount;
      const changes = [{ field: "status", from: "active", to: "pending" }, { field: "role", from: "SUPER_ADMIN", to: null }, { field: "apiKeys", from: again.report.apiKeysGrant, to: false }, { field: "sessions", from: ended, to: 0 }, ...(clearRole ? [{ field: "adminRoleObservation", from: "held", to: "cleared_by_operator" }] : [])];
      await audit.append({ action: ACTION, targetUserId: id, actorUserId: null, actorName: args.operator.trim(), changes, reason: args.reason.trim(), source: "operator_script", at: now }, { session });
      return { sessionsEnded: ended, adminRoleObservationCleared: clearRole };
    });
  } catch (error) {
    if (error instanceof Refused) { refusals.push(error.code); output.eligible = false; return { exitCode: 1, output }; }
    throw error;
  }
  Object.assign(output, { applied: true, sessionsEnded: result.sessionsEnded, adminRoleObservationCleared: result.adminRoleObservationCleared, auditEntriesWritten: 1, accountVersion: args.expectedVersion + 1, targetIsActiveSuperAdmin: false, targetAccountStatus: "pending", apiKeysGrant: false, sessions: 0 });
  return { exitCode: 0, output };
}

async function main(argv = process.argv.slice(2), out = (s) => process.stdout.write(`${s}\n`), env = process.env) {
  let args;
  try { args = parseArgs(argv); } catch (error) { out(JSON.stringify({ error: error.message })); return 2; }
  const client = new MongoClient(connectionString(args, env), { serverSelectionTimeoutMS: 8000 });
  await client.connect();
  try {
    const withTransaction = async (fn) => { const s = client.startSession(); try { return await s.withTransaction(() => fn(s), { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } }); } finally { await s.endSession(); } };
    const { exitCode, output } = await run({ db: client.db(args.db), withTransaction }, args);
    out(JSON.stringify({ database: args.db, ...output }, null, 2));
    return exitCode;
  } finally { await client.close(); }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (error) => { process.stderr.write(`account-recovery: ${error?.name || "Error"}${error?.code !== undefined ? ` ${String(error.code).slice(0, 40)}` : ""}\n`); process.exitCode = 1; });
}

module.exports = { ACTION, confirmPhrase, parseArgs, run, main };
