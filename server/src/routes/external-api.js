// The read-only REST API for other systems (Power BI, Power Automate, n8n, Excel, scripts), authenticated ONLY by an API token:
//
//   Authorization: Bearer jarc_...
//
//   GET /external/me
//   GET /external/workspaces
//   GET /external/workspaces/:workspaceId/boards
//   GET /external/boards/:boardId                 with its columns and groups
//   GET /external/boards/:boardId/columns
//   GET /external/boards/:boardId/columns/:columnId
//   GET /external/boards/:boardId/columns/:columnId/values    ?limit&cursor&groupId&includeArchived&updatedSince
//   GET /external/boards/:boardId/groups
//   GET /external/boards/:boardId/records         the same, and &columns=a,b
//   GET /external/boards/:boardId/records/export  EVERY record of that query as NDJSON (no limit; cursor= continues), see
//                                                 routes/board-export.js. Paged responses carry pagination.complete.
//   GET /external/boards/:boardId/records/:recordId/columns/:columnId
//   GET /external/records/:recordId
// A board's ID and a column's ID are identifiers, not secrets: knowing one grants nothing without a token that covers the board.
//
// Three WRITE routes, for keys with the records.write scope while JARC_FEATURE_API_WRITE is on (off: 403 WRITE_DISABLED), one
// record at a time (design contract 02-WRITE-API-DESIGN §2 and §5):
//   POST  /external/boards/:boardId/records        { groupId?, values }               Idempotency-Key header required → 201 (replay 200)
//   PATCH /external/records/:recordId              { expectedVersion, values }        → 200 (+ droppedLinks: { columnId: n }, Connect on, n > 0)
//   POST  /external/records/:recordId/archive      { expectedVersion }                → 200
// They are the only non-GET/HEAD requests this API accepts (readOnlyGuard), the only ones with a body (JSON only, at most 32 KB by
// default, parsed after authentication), and they have their own limits per key: 30 a minute and 2 at once by default. Each write
// is authorized again on every request (tokens.authorizeWrite: scope, the switch, the key's boards, the owner's current write
// access) and then goes through exactly the session API's write path (services/record-writes.js) as the key's owner: the same
// access check, read-only boards, Connect checks, validation, version checks, People rule and activity entry, which carries
// "via: API key <name>" and feeds live updates. Responses use the read API's record shape.
//
// These paths are separate from the session API on purpose: a token can't reach any session route (those read only the cookie),
// and a cookie means nothing here, so CSRF doesn't apply and no browser session can be borrowed. No CORS headers are sent, so
// JavaScript on other sites can't call this API. Nothing here changes data except the token's own usage metadata and, through
// the write routes above, single records.
//
// Each request: the method, HTTPS, no token in the URL, the token (existence, secret, revocation, expiry), the rate limit, then the
// owner's current access (services/api-token-service.js). Anything outside the token's boards, or in a workspace of the token that
// its owner can no longer read, answers 404, exactly
// like something that doesn't exist. Archived workspaces, boards and records are left out unless the request says includeArchived=true.
// A column hidden on the board is a display choice, not a permission: it is returned, marked visible: false. JARC has no column-level or
// board-level permissions, so the workspace role decides access to everything in a board.
const express = require("express");
const { allowOnly, parseId, queryString, fail, isSafeKey, isObject, requireBody, version } = require("../validation/common");
const { groupColumnOf, OPTION_TYPES, USER_REF, effectiveOptions } = require("../domain/board-schema");
const { ApiError, sendError, apiNotFound } = require("../middleware/errors");
const { hex, iso, connectRestrictions } = require("../api/serialize");
const { LOOKS_LIKE_TOKEN } = require("../auth/api-token");
const { recordWrites, connectLinkWriter } = require("../services/record-writes");
// "read" | "read_write" for a key's scopes (/me shows it next to the scopes, as the key lists do).
const { accessOf } = require("../services/api-token-service");
const { RelatedService } = require("../services/related-service");
const { runWithVia } = require("../monitoring/request-context");
const { inFlightLimiter } = require("./in-flight");
const { boardExportHandler } = require("./board-export");
// The token's workspaces: its workspaceIds when it covers several, else its one workspaceId (services/api-token-service.js).
const workspacesOf = (doc) => (Array.isArray(doc.workspaceIds) && doc.workspaceIds.length ? doc.workspaceIds : [doc.workspaceId]).filter(Boolean);

const PAGE = Object.freeze({ defaultLimit: 100, maxLimit: 500 });
const QUERY_TIME_MS = 15000;
const RATE = Object.freeze({ perWindow: 120, windowMs: 60 * 1000 });
const FAILED_AUTH = Object.freeze({ perWindow: 30, windowMs: 60 * 1000 });
const TOKEN_QUERY_NAMES = new Set(["token", "access_token", "accesstoken", "api_key", "apikey", "api_token", "apitoken", "key", "bearer", "authorization", "auth"]);

// ---- Writes (records.write keys). The defaults of config.apiTokens.write (JARC_FEATURE_API_WRITE, JARC_API_WRITE_RATE_PER_MINUTE).
const WRITE_DEFAULTS = Object.freeze({ enabled: false, ratePerMinute: 30, maxBodyBytes: 32 * 1024, inFlightPerKey: 2 });
// The three write routes, by path relative to /external (Express matches paths case-insensitively, with an optional trailing
// slash; so do these). The value: the methods each path accepts besides GET and HEAD.
const WRITE_PATHS = Object.freeze([
  [/^\/boards\/[^/]+\/records\/?$/i, "POST"],
  [/^\/records\/[^/]+\/?$/i, "PATCH"],
  [/^\/records\/[^/]+\/archive\/?$/i, "POST"]
]);
const writeMethodOf = (path) => WRITE_PATHS.find(([pattern]) => pattern.test(path))?.[1] ?? null;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
// Column types a key may write. Files (uploads), Mirror (worked out from another board) and the group column (set with groupId)
// never; Connect only while Connect is on (JARC_FEATURE_CONNECT_BOARDS), and then only to boards the key also covers.
const WRITABLE_TYPES = new Set(["text", "number", "status", "dropdown", "checkbox", "priority", "owner", "date", "email", "phone", "link"]);

