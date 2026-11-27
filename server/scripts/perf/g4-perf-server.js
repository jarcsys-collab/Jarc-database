// LOCAL PERFORMANCE HARNESS ONLY (G4 write guard). Child process started by scripts/perf/g4-guard-perf.js — never by npm
// start/dev, never by the test suite, never against server/.env (it is not read). Runs the REAL app of one checkout
// (--server-dir: any JARC server/ folder, e.g. the baseline authz-on-fh and the guard g4-guard-on-fh) against the isolated
// local test MongoDB (127.0.0.1:27027 from .env.migration-test, loopback enforced) in a throwaway database, with Microsoft
// Entra sign-in in TEST mode (an offline key set from that checkout's tests/support/entra-tokens.js; no Microsoft contact).
//
// Instrumentation (no values are recorded): MongoDB command counts by name and failures by codeName / error label (driver
// command monitoring), withTransaction calls, attempts and retries (the connection's withTransaction is wrapped), the
// process's cpuUsage and memory. Served on /__perf/* (loopback only).
//
//   node scripts/perf/g4-perf-server.js --server-dir <dir> --db <jarc_perf_...> --port <n> [--conversion true]
const fs = require("fs"), path = require("path");

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : "true"]] : acc), []));
const serverDir = path.resolve(args["server-dir"] || path.join(__dirname, "..", ".."));
const dbName = String(args.db || "");
if (!/^jarc_perf_[a-z0-9_]{4,60}$/.test(dbName)) throw new Error("--db must be a throwaway jarc_perf_* database.");
const port = Number(args.port || 0);
const conversion = args.conversion === "true";

