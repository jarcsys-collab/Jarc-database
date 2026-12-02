// G4 benchmark harness: WHICH MongoDB a benchmark process may use. Shared by g4-perf-server.js, g4-bench-supervisor.js and
// g4-bench-seed.js. Never reads server/.env. The connection string is never printed (errors redact it).
//
// Two ways to name the database, exactly one of them:
//   --local                  the isolated local test instance: JARC_MIGRATION_TEST_MONGODB_URI from .env.migration-test at
//                            the repository root (git-ignored), loopback hosts only.
//   --uri-env <VARIABLE>     the connection string is read from that environment variable (never from a file or the command
//                            line). MONGODB_URI and FABRIC_MONGODB_URI (the app's production variable names) are refused.
// plus, always:
//   --db <name>              the database (variants add "_<variant>"). Must look like jarc_perf_* or jarc_bench_*, at most
//                            38 bytes with the variant suffix (Atlas limit). The production database name jarc_database (and
//                            any name listed in BENCH_PROD_DB_NAMES) is refused whatever the host.
//   --remote-confirm <name>  required, and equal to --db, for any host other than 127.0.0.1 / localhost (the same rule as
//                            scripts/conversion-collections.js).
// For a host other than loopback, also (fail closed):
//   BENCH_PROD_HOST_FRAGMENTS  comma-separated, lower-case fragments of the PRODUCTION MongoDB host name(s) (for example the
//                              first label of the production cluster's SRV host). Required and non-empty; any URI host that
//                              contains one of them is refused. Supplied by the owner as a Railway variable on the staging
//                              project (or a shell variable for a manual run); never committed. Real hosts are not in the code.
//   BENCH_ATLAS_HOST           the staging cluster's exact host (the SRV host of the staging Flex cluster). Required; every URI
//                              host must equal it.
"use strict";
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..", "..", ".."); // repository (or build folder) root: .env.migration-test lives here
const PROD_DB_NAMES = ["jarc_database"];
const REFUSED_URI_ENVS = ["MONGODB_URI", "FABRIC_MONGODB_URI"];
const DB_NAME = /^jarc_(perf|bench)_[a-z0-9_]{2,40}$/;
const MAX_DB_BYTES = 38;

const redact = (s) => String(s?.message || s).replace(/mongodb(\+srv)?:\/\/\S+/g, "<uri>");
const list = (v) => String(v || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);

