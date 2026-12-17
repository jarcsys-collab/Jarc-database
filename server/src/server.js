// Starts the JARC Database server: the API under /api/v1 and the frontend from site/, on one origin.
//
//   DATA_STORE=memory  (default) Stage 9 behaviour: transitional /api/v1/state in server memory.
//   DATA_STORE=mongodb Stage 10: connects to MongoDB (database jarc_database only), creates missing collections and
//                      indexes, and serves the resource API:
//                        AUTH_MODE=entra  Microsoft Entra ID sign-in → server session cookie (required in production)
//                        AUTH_MODE=dev    the fixed development user (development only; refused in production)
const { loadConfig } = require("./config");
const { createApp } = require("./app");
const { MemoryStateRepository } = require("./repositories/memory-state-repository");
const { MongoConnection, redact } = require("./db/connection");
const { ensureDatabase } = require("./db/bootstrap");
const { checkRecordLinks, RecordLinkStatus } = require("./relations/record-links");
const { checkRecordLinkCleanups } = require("./relations/link-cleanup");
const { createDataLayer } = require("./data-layer");
const { ensureDevelopmentActor } = require("./context/dev-actor");
const { createEntraVerifier } = require("./auth/entra-token");
const { monitor } = require("./monitoring/monitor");
const { assertMembersOnlyEnforced } = require("./auth/members-only-check");
const { writeMetrics } = require("./monitoring/write-metrics");

