// TEST-ONLY server for browser tests of Microsoft Entra sign-in: the real app with AUTH_MODE=entra (ID tokens verified
// against a LOCAL test key, server sessions) on the fake MongoDB. Never imported by src/ and never started by npm start.
//
//   node tests/support/entra-server.js <port> [shared]   (sign-in redirect URI: http://localhost:<port>/)
//   GET  /__test/id-token?oid=&name=&email=&admin=0|1&nonce=   → a test ID token (what Microsoft would issue)
//   POST /__test/config { expireSessions, disableEmail, enableEmail, legacyActivity } → end every session / disable or
//        enable a user / add an old-style activity entry without an actor (legacyActivity: workspace ID);
//        { stripSealedCopy: tokenId } → make an API key look as stored before encrypted copies (JARC_TEST_API_REVEAL=1)
//        { expireApiKey: tokenId } → put an API key's expiry in the past
//        { damageSealedCopy | disownApiKey | removeApiKey: tokenId } → the stored copy no longer opens / the key belongs to
//        someone else / the key is gone (what a page with a stale key list can meet)
//   JARC_TEST_API_VIEW_LIMIT=n: views of a key per person per minute (default here 1000; production 10)
//   POST /__test/members-only { workspaceIds } → restart the app with JARC_MEMBERS_ONLY_WORKSPACE_IDS (same data and sessions)
//   GET  /__test/stats  → protected API requests (count and log: "METHOD /path"), and any that arrived without a session cookie
//   JARC_TEST_BETA=1: JARC_BETA_OPEN_EDITING (beta open editing) on top of the access policy
//   JARC_TEST_ACCOUNTS=staged|enforced: Account Management; JARC_TEST_SUPER_ADMIN_OID: the configured Super Admin
//   JARC_TEST_MONDAY=1: the monday.com integration is configured against the MOCK monday.com (tests/support/mock-monday)
//   POST /__test/monday { connect, run }  → store a (mock) connection directly / run due integration jobs once
//   JARC_TEST_GDRIVE=1: Google Drive storage is on, against the MOCK Google (tests/support/mock-google-drive);
//   JARC_TEST_GDRIVE_ADMINS: the Drive administrators' object IDs (GOOGLE_DRIVE_ADMIN_OIDS)
//   JARC_TEST_MID=1 (with JARC_TEST_GDRIVE=1): the Machine Installation Database attachment import is on (monday.com refused)
//   POST /__test/mid { run: true }  → store a synthetic prepared run with two files, to show its controls
//   POST /__test/google-drive { connect, revoke }  → store a (mock) connection directly / make Google refuse it
//   JARC_TEST_CONVERSION=1: the column conversion engine (collections created, switch on, a 1 s grace, no pacing, no worker
//   timer); POST /__test/conversion { on, tick, fail, unready } → set the switch / run the worker once / make the next
//   check fail (failed state) / report collections missing; { boards: [ids] | null } → the board list
//   (JARC_COLUMN_CONVERSION_BOARD_IDS; null = no list, the default here)
const express = require("express");
const { ObjectId } = require("mongodb");
const { MongoConnection } = require("../../src/db/connection");
const { ensureDatabase } = require("../../src/db/bootstrap");
const { createDataLayer } = require("../../src/data-layer");
const { MemoryFileStore } = require("../../src/files/file-store");
const { createApp } = require("../../src/app");
const { createEntraVerifier } = require("../../src/auth/entra-token");
const { MemoryStateRepository } = require("../../src/repositories/memory-state-repository");
const { FakeMongoClient } = require("./fake-mongo");
const { createTokenIssuer } = require("./entra-tokens");

const PUBLIC = new Set(["GET /health", "GET /health/ready", "GET /auth/config", "POST /auth/sign-in/start", "POST /auth/session"]);

