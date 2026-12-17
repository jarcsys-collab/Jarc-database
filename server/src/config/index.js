// Runtime configuration from environment variables.
//
// DATA_STORE selects where the API keeps data:
//   memory  (default) Stage 9 behaviour: only the transitional /api/v1/state endpoints, in server memory.
//   mongodb           Stage 10: MongoDB through the official driver. Needs MONGODB_URI and MONGODB_DB_NAME.
//
// The MongoDB connection string is a secret. It is never logged, never returned by the API, and is kept out of
// JSON.stringify and console output of the config object (non-enumerable property).
const { parseAdminPolicy } = require("../auth/admin-policy");
const ENVIRONMENTS = ["development", "test", "production"];
const DATA_STORES = ["memory", "mongodb"];

// The Atlas cluster is shared with another JARC application that has its own database on the same cluster.
// JARC Database only ever uses this database; any other name stops startup.
const JARC_DB_NAME = "jarc_database";

class ConfigError extends Error {
  constructor(message) { super(message); this.name = "ConfigError"; }
}

function loadConfig(env = process.env) {
  const nodeEnv = ENVIRONMENTS.includes(env.NODE_ENV) ? env.NODE_ENV : "development";
  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError("PORT must be a whole number between 0 and 65535.");

  const dataStore = env.DATA_STORE ? env.DATA_STORE : "memory";
  if (!DATA_STORES.includes(dataStore)) throw new ConfigError(`DATA_STORE must be one of: ${DATA_STORES.join(", ")}.`);

  // Checked whenever it is set, in every mode, so a wrong database name can never reach the driver.
  if (env.MONGODB_DB_NAME !== undefined && env.MONGODB_DB_NAME !== "") assertJarcDatabaseName(env.MONGODB_DB_NAME);

  let mongo = null;
  if (dataStore === "mongodb") {
    const missing = ["MONGODB_URI", "MONGODB_DB_NAME"].filter((name) => !env[name]);
    if (missing.length) throw new ConfigError(`DATA_STORE=mongodb needs ${missing.join(" and ")} in the backend environment (never in site/ or Git).`);
    assertMongoUri(env.MONGODB_URI);
    mongo = Object.freeze(Object.defineProperty({ dbName: env.MONGODB_DB_NAME }, "uri", { value: env.MONGODB_URI, enumerable: false }));
  }

  // Files columns: the most all attachments together may use in the database (MB). Optional; default 300 MB, which
  // keeps a free 512 MB Atlas cluster from being filled by uploads.
  let maxFileStorageMb = 300;
  if (env.ATTACHMENTS_MAX_TOTAL_MB !== undefined && env.ATTACHMENTS_MAX_TOTAL_MB !== "") {
    if (!/^\d{1,7}$/.test(env.ATTACHMENTS_MAX_TOTAL_MB) || Number(env.ATTACHMENTS_MAX_TOTAL_MB) < 1) throw new ConfigError("ATTACHMENTS_MAX_TOTAL_MB must be a whole number of megabytes (1 or more).");
    maxFileStorageMb = Number(env.ATTACHMENTS_MAX_TOTAL_MB);
  }
  const preAuth = nodeEnv !== "production";
  const { authMode, entra } = loadAuthConfig(env, nodeEnv, dataStore);
  const accessPolicy = loadAccessPolicy(env);
  const betaOpenEditing = loadBetaOpenEditing(env);
  const accounts = loadAccountConfig(env, nodeEnv, authMode, entra);
  const adminPolicy = parseAdminPolicy(env, { tenantId: entra?.tenantId || null, superAdminObjectId: accounts.superAdmin?.objectId || null, ErrorClass: ConfigError });
  const membersOnly = loadMembersOnlyConfig(env);
  return Object.freeze({
    nodeEnv,
    port,
    host: env.HOST || "127.0.0.1",
    dataStore,
    mongo,
    authMode,
    entra,
    // role_based | development_shared (an unknown ACCESS_POLICY stops startup; see loadAccessPolicy).
    accessPolicy,
    // Account Management (Phase M4.3, see auth/accounts.js): { mode, superAdmin }.
    accounts,
    // JARC_ADMIN_POLICY + JARC_ADMIN_OIDS (auth/admin-policy.js): { mode: claim | observe | list, ... }. Unset: claim (today).
    adminPolicy,
    // JARC_MEMBERS_ONLY_WORKSPACE_IDS + JARC_MEMBERS_ONLY_TOKEN_ISSUANCE (auth/access.js): { workspaceIds, tokenIssuance }.
    // Unset: no workspace listed (today), issuance "off".
    membersOnly,
    maxFileStorageBytes: maxFileStorageMb * 1024 * 1024,
    attachments: loadAttachmentConfig(env, nodeEnv),
    monday: loadMondayConfig(env),
    // Google Drive attachment storage: off unless GOOGLE_DRIVE_ENABLED=true (integrations/google-drive/service.js).
    googleDrive: loadGoogleDriveConfig(env, nodeEnv, authMode),
    // Machine Installation Database attachment import: a temporary, off-by-default server-side migration run.
    midAttachments: loadMidAttachmentsConfig(env),
    // Search index (services/record-search-index.js): off, shadow or on. Unset: off, which writes nothing.
    recordSearch: loadRecordSearchMode(env),
    // Record search engine (services/search-engines/): { mode: regex | shadow | atlas, atlasIndex, shadowSamplePercent }.
    // Unset: regex, exactly the regular search. shadow and atlas read the recordSearch copy, so they need RECORD_SEARCH_INDEX.
    recordSearchEngine: loadRecordSearchEngine(env),
    // Optional features, each with its own switch: { nativeForms, spreadsheetImports }. Off in production unless turned on.
    features: loadFeatureSwitches(env, nodeEnv),
    // Mirror column scope (doc 35 §9.3, D-35-2): { mode: read | off | workspaces | on, workspaceIds }. Unset: read (today).
    mirrorColumns: parseMirrorColumns(env.JARC_MIRROR_COLUMNS),
    // Column conversion engine kill switch: { enabled }. Off unless JARC_FEATURE_COLUMN_CONVERSION=true (see loadColumnConversion).
    columnConversion: loadColumnConversion(env),
    // API tokens for other systems: { enabled, perMinute } and a key kept out of logs and inspection.
    apiTokens: loadApiTokenConfig(env, authMode),
    // Fabric Data (read-only sales data from a separate MongoDB, src/fabric/): off everywhere unless JARC_FEATURE_FABRIC_DATA=true.
    fabricData: loadFabricDataConfig(env, authMode),
    // Employee Management (JARC administration, read-only people directory, src/employees/): off unless JARC_FEATURE_EMPLOYEES=true.
    employees: loadEmployeeConfig(env, authMode),
    // System Health viewers (routes/system-health.js): a redacted, read-only System Health for the listed people.
    systemHealth: loadSystemHealthConfig(env, authMode),
    // Requests slower than this are logged by route pattern (middleware/slow-requests.js). 0 turns it off.
    slowRequestMs: loadSlowRequestMs(env),
    // MongoDB commands at least this slow are listed on the System Health page (monitoring/monitor.js). Unset: 500.
    slowCommandMs: loadSlowCommandMs(env),
    // TEMPORARY beta collaboration (see auth/access.js). "true" turns it on; anything but true/false/unset stops startup.
    betaOpenEditing,
    // GET/PUT /api/v1/state is a transitional development endpoint with no authentication. Never in production.
    enableDevStateApi: preAuth,
    // AUTH_MODE=dev: the resource API attributes every change to the fixed development user (DEVELOPMENT / PRE-AUTH).
    // Only outside production, and only with MongoDB.
    enableDevResourceApi: preAuth && dataStore === "mongodb" && authMode === "dev"
  });
}

function loadSlowRequestMs(env) {
  if (env.SLOW_REQUEST_MS === undefined || env.SLOW_REQUEST_MS === "") return 2000;
  if (!/^\d{1,6}$/.test(env.SLOW_REQUEST_MS)) throw new ConfigError("SLOW_REQUEST_MS must be a whole number of milliseconds (0 turns it off).");
  return Number(env.SLOW_REQUEST_MS);
}

function loadSlowCommandMs(env) {
  if (env.MONGO_SLOW_COMMAND_MS === undefined || env.MONGO_SLOW_COMMAND_MS === "") return 500;
  if (!/^\d{1,6}$/.test(env.MONGO_SLOW_COMMAND_MS) || Number(env.MONGO_SLOW_COMMAND_MS) < 1) throw new ConfigError("MONGO_SLOW_COMMAND_MS must be a whole number of milliseconds, at least 1.");
  return Number(env.MONGO_SLOW_COMMAND_MS);
}

// JARC_FEATURE_FORMS, JARC_FEATURE_IMPORTS: true or false; anything else stops startup rather than being guessed. Unset means off
// in production and on elsewhere. While off, the feature's API paths don't exist (app.js), its screens are hidden, the import
// worker doesn't run and its database collections aren't created. Stored forms and imports are kept and return when it's on again.
// JARC_FEATURE_PERSONAL_VIEWS: new personal saved views (stored apart from boards). JARC_FEATURE_CONNECT_BOARDS: new Connect and
// Mirror columns. While off, existing ones keep working (personal views stay private) but no new ones can be made.
const FEATURE_SWITCHES = Object.freeze({ nativeForms: "JARC_FEATURE_FORMS", spreadsheetImports: "JARC_FEATURE_IMPORTS", personalViews: "JARC_FEATURE_PERSONAL_VIEWS", connectBoards: "JARC_FEATURE_CONNECT_BOARDS" });
function loadFeatureSwitches(env, nodeEnv) {
  const out = {};
  for (const [feature, name] of Object.entries(FEATURE_SWITCHES)) {
    const value = env[name];
    if (value !== undefined && value !== "" && value !== "true" && value !== "false") throw new ConfigError(`${name} must be true or false.`);
    out[feature] = value === undefined || value === "" ? nodeEnv !== "production" : value === "true";
  }
  return Object.freeze(out);
}

