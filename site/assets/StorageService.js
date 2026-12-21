// Storage boundary (Stage 6) with an asynchronous contract (Stage 8).
//
//   AppView → AppController → BoardModel / AuthModel → StorageService → LocalAsyncAdapter → browser storage (default)
//                                                                       → ApiAdapter → fetch → /api/v1/state (Stage 9, transitional)
//                                                                       → ResourceApiAdapter → fetch → /api/v1 resources → MongoDB
//                                                                         (Stage 11, ResourceApiAdapter.js, opt-in ?storage=resource)
//
// Application state is loaded and saved through Promises, so either adapter works without UI changes.
// LocalAsyncAdapter is the only code that touches localStorage/sessionStorage. StorageService owns the stored
// schema version, the split between shared application data and per-user state, and the list of named data
// operations.

// Predictable errors between storage and the model/UI. Raw browser exceptions are kept in `cause` only.
class StorageError extends Error {
  constructor(code, message, cause) { super(message); this.name = "StorageError"; this.code = code; this.cause = cause; }
}
StorageError.CODES = Object.freeze({
  UNAVAILABLE: "STORAGE_UNAVAILABLE", // storage blocked, disabled or throwing (private mode, browser policy)
  QUOTA: "STORAGE_QUOTA",             // browser storage is full
  INVALID_DATA: "INVALID_DATA",       // stored data can't be parsed or has an unusable shape/version
  NOT_FOUND: "NOT_FOUND",             // the item no longer exists
  // Future API adapter codes (Stage 7 error contract). The local adapter does not produce these yet.
  VALIDATION_ERROR: "VALIDATION_ERROR", UNAUTHENTICATED: "UNAUTHENTICATED", FORBIDDEN: "FORBIDDEN", CONFLICT: "CONFLICT",
  PAYLOAD_TOO_LARGE: "PAYLOAD_TOO_LARGE", RATE_LIMITED: "RATE_LIMITED", SERVICE_UNAVAILABLE: "SERVICE_UNAVAILABLE",
  OFFLINE: "OFFLINE", INTERNAL_ERROR: "INTERNAL_ERROR",
  ACCOUNT_DISABLED: "ACCOUNT_DISABLED", // Entra sign-in: the JARC account is disabled
  ACCOUNT_PENDING: "ACCOUNT_PENDING",   // Account Management: the JARC account is waiting for approval
  CONVERSION_REFUSED: "CONVERSION_REFUSED", // a column type change the server refused (values incompatible or lossy); nothing changed
  REAUTH_REQUIRED: "REAUTH_REQUIRED",   // P4-0: a sensitive administrator write needs a recent sign-in (the session stays valid)
  COLUMN_CONVERTING: "COLUMN_CONVERTING", // a write to a column the server is converting to another type (409); nothing changed
  CANCELLED: "CANCELLED"              // internal: a queued save skipped because an earlier save failed
});
// CONVERSION_REFUSED (and a type-change dry run) carry counts in `details`. Only numbers, known reason codes and at most
// three short masked examples are kept; any other server text is dropped, so nothing raw from the server is ever shown.
// Reasons are compared in lower case (the server sends e.g. "BOARD_TOO_LARGE"); unknown reasons are dropped.
StorageError.CONVERSION_REASONS = Object.freeze(["board_too_large", "incompatible_values", "people_references", "too_many_options", "preview_stale"]);
StorageError.LOSSY_KEYS = Object.freeze(["truncatedMulti", "leadingZero", "longNumber", "invalidDate", "ambiguousDate", "tooManyOptions", "peopleReferences"]);
StorageError.conversionDetails = (raw) => {
  const src = raw && typeof raw === "object" ? raw : {};
  const count = (v) => (Number.isFinite(Number(v)) && v !== null && v !== "" && typeof v !== "boolean" && Number(v) >= 0 ? Math.floor(Number(v)) : null);
  const type = (v) => (typeof v === "string" && /^[a-z][a-z_]{0,30}$/.test(v) ? v : null);
  const lossy = {};
  for (const key of StorageError.LOSSY_KEYS) { const n = count(src.lossy?.[key]); if (n) lossy[key] = n; }
  const examples = (Array.isArray(src.examples) ? src.examples : []).filter((e) => typeof e === "string" && e.trim()).slice(0, 3)
    // eslint-disable-next-line no-control-regex
    .map((e) => { const t = e.replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g, " ").trim(); return t.length > 60 ? `${t.slice(0, 59)}…` : t; });
  const named = typeof src.reason === "string" ? src.reason.toLowerCase() : null;
  const reason = StorageError.CONVERSION_REASONS.includes(named) ? named : null;
  const out = { from: type(src.from), to: type(src.to), total: count(src.total), populated: count(src.populated), convertible: count(src.convertible), incompatible: count(src.incompatible) || 0, lossy, examples, reason, tooLarge: src.tooLarge === true || reason === "board_too_large" };
  out.lossyTotal = Object.values(lossy).reduce((a, b) => a + b, 0);
  return out;
};
// VALIDATION_ERROR details for a refused link / email / phone value: { field, reason } with a known reason, else null.
StorageError.VALUE_REASONS = Object.freeze(["scheme", "invalid-url", "control-characters", "too-long", "type", "invalid-email", "invalid-phone"]);
StorageError.valueDetails = (raw) => {
  if (!raw || typeof raw !== "object" || !StorageError.VALUE_REASONS.includes(raw.reason)) return null;
  return { field: typeof raw.field === "string" && /^[A-Za-z0-9_.-]{1,100}$/.test(raw.field) ? raw.field : null, reason: raw.reason };
};
// S0-B: a filter the server refused because it names a Connect / Mirror column this reader can't open: { reason, field } (the
// column's key, a column the reader's board already lists), else null. The server's text is never kept.
StorageError.filterDetails = (raw) => (raw && typeof raw === "object" && raw.reason === "restricted-filter" && typeof raw.field === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(raw.field) ? { reason: "restricted-filter", field: raw.field } : null);
// Fabric Data refusals (URLs under /fabric/ only): the few details its pages use, each one checked: all (true: the request
// needs a date range or an exact company because it asked for all records), rows / max / min (whole numbers), path and reason
// (short code-like text). Kept in error.cause.details; the server's message and anything else are dropped. Else null.
StorageError.fabricDetails = (raw) => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {}, int = (v) => (Number.isInteger(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER ? v : null);
  if (raw.all === true) out.all = true;
  for (const key of ["rows", "max", "min"]) { const n = int(raw[key]); if (n !== null) out[key] = n; }
  if (typeof raw.path === "string" && /^[$A-Za-z0-9_.[\]-]{1,100}$/.test(raw.path)) out.path = raw.path;
  if (typeof raw.reason === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(raw.reason)) out.reason = raw.reason;
  return Object.keys(out).length ? out : null;
};
// A Retry-After header → seconds to wait (0–120), or null: a number of seconds, or an HTTP date (then the time left until it).
// Anything else (missing, negative, not finite, longer than two minutes) is null: the caller then uses its own wait.
StorageError.retryAfter = (raw, now = Date.now()) => {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text || text.length > 64) return null;
  let seconds = null;
  if (/^\d{1,6}(\.\d{1,6})?$/.test(text)) seconds = Number(text);
  else if (/[A-Za-z]/.test(text)) { const at = Date.parse(text); if (Number.isFinite(at)) seconds = Math.max(0, Math.ceil((at - now) / 1000)); }
  return seconds !== null && Number.isFinite(seconds) && seconds >= 0 && seconds <= 120 ? seconds : null;
};
// True when a Retry-After header is a well-formed wait LONGER than the two minutes retryAfter() returns (a number of seconds
// above 120, or an HTTP date more than 120 s ahead). The server did name a wait: a caller must not fall back to a shorter one of
// its own. Anything malformed (negative, text, not finite) is false, as is a wait retryAfter() returns.
StorageError.retryAfterOver = (raw, now = Date.now()) => {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text || text.length > 64) return false;
  if (/^\d{1,15}(\.\d{1,6})?$/.test(text)) return Number(text) > 120;
  if (/[A-Za-z]/.test(text)) { const at = Date.parse(text); return Number.isFinite(at) && Math.ceil((at - now) / 1000) > 120; }
  return false;
};
// The one place that turns an error code into user-facing text. Never includes raw exceptions, stacks or tokens.
// retryable: a user-triggered Retry can help. offline: the connection to the data service is down.
StorageError.describe = (codeOrError) => {
  const code = typeof codeOrError === "string" ? codeOrError : codeOrError?.code;
  const C = StorageError.CODES;
  const messages = {
    [C.QUOTA]: ["Browser storage is full — your latest change wasn't saved. Export a backup from Settings → Data.", true],
    [C.UNAVAILABLE]: ["Changes couldn't be saved in this browser. Export a backup from Settings → Data, then use Retry.", true],
    [C.INVALID_DATA]: ["That change isn't valid and wasn't saved.", false],
    [C.VALIDATION_ERROR]: ["That change isn't valid and wasn't saved.", false],
    [C.NOT_FOUND]: ["This item no longer exists. Reload to see the latest data.", false],
    [C.UNAUTHENTICATED]: ["Your session has expired. Sign in again to keep working.", false],
    [C.ACCOUNT_DISABLED]: ["Your JARC account doesn't have access. Contact a JARC administrator.", false],
    [C.ACCOUNT_PENDING]: ["Your JARC account is waiting for approval by a JARC administrator.", false],
    [C.CONVERSION_REFUSED]: ["This column can't be converted because some existing values are incompatible or could lose information. Your data has not been changed.", false],
    [C.REAUTH_REQUIRED]: ["For security, sign in again to continue this administrator action.", false],
    [C.COLUMN_CONVERTING]: ["This column is being converted to another type, so it can't be edited right now. Your change wasn't saved — try again when the conversion has finished.", false],
    [C.FORBIDDEN]: ["You don't have permission to make this change.", false],
    [C.CONFLICT]: ["Someone else changed this item. Reload to see the latest version.", false],
    [C.PAYLOAD_TOO_LARGE]: ["This is too large to save.", false],
    [C.RATE_LIMITED]: ["Too many changes at once — wait a moment, then use Retry.", true],
    [C.SERVICE_UNAVAILABLE]: ["The service is unavailable — your change wasn't saved. Use Retry in a moment.", true],
    [C.OFFLINE]: ["Offline — changes can't be saved.", true],
    [C.INTERNAL_ERROR]: ["Something went wrong and your change wasn't saved.", true]
  };
  const [message, retryable] = messages[code] || messages[C.INTERNAL_ERROR];
  return { code: code || C.INTERNAL_ERROR, message, retryable, offline: code === C.OFFLINE || code === C.SERVICE_UNAVAILABLE };
};
// After resource mode has reloaded the server's latest copy (conflict or deleted elsewhere). Nothing to retry.
StorageError.describeRefreshed = (code) => ({
  code,
  message: code === StorageError.CODES.NOT_FOUND ? "This item was deleted by another user. The latest data has been loaded." : "This item was changed by another user. The latest version has been loaded.",
  retryable: false, offline: false
});
// PE-1: a write whose outcome is UNKNOWN (error.unconfirmed): it was sent, but no answer arrived (the browser's timeout, or the
// connection broke after sending), so the server may have done it. Never "wasn't saved": JARC checks the server before any Retry.
StorageError.describeUnconfirmed = (code) => ({
  code,
  message: "JARC couldn't confirm whether your change was saved: no proper answer came back from the server. Retry checks the server first and never creates anything a second time.",
  retryable: true, offline: code === StorageError.CODES.OFFLINE || code === StorageError.CODES.SERVICE_UNAVAILABLE, unconfirmed: true
});
StorageError.from = (error) => {
  if (error instanceof StorageError) return error;
  const quota = error?.name === "QuotaExceededError" || error?.name === "NS_ERROR_DOM_QUOTA_REACHED" || error?.code === 22 || error?.code === 1014 || /quota/i.test(String(error?.message));
  return quota
    ? new StorageError(StorageError.CODES.QUOTA, "Browser storage is full.", error)
    : new StorageError(StorageError.CODES.UNAVAILABLE, "Browser storage is unavailable (it may be blocked by private browsing or browser settings).", error);
};

