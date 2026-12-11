#!/usr/bin/env node
// Google Drive token key rotation: which key opens the stored refresh token, and (only with --apply) re-encrypt it with the
// current key. DRY RUN BY DEFAULT: a dry run only reads the one integrations document. Never calls Google, never prints the
// token or a key (states only).
//
//   node scripts/drive-token-reencrypt.js            dry run: { state: absent | current | previous | unreadable }
//   node scripts/drive-token-reencrypt.js --apply    state "previous" → re-encrypted with GOOGLE_DRIVE_TOKEN_KEY, conditional on
//                                                    the stored value being unchanged (a reconnect meanwhile wins)
//
// Reads ONLY these from the environment (never a .env file; the operator provides them for this one run):
//   MONGODB_URI, MONGODB_DB_NAME            the JARC database (must be the JARC database name)
//   GOOGLE_DRIVE_TOKEN_KEY                  the current (new) key
//   GOOGLE_DRIVE_TOKEN_KEY_PREVIOUS         optional: the key being retired
//
// The server does the same on its first token refresh once GOOGLE_DRIVE_TOKEN_KEY_PREVIOUS is set; this is the explicit,
// checkable way. Rollback: code without key rotation (a03345c) needs GOOGLE_DRIVE_TOKEN_KEY = the key the dry run reports as
// opening it ("current" here = the NEW key once re-encrypted; "previous" = still the OLD key).
"use strict";
const { MongoClient } = require("mongodb");
const { assertJarcDatabaseName } = require("../src/config");
const { IntegrationRepository } = require("../src/repositories/mongo/integration-repository");
const { GoogleDriveService } = require("../src/integrations/google-drive/service");

function keyFromEnv(env, name, { required = false } = {}) {
  if (!env[name]) { if (required) throw new Error(`${name} is required.`); return null; }
  const key = Buffer.from(env[name], "base64");
  if (key.length !== 32) throw new Error(`${name} must be 32 random bytes, base64-encoded.`);
  return key;
}

// A service limited to the stored token: no Google calls are possible (fetch refuses everything).
function driveFor(db, { tokenKey, previousTokenKey }, logger = console) {
  const config = Object.freeze(Object.defineProperties({}, { tokenKey: { value: tokenKey }, previousTokenKey: { value: previousTokenKey } }));
  const refuse = async () => { throw new Error("drive-token-reencrypt never calls Google."); };
  return new GoogleDriveService({ repos: { integrations: new IntegrationRepository(db) }, config, fetch: refuse, logger });
}

async function run(db, env, { apply = false, logger = console } = {}) {
  const tokenKey = keyFromEnv(env, "GOOGLE_DRIVE_TOKEN_KEY", { required: true });
  const previousTokenKey = keyFromEnv(env, "GOOGLE_DRIVE_TOKEN_KEY_PREVIOUS");
  if (previousTokenKey && previousTokenKey.equals(tokenKey)) throw new Error("GOOGLE_DRIVE_TOKEN_KEY_PREVIOUS must differ from GOOGLE_DRIVE_TOKEN_KEY.");
  const result = await driveFor(db, { tokenKey, previousTokenKey }, logger).reencryptStored({ dryRun: !apply });
  return { mode: apply ? "apply" : "dry-run", ...result };
}

async function main(argv = process.argv.slice(2), env = process.env, { createClient = (uri) => new MongoClient(uri), log = console.log } = {}) {
  const unknown = argv.filter((a) => a !== "--apply" && a !== "--dry-run");
  if (unknown.length) throw new Error(`Unknown argument(s): ${unknown.join(" ")}`);
  const apply = argv.includes("--apply") && !argv.includes("--dry-run");
  if (!env.MONGODB_URI) throw new Error("MONGODB_URI is required.");
  assertJarcDatabaseName(env.MONGODB_DB_NAME);
  const client = createClient(env.MONGODB_URI);
  await client.connect();
  try {
    const result = await run(client.db(env.MONGODB_DB_NAME), env, { apply, logger: { log, error: console.error } });
    log(JSON.stringify(result));
    return result;
  } finally { await client.close(); }
}

if (require.main === module) main().catch((error) => { console.error(`drive-token-reencrypt: ${error.message}`); process.exitCode = 1; });

module.exports = { run, main };