// A fixed window per key: { allowed, limit, remaining, resetSeconds }.
function windowLimiter({ perWindow, windowMs }) {
  const windows = new Map();
  return (key, now = Date.now()) => {
    let entry = windows.get(key);
    if (!entry || now >= entry.resetAt) {
      if (windows.size > 5000) for (const [k, v] of windows) if (now >= v.resetAt) windows.delete(k);
      entry = { count: 0, resetAt: now + windowMs };
      windows.set(key, entry);
    }
    entry.count += 1;
    return { allowed: entry.count <= perWindow, limit: perWindow, remaining: Math.max(0, perWindow - entry.count), resetSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) };
  };
}

// ---- Responses: only what an integration needs, never internal fields.
function workspaceToExternal(doc) { return { id: hex(doc._id), name: doc.name, description: doc.description ?? "", archived: Boolean(doc.archived), createdAt: iso(doc.createdAt), updatedAt: iso(doc.updatedAt), version: doc.version }; }
// A column's API ID is its stored key: unique on its board, and unchanged by renaming, reordering, hiding or a change of type. Together
// with the board's ID it names one column anywhere in JARC.
const columnToExternal = (c) => ({ id: c.key, name: c.label, type: c.type, required: Boolean(c.required), visible: c.visible !== false, options: [...(c.options || [])], ...(c.multiple ? { multiple: true } : {}), ...(c.description ? { description: c.description } : {}) });
// Column conversion (additive, only for columns that have conversion metadata): state "converting" + pendingType while a
// conversion holds the column (values are still returned as stored, in the old type); typeChangedAt / previousType after.
// convertingSince + pendingDefault (O10): the column has a default, so records created since convertingSince are returned
// with this cell null until the conversion ends, when they get the default — null there means "default pending", not blank.
const pendingDefaultOf = (board, key) => { const c = board.columns.find((x) => x.key === key); return !!c && c.type !== "checkbox" && (Array.isArray(c.defaultValue) ? c.defaultValue.length > 0 : c.defaultValue !== undefined && c.defaultValue !== null && String(c.defaultValue).trim() !== ""); };
const conversionOf = (board, key) => { const m = board.columnMeta?.[key]; return !m ? {} : { ...(m.lock ? { state: "converting", pendingType: m.lock.to ?? null, convertingSince: iso(m.lock.since), ...(pendingDefaultOf(board, key) ? { pendingDefault: true } : {}) } : {}), ...(m.typeChangedAt ? { typeChangedAt: iso(m.typeChangedAt), previousType: m.previousType ?? null } : {}) }; };
const columnsOf = (board) => board.columns.map((c, position) => ({ ...columnToExternal(c), position, ...conversionOf(board, c.key) }));
const groupsOf = (board) => board.groups.map(({ id, name, color, archived, position }) => ({ id, name, color: color ?? "", archived: Boolean(archived), position }));
function boardSummary(board, recordCount) { return { id: hex(board._id), workspaceId: hex(board.workspaceId), name: board.name, description: board.description ?? "", archived: Boolean(board.archived), position: board.position, recordCount, createdAt: iso(board.createdAt), updatedAt: iso(board.updatedAt), version: board.version }; }
// A cell exactly as stored, with its type. Never set: null. The board's main group column is kept on the record as groupId, so
// its value is that group's name.
function cellValue(doc, column, board) {
  // A Mirror has no stored value (worked out in JARC on every read, Column System plan 17 §3): always null here, never a stored
  // placeholder that could pass for an empty (or partial) result. Connect cells are returned whole (no bound applies).
  if (column.type === "mirror") return null;
  if (column.key === groupColumnOf(board.columns)?.key) return board.groups.find((g) => g.id === doc.groupId)?.name ?? null;
  return Object.hasOwn(doc.values || {}, column.key) ? doc.values[column.key] ?? null : null;
}
// restricted: keys of Connect columns whose linked board this token can't read (D-S0-5; restrictedFor in the routes). A Connect
// cell holds record IDs of another board: they are returned only when that board is in the token's boards AND in one of its
// workspaces that the owner can read now. Otherwise the cell is null and named in `restricted`, with no IDs and no count.
// Link / Email / Phone values are returned exactly as stored (the contract): this API derives no URL or href from them, and new
// writes are checked (validation/record-values.js).
// One cell of a converting column (additive): columnState "converting"; and pendingDefault when this record was created during
// the conversion of a column with a default and has no value yet (it gets the default when the conversion ends) — so a null here
// isn't mistaken for a blank.
const cellConversionOf = (doc, column, board) => {
  const lock = board.columnMeta?.[column.key]?.lock;
  if (!lock) return {};
  const pending = pendingDefaultOf(board, column.key) && doc.values?.[column.key] === undefined && doc.createdAt instanceof Date && lock.since instanceof Date && doc.createdAt >= lock.since;
  return { columnState: "converting", ...(pending ? { pendingDefault: true } : {}) };
};
const cellToExternal = (doc, column, board, restricted = null) => ({ boardId: hex(board._id), columnId: column.key, columnName: column.label, columnType: column.type, recordId: hex(doc._id), value: restricted?.has(column.key) ? null : cellValue(doc, column, board), ...(restricted?.has(column.key) ? { restricted: true } : {}), ...cellConversionOf(doc, column, board), updatedAt: iso(doc.updatedAt) });
// Every requested column is present, so each row of a table has the same shape.
function recordToExternal(doc, board, columns, restricted = null) {
  const values = {}, hidden = [];
  for (const column of columns) {
    if (restricted?.has(column.key)) { values[column.key] = null; hidden.push(column.key); } else values[column.key] = cellValue(doc, column, board);
  }
  // workspaceId: the board's (the record's stored copy can lag a board move; P4-0).
  return { id: hex(doc._id), workspaceId: hex(board?.workspaceId ?? doc.workspaceId), boardId: hex(doc.boardId), groupId: doc.groupId ?? null, position: doc.position, archived: Boolean(doc.archived), values, ...(hidden.length ? { restricted: hidden } : {}), createdAt: iso(doc.createdAt), updatedAt: iso(doc.updatedAt), version: doc.version };
}

