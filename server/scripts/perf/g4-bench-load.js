// G4 STAGING BENCHMARK (plan 20 §1): the start command of the `bench-load` service. Builds the g4-guard-perf.js REMOTE-mode
// options from BENCH_* variables, runs it against the bench-app service, prints the Markdown report (g4-perf-report.js) and
// then the raw JSON results to the log as gzip+base64 chunks (lines "G4-RESULT <i>/<n> <chunk>"; reassemble with
// `node scripts/perf/g4-bench-load.js --decode <saved log> > results.json`), and optionally stays up for BENCH_HOLD_MINUTES so
// the file can also be fetched with `railway ssh`. It never connects to a database.
//
// Staging-only variables of bench-load (names only):
//   BENCH_TARGET_URL     https://<bench-app public domain> or http://bench-app.railway.internal:<PORT> (private network)
//   BENCH_CONTROL_TOKEN  (secret) the same value as on bench-app
//   BENCH_VARIANTS       variant names in R1 order, e.g. base,guard,eng-off,eng-on (names only here; dirs live on bench-app)
//   BENCH_RUN_ID  BENCH_REPS  BENCH_CONC  BENCH_SCENARIOS  BENCH_DATASETS  BENCH_DURATION_MS  BENCH_WARMUP_MS  BENCH_QUIET_MS
//   BENCH_VARIANT_GAP_MS  BENCH_REP_GAP_MS  BENCH_H_RECORDS  BENCH_HOLD_MINUTES   (all optional; defaults as in plan 20 §4)
"use strict";
const fs = require("fs"), path = require("path"), os = require("os"), zlib = require("zlib");
const { spawnSync } = require("child_process");

if (process.argv[2] === "--decode") {
  const lines = fs.readFileSync(process.argv[3], "utf8").split(/\r?\n/).map((l) => /G4-RESULT (\d+)\/(\d+) (\S+)/.exec(l)).filter(Boolean);
  const n = Number(lines[0]?.[2] || 0), parts = new Map(lines.map((m) => [Number(m[1]), m[3]]));
  if (!n || parts.size !== n) throw new Error(`incomplete: ${parts.size}/${n} chunks`);
  process.stdout.write(zlib.gunzipSync(Buffer.from([...Array(n).keys()].map((i) => parts.get(i + 1)).join(""), "base64")));
  process.exit(0);
}

const env = process.env;
const need = (name) => { if (!env[name]) throw new Error(`${name} is required.`); return env[name]; };
const run = (env.BENCH_RUN_ID || Date.now().toString(36)).replace(/[^a-z0-9-]/gi, "").slice(0, 20);
const out = path.join(os.tmpdir(), `g4-staging-${run}.json`);
// Plan 20 section 4: 4.1-4.4 and 4.7 at 1/5/10/25/50 writers, 4.6 imports at 1/5/10, 4.8 conversion starts, 4.9 writes during a
// conversion at 1/10/50, and the 4.5 size sweep (a, d, f on every BENCH_DATASETS board) at 1/10/50. g and h run only on eng-on.
const datasets = String(env.BENCH_DATASETS || "").split(",").filter(Boolean);
const DEFAULT_SCENARIOS = ["a", "a0", "b", "c", "d", "e2", "e@1/5/10", "f", "g", "h@1/10/50", ...datasets.flatMap((ds) => [`a:${ds}@1/10/50`, `d:${ds}@1/10/50`, `f:${ds}@1/10/50`])].join(",");
const args = [path.join(__dirname, "g4-guard-perf.js"), "--remote", need("BENCH_TARGET_URL"), "--control-token-env", "BENCH_CONTROL_TOKEN",
  ...need("BENCH_VARIANTS").split(",").filter(Boolean).flatMap((v) => ["--variant", v.trim()]),
  "--reps", env.BENCH_REPS || "3", "--conc", env.BENCH_CONC || "1,5,10,25,50",
  "--scenarios", env.BENCH_SCENARIOS || DEFAULT_SCENARIOS, "--duration", env.BENCH_DURATION_MS || "20000", "--warmup", env.BENCH_WARMUP_MS || "5000",
  "--quiet", env.BENCH_QUIET_MS || "15000", "--variant-gap", env.BENCH_VARIANT_GAP_MS || "120000", "--rep-gap", env.BENCH_REP_GAP_MS || "300000",
  "--h-records", env.BENCH_H_RECORDS || "18248", "--out", out, ...(datasets.length ? ["--datasets", datasets.join(",")] : [])];
need("BENCH_CONTROL_TOKEN");
process.stdout.write(`[bench-load] run ${run}: ${args.slice(1).map((a, i, all) => (all[i - 1] === "--remote" ? "<target>" : a)).join(" ")}\n`);
const r = spawnSync(process.execPath, args, { stdio: "inherit" });
if (fs.existsSync(out)) {
  const rep = spawnSync(process.execPath, [path.join(__dirname, "g4-perf-report.js"), out], { encoding: "utf8" });
  process.stdout.write(`${rep.stdout || ""}${rep.stderr || ""}`);
  const b64 = zlib.gzipSync(fs.readFileSync(out)).toString("base64"), size = 6000, n = Math.ceil(b64.length / size);
  for (let i = 0; i < n; i += 1) process.stdout.write(`G4-RESULT ${i + 1}/${n} ${b64.slice(i * size, (i + 1) * size)}\n`);
  process.stdout.write(`[bench-load] results file: ${out}\n`);
}
const hold = Number(env.BENCH_HOLD_MINUTES || 0);
if (hold > 0) { process.stdout.write(`[bench-load] holding ${hold} min for railway ssh\n`); setTimeout(() => process.exit(r.status || 0), hold * 60000); }
else process.exitCode = r.status || 0;