// Browser persistence only: key names, legacy key lookup, raw reads/writes, and error translation.
// Application state uses the asynchronous contract (readAppState / writeAppState return Promises) that a future
// ApiAdapter will also implement. Preferences, temporary sign-in values and the recovery helpers stay synchronous:
// they are per-device browser state, not application data.
class LocalAsyncAdapter {
  constructor() {
    this.mode = "local";
    this.keys = Object.freeze({
      app: "jarc-database-data",
      legacyApp: ["medtek", "database", "v9"].join("-"), // pre-JARC key; read-only, never deleted
      preferences: Object.freeze({
        navCollapsed: "jarc-nav-collapsed",
        workspaceSectionCollapsed: "jarc-workspace-collapsed",
        rememberedUsername: "medtek-remembered-username",
        lastLogin: "medtek-last-login",
        persistentSignIn: "medtek-auth-session"
      }),
      session: Object.freeze({
        signIn: "medtek-auth-session",
        failedAttempts: "medtek-failed-attempts",
        lockedUntil: "medtek-locked-until",
        screenLocked: "medtek-screen-locked",
        lastActivity: "medtek-last-activity"
      })
    });
  }
  area(name) {
    let store;
    try { store = name === "session" ? window.sessionStorage : window.localStorage; } catch (error) { throw StorageError.from(error); }
    if (!store) throw new StorageError(StorageError.CODES.UNAVAILABLE, "Browser storage is unavailable.");
    return store;
  }
  read(areaName, key) { try { return this.area(areaName).getItem(key); } catch (error) { throw StorageError.from(error); } }
  write(areaName, key, value) { try { this.area(areaName).setItem(key, String(value)); } catch (error) { throw StorageError.from(error); } }
  remove(areaName, key) { try { this.area(areaName).removeItem(key); } catch (error) { throw StorageError.from(error); } }
  keyFor(group, name) { const key = this.keys[group]?.[name]; if (!key) throw new Error(`Unknown ${group} key "${name}"`); return key; }

