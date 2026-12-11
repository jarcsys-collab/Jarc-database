// System Health, Integration Reliability and Activity History (Q1.1, Q1.4, Q1.5). JARC administrators (the JARC.Admin app
// role, checked on the server for every request) see everything. The people in SYSTEM_HEALTH_VIEWER_OIDS (this tenant, a JARC
// session) may also read GET /admin/system-health, as a redacted view (viewerView, scope "viewer"); never Activity History.
// Anyone else signed in gets 403; a caller without a session never reaches these routes. GET only.
//
//   GET /admin/system-health   process, database, API timings, slow endpoints, recent errors, slow MongoDB commands,
//                              integration health (monday.com, Google Drive), background jobs
//   GET /admin/activity        the audit trail, newest first: ?q= &action= &actor= &boardId= &from= &to= &before= &limit=
//
// Nothing here carries a token, a connection string, a query text, a filter, a record's field values outside the
// audit trail's own change list, or another person's Entra identifiers. The Machine Installation Database import is listed
// only for Google Drive administrators (GOOGLE_DRIVE_ADMIN_OIDS), exactly as on the Integrations page.
const express = require("express");
const { emergencyReadiness, freshAdminReadiness, READINESS_ACTION, READINESS_WINDOW_MS } = require("../auth/admin-policy");
const { ObjectId } = require("mongodb");
const { allowOnly, queryString, fail, OBJECT_ID } = require("../validation/common");
const { writeMetrics: defaultWriteMetrics } = require("../monitoring/write-metrics");
const { monitor: defaultMonitor } = require("../monitoring/monitor");
const { requestLatency: defaultRequestLatency } = require("../monitoring/request-latency");
const { redact } = require("../db/connection");
const { hex, iso } = require("../api/serialize");
// Pure view builders only (no driver, no connection): safe to load whether Fabric Data is on or off.
const { detailedView, generalView } = require("../fabric/health");

const ACTION = /^[a-z][a-z_]*(\.[a-z_]+)*\.?$/; // "record.updated", or a prefix ending in "." ("record.")
const SENSITIVE_FIELD = /pass(word)?|secret|token|api[-_]?key|credential|authori[sz]ation|cookie|session/i;
const VALUE_LIMIT = 200;
const IMPORT_ACTIVE = ["queued", "running", "mapping", "ready", "paused", "removing"];

// A changed value as the audit list shows it: short, and never a value of a field whose name says it is a secret.
function safeValue(field, value) {
  if (value === null || value === undefined) return null;
  if (SENSITIVE_FIELD.test(String(field || ""))) return "[redacted]";
  if (value instanceof ObjectId) return value.toHexString();
  if (value instanceof Date) return value.toISOString();
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > VALUE_LIMIT ? `${text.slice(0, VALUE_LIMIT)}…` : text;
}

function activityToAdmin(doc, boards) {
  const boardId = hex(doc.boardId);
  return {
    id: hex(doc._id), at: iso(doc.createdAt), action: doc.action, result: "success", entityType: doc.entityType || null, entityId: doc.entityId instanceof ObjectId ? doc.entityId.toHexString() : doc.entityId ?? null,
    boardId, boardName: boardId ? boards.get(boardId) ?? null : null, recordId: hex(doc.recordId), workspaceId: hex(doc.workspaceId),
    actorUserId: hex(doc.actorUserId), actorName: doc.actorName ?? doc.legacyActor ?? null, summary: String(doc.summary || "").slice(0, 300),
    changes: (doc.changes || []).slice(0, 50).map((c) => ({ field: String(c.field || "").slice(0, 120), from: safeValue(c.field, c.from), to: safeValue(c.field, c.to) })),
    requestId: typeof doc.requestId === "string" ? doc.requestId : null
  };
}

