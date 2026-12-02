// G4 benchmark harness: builds the REAL app of one checkout (serverDir: any JARC server/ folder) in this process, on a
// database already approved by bench-target.js, with Microsoft Entra sign-in in TEST mode: an offline RSA key set generated
// in this process by that checkout's tests/support/entra-tokens.js and synthetic tenant/client GUIDs (tests/helpers.js).
// No Microsoft contact, no ENTRA_* values, no session secret, no JARC_API_TOKEN_KEY: the token key is derived from tokenSeed.
// Used by g4-perf-server.js (the app under test) and g4-bench-seed.js (synthetic data). Never by npm start/dev or the suite.
"use strict";
const path = require("path");
const crypto = require("crypto");

const quiet = { log() {}, warn() {}, error() {}, info() {} };
const emptyCounters = () => ({ commands: {}, failures: {}, labels: {}, tx: { calls: 0, attempts: 0, retries: 0, failed: 0, maxAttempts: 0 } });

// The per-database seed of the API-token key and of the synthetic administrator's identity (both must be the same in the seeder
// and in every server process of that database). Local: the database name. Remote (staging): also BENCH_CONTROL_TOKEN, so the
// key can't be derived from the database name alone.
function tokenSeedFor(target, control = process.env.BENCH_CONTROL_TOKEN || "") {
  if (!target.remote) return target.db;
  if (control.length < 32) throw new Error("BENCH_CONTROL_TOKEN (32+ characters) is required with a remote database.");
  return crypto.createHash("sha256").update(`${control}:${target.db}`).digest("hex");
}
// A stable UUID from the seed: the synthetic administrator is the same person in every process (workspace membership, tokens).
const stableOid = (seed) => { const h = crypto.createHash("sha256").update(`jarc-perf-admin:${seed}`).digest("hex"); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`; };

async function buildApp({ serverDir, uri, dbName, conversion = false, tokenSeed, workers = true }) {
  const need = (rel) => require(path.join(serverDir, rel));
  const { MongoClient } = need("node_modules/mongodb");
  const { createApp } = need("src/app");
  const { MongoConnection, CLIENT_OPTIONS } = need("src/db/connection");
  const { ensureDatabase } = need("src/db/bootstrap");
  const { createDataLayer } = need("src/data-layer");
  const { MemoryFileStore } = need("src/files/file-store");
  const { createEntraVerifier } = need("src/auth/entra-token");
  const { createTokenIssuer } = need("tests/support/entra-tokens");
  const { SessionClient } = need("tests/helpers");
  // The D7 write-path registry (queue waits, transaction retries, guard refusals): only in checkouts that have it.
  let writeMetrics = null;
  try { writeMetrics = need("src/monitoring/write-metrics").writeMetrics; } catch { writeMetrics = null; }

  const state = { counters: emptyCounters() };
  const client = new MongoClient(uri, { ...CLIENT_OPTIONS, appName: "jarc-perf-harness", monitorCommands: true, serverSelectionTimeoutMS: 15000 });
  client.on("commandStarted", (e) => { state.counters.commands[e.commandName] = (state.counters.commands[e.commandName] || 0) + 1; });
  client.on("commandFailed", (e) => {
    const f = e.failure || {};
    const code = String(f.codeName || f.code || f.name || "error");
    state.counters.failures[code] = (state.counters.failures[code] || 0) + 1;
    for (const l of f.errorLabels || (f.errorLabelSet ? [...f.errorLabelSet] : [])) state.counters.labels[l] = (state.counters.labels[l] || 0) + 1;
  });
  await client.connect();
  // The app's connection wrapper around an already-open client scoped to dbName. The URI/name given to MongoConnection are
  // placeholders its constructor requires (it accepts only the JARC name); scoped.db() ignores them and returns dbName.
  const scoped = { connect: async () => {}, close: async () => {}, db: () => client.db(dbName), startSession: (...a) => client.startSession(...a), on() {} };
  const connection = new MongoConnection({ uri: "mongodb://127.0.0.1:27027", dbName: "jarc_database", createClient: () => scoped, logger: quiet, monitor: null });
  await connection.connect();
  if (connection.db.databaseName !== dbName) throw new Error("scoped database mismatch");
  // withTransaction: calls, callback attempts (attempts > calls = retries after TransientTransactionError / commit retries).
  const original = connection.withTransaction.bind(connection);
  connection.withTransaction = async (fn, opts) => {
    state.counters.tx.calls += 1;
    let attempts = 0;
    try {
      return await original(async (session) => { attempts += 1; state.counters.tx.attempts += 1; if (attempts > 1) state.counters.tx.retries += 1; return fn(session); }, opts);
    } catch (error) { state.counters.tx.failed += 1; throw error; } finally { state.counters.tx.maxAttempts = Math.max(state.counters.tx.maxAttempts, attempts); }
  };
  await ensureDatabase(connection.db);
  const issuer = await createTokenIssuer();
  const dataLayer = createDataLayer({ connection, logger: quiet, fileStore: new MemoryFileStore(), environment: "test", columnConversion: () => conversion });
  // The API-token key must be the same in every server process of one run (a fresh process per repetition), or a token issued
  // earlier stops working. Derived from tokenSeed (local: the database name; staging: BENCH_CONTROL_TOKEN + database name).
  const KEY = crypto.createHash("sha256").update(`jarc-perf-token-key:${tokenSeed}`).digest();
  const app = createApp({ dataLayer, auth: { mode: "entra", entra: issuer.config, verify: createEntraVerifier({ ...issuer.config, keySet: issuer.keySet }) }, environment: "test", enableDevStateApi: false, logger: quiet, apiTokens: { key: KEY, issuePerHour: 100000, maxActive: 100000, perMinute: 1000000 } });
  const conversions = dataLayer.services.conversions || null;
  if (workers) {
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
  }

  // One synthetic JARC administrator (test key set), signed in like a browser through `url` (this process's own listener).
  // Its oid is stable per database (stableOid), so the workspace the seeder created is its own in every later process.
  async function signInAdmin(url) {
    const admin = issuer.person("Perf Admin", { admin: true });
    const oid = stableOid(tokenSeed);
    const browser = new SessionClient(url, issuer.config.appOrigin);
    const signed = await browser.signIn(admin, { claims: { oid } });
    if (signed.status !== 201) throw new Error(`sign-in failed ${signed.status}`);
    if (dataLayer.services.apiTokens) dataLayer.services.apiTokens.adminObjectIds = Object.freeze([oid]);
    return { origin: issuer.config.appOrigin, cookie: [...browser.cookies].map(([k, v]) => `${k}=${v}`).join("; "), csrf: browser.csrf };
  }
  const close = async () => { conversions?.stopWorker?.(); dataLayer.services.importJobs?.stopWorker?.(); app.locals.realtime?.closeAll?.(); await client.close().catch(() => {}); };
  return { app, dataLayer, client, state, writeMetrics, signInAdmin, close, resetCounters: () => { state.counters = emptyCounters(); writeMetrics?.reset?.(); } };
}

module.exports = { buildApp, tokenSeedFor, stableOid, quiet };
