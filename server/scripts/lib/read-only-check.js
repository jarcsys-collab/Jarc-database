// Shared guard rails for the READ-ONLY release checks (doc 13-PRODUCTION-READ-ONLY-CHECKS.md):
//   scripts/facet-text-lengths.js, scripts/people-plain-names.js, scripts/blank-semantics-audit.js, scripts/flex-allow-disk-use-check.js
//
// Where they connect:
//   --uri mongodb://127.0.0.1:<port> --db <name>       a loopback MongoDB (tests, rehearsals)
//   --production-read-only --db <name>                 the connection string comes ONLY from the environment variable
//                                                      JARC_READ_ONLY_CHECK_URI, which the coordinator sets at run time; it is
//                                                      never printed, logged or taken on the command line. Anything else is refused
//                                                      before connecting.
// How they read:
//   readPreference secondaryPreferred, one connection (maxPoolSize 1), retryWrites off, appName "jarc-read-only-check";
//   every command is watched (command monitoring): a command outside READ_COMMANDS, or a find / aggregate / count without
//   maxTimeMS, stops the run at once (exit 2) before it reaches the server's answer;
//   every query is timed: an error, or a query that takes longer than its bound, stops the run (exit 2) and prints only the step,
//   the error code and code name (never a message: a message can echo a condition's values);
//   commands run one after another (never in parallel), with a pause between boards (--pause-ms, default 250 in production).
// What they print: counts and lengths, board public IDs / internal board IDs, column keys and types. Never a cell value, a name,
// an email, a person's ID or the connection string.
"use strict";

const ENV_URI = "JARC_READ_ONLY_CHECK_URI";
// Optional user:password@ (the local test instance), then ONE loopback host (a "127.0.0.1@other.host" form has other.host as host).
const LOOPBACK = /^mongodb:\/\/([^@/?#]+@)?(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/?(\?.*)?$/;
// The only commands these checks send (reads, cursor upkeep, the driver's handshake / auth / session cleanup).
const READ_COMMANDS = Object.freeze(["find", "aggregate", "count", "getMore", "killCursors", "endSessions", "hello", "isMaster", "ismaster", "ping", "buildInfo", "saslStart", "saslContinue", "authenticate"]);
const BOUNDED = new Set(["find", "aggregate", "count"]);
const SLACK_MS = 1500; // a query is over its bound when it takes longer than maxTimeMS plus this (network, driver)

class CheckAborted extends Error {
  constructor(step, detail = {}) { super(`aborted at ${step}`); this.step = step; this.detail = detail; }
}

const argOf = (argv, name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };

// argv, env → { uri, dbName, production, pauseMs } or throws (before any connection).
function target(argv, env = process.env) {
  const production = argv.includes("--production-read-only");
  const dbName = argOf(argv, "--db"), given = argOf(argv, "--uri"), pause = argOf(argv, "--pause-ms");
  if (!dbName || !/^[A-Za-z0-9_-]{1,64}$/.test(dbName)) throw new Error("Usage: --db <name> with --uri mongodb://127.0.0.1:<port>, or --production-read-only with JARC_READ_ONLY_CHECK_URI set.");
  const pauseMs = pause === undefined ? (production ? 250 : 0) : Number(pause);
  if (!Number.isInteger(pauseMs) || pauseMs < 0 || pauseMs > 60000) throw new Error("--pause-ms must be a whole number of milliseconds (0 to 60000).");
  if (production) {
    if (given !== undefined) throw new Error("Refused: with --production-read-only the connection string is taken only from JARC_READ_ONLY_CHECK_URI, never from --uri.");
    const uri = env[ENV_URI];
    if (typeof uri !== "string" || !/^mongodb(\+srv)?:\/\//.test(uri)) throw new Error("Refused: --production-read-only needs JARC_READ_ONLY_CHECK_URI (set by the coordinator at run time).");
    return { uri, dbName, production: true, pauseMs };
  }
  if (!given || !LOOPBACK.test(given)) throw new Error("Refused: this script only connects to a loopback MongoDB (or --production-read-only with JARC_READ_ONLY_CHECK_URI set).");
  return { uri: given, dbName, production: false, pauseMs };
}

// A connected client whose every command is checked against READ_COMMANDS and maxTimeMS. onViolation (tests) is told first.
// clientOptions: tighter timeouts for a check that needs them (check 6: 5 s); the read-only settings can't be overridden.
async function connect({ uri }, { MongoClient = require("mongodb").MongoClient, onViolation = null, exit = (code) => process.exit(code), clientOptions = {} } = {}) {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000, ...clientOptions, readPreference: "secondaryPreferred", maxPoolSize: 1, retryWrites: false, retryReads: false, appName: "jarc-read-only-check", monitorCommands: true });
  const seen = [];
  client.on("commandStarted", (event) => {
    const name = event.commandName, cmd = event.command || {};
    seen.push(name);
    let problem = null;
    if (!READ_COMMANDS.includes(name)) problem = `command ${name} is not a read`;
    else if (BOUNDED.has(name) && !(Number.isInteger(cmd.maxTimeMS) && cmd.maxTimeMS > 0)) problem = `${name} without maxTimeMS`;
    else if (name === "aggregate" && (cmd.pipeline || []).some((s) => s && (s.$out || s.$merge))) problem = "aggregate that writes";
    if (problem) {
      onViolation?.(problem);
      console.error(JSON.stringify({ aborted: true, reason: "not read-only", problem }));
      exit(2); // never let the command's answer be used, and stop at once
    }
  });
  await client.connect();
  return { client, seen };
}

// Runs one bounded query. An error or a run longer than its bound stops the check (CheckAborted, code / codeName only).
async function bounded(step, maxTimeMS, run) {
  const started = Date.now();
  let value;
  try { value = await run(maxTimeMS); }
  catch (error) { throw new CheckAborted(step, { code: error?.code ?? null, codeName: error?.codeName ?? null, ms: Date.now() - started }); }
  const ms = Date.now() - started;
  if (ms > maxTimeMS + SLACK_MS) throw new CheckAborted(step, { reason: "over its bound", ms, boundMs: maxTimeMS });
  return value;
}

const pause = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

// The common main: target → connect → work(db, ctx) → print its summary (JSON). An abort prints where and why, exit code 2.
// Errors from target() are this file's own messages; anything later is printed as a code only (a driver message can name the host).
async function runCheck(argv, work, { env = process.env, MongoClient, clientOptions } = {}) {
  let where;
  try { where = target(argv, env); } catch (error) { console.error(error.message); process.exitCode = 1; return null; }
  let client;
  try { ({ client } = await connect(where, { ...(MongoClient ? { MongoClient } : {}), ...(clientOptions ? { clientOptions } : {}) })); }
  catch (error) { console.error(JSON.stringify({ aborted: true, step: "connect", name: error?.name ?? "Error", code: error?.code ?? null })); process.exitCode = 2; return null; }
  try {
    const out = await work(client.db(where.dbName), { pauseMs: where.pauseMs, production: where.production });
    console.log(JSON.stringify(out, null, 2));
    return out;
  } catch (error) {
    if (error instanceof CheckAborted) { console.error(JSON.stringify({ aborted: true, step: error.step, ...error.detail })); process.exitCode = 2; return null; }
    console.error(JSON.stringify({ aborted: true, code: error?.code ?? null, codeName: error?.codeName ?? null, name: error?.name ?? "Error" }));
    process.exitCode = 2; return null;
  } finally { await client.close().catch(() => {}); }
}

module.exports = { ENV_URI, LOOPBACK, READ_COMMANDS, CheckAborted, target, connect, bounded, pause, runCheck, argOf };
