// Shadow authorization evaluator (Employee Management plan 49 §5; design basis 24-P4-A4 §3). OFF BY DEFAULT, NOT WIRED.
//
// Purpose: while Access still decides every request, compare its decision ("actual") with a CANDIDATE decision computed
// another way, and count only the differences. Two candidates are planned:
//   - parity:     the authz foundation (AuthzContext / capabilities) under the SAME policy as Access (proves P4-4 wiring);
//   - role_based: what ACCESS_POLICY=role_based (shared access off) would decide (the S1b migration gate).
// candidateBoardOutcome() / roleBasedWorkspaceRole() compute the role_based candidate from facts the caller already holds.
//
// Guarantees:
//   - PURE and worker-safe: no I/O, no timers, no MongoDB driver, no error middleware (requires only ./capabilities and
//     node:crypto). The caller supplies the clock and the logger.
//   - Never affects a request: observe() and shadow() never throw and never return a decision. A candidate that throws or
//     rejects is counted as an error. Async candidates are never awaited by the caller's path.
//   - Off unless constructed with mode "log" (the proposed variable JARC_ACCESS_SHADOW is NOT read here or anywhere yet).
//     Off: shadow() doesn't call the candidate at all.
//   - Low cardinality: buckets are keyed by { surface, cap, code } from fixed vocabularies only (anything else is "other"),
//     at most maxBuckets per window (then counted as dropped).
//   - No personal data: no IDs, OIDs, names, emails, workspace or board IDs are kept or logged. An optional opaque subject
//     key is used only to count distinct subjects per bucket, through a per-window random salt and a truncated HMAC kept in
//     memory (bounded), and never output; only the count is.
const crypto = require("node:crypto");
const { isCap, capabilitiesFor, missingReason, impliedBoardRole } = require("./capabilities");

const MODES = Object.freeze(["off", "log"]);
// "relation": a linked board reached through a Connect / Mirror column (S0-B relation-guard.js relatedAccess).
const SURFACES = Object.freeze(["board", "record", "workspace", "workspace_list", "search", "events", "people", "token", "form", "comment", "relation", "other"]);
// Workspace-level questions that are not board capabilities (Access.workspace / canManageWorkspaces / members routes).
const WORKSPACE_ACTIONS = Object.freeze(["workspace.view", "workspace.edit", "workspace.manage", "workspace.create", "workspace.delete", "workspace.import"]);
const OUTCOMES = Object.freeze(["allow", "not_found", "forbidden", "read_only", "error"]);
// actual → candidate. SAME is not a mismatch. WOULD_ALLOW is a WIDENING (the candidate grants what Access refuses) and is
// always unexpected; the others are narrowings, some of which a migration plan lists as expected.
const CODES = Object.freeze(["SAME", "WOULD_404", "WOULD_403", "WOULD_READ_ONLY", "WOULD_ALLOW", "WOULD_ERROR", "SCOPE_NARROWED", "SCOPE_WIDENED", "OTHER"]);
const MAX_BUCKETS = 256;
const MAX_SUBJECTS_PER_BUCKET = 1000;
const DEFAULT_WINDOW_MS = 60 * 60 * 1000;

const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const pick = (value, list, fallback = "other") => (typeof value === "string" && list.includes(value) ? value : fallback);
const capLabel = (cap) => (typeof cap === "string" && (isCap(cap) || WORKSPACE_ACTIONS.includes(cap)) ? cap : "other");

// Parses the PROPOSED JARC_ACCESS_SHADOW value: unset or empty → "off"; "off" | "log"; anything else throws (a typo must
// refuse start-up rather than silently do something else, as plan 24-P4-A4 §7 proposes). Not called by config yet.
function parseShadowMode(value) {
  if (value === undefined || value === null || value === "") return "off";
  if (typeof value === "string" && MODES.includes(value)) return value;
  throw new Error("JARC_ACCESS_SHADOW must be off or log.");
}

// An Access / AuthzContext result → an outcome. null / undefined / a value → "allow"; an ApiError-like object by its status
// and code. Reads only status and code (never the message, which can name things).
function outcomeOf(result) {
  if (result === null || result === undefined) return "allow";
  if (typeof result === "string") return pick(result, OUTCOMES, "error");
  if (typeof result !== "object") return "allow";
  if (!(result instanceof Error) && !own(result, "status") && !own(result, "code")) return "allow";
  const status = Number(result.status ?? result.statusCode);
  if (status === 404) return "not_found";
  if (status === 403) return result.code === "READ_ONLY_BOARD" ? "read_only" : "forbidden";
  return "error";
}

