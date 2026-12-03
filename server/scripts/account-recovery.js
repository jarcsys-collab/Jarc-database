#!/usr/bin/env node
// Operator recovery: remove a WRONGLY CLAIMED Super Admin (JARC-External-API-Assessment 04-STAGED-MODE-PACKAGE §9). For the one
// case no in-app route can handle: the stored Super Admin is the wrong person and no other Super Admin can demote them
// (self-changes are refused and the last usable Super Admin is protected: services/account-service.js change()). NEVER run
// against production without the owner's separate, explicit approval of that exact run. Dry-run by default.
//
//   node scripts/account-recovery.js --user <JARC user id> --expect-role SUPER_ADMIN --operator "<name>" --reason "<text>"
//        --account-management staged --configured-identity none|<tenantId>:<objectId>
//        (--uri-env MONGODB_URI --db jarc_database --remote-confirm jarc_database | --local --db jarc_migration_test_t<12 hex>)
//        [--entra-admin-role-removed]
//        [--apply --expected-version <n> --confirm "REMOVE SUPER ADMIN <user id>"]
//
// STAGED ONLY. AUTHORITATIVE CONFIGURATION PREFLIGHT: the server's configuration is read from the environment this script runs in
// and parsed with the app's own loader (config/index.js loadConfig: the same validation as start-up). Production runs (only with
// the owner's approval) use `railway run --service <id> --environment production -- node scripts/account-recovery.js …`, which
// injects the service's real variables. Refused (exit 1, nothing read from or written to the database's users) when:
//   the configuration doesn't load (CONFIGURATION_INVALID: the loader's message is NOT printed, it could echo a value), AUTH_MODE
//   isn't entra, ACCOUNT_MANAGEMENT isn't exactly staged, the configured JARC_SUPER_ADMIN_* identity is the target, the target's
//   tenant isn't ENTRA_TENANT_ID, or the operator's flags disagree with the environment.
//   --account-management   the operator's explicit cross-check: must be "staged" AND equal the environment's ACCOUNT_MANAGEMENT.
//   --configured-identity  the operator's explicit cross-check: must equal the environment's JARC_SUPER_ADMIN_TENANT_ID:OBJECT_ID
//                          (or "none" when unset). With no Super Admin left, a configured identity equal to the target could simply
//                          claim again (accounts.js superAdminEligibility): point it at the right person (or unset it) first
//                          (04 §8 R1). This script never bootstraps anyone.
// Also refused: the target still owns active JARC / Fabric keys (ACTIVE_KEYS_REMAIN, no override: an API administrator revokes
// them first); an "already removed" rerun while the identity variables still point at the target (CONFIGURED_IDENTITY_IS_TARGET).
// CONNECTION BINDING (connectionTarget below, before any connection): the database changed is the one the checked environment
// configures. DATA_STORE must be mongodb; env[--uri-env] must be exactly that environment's MONGODB_URI, --db exactly its
// MONGODB_DB_NAME (jarc_database), and --remote-confirm that name unless the string is loopback (below). The only exception is
// --local: the local test instance (.env.migration-test) with a throwaway test database (jarc_migration_test_t<12 hex>), and only
// when its string is loopback: parsed by the driver's own parser (record-links-collection.js connectionHosts), exactly ONE host,
// 127.0.0.1 / localhost / [::1] with an optional port 1–65535, directConnection=true (every value), no +srv, no proxy option, no
// loadBalanced=true. GUARANTEED: one direct connection (driver topology Single) to that named loopback address; the driver never
// discovers or connects to replica-set members the server reports (driver evidence cited at connectionHosts). NOT guaranteed: a
// hosts-file / DNS remap of "localhost", or a proxy / port forward listening on the loopback address itself. The same loopback rule
// decides when --remote-confirm may be skipped. The configuration preflight also runs before any connection. Refusals print
// booleans and codes only, never the URI.
// Runbook order: identity variables changed and REDEPLOYED (SUCCESS) → the target's keys revoked → this script (dry run, apply).
// LIMITATION: the environment holds the service's CURRENT variables, which can differ from what the RUNNING server loaded when they
// were changed but not yet redeployed. Procedure: change the identity variables → wait until that deployment is SUCCESS (the
// running server uses them) → only then run this script (dry run, then apply).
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
const { connectionHosts, readLocalUri } = require("./record-links-collection");
const { loadConfig } = require("../src/config");