(async () => {
  const port = Number(process.argv[2] || 3103);
  const issuer = await createTokenIssuer();
  const entra = { ...issuer.config, redirectUri: `http://localhost:${port}/`, appOrigin: `http://localhost:${port}` };
  const fake = new FakeMongoClient();
  const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
  await connection.connect();
  await ensureDatabase(connection.db);
  const monday = process.env.JARC_TEST_MONDAY === "1" ? require("./mock-monday") : null;
  const mock = monday?.mockMonday();
  const mondayConfig = monday ? require("../../src/config").loadMondayConfig(monday.ENV) : null;
  const googleMock = process.env.JARC_TEST_GDRIVE === "1" ? require("./mock-google-drive") : null;
  const google = googleMock?.mockGoogle();
  // JARC_TEST_GDRIVE_ADMINS: GOOGLE_DRIVE_ADMIN_OIDS for this run (comma-separated test object IDs).
  const googleConfig = googleMock ? require("../../src/config").loadGoogleDriveConfig({ ...googleMock.ENV, GOOGLE_DRIVE_ADMIN_OIDS: process.env.JARC_TEST_GDRIVE_ADMINS || "" }, "test", "entra") : null;
  const midConfig = googleMock && process.env.JARC_TEST_MID === "1" ? require("../../src/config").loadMidAttachmentsConfig({ MID_ATTACHMENTS_MIGRATION: "true", GOOGLE_DRIVE_ENABLED: "true", MID_MIGRATION_MONDAY_TOKEN: "test-only" }) : null;
  const dataLayer = createDataLayer({ connection, logger: { error() {} }, fileStore: new MemoryFileStore(), monday: mondayConfig, googleDrive: googleConfig, midAttachments: midConfig, midAttachmentsOptions: { mondayFetch: async (u) => { throw new Error(`refused ${u}`); } }, recordSearch: process.env.JARC_TEST_RECORD_SEARCH || "off", ...(mock ? { fetch: mock.fetch } : google ? { fetch: google.fetch } : {}) });
  await dataLayer.searchIndex.catchUp();
  const conversion = process.env.JARC_TEST_CONVERSION === "1" ? { on: true, failNext: false } : null;
  if (conversion) {
    await require("../../src/conversion/collections").ensureConversionCollections(connection.db);
    const svc = dataLayer.services.conversions;
    svc.switch = () => conversion.on;
    svc.engine.options = { ...svc.engine.options, allowShortGrace: true, graceMs: 1000, pauseMs: 0, idlePauseMs: 0, opsPerSecond: 1e6, batchSize: 20, maxAttempts: 1 };
    svc.engine.batchSize = 20;
    svc.engine.sleep = async () => {};
    const check = svc.engine.check.bind(svc.engine);
    svc.engine.check = async (job) => { if (conversion.failNext) { conversion.failNext = false; throw Object.assign(new Error("test"), { code: 50, codeName: "MaxTimeMSExpired" }); } return check(job); };
  }
  const verify = createEntraVerifier({ ...entra, keySet: issuer.keySet });
  // Optional 2nd argument "shared": ACCESS_POLICY=development_shared (as on Railway); default role_based.
  const accessPolicy = process.argv[3] === "shared" ? "development_shared" : "role_based";
  // JARC_TEST_API_TOKENS=1: API tokens on, with a key made up for this run. JARC_TEST_API_ADMINS: the API administrators' object IDs
  // (JARC_API_ADMIN_OIDS, comma-separated test object IDs; read through the real config parser).
  // JARC_TEST_SITE_DIR: serve another copy of site/ (benchmarks compare the committed frontend with the working copy).
  const apiAdmins = require("../../src/config").loadApiAdminObjectIds({ JARC_API_ADMIN_OIDS: process.env.JARC_TEST_API_ADMINS || "" });
  // JARC_TEST_API_REVEAL=1 (with JARC_TEST_API_TOKENS=1): a reveal key made up for this run (JARC_API_TOKEN_REVEAL_KEY), so owners
  // can view their own new keys. Unset: exactly as before.
  const testRevealKey = process.env.JARC_TEST_API_REVEAL === "1" ? require("crypto").randomBytes(32) : null;
  // JARC_TEST_API_VIEW_LIMIT=n: how many times a minute one person may ask for a key (the real limiter; production: 10).
  // Unset: 1000, so tests that open details many times aren't slowed.
  const testViewLimit = /^[1-9]\d{0,3}$/.test(process.env.JARC_TEST_API_VIEW_LIMIT || "") ? Number(process.env.JARC_TEST_API_VIEW_LIMIT) : 1000;
  // POST /__test/members-only { workspaceIds }: a RESTART with JARC_MEMBERS_ONLY_WORKSPACE_IDS on the same data and sessions (a new
  // app instance; the old one's live streams end, as when Railway replaces a deployment, so browsers reconnect to the new one).
  const build = (membersOnly) => createApp({ /* D-35-1: Mirror columns are test fixtures here */ testOnly: { mirrorConfig: true }, ...(membersOnly ? { membersOnly } : {}), ...(process.env.JARC_TEST_SITE_DIR ? { siteDir: process.env.JARC_TEST_SITE_DIR } : {}), ...(process.env.JARC_TEST_API_TOKENS === "1" ? { apiTokens: { key: require("crypto").randomBytes(32), adminObjectIds: apiAdmins, ...(testRevealKey ? { revealKey: testRevealKey, viewPerMinute: testViewLimit } : {}) } } : {}), ...(process.env.JARC_TEST_FEATURES === "off" ? { features: { nativeForms: false, spreadsheetImports: false } } : {}), repository: new MemoryStateRepository(), environment: "test", dataLayer, auth: { mode: "entra", entra, verify }, accessPolicy, betaOpenEditing: process.env.JARC_TEST_BETA === "1", ...(process.env.JARC_TEST_ACCOUNTS ? { accounts: { mode: process.env.JARC_TEST_ACCOUNTS, superAdmin: process.env.JARC_TEST_SUPER_ADMIN_OID ? { tenantId: entra.tenantId, objectId: process.env.JARC_TEST_SUPER_ADMIN_OID.toLowerCase(), email: null } : null } } : {}), logger: { error() {} } });
  let app = build(null);
  const sim ={ protected: 0, withSession: 0, withoutSession: [], log: [] };

  const outer = express();
  outer.get("/__test/id-token", async (req, res) => {
    const email = String(req.query.email || "");
    const claims = { oid: String(req.query.oid), name: String(req.query.name || ""), email, preferred_username: email, nonce: String(req.query.nonce || "") };
    if (req.query.admin === "1") claims.roles = ["JARC.Admin"];
    res.set("Cache-Control", "no-store").json({ token: await issuer.token(claims) });
  });
  outer.post("/__test/config", express.json(), async (req, res) => {
    if (req.body.expireSessions) await connection.db.collection("sessions").updateMany({ _id: { $exists: true } }, { $set: { idleExpiresAt: new Date(0) } });
    for (const [field, status] of [["disableEmail", "disabled"], ["enableEmail", "active"]]) {
      if (req.body[field]) await connection.db.collection("users").updateOne({ emailNormalized: String(req.body[field]).toLowerCase() }, { $set: { status } });
    }
    // Boards as an older server stored them (no public number): the state right after deploying numbers, before the backfill.
    // An API key as it was stored before encrypted copies existed (only its digest): stripSealedCopy = the token's ID.
    if (req.body.stripSealedCopy) await connection.db.collection("apiTokens").updateOne({ _id: new ObjectId(String(req.body.stripSealedCopy)) }, { $unset: { sealedSecret: "" } });
    // An API key whose expiry has passed: expireApiKey = the token's ID (only its expiresAt changes).
    if (req.body.expireApiKey) await connection.db.collection("apiTokens").updateOne({ _id: new ObjectId(String(req.body.expireApiKey)) }, { $set: { expiresAt: new Date(Date.now() - 60 * 1000) } });
    // What a page that still lists a key as its viewer's own can meet when it asks for the key (each is the token's ID):
    //   damageSealedCopy  the stored copy no longer opens (its tag is replaced)        → 200 { available: false, "unreadable" }
    //   disownApiKey      the key now belongs to someone else (toEmail's person)        → 403 API_KEY_OWNER_ONLY for an API
    //                                                                                     administrator, 404 for anyone else
    //   removeApiKey      the document is gone                                           → 404
    if (req.body.damageSealedCopy) {
      const tokens = connection.db.collection("apiTokens"), doc = await tokens.findOne({ _id: new ObjectId(String(req.body.damageSealedCopy)) });
      if (doc?.sealedSecret) await tokens.updateOne({ _id: doc._id }, { $set: { sealedSecret: { ...doc.sealedSecret, tag: require("crypto").randomBytes(16).toString("base64") } } });
    }
    if (req.body.disownApiKey) {
      // toEmail: the signed-up person it now belongs to; without one, a made-up person.
      const to = req.body.toEmail ? await connection.db.collection("users").findOne({ emailNormalized: String(req.body.toEmail).toLowerCase() }) : null;
      if (req.body.toEmail && !to) return res.status(400).json({ error: "unknown toEmail" });
      await connection.db.collection("apiTokens").updateOne({ _id: new ObjectId(String(req.body.disownApiKey)) }, { $set: { ownerUserId: to ? to._id : new ObjectId() } });
    }
    if (req.body.removeApiKey) await connection.db.collection("apiTokens").deleteMany({ _id: new ObjectId(String(req.body.removeApiKey)) });
    if (req.body.stripBoardPublicIds) await connection.db.collection("boards").updateMany({ publicId: { $exists: true } }, { $unset: { publicId: "" } });
    if (req.body.legacyActivity) await connection.db.collection("activities").insertOne({ workspaceId: new ObjectId(String(req.body.legacyActivity)), boardId: null, recordId: null, actorUserId: null, action: "legacy.board.activity", entityType: "board", entityId: null, changes: [], summary: "Imported history", createdAt: new Date() });
    res.json({ ok: true });
  });
  outer.get("/__test/stats", (req, res) => res.json(sim));
  outer.post("/__test/members-only", express.json(), async (req, res) => {
    const next = build({ workspaceIds: (req.body.workspaceIds || []).map(String), tokenIssuance: "off" });
    const check = await next.locals.membersOnlyCheck();
    if (!check.ok) return res.status(500).json({ ok: false, failures: check.failures }); // as server.js: refuse to serve
    const previous = app; app = next;
    previous.locals.realtime?.closeAll();
    res.json({ ok: true, enforcement: check.enforcement });
  });
  outer.post("/__test/mid", express.json(), async (req, res) => {
    if (!midConfig) return res.status(404).json({ error: "import not enabled" });
    const runId = "mid-0123456789abcdef", now = new Date(), board = new ObjectId();
    // Called again: the synthetic run is replaced, not duplicated.
    await connection.db.collection("integrationJobs").deleteMany({ runId });
    await connection.db.collection("integrationJobs").deleteMany({ _id: runId });
    await connection.db.collection("integrationJobs").insertOne({ _id: runId, provider: "mid-attachments", type: "mid-attachments-run", status: "prepared", planDigest: "0".repeat(64), sourceRunId: "monday-1-000000000000", boardId: board, workspaceId: new ObjectId(), totals: { files: 2, bytes: 2048 }, remaining: 0, backups: [], createdAt: now, updatedAt: now, runAfter: now });
    for (const assetId of ["1", "2"]) await connection.db.collection("integrationJobs").insertOne({ _id: `${runId}:${assetId}`, provider: "mid-attachments", type: "mid-attachment", runId, status: "queued", attempts: 0, runAfter: now, createdAt: now, params: { assetId, attachmentId: new ObjectId().toHexString(), recordId: new ObjectId().toHexString(), name: `file-${assetId}.pdf`, sizeBytes: 1024 } });
    // { finishedWithFailure: true }: the run has completed with file 1 imported and file 2 refused (to show its Inspect and Retry).
    if (req.body?.finishedWithFailure) {
      await connection.db.collection("integrationJobs").updateOne({ _id: runId }, { $set: { status: "completed", mode: "full", pilotFinishedAt: now, finishedAt: now } });
      await connection.db.collection("integrationJobs").updateOne({ _id: `${runId}:1` }, { $set: { status: "done", attempts: 1 } });
      await connection.db.collection("integrationJobs").updateOne({ _id: `${runId}:2` }, { $set: { status: "failed", attempts: 1, error: { code: "UNSUPPORTED_FILE_TYPE", message: "refused", at: now }, updatedAt: now } });
    }
    res.json({ ok: true, runId });
  });
  outer.post("/__test/google-drive", express.json(), async (req, res) => {
    if (!google) return res.status(404).json({ error: "Google mock not enabled" });
    if (req.body.connect) {
      const { encrypt } = require("../../src/integrations/monday/secrets");
      google.refreshTokens.add("refresh-ui-test");
      google.add({ id: "folder-ui-test", name: "JARC Attachments", mimeType: "application/vnd.google-apps.folder", appProperties: { jarcKind: "folder" } });
      await connection.db.collection("integrations").updateOne({ _id: "google-drive" }, { $set: { refreshToken: encrypt("refresh-ui-test", googleConfig.tokenKey), status: "connected", accountEmail: googleMock.ACCOUNT, accountPermissionId: google.permissionId, folderId: "folder-ui-test", folderName: "JARC Attachments", connectedByName: "Ada Admin", connectedAt: new Date(), lastCheckedAt: new Date(), lastError: null } }, { upsert: true });
    }
    if (req.body.revoke) { google.refreshTokens.clear(); google.accessTokens.clear(); dataLayer.services.googleDrive.cached = null; }
    res.json({ ok: true });
  });
  outer.post("/__test/monday", express.json(), async (req, res) => {
    if (!monday) return res.status(404).json({ error: "monday mock not enabled" });
    const { encrypt } = require("../../src/integrations/monday/secrets");
    if (req.body.connect) await connection.db.collection("integrations").updateOne({ _id: "monday" }, { $set: { token: encrypt(monday.ACCESS_TOKEN, mondayConfig.tokenKey), status: "connected", accountName: "Mock Account", accountUser: "Test Admin", connectedAt: new Date(), syncEnabled: false, paused: false, webhookSecret: "test-webhook-secret-0123456789" } }, { upsert: true });
    let ran = 0;
    if (req.body.run) { const { IntegrationWorker } = require("../../src/integrations/monday/worker"); ran = (await new IntegrationWorker({ integration: dataLayer.services.integration, repos: dataLayer.repos, logger: { error() {} } }).tick({ max: 20 })).ran; }
    res.json({ ok: true, ran, outside: mock.outside });
  });
  outer.post("/__test/conversion", express.json(), async (req, res) => {
    if (!conversion) return res.status(404).json({ error: "conversions not enabled" });
    const svc = dataLayer.services.conversions;
    if (typeof req.body.on === "boolean") conversion.on = req.body.on;
    if (req.body.boards === null || Array.isArray(req.body.boards)) svc.setBoardList(req.body.boards);
    if (req.body.fail) conversion.failNext = true;
    let ran = 0;
    if (req.body.tick) for (let i = 0; i < (req.body.tick === true ? 1 : Number(req.body.tick)); i += 1) ran += (await svc.tick()).ran;
    res.json({ ok: true, on: conversion.on, ran });
  });
  outer.use("/api/v1", (req, res, next) => {
    if (!PUBLIC.has(`${req.method} ${req.path}`)) {
      sim.protected += 1;
      sim.log.push(`${req.method} ${req.path}`); // every protected request in order (method and route path only)
      if (/__Host-jarc_session=/.test(req.get("cookie") || "")) sim.withSession += 1; else sim.withoutSession.push(`${req.method} ${req.path}`);
    }
    next();
  });
  outer.use((req, res, next) => app(req, res, next));
  outer.listen(port, "127.0.0.1", () => console.log(`entra test server on http://localhost:${port}/`));
})();