function classify(actual, candidate) {
  const a = pick(actual, OUTCOMES, "error"), c = pick(candidate, OUTCOMES, "error");
  if (a === c) return "SAME";
  if (c === "allow") return "WOULD_ALLOW";
  if (c === "not_found") return "WOULD_404";
  if (c === "forbidden") return "WOULD_403";
  if (c === "read_only") return "WOULD_READ_ONLY";
  if (c === "error") return "WOULD_ERROR";
  return "OTHER";
}

// Visible-workspace scope (workspace list, search, events): counts only, never the IDs. actualCount / candidateCount are
// the numbers of visible workspaces (null = every workspace). → "SAME" | "SCOPE_NARROWED" | "SCOPE_WIDENED".
function classifyScope(actualCount, candidateCount, totalCount = null) {
  const norm = (n) => (n === null || n === undefined ? (Number.isFinite(totalCount) ? totalCount : Infinity) : Number(n));
  const a = norm(actualCount), c = norm(candidateCount);
  if (!Number.isFinite(a) && !Number.isFinite(c)) return "SAME";
  if (Number.isNaN(a) || Number.isNaN(c)) return "OTHER";
  if (a === c) return "SAME";
  return c < a ? "SCOPE_NARROWED" : "SCOPE_WIDENED";
}

// What Access.roleIn would return under role_based (shared access off), from facts the caller already has. Pure.
//   isSystemAdmin   the actor's effective JARC administrator flag (mode "token": always false, as ApiTokenService)
//   membershipRole  the active membership role in that workspace AFTER Access.effective (account cap), or null
function roleBasedWorkspaceRole({ isSystemAdmin = false, membershipRole = null, mode = "session" } = {}) {
  if (mode !== "token" && isSystemAdmin === true) return "SYSTEM_ADMIN";
  return ["VIEWER", "MEMBER", "WORKSPACE_ADMIN"].includes(membershipRole) ? membershipRole : null;
}

// The role_based outcome of one board capability. Pure. → "allow" | "not_found" | "forbidden" | "read_only".
function candidateBoardOutcome({ cap, isSystemAdmin = false, membershipRole = null, readOnly = false, mode = "session" } = {}) {
  if (!isCap(cap)) return "error";
  const workspaceRole = roleBasedWorkspaceRole({ isSystemAdmin, membershipRole, mode });
  const facts = { boardRole: impliedBoardRole(workspaceRole), realRole: workspaceRole, readOnly: readOnly === true, mode: mode === "token" ? "token" : "session" };
  const reason = missingReason(cap, facts);
  if (reason === null) return capabilitiesFor(facts).has(cap) ? "allow" : "forbidden";
  if (reason === "hidden") return "not_found";
  if (reason === "read_only") return "read_only";
  return "forbidden"; // role, real_row, scope
}

class ShadowEvaluator {
  #mode; #now; #logger; #windowMs; #maxBuckets; #window; #buckets; #totals; #salt;

  constructor({ mode = "off", now = Date.now, logger = null, windowMs = DEFAULT_WINDOW_MS, maxBuckets = MAX_BUCKETS } = {}) {
    this.#mode = parseShadowMode(mode);
    if (typeof now !== "function") throw new TypeError("ShadowEvaluator: now must be a function.");
    this.#now = now;
    this.#logger = logger;
    this.#windowMs = Number.isInteger(windowMs) && windowMs > 0 ? windowMs : DEFAULT_WINDOW_MS;
    this.#maxBuckets = Number.isInteger(maxBuckets) && maxBuckets > 0 ? Math.min(maxBuckets, MAX_BUCKETS) : MAX_BUCKETS;
    this.#reset(this.#now());
    Object.freeze(this);
  }