  // Application state: the current key, falling back to the legacy key. Returns raw text; parsing is the service's job.
  async readAppState() {
    const current = this.read("local", this.keys.app);
    if (current !== null) return { raw: current, source: "current" };
    const legacy = this.read("local", this.keys.legacyApp);
    return legacy !== null ? { raw: legacy, source: "legacy" } : { raw: null, source: "none" };
  }
  async writeAppState(text) { this.write("local", this.keys.app, text); }
  readRawAppState() { return this.read("local", this.keys.app); }
  clearAppState() { this.remove("local", this.keys.app); } // explicit user action only (recovery screen)
}

// Application state over HTTP (Stage 9): the same async contract as LocalAsyncAdapter, against the Express API on
// the same origin. Uses the TRANSITIONAL development endpoints GET/PUT /api/v1/state, which the resource API
// (/api/v1/workspaces, /boards, /records) replaces later. Preferences and temporary sign-in values are per-device,
// so they stay in browser storage through a LocalAsyncAdapter. No credentials or secrets are used or stored here.
class ApiAdapter {
  constructor({ baseUrl = "/api/v1", timeoutMs = ApiAdapter.TIMEOUT_MS, fetch: fetchImpl, device = new LocalAsyncAdapter() } = {}) {
    this.mode = "api";
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl || ((...args) => window.fetch(...args));
    this.device = device;
    this.keys = device.keys;
  }
  static TIMEOUT_MS = 15000;
  // HTTP status → StorageError code. Unlisted 4xx/5xx statuses become INTERNAL_ERROR.
  static STATUS_CODES = Object.freeze({
    400: "VALIDATION_ERROR", 422: "VALIDATION_ERROR", 401: "UNAUTHENTICATED", 403: "FORBIDDEN", 404: "NOT_FOUND",
    409: "CONFLICT", 413: "PAYLOAD_TOO_LARGE", 429: "RATE_LIMITED", 500: "INTERNAL_ERROR",
    502: "SERVICE_UNAVAILABLE", 503: "SERVICE_UNAVAILABLE", 504: "SERVICE_UNAVAILABLE"
  });
  static codeForStatus(status) { return ApiAdapter.STATUS_CODES[status] || StorageError.CODES.INTERNAL_ERROR; }

  // Entra sign-in (resource mode, AUTH_MODE=entra): the HttpOnly session cookie travels automatically with same-origin
  // requests; requests that change data also carry the session's CSRF token — only ever to this origin, never logged.
  useCsrfToken(token) { this.csrfToken = token || null; }
  isSameOrigin(url) {
    try { return new URL(url, window.location.origin).origin === window.location.origin; } catch { return false; }
  }

