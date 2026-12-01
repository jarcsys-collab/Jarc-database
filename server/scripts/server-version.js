#!/usr/bin/env node
// READ-ONLY check 6 of doc 13-PRODUCTION-READ-ONLY-CHECKS.md (PENDING OWNER APPROVAL; not run against production): the MongoDB
// server's version, nothing else (Quick counts use $toHashedIndexKey; doc 11 "MongoDB version"). It reads no data: one
// `buildInfo` admin command. Output: { version } only. Guard rails: scripts/lib/read-only-check.js (loopback only, or
// --production-read-only with JARC_READ_ONLY_CHECK_URI; every command watched; the connection string is never printed).
//
//   node scripts/server-version.js --uri mongodb://127.0.0.1:27017 --db <name>
//   node scripts/server-version.js --production-read-only --db <name>          (only after the owner approves check 6)
//
// Bounds: server selection and connecting within 5 s each (serverSelectionTimeoutMS / connectTimeoutMS), the command within 5 s
// (socketTimeoutMS, and the run stops at 5 s whatever happens).
"use strict";

const { runCheck, CheckAborted } = require("./lib/read-only-check");

const TIMEOUT_MS = 5000;
const CLIENT_OPTIONS = Object.freeze({ serverSelectionTimeoutMS: TIMEOUT_MS, connectTimeoutMS: TIMEOUT_MS, socketTimeoutMS: TIMEOUT_MS });

// db → { version } (a string like "8.0.12"; nothing else from buildInfo is kept).
async function serverVersion(db, { timeoutMs = TIMEOUT_MS } = {}) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new CheckAborted("buildInfo", { reason: "over its bound", boundMs: timeoutMs })), timeoutMs); });
  try {
    const info = await Promise.race([db.admin().command({ buildInfo: 1 }), late]);
    const version = typeof info?.version === "string" && /^\d+\.\d+(\.\d+)?/.test(info.version) ? info.version.match(/^\d+\.\d+(\.\d+)?/)[0] : null;
    if (!version) throw new CheckAborted("buildInfo", { reason: "no version in the answer" });
    return { version };
  } catch (error) {
    if (error instanceof CheckAborted) throw error;
    throw new CheckAborted("buildInfo", { code: error?.code ?? null, codeName: error?.codeName ?? null });
  } finally { clearTimeout(timer); }
}

async function main(argv) { return runCheck(argv, (db) => serverVersion(db), { clientOptions: CLIENT_OPTIONS }); }

if (require.main === module) main(process.argv.slice(2));

module.exports = { serverVersion, CLIENT_OPTIONS, TIMEOUT_MS, main };