// The local test instance only (never server/.env): the URI from .env.migration-test next to this checkout.
const ENV_FILE = path.resolve(__dirname, "..", "..", "..", ".env.migration-test");
const uri = (/^\s*JARC_MIGRATION_TEST_MONGODB_URI\s*=\s*(\S+)/m.exec(fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, "utf8") : "") || [])[1];
if (!uri || !/^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//.test(uri)) throw new Error("The local test MongoDB (127.0.0.1:27027, .env.migration-test) is required.");

const need = (rel) => require(path.join(serverDir, rel));
const { MongoClient } = need("node_modules/mongodb");
const express = need("node_modules/express");
const { createApp } = need("src/app");
const { MongoConnection, CLIENT_OPTIONS } = need("src/db/connection");
const { ensureDatabase } = need("src/db/bootstrap");
const { createDataLayer } = need("src/data-layer");
const { MemoryFileStore } = need("src/files/file-store");
const { createEntraVerifier } = need("src/auth/entra-token");
const { createTokenIssuer } = need("tests/support/entra-tokens");
const { SessionClient } = need("tests/helpers");

const stats = () => ({ commands: {}, failures: {}, labels: {}, tx: { calls: 0, attempts: 0, retries: 0, failed: 0, maxAttempts: 0 } });
let counters = stats();
const quiet = { log() {}, warn() {}, error() {} };

(async () => {
  const client = new MongoClient(uri, { ...CLIENT_OPTIONS, appName: "jarc-perf-harness", monitorCommands: true });
  client.on("commandStarted", (e) => { counters.commands[e.commandName] = (counters.commands[e.commandName] || 0) + 1; });
  client.on("commandFailed", (e) => {
    const f = e.failure || {};
    const code = String(f.codeName || f.code || f.name || "error");
    counters.failures[code] = (counters.failures[code] || 0) + 1;
    for (const l of f.errorLabels || (f.errorLabelSet ? [...f.errorLabelSet] : [])) counters.labels[l] = (counters.labels[l] || 0) + 1;
  });
  await client.connect();
  const scoped = { connect: async () => {}, close: async () => {}, db: () => client.db(dbName), startSession: (...a) => client.startSession(...a), on() {} };
  const connection = new MongoConnection({ uri: "mongodb://127.0.0.1:27027", dbName: "jarc_database", createClient: () => scoped, logger: quiet, monitor: null });
  await connection.connect();
  if (connection.db.databaseName !== dbName) throw new Error("scoped database mismatch");
  // withTransaction: calls, callback attempts (attempts > calls = retries after TransientTransactionError / commit retries).
  const original = connection.withTransaction.bind(connection);
  connection.withTransaction = async (fn, opts) => {
    counters.tx.calls += 1;
    let attempts = 0;
    try {
      return await original(async (session) => { attempts += 1; counters.tx.attempts += 1; if (attempts > 1) counters.tx.retries += 1; return fn(session); }, opts);
    } catch (error) { counters.tx.failed += 1; throw error; } finally { counters.tx.maxAttempts = Math.max(counters.tx.maxAttempts, attempts); }
  };
  await ensureDatabase(connection.db);
  const issuer = await createTokenIssuer();
  const dataLayer = createDataLayer({ connection, logger: quiet, fileStore: new MemoryFileStore(), environment: "test", columnConversion: () => conversion });
  // The API-token key must be the same in every server process of one run (a fresh process per repetition), or the token
  // issued at seeding stops working after the first repetition. Derived from the throwaway database name; local only.
  const KEY = require("crypto").createHash("sha256").update(`jarc-perf-token-key:${dbName}`).digest();
  const app = createApp({ dataLayer, auth: { mode: "entra", entra: issuer.config, verify: createEntraVerifier({ ...issuer.config, keySet: issuer.keySet }) }, environment: "test", enableDevStateApi: false, logger: quiet, apiTokens: { key: KEY, issuePerHour: 100000, maxActive: 100000, perMinute: 1000000 } });
  const conversions = dataLayer.services.conversions || null;
  if (conversions && conversion) {
    const { ensureConversionCollections } = need("src/conversion/collections");
    await ensureConversionCollections(connection.db);
    conversions.switch = () => true;
    // Production pacing (opsPerSecond 150, pauses) and the real batch size; a short grace (test-only flag) so the run is short.
    conversions.engine.options = { ...conversions.engine.options, allowShortGrace: true, graceMs: 300 };
    conversions.ready = null;
    conversions.startWorker({ intervalMs: 1000 });
  }
  dataLayer.services.importJobs?.startWorker?.();

  const outer = express();
  outer.get("/__perf/stats", (req, res) => res.json({ pid: process.pid, cpu: process.cpuUsage(), memory: process.memoryUsage(), hr: Number(process.hrtime.bigint() / 1000n), counters }));
  outer.post("/__perf/reset", (req, res) => { counters = stats(); res.json({ ok: true }); });
  let session = null;
  outer.get("/__perf/session", async (req, res) => res.json(session));
  outer.use((req, res, next) => app(req, res, next));
  const server = await new Promise((resolve) => { const s = outer.listen(port, "127.0.0.1", () => resolve(s)); });
  server.keepAliveTimeout = 30000; server.headersTimeout = 31000;
  const url = `http://127.0.0.1:${server.address().port}`;

  // One synthetic JARC administrator (test key set), signed in like a browser; and one read-only API token for the token API.
  const admin = issuer.person("Perf Admin", { admin: true });
  const browser = new SessionClient(url, issuer.config.appOrigin);
  const signed = await browser.signIn(admin);
  if (signed.status !== 201) throw new Error(`sign-in failed ${signed.status}`);
  if (dataLayer.services.apiTokens) dataLayer.services.apiTokens.adminObjectIds = Object.freeze([admin.oid.toLowerCase()]);
  session = { url, origin: issuer.config.appOrigin, cookie: [...browser.cookies].map(([k, v]) => `${k}=${v}`).join("; "), csrf: browser.csrf, conversion };
  process.stdout.write(`READY ${url}\n`);

  const stop = async () => { conversions?.stopWorker?.(); dataLayer.services.importJobs?.stopWorker?.(); app.locals.realtime?.closeAll?.(); server.close(); await client.close().catch(() => {}); process.exit(0); };
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
  process.on("message", (m) => { if (m === "stop") stop(); });
})().catch((error) => { process.stderr.write(`perf server failed: ${error?.stack || error}\n`); process.exit(1); });