  // Per-device values stay local in API mode.
  read(areaName, key) { return this.device.read(areaName, key); }
  write(areaName, key, value) { this.device.write(areaName, key, value); }
  remove(areaName, key) { this.device.remove(areaName, key); }
  keyFor(group, name) { return this.device.keyFor(group, name); }

  async readAppState() {
    let body;
    try { body = await this.request("GET", "/state"); }
    catch (error) {
      // Loading has its own wording; connection and timeout messages already fit.
      if (error.code === StorageError.CODES.OFFLINE || /took too long/.test(error.message)) throw error;
      throw new StorageError(error.code, "The JARC server couldn't load your workspace. Try again in a moment.", error.cause);
    }
    if (!body || typeof body !== "object" || !("state" in body)) throw new StorageError(StorageError.CODES.INTERNAL_ERROR, "The JARC server sent a response JARC can't use. Try again in a moment.");
    return body.state === null ? { raw: null, source: "none" } : { raw: JSON.stringify(body.state), source: "api" };
  }
  async writeAppState(text) { await this.request("PUT", "/state", text); }
  // The recovery screen's download/clear actions apply to browser storage only; server data is never cleared here.
  readRawAppState() { return null; }
  clearAppState() { throw new StorageError(StorageError.CODES.FORBIDDEN, "Server data can't be cleared from this screen."); }
  // PE-2: the connectivity check (StorageService.checkConnection): the server's readiness (GET /api/v1/health/ready, public, no
  // data). Resolves only when the server answered 200; a background request, so it never extends the session.
  async ping() { await this.request("GET", "/health/ready", undefined, { background: true }); return true; }

  // One request with a timeout. Resolves with the parsed JSON body; rejects only with StorageError (safe messages,
  // the raw failure kept in `cause`). Nothing is ever retried automatically.
  // background: the app's own refreshes (not something the person did) — the server doesn't extend the session's
  // idle timeout for them.
  // signal: the caller's AbortSignal (a search that a newer one replaced): the request is aborted and rejects with an
  // AbortError (name "AbortError"), which callers ignore.
  async request(method, path, body, { background = false, signal = null } = {}) {
    const url = this.baseUrl + path;
    const csrf = this.csrfToken && !(method === "GET" || method === "HEAD") && this.isSameOrigin(url) ? this.csrfToken : null;
    return this.send(method, url, body, csrf, background, signal);
  }

