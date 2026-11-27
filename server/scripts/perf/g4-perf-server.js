// PERFORMANCE HARNESS ONLY (G4 write guard): the app under test. Started by scripts/perf/g4-guard-perf.js (local) or by
// scripts/perf/g4-bench-supervisor.js (staging) — never by npm start/dev, never by the test suite, never against server/.env
// (it is not read). Runs the REAL app of one checkout (--server-dir: any JARC server/ folder, e.g. the baseline authz-on-fh and
// the guard g4-guard-on-fh) in a throwaway benchmark database, with Microsoft Entra sign-in in TEST mode (scripts/perf/
// bench-app.js: an offline key set, no Microsoft contact, no production secret).
//
// Database (scripts/perf/bench-target.js): --local (default: the isolated local test MongoDB, 127.0.0.1:27027 from
// .env.migration-test) or --uri-env <VARIABLE> --db <jarc_bench_...> [--remote-confirm <db>] with the production host and
// database refusals described there.
//
// Instrumentation (no values are recorded): MongoDB command counts by name and failures by codeName / error label (driver
// command monitoring), withTransaction calls, attempts and retries, the D7 write-path registry (board-queue waits, transaction
// retries by route class, guard refusals; checkouts without it report null), the process's cpuUsage and memory. Served on
// /__perf/*: on loopback without a token (local runs); on any other listen address or with a remote database ONLY with
// "Authorization: Bearer <BENCH_CONTROL_TOKEN>" (at least 32 characters, required then, compared in constant time; also on
// loopback with BENCH_REQUIRE_TOKEN=true). A wrong or missing token gets 404.
//
//   node scripts/perf/g4-perf-server.js --server-dir <dir> --db <jarc_perf_...> --port <n> [--conversion true]
//        [--local | --uri-env <VARIABLE> [--remote-confirm <db>]] [--host 127.0.0.1|::] [--variant <name>]
const path = require("path"), crypto = require("crypto");
const { resolveTarget, targetArgs, redact } = require("./bench-target");
const { buildApp, tokenSeedFor } = require("./bench-app");

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : "true"]] : acc), []));
const serverDir = path.resolve(args["server-dir"] || path.join(__dirname, "..", ".."));
const conversion = args.conversion === "true";
const host = String(args.host || "127.0.0.1");
const port = Number(args.port ?? process.env.PORT ?? 0);
const variant = String(args.variant || "");
const tArgs = targetArgs((k) => args[k]);
if (!tArgs.uriEnv) tArgs.local = true; // the original local behaviour
const target = resolveTarget(tArgs);
if (tArgs.local && !/^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//.test(target.uri)) throw new Error("The local test MongoDB (127.0.0.1:27027, .env.migration-test) is required.");
const loopbackListen = ["127.0.0.1", "localhost", "::1"].includes(host);
const CONTROL = process.env.BENCH_CONTROL_TOKEN || "";
const needToken = target.remote || !loopbackListen || process.env.BENCH_REQUIRE_TOKEN === "true"; // (the last: to test the token check locally)
if (needToken && CONTROL.length < 32) throw new Error("BENCH_CONTROL_TOKEN (32+ characters) is required when listening beyond loopback or using a remote database.");
if (conversion && target.remote && process.env.JARC_FEATURE_COLUMN_CONVERSION !== "true") throw new Error("--conversion on a remote database needs JARC_FEATURE_COLUMN_CONVERSION=true in this (staging) environment.");
const tokenOk = (req) => {
  if (!needToken) return true;
  const got = Buffer.from(String(req.headers.authorization || "").replace(/^Bearer\s+/i, ""));
  const want = Buffer.from(CONTROL);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
};

(async () => {
  const express = require(path.join(serverDir, "node_modules/express"));
  const built = await buildApp({ serverDir, uri: target.uri, dbName: target.db, conversion, tokenSeed: tokenSeedFor(target) });
  const { app } = built;

  const outer = express();
  const perf = express.Router();
  perf.use((req, res, next) => (tokenOk(req) ? next() : res.status(404).end()));
  perf.get("/stats", (req, res) => res.json({ pid: process.pid, variant, cpu: process.cpuUsage(), memory: process.memoryUsage(), hr: Number(process.hrtime.bigint() / 1000n), counters: built.state.counters, writes: built.writeMetrics ? built.writeMetrics.snapshot() : null }));
  perf.post("/reset", (req, res) => { built.resetCounters(); res.json({ ok: true }); });
  let session = null;
  perf.get("/session", (req, res) => res.json(session));
  // Staging: ask the supervisor for a fresh process of another (or the same) variant. This process then exits.
  perf.post("/switch", express.json(), (req, res) => {
    const next = String(req.body?.variant || "");
    if (!process.send) return res.status(409).json({ error: "not supervised" });
    if (!/^[a-z0-9-]{1,20}$/.test(next)) return res.status(400).json({ error: "variant" });
    res.status(202).json({ ok: true, from: { pid: process.pid, variant } });
    setTimeout(() => process.send({ switch: next }), 100);
  });
  outer.use("/__perf", perf);
  outer.use((req, res, next) => app(req, res, next));
  const server = await new Promise((resolve, reject) => { const s = outer.listen(port, host, () => resolve(s)); s.once("error", reject); });
  server.keepAliveTimeout = 30000; server.headersTimeout = 31000;
  const own = `http://${loopbackListen ? host : "127.0.0.1"}:${server.address().port}`;
  session = { ...(await built.signInAdmin(own)), url: own, conversion, variant, pid: process.pid, startedAt: new Date().toISOString() };
  process.stdout.write(`READY ${own}\n`);

  const stop = async () => { server.close(); await built.close(); process.exit(0); };
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
  process.on("message", (m) => { if (m === "stop") stop(); });
})().catch((error) => { process.stderr.write(`perf server failed: ${redact(error?.stack || error)}\n`); process.exit(1); });
