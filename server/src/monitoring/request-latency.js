// Ordinary-request latency (R4 Phase 4 monitoring): server-side response times of normal /api/v1 requests, per route CLASS
// and per minute, over a rolling window, for System Health (JARC administrators only; GET /admin/system-health →
// "requestLatency"). It exists because Railway's HTTP percentiles mix in the live-update stream (held open ~30 s) and can't
// exclude it.
//
// What is measured: from the moment the /api/v1 router's first middleware sees the request (requestContext: Node has parsed
// the headers; body parsing, sign-in checks and routing come after) until the response's "finish" (the last byte handed to
// the socket) — or, when the connection closes first, its "close" (counted as aborted, NOT put into the latency figures).
// Completed responses of every status (2xx–5xx) are in the latency figures; 4xx and 5xx are also counted separately.
//
// Classes: "read" (GET/HEAD), "write" (POST/PATCH/PUT/DELETE), "external" (/api/v1/external/*, any method: API keys) and
// "transfer" (file bytes: attachment download, attachment upload, spreadsheet import upload — their time depends on file
// size, so they are kept out of read/write). Excluded, only counted (totals since start): the live-update stream
// (/events), health probes (/health, /health/ready), the build check (/version, polled by every open tab), this page itself
// (/admin/system-health), browser CSP reports (/csp-report), OPTIONS and any other method. Static assets and pages never
// reach /api/v1, so they are never seen.
//
// What is stored: per minute and class, fixed-size numbers only (a histogram, count, sum, max, 4xx/5xx/aborted counts).
// Never a URL, path, query string, ID, body, header, credential, user or search text: the path is only read to pick the class
// and is not kept. Memory is allocated once at start-up (WINDOW_MINUTES × classes × buckets) and never grows.
//
// Percentiles come from the histogram: nearest rank, reported as the upper bound of the bucket holding that rank (at most
// ~5 % above the true value, never below it), capped at the exact maximum.
//
// Kept free of app-level requires: cheap to load anywhere.
const WINDOW_MINUTES = 60;
const RECENT_MINUTES = 30;
const CLASSES = Object.freeze(["read", "write", "external", "transfer"]);
const EXCLUSIONS = Object.freeze(["events", "health", "version", "systemHealth", "cspReport", "options", "otherMethod", "export"]);
const GROWTH = 1.05; // bucket i holds (GROWTH^(i-1), GROWTH^i] ms; bucket 0 holds ≤ 1 ms
const TOP_MS = 120000; // the last bounded bucket reaches 2 min; anything slower goes to the overflow bucket (reported as the max)
const LOG_GROWTH = Math.log(GROWTH);
const BOUNDS = (() => { const b = []; for (let i = 0; ; i += 1) { const v = GROWTH ** i; b.push(v); if (v >= TOP_MS) break; } return Float64Array.from(b); })();
const BUCKETS = BOUNDS.length + 1; // + overflow

const READ = new Set(["GET", "HEAD"]), WRITE = new Set(["POST", "PATCH", "PUT", "DELETE"]);
const TRANSFER_GET = /^\/attachments\/[^/]+\/content$/;
const TRANSFER_POST = /^\/(records\/[^/]+\/attachments|workspaces\/[^/]+\/imports)$/;

// The class of a request, or "x:<exclusion>". path: req.path under /api/v1 (no query string). Express matches paths
// case-insensitively and with an optional trailing slash, so this does too.
function classify(method, path) {
  if (method === "OPTIONS") return "x:options";
  let p = typeof path === "string" ? path.toLowerCase() : "/";
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  if (p === "/events") return "x:events";
  if (p === "/health" || p === "/health/ready") return "x:health";
  if (p === "/version") return "x:version";
  if (p === "/admin/system-health") return "x:systemHealth";
  if (p === "/csp-report" || p.startsWith("/csp-report/")) return "x:cspReport";
  // P12 complete-retrieval exports stream for up to 10 minutes by design: left out of the latency figures.
  if (/^\/(external\/)?fabric\/[^/]+\/export$/.test(p) || /^\/external\/boards\/[^/]+\/records\/export$/.test(p)) return "x:export";
  const read = READ.has(method), write = WRITE.has(method);
  if (!read && !write) return "x:otherMethod";
  if (p === "/external" || p.startsWith("/external/")) return "external";
  if ((read && TRANSFER_GET.test(p)) || (method === "POST" && TRANSFER_POST.test(p))) return "transfer";
  return read ? "read" : "write";
}

function bucketOf(ms) {
  if (!(ms > 1)) return 0;
  let i = Math.ceil(Math.log(ms) / LOG_GROWTH);
  if (i >= BOUNDS.length) return BOUNDS.length; // overflow
  if (ms > BOUNDS[i]) i += 1; // floating-point edge
  else if (i > 0 && ms <= BOUNDS[i - 1]) i -= 1;
  return i;
}