  // PE-1: a write (anything but GET / HEAD) that was sent but got no usable answer is marked error.unconfirmed = true: the browser's
  // timeout, a connection that broke while the browser was online, or an OK answer whose body couldn't be read. The server may have
  // done it. A write the browser provably couldn't send (it reported itself offline before sending) stays a confirmed OFFLINE.
  async send(method, url, body, csrf, background = false, signal = null) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const cancelled = () => { const e = new Error("The request was cancelled."); e.name = "AbortError"; return e; };
    if (signal) { if (signal.aborted) { clearTimeout(timer); throw cancelled(); } signal.addEventListener("abort", () => controller.abort(), { once: true }); }
    const fail = (code, message, cause) => new StorageError(code, message || StorageError.describe(code).message, cause);
    const write = !(method === "GET" || method === "HEAD");
    const offlineBefore = typeof navigator !== "undefined" && navigator?.onLine === false;
    const unknown = (error) => { if (write) error.unconfirmed = true; return error; };
    const late = write ? "The JARC server took too long to respond, so JARC can't tell yet whether your change was saved." : "The JARC server took too long to respond. Try again in a moment.";
    try {
      let response;
      try {
        const headers = body === undefined ? { Accept: "application/json" } : { Accept: "application/json", "Content-Type": "application/json" };
        if (csrf) headers["X-CSRF-Token"] = csrf;
        if (background) headers["X-JARC-Background"] = "1";
        response = await this.fetch(url, { method, body, signal: controller.signal, credentials: "same-origin", cache: "no-store", headers });
      } catch (error) {
        if (signal?.aborted) throw cancelled();
        if (controller.signal.aborted) throw unknown(fail(StorageError.CODES.SERVICE_UNAVAILABLE, late, error));
        const offline = fail(StorageError.CODES.OFFLINE, "Can't reach the JARC server. Check your connection, then try again.", error);
        throw offlineBefore ? offline : unknown(offline);
      }
      // The server's application version (X-JARC-Version): an outdated tab offers a reload (BuildCheck.js). Read only.
      try { window.JarcBuildCheck?.observe?.(response.headers?.get?.("X-JARC-Version") ?? null, response.ok); } catch { /* never affects the request */ }
      if (!response.ok) {
        // Only the error code is read from the body (never its text): it tells a disabled account from other 403s.
        // CONVERSION_REFUSED also keeps its counts (sanitised by StorageError.conversionDetails; no server text).
        let serverCode = null, serverDetails = null;
        try { const failure = (await response.json())?.error; serverCode = failure?.code ?? null; serverDetails = failure?.details ?? null; } catch { /* not JSON */ }
        let error;
        if (serverCode === StorageError.CODES.CONVERSION_REFUSED && [400, 409, 422].includes(response.status)) {
          error = fail(StorageError.CODES.CONVERSION_REFUSED, null, { status: response.status, serverCode });
          error.details = StorageError.conversionDetails(serverDetails);
        } else if (serverCode === StorageError.CODES.VALIDATION_ERROR && response.status === 400 && StorageError.filterDetails(serverDetails)) {
          error = fail(StorageError.CODES.VALIDATION_ERROR, null, { status: response.status, serverCode });
          error.details = StorageError.filterDetails(serverDetails);
        } else if (serverCode === StorageError.CODES.VALIDATION_ERROR && response.status === 400 && StorageError.valueDetails(serverDetails)) {
          // A refused link / email / phone value: which field and why (a known reason code), never the value or any text.
          error = fail(StorageError.CODES.VALIDATION_ERROR, null, { status: response.status, serverCode });
          error.details = StorageError.valueDetails(serverDetails);
        } else if (serverCode === StorageError.CODES.COLUMN_CONVERTING && response.status === 409) {
          // Column conversion engine: the column is locked. The app shows why and the conversion's progress (ConversionPanel).
          error = fail(StorageError.CODES.COLUMN_CONVERTING, null, { status: response.status, serverCode });
          window.dispatchEvent?.(new CustomEvent("jarc-column-converting"));
        } else if (serverCode === StorageError.CODES.ACCOUNT_DISABLED) {
          error = fail(StorageError.CODES.ACCOUNT_DISABLED, null, { status: response.status });
          window.dispatchEvent?.(new CustomEvent("jarc-access-denied"));
        } else if (serverCode === StorageError.CODES.ACCOUNT_PENDING) {
          error = fail(StorageError.CODES.ACCOUNT_PENDING, null, { status: response.status });
          window.dispatchEvent?.(new CustomEvent("jarc-account-pending"));
        } else if (serverCode === StorageError.CODES.REAUTH_REQUIRED && response.status === 403) {
          // P4-0: the administrator sign-in is too old for this action. The session stays valid; the app offers "Sign in again".
          error = fail(StorageError.CODES.REAUTH_REQUIRED, null, { status: response.status, serverCode });
          window.dispatchEvent?.(new CustomEvent("jarc-reauth-required"));
        } else if (this.csrfToken && (response.status === 401 || serverCode === "CSRF_INVALID")) {
          // The signed-in session ended (expired, signed out elsewhere, or no longer valid): nothing is retried.
          error = fail(StorageError.CODES.UNAUTHENTICATED, null, { status: response.status });
          window.dispatchEvent?.(new CustomEvent("jarc-session-expired"));
        } else error = fail(ApiAdapter.codeForStatus(response.status), null, { status: response.status, serverCode });
        // PE-1 (M2): a gateway answer (502 / 504), or any 5xx without the app's own JSON error, may come from the proxy after the
        // app already committed the write (the instance died or was replaced before answering): the outcome is unknown. The app's
        // own 5xx with its JSON error code (e.g. 503 SERVICE_UNAVAILABLE, database down) stays a confirmed failure.
        if (write && (response.status === 502 || response.status === 504 || (response.status >= 500 && !serverCode))) {
          error.unconfirmed = true;
          error.message = "The JARC server didn't answer properly, so JARC can't tell yet whether your change was saved.";
        }
        // Additive (nothing above changes): how long the server asked to wait (Retry-After → error.cause.retryAfter, seconds),
        // and for Fabric Data the checked details of its refusal (error.cause.details). Never the server's text.
        try {
          if (error.cause && typeof error.cause === "object") {
            const retryAfter = StorageError.retryAfter(response.headers?.get?.("Retry-After") ?? null);
            if (retryAfter !== null) error.cause.retryAfter = retryAfter;
            const onFabric = /\/fabric\//.test(String(url));
            // Fabric Data only: a wait longer than two minutes is not dropped, it is marked (the page then pauses instead of
            // asking again after a shorter wait of its own). No number is kept for it.
            if (onFabric && retryAfter === null && StorageError.retryAfterOver(response.headers?.get?.("Retry-After") ?? null)) error.cause.retryAfterOver = true;
            const fabric = onFabric ? StorageError.fabricDetails(serverDetails) : null;
            if (fabric) error.cause.details = fabric;
          }
        } catch { /* never affects the error itself */ }
        // The server's X-Request-Id for this failure: a reference an administrator can find on System Health and in the log.
        const requestId = response.headers?.get?.("x-request-id");
        if (requestId && /^[A-Za-z0-9._-]{8,64}$/.test(requestId)) error.requestId = requestId;
        throw error;
      }
      let parsed;
      try { parsed = await response.json(); }
      catch (error) {
        // The server answered OK (a write was done), but its answer couldn't be read: the outcome here is unknown.
        if (controller.signal.aborted) throw unknown(fail(StorageError.CODES.SERVICE_UNAVAILABLE, late, error));
        throw unknown(fail(StorageError.CODES.INTERNAL_ERROR, "The JARC server sent a response JARC can't use. Try again in a moment.", error));
      }
      return parsed;
    } finally { clearTimeout(timer); }
  }
}

class StorageService {
  constructor(adapter) {
    this.adapter = adapter;
    this.extraFields = {}; // unknown top-level fields found on load; written back untouched
    this.lastChange = null;
    this.queue = Promise.resolve(); // saves are written strictly in order
    this.generation = 0;            // bumped by a failed save; saves queued behind it are cancelled, not written
    this.connection = "online";     // "online" | "offline" — reported by adapters; the local adapter is always online
    // PE-1: the last failed save whose outcome is unknown (sent, no answer): { op, boardId, context, create, at }, else null.
    this.unconfirmed = null;
  }
  setConnection(state) {
    if (state === this.connection || !["online", "offline"].includes(state)) return;
    this.connection = state;
    if (state === "offline") this.startChecks(); else this.stopChecks();
    window.dispatchEvent(new CustomEvent("jarc-connection", { detail: state }));
  }