  get enabled() { return this.#mode === "log"; }
  get mode() { return this.#mode; }

  #reset(at) {
    this.#window = at;
    this.#buckets = new Map();
    this.#totals = { compared: 0, mismatches: 0, widenings: 0, errors: 0, dropped: 0 };
    this.#salt = crypto.randomBytes(16);
  }

  #subjectHash(subject) {
    if (subject === undefined || subject === null) return null;
    return crypto.createHmac("sha256", this.#salt).update(String(subject)).digest("base64").slice(0, 12);
  }

  #count(surface, cap, code, subject) {
    this.#totals.compared += 1;
    if (code === "SAME") return;
    this.#totals.mismatches += 1;
    if (code === "WOULD_ALLOW" || code === "SCOPE_WIDENED") this.#totals.widenings += 1;
    const key = `${surface}|${cap}|${code}`;
    let bucket = this.#buckets.get(key);
    if (!bucket) {
      if (this.#buckets.size >= this.#maxBuckets) { this.#totals.dropped += 1; return; }
      bucket = { surface, cap, code, n: 0, subjects: new Set(), subjectsCapped: false };
      this.#buckets.set(key, bucket);
    }
    bucket.n += 1;
    const h = this.#subjectHash(subject);
    if (h !== null) {
      if (bucket.subjects.size < MAX_SUBJECTS_PER_BUCKET) bucket.subjects.add(h);
      else if (!bucket.subjects.has(h)) bucket.subjectsCapped = true;
    }
  }

  // Records one comparison of two already-computed outcomes. Never throws. → undefined.
  //   { surface, cap, actual, candidate, subject }  actual / candidate: outcomes or Access results (see outcomeOf)
  observe({ surface, cap, actual, candidate, subject } = {}) {
    if (!this.enabled) return;
    try {
      this.#count(pick(surface, SURFACES), capLabel(cap), classify(outcomeOf(actual), outcomeOf(candidate)), subject);
    } catch { this.#error(); }
  }

  // Scope comparison (counts of visible workspaces). Never throws.
  observeScope({ surface = "workspace_list", actualCount, candidateCount, totalCount = null, subject } = {}) {
    if (!this.enabled) return;
    try {
      this.#count(pick(surface, SURFACES), "scope", classifyScope(actualCount, candidateCount, totalCount), subject);
    } catch { this.#error(); }
  }

  // Runs the candidate ONLY when enabled, after the real decision. candidate: () => outcome | Promise<outcome>. A throw or a
  // rejection counts as an error. Never throws, never returns the candidate's result, never makes the caller wait.
  shadow({ surface, cap, actual, subject } = {}, candidate) {
    if (!this.enabled || typeof candidate !== "function") return;
    let result;
    try { result = candidate(); } catch { this.#error(); return; }
    if (result && typeof result.then === "function") {
      Promise.resolve(result).then((value) => this.observe({ surface, cap, actual, candidate: value, subject }), () => this.#error());
      return;
    }
    this.observe({ surface, cap, actual, candidate: result, subject });
  }

  #error() { try { this.#totals.errors += 1; } catch { /* never throws */ } }

  // The current window, as plain frozen data (counts only). Safe for System Health.
  snapshot() {
    const buckets = [...this.#buckets.values()]
      .map((b) => Object.freeze({ surface: b.surface, cap: b.cap, code: b.code, n: b.n, subjects: b.subjects.size, subjectsCapped: b.subjectsCapped }))
      .sort((x, y) => y.n - x.n || `${x.surface}|${x.cap}|${x.code}`.localeCompare(`${y.surface}|${y.cap}|${y.code}`));
    return Object.freeze({ mode: this.#mode, windowStart: new Date(this.#window).toISOString(), totals: Object.freeze({ ...this.#totals }), buckets: Object.freeze(buckets) });
  }

  // Ends the window when it has run windowMs (or when force is true): writes one summary line plus one line per bucket
  // through logger.log, then starts a new window. → the finished snapshot, or null when nothing was due / mode is off.
  flush({ force = false } = {}) {
    if (!this.enabled) return null;
    const at = this.#now();
    if (!force && at - this.#window < this.#windowMs) return null;
    const snap = this.snapshot();
    try {
      const t = snap.totals;
      this.#logger?.log?.(`authz_shadow window=${snap.windowStart} compared=${t.compared} mismatches=${t.mismatches} widenings=${t.widenings} errors=${t.errors} dropped=${t.dropped}`);
      for (const b of snap.buckets) this.#logger?.log?.(`authz_shadow window=${snap.windowStart} surface=${b.surface} cap=${b.cap} code=${b.code} n=${b.n} subjects=${b.subjects}${b.subjectsCapped ? "+" : ""}`);
    } catch { /* a logger failure never reaches the caller */ }
    this.#reset(at);
    return snap;
  }
}
Object.freeze(ShadowEvaluator.prototype);

module.exports = { ShadowEvaluator, parseShadowMode, outcomeOf, classify, classifyScope, roleBasedWorkspaceRole, candidateBoardOutcome, MODES, SURFACES, WORKSPACE_ACTIONS, OUTCOMES, CODES, MAX_BUCKETS };
