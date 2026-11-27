// G4 STAGING BENCHMARK (plan 20 §1): the start command of the `bench-app` service. Runs exactly ONE app-under-test process at
// a time (scripts/perf/g4-perf-server.js, the real app of that variant's server/ folder) on PORT, and replaces it with a fresh
// process of the requested variant when the load generator asks (POST /__perf/switch, BENCH_CONTROL_TOKEN required). There is
// no proxy: the child owns PORT, so every variant is measured on the same path. A child that dies is restarted (same variant).
//
//   node scripts/perf/g4-bench-supervisor.js --variant base=<server dir> --variant guard=<server dir> [...]
//        --uri-env BENCH_MONGODB_URI --db <jarc_bench_<run>> --remote-confirm <same> [--host ::] [--start <variant>]
//   (or the same from the environment: BENCH_VARIANTS="base=/bench/variants/base/server,guard=/bench/variants/guard/server",
//    BENCH_DB, BENCH_DB_CONFIRM (= BENCH_DB, the --remote-confirm), BENCH_START_VARIANT; the URI variable is always
//    BENCH_MONGODB_URI then; paths as laid out by Dockerfile.bench)
//
// Every variant uses its own database <db>_<variant> (checked by bench-target.js before anything starts: never jarc_database,
// never a host matching BENCH_PROD_HOST_FRAGMENTS, only BENCH_ATLAS_HOST, --remote-confirm for non-loopback hosts).
// A variant named eng-on (or engine) runs with the conversion engine on, which a remote database allows only when
// JARC_FEATURE_COLUMN_CONVERSION=true exists in this environment (the staging project only).
//
// Staging-only variables of bench-app (names only; values generated at C3, destroyed at teardown):
//   BENCH_MONGODB_URI (secret)  BENCH_CONTROL_TOKEN (secret)  BENCH_ATLAS_HOST  BENCH_PROD_HOST_FRAGMENTS  BENCH_DB
//   BENCH_VARIANTS  BENCH_START_VARIANT  PORT (Railway sets it)  NODE_ENV=test  JARC_FEATURE_COLUMN_CONVERSION=true (eng-on only)
// Never set on the staging project: MONGODB_URI, MONGODB_DB_NAME, AUTH_MODE, ENTRA_*, JARC_API_TOKEN_KEY, JARC_*_OIDS,
// SESSION_*, FABRIC_*, GOOGLE_*, MONDAY_* (the app is built in-process with TEST-mode Entra and never reads them).
"use strict";
const path = require("path");
const { spawn } = require("child_process");
const { resolveTarget, variantDb, redact } = require("./bench-target");

const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt; };
const variantSpecs = argv.flatMap((a, i) => (a === "--variant" ? [argv[i + 1]] : [])).concat(argv.includes("--variant") ? [] : String(process.env.BENCH_VARIANTS || "").split(",").filter(Boolean));
const variants = new Map(variantSpecs.map((v) => { const [name, dir] = v.split("="); return [name, path.resolve(dir)]; }));
if (!variants.size) throw new Error("--variant name=<server dir> (or BENCH_VARIANTS) is required.");
for (const name of variants.keys()) if (!/^[a-z0-9-]{1,20}$/.test(name)) throw new Error(`variant name "${name}": lower-case letters, digits, "-".`);
const uriEnv = opt("uri-env", process.env.BENCH_VARIANTS && !argv.includes("--uri-env") ? "BENCH_MONGODB_URI" : null);
const db = opt("db", process.env.BENCH_DB);
const remoteConfirm = opt("remote-confirm", process.env.BENCH_DB_CONFIRM || null);
const local = argv.includes("--local");
const host = opt("host", "::");
const port = Number(opt("port", process.env.PORT || 8080));
const conversionOf = (name) => name === "eng-on" || name === "engine";

// Check every variant's database BEFORE starting anything (throws: nothing is connected).
const base = { local, uriEnv, db, remoteConfirm };
resolveTarget(base);
const dbs = new Map([...variants.keys()].map((name) => [name, variantDb(db, name)]));
for (const name of variants.keys()) {
  const t = resolveTarget({ ...base, db: dbs.get(name), remoteConfirm: remoteConfirm ? dbs.get(name) : null });
  if (conversionOf(name) && t.remote && process.env.JARC_FEATURE_COLUMN_CONVERSION !== "true") throw new Error(`Variant ${name} needs JARC_FEATURE_COLUMN_CONVERSION=true in this environment.`);
}

let current = null, wanted = opt("start", process.env.BENCH_START_VARIANT || [...variants.keys()][0]), stopping = false, restarts = 0;
function start(name) {
  if (!variants.has(name)) { process.stderr.write(`unknown variant ${name}; keeping none running\n`); return; }
  const childArgs = [path.join(__dirname, "g4-perf-server.js"), "--server-dir", variants.get(name), "--db", dbs.get(name), "--port", String(port), "--host", host, "--variant", name,
    ...(local ? ["--local"] : ["--uri-env", uriEnv]), ...(remoteConfirm ? ["--remote-confirm", dbs.get(name)] : []), ...(conversionOf(name) ? ["--conversion", "true"] : [])];
  const child = spawn(process.execPath, childArgs, { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  current = { name, child, startedAt: Date.now() };
  child.stdout.on("data", (d) => process.stdout.write(`[${name}] ${redact(String(d))}`));
  child.stderr.on("data", (d) => process.stderr.write(`[${name}] ${redact(String(d))}`));
  child.on("message", (m) => { if (m && typeof m.switch === "string") { wanted = m.switch; child.send("stop"); setTimeout(() => { try { child.kill(); } catch {} }, 8000).unref(); } });
  child.on("exit", (code) => {
    process.stdout.write(`[supervisor] ${name} exited ${code}\n`);
    current = null;
    if (stopping) return;
    const crashed = wanted === name && code !== 0;
    if (crashed) { restarts += 1; if (restarts > 5) { process.stderr.write("[supervisor] too many crashes; stopping\n"); process.exit(1); } }
    else restarts = 0;
    setTimeout(() => start(wanted), crashed ? 3000 : 500); // the port is free again by then
  });
  process.stdout.write(`[supervisor] starting ${name} (pid ${child.pid})\n`);
}
const shutdown = () => { stopping = true; if (current) { current.child.send("stop"); setTimeout(() => process.exit(0), 8000).unref(); current.child.once("exit", () => process.exit(0)); } else process.exit(0); };
process.on("SIGTERM", shutdown); process.on("SIGINT", shutdown);
start(wanted);