  // ---- PE-2: getting back online by itself -----------------------------------------------------------------------
  // While offline, the server is checked (adapter.ping: GET /api/v1/health/ready) after these delays (the last repeats), each
  // ±20 %, so many tabs don't check together. Only a check that succeeds brings the app back online; the browser's "online" event
  // only makes the next check happen now. No check while the browser reports itself offline, and none once online again.
  // Paused (no timer, no request) while the tab is hidden, or while checkAllowed() says no (the app sets it: signed in and not
  // locked); it resumes with a check when the tab is visible again, on the browser's "online" event, or on resumeChecks().
  static CHECK_DELAYS = [2000, 5000, 10000, 20000, 30000, 60000];
  startChecks() {
    if (this.checkTimer || typeof this.adapter.ping !== "function") return;
    this.checkAttempt = 0;
    if (!this.onlineListener && typeof window.addEventListener === "function") {
      this.onlineListener = () => { if (this.connection === "offline") this.checkConnection(); };
      window.addEventListener("online", this.onlineListener);
      if (typeof document !== "undefined" && typeof document.addEventListener === "function") document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && this.connection === "offline") this.checkConnection(); });
    }
    if (!this.checksPaused()) this.scheduleCheck();
  }
  stopChecks() { clearTimeout(this.checkTimer); this.checkTimer = null; this.checkAttempt = 0; }
  // Starts the checks again if the app is still offline (after signing in again, for example). They pause by themselves otherwise.
  resumeChecks() { if (this.connection === "offline" && !this.checkTimer && !this.checksPaused()) this.checkConnection(); }
  checksPaused() {
    if (typeof document !== "undefined" && document?.visibilityState === "hidden") return true;
    try { return typeof this.checkAllowed === "function" && !this.checkAllowed(); } catch { return true; }
  }
  scheduleCheck() {
    clearTimeout(this.checkTimer);
    const delays = StorageService.CHECK_DELAYS, base = delays[Math.min(this.checkAttempt || 0, delays.length - 1)];
    this.checkTimer = setTimeout(() => { this.checkTimer = null; this.checkConnection(); }, Math.round(base * (0.8 + Math.random() * 0.4)));
    this.checkTimer?.unref?.(); // Node tests only: a pending check never keeps the process alive
  }
  // Resolves true when the server answered (and the app is online again).
  async checkConnection() {
    if (this.connection !== "offline") return true;
    if (this.checking) return this.checking;
    clearTimeout(this.checkTimer); this.checkTimer = null;
    if (this.checksPaused()) return false; // hidden tab, signed out or locked: no request; resumed later (see startChecks)
    this.checking = (async () => {
      let ok = false;
      if (!(typeof navigator !== "undefined" && navigator?.onLine === false)) { try { await this.adapter.ping(); ok = true; } catch { /* still unreachable */ } }
      return ok;
    })();
    const ok = await this.checking;
    this.checking = null;
    if (this.connection !== "offline") return true;
    if (ok) { this.setConnection("online"); return true; }
    this.checkAttempt = (this.checkAttempt || 0) + 1;
    if (!this.checksPaused()) this.scheduleCheck();
    return false;
  }

  // One check now (Retry): resolves when the server answered (the app is online), rejects with a StorageError otherwise.
  async confirmReachable() {
    if (typeof this.adapter.ping !== "function") return true;
    try { await this.adapter.ping(); }
    catch (error) {
      const failure = error instanceof StorageError ? error : StorageError.from(error);
      if (StorageError.describe(failure.code).offline) this.setConnection("offline");
      throw failure;
    }
    this.setConnection("online");
    return true;
  }

  // ---- PE-1: a save whose outcome is unknown ------------------------------------------------------------------------
  // Re-checks the server before anything is sent again: the adapter reads the board (and what was in flight) again. Resolves
  // { pending, reconcile, summary } (commitRemote: the server's current board for model.applyRemote, or null), or null when nothing was unconfirmed.
  // Rejects with a StorageError while the server still can't be reached (the pending outcome is kept).
  async reconcileUnconfirmed() {
    const pending = this.unconfirmed;
    if (!pending) return null;
    let out = null;
    try { out = typeof this.adapter.recheck === "function" ? await this.adapter.recheck(pending) : null; }
    catch (error) {
      const failure = error instanceof StorageError ? error : StorageError.from(error);
      if (StorageError.describe(failure.code).offline) this.setConnection("offline");
      throw failure;
    }
    if (this.unconfirmed === pending) this.unconfirmed = null;
    this.setConnection("online");
    return { pending, reconcile: out?.reconcile || null, summary: out?.summary || null };
  }

  // ---- Application state -------------------------------------------------------------------------------------
  // Shared application data: future server/database resources. Everything else in the blob is per-user state
  // (selection, current screen, settings, profile, inbox, recents) that should not become shared company data.
  static SCHEMA_VERSION = 1;
  static SHARED_FIELDS = Object.freeze(["workspaces", "members"]);
  static USER_FIELDS = Object.freeze(["currentWorkspaceId", "currentBoardId", "currentView", "screen", "settings", "profile", "notifications", "recentBoards", "recentRecords", "recentCommands", "feedSeenAt"]);

  // Returns { data, user, source, migrated }. data/user are null when nothing is stored yet.
  // Throws StorageError(INVALID_DATA | STORAGE_UNAVAILABLE). Never deletes or overwrites unreadable data.
  async loadState() {
    // Resource mode loads workspaces, boards and records from separate endpoints and returns them already split.
    if (this.adapter.loadResourceState) { const { data, user } = await this.adapter.loadResourceState(); return { data, user, source: "resource", migrated: false }; }
    const { raw, source } = await this.adapter.readAppState();
    if (raw === null) return { data: null, user: null, source, migrated: false };
    let parsed;
    try { parsed = JSON.parse(raw); } catch (error) { throw new StorageError(StorageError.CODES.INVALID_DATA, "Your saved data could not be read. It has been left unchanged. Export the browser storage or restore a valid backup before continuing.", error); }
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.workspaces) || !parsed.workspaces.length) throw new StorageError(StorageError.CODES.INVALID_DATA, "Your saved data could not be read. It has been left unchanged. Export the browser storage or restore a valid backup before continuing.");
    const { state, changed } = this.migrate(parsed);
    this.extraFields = Object.fromEntries(Object.entries(state).filter(([key]) => key !== "schemaVersion" && !StorageService.SHARED_FIELDS.includes(key) && !StorageService.USER_FIELDS.includes(key)));
    // Persist the normalized form once (legacy key copied forward, schemaVersion added). The legacy key is kept.
    if (source === "legacy" || changed) { try { await this.adapter.writeAppState(this.serialize(state)); } catch { /* still usable in memory; the next save reports the failure */ } }
    return { data: this.pick(state, StorageService.SHARED_FIELDS), user: this.pick(state, StorageService.USER_FIELDS), source, migrated: source === "legacy" || changed };
  }
  // Schema migrations: backward compatible, idempotent and non-destructive (only adds what is missing).
  migrate(stored) {
    const version = stored.schemaVersion;
    if (version !== undefined && !(Number.isInteger(version) && version >= 1)) throw new StorageError(StorageError.CODES.INVALID_DATA, "Your saved data has an unrecognised format. It has been left unchanged.");
    if (version > StorageService.SCHEMA_VERSION) throw new StorageError(StorageError.CODES.INVALID_DATA, "Your saved data was created by a newer version of JARC. It has been left unchanged; open it with the newer version or restore a backup.");
    if (version === StorageService.SCHEMA_VERSION) return { state: stored, changed: false };
    return { state: { schemaVersion: StorageService.SCHEMA_VERSION, ...stored }, changed: true }; // v0 (no version) → v1: same shape
  }
  pick(state, fields) { return Object.fromEntries(fields.filter((key) => state[key] !== undefined).map((key) => [key, state[key]])); }
  serialize(state) { return JSON.stringify({ ...state, schemaVersion: StorageService.SCHEMA_VERSION }); }

  // ---- Named data operations ----------------------------------------------------------------------------------
  // The model applies a change in memory, then commits it with a description of what changed. The local adapter
  // persists the whole state; an API adapter would map each operation to a request (see the Stage 6 report).
  static OPERATIONS = Object.freeze([
    "saveState", "replaceAll", "updateUserState", "updateMembers",
    "createWorkspace", "updateWorkspace", "deleteWorkspace",
    "createBoard", "updateBoard", "deleteBoard", "updateColumns", "updateGroups", "updateViews",
    "createRecord", "createRecords", "updateRecord", "updateRecords", "deleteRecords", "reorderRecords", "moveRecord"
  ]);
  // Returns a Promise of { ok: true } or { ok: false, code, message }; it never rejects for storage failures.
  // Unknown operation names are programming errors and throw immediately. The state is captured now, so later
  // in-memory changes can't leak into this write. If a save fails, saves already queued behind it resolve as
  // CANCELLED without writing, so nothing newer than the last good state reaches storage until Retry.
  commit(change, { data, user }) {
    if (!StorageService.OPERATIONS.includes(change?.op)) throw new Error(`Unknown storage operation "${change?.op}"`);
    this.lastChange = { ...change, at: Date.now() };
    const text = this.serialize({ ...this.extraFields, ...user, ...data }), generation = this.generation;
    // Resource mode sends only what changed (per workspace, board and record). It gets its own copy of the state,
    // and may return a reconcile (server IDs for new items, latest server data after a conflict) for the model.
    const resource = Boolean(this.adapter.commitState), snapshot = resource ? JSON.parse(JSON.stringify({ data, user })) : null;
    // Which records the adapter held when this state was taken: records loaded while the save waits are not read as removed.
    const mark = resource && typeof this.adapter.recordMark === "function" ? this.adapter.recordMark() : undefined;
    const run = async () => {
      if (generation !== this.generation) return { ok: false, code: StorageError.CODES.CANCELLED, message: "" };
      try {
        const outcome = resource ? await this.adapter.commitState(this.lastChangeFor(change), snapshot, { mark }) : await this.adapter.writeAppState(text);
        this.unconfirmed = null;
        this.setConnection("online");
        return { ok: true, reconcile: outcome?.reconcile || null };
      } catch (error) {
        this.generation += 1;
        const failure = StorageError.from(error);
        // PE-1: sent but not answered: kept until the server has been checked again (reconcileUnconfirmed). A confirmed failure
        // (the server answered, or the request was never sent) replaces it.
        this.unconfirmed = failure.unconfirmed ? { op: change.op, boardId: change.boardId ?? null, workspaceId: change.workspaceId ?? null, context: error?.context || null, create: Boolean(error?.unconfirmedCreate), kind: error?.unconfirmedKind || null, noAuto: Boolean(error?.unconfirmedCreate || error?.unconfirmedKind === "column"), at: Date.now() } : null;
        if (StorageError.describe(failure.code).offline) this.setConnection("offline");
        return { ok: false, code: failure.code, message: failure.message, reconcile: error?.reconcile || null, ...(failure.unconfirmed ? { unconfirmed: true } : {}), ...(error?.blocked ? { blocked: true } : {}), details: [StorageError.CODES.CONVERSION_REFUSED, StorageError.CODES.VALIDATION_ERROR].includes(failure.code) ? failure.details || null : null };
      }
    };
    const result = this.queue.then(run);
    this.queue = result;
    return result;
  }

  lastChangeFor(change) { return JSON.parse(JSON.stringify(change)); }

  // Resource mode only: fetch a board's records (in order with saves). Other modes already hold every record.
  get canFilterOnServer() { return typeof this.adapter.loadFiltered === "function"; }
  loadFiltered(boardId, options) { return this.adapter.loadFiltered(boardId, options); }
  countFiltered(boardId, options) { return this.adapter.countFiltered(boardId, options); }
  // Connect / Mirror: linked names and mirror values for some records (resource mode only).
  // S0-B: the Connect / Mirror column keys of a board this reader can't open, as the server last said (a Set), or null while the
  // server hasn't said yet. Storage without a server (local mode) restricts nothing.
  restrictedColumns(boardId) { return typeof this.adapter.restrictedColumns === "function" ? this.adapter.restrictedColumns(boardId) : new Set(); }
  get related() { return typeof this.adapter.related === "function" ? (boardId, ids) => this.adapter.related(boardId, ids) : undefined; }
  linkable(boardId, text, cursor) { return this.adapter.linkable(boardId, text, cursor); }
  // C3.0-a: the board's Connect columns whose linked board was deleted (a Set; empty without a server or while Connect is off).
  brokenColumns(boardId) { return typeof this.adapter.brokenColumns === "function" ? this.adapter.brokenColumns(boardId) : new Set(); }
  backlinks(id) { return typeof this.adapter.backlinks === "function" ? this.adapter.backlinks(id) : Promise.resolve(null); }
  // One linked record for the linked-record drawer (the server decides whether this person may see it).
  linkedRecord(id) { return typeof this.adapter.linkedRecord === "function" ? this.adapter.linkedRecord(id) : Promise.reject(new StorageError(StorageError.CODES.NOT_FOUND, "Unavailable record")); }
  searchStatus() { return this.adapter.searchStatus?.() ?? Promise.resolve({ boardSearch: false }); }
  features() { return this.adapter.features?.() ?? Promise.resolve({ features: {} }); }
  searchBoard(boardId, q) { return this.adapter.searchBoard?.(boardId, q) ?? Promise.resolve({ records: [], more: false }); }
  loadBoard(boardId, options) {
    const result = this.queue.then(() => this.adapter.loadBoardRecords(boardId, options));
    this.queue = result.catch(() => {});
    return result.then((value) => { this.setConnection("online"); return value; }, (error) => {
      const failure = StorageError.from(error);
      if (StorageError.describe(failure.code).offline) this.setConnection("offline");
      throw failure;
    });
  }
  boardLoadState(boardId) { return this.adapter.boardLoadState?.(boardId) || null; }

  // ---- Recovery helpers (startup failure screen) ---------------------------------------------------------------
  readRawState() { return this.adapter.readRawAppState(); }
  clearState() { this.adapter.clearAppState(); }

  // ---- Per-device preferences and temporary sign-in/session state ---------------------------------------------
  // Not application data. Failures are non-fatal: reads fall back to null and writes report false.
  getPreference(name) { try { return this.adapter.read("local", this.adapter.keyFor("preferences", name)); } catch (error) { if (!(error instanceof StorageError)) throw error; return null; } }
  setPreference(name, value) { try { this.adapter.write("local", this.adapter.keyFor("preferences", name), value); return true; } catch (error) { if (!(error instanceof StorageError)) throw error; return false; } }
  removePreference(name) { try { this.adapter.remove("local", this.adapter.keyFor("preferences", name)); return true; } catch (error) { if (!(error instanceof StorageError)) throw error; return false; } }
  getSessionValue(name) { try { return this.adapter.read("session", this.adapter.keyFor("session", name)); } catch (error) { if (!(error instanceof StorageError)) throw error; return null; } }
  setSessionValue(name, value) { try { this.adapter.write("session", this.adapter.keyFor("session", name), value); return true; } catch (error) { if (!(error instanceof StorageError)) throw error; return false; } }
  removeSessionValue(name) { try { this.adapter.remove("session", this.adapter.keyFor("session", name)); return true; } catch (error) { if (!(error instanceof StorageError)) throw error; return false; } }
}