async function main() {
  const config = loadConfig();
  monitor.slowCommandMs = config.slowCommandMs;
  const repository = config.enableDevStateApi ? new MemoryStateRepository() : null;
  let connection = null, dataLayer = null, devActor = null, relations = null;

  if (config.dataStore === "mongodb") {
    connection = new MongoConnection({ uri: config.mongo.uri, dbName: config.mongo.dbName });
    await connection.connect();
    const { createdCollections } = await ensureDatabase(connection.db, { features: { ...config.features, apiTokens: config.apiTokens.enabled } });
    dataLayer = createDataLayer({ connection, maxFileStorageBytes: config.maxFileStorageBytes, attachments: config.attachments, monday: config.monday, googleDrive: config.googleDrive, midAttachments: config.midAttachments, environment: config.nodeEnv, recordSearch: config.recordSearch, recordSearchEngine: config.recordSearchEngine, columnConversion: config.columnConversion, accountMode: config.accounts.mode });
    if (config.enableDevResourceApi) devActor = await ensureDevelopmentActor(dataLayer.repos.users, { environment: config.nodeEnv });
    // Record link index (prototype, Column System plan 17 §4): only while Connect / Mirror are switched on. Missing or inconsistent →
    // Connect / Mirror fail CLOSED (read-only, unresolved) and the rest of JARC serves normally; startup never stops for it.
    // CHECK ONLY: startup never creates the collection or its indexes (that is scripts/record-links-collection.js, run on approval).
    // C3.1-4: the check covers the cleanup-job collection too (recordLinkCleanups); jobs are queued only when it is ready.
    if (config.features.connectBoards) {
      const links = await checkRecordLinks(connection.db), jobs = await checkRecordLinkCleanups(connection.db);
      const check = { ok: links.ok && jobs.ok, reason: links.ok ? jobs.reason : links.reason, jobs: jobs.ok };
      relations = new RecordLinkStatus(check);
      if (check.ok) console.log("Record link index ready (checked, nothing created).");
      else console.warn(`Record link index NOT ready (${check.reason}): Connect and Mirror columns are read-only. Startup creates nothing; run scripts/record-links-collection.js --apply (approval required), then restart.`);
    }
    console.log(`MongoDB connected (database ${config.mongo.dbName}).${createdCollections.length ? ` Created collections: ${createdCollections.join(", ")}.` : ""}`);
  }

  // Entra mode: the sign-in ID token is checked once against this tenant's published signing keys, then a server
  // session cookie is used. No client secret is involved.
  const auth = config.authMode === "entra" ? { mode: "entra", entra: config.entra, verify: createEntraVerifier(config.entra) } : null;
  // Fabric Data: its own client for the separate Fabric database, created only while the switch is on and connected lazily on the
  // first Fabric request (never at startup, never part of /health/ready), so JARC serves normally whether Fabric is up or not.
  const fabricData = config.fabricData.enabled ? require("./fabric").createFabricData({ config: config.fabricData }) : null;
  // Fabric index health: a metadata-only check every 5 minutes (listIndexes + estimatedDocumentCount), the first one 5 minutes
  // after start; unref'd, stopped by fabricData.close(). Only while Fabric Data is on.
  fabricData?.health?.start();
  // Employee Management: created only while its switch is on; connects lazily on the first directory request.
  const employees = config.employees.enabled ? require("./employees").createEmployees({ config: config.employees }) : null;
  const app = createApp({ features: config.features, mirrorColumns: config.mirrorColumns, relations, employees, fabricData, apiTokens: config.apiTokens.enabled ? { key: config.apiTokens.key, ...(config.apiTokens.previousKey ? { previousKey: config.apiTokens.previousKey } : {}), ...(config.apiTokens.revealKey ? { revealKey: config.apiTokens.revealKey, ...(config.apiTokens.previousRevealKey ? { previousRevealKey: config.apiTokens.previousRevealKey } : {}) } : {}), perMinute: config.apiTokens.perMinute, adminObjectIds: config.apiTokens.adminObjectIds, write: config.apiTokens.write } : null, slowRequestMs: config.slowRequestMs, repository, environment: config.nodeEnv, enableDevStateApi: config.enableDevStateApi, dataLayer, devActor, auth, enableDevResourceApi: config.enableDevResourceApi, accessPolicy: config.accessPolicy, betaOpenEditing: config.betaOpenEditing, accounts: config.accounts, adminPolicy: config.adminPolicy, membersOnly: config.membersOnly, systemHealth: config.systemHealth });
  // Members-only workspaces (EM plan 53 §10): fail closed. With JARC_MEMBERS_ONLY_WORKSPACE_IDS set, this build must prove its
  // enforcement before it takes any request; otherwise it doesn't start (Railway keeps the previous deployment serving).
  await assertMembersOnlyEnforced(app, config);
  const server = app.listen(config.port, config.host, () => {
    const { port } = server.address();
    console.log(`JARC Database server (${config.nodeEnv}) on http://${config.host === "0.0.0.0" ? "localhost" : config.host}:${port}/`);
    console.log(`Optional features: native forms ${config.features.nativeForms ? "on" : "off"}, Excel and CSV imports ${config.features.spreadsheetImports ? "on" : "off"}, personal views ${config.features.personalViews ? "on" : "off"}, Connect/Mirror columns ${config.features.connectBoards ? "on" : "off"}, API tokens ${config.apiTokens.enabled ? "on" : "off"}, Fabric data ${config.fabricData.enabled ? "on" : "off"}, Google Drive ${config.googleDrive.enabled ? "on" : "off"}. New attachments go to ${config.attachments.defaultProvider}.`);
    // JARC_MIRROR_COLUMNS: the mode only, never workspace IDs.
    console.log(`Mirror columns: ${config.mirrorColumns.mode}${config.mirrorColumns.mode === "read" ? " (default: stored Mirrors read as before; no Mirror configuration)" : ""}.`);
    if (config.apiTokens.enabled) console.log(`API token administrators configured: ${config.apiTokens.adminObjectIds.length}${config.apiTokens.adminObjectIds.length ? "" : " (nobody can create, list or revoke API tokens until JARC_API_ADMIN_OIDS is set; existing tokens keep working)"}.`);
    // Key rotation (never a key value): only that a previous key is accepted.
    if (config.apiTokens.enabled && config.apiTokens.previousKey) console.log("API token key: previous key accepted for re-hashing (JARC_API_TOKEN_KEY_PREVIOUS is set).");
    // The key's encrypted copy for its owner (never a key value): only whether it is on.
    if (config.apiTokens.enabled) console.log(config.apiTokens.revealKey ? `API keys: owners can view their own new keys (JARC_API_TOKEN_REVEAL_KEY is set${config.apiTokens.previousRevealKey ? "; the previous reveal key still opens older copies" : ""}).` : "API keys: shown once when created (JARC_API_TOKEN_REVEAL_KEY is not set).");
    if (config.employees.enabled && process.env.EMPLOYEE_ID_KEY) console.log("Employee profile IDs: derived from EMPLOYEE_ID_KEY (not JARC_API_TOKEN_KEY).");
    console.log(require("./config").describeApiWrite(config.apiTokens.write)); // counts only, never the board IDs
    if (config.employees.enabled) console.log(`People directory (Employee Management) on: viewers configured: ${config.employees.viewerObjectIds.length}, administrators: ${config.employees.adminObjectIds.length}${config.employees.accessAdmin ? "; access administration on" : ""}.`);
    if (config.systemHealth.viewerObjectIds.length) console.log(`System Health viewers configured: ${config.systemHealth.viewerObjectIds.length} (redacted monitoring view; Activity History stays with JARC administrators).`);
    if (config.fabricData.enabled) console.log(`Fabric data readers configured: ${config.fabricData.readerObjectIds.length} (sensitive fields: ${config.fabricData.costReaderObjectIds.length}, Fabric API administrators: ${config.fabricData.apiAdminObjectIds.length}, with oversight of every token: ${config.fabricData.apiOversightObjectIds.length}); datasets sales and inventory; invoice views ${config.fabricData.invoiceViews ? "on" : "off"}. It connects on first use.`);
    if (config.googleDrive.enabled) console.log(`Google Drive administrators configured: ${config.googleDrive.adminObjectIds.length}${config.googleDrive.adminObjectIds.length ? "" : " (nobody can connect or disconnect Google Drive until GOOGLE_DRIVE_ADMIN_OIDS is set)"}.`);
    if (config.googleDrive.enabled && config.googleDrive.previousTokenKey) console.log("Google Drive token key: previous key accepted for re-encryption (GOOGLE_DRIVE_TOKEN_KEY_PREVIOUS is set).");
    if (config.midAttachments.enabled) console.warn(`MID_ATTACHMENTS_MIGRATION=true: the Machine Installation Database attachment import can be managed by Google Drive administrators (${config.midAttachments.concurrency} file(s) at a time). Remove this setting when the import is finished.`);
    if (config.enableDevStateApi) console.log("Development state API enabled: data is kept in memory only and is cleared when the server restarts.");
    else console.log("Development state API disabled (production). Only health endpoints and the frontend are served.");
    if (config.enableDevResourceApi) console.log("Resource API enabled for DEVELOPMENT / PRE-AUTH use: no authentication; every change is attributed to the local development actor.");
    if (auth) console.log(`Microsoft Entra ID sign-in enabled: sessions last up to ${config.entra.sessionMaxHours} h (${config.entra.sessionIdleMinutes} min idle).`);
    // The effective access configuration (names of modes only, nothing secret). An unknown value never gets here: loadConfig refuses it.
    console.log(`Access configuration: ACCESS_POLICY=${config.accessPolicy}, JARC_BETA_OPEN_EDITING=${config.betaOpenEditing}, ACCOUNT_MANAGEMENT=${config.accounts.mode}.`);
    // Modes and counts only: never an object ID or a workspace ID.
    console.log(`Administrator policy: ${require("./auth/admin-policy").describeAdminPolicy(config.adminPolicy)}.`);
    if (config.membersOnly.workspaceIds.length) console.log(`Members-only workspaces: ${config.membersOnly.workspaceIds.length} (shared access doesn't apply there); API tokens for them: ${config.membersOnly.tokenIssuance}.`);
    if (config.betaOpenEditing) console.warn("JARC_BETA_OPEN_EDITING=true: BETA collaboration — every signed-in employee can create, edit and delete content in every workspace. Administration, integrations, membership changes, comment moderation and read-only synced boards stay restricted.");
    if (config.accounts.mode === "staged") console.warn("ACCOUNT_MANAGEMENT=staged (observation mode): accounts are recorded and the Super Admin can review them, but roles are NOT enforced yet (ACCESS_POLICY and JARC_BETA_OPEN_EDITING still decide access). Blocking takes effect.");
    if (config.accounts.mode === "enforced") console.warn(`ACCOUNT_MANAGEMENT=enforced: account roles and workspace memberships decide access.${config.accessPolicy === "development_shared" || config.betaOpenEditing ? " ACCESS_POLICY=development_shared / JARC_BETA_OPEN_EDITING are IGNORED." : ""}`);
    if (config.accessPolicy === "development_shared") console.warn("ACCESS_POLICY=development_shared: every signed-in employee can create, edit and delete every workspace, board and record. Development collaboration only — set ACCESS_POLICY=role_based before production rollout.");
  });

  // Write-path metrics: one info line with counts and timings (no values, IDs or names) at most every 15 minutes, only when
  // something changed since the last line. unref'd.
  writeMetrics.startSummaryLog(console);

  // Search index: an incremental catch up in the background when switched on (only what changed since its stored watermark,
  // never every record), repeated every 10 minutes; search uses the records until it has finished.
  dataLayer?.searchIndex.start();

  // Connect deletion cleanup worker (doc 25 §19.3 / §22): only while JARC_FEATURE_CONNECT_BOARDS is on (createApp attached the service);
  // one job and one batch at a time on this instance, waiting while readiness is off; stopped between batches on shutdown.
  const cleanupWorker = app.locals.recordLinks || null;
  cleanupWorker?.startCleanupWorker({ logger: console });

  // Files: remove interrupted uploads and files left behind by deletions, shortly after start and every 15 minutes.
  const files = dataLayer?.services.files;
  const sweep = files ? setInterval(() => files.sweep(), 15 * 60 * 1000) : null;
  const firstSweep = files ? setTimeout(() => files.sweep(), 60 * 1000) : null;
  sweep?.unref(); firstSweep?.unref();

  // monday.com jobs: only when the integration is enabled on this server (each pass also checks it is connected).
  const { IntegrationWorker } = require("./integrations/monday/worker");
  const integrationWorker = dataLayer && config.monday.enabled ? new IntegrationWorker({ integration: dataLayer.services.integration, repos: dataLayer.repos }) : null;
  integrationWorker?.start();

  // Excel and CSV imports: continues any import a previous run of the server left unfinished. Switched off, nothing runs and an
  // unfinished import waits, for as long as its uploaded rows are kept (7 days).
  if (config.features.spreadsheetImports) dataLayer?.services.importJobs.startWorker();

  // Machine Installation Database attachment import: the worker only does something while a run is started (or rolling back).
  const midAttachments = dataLayer?.services.midAttachments || null;
  midAttachments?.startWorker();

  // Column conversions (G4): the worker runs with the switch on OR off — off, it pauses convert jobs between batches and still
  // finishes cancellations and undos, repairs orphan locks and schedules backup retention (recovery never depends on the switch).
  // Off with no conversion collections on this database (never used): dormant, nothing runs and one info line is logged.
  const conversions = dataLayer?.services.conversions || null;
  if (conversions) {
    conversions.startWorker().then(({ dormant }) => console.log(dormant ? "Column conversions: off." : `Column conversions ${config.columnConversion.enabled ? "on" : "off (JARC_FEATURE_COLUMN_CONVERSION is not \"true\": no new conversion starts; recovery still runs)"}.`));
    // Board list (JARC_COLUMN_CONVERSION_BOARD_IDS, R5-3 A): counts only, never IDs. Unset with the switch off: nothing logged.
    const listed = config.columnConversion.boardIds.length;
    if (config.columnConversion.enabled && !listed) console.warn("Column conversions are on, but JARC_COLUMN_CONVERSION_BOARD_IDS lists no board: no board can convert (fail closed).");
    else if (listed && !config.columnConversion.enabled) console.log(`Column conversion boards: ${listed} listed (inert while conversions are off).`);
    else if (listed) conversions.boardListSummary().then((s) => console.log(`Column conversion boards: ${s.listed} listed, ${s.notFound} not found.`)).catch(() => console.log(`Column conversion boards: ${listed} listed (not checked).`));
  }

  let stopping = false;
  const shutdown = () => {
    clearInterval(sweep); clearTimeout(firstSweep); integrationWorker?.stop(); dataLayer?.services.importJobs.stopWorker(); midAttachments?.stopWorker(); conversions?.stopWorker(); cleanupWorker?.stopCleanupWorker().catch(() => {});
    app.locals.realtime?.closeAll(); // open live-update streams would otherwise keep the server from closing
    if (stopping) return;
    stopping = true;
    // Open exports end with {"type":"end","complete":false,"reason":"shutdown",...} after their current batch (well inside
    // Render's 60 s shutdown delay), so clients resume from the last checkpoint instead of losing rows silently.
    require("./routes/board-export").stopAllExports("shutdown", { timeoutMs: 25000 });
    server.close(async () => {
      // Queued search-index updates get up to 5 seconds; whatever is left is picked up by the next start's catch up.
      await dataLayer?.searchIndex.stop({ timeoutMs: 5000 }).catch(() => {});
      await connection?.close().catch(() => {});
      await fabricData?.close().catch(() => {});
      await employees?.close().catch(() => {});
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error) => {
  // Written without connection strings or credentials: driver text is redacted.
  const known = error.name === "ConfigError" || error.name === "DatabaseConnectionError";
  console.error(`JARC Database server did not start: ${known ? error.message : `${error.name || "Error"}${error.code ? ` ${error.code}` : ""}: ${redact(error.message || "")}`}`);
  process.exit(1);
});