// JARC_MIRROR_COLUMNS (doc 35 §9.3, D-35-2): where Mirror columns work. It never enables Mirror CONFIGURATION on its own: the
// effective permission is the code constant MIRROR_CONFIG_ENABLED (services/related-service.js, false until the reviewed Mirror v1
// release) AND this value. Stored columns are never modified by any value.
//   unset / empty / read     read: stored Mirrors read as today; new / changed Mirror columns refused (mirror-not-available)
//   off                      emergency: no Mirror value is worked out (/related: unavailable mirror-off); changes refused
//   workspaces:<id>[,<id>…]  only where the CURRENT host board AND the linked (source) board are both in these workspaces: up to 10
//                            distinct lower-case 24-hex workspace IDs, comma-separated, no spaces. Elsewhere: unavailable
//                            mirror-out-of-scope at read, refused (mirror-not-available) at configuration
//   on                       everywhere (configuration still needs the code constant)
// Anything else (upper case, spaces, an empty / malformed / duplicate / over-long list) stops startup. Logs name the mode only.
const MIRROR_MODES = Object.freeze(["read", "off", "workspaces", "on"]);
const MIRROR_WORKSPACES_MAX = 10;
function parseMirrorColumns(value) {
  if (value === undefined || value === "" || value === "read") return Object.freeze({ mode: "read", workspaceIds: Object.freeze([]) });
  const bad = () => new ConfigError("JARC_MIRROR_COLUMNS must be unset, read, off, on, or workspaces:<id>[,<id>…] (up to 10 distinct lower-case 24-hex workspace IDs, no spaces).");
  if (typeof value !== "string") throw bad();
  if (value === "off" || value === "on") return Object.freeze({ mode: value, workspaceIds: Object.freeze([]) });
  const m = /^workspaces:([0-9a-f]{24}(?:,[0-9a-f]{24})*)$/.exec(value);
  if (!m) throw bad();
  const ids = m[1].split(",");
  if (ids.length > MIRROR_WORKSPACES_MAX || new Set(ids).size !== ids.length) throw bad();
  return Object.freeze({ mode: "workspaces", workspaceIds: Object.freeze(ids) });
}
// The same rule for an already-parsed value handed to createApp (tests, server.js): → the frozen value, or throws.
function normalizeMirrorColumns(option) {
  if (option === undefined || option === null) return parseMirrorColumns(undefined);
  const ok = typeof option === "object" && !Array.isArray(option) && Object.keys(option).every((k) => k === "mode" || k === "workspaceIds") && MIRROR_MODES.includes(option.mode);
  if (!ok) throw new ConfigError("mirrorColumns must be { mode: read | off | workspaces | on, workspaceIds }.");
  if (option.mode === "read") return parseMirrorColumns(undefined);
  if (option.mode !== "workspaces") { if (option.workspaceIds !== undefined && !(Array.isArray(option.workspaceIds) && !option.workspaceIds.length)) throw new ConfigError("mirrorColumns: workspaceIds only with mode workspaces."); return parseMirrorColumns(option.mode); }
  if (!Array.isArray(option.workspaceIds) || option.workspaceIds.some((id) => typeof id !== "string")) throw new ConfigError("mirrorColumns: workspaceIds must be a list of workspace IDs.");
  return parseMirrorColumns(`workspaces:${option.workspaceIds.join(",")}`);
}
// JARC_FEATURE_COLUMN_CONVERSION (column conversion engine, services/conversion-service.js): the operational kill switch.
//   "true"            on: new conversions can start (and S0-A's synchronous type change is routed through the engine).
//   unset, "" or "false"  OFF in EVERY environment: no new conversion starts (503 CONVERSION_DISABLED), the UI hides Start,
//                     running convert jobs pause between two batches (state "paused", lock held); when it is on again
//                     they stay paused until a person presses Resume (never automatic). Cancel, undo of finished conversions, lock repair and backup retention keep working while off —
//                     recovery never depends on the switch. The legacy synchronous type change (≤ 2,000 records) stays.
//   anything else     stops startup.
// Unset = off on purpose: the feature stays invisible until the variable is added (an explicit, auditable approval point).
//
// JARC_COLUMN_CONVERSION_BOARD_IDS (decision R5-3 A, Column plan 21 §3 "C1"): the boards on which a conversion may START or
// RESUME while the switch is on. Board _ids (24 lower-case hex characters, not the numeric 100xxx id) separated by commas,
// optional spaces around each, at most MAX_CONVERSION_BOARDS. Fail closed: switch on with the list unset or empty = NO board
// converts (start-up warning, System Health problem); there is no value meaning "all boards". An empty item, a duplicate, upper
// case, a numeric id or any other text stops startup (ConfigError, the value is never echoed). A well-formed id with no board
// is NOT fatal (System Health counts it). Inert while the switch is off. Cancel, undo, progress and recovery never consult it.
const MAX_CONVERSION_BOARDS = 5;
function loadColumnConversion(env) {
  const value = env.JARC_FEATURE_COLUMN_CONVERSION;
  if (value !== undefined && value !== "" && value !== "true" && value !== "false") throw new ConfigError("JARC_FEATURE_COLUMN_CONVERSION must be true or false.");
  return Object.freeze({ enabled: value === "true", boardIds: loadConversionBoardIds(env) });
}
function loadConversionBoardIds(env) {
  const raw = env.JARC_COLUMN_CONVERSION_BOARD_IDS;
  if (raw === undefined || raw === "") return Object.freeze([]);
  if (typeof raw !== "string") throw new ConfigError("JARC_COLUMN_CONVERSION_BOARD_IDS must list board IDs separated by commas.");
  const items = raw.split(",").map((item) => item.trim());
  if (items.some((id) => !/^[0-9a-f]{24}$/.test(id))) throw new ConfigError("JARC_COLUMN_CONVERSION_BOARD_IDS must list board IDs (24 lower-case hexadecimal characters, not the numeric board number) separated by commas, with no empty items.");
  if (new Set(items).size !== items.length) throw new ConfigError("JARC_COLUMN_CONVERSION_BOARD_IDS lists the same board more than once.");
  if (items.length > MAX_CONVERSION_BOARDS) throw new ConfigError(`JARC_COLUMN_CONVERSION_BOARD_IDS can list at most ${MAX_CONVERSION_BOARDS} boards.`);
  return Object.freeze(items);
}

// API tokens (auth/api-token.js, routes/external-api.js). Off in every environment unless JARC_FEATURE_API_TOKENS=true, because they
// need a secret of their own. While off, their API paths don't exist, the Settings section is hidden and nothing is added to the database.
//   JARC_API_TOKEN_KEY         required when on: 32 random bytes, base64-encoded (openssl rand -base64 32). Tokens are stored as digests
//                              keyed with it, so replacing it alone ends every existing token (see the _PREVIOUS key below).
//   JARC_API_TOKEN_KEY_PREVIOUS  optional, key rotation: the key being retired (same format, must differ from JARC_API_TOKEN_KEY,
//                              needs it). Tokens stored under it keep working and are re-hashed under the current key on their
//                              next use (services/api-token-service.js verify, which also explains rollback). Remove it once
//                              scripts/api-token-key-status.js shows no live token left on it. Unset: behaviour of a03345c.
//                              Non-enumerable like the key: never in JSON, logs or configuration dumps.
//   JARC_API_TOKEN_RATE_PER_MINUTE  optional: requests per minute for each token (default 120).
const KEY_FORMAT = "32 random bytes, base64-encoded (for example: openssl rand -base64 32)";
// A 32-byte key from base64 text, or null when unset/empty. A wrong length stops startup.
function keySetting(env, name) {
  if (!env[name]) return null;
  const key = Buffer.from(env[name], "base64");
  if (key.length !== 32) throw new ConfigError(`${name} must be ${KEY_FORMAT}.`);
  return key;
}
// The optional previous key of a rotation: needs the current one and must differ from it.
function previousKeySetting(env, name, currentName, current) {
  const previous = keySetting(env, name);
  if (!previous) return null;
  if (!current) throw new ConfigError(`${name} needs ${currentName}.`);
  if (previous.equals(current)) throw new ConfigError(`${name} must differ from ${currentName} (it is the key being retired).`);
  return previous;
}
// The key's encrypted copy for its owner (auth/api-token-seal.js; services/api-token-service.js THE KEY'S ENCRYPTED COPY).
//   JARC_API_TOKEN_REVEAL_KEY           optional: 32 random bytes, base64-encoded, of its OWN (same format and check as
//                              JARC_API_TOKEN_KEY). While set, a key created or rotated from then on is also stored encrypted
//                              (AES-256-GCM) so its owner, and only its owner, can see it again in the app. Unset or "": nothing is
//                              stored, nothing can be viewed and every response is exactly as before. It never affects whether a
//                              key works. It must NOT be JARC_API_TOKEN_KEY or its _PREVIOUS (nor another secret key of this
//                              server: EMPLOYEE_ID_KEY, GOOGLE_DRIVE_TOKEN_KEY and its _PREVIOUS, MONDAY_TOKEN_KEY): the digest
//                              key plus the database must stay unable to yield working keys. Needs JARC_API_TOKEN_KEY.
//                              Changing or removing it never ends a key, but needs a separately reviewed migration plan (there
//                              is no re-encryption tool): copies sealed with a key that is no longer configured can't be shown
//                              any more ("unreadable"; not_configured while unset).
//   JARC_API_TOKEN_REVEAL_KEY_PREVIOUS  optional, only as part of such a plan: the reveal key being retired (same format, must
//                              differ from the current one and from the keys above, needs the current one). Copies sealed with
//                              it can still be viewed while it stays set; new copies are always sealed with the current key;
//                              nothing is re-sealed.
// A malformed value, or one equal to another key, stops startup (fail closed), whether or not API tokens are on.
const REVEAL_KEY_DISTINCT_FROM = Object.freeze(["JARC_API_TOKEN_KEY", "JARC_API_TOKEN_KEY_PREVIOUS", "EMPLOYEE_ID_KEY", "GOOGLE_DRIVE_TOKEN_KEY", "GOOGLE_DRIVE_TOKEN_KEY_PREVIOUS", "MONDAY_TOKEN_KEY"]);
function loadApiTokenRevealKeys(env, key, previousKey) {
  const revealKey = keySetting(env, "JARC_API_TOKEN_REVEAL_KEY");
  const previousRevealKey = previousKeySetting(env, "JARC_API_TOKEN_REVEAL_KEY_PREVIOUS", "JARC_API_TOKEN_REVEAL_KEY", revealKey);
  if (revealKey && !key) throw new ConfigError("JARC_API_TOKEN_REVEAL_KEY needs JARC_API_TOKEN_KEY.");
  const sameBytes = (a, b) => Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.length === b.length && a.equals(b);
  for (const [name, value] of [["JARC_API_TOKEN_REVEAL_KEY", revealKey], ["JARC_API_TOKEN_REVEAL_KEY_PREVIOUS", previousRevealKey]]) {
    if (!value) continue;
    for (const other of REVEAL_KEY_DISTINCT_FROM) {
      const taken = other === "JARC_API_TOKEN_KEY" ? key : other === "JARC_API_TOKEN_KEY_PREVIOUS" ? previousKey : env[other] ? Buffer.from(String(env[other]), "base64") : null;
      if (sameBytes(value, taken)) throw new ConfigError(`${name} must be a key of its own: it can't be the same as ${other}.`);
    }
  }
  return { revealKey, previousRevealKey };
}
function loadApiTokenConfig(env, authMode) {
  const value = env.JARC_FEATURE_API_TOKENS;
  if (value !== undefined && value !== "" && value !== "true" && value !== "false") throw new ConfigError("JARC_FEATURE_API_TOKENS must be true or false.");
  const enabled = value === "true";
  const key = keySetting(env, "JARC_API_TOKEN_KEY");
  const previousKey = previousKeySetting(env, "JARC_API_TOKEN_KEY_PREVIOUS", "JARC_API_TOKEN_KEY", key);
  if (enabled && authMode !== "entra") throw new ConfigError("JARC_FEATURE_API_TOKENS=true needs AUTH_MODE=entra.");
  if (enabled && !key) throw new ConfigError("JARC_FEATURE_API_TOKENS=true needs JARC_API_TOKEN_KEY.");
  const { revealKey, previousRevealKey } = loadApiTokenRevealKeys(env, key, previousKey);
  const config = { enabled, perMinute: wholeNumberSetting(env, "JARC_API_TOKEN_RATE_PER_MINUTE", 120, 10, 6000), adminObjectIds: loadApiAdminObjectIds(env) };
  Object.defineProperty(config, "key", { value: key, enumerable: false });
  Object.defineProperty(config, "previousKey", { value: previousKey, enumerable: false });
  // Non-enumerable like the keys above: never in JSON, logs or configuration dumps (and whole-config comparisons keep their shape).
  Object.defineProperty(config, "revealKey", { value: revealKey, enumerable: false });
  Object.defineProperty(config, "previousRevealKey", { value: previousRevealKey, enumerable: false });
  // write: { enabled, ratePerMinute, maxBodyBytes, boardIds } (loadApiWriteConfig). Non-enumerable like key, only so the
  // existing whole-config comparisons in tests keep their shape; read it as config.apiTokens.write.
  Object.defineProperty(config, "write", { value: loadApiWriteConfig(env), enumerable: false });
  return Object.freeze(config);
}