const dateParam = (value, label) => {
  const raw = queryString(value, label);
  if (raw === undefined || raw === "") return null;
  const d = new Date(raw);
  if (raw.length > 40 || Number.isNaN(d.getTime())) fail(`${label} must be a date.`);
  return d;
};
const textParam = (value, label, max = 100) => {
  const raw = queryString(value, label);
  if (raw === undefined) return null;
  const t = raw.trim();
  if (t.length > max) fail(`${label} can be at most ${max} characters.`);
  return t || null;
};

function activityQuery(query) {
  allowOnly(query, ["q", "action", "actor", "boardId", "from", "to", "before", "limit"], "the query");
  const action = textParam(query.action, "action", 60);
  if (action && !ACTION.test(action)) fail("action must be an activity type such as record.updated, or a prefix such as record.");
  const boardText = textParam(query.boardId, "boardId", 24);
  if (boardText && !OBJECT_ID.test(boardText)) fail("boardId must be a board ID.");
  const limitText = textParam(query.limit, "limit", 3);
  const limit = limitText === null ? 50 : Number(limitText);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail("limit must be a whole number from 1 to 100.");
  const beforeText = textParam(query.before, "before", 80);
  let before = null;
  if (beforeText) {
    const [at, id] = beforeText.split("_");
    const d = new Date(at);
    if (Number.isNaN(d.getTime()) || !OBJECT_ID.test(id || "")) fail("before must be the cursor returned with the previous page.");
    before = { at: d, id: new ObjectId(id) };
  }
  const from = dateParam(query.from, "from"), to = dateParam(query.to, "to");
  if (from && to && from > to) fail("from must be before to.");
  return { text: textParam(query.q, "q"), actor: textParam(query.actor, "actor"), boardId: boardText ? new ObjectId(boardText) : null, from, to, before, limit, ...(action?.endsWith(".") ? { actionPrefix: action } : { action }) };
}

// Each part is read on its own: one that fails is reported as unavailable and never hides the rest of the page.
async function part(fn) {
  try { return await fn(); }
  catch (error) { return { unavailable: true, error: error?.code && /^[A-Z0-9_]{2,64}$/.test(error.code) ? error.code : "UNAVAILABLE" }; }
}

// ---- System Health viewers (SYSTEM_HEALTH_VIEWER_OIDS): a session actor of kind "entra" in this tenant whose object ID is listed.
const lower = (v) => (typeof v === "string" ? v.toLowerCase() : null);
function isSystemHealthViewer(actor, viewerObjectIds, tenantId) {
  if (actor?.kind !== "entra" || !tenantId || !Array.isArray(viewerObjectIds) || !viewerObjectIds.length) return false;
  const tid = lower(actor.tenantId), oid = lower(actor.entraObjectId);
  return Boolean(tid && oid && tid === lower(tenantId) && viewerObjectIds.includes(oid));
}