const ACTION = "account.super_admin_removed_by_operator";
const KEYS_FIRST = "The target still owns active API keys (JARC or Fabric). Have an API administrator revoke them in Developer → API Keys first, then run this again. There is no override.";
// A loopback-only throwaway test database (scripts/migration-test-db.js naming); every other --db must be the JARC database.
const THROWAWAY_TEST_DB = /^jarc_migration_test_t[0-9a-f]{12}$/;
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
    // Echo only an option name ("--…", truncated): any other argument could be a value (a secret pasted in the wrong place).
    else throw new Error(typeof a === "string" && a.startsWith("--") ? `Unknown option ${a.slice(0, 40)}` : "Unknown argument (not shown).");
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
async function inspect(db, id, { configuredIdentity, entraTenantId }, now, session) {
  const opts = session ? { session } : {};
  const users = db.collection(COLLECTIONS.users);
  const target = await users.findOne({ _id: id }, opts);
  const isEntra = Boolean(target && target.source === "entra");
  const account = target?.account && typeof target.account === "object" ? target.account : null;
  const activeSuperAdmin = Boolean(isEntra && account && account.status === "active" && account.role === "SUPER_ADMIN");
  const configuredIsTarget = Boolean(configuredIdentity && isEntra && lower(target.tenantId) === lower(configuredIdentity.tenantId) && lower(target.entraObjectId) === lower(configuredIdentity.objectId));
  const configuredUser = configuredIdentity ? await users.countDocuments({ tenantId: configuredIdentity.tenantId, entraObjectId: configuredIdentity.objectId }, opts) : 0;
  const tenantMatches = Boolean(isEntra && entraTenantId && lower(target.tenantId) === lower(entraTenantId));
  return {
    target, account, activeSuperAdmin, configuredIsTarget, tenantMatches,
    report: {
      targetFound: isEntra,
      targetTenantMatchesEntra: tenantMatches,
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

// The authoritative configuration preflight: the environment parsed by the app's own loader (start-up validation), cross-checked
// against the operator's flags. Pure. → { preflight (booleans only), refusals, entraTenantId, superAdmin }
const sameIdentity = (a, b) => (a && b ? lower(a.tenantId) === lower(b.tenantId) && lower(a.objectId) === lower(b.objectId) : !a && !b);
function preflight(env, args) {
  const p = { configurationValid: false, authModeEntra: false, accountManagementStaged: false, superAdminIdentityConfigured: false, accountManagementFlagMatches: false, configuredIdentityFlagMatches: false };
  const refusals = [];
  let config = null;
  try { config = loadConfig(env); p.configurationValid = true; } catch { refusals.push("CONFIGURATION_INVALID"); } // message never printed
  const superAdmin = config?.accounts?.superAdmin || null;
  if (config) {
    p.authModeEntra = config.authMode === "entra" && Boolean(config.entra?.tenantId);
    p.accountManagementStaged = config.accounts.mode === "staged";
    p.superAdminIdentityConfigured = Boolean(superAdmin);
    p.accountManagementFlagMatches = args.accountManagement === config.accounts.mode;
    p.configuredIdentityFlagMatches = sameIdentity(args.configuredIdentity, superAdmin);
    if (!p.authModeEntra) refusals.push("AUTH_MODE_NOT_ENTRA");
    if (!p.accountManagementFlagMatches) refusals.push("ACCOUNT_MANAGEMENT_FLAG_DISAGREES");
    if (!p.configuredIdentityFlagMatches) refusals.push("CONFIGURED_IDENTITY_FLAG_DISAGREES");
  }
  if (!p.accountManagementStaged || args.accountManagement !== "staged") refusals.push("ACCOUNT_MANAGEMENT_NOT_STAGED");
  return { preflight: p, refusals, entraTenantId: config?.entra?.tenantId || null, superAdmin };
}

// → { exitCode, output } ; ctx: { db, withTransaction(fn(session)) } ; env: the environment the script runs in (the server's
// variables under `railway run`).
async function run(ctx, args, now = new Date(), env = process.env) {
  const { db } = ctx;
  const id = new ObjectId(args.user);
  const pf = preflight(env, args);
  const refusals = [...pf.refusals];
  if (args.expectRole !== "SUPER_ADMIN") refusals.push("EXPECTED_ROLE_MUST_BE_SUPER_ADMIN");
  // A failed preflight reads nothing from the database.
  if (pf.refusals.length) return { exitCode: 1, output: { dryRun: !args.apply, applied: false, alreadyRemoved: false, eligible: false, preflight: pf.preflight, refusals } };
  const scope = { configuredIdentity: pf.superAdmin, entraTenantId: pf.entraTenantId };
  const seen = await inspect(db, id, scope, now);
  const output = { dryRun: !args.apply, applied: false, alreadyRemoved: false, preflight: pf.preflight, ...seen.report, refusals };
  // Idempotent rerun: this script already removed this person's Super Admin role and nobody granted it again.
  if (seen.report.targetFound && !seen.activeSuperAdmin && await db.collection(COLLECTIONS.accountAudit).countDocuments({ targetUserId: id, action: ACTION }) > 0) {
    output.alreadyRemoved = true;
    // Already removed, but the identity variables still point at them: they could claim again at once. Not a success.
    if (seen.configuredIsTarget) refusals.push("CONFIGURED_IDENTITY_IS_TARGET");
    return { exitCode: refusals.length ? 1 : 0, output };
  }
  if (!seen.report.targetFound) refusals.push("TARGET_NOT_FOUND");
  else if (!seen.activeSuperAdmin) refusals.push("TARGET_NOT_ACTIVE_SUPER_ADMIN"); // includes blocked, pending, legacy, other roles
  if (seen.report.targetFound && !seen.tenantMatches) refusals.push("TARGET_TENANT_MISMATCH");
  if (seen.configuredIsTarget) refusals.push("CONFIGURED_IDENTITY_IS_TARGET");
  // Keys first (no override): an API administrator revokes the target's active JARC / Fabric keys before this runs.
  if (seen.report.activeKeysOwned > 0) { refusals.push("ACTIVE_KEYS_REMAIN"); output.nextStep = KEYS_FIRST; }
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
      const again = await inspect(db, id, scope, now, session);
      if (!again.activeSuperAdmin) throw new Refused("TARGET_NOT_ACTIVE_SUPER_ADMIN");
      if (!again.tenantMatches) throw new Refused("TARGET_TENANT_MISMATCH");
      if (again.report.activeKeysOwned > 0) throw new Refused("ACTIVE_KEYS_REMAIN");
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
    if (error instanceof Refused) { refusals.push(error.code); if (error.code === "ACTIVE_KEYS_REMAIN") output.nextStep = KEYS_FIRST; output.eligible = false; return { exitCode: 1, output }; }
    throw error;
  }
  Object.assign(output, { applied: true, sessionsEnded: result.sessionsEnded, adminRoleObservationCleared: result.adminRoleObservationCleared, auditEntriesWritten: 1, accountVersion: args.expectedVersion + 1, targetIsActiveSuperAdmin: false, targetAccountStatus: "pending", apiKeysGrant: false, sessions: 0 });
  return { exitCode: 0, output };
}

// The database written is the database whose configuration was checked: bound to loadConfig(env) of the SAME environment the
// preflight reads. Pure (no connection). → { connection (booleans only), refusals, uri (null when refused) }. The URI is never
// put in the output.
//   --uri-env: DATA_STORE=mongodb with a loadable configuration (else CONNECTION_NOT_CONFIGURED / DATA_STORE_NOT_MONGODB);
//     env[--uri-env] must be exactly config.mongo.uri (CONNECTION_DIFFERS_FROM_CONFIG), --db exactly config.mongo.dbName
//     (DATABASE_DIFFERS_FROM_CONFIG; the loader already holds that to jarc_database); the driver's parser must read it
//     (CONNECTION_STRING_UNREADABLE); unless the string is loopback (connectionHosts: one loopback host, directConnection=true,
//     no +srv / proxy / loadBalanced), --remote-confirm must equal that database name (REMOTE_CONFIRM_MISMATCH).
//   --local: the ONLY exception, the local throwaway-test path: the .env.migration-test connection string, loopback by that same
//     rule (LOCAL_NOT_LOOPBACK; none → CONNECTION_NOT_CONFIGURED), and --db a throwaway test database jarc_migration_test_t<12 hex>
//     (LOCAL_DATABASE_NOT_THROWAWAY). It names no remote host and never jarc_database; see the header for what is not guaranteed.
function connectionTarget(args, env, localUri = readLocalUri) {
  const connection = { local: Boolean(args.local), mongodbConfigured: false, connectionMatchesConfig: false, databaseMatchesConfig: false, loopback: false, remoteConfirmed: false };
  const refusals = [];
  if (args.local) {
    let uri = null;
    try { uri = localUri(); } catch { uri = null; }
    connection.loopback = connectionHosts(uri).loopback;
    if (!uri) refusals.push("CONNECTION_NOT_CONFIGURED");
    else if (!connection.loopback) refusals.push("LOCAL_NOT_LOOPBACK");
    if (!THROWAWAY_TEST_DB.test(args.db)) refusals.push("LOCAL_DATABASE_NOT_THROWAWAY");
    return { connection, refusals, uri: refusals.length ? null : uri };
  }
  let config = null;
  try { config = loadConfig(env); } catch { config = null; } // message never printed
  if (!config) return { connection, refusals: ["CONNECTION_NOT_CONFIGURED"], uri: null };
  if (config.dataStore !== "mongodb" || !config.mongo?.uri || !config.mongo?.dbName) return { connection, refusals: ["DATA_STORE_NOT_MONGODB"], uri: null };
  connection.mongodbConfigured = true;
  const uri = config.mongo.uri;
  const target = connectionHosts(uri);
  connection.connectionMatchesConfig = typeof env[args.uriEnv] === "string" && env[args.uriEnv] === uri;
  connection.databaseMatchesConfig = args.db === config.mongo.dbName;
  connection.loopback = target.loopback;
  connection.remoteConfirmed = target.loopback || args.remoteConfirm === config.mongo.dbName;
  if (!connection.connectionMatchesConfig) refusals.push("CONNECTION_DIFFERS_FROM_CONFIG");
  if (!connection.databaseMatchesConfig) refusals.push("DATABASE_DIFFERS_FROM_CONFIG");
  if (!target.readable) refusals.push("CONNECTION_STRING_UNREADABLE");
  else if (!connection.remoteConfirmed) refusals.push("REMOTE_CONFIRM_MISMATCH");
  return { connection, refusals, uri: refusals.length ? null : uri };
}

async function main(argv = process.argv.slice(2), out = (s) => process.stdout.write(`${s}\n`), env = process.env, localUri = readLocalUri) {
  let args;
  try { args = parseArgs(argv); } catch (error) { out(JSON.stringify({ error: error.message })); return 2; }
  const target = connectionTarget(args, env, localUri);
  // The configuration preflight too, BEFORE any connection (run() repeats it): a refused settings check never connects.
  const pf = preflight(env, args);
  const refusals = [...target.refusals, ...pf.refusals];
  // Refused before any connection: nothing read, nothing written.
  if (refusals.length) { out(JSON.stringify({ database: args.db, dryRun: !args.apply, applied: false, alreadyRemoved: false, eligible: false, connection: target.connection, preflight: pf.preflight, refusals }, null, 2)); return 1; }
  const client = new MongoClient(target.uri, { serverSelectionTimeoutMS: 8000 });
  await client.connect();
  try {
    const withTransaction = async (fn) => { const s = client.startSession(); try { return await s.withTransaction(() => fn(s), { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } }); } finally { await s.endSession(); } };
    const { exitCode, output } = await run({ db: client.db(args.db), withTransaction }, args, new Date(), env);
    out(JSON.stringify({ database: args.db, connection: target.connection, ...output }, null, 2));
    return exitCode;
  } finally { await client.close(); }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (error) => { process.stderr.write(`account-recovery: ${error?.name || "Error"}${error?.code !== undefined ? ` ${String(error.code).slice(0, 40)}` : ""}\n`); process.exitCode = 1; });
}

module.exports = { ACTION, confirmPhrase, parseArgs, preflight, connectionTarget, run, main };
