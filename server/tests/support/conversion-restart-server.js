// TEST-ONLY server for the conversion restart browser test (tests/conversion-restart-browser.test.js): the real app with
// AUTH_MODE=entra (ID tokens from a LOCAL test key, server sessions stored in MongoDB) on the isolated LOCAL test MongoDB
// (127.0.0.1:27027 from .env.migration-test, loopback enforced; never server/.env) in the throwaway database named on the
// command line, with the column conversion engine ON and its worker running on a short timer — like production, but with a
// 1 s grace and a 4 s lease so a restart is taken over quickly (production: 15 s grace, 60 s lease). The test kills this
// process mid-conversion and starts it again on the same port and database. Never imported by src/, never run by npm start.
//
//   node tests/support/conversion-restart-server.js <port> <jarc_migration_test_* database>
//   GET /__test/id-token?oid=&name=&email=&admin=0|1&nonce=  → a test ID token (signed by a key made for this process;
//        sessions created earlier stay valid across restarts because they live in MongoDB, not in the key)
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const express = require("express");
const { MongoClient } = require("mongodb");
const { MongoConnection } = require("../../src/db/connection");
const { ensureDatabase } = require("../../src/db/bootstrap");
const { createDataLayer } = require("../../src/data-layer");
const { MemoryFileStore } = require("../../src/files/file-store");
const { createApp } = require("../../src/app");
const { createEntraVerifier } = require("../../src/auth/entra-token");
const { createTokenIssuer } = require("./entra-tokens");
const { ensureConversionCollections } = require("../../src/conversion/collections");

(async () => {
  const port = Number(process.argv[2]);
  const dbName = String(process.argv[3] || "");
  if (!/^jarc_migration_test_[a-z0-9]+$/.test(dbName)) throw new Error("a throwaway jarc_migration_test_* database is required");
  const envFile = path.resolve(__dirname, "..", "..", "..", ".env.migration-test");
  const uri = (/^\s*JARC_MIGRATION_TEST_MONGODB_URI\s*=\s*(\S+)/m.exec(fs.existsSync(envFile) ? fs.readFileSync(envFile, "utf8") : "") || [])[1];
  if (!uri || !/^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//.test(uri)) throw new Error("the local test MongoDB is required");
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const scoped = { connect: async () => {}, close: async () => {}, db: () => client.db(dbName), startSession: (...a) => client.startSession(...a) };
  const connection = new MongoConnection({ uri: "mongodb://127.0.0.1:27027", dbName: "jarc_database", createClient: () => scoped, monitor: null });
  await connection.connect();
  await ensureDatabase(connection.db);
  await ensureConversionCollections(connection.db);
  const issuer = await createTokenIssuer();
  const entra = { ...issuer.config, redirectUri: `http://localhost:${port}/`, appOrigin: `http://localhost:${port}` };
  const dataLayer = createDataLayer({ connection, logger: { error() {} }, fileStore: new MemoryFileStore(), environment: "test", columnConversion: () => true,
    conversionOptions: { instanceId: `restart-test:${process.pid}:${crypto.randomBytes(3).toString("hex")}` } });
  const svc = dataLayer.services.conversions;
  svc.switch = () => true; svc.ready = null;
  // Paced so that a 3,000-record conversion takes several seconds (the test kills the process mid-apply).
  svc.engine.options = { ...svc.engine.options, allowShortGrace: true, graceMs: 1000, leaseMs: 4000, batchSize: 100, pauseMs: 250, idlePauseMs: 50, opsPerSecond: 600 };
  svc.engine.batchSize = 100;
  svc.startWorker({ intervalMs: 500 });
  const app = createApp({ environment: "test", enableDevStateApi: false, dataLayer, auth: { mode: "entra", entra, verify: createEntraVerifier({ ...entra, keySet: issuer.keySet }) }, logger: { error() {} } });
  const outer = express();
  outer.get("/__test/id-token", async (req, res) => {
    const email = String(req.query.email || "");
    const claims = { oid: String(req.query.oid), name: String(req.query.name || ""), email, preferred_username: email, nonce: String(req.query.nonce || "") };
    if (req.query.admin === "1") claims.roles = ["JARC.Admin"];
    res.set("Cache-Control", "no-store").json({ token: await issuer.token(claims) });
  });
  outer.use((req, res, next) => app(req, res, next));
  outer.listen(port, "127.0.0.1", () => console.log(`conversion restart test server on http://localhost:${port}/ (pid ${process.pid})`));
})().catch((error) => { console.error(error); process.exit(1); });