const r1 = (n) => Math.round(n * 10) / 10;
function newCell() { return { hist: new Uint32Array(BUCKETS), count: 0, sumMs: 0, maxMs: 0, status4xx: 0, status5xx: 0, aborted: 0 }; }
function clearCell(c) { c.hist.fill(0); c.count = 0; c.sumMs = 0; c.maxMs = 0; c.status4xx = 0; c.status5xx = 0; c.aborted = 0; }
function addCell(into, c) {
  for (let i = 0; i < BUCKETS; i += 1) into.hist[i] += c.hist[i];
  into.count += c.count; into.sumMs += c.sumMs; if (c.maxMs > into.maxMs) into.maxMs = c.maxMs;
  into.status4xx += c.status4xx; into.status5xx += c.status5xx; into.aborted += c.aborted;
}
// Nearest-rank percentile from the histogram (see the header).
function percentileOf(c, p) {
  if (!c.count) return 0;
  const rank = Math.max(1, Math.ceil((p / 100) * c.count));
  let seen = 0;
  for (let i = 0; i < BUCKETS; i += 1) { seen += c.hist[i]; if (seen >= rank) return r1(i < BOUNDS.length ? Math.min(BOUNDS[i], c.maxMs) : c.maxMs); }
  return r1(c.maxMs);
}
function view(c) {
  return { count: c.count, p50Ms: percentileOf(c, 50), p95Ms: percentileOf(c, 95), p99Ms: percentileOf(c, 99), maxMs: r1(c.maxMs), avgMs: c.count ? r1(c.sumMs / c.count) : 0, status4xx: c.status4xx, status5xx: c.status5xx, aborted: c.aborted };
}

class RequestLatency {
  constructor({ now = () => Date.now(), windowMinutes = WINDOW_MINUTES } = {}) {
    this.now = now;
    this.windowMinutes = windowMinutes;
    // Allocated once: windowMinutes slots × one cell per class. A slot is reused when its minute comes round again.
    this.slots = Array.from({ length: windowMinutes }, () => ({ start: -1, cells: CLASSES.map(newCell) }));
    this.excluded = Object.fromEntries(EXCLUSIONS.map((k) => [k, 0]));
    this.recordErrors = 0; // errors swallowed while recording (never expected; see track())
    this.startedAt = now();
  }

  slotFor(t) {
    const minute = Math.floor(t / 60000), slot = this.slots[minute % this.windowMinutes];
    if (slot.start !== minute * 60000) { slot.start = minute * 60000; for (const c of slot.cells) clearCell(c); }
    return slot;
  }

  // kind: a class name. status: the HTTP status of a completed response, or null when the connection closed first (aborted).
  record(kind, ms, status) {
    const k = CLASSES.indexOf(kind);
    if (k < 0 || !(ms >= 0)) return;
    const c = this.slotFor(this.now()).cells[k];
    if (status === null) { c.aborted += 1; return; }
    c.hist[bucketOf(ms)] += 1; c.count += 1; c.sumMs += ms; if (ms > c.maxMs) c.maxMs = ms;
    if (status >= 500) c.status5xx += 1; else if (status >= 400) c.status4xx += 1;
  }
  exclude(reason) { if (reason in this.excluded) this.excluded[reason] += 1; }

  // The middleware's part (monitoring/request-context.js): classifies, then times the request until finish or close.
  track(req, res) {
    const kind = classify(req.method, req.path);
    if (kind.charCodeAt(0) === 120 /* "x" */) { this.exclude(kind.slice(2)); return; }
    const started = process.hrtime.bigint();
    let done = false;
    const end = () => {
      if (done) return;
      done = true;
      // Runs inside the response's own events: an error here must never reach the request path, so it is only counted.
      try { this.record(kind, Number(process.hrtime.bigint() - started) / 1e6, res.writableFinished ? res.statusCode : null); }
      catch { this.recordErrors += 1; }
    };
    res.once("finish", end);
    res.once("close", end);
  }

  // Per minute (oldest first; minutes without any request are left out; the current minute is marked partial) and over the
  // whole window, per class. Counts and timings only.
  snapshot() {
    const nowMinute = Math.floor(this.now() / 60000) * 60000, from = nowMinute - (this.windowMinutes - 1) * 60000;
    const live = this.slots.filter((s) => s.start >= from && s.start <= nowMinute).sort((a, b) => a.start - b.start);
    const totals = CLASSES.map(newCell), recent = CLASSES.map(newCell), recentFrom = nowMinute - (RECENT_MINUTES - 1) * 60000;
    const minutes = [];
    for (const s of live) {
      if (!s.cells.some((c) => c.count || c.aborted)) continue;
      const m = { at: new Date(s.start).toISOString(), ...(s.start === nowMinute ? { partial: true } : {}) };
      s.cells.forEach((c, i) => { m[CLASSES[i]] = view(c); addCell(totals[i], c); if (s.start >= recentFrom) addCell(recent[i], c); });
      minutes.push(m);
    }
    return {
      since: new Date(this.startedAt).toISOString(), windowMinutes: this.windowMinutes, windowStart: new Date(from).toISOString(),
      percentiles: "nearest rank; bucket upper bound (≤ 5 % above the true value), capped at the max; completed responses of every status; aborted requests counted, not timed",
      window: Object.fromEntries(CLASSES.map((k, i) => [k, view(totals[i])])),
      // The last 30 minutes (this minute included), merged the same way: the pre-window baseline when read just before a run.
      last30Minutes: Object.fromEntries(CLASSES.map((k, i) => [k, view(recent[i])])),
      minutes,
      excludedSinceStart: { ...this.excluded },
      recordErrors: this.recordErrors
    };
  }

  // Bytes held by the histograms and counters (fixed at construction).
  static bytesFor(windowMinutes = WINDOW_MINUTES) { return windowMinutes * CLASSES.length * (BUCKETS * Uint32Array.BYTES_PER_ELEMENT + 7 * 8); }
}

// One per process (request-context.js records here; routes/system-health.js reads it).
const requestLatency = new RequestLatency();

module.exports = { RequestLatency, requestLatency, classify, bucketOf, percentileOf, CLASSES, EXCLUSIONS, BOUNDS, LIMITS: Object.freeze({ WINDOW_MINUTES, BUCKETS, GROWTH, TOP_MS }) };
