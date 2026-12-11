#!/usr/bin/env node
// API token key rotation: how many LIVE tokens (not revoked, not expired) have their digest stored under which key. READ-ONLY:
// one find() with a projection, nothing is written, no token, digest or key is printed (counts only).
//
//   node scripts/api-token-key-status.js
//
// Reads ONLY these from the environment (it never opens a .env file; the operator provides them for this one run):
//   MONGODB_URI, MONGODB_DB_NAME            the JARC database (must be the JARC database name)
//   JARC_API_TOKEN_KEY                      the current key
//   JARC_API_TOKEN_KEY_PREVIOUS             optional: the key being retired
//
// A token's digest can't be tested without its secret, so the count uses digestKeyId (auth/api-token.js keyIdOf), stored on
// create and on re-hash by this code. Groups: current, previous, legacy (no digestKeyId: issued before this code and not used
// since; stored under whichever key was current when it was issued, normally the previous one during a rotation) and other.
//
// Rollback (services/api-token-service.js verify): code without key rotation (a03345c) accepts only JARC_API_TOKEN_KEY. With
// it = NEW key, "previous" and "legacy" tokens fail; with it = OLD key, "current" tokens fail (and tokens issued after the
// rotation). JARC_API_TOKEN_KEY_PREVIOUS can be removed once "previous" and "legacy" are 0 (or those tokens are re-issued).
"use strict";
const { MongoClient } = require("mongodb");
const { keyIdOf } = require("../src/auth/api-token");
const { assertJarcDatabaseName } = require("../src/config");

function keyFromEnv(env, name, { required = false } = {}) {
  if (!env[name]) { if (required) throw new Error(`${name} is required.`); return null; }
  const key = Buffer.from(env[name], "base64");
  if (key.length !== 32) throw new Error(`${name} must be 32 random bytes, base64-encoded.`);
  return key;
}

// docs: [{ digestKeyId?, product?, revokedAt, expiresAt }] → counts by product and key group (live tokens only).
function summarize(docs, { currentId, previousId = null, now = new Date() }) {
  const empty = () => ({ current: 0, previous: 0, legacy: 0, other: 0, total: 0 });
  const out = { board: empty(), fabric: empty() };
  for (const doc of docs) {
    if (doc.revokedAt || !(doc.expiresAt > now)) continue;
    const group = !doc.digestKeyId ? "legacy" : doc.digestKeyId === currentId ? "current" : previousId && doc.digestKeyId === previousId ? "previous" : "other";
    const product = doc.product === "fabric" ? out.fabric : out.board;
    product[group] += 1; product.total += 1;
  }
  return out;
}

async function main(env = process.env, { createClient = (uri) => new MongoClient(uri, { readPreference: "secondaryPreferred" }), log = console.log } = {}) {
  if (!env.MONGODB_URI) throw new Error("MONGODB_URI is required.");
  assertJarcDatabaseName(env.MONGODB_DB_NAME);
  const current = keyFromEnv(env, "JARC_API_TOKEN_KEY", { required: true });
  const previous = keyFromEnv(env, "JARC_API_TOKEN_KEY_PREVIOUS");
  if (previous && previous.equals(current)) throw new Error("JARC_API_TOKEN_KEY_PREVIOUS must differ from JARC_API_TOKEN_KEY.");
  const client = createClient(env.MONGODB_URI);
  await client.connect();
  try {
    const now = new Date();
    const docs = await client.db(env.MONGODB_DB_NAME).collection("apiTokens")
      .find({ revokedAt: null, expiresAt: { $gt: now } }, { projection: { _id: 0, digestKeyId: 1, product: 1, revokedAt: 1, expiresAt: 1 } }).toArray();
    const counts = summarize(docs, { currentId: keyIdOf(current), previousId: previous ? keyIdOf(previous) : null, now });
    log(JSON.stringify({ liveTokens: counts, previousKeyConfigured: Boolean(previous) }, null, 2));
    return counts;
  } finally { await client.close(); }
}

if (require.main === module) main().catch((error) => { console.error(`api-token-key-status: ${error.message}`); process.exitCode = 1; });

module.exports = { summarize, main };