function hostsOf(uri) {
  try {
    const hosts = uri.replace(/^mongodb(\+srv)?:\/\//, "").split("@").pop().split(/[/?]/)[0].split(",").map((h) => h.replace(/^\[|\](:\d+)?$/g, "").split(":")[0].toLowerCase()).filter(Boolean);
    if (!hosts.length || !/^mongodb(\+srv)?:\/\//.test(uri)) throw new Error("bad");
    return hosts;
  } catch { throw new Error("The connection string can't be read."); }
}
const isLoopback = (h) => h === "127.0.0.1" || h === "localhost" || h === "::1";

// The database name rule (also used for the per-variant names). Throws on a refused name.
function checkDbName(db, env = process.env) {
  const name = String(db || "");
  const refused = new Set([...PROD_DB_NAMES, ...list(env.BENCH_PROD_DB_NAMES)]);
  if (refused.has(name.toLowerCase())) throw new Error(`Refusing database "${name}": it is a production database name. Use a separate staging name (jarc_bench_<run>).`);
  if (!DB_NAME.test(name)) throw new Error(`--db must be a throwaway benchmark database: jarc_perf_<x> or jarc_bench_<x> (lower-case letters, digits, _), not "${name}".`);
  if (Buffer.byteLength(name) > MAX_DB_BYTES) throw new Error(`--db "${name}" is longer than ${MAX_DB_BYTES} bytes (with the variant suffix).`);
  return name;
}

// args: { local, uriEnv, db, remoteConfirm }. Returns { uri, db, hosts, remote }. Throws (nothing connected) when refused.
function resolveTarget(args, env = process.env, { rootDir = ROOT } = {}) {
  if (Boolean(args.local) === Boolean(args.uriEnv)) throw new Error("Choose exactly one of --local or --uri-env <VARIABLE>.");
  const db = checkDbName(args.db, env);
  let uri;
  if (args.local) {
    const file = path.join(rootDir, ".env.migration-test");
    if (!fs.existsSync(file)) throw new Error("No .env.migration-test at the repository root (the local test MongoDB).");
    uri = (/^\s*JARC_MIGRATION_TEST_MONGODB_URI\s*=\s*(\S+)/m.exec(fs.readFileSync(file, "utf8")) || [])[1];
  } else {
    if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(args.uriEnv)) throw new Error("--uri-env takes an environment variable NAME.");
    if (REFUSED_URI_ENVS.includes(args.uriEnv)) throw new Error(`Refusing --uri-env ${args.uriEnv}: that is the application's production variable name. Use BENCH_MONGODB_URI.`);
    uri = env[args.uriEnv];
    for (const name of REFUSED_URI_ENVS) if (uri && env[name] && env[name] === uri) throw new Error(`Refusing: ${args.uriEnv} holds the same connection string as ${name}.`);
  }
  if (!uri) throw new Error("No connection string found.");
  const hosts = hostsOf(uri);
  const remote = !hosts.every(isLoopback);
  if (args.local && remote) throw new Error("--local must point at this machine.");
  if (remote) {
    if (args.remoteConfirm !== db) throw new Error(`This is not a local database. Repeat the database name with --remote-confirm ${db} to continue.`);
    const fragments = list(env.BENCH_PROD_HOST_FRAGMENTS);
    if (!fragments.length) throw new Error("BENCH_PROD_HOST_FRAGMENTS is not set: give the production MongoDB host fragment(s) so they can be refused. Nothing was connected.");
    const hit = hosts.find((h) => fragments.some((f) => h.includes(f)));
    if (hit) throw new Error("Refusing: the connection string's host matches a production host fragment (BENCH_PROD_HOST_FRAGMENTS). Nothing was connected.");
    const expected = String(env.BENCH_ATLAS_HOST || "").trim().toLowerCase();
    if (!expected) throw new Error("BENCH_ATLAS_HOST is not set: give the staging cluster's host. Nothing was connected.");
    if (fragments.some((f) => expected.includes(f))) throw new Error("Refusing: BENCH_ATLAS_HOST matches a production host fragment.");
    if (!hosts.every((h) => h === expected)) throw new Error("Refusing: the connection string's host is not BENCH_ATLAS_HOST. Nothing was connected.");
    if (!/^mongodb\+srv:\/\//.test(uri) && !/[?&](tls|ssl)=true/i.test(uri)) throw new Error("Refusing: a remote connection must use TLS (mongodb+srv:// or tls=true).");
  }
  return { uri, db, hosts, remote };
}

// --local / --uri-env / --db / --remote-confirm from an argv-style object (the harness's own parser) or array.
function targetArgs(get) {
  return { local: get("local") === "true" || get("local") === true, uriEnv: get("uri-env") || null, db: get("db") || null, remoteConfirm: get("remote-confirm") || null };
}

// Per-variant database: <db>_<variant name, letters/digits only, lower-case>, checked again.
const variantDb = (db, variant, env = process.env) => checkDbName(`${db}_${String(variant).replace(/[^a-z0-9]/gi, "").toLowerCase()}`, env);

// Size-board name of a dataset size (shared by the seeder and the load generator): 2000 → S2k, 18248 → S18k, 300 → S300.
const datasetName = (n) => (n >= 1000 ? `S${Math.round(n / 1000)}k` : `S${n}`);

module.exports = { datasetName, resolveTarget, checkDbName, variantDb, targetArgs, hostsOf, redact, ROOT, PROD_DB_NAMES, MAX_DB_BYTES };

// node scripts/perf/bench-target.js --self-test : the refusal rules, without connecting anywhere (fake connection strings).
if (require.main === module && process.argv[2] === "--self-test") {
  const assert = require("assert");
  const remote = "mongodb+srv://u:p@bench-x.abcde.mongodb.net/?retryWrites=true";
  const prodLike = "mongodb+srv://u:p@prodcluster.zzzzz.mongodb.net/";
  const ok = { BENCH_PROD_HOST_FRAGMENTS: "prodcluster.zzzzz", BENCH_ATLAS_HOST: "bench-x.abcde.mongodb.net" };
  const t = (args, env) => resolveTarget({ local: false, remoteConfirm: null, ...args }, env);
  const refused = (fn, re) => assert.throws(fn, re);
  refused(() => t({ uriEnv: "BENCH_URI", db: "jarc_database" }, { BENCH_URI: remote, ...ok }), /production database name/);
  refused(() => t({ uriEnv: "BENCH_URI", db: "jarc_bench_r1" }, { BENCH_URI: remote, ...ok, BENCH_PROD_DB_NAMES: "jarc_bench_r1" }), /production database name/);
  refused(() => t({ uriEnv: "BENCH_URI", db: "jarc_stuff" }, { BENCH_URI: remote, ...ok }), /throwaway benchmark database/);
  refused(() => t({ uriEnv: "MONGODB_URI", db: "jarc_bench_r1", remoteConfirm: "jarc_bench_r1" }, { MONGODB_URI: remote, ...ok }), /production variable name/);
  refused(() => t({ uriEnv: "BENCH_URI", db: "jarc_bench_r1", remoteConfirm: "jarc_bench_r1" }, { BENCH_URI: remote, MONGODB_URI: remote, ...ok }), /same connection string/);
  refused(() => t({ uriEnv: "BENCH_URI", db: "jarc_bench_r1" }, { BENCH_URI: remote, ...ok }), /--remote-confirm jarc_bench_r1/);
  refused(() => t({ uriEnv: "BENCH_URI", db: "jarc_bench_r1", remoteConfirm: "jarc_bench_r1" }, { BENCH_URI: remote, BENCH_ATLAS_HOST: ok.BENCH_ATLAS_HOST }), /BENCH_PROD_HOST_FRAGMENTS is not set/);
  refused(() => t({ uriEnv: "BENCH_URI", db: "jarc_bench_r1", remoteConfirm: "jarc_bench_r1" }, { BENCH_URI: prodLike, ...ok, BENCH_ATLAS_HOST: "prodcluster.zzzzz.mongodb.net" }), /production host fragment/);
  refused(() => t({ uriEnv: "BENCH_URI", db: "jarc_bench_r1", remoteConfirm: "jarc_bench_r1" }, { BENCH_URI: "mongodb+srv://u:p@other.abcde.mongodb.net/", ...ok }), /not BENCH_ATLAS_HOST/);
  refused(() => t({ uriEnv: "BENCH_URI", db: "jarc_bench_r1", remoteConfirm: "jarc_bench_r1" }, { BENCH_URI: remote, BENCH_PROD_HOST_FRAGMENTS: "prodcluster" }), /BENCH_ATLAS_HOST is not set/);
  refused(() => t({ uriEnv: "BENCH_URI", db: "jarc_bench_r1", remoteConfirm: "jarc_bench_r1" }, { BENCH_URI: "mongodb://u:p@bench-x.abcde.mongodb.net:27017/", ...ok }), /TLS/);
  refused(() => t({ uriEnv: "BENCH_URI", local: true, db: "jarc_bench_r1" }, { BENCH_URI: remote }), /exactly one/);
  refused(() => checkDbName("jarc_bench_this_name_is_far_too_long_for_atlas"), /longer than 38/);
  const good = t({ uriEnv: "BENCH_URI", db: "jarc_bench_r1", remoteConfirm: "jarc_bench_r1" }, { BENCH_URI: remote, ...ok });
  assert.deepStrictEqual([good.db, good.remote, good.hosts], ["jarc_bench_r1", true, ["bench-x.abcde.mongodb.net"]]);
  const loop = t({ uriEnv: "BENCH_URI", db: "jarc_bench_r1" }, { BENCH_URI: "mongodb://u:p@127.0.0.1:27027/?authSource=admin" });
  assert.strictEqual(loop.remote, false); // loopback: no --remote-confirm, no host lists needed
  assert.strictEqual(variantDb("jarc_bench_r1", "eng-on", {}), "jarc_bench_r1_engon");
  refused(() => variantDb("jarc_bench_r1", "x", { BENCH_PROD_DB_NAMES: "jarc_bench_r1_x" }), /production database name/);
  process.stdout.write("bench-target self-test: all refusal rules hold\n");
}