// ---- Record pages. Two fixed orders, neither of which changes when other rows are added, edited, moved or removed:
//   every record   by ID, oldest first: a complete read returns each record once
//   updatedSince   by last change, then ID: a row edited during the read comes again later (so keep the last copy of each ID)
function encodeCursor(boardId, record, byUpdated) {
  return Buffer.from(JSON.stringify({ b: hex(boardId), i: hex(record._id), ...(byUpdated ? { u: iso(record.updatedAt) } : {}) })).toString("base64url");
}
function decodeCursor(textValue, boardId, byUpdated) {
  const invalid = () => fail("cursor isn't valid for this request. Start again from the first page, with the same filters.");
  if (textValue.length > 300 || !/^[A-Za-z0-9_-]+$/.test(textValue)) invalid();
  let data;
  try { data = JSON.parse(Buffer.from(textValue, "base64url").toString("utf8")); } catch { invalid(); }
  if (data === null || typeof data !== "object" || data.b !== hex(boardId) || typeof data.i !== "string" || byUpdated !== (data.u !== undefined)) invalid();
  let id;
  try { id = parseId(data.i); } catch { invalid(); }
  if (!byUpdated) return { id };
  const updatedAt = typeof data.u === "string" ? new Date(data.u) : null;
  if (!updatedAt || Number.isNaN(updatedAt.getTime())) invalid();
  return { id, updatedAt };
}
// ?columns=a,b → those columns in board order. Each must be a column of this board, so nothing from the request ever reaches a query
// except a key the board itself holds.
function parseColumns(raw, board) {
  const text = queryString(raw, "columns");
  if (text === undefined) return null;
  if (text.length > 25000) fail("columns lists too many column IDs.");
  const wanted = new Set(text.split(","));
  for (const id of wanted) if (!isSafeKey(id) || !board.columns.some((c) => c.key === id)) fail(`"${String(id).slice(0, 60)}" isn't a column of this board.`);
  return board.columns.filter((c) => wanted.has(c.key));
}
// Only the fields a response uses, so a request for one column doesn't read whole records.
const projectionFor = (columns) => ({ workspaceId: 1, boardId: 1, groupId: 1, position: 1, archived: 1, createdAt: 1, updatedAt: 1, version: 1, ...Object.fromEntries(columns.map((c) => [`values.${c.key}`, 1])) });

function parseRecordQuery(query, board, extra = []) {
  allowOnly(query, ["limit", "cursor", "groupId", "includeArchived", "updatedSince", ...extra], "the query");
  const limitText = queryString(query.limit, "limit");
  if (limitText !== undefined && (!/^\d{1,4}$/.test(limitText) || Number(limitText) < 1 || Number(limitText) > PAGE.maxLimit)) fail(`limit must be a whole number from 1 to ${PAGE.maxLimit}.`);
  const groupId = queryString(query.groupId, "groupId");
  if (groupId !== undefined && groupId !== "none" && !board.groups.some((g) => g.id === groupId)) fail("groupId isn't a group of this board.");
  const includeArchived = queryString(query.includeArchived, "includeArchived");
  if (includeArchived !== undefined && !["true", "false"].includes(includeArchived)) fail("includeArchived must be true or false.");
  const sinceText = queryString(query.updatedSince, "updatedSince");
  const updatedSince = sinceText === undefined ? null : new Date(sinceText);
  if (updatedSince && (Number.isNaN(updatedSince.getTime()) || !/^\d{4}-\d{2}-\d{2}T/.test(sinceText))) fail("updatedSince must be an ISO 8601 date and time, such as 2026-01-31T12:00:00Z.");
  const byUpdated = Boolean(updatedSince);
  const cursor = queryString(query.cursor, "cursor");
  return { limit: limitText === undefined ? PAGE.defaultLimit : Number(limitText), byUpdated, updatedSince, after: cursor === undefined || cursor === "" ? null : decodeCursor(cursor, board._id, byUpdated), filter: { ...(includeArchived === "true" ? {} : { archived: false }), ...(groupId === undefined ? {} : { groupId: groupId === "none" ? null : groupId }) } };
}

function bearerToken(req) {
  const header = req.get("authorization");
  if (!header) throw new ApiError(401, "UNAUTHENTICATED", "Send an API token: Authorization: Bearer <token>.");
  const match = /^Bearer ([^\s]+)$/.exec(header);
  if (!match) throw new ApiError(401, "INVALID_TOKEN", "This API token isn't valid.");
  return match[1];
}
// The address the client connected from: only for counting failed attempts, and never stored.
const clientKey = (req) => String(req.get("x-forwarded-for") || req.ip || "unknown").split(",")[0].trim().slice(0, 64);