// External API WRITE access (records.write keys; 02-WRITE-API-DESIGN.md, 03-OFFBOARDING-DESIGN.md v3). Read whether or not API
// tokens are on, so a wrong value stops startup either way; it only matters while JARC_FEATURE_API_TOKENS=true.
//   JARC_FEATURE_API_WRITE             unset, "" or "false": off. Write routes answer 403 WRITE_DISABLED and new keys can't get
//                                      records.write; reads are unaffected.
//                                      "true": on for every board a key can reach (boardIds null).
//                                      "restricted": on ONLY for the boards in JARC_API_WRITE_BOARD_IDS (required then); any other
//                                      board answers 403 WRITE_BOARD_NOT_ALLOWED, for everyone (API administrators included).
//                                      Anything else stops startup. Code from before "restricted" existed (5e317fa and earlier)
//                                      refuses to start on "restricted": a code rollback while restricted writes are on fails to
//                                      deploy instead of silently widening writes to every board.
//   JARC_API_WRITE_BOARD_IDS           with "restricted": 1 to 20 distinct boards, separated by commas, each a board _id (24
//                                      hexadecimal characters, any case) or a board number (publicId, 1 to 12 digits); spaces
//                                      around entries are ignored. An empty entry ("a,,b", a trailing comma), a duplicate (the same
//                                      _id in any case, or the same number) or an invalid entry stops startup. With "true" a
//                                      non-empty list stops startup (ambiguous: use "restricted"). While writes are off a list is
//                                      validated the same way but inert. Set to "" or only spaces it counts as unset (and
//                                      "restricted" then stops startup: there is never a fallback to every board).
//   JARC_API_WRITE_RATE_PER_MINUTE     writes per minute per key, 1 to 600 (default 30).
// maxBodyBytes is fixed (32 KB) by the contract. No Microsoft Graph account-status check in this release (owner decision
// 2026-12-03): the owner's JARC eligibility (users.status, tenant, Account Management block) is checked on every write.
// boardIds: null (every board) or { objectIds: [lowercase hex], publicIds: [numbers] } (frozen), only while restricted.
const API_WRITE_MAX_BODY_BYTES = 32 * 1024;
const MAX_API_WRITE_BOARDS = 20;
const WRITE_BOARD_OBJECT_ID = /^[0-9a-f]{24}$/i;
const WRITE_BOARD_PUBLIC_ID = /^[0-9]{1,12}$/;
function loadApiWriteBoardIds(env) {
  const raw = env.JARC_API_WRITE_BOARD_IDS;
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  const usage = `JARC_API_WRITE_BOARD_IDS must list 1 to ${MAX_API_WRITE_BOARDS} different boards, separated by commas: each a board ID (24 hexadecimal characters) or a board number (digits only).`;
  const entries = String(raw).split(",").map((entry) => entry.trim());
  if (entries.some((entry) => entry === "")) throw new ConfigError(`${usage} It has an empty entry (two commas in a row, or a comma at the start or end).`);
  const objectIds = [], publicIds = [];
  for (const entry of entries) {
    if (WRITE_BOARD_OBJECT_ID.test(entry)) objectIds.push(entry.toLowerCase());
    else if (WRITE_BOARD_PUBLIC_ID.test(entry)) publicIds.push(Number(entry));
    else throw new ConfigError(`${usage} One entry is neither.`);
  }
  if (new Set(objectIds).size !== objectIds.length || new Set(publicIds).size !== publicIds.length) throw new ConfigError(`${usage} It names the same board more than once.`);
  if (entries.length > MAX_API_WRITE_BOARDS) throw new ConfigError(usage);
  return Object.freeze({ objectIds: Object.freeze(objectIds), publicIds: Object.freeze(publicIds) });
}
function loadApiWriteConfig(env) {
  const value = env.JARC_FEATURE_API_WRITE;
  if (value !== undefined && value !== "" && value !== "true" && value !== "false" && value !== "restricted") throw new ConfigError("JARC_FEATURE_API_WRITE must be true, restricted or false.");
  const list = loadApiWriteBoardIds(env);
  if (value === "restricted" && !list) throw new ConfigError("JARC_FEATURE_API_WRITE=restricted needs JARC_API_WRITE_BOARD_IDS: the boards (IDs or numbers, separated by commas) where API keys may write.");
  if (value === "true" && list) throw new ConfigError("JARC_FEATURE_API_WRITE=true can't be combined with JARC_API_WRITE_BOARD_IDS. To limit writes to those boards use JARC_FEATURE_API_WRITE=restricted; to allow every board remove JARC_API_WRITE_BOARD_IDS.");
  const enabled = value === "true" || value === "restricted";
  const config = {
    enabled,
    ratePerMinute: wholeNumberSetting(env, "JARC_API_WRITE_RATE_PER_MINUTE", 30, 1, 600),
    maxBodyBytes: API_WRITE_MAX_BODY_BYTES,
    boardIds: value === "restricted" ? list : null
  };
  // A list given while writes are off: validated, never used (describeApiWrite says so at startup).
  Object.defineProperty(config, "inertBoardList", { value: !enabled && Boolean(list), enumerable: false });
  return Object.freeze(config);
}
// The startup line for API writes: counts only, never the board IDs.
function describeApiWrite(write) {
  if (!write?.enabled) return `API writes: off${write?.inertBoardList ? " (JARC_API_WRITE_BOARD_IDS is set but inert while JARC_FEATURE_API_WRITE is off)" : ""}.`;
  if (!write.boardIds) return "API writes: on (all boards).";
  const n = write.boardIds.objectIds.length + write.boardIds.publicIds.length;
  return `API writes: restricted to ${n} board${n === 1 ? "" : "s"}.`;
}

//   JARC_API_ADMIN_OIDS   the JARC API administrators: Microsoft Entra object IDs (GUIDs, separated by commas), matched within
//                         ENTRA_TENANT_ID against the identity verified at sign-in. Only they may list, create, rotate and revoke
//                         tokens (revoking anyone's), and use API Activity and the API Explorer (services/api-token-service.js).
//                         Nothing else grants it: not JARC.Admin, workspace roles or open access. Unset or empty means nobody.
const MAX_API_ADMINS = 20;
function loadApiAdminObjectIds(env) {
  const ids = String(env.JARC_API_ADMIN_OIDS || "").split(/[\s,;]+/).filter(Boolean).map((id) => id.toLowerCase());
  if (ids.some((id) => !GUID.test(id))) throw new ConfigError("JARC_API_ADMIN_OIDS must list Microsoft Entra object IDs (GUIDs), separated by commas.");
  const unique = Object.freeze([...new Set(ids)]);
  if (unique.length > MAX_API_ADMINS) throw new ConfigError(`JARC_API_ADMIN_OIDS can list at most ${MAX_API_ADMINS} people.`);
  return unique;
}

// A list of Microsoft Entra object IDs (GUIDs separated by commas, semicolons or spaces), lowercased and de-duplicated.
function loadObjectIdList(env, name, max) {
  const ids = String(env[name] || "").split(/[\s,;]+/).filter(Boolean).map((id) => id.toLowerCase());
  if (ids.some((id) => !GUID.test(id))) throw new ConfigError(`${name} must list Microsoft Entra object IDs (GUIDs), separated by commas.`);
  const unique = Object.freeze([...new Set(ids)]);
  if (unique.length > max) throw new ConfigError(`${name} can list at most ${max} people.`);
  return unique;
}