// Adapter selection. The server modes only work when the page is served by the JARC Express server (same origin,
// /api/v1):
//   ?storage=local     browser storage (always available when asked for explicitly)
//   ?storage=api       transitional whole-state API (GET/PUT /api/v1/state)
//   ?storage=resource  resource API backed by MongoDB (ResourceApiAdapter.js)
// Without ?storage=: the mode a Microsoft sign-in or sign-out redirect came from (EntraAuth), else the page's
// <meta name="jarc-storage-default">. That is "local" in site/index.html; the JARC server serves "resource" when
// Microsoft sign-in is configured (AUTH_MODE=entra, always so in production), so the deployed app opens in resource
// mode with Microsoft sign-in while local development keeps browser storage unless it opts in.
StorageService.defaultMode = (doc = typeof document !== "undefined" ? document : null) => {
  const value = doc?.querySelector?.('meta[name="jarc-storage-default"]')?.getAttribute("content");
  return value === "resource" ? "resource" : "local";
};
StorageService.createAdapter = (search = window.location.search, defaultMode = StorageService.defaultMode()) => {
  const mode = new URLSearchParams(search).get("storage") || (typeof EntraAuth !== "undefined" ? EntraAuth.pendingReturnMode() : null) || defaultMode;
  if (mode === "resource") {
    if (typeof ResourceApiAdapter === "undefined") throw new Error("Resource mode needs assets/ResourceApiAdapter.js.");
    return new ResourceApiAdapter();
  }
  return mode === "api" ? new ApiAdapter() : new LocalAsyncAdapter();
};

window.StorageError = StorageError;
window.LocalAsyncAdapter = LocalAsyncAdapter;
window.ApiAdapter = ApiAdapter;
window.StorageService = StorageService;
window.jarcStorage = new StorageService(StorageService.createAdapter());