// The viewer's REDACTED view, built field by field from the administrator's (an allow-list: nothing is copied by spreading).
// Kept: overall health, server version and uptime, memory, database availability, latency and command counts, API request
// counts, error rates and timings (overall, per route pattern and per minute), errors as counts by status and code, integration
// and job state with counts and times. Left out: the environment name, the Node.js version, request IDs, the database's slow
// command list (collection names), the monday.com account name, failed job details and error text, the Google Drive error
// text and management flag, the Machine Installation Database runs, import job IDs, and anything else not named here.
// Text fields come from fixed vocabularies (anything else is "unknown"); the version must look like semver; an endpoint whose
// route isn't a plain route pattern is dropped. So no free text reaches a viewer even if a source changes later.
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const oneOf = (v, allowed) => (typeof v === "string" && allowed.includes(v) ? v : "unknown");
const SERVER_STATES = ["ok", "degraded"], DATABASE_STATES = ["connected", "unavailable"], SEARCH_MODES = ["off", "shadow", "on"];
const MONDAY_STATES = ["setup_required", "disabled", "needs_reconnect", "connected", "not_connected"];
const DRIVE_STATES = ["disabled", "not_connected", "needs_reconnect", "unavailable", "connected"], DRIVE_ERROR_STATES = ["needs_reconnect", "unavailable"];
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,40})?$/;
const ROUTE = /^[A-Z]+ [/:A-Za-z0-9_.()*-]+$/;
const routeOk = (e) => typeof e?.route === "string" && e.route.length <= 160 && ROUTE.test(e.route);
const endpoints = (list) => (list || []).filter(routeOk).map(endpointView);
const stateOf = (p, allowed) => (p.unavailable || p.state === undefined ? null : oneOf(p.state, allowed));
const isoText = (v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(v) ? v : null);
const bool = (v) => (typeof v === "boolean" ? v : null);
const CODE = /^[A-Z0-9_]{2,64}$/;
const timing = (s) => ({ samples: num(s?.samples), avgMs: num(s?.avgMs), p50Ms: num(s?.p50Ms), p95Ms: num(s?.p95Ms), p99Ms: num(s?.p99Ms), maxMs: num(s?.maxMs) });
const endpointView = (e) => ({ route: e.route, count: num(e?.count), serverErrors: num(e?.serverErrors), clientErrors: num(e?.clientErrors), errorRate: num(e?.errorRate), ...timing(e), lastAt: isoText(e?.lastAt) });
// Write-path metrics (G4 D7): rebuilt through allow-lists like everything else here — metric names and labels must look like
// the registry's (dotted lower-case names, short code-like labels), every number must be a finite number. Never an ID or value.
const METRIC = /^[a-z][a-z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/, METRIC_LABEL = /^(?![0-9a-fA-F]{12,}$)[A-Za-z][A-Za-z0-9_]{0,39}$/; // never an ID-like hex string
const numbers = (list) => (Array.isArray(list) ? list.slice(0, 20).map((n) => num(n) ?? 0) : []);
function writesView(w) {
  if (!w || typeof w !== "object") return null;
  const by = (o, fn) => Object.fromEntries(Object.entries(o || {}).filter(([k]) => METRIC_LABEL.test(k)).slice(0, 20).map(([k, v]) => [k, fn(v)]));
  const counters = Object.fromEntries(Object.entries(w.counters || {}).filter(([k]) => METRIC.test(k)).slice(0, 60).map(([k, c]) => [k, { total: num(c?.total) ?? 0, by: by(c?.by, (v) => num(v) ?? 0) }]));
  const timings = Object.fromEntries(Object.entries(w.timings || {}).filter(([k]) => METRIC.test(k)).slice(0, 60).map(([k, t]) => [k, by(t, (s) => ({ count: num(s?.count) ?? 0, avgMs: num(s?.avgMs), p50Ms: num(s?.p50Ms), p95Ms: num(s?.p95Ms), maxMs: num(s?.maxMs), buckets: numbers(s?.buckets) }))]));
  return { since: isoText(w.since), bucketsMs: numbers(w.bucketsMs), counters, timings };
}
const countBy = (items, key) => { const out = {}; for (const i of items || []) { const k = key(i); if (k !== null) out[k] = (out[k] || 0) + 1; } return out; };
const partView = (p, fn) => (p === null || p === undefined ? null : p.unavailable ? { unavailable: true } : fn(p));
const activityView = (a) => (a ? { ok: num(a.ok), failed: num(a.failed), retries: num(a.retries), timeouts: num(a.timeouts), rateLimited: num(a.rateLimited), lastSuccessAt: isoText(a.lastSuccessAt), lastFailureAt: isoText(a.lastFailureAt), lastErrorCode: a.lastError && CODE.test(a.lastError.code || "") ? a.lastError.code : null, lastErrorStatus: num(a.lastError?.status) } : null);
const CLEANUP_STATES = ["healthy", "degraded", "unavailable"], INTEGRITY_RESULTS = ["clean", "drift", "pending", "unknown"];
const relationCleanupView = (p) => ({
  enabled: bool(p.enabled), ready: bool(p.ready), status: oneOf(p.status, CLEANUP_STATES),
  pending: num(p.jobs?.pending), running: num(p.jobs?.running), held: num(p.jobs?.held), completed24h: num(p.jobs?.completed24h),
  oldestPendingAgeSec: num(p.oldestPendingAgeSec), lastSuccessAt: isoText(p.lastSuccessAt),
  integrity: { result: oneOf(p.integrity?.result, INTEGRITY_RESULTS), at: isoText(p.integrity?.at) }
});
function viewerView(full) {
  const { server: s, database: d, api: a } = full;
  const monday = full.integrations.monday, drive = full.integrations.googleDrive;
  return {
    scope: "viewer", generatedAt: isoText(full.generatedAt),
    server: { status: oneOf(s.status, SERVER_STATES), version: typeof s.version === "string" && VERSION.test(s.version) ? s.version : "unknown", uptimeSeconds: num(s.uptimeSeconds), memoryMb: { rss: num(s.memoryMb?.rss), heapUsed: num(s.memoryMb?.heapUsed) }, monitoringSince: isoText(s.monitoringSince) },
    database: { status: oneOf(d.status, DATABASE_STATES), pingMs: num(d.pingMs), commands: num(d.commands), failed: num(d.failed), slow: num(d.slow), slowThresholdMs: num(d.slowThresholdMs) },
    api: { requests: num(a.requests), serverErrors: num(a.serverErrors), clientErrors: num(a.clientErrors), errorRate: num(a.errorRate), statuses: Object.fromEntries(Object.entries(a.statuses || {}).filter(([k, v]) => /^\d{3}$/.test(k) && num(v) !== null)), ...timing(a) },
    slowestEndpoints: endpoints(full.slowestEndpoints),
    failingEndpoints: endpoints(full.failingEndpoints),
    endpoints: endpoints(full.endpoints),
    trend: (full.trend || []).map((t) => ({ at: isoText(t.at), requests: num(t.requests), errors: num(t.errors), avgMs: num(t.avgMs) })),
    errors: { recent: (full.recentErrors || []).length, byStatus: countBy(full.recentErrors, (e) => (Number.isInteger(e.status) ? String(e.status) : null)), byCode: countBy(full.recentErrors, (e) => (CODE.test(e.code || "") ? e.code : null)) },
    integrations: {
      monday: { enabled: bool(monday.enabled) ?? false, ...(monday.unavailable ? { unavailable: true } : {}), configured: bool(monday.configured), connected: bool(monday.connected), state: stateOf(monday, MONDAY_STATES), syncEnabled: bool(monday.sync?.enabled), syncPaused: bool(monday.sync?.paused), lastSyncAt: isoText(monday.sync?.lastSyncAt), importedBoards: num(monday.importedBoards), failedJobs: Array.isArray(monday.failedJobs) ? monday.failedJobs.length : null, activity: activityView(monday.activity) },
      googleDrive: { enabled: bool(drive.enabled) ?? false, ...(drive.unavailable ? { unavailable: true } : {}), connected: bool(drive.connected), state: stateOf(drive, DRIVE_STATES), activeForNewUploads: bool(drive.activeForNewUploads), hasError: Boolean(drive.unavailable) || DRIVE_ERROR_STATES.includes(drive.state), lastErrorAt: isoText(drive.lastErrorAt), activity: activityView(drive.activity) }
    },
    jobs: {
      integration: partView(full.jobs.integration, (j) => ({ monday: { queued: num(j.monday?.queued), running: num(j.monday?.running), retry: num(j.monday?.retry), failed: num(j.monday?.failed) } })),
      imports: partView(full.jobs.imports, (j) => ({ active: num(j.active), failed: num(j.failed) })),
      // Column conversions: switch, readiness and counts only (no board, column or job identifiers for viewers). The board list
      // (JARC_COLUMN_CONVERSION_BOARD_IDS) as two counts, only when one is configured.
      conversions: partView(full.jobs.conversions, (c) => ({ ...(c.dormant === true ? { enabled: false, dormant: true } : { enabled: bool(c.enabled), ready: bool(c.ready), active: num(c.counts?.active), running: num(c.counts?.running), paused: num(c.counts?.paused), failed: num(c.counts?.failed), lockedColumns: num(c.counts?.lockedColumns), recoveryAt: isoText(c.recovery?.at), recoveryOk: bool(c.recovery?.ok), backupDocuments: num(c.backups?.documents), backupsHeld: num(c.backups?.heldWithoutExpiry), backupStorageBytes: num(c.backups?.storageBytes) }), ...(c.boards ? { boardsListed: num(c.boards.listed), boardsNotFound: num(c.boards.notFound) } : {}) })),
      searchIndex: full.jobs.searchIndex ? { mode: oneOf(full.jobs.searchIndex.mode, SEARCH_MODES), ready: Boolean(full.jobs.searchIndex.ready) } : null,
      recentFailures: { count: (full.jobs.recentFailures || []).length, byKind: countBy(full.jobs.recentFailures, (f) => (/^[a-z0-9._-]{1,60}$/i.test(f.kind || "") ? f.kind : null)) },
      // Connect relationship cleanup (doc 25 §21.3, only while Connect is on): numbers and fixed words only — never job IDs, error
      // codes per job, per-invariant counts, the load details or anything else of the administrator's part.
      ...(full.jobs.relationCleanup !== undefined ? { relationCleanup: partView(full.jobs.relationCleanup, relationCleanupView) } : {})
    },
    // Write-path metrics (counts and timings only): the same allow-list for viewers.
    writes: writesView(full.writes),
    // Fabric index health (only while Fabric Data is on): rebuilt again through the same allow-lists; never the admin extras.
    // (full.fabric was already limited to this caller's granted datasets; keep exactly those.)
    ...(full.fabric ? { fabric: full.fabric.detail === true ? detailedView(full.fabric, { admin: false, datasets: Object.keys(full.fabric.datasets || {}) }) : generalView(full.fabric) } : {})
  };
}

// viewerObjectIds: SYSTEM_HEALTH_VIEWER_OIDS; tenantId: ENTRA_TENANT_ID. A JARC administrator gets the full view (unchanged,
// plus scope: "admin"); a listed viewer gets viewerView (scope: "viewer"); Activity History stays JARC administrators only.
// fabricHealth: FabricIndexHealth (src/fabric/health.js) while Fabric Data is on, else null (no "fabric" part).
// canSeeFabricDetail(actor): a Fabric reader (detailedView); anyone else gets generalView (healthy | degraded | unavailable).
// fabricDatasetsFor(actor): the datasets that reader is granted (access.js); detailedView shows only those (default: the
// "readers" datasets, never the customer ledger).
// adminPolicy / adminObserver / superAdmin: JARC_ADMIN_POLICY (auth/admin-policy.js); counts only, administrators only.
// Members-only workspaces: counts only (listed, not found), administrators only. Never an ID.
// recordLinks: the RecordLinkService while JARC_FEATURE_CONNECT_BOARDS is on, else null (no relationCleanup part at all, for anyone).
// Its full summary (doc 25 §21.2: counts, words, ages, cleanup job IDs, error classes, load) is for JARC administrators; a listed viewer
// gets the §21.3 subset (relationCleanupView: counts and fixed words only).
function systemHealthRoutes({ dataLayer, access, environment, version, monitor = defaultMonitor, writeMetrics = defaultWriteMetrics, requestLatency = defaultRequestLatency, canManageDrive = () => false, enabled = {}, viewerObjectIds = [], tenantId = null, fabricHealth = null, canSeeFabricDetail = () => false, fabricDatasetsFor = null, adminPolicy = null, adminObserver = null, superAdmin = null, membersOnlyCheck = null, recordLinks = null }) {
  const router = express.Router();
  const send = (res, body) => res.status(200).set("Cache-Control", "no-store").json(body);
  const admin = (req) => access.requireSystemAdmin(req.actor);
  const { repos, services, connection } = dataLayer;

  router.get("/admin/system-health", async (req, res) => {
    const viewer = !req.actor?.isSystemAdmin && isSystemHealthViewer(req.actor, viewerObjectIds, tenantId);
    if (!viewer) admin(req);
    allowOnly(req.query, [], "the query");
    const db = connection.db;
    const memory = process.memoryUsage();
    const [pingMs, monday, drive, mid, imports, integrationJobs, fabricRaw, membersOnly, adminReadiness, relationCleanup, conversions] = await Promise.all([
      connection.pingMs(),
      part(async () => (services.integration ? summariseMonday(await services.integration.status(req.actor)) : null)),
      part(async () => (services.googleDrive ? summariseDrive(await services.googleDrive.status({ canManage: viewer ? false : canManageDrive(req.actor) })) : null)),
      part(async () => (!viewer && services.midAttachments && canManageDrive(req.actor) ? midRuns(db) : null)),
      part(async () => (enabled.spreadsheetImports ? importSummary(db) : null)),
      part(async () => jobSummary(repos.integrations)),
      part(async () => (fabricHealth ? fabricHealth.snapshot() : null)),
      part(async () => {
        const ids = access.membersOnlyIds?.values?.() || [];
        if (!ids.length || viewer) return { listed: ids.length, notFound: null, tokenIssuance: access.membersOnlyTokenIssuance || "off" };
        const [workspaces, check] = await Promise.all([repos.workspaces.list(), membersOnlyCheck ? membersOnlyCheck() : null]);
        const existing = new Set(workspaces.map((w) => hex(w._id)));
        const validation = workspaces.filter((w) => access.validationWorkspace?.(w)).length;
        // enforcement: the rollback-boundary generation (EM plan 53 §10); selfCheck: the start-up proof (codes only, never an id).
        return { listed: ids.length, notFound: ids.filter((id) => !existing.has(id)).length, validation, tokenIssuance: access.membersOnlyTokenIssuance || "off", enforcement: check?.enforcement ?? null, selfCheck: check ? (check.ok ? "passed" : "failed") : "not_run", ...(check && !check.ok ? { selfCheckFailures: check.failures } : {}) };
      }),
      part(async () => {
        if (!adminPolicy || viewer || !repos.users?.collection) return null;
        const people = await repos.users.collection.find({ entraObjectId: { $in: [...adminPolicy.objectIds] } }, { projection: { _id: 0, tenantId: 1, entraObjectId: 1, status: 1, account: 1, adminRoleSeenAt: 1, adminRoleClearedAt: 1 }, limit: 100 }).toArray();
        const evidence = emergencyReadiness(adminPolicy, people, { superAdmin, accountMode: access.accountMode });
        // Fresh-authentication readiness (spec 52 §10): the gate before list; the 30-day evidence above is not proof.
        const now = new Date();
        const verifications = repos.accountAudit?.listRecent ? await repos.accountAudit.listRecent(READINESS_ACTION, new Date(now - READINESS_WINDOW_MS)) : [];
        const named = verifications.length ? await repos.users.findByIds([...new Map(verifications.map((v) => [String(v.targetUserId), v.targetUserId])).values()]) : [];
        return { ...evidence, fresh: freshAdminReadiness(adminPolicy, { verifications, users: named, superAdmin, now, accountMode: access.accountMode }) };
      }),
      part(async () => (recordLinks ? recordLinks.healthSummary() : null)),
      part(async () => (services.conversions ? conversionHealth(services.conversions, repos) : null))
    ]);
    let fabric = null;
    if (fabricHealth) { let detail = false; try { detail = canSeeFabricDetail(req.actor) === true; } catch { detail = false; } let granted; try { granted = fabricDatasetsFor ? fabricDatasetsFor(req.actor) : undefined; } catch { granted = []; } fabric = detail ? detailedView(fabricRaw, { admin: !viewer, ...(granted ? { datasets: granted } : {}) }) : generalView(fabricRaw); }
    const snap = monitor.snapshot();
    const search = dataLayer.searchIndex;
    const full = {
      scope: "admin",
      generatedAt: new Date().toISOString(),
      server: { status: pingMs === null ? "degraded" : "ok", environment, version, uptimeSeconds: Math.round(process.uptime()), node: process.version, memoryMb: { rss: Math.round(memory.rss / 1048576), heapUsed: Math.round(memory.heapUsed / 1048576) }, monitoringSince: snap.since },
      // The effective access configuration (mode names only). Administrators only: viewerView is an allow-list and leaves it out.
      // Under ACCOUNT_MANAGEMENT=enforced the policy reads role_based and beta off, because that is what access checks apply.
      // Only while configured (unset: exactly the earlier block): members-only counts; the admin policy's counts and readiness.
      access: { policy: access.policy, betaOpenEditing: Boolean(access.betaOpenEditing), accountMode: access.accountMode || "off", shared: Boolean(access.shared),
        ...(membersOnly?.listed ? { membersOnly } : {}),
        ...(adminPolicy ? { adminPolicy: { mode: adminPolicy.mode, listed: adminPolicy.objectIds.size, readiness: adminReadiness, observed: adminObserver ? adminObserver.peek() : null } } : {}) },
      database: { status: pingMs === null ? "unavailable" : "connected", pingMs, ...snap.database },
      api: snap.api, slowestEndpoints: snap.slowestEndpoints, failingEndpoints: snap.failingEndpoints, endpoints: snap.endpoints.slice(0, 60), trend: snap.trend, recentErrors: snap.recentErrors,
      integrations: {
        monday: { ...(monday || { enabled: false }), activity: snap.integrations.monday || null },
        googleDrive: { ...(drive || { enabled: false }), activity: snap.integrations["google-drive"] || null }
      },
      jobs: { integration: integrationJobs, imports, conversions, midAttachments: mid, searchIndex: search ? { mode: search.mode, ready: Boolean(search.ready) } : null, recentFailures: snap.jobFailures, ...(recordLinks ? { relationCleanup } : {}) },
      fabric,
      // Write-path metrics (G4 D7): transaction calls / retries / failures by route class, board-queue waits, record and batch
      // write latency, guard refusals (and, with the conversion engine, its failures by reason and recovery problems).
      writes: writesView(writeMetrics.snapshot()),
      // Ordinary-request latency by route class, per minute and over the last hour (monitoring/request-latency.js): counts and
      // timings only. Administrators only: viewerView is an allow-list and leaves it out.
      requestLatency: requestLatency.snapshot()
    };
    send(res, viewer ? viewerView(full) : full);
  });

  router.get("/admin/activity", async (req, res) => {
    admin(req);
    const filter = activityQuery(req.query);
    let items;
    try { items = await repos.activities.search({ ...filter, limit: filter.limit + 1 }); }
    catch (error) {
      if (error?.code === 50 || error?.codeName === "MaxTimeMSExpired") fail("This search took too long. Narrow it with a date range or a board.");
      throw error;
    }
    const more = items.length > filter.limit;
    if (more) items = items.slice(0, filter.limit);
    const boardIds = [...new Set(items.map((i) => hex(i.boardId)).filter(Boolean))];
    const boards = new Map((boardIds.length ? await repos.boards.collection.find({ _id: { $in: boardIds.map((id) => new ObjectId(id)) } }, { projection: { name: 1 } }).toArray() : []).map((b) => [b._id.toHexString(), b.name]));
    const last = items.at(-1);
    send(res, { items: items.map((i) => activityToAdmin(i, boards)), next: more && last ? `${iso(last.createdAt)}_${last._id.toHexString()}` : null });
  });
  return router;
}

// Column conversions (G4), as System Health shows administrators: the service's summary (no cell value, no backup content)
// with the boards' names for the active jobs. Switched off and never used on this database: { enabled: false, dormant: true }
// only (one row, no database call; services/conversion-service.js startWorker).
async function conversionHealth(conversions, repos) {
  const s = await conversions.healthSummary();
  if (s.dormant) return s;
  const ids = [...new Set(s.active.map((j) => j.boardId))];
  const names = new Map((ids.length ? await repos.boards.collection.find({ _id: { $in: ids.map((id) => new ObjectId(id)) } }, { projection: { name: 1 } }).toArray() : []).map((b) => [b._id.toHexString(), b.name]));
  return { ...s, active: s.active.map((j) => ({ ...j, boardName: names.get(j.boardId) ?? null })) };
}

// monday.com, as System Health shows it: state and counts, no account details beyond the account's name.
function summariseMonday(s) {
  return { enabled: s.enabled, configured: s.configured, state: s.state, connected: s.connected, account: s.account?.name || null, sync: s.sync, importedBoards: s.importedBoards?.length ?? 0, failedJobs: (s.failed || []).map((j) => ({ id: j.id, type: j.type, status: j.status, attempts: j.attempts ?? null, error: j.error ? redact(String(j.error)).slice(0, 200) : null, finishedAt: j.finishedAt || null, createdAt: j.createdAt || null })), recentImports: (s.imports || []).slice(0, 5).map((j) => ({ id: j.id, status: j.status, progress: j.progress ?? null, createdAt: j.createdAt || null })) };
}
// Google Drive, as System Health shows it: state only. Never the account's email or the folder's link (those stay on the
// Integrations page, for Google Drive administrators).
function summariseDrive(s) {
  return { enabled: s.enabled, connected: s.connected, state: s.state, activeForNewUploads: s.activeForNewUploads, canManage: s.canManage, lastError: s.lastError ?? null, lastErrorAt: s.lastErrorAt ?? null };
}
async function jobSummary(integrations) {
  const by = async (status) => integrations.countJobs({ provider: "monday", status });
  const [queued, running, retry, failed] = await Promise.all(["queued", "running", "retry", "failed"].map(by));
  return { monday: { queued, running, retry, failed } };
}
// Recent runs from their run documents only (cheap: never a scan of their thousands of file entries).
async function midRuns(db) {
  const runs = await db.collection("integrationJobs").find({ type: "mid-attachments-run" }, { sort: { createdAt: -1 }, limit: 3, projection: { status: 1, mode: 1, remaining: 1, totals: 1, pausedReason: 1, lastError: 1, createdAt: 1, startedAt: 1, finishedAt: 1, pilotFinishedAt: 1 } }).toArray();
  return runs.map((r) => ({ runId: String(r._id), status: r.status, mode: r.mode || null, remaining: r.remaining ?? null, totalFiles: r.totals?.files ?? null, pausedReason: r.pausedReason || null, lastError: r.lastError ? redact(String(r.lastError)).slice(0, 200) : null, createdAt: iso(r.createdAt), startedAt: iso(r.startedAt), finishedAt: iso(r.finishedAt), pilotFinishedAt: iso(r.pilotFinishedAt) }));
}
async function importSummary(db) {
  const jobs = db.collection("importJobs");
  const [active, failed, recent] = await Promise.all([
    jobs.countDocuments({ status: { $in: IMPORT_ACTIVE } }),
    jobs.countDocuments({ status: "failed" }),
    jobs.find({}, { sort: { createdAt: -1 }, limit: 5, projection: { status: 1, createdAt: 1, finishedAt: 1, "progress.done": 1, "progress.total": 1, totalRows: 1 } }).toArray()
  ]);
  return { active, failed, recent: recent.map((j) => ({ id: String(j._id), status: j.status, createdAt: iso(j.createdAt), finishedAt: iso(j.finishedAt) })) };
}

module.exports = { systemHealthRoutes, activityQuery, safeValue, activityToAdmin, summariseDrive, isSystemHealthViewer, viewerView, writesView };