// ---- Shared by every token-authenticated API (this one and routes/external-fabric.js).
// The method (GET/HEAD only), HTTPS in production, and no token in the query string. Sets Cache-Control: no-store.
// writeMethodOf (the board API only): path → the one other method that path accepts (its write route), or null. A request using it
// is marked req.apiWrite = true; every other method stays 405 (OPTIONS included: there is no CORS). The Fabric API passes none,
// so it stays GET/HEAD only.
function readOnlyGuard({ environment = "development", writeMethodOf: writeOf = null } = {}) {
  return (req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (req.method !== "GET" && req.method !== "HEAD") {
      const writeMethod = writeOf ? writeOf(req.path) : null;
      if (!writeMethod || req.method !== writeMethod) { res.set("Allow", writeMethod ? `GET, HEAD, ${writeMethod}` : "GET, HEAD"); return sendError(res, 405, "METHOD_NOT_ALLOWED", writeMethod ? "This method isn't accepted here." : "This API is read-only."); }
      req.apiWrite = true;
    }
    // Railway's edge ends TLS and forwards the original scheme; a direct connection to the app isn't encrypted at all.
    if (environment === "production") {
      if (String(req.get("x-forwarded-proto") || "").split(",")[0].trim() !== "https") return sendError(res, 403, "HTTPS_REQUIRED", "Use https:// for this API.");
      res.set("Strict-Transport-Security", "max-age=31536000");
    }
    // A token in a URL ends up in logs and browser history, so it isn't accepted even alongside a valid header.
    if (Object.entries(req.query).some(([name, value]) => TOKEN_QUERY_NAMES.has(name.toLowerCase()) || LOOKS_LIKE_TOKEN.test(String(value)))) return sendError(res, 400, "TOKEN_IN_QUERY", "Don't put API tokens in the URL. Send the Authorization header, and if this token has been shared, revoke it.");
    return next();
  };
}
// The bearer token's document (tokens.verify: existence, secret, revocation, expiry), or null once a 429 has been sent because
// this address has failed too often. Other refusals are thrown (401).
async function verifiedToken(req, res, { tokens, failures }) {
  res.set("WWW-Authenticate", "Bearer");
  let doc;
  try { doc = await tokens.verify(bearerToken(req)); }
  catch (error) {
    if (error instanceof ApiError && error.status === 401 && !failures(clientKey(req)).allowed) { sendError(res, 429, "RATE_LIMITED", "Too many failed attempts. Wait a minute and try again."); return null; }
    throw error;
  }
  res.removeHeader("WWW-Authenticate");
  return doc;
}
// Counts this request against the token's limit and sets the X-RateLimit-* headers. False once a 429 has been sent.
// what: "requests" (reads, and the Fabric API) or "writes" (the write limiter of the board API).
function withinTokenLimit(res, { limiter, tokens, doc, what = "requests" }) {
  const usage = limiter(doc.publicId);
  res.set({ "X-RateLimit-Limit": String(usage.limit), "X-RateLimit-Remaining": String(usage.remaining), "X-RateLimit-Reset": String(usage.resetSeconds) });
  if (usage.allowed) return true;
  tokens.auditOnce(doc, "token.rate_limited", what === "writes" ? "over the write limit" : "over the request limit");
  res.set("Retry-After", String(usage.resetSeconds));
  sendError(res, 429, "RATE_LIMITED", `This API token is limited to ${usage.limit} ${what} per minute. Wait ${usage.resetSeconds} seconds and try again.`);
  return false;
}