// Fabric Data (src/fabric/): read-only access to seven collections of a SEPARATE MongoDB (Microsoft Fabric's mirror): the datasets
// "sales" (FactSales), "inventory" (FactInventory), "customerLedger" (FactDetailedCustLedgerEntry), "purchaseOrders"
// (FactPurchaseOrders), "salesOrders" (FactSalesOrders), "receivingReport" (FactReceivingReport) and "issuance" (FactIssuance), named only in
// src/fabric/datasets.js. No other collection is ever read.
//   JARC_FEATURE_FABRIC_DATA       true or false (anything else stops startup). Unset: off in every environment. While off, none of
//                                  the FABRIC_* variables below are looked at (production holds them with the switch off), the
//                                  paths don't exist, /features doesn't mention it and no client is created.
//   FABRIC_MONGODB_URI             required when on: mongodb:// or mongodb+srv://, a different cluster from MONGODB_URI. A secret:
//                                  non-enumerable, never logged or returned.
//   FABRIC_MONGODB_DB_NAME         required when on: letters, digits, "_" and "-", never JARC's own database.
//   FABRIC_DATA_READER_OIDS        who may read it, both datasets (at most 50). FABRIC_DATA_COST_READER_OIDS (name kept for
//                                  compatibility): who also sees the sensitive financial and inventory fields (landed cost, cost
//                                  amounts, prices; at most 50, each must be a reader). FABRIC_API_ADMIN_OIDS: who issues Fabric API
//                                  tokens and manages their OWN (at most 20, each must be a reader). FABRIC_API_OVERSIGHT_OIDS: who
//                                  also sees, revokes and reads the activity of EVERYONE's Fabric tokens (at most 5, each must be in
//                                  FABRIC_API_ADMIN_OIDS). Empty or unset: nobody. Matched within ENTRA_TENANT_ID.
//   FABRIC_CUSTOMER_LEDGER_READER_OIDS   who may read the customer ledger (at most 50, each must be in FABRIC_DATA_READER_OIDS).
//                                  Being a Fabric reader is NOT enough: sales and inventory go to every reader, the ledger only
//                                  to this list. Empty or unset: nobody (fails closed). A Fabric API token reads it only with
//                                  the explicit scope fabric.customerLedger.read, issued only by someone on this list and used
//                                  only while its owner still is (api-token-service.js FabricTokenService).
//   FABRIC_CUSTOMER_LEDGER_SENSITIVE_OIDS   who sees the ledger's sensitive fields (datasets.js customerLedger.sensitive; at
//                                  most 50, each must be in FABRIC_CUSTOMER_LEDGER_READER_OIDS). FABRIC_DATA_COST_READER_OIDS does
//                                  NOT grant them. Empty or unset: nobody. Tokens: only with fabric.customerLedger.sensitive.read
//                                  (never fabric.sensitive.read), from and while the owner is on this list.
//   FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS   who sees the Purchase Orders dataset's sensitive fields (datasets.js
//                                  purchaseOrders.sensitive: vendor contacts, staff logins, vendor addresses; at most 50, each
//                                  must be in FABRIC_DATA_READER_OIDS). Every reader reads the dataset itself; these fields need
//                                  this list. FABRIC_DATA_COST_READER_OIDS and the ledger lists do NOT grant them. Empty or
//                                  unset: nobody (fails closed). Tokens: only with fabric.purchaseOrders.sensitive.read (never
//                                  fabric.sensitive.read), from and while the owner is on this list.
//   FABRIC_RECEIVING_REPORT_SENSITIVE_OIDS  who sees the Receiving Report dataset's sensitive field (datasets.js
//                                  receivingReport.sensitive: the assigned staff login; at most 50, each must be in
//                                  FABRIC_DATA_READER_OIDS). Every reader reads the dataset itself. No other list grants it.
//                                  Empty or unset: nobody (fails closed). Tokens: only with
//                                  fabric.receivingReport.sensitive.read, from and while the owner is on this list.
//   FABRIC_ISSUANCE_SENSITIVE_OIDS  who sees the Issuance dataset's sensitive fields (datasets.js issuance.sensitive: the two
//                                  free-text fields and the unclassified Column22; at most 50, each must be in
//                                  FABRIC_DATA_READER_OIDS). Every reader reads the dataset itself. No other list grants
//                                  them. Empty or unset: nobody (fails closed). Tokens: only with
//                                  fabric.issuance.sensitive.read, from and while the owner is on this list.
//   FABRIC_API_RATE_PER_MINUTE (1–600, 60), FABRIC_QUERY_TIME_MS (1000–30000, 8000), FABRIC_POOL_SIZE (1–10, 5),
//   FABRIC_MAX_WINDOW_ROWS (1000–200000, 50000): the most source rows one invoice list may group or one search may cover.
//   FABRIC_UNINDEXED_SCAN_MAX (0–50000, 20000): a dataset with at most this many documents (estimatedDocumentCount) may be
//                                  read without its index ("small-collection mode": still maxTimeMS, a projection and a limit).
//                                  Above it, a missing index is 503 FABRIC_INDEX_REQUIRED. 0: never without an index.
//   FABRIC_INVOICE_VIEWS           true or false (default false): mounts the v1 invoice endpoints (/invoices…) on the session API
//                                  only (never under /external/fabric) until their business semantics are approved.
const FABRIC_DB_NAME = /^[A-Za-z0-9_-]{1,64}$/;
function loadFabricDataConfig(env, authMode) {
  const value = env.JARC_FEATURE_FABRIC_DATA;
  if (value !== undefined && value !== "" && value !== "true" && value !== "false") throw new ConfigError("JARC_FEATURE_FABRIC_DATA must be true or false.");
  const hide = (config, uri) => Object.freeze(Object.defineProperty(config, "uri", { value: uri, enumerable: false }));
  if (value !== "true") return hide({ enabled: false, dbName: null, readerObjectIds: Object.freeze([]), costReaderObjectIds: Object.freeze([]), apiAdminObjectIds: Object.freeze([]), apiRatePerMinute: 60, queryTimeMs: 8000, poolSize: 5, maxWindowRows: 50000, unindexedScanMax: 20000, invoiceViews: false }, null);
  if (authMode !== "entra") throw new ConfigError("JARC_FEATURE_FABRIC_DATA=true needs AUTH_MODE=entra.");
  const missing = ["FABRIC_MONGODB_URI", "FABRIC_MONGODB_DB_NAME"].filter((name) => !env[name]);
  if (missing.length) throw new ConfigError(`JARC_FEATURE_FABRIC_DATA=true needs ${missing.join(" and ")}.`);
  const dbName = env.FABRIC_MONGODB_DB_NAME;
  if (!FABRIC_DB_NAME.test(dbName)) throw new ConfigError("FABRIC_MONGODB_DB_NAME must be 1 to 64 letters, digits, \"_\" or \"-\".");
  if ([JARC_DB_NAME, env.MONGODB_DB_NAME].filter(Boolean).some((name) => name.toLowerCase() === dbName.toLowerCase())) throw new ConfigError("FABRIC_MONGODB_DB_NAME must not be JARC's own database.");
  const uri = env.FABRIC_MONGODB_URI;
  const fabricHosts = mongoHosts(uri);
  if (!fabricHosts) throw new ConfigError("FABRIC_MONGODB_URI must be a mongodb:// or mongodb+srv:// connection string.");
  let pathDb;
  try { pathDb = decodeURIComponent((/^mongodb(?:\+srv)?:\/\/[^/?#]+(\/[^?#]*)?/.exec(uri)[1] || "/").slice(1)); } catch { throw new ConfigError("FABRIC_MONGODB_URI is not a valid connection string."); }
  if (pathDb && pathDb !== dbName) throw new ConfigError("FABRIC_MONGODB_URI names a different database in its path. Remove it; the database always comes from FABRIC_MONGODB_DB_NAME.");
  if (env.MONGODB_URI) {
    if (uri === env.MONGODB_URI) throw new ConfigError("FABRIC_MONGODB_URI must not be JARC's MONGODB_URI.");
    const jarcHosts = mongoHosts(env.MONGODB_URI) || [];
    if (fabricHosts.some((host) => jarcHosts.includes(host))) throw new ConfigError("FABRIC_MONGODB_URI must point to a different cluster from MONGODB_URI.");
  }
  const readerObjectIds = loadObjectIdList(env, "FABRIC_DATA_READER_OIDS", 50);
  const costReaderObjectIds = loadObjectIdList(env, "FABRIC_DATA_COST_READER_OIDS", 50);
  const apiAdminObjectIds = loadObjectIdList(env, "FABRIC_API_ADMIN_OIDS", 20);
  if (costReaderObjectIds.some((id) => !readerObjectIds.includes(id))) throw new ConfigError("Everyone in FABRIC_DATA_COST_READER_OIDS must also be in FABRIC_DATA_READER_OIDS.");
  if (apiAdminObjectIds.some((id) => !readerObjectIds.includes(id))) throw new ConfigError("Everyone in FABRIC_API_ADMIN_OIDS must also be in FABRIC_DATA_READER_OIDS.");
  const apiOversightObjectIds = loadObjectIdList(env, "FABRIC_API_OVERSIGHT_OIDS", 5);
  if (apiOversightObjectIds.some((id) => !apiAdminObjectIds.includes(id))) throw new ConfigError("Everyone in FABRIC_API_OVERSIGHT_OIDS must also be in FABRIC_API_ADMIN_OIDS.");
  const customerLedgerReaderObjectIds = loadObjectIdList(env, "FABRIC_CUSTOMER_LEDGER_READER_OIDS", 50);
  if (customerLedgerReaderObjectIds.some((id) => !readerObjectIds.includes(id))) throw new ConfigError("Everyone in FABRIC_CUSTOMER_LEDGER_READER_OIDS must also be in FABRIC_DATA_READER_OIDS.");
  const customerLedgerSensitiveObjectIds = loadObjectIdList(env, "FABRIC_CUSTOMER_LEDGER_SENSITIVE_OIDS", 50);
  if (customerLedgerSensitiveObjectIds.some((id) => !customerLedgerReaderObjectIds.includes(id))) throw new ConfigError("Everyone in FABRIC_CUSTOMER_LEDGER_SENSITIVE_OIDS must also be in FABRIC_CUSTOMER_LEDGER_READER_OIDS.");
  const purchaseOrdersSensitiveObjectIds = loadObjectIdList(env, "FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS", 50);
  if (purchaseOrdersSensitiveObjectIds.some((id) => !readerObjectIds.includes(id))) throw new ConfigError("Everyone in FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS must also be in FABRIC_DATA_READER_OIDS.");
  const receivingReportSensitiveObjectIds = loadObjectIdList(env, "FABRIC_RECEIVING_REPORT_SENSITIVE_OIDS", 50);
  if (receivingReportSensitiveObjectIds.some((id) => !readerObjectIds.includes(id))) throw new ConfigError("Everyone in FABRIC_RECEIVING_REPORT_SENSITIVE_OIDS must also be in FABRIC_DATA_READER_OIDS.");
  const issuanceSensitiveObjectIds = loadObjectIdList(env, "FABRIC_ISSUANCE_SENSITIVE_OIDS", 50);
  if (issuanceSensitiveObjectIds.some((id) => !readerObjectIds.includes(id))) throw new ConfigError("Everyone in FABRIC_ISSUANCE_SENSITIVE_OIDS must also be in FABRIC_DATA_READER_OIDS.");
  const invoiceViews = env.FABRIC_INVOICE_VIEWS;
  if (invoiceViews !== undefined && invoiceViews !== "" && invoiceViews !== "true" && invoiceViews !== "false") throw new ConfigError("FABRIC_INVOICE_VIEWS must be true or false.");
  return hide({
    enabled: true, dbName, readerObjectIds, costReaderObjectIds, apiAdminObjectIds, apiOversightObjectIds, customerLedgerReaderObjectIds, customerLedgerSensitiveObjectIds, purchaseOrdersSensitiveObjectIds, receivingReportSensitiveObjectIds, issuanceSensitiveObjectIds,
    apiRatePerMinute: wholeNumberSetting(env, "FABRIC_API_RATE_PER_MINUTE", 60, 1, 600),
    queryTimeMs: wholeNumberSetting(env, "FABRIC_QUERY_TIME_MS", 8000, 1000, 30000),
    poolSize: wholeNumberSetting(env, "FABRIC_POOL_SIZE", 5, 1, 10),
    maxWindowRows: wholeNumberSetting(env, "FABRIC_MAX_WINDOW_ROWS", 50000, 1000, 200000),
    unindexedScanMax: wholeNumberSetting(env, "FABRIC_UNINDEXED_SCAN_MAX", 20000, 0, 50000),
    invoiceViews: invoiceViews === "true"
  }, uri);
}
// Employee Management (src/employees/, a JARC administration feature): a read-only people directory over ONE collection of the
// separate MongoDB that FABRIC_MONGODB_URI / FABRIC_MONGODB_DB_NAME point to (the connection only: no permission is shared).
//   JARC_FEATURE_EMPLOYEES          true or false (anything else stops startup). Unset: off. While off, none of the variables
//                                   below are looked at, the paths don't exist and /features doesn't mention it.
//   EMPLOYEE_DIRECTORY_COLLECTION   required when on: 1 to 64 of [A-Za-z0-9_.-], never a system collection or a Fabric dataset's.
//   EMPLOYEE_VIEWER_OIDS            who may open the directory (dataset active), at most 50. Empty: nobody.
//   EMPLOYEE_ADMIN_OIDS             who may also open the admin datasets (all, disabled, guests), at most 20. Admin implies viewer.
//                                   Empty: nobody. Both matched within ENTRA_TENANT_ID only; never JARC.Admin, workspace roles,
//                                   open access or any other feature's list.
// Also needs (when on) AUTH_MODE=entra, FABRIC_MONGODB_URI, FABRIC_MONGODB_DB_NAME (same rules as there) and JARC_API_TOKEN_KEY
// (the key of the opaque profile IDs; no new secret), or EMPLOYEE_ID_KEY instead (optional; see loadEmployeeConfig).
//   JARC_FEATURE_EMPLOYEE_ACCESS_ADMIN  P3 (Access Administration: grant, suspend, restore and revoke JARC access, workspace
//                                   memberships, history; EMPLOYEE_ADMIN_OIDS only). Only the exact value "true" turns it on;
//                                   unset, empty or "false" is off; anything else stops startup. Only meaningful while
//                                   JARC_FEATURE_EMPLOYEES=true (otherwise always off). While off, its paths answer 404 and
//                                   /features doesn't mention it.
//   JARC_FEATURE_EMPLOYEE_ROLE_INVENTORY  P4-1 S0 inventory ("what if role_based", read-only; EMPLOYEE_ADMIN_OIDS only, names
//                                   for the owner only). Same value rules as above; unset = off. While off, its path answers 404.
const EMPLOYEE_COLLECTION = /^[A-Za-z0-9_.-]{1,64}$/;

// System Health viewers (routes/system-health.js). JARC administrators (JARC.Admin) keep the full System Health and Activity
// History; the people listed here may also VIEW System Health, as a redacted monitoring view (no Activity History).
//   SYSTEM_HEALTH_VIEWER_OIDS   Microsoft Entra object IDs (GUIDs, comma-separated), at most 20, matched within ENTRA_TENANT_ID
//                               only. Unset or empty: nobody (fail closed). Its own list: no other feature's list is read into
//                               it, and it grants nothing else. Ignored (empty) unless AUTH_MODE=entra.
function loadSystemHealthConfig(env, authMode) {
  const viewerObjectIds = loadObjectIdList(env, "SYSTEM_HEALTH_VIEWER_OIDS", 20);
  return Object.freeze({ viewerObjectIds: authMode === "entra" ? viewerObjectIds : Object.freeze([]) });
}
function loadEmployeeConfig(env, authMode) {
  const value = env.JARC_FEATURE_EMPLOYEES;
  if (value !== undefined && value !== "" && value !== "true" && value !== "false") throw new ConfigError("JARC_FEATURE_EMPLOYEES must be true or false.");
  const adminSwitch = env.JARC_FEATURE_EMPLOYEE_ACCESS_ADMIN;
  if (adminSwitch !== undefined && adminSwitch !== "" && adminSwitch !== "true" && adminSwitch !== "false") throw new ConfigError("JARC_FEATURE_EMPLOYEE_ACCESS_ADMIN must be true or false.");
  const inventorySwitch = env.JARC_FEATURE_EMPLOYEE_ROLE_INVENTORY;
  if (inventorySwitch !== undefined && inventorySwitch !== "" && inventorySwitch !== "true" && inventorySwitch !== "false") throw new ConfigError("JARC_FEATURE_EMPLOYEE_ROLE_INVENTORY must be true or false.");
  const hide = (config, uri, idKey) => Object.freeze(Object.defineProperties(config, { uri: { value: uri, enumerable: false }, idKey: { value: idKey, enumerable: false } }));
  // EMPLOYEE_ID_KEY (optional, same format): the key of the profile IDs, workspace references and access-history cursors INSTEAD of
  // JARC_API_TOKEN_KEY. Unset: JARC_API_TOKEN_KEY, exactly as before. To rotate the API token key without changing every profile
  // ID (bookmarks, links, history cursors), set EMPLOYEE_ID_KEY to the OLD JARC_API_TOKEN_KEY value at the same time. Checked
  // whenever set, so a wrong value stops startup even while the directory is off. Non-enumerable, never logged.
  const employeeIdKey = keySetting(env, "EMPLOYEE_ID_KEY");
  if (value !== "true") return hide({ enabled: false, collection: null, dbName: null, tenantId: null, viewerObjectIds: Object.freeze([]), adminObjectIds: Object.freeze([]), accessAdmin: false, roleInventory: false }, null, null);
  if (authMode !== "entra") throw new ConfigError("JARC_FEATURE_EMPLOYEES=true needs AUTH_MODE=entra.");
  const missing = ["EMPLOYEE_DIRECTORY_COLLECTION", "FABRIC_MONGODB_URI", "FABRIC_MONGODB_DB_NAME", ...(employeeIdKey ? [] : ["JARC_API_TOKEN_KEY"])].filter((name) => !env[name]);
  if (missing.length) throw new ConfigError(`JARC_FEATURE_EMPLOYEES=true needs ${missing.join(", ")}.`);
  const collection = env.EMPLOYEE_DIRECTORY_COLLECTION;
  if (!EMPLOYEE_COLLECTION.test(collection) || collection.toLowerCase().startsWith("system.")) throw new ConfigError("EMPLOYEE_DIRECTORY_COLLECTION must be 1 to 64 letters, digits, \"_\", \".\" or \"-\" (not a system collection).");
  if (["factsales", "factinventory", "factdetailedcustledgerentry", "factpurchaseorders", "factsalesorders", "factreceivingreport", "factissuance"].includes(collection.toLowerCase())) throw new ConfigError("EMPLOYEE_DIRECTORY_COLLECTION must not be a Fabric Data collection.");
  const dbName = env.FABRIC_MONGODB_DB_NAME;
  if (!FABRIC_DB_NAME.test(dbName)) throw new ConfigError("FABRIC_MONGODB_DB_NAME must be 1 to 64 letters, digits, \"_\" or \"-\".");
  if ([JARC_DB_NAME, env.MONGODB_DB_NAME].filter(Boolean).some((name) => name.toLowerCase() === dbName.toLowerCase())) throw new ConfigError("FABRIC_MONGODB_DB_NAME must not be JARC's own database.");
  const uri = env.FABRIC_MONGODB_URI;
  const hosts = mongoHosts(uri);
  if (!hosts) throw new ConfigError("FABRIC_MONGODB_URI must be a mongodb:// or mongodb+srv:// connection string.");
  let pathDb;
  try { pathDb = decodeURIComponent((/^mongodb(?:\+srv)?:\/\/[^/?#]+(\/[^?#]*)?/.exec(uri)[1] || "/").slice(1)); } catch { throw new ConfigError("FABRIC_MONGODB_URI is not a valid connection string."); }
  if (pathDb && pathDb !== dbName) throw new ConfigError("FABRIC_MONGODB_URI names a different database in its path. Remove it; the database always comes from FABRIC_MONGODB_DB_NAME.");
  if (env.MONGODB_URI) {
    if (uri === env.MONGODB_URI) throw new ConfigError("FABRIC_MONGODB_URI must not be JARC's MONGODB_URI.");
    const jarcHosts = mongoHosts(env.MONGODB_URI) || [];
    if (hosts.some((host) => jarcHosts.includes(host))) throw new ConfigError("FABRIC_MONGODB_URI must point to a different cluster from MONGODB_URI.");
  }
  const idKey = employeeIdKey || keySetting(env, "JARC_API_TOKEN_KEY");
  const viewerObjectIds = loadObjectIdList(env, "EMPLOYEE_VIEWER_OIDS", 50);
  const adminObjectIds = loadObjectIdList(env, "EMPLOYEE_ADMIN_OIDS", 20);
  const tenantId = String(env.ENTRA_TENANT_ID || "").toLowerCase() || null;
  return hide({ enabled: true, collection, dbName, tenantId, viewerObjectIds, adminObjectIds, queryTimeMs: 8000, accessAdmin: adminSwitch === "true", roleInventory: inventorySwitch === "true" }, uri, idKey);
}

// The lowercased host names (without ports or credentials) of a MongoDB connection string, or null when it isn't one.
function mongoHosts(uri) {
  const match = /^mongodb(\+srv)?:\/\/([^/?#]+)/.exec(String(uri || ""));
  if (!match) return null;
  const authority = match[2].slice(match[2].lastIndexOf("@") + 1);
  const hosts = authority.split(",").map((h) => h.trim().toLowerCase().replace(/:\d+$/, "")).filter(Boolean);
  return hosts.length ? hosts : null;
}

function loadRecordSearchMode(env) {
  const mode = env.RECORD_SEARCH_INDEX === undefined || env.RECORD_SEARCH_INDEX === "" ? "off" : env.RECORD_SEARCH_INDEX;
  if (!["off", "shadow", "on"].includes(mode)) throw new ConfigError("RECORD_SEARCH_INDEX must be off, shadow or on.");
  return mode;
}

// RECORD_SEARCH_ENGINE: regex (default) | shadow | atlas. RECORD_SEARCH_ATLAS_INDEX: the Atlas Search index name (default
// jarc_text). RECORD_SEARCH_SHADOW_SAMPLE_PERCENT: share of cheap searches compared in shadow mode (0-100, default 10).
function loadRecordSearchEngine(env) {
  const mode = env.RECORD_SEARCH_ENGINE === undefined || env.RECORD_SEARCH_ENGINE === "" ? "regex" : env.RECORD_SEARCH_ENGINE;
  if (!["regex", "shadow", "atlas"].includes(mode)) throw new ConfigError("RECORD_SEARCH_ENGINE must be regex, shadow or atlas.");
  const atlasIndex = env.RECORD_SEARCH_ATLAS_INDEX === undefined || env.RECORD_SEARCH_ATLAS_INDEX === "" ? "jarc_text" : env.RECORD_SEARCH_ATLAS_INDEX;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(atlasIndex)) throw new ConfigError("RECORD_SEARCH_ATLAS_INDEX must be 1-64 letters, digits, _ or -.");
  const shadowSamplePercent = wholeNumberSetting(env, "RECORD_SEARCH_SHADOW_SAMPLE_PERCENT", 10, 0, 100);
  // The engine searches the recordSearch copy: without the index it would be empty or stale.
  if (mode !== "regex" && loadRecordSearchMode(env) === "off") throw new ConfigError("RECORD_SEARCH_ENGINE=shadow or atlas needs RECORD_SEARCH_INDEX=shadow or on.");
  return Object.freeze({ mode, atlasIndex, shadowSamplePercent });
}

// AUTH_MODE selects how the resource API knows who is calling:
//   dev   (default outside production) the fixed development user; refused in production.
//   entra Microsoft Entra ID sign-in with a server-managed session (HttpOnly cookie). REQUIRED in production.
//
// Entra mode uses ONE app registration — the existing single-page application (SPA) — and no client secret: the
// browser signs in with authorization code + PKCE (scopes openid, profile, email), and the server verifies the
// resulting ID token (signature, issuer, audience = the SPA, tenant, freshness and a server-issued single-use nonce)
// once, then issues its own session cookie. The ENTRA_* values are public identifiers, not secrets.
const AUTH_MODES = ["dev", "entra"];
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENTRA_REQUIRED = ["ENTRA_TENANT_ID", "ENTRA_SPA_CLIENT_ID", "ENTRA_REDIRECT_URI"];

function wholeNumberSetting(env, name, fallback, min, max) {
  if (env[name] === undefined || env[name] === "") return fallback;
  const value = Number(env[name]);
  if (!Number.isInteger(value) || value < min || value > max) throw new ConfigError(`${name} must be a whole number from ${min} to ${max}.`);
  return value;
}

function loadAuthConfig(env, nodeEnv, dataStore) {
  const production = nodeEnv === "production";
  if (production && env.AUTH_MODE !== "entra") throw new ConfigError("Production requires AUTH_MODE=entra. The server will not start without Microsoft Entra ID authentication.");
  const authMode = env.AUTH_MODE ? env.AUTH_MODE : "dev";
  if (!AUTH_MODES.includes(authMode)) throw new ConfigError(`AUTH_MODE must be one of: ${AUTH_MODES.join(", ")}.`);
  if (authMode === "dev") return { authMode, entra: null };

  const missing = ENTRA_REQUIRED.filter((name) => !env[name]);
  if (missing.length) throw new ConfigError(`AUTH_MODE=entra needs ${missing.join(", ")}.`);
  if (dataStore !== "mongodb") throw new ConfigError("AUTH_MODE=entra needs DATA_STORE=mongodb: sign-in sessions are kept in the jarc_database database.");
  for (const name of ["ENTRA_TENANT_ID", "ENTRA_SPA_CLIENT_ID"]) if (!GUID.test(env[name])) throw new ConfigError(`${name} must be a GUID (the ID shown in the Entra app registration).`);
  let redirect;
  try { redirect = new URL(env.ENTRA_REDIRECT_URI); } catch { throw new ConfigError("ENTRA_REDIRECT_URI must be a full URL such as http://localhost:3000/."); }
  const local = redirect.hostname === "localhost";
  if (redirect.protocol !== "https:" && !(redirect.protocol === "http:" && local)) throw new ConfigError("ENTRA_REDIRECT_URI must use https (plain http is only allowed for localhost).");
  if (production && local) throw new ConfigError("ENTRA_REDIRECT_URI can't be a localhost address in production.");
  const adminRole = env.ENTRA_ADMIN_ROLE || "JARC.Admin";
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(adminRole)) throw new ConfigError("ENTRA_ADMIN_ROLE must be an app role value such as JARC.Admin.");
  return {
    authMode,
    entra: Object.freeze({
      tenantId: env.ENTRA_TENANT_ID.toLowerCase(), clientId: env.ENTRA_SPA_CLIENT_ID.toLowerCase(), redirectUri: redirect.href,
      // Requests that change data must come from this origin (checked with the CSRF token).
      appOrigin: redirect.origin, adminRole,
      sessionIdleMinutes: wholeNumberSetting(env, "SESSION_IDLE_MINUTES", 30, 5, 480),
      sessionMaxHours: wholeNumberSetting(env, "SESSION_MAX_HOURS", 8, 1, 24),
      frameAncestors: loadFrameAncestors(env, production)
    })
  };
}

// FRAME_ANCESTORS: the sites allowed to show JARC inside a frame (OneJarc), e.g. "https://onejarc.jarcgroup.ph". Comma- or
// space-separated exact origins: https only (http only for localhost outside production), no path, query, wildcard or user info.
// Empty (the default) keeps framing refused everywhere. For signing in inside the frame JARC's session cookie must reach it,
// which browsers allow only when both sites share a registrable domain (e.g. *.jarcgroup.ph; *.up.railway.app doesn't count).
const MAX_FRAME_ANCESTORS = 5;
function loadFrameAncestors(env, production) {
  const raw = String(env.FRAME_ANCESTORS || "").trim();
  if (!raw) return Object.freeze([]);
  const origins = [];
  for (const entry of raw.split(/[\s,]+/).filter(Boolean)) {
    let url;
    try { url = new URL(entry); } catch { throw new ConfigError(`FRAME_ANCESTORS: "${entry}" isn't a full address such as https://onejarc.example.com.`); }
    const local = url.hostname === "localhost";
    const okProtocol = url.protocol === "https:" || (url.protocol === "http:" && local && !production);
    if (!okProtocol) throw new ConfigError("FRAME_ANCESTORS addresses must use https (plain http only for localhost outside production).");
    if (entry.includes("*") || url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
      throw new ConfigError(`FRAME_ANCESTORS: "${entry}" must be just an origin (scheme and host, optional port), with no path, query or wildcard.`);
    }
    if (!origins.includes(url.origin)) origins.push(url.origin);
  }
  if (origins.length > MAX_FRAME_ANCESTORS) throw new ConfigError(`FRAME_ANCESTORS allows at most ${MAX_FRAME_ANCESTORS} addresses.`);
  return Object.freeze(origins);
}

// ACCESS_POLICY selects how workspace permissions are decided (auth/access.js):
//   role_based          (default) workspace memberships and the JARC.Admin app role. Use this in production.
//   development_shared  DEVELOPMENT COLLABORATION: every signed-in employee of the configured Entra tenant can create
//                       workspaces and manage every workspace and its boards, columns and records. Sign-in, sessions,
//                       CSRF and tenant checks are unchanged.
// Unset or empty is role_based. Any other value must be exactly role_based or development_shared: an unknown value
// (including another case or surrounding spaces) stops startup with a ConfigError, so a typo can never switch shared
// access on or off silently.
const ACCESS_POLICIES = ["role_based", "development_shared"];

// Attachment storage (Phase M4.1).
//   ATTACHMENTS_STORE                gridfs (default; unchanged behaviour) | s3 | gdrive — where NEW uploads go. Existing
//                                    files are always read from where they are (GridFS files stay in GridFS). gdrive also
//                                    needs GOOGLE_DRIVE_ENABLED=true (see loadGoogleDriveConfig).
//   ATTACHMENTS_S3_ENDPOINT / _REGION / _BUCKET / _ACCESS_KEY_ID / _SECRET_ACCESS_KEY / _FORCE_PATH_STYLE
//                                    a private S3-compatible bucket (Railway Buckets: map its variables onto these).
//                                    All or none: a partial set stops startup. HTTPS required except a loopback
//                                    endpoint outside production (local tests).
//   ATTACHMENTS_S3_MAX_TOTAL_MB      required with S3: the most the bucket may hold (separate from the GridFS cap).
//   ATTACHMENTS_MIGRATION_MAX_FILE_MB the per-file limit of the monday.com migration path only (default 20, at most
//                                    100). Uploads through the app stay at 10 MB.
const S3_VARS = ["ATTACHMENTS_S3_ENDPOINT", "ATTACHMENTS_S3_BUCKET", "ATTACHMENTS_S3_ACCESS_KEY_ID", "ATTACHMENTS_S3_SECRET_ACCESS_KEY", "ATTACHMENTS_S3_MAX_TOTAL_MB"];
function loadAttachmentConfig(env, nodeEnv) {
  const defaultProvider = env.ATTACHMENTS_STORE ? env.ATTACHMENTS_STORE : "gridfs";
  if (!["gridfs", "s3", "gdrive"].includes(defaultProvider)) throw new ConfigError('ATTACHMENTS_STORE must be "gridfs", "s3" or "gdrive".');
  if (defaultProvider === "gdrive" && env.GOOGLE_DRIVE_ENABLED !== "true") throw new ConfigError("ATTACHMENTS_STORE=gdrive needs GOOGLE_DRIVE_ENABLED=true.");
  const set = S3_VARS.filter((name) => env[name] !== undefined && env[name] !== "");
  let s3 = null;
  if (set.length && set.length !== S3_VARS.length) throw new ConfigError(`Object storage is partly configured; also set ${S3_VARS.filter((n) => !set.includes(n)).join(", ")} (or remove the others).`);
  if (set.length) {
    let endpoint;
    try { endpoint = new URL(env.ATTACHMENTS_S3_ENDPOINT); } catch { throw new ConfigError("ATTACHMENTS_S3_ENDPOINT must be a full URL."); }
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname);
    if (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && loopback && nodeEnv !== "production")) throw new ConfigError("ATTACHMENTS_S3_ENDPOINT must use https://.");
    if (endpoint.username || endpoint.password || endpoint.search) throw new ConfigError("ATTACHMENTS_S3_ENDPOINT must not contain credentials or a query.");
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(env.ATTACHMENTS_S3_BUCKET)) throw new ConfigError("ATTACHMENTS_S3_BUCKET is not a valid bucket name.");
    if (!/^\d{1,8}$/.test(env.ATTACHMENTS_S3_MAX_TOTAL_MB) || Number(env.ATTACHMENTS_S3_MAX_TOTAL_MB) < 1) throw new ConfigError("ATTACHMENTS_S3_MAX_TOTAL_MB must be a whole number of megabytes (1 or more).");
    if (env.ATTACHMENTS_S3_FORCE_PATH_STYLE !== undefined && !["true", "false"].includes(env.ATTACHMENTS_S3_FORCE_PATH_STYLE)) throw new ConfigError("ATTACHMENTS_S3_FORCE_PATH_STYLE must be true or false.");
    s3 = { endpoint: endpoint.href.replace(/\/$/, ""), region: env.ATTACHMENTS_S3_REGION || "auto", bucket: env.ATTACHMENTS_S3_BUCKET, forcePathStyle: env.ATTACHMENTS_S3_FORCE_PATH_STYLE === "true", accessKeyId: env.ATTACHMENTS_S3_ACCESS_KEY_ID, maxTotalBytes: Number(env.ATTACHMENTS_S3_MAX_TOTAL_MB) * 1024 * 1024 };
    Object.defineProperty(s3, "secretAccessKey", { value: env.ATTACHMENTS_S3_SECRET_ACCESS_KEY, enumerable: false }); // kept out of logs and inspection
    Object.freeze(s3);
  }
  if (defaultProvider === "s3" && !s3) throw new ConfigError(`ATTACHMENTS_STORE=s3 needs ${S3_VARS.join(", ")}.`);
  let migrationMaxFileMb = 20;
  if (env.ATTACHMENTS_MIGRATION_MAX_FILE_MB !== undefined && env.ATTACHMENTS_MIGRATION_MAX_FILE_MB !== "") {
    if (!/^\d{1,3}$/.test(env.ATTACHMENTS_MIGRATION_MAX_FILE_MB) || Number(env.ATTACHMENTS_MIGRATION_MAX_FILE_MB) < 10 || Number(env.ATTACHMENTS_MIGRATION_MAX_FILE_MB) > 100) throw new ConfigError("ATTACHMENTS_MIGRATION_MAX_FILE_MB must be between 10 and 100.");
    migrationMaxFileMb = Number(env.ATTACHMENTS_MIGRATION_MAX_FILE_MB);
  }
  return Object.freeze({ defaultProvider, s3, migrationMaxFileBytes: migrationMaxFileMb * 1024 * 1024 });
}

// Google Drive attachment storage. Two separate switches, so that it can be connected and checked before any file goes there:
//   GOOGLE_DRIVE_ENABLED              true: its routes exist and an administrator can connect it. Anything but true/false stops
//                                     startup; unset or false means off, and the variables below aren't even looked at.
//   ATTACHMENTS_STORE=gdrive          new uploads go to Drive (see loadAttachmentConfig).
// Required when on (a missing or wrong value stops startup; secrets are non-enumerable, never in JSON or logs):
//   GOOGLE_DRIVE_CLIENT_ID, GOOGLE_DRIVE_CLIENT_SECRET   the OAuth web client
//   GOOGLE_DRIVE_REDIRECT_URI         the callback's full URL, also entered in Google Cloud Console
//   GOOGLE_DRIVE_TOKEN_KEY            32 random bytes, base64-encoded: encrypts the refresh token
//   GOOGLE_DRIVE_ACCOUNT_EMAIL        the only Google account allowed to connect
//   ATTACHMENTS_GDRIVE_MAX_TOTAL_MB   the most JARC may store there
// Optional when on:
//   GOOGLE_DRIVE_ADMIN_OIDS           who may connect, reconnect, test and disconnect the company Drive: Microsoft Entra object
//                                     IDs (GUIDs) of ENTRA_TENANT_ID, separated by commas or spaces, at most 20. Unset or empty:
//                                     nobody (fails closed). A malformed entry stops startup. Employees always see the status.
const GOOGLE_DRIVE_CALLBACK_PATH = "/api/v1/integrations/google-drive/callback";
const MAX_DRIVE_ADMINS = 20;
function loadGoogleDriveConfig(env, nodeEnv, authMode) {
  const value = env.GOOGLE_DRIVE_ENABLED;
  if (value !== undefined && value !== "" && value !== "true" && value !== "false") throw new ConfigError("GOOGLE_DRIVE_ENABLED must be true or false.");
  const hide = (config, clientSecret, tokenKey, previousTokenKey = null) => { Object.defineProperties(config, { clientSecret: { value: clientSecret, enumerable: false }, tokenKey: { value: tokenKey, enumerable: false }, previousTokenKey: { value: previousTokenKey, enumerable: false } }); return Object.freeze(config); };
  if (value !== "true") return hide({ enabled: false, clientId: null, redirectUri: null, accountEmail: null, maxTotalBytes: null }, null, null);
  if (authMode !== "entra") throw new ConfigError("GOOGLE_DRIVE_ENABLED=true needs AUTH_MODE=entra.");
  const missing = ["GOOGLE_DRIVE_CLIENT_ID", "GOOGLE_DRIVE_CLIENT_SECRET", "GOOGLE_DRIVE_REDIRECT_URI", "GOOGLE_DRIVE_TOKEN_KEY", "GOOGLE_DRIVE_ACCOUNT_EMAIL", "ATTACHMENTS_GDRIVE_MAX_TOTAL_MB"].filter((name) => !env[name]);
  if (missing.length) throw new ConfigError(`GOOGLE_DRIVE_ENABLED=true needs ${missing.join(", ")}.`);
  const tokenKey = keySetting(env, "GOOGLE_DRIVE_TOKEN_KEY");
  // GOOGLE_DRIVE_TOKEN_KEY_PREVIOUS (optional, key rotation): the key being retired. The stored refresh token still encrypted
  // with it is read and re-encrypted with GOOGLE_DRIVE_TOKEN_KEY on first use (integrations/google-drive/service.js), or by
  // scripts/drive-token-reencrypt.js. Unset: behaviour of a03345c. Must differ from the current key. Non-enumerable.
  const previousTokenKey = previousKeySetting(env, "GOOGLE_DRIVE_TOKEN_KEY_PREVIOUS", "GOOGLE_DRIVE_TOKEN_KEY", tokenKey);
  let redirect;
  try { redirect = new URL(env.GOOGLE_DRIVE_REDIRECT_URI); } catch { throw new ConfigError("GOOGLE_DRIVE_REDIRECT_URI must be a full URL."); }
  const local = redirect.protocol === "http:" && redirect.hostname === "localhost" && nodeEnv !== "production";
  if (redirect.protocol !== "https:" && !local) throw new ConfigError("GOOGLE_DRIVE_REDIRECT_URI must use https.");
  if (redirect.pathname !== GOOGLE_DRIVE_CALLBACK_PATH || redirect.search || redirect.hash || redirect.username || redirect.password) throw new ConfigError(`GOOGLE_DRIVE_REDIRECT_URI must end in ${GOOGLE_DRIVE_CALLBACK_PATH}, with nothing after it.`);
  const email = env.GOOGLE_DRIVE_ACCOUNT_EMAIL.trim().toLowerCase();
  if (email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(email)) throw new ConfigError("GOOGLE_DRIVE_ACCOUNT_EMAIL must be an email address.");
  if (!/^\d{1,8}$/.test(env.ATTACHMENTS_GDRIVE_MAX_TOTAL_MB) || Number(env.ATTACHMENTS_GDRIVE_MAX_TOTAL_MB) < 1) throw new ConfigError("ATTACHMENTS_GDRIVE_MAX_TOTAL_MB must be a whole number of megabytes (1 or more).");
  const admins = String(env.GOOGLE_DRIVE_ADMIN_OIDS || "").split(/[\s,;]+/).filter(Boolean).map((id) => id.toLowerCase());
  if (admins.some((id) => !GUID.test(id))) throw new ConfigError("GOOGLE_DRIVE_ADMIN_OIDS must list Microsoft Entra object IDs (GUIDs), separated by commas.");
  const adminObjectIds = Object.freeze([...new Set(admins)]);
  if (adminObjectIds.length > MAX_DRIVE_ADMINS) throw new ConfigError(`GOOGLE_DRIVE_ADMIN_OIDS can list at most ${MAX_DRIVE_ADMINS} people.`);
  return hide({ enabled: true, clientId: env.GOOGLE_DRIVE_CLIENT_ID, redirectUri: redirect.href, accountEmail: email, maxTotalBytes: Number(env.ATTACHMENTS_GDRIVE_MAX_TOTAL_MB) * 1024 * 1024, adminObjectIds }, env.GOOGLE_DRIVE_CLIENT_SECRET, tokenKey, previousTokenKey);
}

// Machine Installation Database attachment import (services/mid-attachment-run.js). TEMPORARY: set for the import,
// remove afterwards. While off, its routes don't exist and its worker doesn't run.
//   MID_ATTACHMENTS_MIGRATION   true or false (anything else stops startup). true also needs GOOGLE_DRIVE_ENABLED=true.
//   MID_MIGRATION_MONDAY_TOKEN  required when on: a monday.com API token that can read the board's files. A secret:
//                               non-enumerable, never in JSON, logs or responses.
//   MID_MIGRATION_CONCURRENCY   optional: files processed at once, 1-3 (default 2).
// MONDAY_API_VERSION (optional) pins the monday.com API version, as for the integration.
function loadMidAttachmentsConfig(env) {
  const value = env.MID_ATTACHMENTS_MIGRATION;
  if (value !== undefined && value !== "" && value !== "true" && value !== "false") throw new ConfigError("MID_ATTACHMENTS_MIGRATION must be true or false.");
  const config = { enabled: value === "true", concurrency: 2, apiVersion: env.MONDAY_API_VERSION || null };
  if (config.enabled) {
    if (env.GOOGLE_DRIVE_ENABLED !== "true") throw new ConfigError("MID_ATTACHMENTS_MIGRATION=true needs GOOGLE_DRIVE_ENABLED=true.");
    if (!env.MID_MIGRATION_MONDAY_TOKEN) throw new ConfigError("MID_ATTACHMENTS_MIGRATION=true needs MID_MIGRATION_MONDAY_TOKEN.");
    config.concurrency = wholeNumberSetting(env, "MID_MIGRATION_CONCURRENCY", 2, 1, 3);
  }
  Object.defineProperty(config, "mondayToken", { value: config.enabled ? env.MID_MIGRATION_MONDAY_TOKEN : null, enumerable: false });
  return Object.freeze(config);
}

// monday.com integration (one-way into JARC). Off unless MONDAY_INTEGRATION_ENABLED=true; usable only when the OAuth
// app credentials, redirect URI and token-encryption key are all set. Secrets are non-enumerable (never in JSON or logs).
function loadMondayConfig(env) {
  const httpsUrl = (value, name) => { let url; try { url = new URL(value); } catch { throw new ConfigError(`${name} must be a full URL.`); } if (url.protocol !== "https:" && url.hostname !== "localhost") throw new ConfigError(`${name} must use https.`); return url.toString(); };
  let tokenKey = null;
  if (env.MONDAY_TOKEN_KEY) { tokenKey = Buffer.from(env.MONDAY_TOKEN_KEY, "base64"); if (tokenKey.length !== 32) throw new ConfigError("MONDAY_TOKEN_KEY must be 32 random bytes, base64-encoded (for example: openssl rand -base64 32)."); }
  const redirectUri = env.MONDAY_REDIRECT_URI ? httpsUrl(env.MONDAY_REDIRECT_URI, "MONDAY_REDIRECT_URI") : null;
  if (env.MONDAY_API_VERSION && !/^\d{4}-\d{2}$/.test(env.MONDAY_API_VERSION)) throw new ConfigError("MONDAY_API_VERSION must look like 2026-07.");
  const required = { MONDAY_CLIENT_ID: env.MONDAY_CLIENT_ID, MONDAY_CLIENT_SECRET: env.MONDAY_CLIENT_SECRET, MONDAY_REDIRECT_URI: redirectUri, MONDAY_TOKEN_KEY: tokenKey };
  const missing = Object.entries(required).filter(([, v]) => !v).map(([k]) => k);
  const config = {
    enabled: env.MONDAY_INTEGRATION_ENABLED === "true", configured: missing.length === 0, missing,
    clientId: env.MONDAY_CLIENT_ID || null, redirectUri, apiVersion: env.MONDAY_API_VERSION || null,
    scopes: env.MONDAY_SCOPES || "me:read boards:read workspaces:read",
    // monday.com's documented OAuth flow (tokens don't expire). Its newer OAuth 2.1 flow (expiring tokens, refresh, PKCE)
    // is not supported yet.
    oauth: { authorizeUrl: "https://auth.monday.com/oauth2/authorize", tokenUrl: "https://auth.monday.com/oauth2/token" }
  };
  Object.defineProperties(config, { clientSecret: { value: env.MONDAY_CLIENT_SECRET || null, enumerable: false }, signingSecret: { value: env.MONDAY_SIGNING_SECRET || null, enumerable: false }, tokenKey: { value: tokenKey, enumerable: false } });
  return Object.freeze(config);
}

// Account Management (Phase M4.3; auth/accounts.js).
//   ACCOUNT_MANAGEMENT          off (default) | staged | enforced. Any other value stops startup (never guessed).
//                               staged and enforced need AUTH_MODE=entra. Production (Phase M4.4A): off or staged only;
//                               enforced needs a separate approval, so it stops startup there (never silently ignored).
//   JARC_SUPER_ADMIN_TENANT_ID  the intended first Super Admin: Microsoft tenant ID (must be ENTRA_TENANT_ID) …
//   JARC_SUPER_ADMIN_OBJECT_ID  … and immutable Entra object ID. Both or neither.
//   JARC_SUPER_ADMIN_EMAIL      optional cross-check of the stored JARC user's email (never the identity itself).
// These are identifiers, not secrets. Being configured grants nothing: the person must still sign in with these exact
// verified claims AND the JARC.Admin app role, and claim the role explicitly (POST /api/v1/accounts/bootstrap).
function loadAccountConfig(env, nodeEnv, authMode, entra) {
  const mode = env.ACCOUNT_MANAGEMENT ? env.ACCOUNT_MANAGEMENT : "off";
  if (!["off", "staged", "enforced"].includes(mode)) throw new ConfigError("ACCOUNT_MANAGEMENT must be off, staged or enforced (exactly, lower case), or unset for off.");
  if (mode === "enforced" && nodeEnv === "production") throw new ConfigError("ACCOUNT_MANAGEMENT=enforced is not approved for production yet. Use staged (observation mode) or leave it unset.");
  if (mode !== "off" && authMode !== "entra") throw new ConfigError(`ACCOUNT_MANAGEMENT=${mode} needs AUTH_MODE=entra (accounts are Microsoft Entra identities).`);
  const tenantId = env.JARC_SUPER_ADMIN_TENANT_ID || "", objectId = env.JARC_SUPER_ADMIN_OBJECT_ID || "";
  let superAdmin = null;
  if (tenantId || objectId) {
    if (!tenantId || !objectId) throw new ConfigError("Set both JARC_SUPER_ADMIN_TENANT_ID and JARC_SUPER_ADMIN_OBJECT_ID, or neither.");
    for (const [name, value] of [["JARC_SUPER_ADMIN_TENANT_ID", tenantId], ["JARC_SUPER_ADMIN_OBJECT_ID", objectId]]) if (!GUID.test(value)) throw new ConfigError(`${name} must be a GUID.`);
    if (entra && tenantId.toLowerCase() !== entra.tenantId) throw new ConfigError("JARC_SUPER_ADMIN_TENANT_ID must be the same tenant as ENTRA_TENANT_ID (no cross-tenant administrators).");
    const email = env.JARC_SUPER_ADMIN_EMAIL || null;
    if (email && (email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(email))) throw new ConfigError("JARC_SUPER_ADMIN_EMAIL must be an email address.");
    superAdmin = Object.freeze({ tenantId: tenantId.toLowerCase(), objectId: objectId.toLowerCase(), email: email ? email.toLowerCase() : null });
  }
  return Object.freeze({ mode, superAdmin });
}

// Members-only workspaces (EM plan 53, Column plan 21 §1.2 "I1"; auth/access.js):
//   JARC_MEMBERS_ONLY_WORKSPACE_IDS   workspace _ids (24 lower-case hex characters) separated by commas, optional spaces around each.
//                                     In a listed workspace shared access (development_shared / beta open editing) does NOT
//                                     apply: only real active memberships and SYSTEM_ADMIN see it (non-members get 404).
//                                     At most MAX_MEMBERS_ONLY ids. An empty item, a duplicate, upper case, another separator or
//                                     anything not 24-hex stops startup (ConfigError, the value is never echoed). A well-formed
//                                     id with no workspace is NOT fatal (System Health counts it), so deleting it can't block a boot.
//   JARC_MEMBERS_ONLY_TOKEN_ISSUANCE  off (default; unset or empty) | workspace_admins. Who may create or rotate an API token that
//                                     covers a listed workspace: off = nobody (G4 validation); workspace_admins = a JARC API
//                                     administrator whose OWN active membership there is WORKSPACE_ADMIN (after the account cap).
//                                     Viewer / Member / Editor / Contributor memberships, shared access and JARC.Admin never.
const MAX_MEMBERS_ONLY = 50;
const MEMBERS_ONLY_ISSUANCE = ["off", "workspace_admins"];
function loadMembersOnlyConfig(env) {
  const raw = env.JARC_MEMBERS_ONLY_WORKSPACE_IDS;
  const issuanceRaw = env.JARC_MEMBERS_ONLY_TOKEN_ISSUANCE;
  const tokenIssuance = issuanceRaw === undefined || issuanceRaw === "" ? "off" : issuanceRaw;
  if (!MEMBERS_ONLY_ISSUANCE.includes(tokenIssuance)) throw new ConfigError("JARC_MEMBERS_ONLY_TOKEN_ISSUANCE must be off or workspace_admins (exactly, lower case), or unset for off.");
  if (raw === undefined || raw === "") return Object.freeze({ workspaceIds: Object.freeze([]), tokenIssuance });
  if (typeof raw !== "string") throw new ConfigError("JARC_MEMBERS_ONLY_WORKSPACE_IDS must list workspace IDs separated by commas.");
  const items = raw.split(",").map((item) => item.trim());
  if (items.some((id) => !/^[0-9a-f]{24}$/.test(id))) throw new ConfigError("JARC_MEMBERS_ONLY_WORKSPACE_IDS must list workspace IDs (24 lower-case hexadecimal characters) separated by commas, with no empty items.");
  if (new Set(items).size !== items.length) throw new ConfigError("JARC_MEMBERS_ONLY_WORKSPACE_IDS lists the same workspace more than once.");
  if (items.length > MAX_MEMBERS_ONLY) throw new ConfigError(`JARC_MEMBERS_ONLY_WORKSPACE_IDS can list at most ${MAX_MEMBERS_ONLY} workspaces.`);
  return Object.freeze({ workspaceIds: Object.freeze(items), tokenIssuance });
}

// Unset or empty: role_based (the documented default). Any other value must be exactly one of ACCESS_POLICIES; anything else
// (another spelling, case or surrounding spaces) stops startup in every environment, because guessing would silently switch
// shared access on or off. The message names the variable and the allowed values only, never the value that was set.
function loadAccessPolicy(env) {
  const value = env.ACCESS_POLICY;
  if (value === undefined || value === "") return "role_based";
  if (!ACCESS_POLICIES.includes(value)) throw new ConfigError(`ACCESS_POLICY must be ${ACCESS_POLICIES.join(" or ")} (exactly, lower case), or unset for role_based.`);
  return value;
}

// TEMPORARY beta collaboration (auth/access.js). Unset, empty or "false": off; "true": on. Anything else stops startup.
function loadBetaOpenEditing(env) {
  const value = env.JARC_BETA_OPEN_EDITING;
  if (value === undefined || value === "" || value === "false") return false;
  if (value === "true") return true;
  throw new ConfigError("JARC_BETA_OPEN_EDITING must be true or false (exactly, lower case), or unset for false.");
}

function assertJarcDatabaseName(name) {
  if (name !== JARC_DB_NAME) {
    throw new ConfigError(`MONGODB_DB_NAME must be exactly "${JARC_DB_NAME}". JARC Database shares its Atlas cluster with other applications and never uses another database.`);
  }
}

// Accepts only MongoDB connection strings whose path names no database, or the JARC database. A database in the
// URI path also becomes the default authentication database, so another application's database there is refused.
// Error messages never include the connection string.
function assertMongoUri(uri) {
  const match = /^mongodb(\+srv)?:\/\/([^/?#]+)(\/[^?#]*)?/.exec(uri);
  if (!match) throw new ConfigError("MONGODB_URI must be a mongodb:// or mongodb+srv:// connection string.");
  let pathDb;
  try { pathDb = decodeURIComponent((match[3] || "/").slice(1)); } catch { throw new ConfigError("MONGODB_URI is not a valid connection string."); }
  if (pathDb && pathDb !== JARC_DB_NAME) throw new ConfigError(`MONGODB_URI names a different database in its path. Remove it (or use "${JARC_DB_NAME}"); the database always comes from MONGODB_DB_NAME.`);
}

module.exports = { MAX_MEMBERS_ONLY, MAX_CONVERSION_BOARDS, FEATURE_SWITCHES, MIRROR_MODES, parseMirrorColumns, normalizeMirrorColumns, loadConfig, loadColumnConversion, loadAccountConfig, loadApiWriteConfig, describeApiWrite, MAX_API_WRITE_BOARDS, loadMondayConfig, loadGoogleDriveConfig, loadMidAttachmentsConfig, loadAttachmentConfig, loadApiAdminObjectIds, loadFabricDataConfig, loadEmployeeConfig, assertJarcDatabaseName, ConfigError, JARC_DB_NAME, ACCESS_POLICIES };