// failures: optionally a failed-attempt limiter shared with another token API (routes/external-fabric.js), so that both count
// against the same budget per address.
// Writes (all optional; without them the write routes answer 403 WRITE_DISABLED, as with the switch off):
//   write     config.apiTokens.write: { enabled, ratePerMinute, maxBodyBytes, boardIds } (JARC_FEATURE_API_WRITE and its limits;
//             boardIds, the restricted-writes list, is enforced by tokens.authorizeWrite and tokens.requireWriteBoard)
//   services  the data layer's services: records (the write path) and idempotency (runCreate, read at request time)
//   access    the app's Access; features.connectBoards and relations as for the session API (routes/resources.js)
//   writeRunning  how many writes may run at once per key (default 2; excess → 429 at once)
function externalApiRoutes({ tokens, repos, environment = "development", rate = RATE, failedAuth = FAILED_AUTH, failures = windowLimiter(failedAuth), write = null, services = null, access = null, features = { connectBoards: false }, relations = null, writeRunning = null, exportLimits = null, exportSlots = null }) {
  const router = express.Router();
  const limiter = windowLimiter(rate);
  const send = (res, body) => res.status(200).json(body);
  const writeConfig = { ...WRITE_DEFAULTS, ...(write || {}) };
  const writesOn = () => Boolean(writeConfig.enabled && services?.records && access);
  const writeLimiter = windowLimiter({ perWindow: writeConfig.ratePerMinute, windowMs: 60 * 1000 });
  const running = writeRunning || inFlightLimiter({ perKey: writeConfig.inFlightPerKey, global: 200, queueMs: 0, maxQueuedPerKey: 0, maxQueued: 0 });
  // R7 integration: the same Connect rules as the session API (routes/resources.js): C3.0-a broken and C3.0-b archived (no NEW link
  // to an archived board or record) only while Connect is on; and the same single link writer (services/record-writes.js
  // connectLinkWriter), so a link written through a key updates the recordLinks index in the record's own transaction, in the
  // board's turn of R4's queue. With Connect off: no writer, and Connect values are refused before (checkValues).
  const connectOn = Boolean(features?.connectBoards);
  const related = services?.records ? new RelatedService({ repos: services.records.repos, access, relations, broken: connectOn, archived: connectOn }) : null;
  const linkWriter = connectLinkWriter({ services, features: { connectBoards: connectOn }, relations });
  const writes = services?.records && access ? recordWrites({ services, access, related, features: { connectBoards: connectOn }, linkWriter }) : null;
  const writeParser = express.json({ limit: writeConfig.maxBodyBytes, strict: true, inflate: false, type: "application/json" });

  router.use(readOnlyGuard({ environment, writeMethodOf }));

  router.use(async (req, res, next) => {
    const doc = await verifiedToken(req, res, { tokens, failures });
    if (!doc) return undefined;
    // Writes count against their own limit per key (reads keep theirs), and only while writing is on.
    if (req.apiWrite) {
      if (!writesOn()) throw new ApiError(403, "WRITE_DISABLED", "Writing through the JARC API is switched off on this server.");
      if (!withinTokenLimit(res, { limiter: writeLimiter, tokens, doc, what: "writes" })) return undefined;
    } else if (!withinTokenLimit(res, { limiter, tokens, doc })) return undefined;
    // Refuses when the owner has lost access to every workspace of the token, whatever the token says; otherwise names the
    // token's workspaces the owner can read right now. Only those are ever reached.
    const { workspaceIds } = await tokens.authorize(doc);
    await tokens.recordUse(doc);
    req.apiToken = { doc, boardIds: new Set(doc.boardIds.map(hex)), workspaceIds: new Set(workspaceIds.map(hex)), workspaceList: workspaceIds };
    if (!req.apiWrite) return next();
    // A read-only key is refused before its body is read (tokens.authorizeWrite checks this again with everything else).
    if (!Array.isArray(doc.scopes) || !doc.scopes.includes("records.write")) {
      tokens.auditOnce(doc, "api_token.write.refused", "INSUFFICIENT_SCOPE");
      throw new ApiError(403, "INSUFFICIENT_SCOPE", "This API key is read-only. Create a key with \"Read and write records\" to write.");
    }
    const release = await running(doc.publicId);
    if (!release) {
      res.set("Retry-After", "1");
      return sendError(res, 429, "RATE_LIMITED", `This API key may run at most ${writeConfig.inFlightPerKey} writes at once. Wait for one to finish and try again.`);
    }
    res.once("finish", release);
    res.once("close", release);
    if (!req.is("application/json")) return sendError(res, 415, "UNSUPPORTED_MEDIA_TYPE", "Send the body as JSON, with Content-Type: application/json.");
    return writeParser(req, res, next);
  });

  const noQuery = (req) => allowOnly(req.query, [], "the query");
  const archivedOnly = (req) => allowOnly(req.query, ["includeArchived"], "the query");
  const wantsArchived = (req) => {
    const value = queryString(req.query.includeArchived, "includeArchived");
    if (value !== undefined && !["true", "false"].includes(value)) fail("includeArchived must be true or false.");
    return value === "true";
  };
  const missing = (what) => new ApiError(404, "NOT_FOUND", `This ${what} doesn't exist or this token can't reach it.`);
  // One of the token's workspaces that its owner can read now (and not archived, unless asked for), or null.
  const tokenWorkspace = async (req, workspaceId) => {
    if (!workspaceId || !req.apiToken.workspaceIds.has(hex(workspaceId))) return null;
    const workspace = await repos.workspaces.findById(workspaceId);
    return workspace && (!workspace.archived || wantsArchived(req)) ? workspace : null;
  };
  // A board this token covers. Scope is checked before anything is loaded, and against where the board is NOW: it must still be in
  // one of the token's workspaces, and one its owner can read.
  const scopedBoard = async (req, boardId) => {
    const { boardIds } = req.apiToken;
    if (!boardIds.has(hex(boardId))) throw missing("board");
    const board = await repos.boards.findById(boardId);
    if (!board || (board.archived && !wantsArchived(req)) || !await tokenWorkspace(req, board.workspaceId)) throw missing("board");
    return board;
  };
  const boardParam = (req) => parseId(req.params.boardId, "boardId");
  // Connect columns of `board` whose linked board this token can't read (api/serialize.js connectRestrictions); each linked
  // board is looked up once per request.
  const restrictedFor = (req, board) => {
    const seen = req.apiToken.linkedBoards || (req.apiToken.linkedBoards = new Map());
    return connectRestrictions(board, async (id) => {
      if (!seen.has(id)) {
        seen.set(id, (async () => {
          if (!/^[0-9a-f]{24}$/i.test(id) || !req.apiToken.boardIds.has(id.toLowerCase())) return false;
          const target = await repos.boards.findById(parseId(id, "boardId"));
          return Boolean(target && req.apiToken.workspaceIds.has(hex(target.workspaceId)));
        })());
      }
      return seen.get(id);
    });
  };

  // workspaceId stays the token's first (or only) workspace, as before; workspaceIds lists every workspace it was issued for.
  // Members-only metadata privacy (owner decision 2026-12-01, EM plan 53 §12.6): a LISTED workspace this key can't reach now
  // (outside its authorized scope: tokens.authorize) is left out, and so is the ID of every board now stored in such a workspace.
  // Nothing listed: exactly as before, no extra read.
  router.get("/me", async (req, res) => {
    noQuery(req);
    const { doc } = req.apiToken;
    const listed = tokens.access?.membersOnlyIds?.size > 0 ? (id) => typeof id === "string" && tokens.access.membersOnlyWorkspace(id) && !req.apiToken.workspaceIds.has(id) : null; // id: hex text
    let workspaceIds = workspacesOf(doc).map(hex), boardIds = doc.boardIds.map(hex), first = hex(doc.workspaceId);
    if (listed) {
      workspaceIds = workspaceIds.filter((id) => !listed(id));
      if (listed(first)) first = workspaceIds[0] ?? null;
      const where = new Map((await repos.boards.findSummariesByIds(doc.boardIds)).map((b) => [hex(b._id), hex(b.workspaceId)]));
      boardIds = boardIds.filter((id) => !where.has(id) || !listed(where.get(id)));
    }
    send(res, { token: { id: hex(doc._id), name: doc.name, scopes: [...doc.scopes], access: accessOf(doc.scopes), workspaceId: first, workspaceIds, boardIds, createdAt: iso(doc.createdAt), expiresAt: iso(doc.expiresAt) } });
  });

  router.get("/workspaces", async (req, res) => {
    archivedOnly(req);
    const workspaces = await Promise.all(req.apiToken.workspaceList.map((id) => tokenWorkspace(req, id)));
    send(res, { items: workspaces.filter(Boolean).map(workspaceToExternal) });
  });

  router.get("/workspaces/:workspaceId/boards", async (req, res) => {
    const workspaceId = parseId(req.params.workspaceId, "workspaceId");
    archivedOnly(req);
    const { doc } = req.apiToken;
    if (!await tokenWorkspace(req, workspaceId)) throw missing("workspace");
    const boards = (await repos.boards.findManyInWorkspace(workspaceId, doc.boardIds)).filter((b) => !b.archived || wantsArchived(req));
    send(res, { items: await Promise.all(boards.map(async (b) => boardSummary(b, await repos.records.countActive(b._id)))) });
  });

  router.get("/boards/:boardId", async (req, res) => {
    const id = boardParam(req);
    archivedOnly(req);
    const board = await scopedBoard(req, id);
    send(res, { board: { ...boardSummary(board, await repos.records.countActive(board._id)), columns: columnsOf(board), groups: groupsOf(board) } });
  });
  router.get("/boards/:boardId/columns", async (req, res) => {
    const id = boardParam(req);
    archivedOnly(req);
    send(res, { items: columnsOf(await scopedBoard(req, id)) });
  });
  router.get("/boards/:boardId/groups", async (req, res) => {
    const id = boardParam(req);
    archivedOnly(req);
    send(res, { items: groupsOf(await scopedBoard(req, id)) });
  });

  // A column of this board, or 404 (a deleted column included).
  const columnParam = (req, board) => {
    if (!isSafeKey(req.params.columnId)) fail("columnId is not a valid column ID.");
    const column = board.columns.find((c) => c.key === req.params.columnId);
    if (!column) throw missing("column");
    return column;
  };
  const pageOf = async (board, query, columns) => {
    const { limit, byUpdated, updatedSince, after, filter } = query;
    const page = await repos.records.listForExternalApi(board._id, { limit, byUpdated, updatedSince, after, filter, projection: projectionFor(columns), maxTimeMS: QUERY_TIME_MS });
    // complete (additive, P12): true exactly when this is the last page of the query (no nextCursor).
    return { items: page.items, pagination: { limit, hasMore: page.hasMore, nextCursor: page.hasMore ? encodeCursor(board._id, page.items.at(-1), byUpdated) : null, complete: !page.hasMore } };
  };

  router.get("/boards/:boardId/columns/:columnId", async (req, res) => {
    const board = await scopedBoard(req, boardParam(req));
    archivedOnly(req);
    const column = columnParam(req, board);
    send(res, { column: { boardId: hex(board._id), ...columnsOf(board).find((c) => c.id === column.key) } });
  });
  router.get("/boards/:boardId/columns/:columnId/values", async (req, res) => {
    const board = await scopedBoard(req, boardParam(req));
    const column = columnParam(req, board);
    const { items, pagination } = await pageOf(board, parseRecordQuery(req.query, board), [column]);
    const restricted = await restrictedFor(req, board);
    send(res, { items: items.map((r) => cellToExternal(r, column, board, restricted)), pagination });
  });

  // Complete mode (P12): every record of the query as NDJSON, in bounded batches (routes/board-export.js). The same scope,
  // columns, restricted columns and record shape as /records below; counts once against this token's request limit.
  // During a long export the token is checked again every few batches (board-export.js accessHolds): still valid (revocation,
  // expiry), its owner's current workspaces (members-only included), and the board still in its scope (scopedBoard). Neither the
  // rate limit nor the usage metadata is touched.
  const recheckExport = async (req, board) => {
    const doc = await tokens.verify(bearerToken(req));
    const { workspaceIds } = await tokens.authorize(doc);
    req.apiToken = { ...req.apiToken, doc, boardIds: new Set(doc.boardIds.map(hex)), workspaceIds: new Set(workspaceIds.map(hex)), workspaceList: workspaceIds };
    await scopedBoard(req, board._id);
    return true;
  };
  router.get("/boards/:boardId/records/export", boardExportHandler({ repos, scopedBoard, boardParam, parseRecordQuery, parseColumns, restrictedFor, recordToExternal, encodeCursor, projectionFor, queryTimeMs: QUERY_TIME_MS, recheck: recheckExport, limits: exportLimits || {}, ...(exportSlots ? { slots: exportSlots } : {}) }));
  router.get("/boards/:boardId/records", async (req, res) => {
    const board = await scopedBoard(req, boardParam(req));
    const query = parseRecordQuery(req.query, board, ["columns"]);
    const columns = parseColumns(req.query.columns, board) || board.columns;
    const { items, pagination } = await pageOf(board, query, columns);
    const restricted = await restrictedFor(req, board);
    send(res, { items: items.map((r) => recordToExternal(r, board, columns, restricted)), pagination });
  });
  router.get("/boards/:boardId/records/:recordId/columns/:columnId", async (req, res) => {
    const board = await scopedBoard(req, boardParam(req));
    const recordId = parseId(req.params.recordId, "recordId");
    archivedOnly(req);
    const column = columnParam(req, board);
    const record = await repos.records.findById(recordId);
    if (!record || !record.boardId.equals(board._id) || (record.archived && !wantsArchived(req))) throw missing("record");
    send(res, { value: cellToExternal(record, column, board, await restrictedFor(req, board)) });
  });

  router.get("/records/:recordId", async (req, res) => {
    const id = parseId(req.params.recordId, "recordId");
    archivedOnly(req);
    const record = await repos.records.findById(id);
    // Scope comes from the record's BOARD, where it is now (scopedBoard), never from the record's workspace copy (P4-0).
    if (!record || (record.archived && !wantsArchived(req)) || !req.apiToken.boardIds.has(hex(record.boardId))) throw missing("record");
    const board = await scopedBoard(req, record.boardId).catch((error) => { throw error instanceof ApiError && error.status === 404 ? missing("record") : error; });
    send(res, { record: recordToExternal(record, board, board.columns, await restrictedFor(req, board)) });
  });

  // ---- Writes. The order of every write: the key's scope over the board (404 when outside it, as for reads), then
  // tokens.authorizeWrite (records.write, the switch, the board in the key, the owner's current write access: 403), then the body's
  // fields and values, then the session write path as the owner (services/record-writes.js).
  const writeBody = (req, allowed) => { const body = requireBody(req.body); allowOnly(body, allowed, "the body"); return body; };
  const expectedVersionOf = (body) => {
    if (body.expectedVersion === undefined) fail("expectedVersion is required: the record's version as this API last returned it.");
    return version(body.expectedVersion);
  };
  // Values a key may write: existing columns of supported types; status / dropdown / priority labels the column already offers
  // (no option is ever added); People only as "user:<JARC user ID>" (the record service then requires real, assignable users).
  const checkValues = (board, values) => {
    if (!isObject(values)) fail("values must be an object keyed by column ID.");
    const groupKey = groupColumnOf(board.columns)?.key;
    for (const [key, value] of Object.entries(values)) {
      const column = isSafeKey(key) ? board.columns.find((c) => c.key === key) : null;
      if (!column) fail(`"${String(key).slice(0, 40)}" isn't a column of this board.`);
      const name = column.label || column.key;
      if (key === groupKey || column.type === "group") fail(`Set the record's group with groupId, not values.${key}.`);
      const connectOff = column.type === "connect" && !features?.connectBoards;
      if (connectOff || (column.type !== "connect" && !WRITABLE_TYPES.has(column.type))) {
        throw new ApiError(400, "UNSUPPORTED_COLUMN", connectOff ? `"${name}" is a Connect column: links can't be written while Connect is switched off.` : `"${name}" is a ${column.type} column, which can't be written through the API.`, { columnId: column.key, type: column.type });
      }
      if (value === null || value === "") continue;
      const items = Array.isArray(value) ? value : [value];
      if (OPTION_TYPES.includes(column.type)) {
        const options = effectiveOptions(column);
        for (const item of items) if (typeof item !== "string" || !options.includes(item)) fail(`"${String(item).slice(0, 60)}" isn't an option of "${name}". The API doesn't add options: use one of the column's options exactly.`);
      }
      if (column.type === "owner") for (const item of items) if (typeof item !== "string" || !USER_REF.test(item)) fail(`People in "${name}" must be given as "user:<JARC user ID>".`);
    }
  };
  // tokens.authorizeWrite(doc, board, operation) → { actor, board, role }: the owner as a session-equivalent actor with their
  // current MEMBER access to this board (access.board) on a board that isn't read-only, re-read now. It audits nothing, so its
  // refusals (403) are audited here (throttled per key and code). The actor is never a system administrator here, and always
  // carries via: the key.
  const writer = async (req, board, operation) => {
    const { doc } = req.apiToken;
    let authorized;
    try { authorized = await tokens.authorizeWrite(doc, board, operation); }
    catch (error) { if (error instanceof ApiError && error.status === 403) tokens.auditOnce(doc, "api_token.write.refused", error.code); throw error; }
    const { actor } = authorized;
    const via = actor?.via?.kind === "api_token" ? actor.via : { kind: "api_token", tokenId: doc._id, tokenName: doc.name };
    return { actor: { ...actor, isSystemAdmin: false, via }, via, board: authorized.board || board };
  };
  // Restricted writes, again at the write point: writes.update re-reads the record and its board after the checks above, so the
  // board the update actually targets is checked against the list there (afterLinks), before anything is written. A no-op
  // unless JARC_FEATURE_API_WRITE=restricted.
  const listedTarget = (req) => async (target) => {
    try { await tokens.requireWriteBoard(target); }
    catch (error) { if (error instanceof ApiError && error.status === 403) tokens.auditOnce(req.apiToken.doc, "api_token.write.refused", error.code); throw error; }
  };
  // Connect checks for a key: the owner's view of the linked board AND the board in this key (a token authorization context).
  const tokenCtx = (req, actor) => access.context(actor, { mode: "token", boardIds: req.apiToken.boardIds, workspaceIds: req.apiToken.workspaceIds });
  // The session path's refusals in this API's terms: a stale version, a column that changed under the write, and no write access.
  // COLUMN_CHANGED (proposed public contract, owner decision): the write guard's CONFLICT when a column definition moved between
  // validation and commit (a type change published, a conversion lock or a job finishing; conversion/write-guard.js). The record
  // itself did not change, so VERSION_CONFLICT ("read the record again") would be wrong, and wrong on a create. Nothing was
  // written; details.columns names the column when known. A create can be retried with the SAME Idempotency-Key.
  const writeError = (error, what) => {
    if (!(error instanceof ApiError)) return error;
    if (error.status === 409 && error.code === "CONFLICT" && error.reason === "COLUMN_CHANGED") return new ApiError(409, "COLUMN_CHANGED", "A column of this board changed (its type, or a conversion started or finished) while saving. Nothing was written. Read the board's columns again, check your values, then retry (for a create, with the same Idempotency-Key and the same body).", error.details);
    if (error.status === 409 && error.code === "CONFLICT") return new ApiError(409, "VERSION_CONFLICT", "This record has changed since that version. Read it again and retry with its current version.", error.details);
    if (error.status === 403 && (error.code === "FORBIDDEN" || error.code === "READ_ONLY_BOARD")) return new ApiError(403, "WRITE_NOT_PERMITTED", error.message);
    if (error.status === 404 && error.code === "NOT_FOUND") return missing(what);
    return error;
  };
  // A successful write adds NO entry to the key audit (apiTokenAudit): the record's own Activity ("via API key <name>") is the record
  // of the change, and the key's requestCount / lastUsedAt its usage. One entry per success would push the security entries
  // (created, revoked, refused, failed) out of API Activity's newest 200 and grow the audit by tens of thousands a day for a busy
  // key (review M1). Refused writes are still audited (api_token.write.refused, throttled per key and code).
  const writtenRecord = async (req, board, record) => recordToExternal(record, board, board.columns, await restrictedFor(req, board));
  // Connect droppedLinks (doc 42 §5, option A: "the same count" as the browser gets): { [columnId]: n }, how many stored links the
  // EXISTING tolerant write removed from each Connect cell this PATCH sent, because their linked records no longer exist; the same
  // shape as the session API (routes/resources.js withDropped). Only columns the request wrote are ever cleaned, and writing one
  // needs the linked board to be readable through this key (checkLinks: 403 otherwise), so every column ID listed is one the key
  // sent and can read, and no count covers anything it can't; never record IDs or names. Left out when nothing was removed (as the
  // session API does), and always while Connect is off. A create or an archive never drops a link (nothing is stored before a
  // create; an archive carries no values), so only PATCH reports it.
  const droppedLinksOf = (dropped) => {
    if (!connectOn || !dropped || typeof dropped !== "object") return {};
    const counts = Object.fromEntries(Object.entries(dropped).filter(([, v]) => Number.isInteger(v) && v > 0));
    return Object.keys(counts).length ? { droppedLinks: counts } : {};
  };
  // A record this key may write: on one of its boards, where the board is NOW (archived records included: they can be edited, and
  // archiving one again is a 409). An archived board is out of reach, as for reads.
  const keyRecord = async (req) => {
    const id = parseId(req.params.recordId, "recordId");
    const record = await repos.records.findById(id);
    if (!record || !req.apiToken.boardIds.has(hex(record.boardId))) throw missing("record");
    const board = await scopedBoard(req, record.boardId).catch((error) => { throw error instanceof ApiError && error.status === 404 ? missing("record") : error; });
    return { record, board };
  };

  router.post("/boards/:boardId/records", async (req, res) => {
    const id = boardParam(req);
    noQuery(req);
    const key = req.get("idempotency-key");
    if (typeof key !== "string" || !IDEMPOTENCY_KEY.test(key)) throw new ApiError(400, "IDEMPOTENCY_KEY_REQUIRED", "Send an Idempotency-Key header (1–128 letters, digits, \".\", \"_\", \":\" or \"-\"), unique for each new record. Retry with the same key to never create it twice.");
    // The key's scope first (404 outside it, as for reads); then authorizeWrite, which also checks the owner's MEMBER access and a
    // board that isn't read-only on EVERY request, before runCreate (a replay returns the stored record without the write path).
    const { actor, via, board } = await writer(req, await scopedBoard(req, id), "record.create");
    const body = writeBody(req, ["groupId", "values"]);
    if (body.values === undefined) fail("values is required.");
    const payload = { ...(body.groupId !== undefined ? { groupId: body.groupId } : {}), values: body.values };
    const idempotency = services?.idempotency;
    if (!idempotency?.runCreate) throw new ApiError(503, "SERVICE_UNAVAILABLE", "Writing records through the API isn't available right now. Try again later.");
    // An existing reservation for this key is answered BEFORE the values are checked against the board as it is now: a column or
    // option removed in between must never turn a retry into a 400 (which would lead the client to a new key and a duplicate
    // record). Same body and board: done, or pending with its record written → the stored record (200, replayed); pending with no
    // record and its lease running → 409 IN_PROGRESS + Retry-After; lease expired → runCreate takes it over and the values are
    // checked inside create (a 400 there is answered, but a taken-over reservation is kept: the earlier attempt may still write
    // its record under it). Another body or board → 409 REUSED.
    // The values are checked ONLY inside create, under the reservation, never before it: a check before reserving could see a
    // column removed while a concurrent first attempt with this key reserved and wrote, and answer 400 instead of IN_PROGRESS /
    // replay. A brand-new invalid request therefore reserves, fails inside create, and its reservation is released (nothing written).
    const tokenId = req.apiToken.doc._id;
    const ctx = tokenCtx(req, actor);
    let created;
    try {
      const existing = idempotency.preflight ? await idempotency.preflight({ tokenId, key, boardId: board._id, payload }) : null;
      if (existing?.replayed) created = existing;
      else {
        created = await runWithVia(via, () => idempotency.runCreate({ tokenId, key, boardId: board._id, payload }, async (recordId) => {
          // A 400 from here is a client error with nothing written: runCreate releases the reservation only if this request
          // created it fresh (never after a takeover).
          checkValues(board, body.values);
          try { return (await writes.create({ actor, ctx, boardId: board._id, body: { ...payload, values: { ...payload.values } }, id: recordId })).doc; }
          catch (error) { throw writeError(error, "board"); }
        }));
      }
    } catch (error) {
      if (error instanceof ApiError && error.code === "IDEMPOTENCY_IN_PROGRESS") res.set("Retry-After", String(error.retryAfter ?? 2));
      throw error;
    }
    const { replayed, record } = created;
    // The key's earlier record must be on this board (the idempotency service compares boards too; this doesn't rely on it alone).
    if (!record || hex(record.boardId) !== hex(board._id)) throw new ApiError(409, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was already used for a different request. Use a new key for a new record. If this was a retry of an earlier create, reconcile before using a new key.");
    if (replayed) res.set("Idempotency-Replayed", "true");
    res.status(replayed ? 200 : 201).json({ record: await writtenRecord(req, board, record) });
  });

  router.patch("/records/:recordId", async (req, res) => {
    noQuery(req);
    const { record, board } = await keyRecord(req);
    const { actor, via } = await writer(req, board, "record.edit");
    const body = writeBody(req, ["expectedVersion", "values"]);
    const expectedVersion = expectedVersionOf(body);
    if (body.values === undefined) fail("values is required.");
    checkValues(board, body.values);
    const ctx = tokenCtx(req, actor);
    let result;
    try { result = await runWithVia(via, () => writes.update({ actor, ctx, recordId: record._id, body: { expectedVersion, values: { ...body.values } }, afterLinks: listedTarget(req) })); }
    catch (error) { throw writeError(error, "record"); }
    send(res, { record: await writtenRecord(req, result.board, result.doc), ...droppedLinksOf(result.dropped) });
  });

  router.post("/records/:recordId/archive", async (req, res) => {
    noQuery(req);
    const { record, board } = await keyRecord(req);
    const { actor, via } = await writer(req, board, "record.archive");
    const expectedVersion = expectedVersionOf(writeBody(req, ["expectedVersion"]));
    if (record.archived) throw new ApiError(409, "ALREADY_ARCHIVED", "This record is already archived.", { currentVersion: record.version });
    const ctx = tokenCtx(req, actor);
    let result;
    try { result = await runWithVia(via, () => writes.update({ actor, ctx, recordId: record._id, body: { expectedVersion, archived: true }, afterLinks: listedTarget(req) })); }
    catch (error) { throw writeError(error, "record"); }
    send(res, { record: await writtenRecord(req, result.board, result.doc) });
  });

  router.use(apiNotFound);
  return router;
}

module.exports = { externalApiRoutes, windowLimiter, readOnlyGuard, writeMethodOf, WRITE_DEFAULTS, verifiedToken, withinTokenLimit, bearerToken, clientKey, FAILED_AUTH, columnsOf, groupsOf, boardSummary, cellToExternal, parseColumns, projectionFor, recordToExternal, connectRestrictions, PAGE, RATE, QUERY_TIME_MS };
