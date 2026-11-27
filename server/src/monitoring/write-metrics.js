// Write-path monitoring (G4 D7, spec 19-G4-GUARD-PERFORMANCE.md §10): aggregated counters and timings of the record write
// paths, held in memory with a FIXED shape, shown on System Health (GET /admin/system-health → "writes") and summarised in
// one info log line at most every 15 minutes (only when something changed).
//
// Low cardinality by construction: every metric name is declared up front (declare()), and a label must be one of the
// metric's declared labels — anything else is recorded as "other". So no board, record, user, job ID, value, token or
// free text can ever become a key, whatever a caller passes, and memory is bounded by the declarations: per counter one
// number per declared label; per timing a fixed set of histogram buckets (count, sum, max). Nothing is persisted; a restart
// starts from zero (Railway's logs keep the summary lines).
//
// Kept free of app-level requires (no MongoDB driver, no middleware): cheap to load anywhere (worker threads included).
const BUCKETS_MS = Object.freeze([1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]); // + one overflow bucket
const SUMMARY_INTERVAL_MS = 15 * 60 * 1000;
const OTHER = "other";
const NAME = /^[a-z][a-z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/;
const LABEL = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

class WriteMetrics {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.enabled = true;
    this.defs = new Map(); // name → { kind, labels: Set, help }
    this.counters = new Map(); // name → Map(label → n)
    this.timings = new Map(); // name → Map(label → { count, sumMs, maxMs, buckets: number[] })
    this.startedAt = now();
    this.lastLogAt = null;
    this.lastLogged = 0;
  }

  // kind: "counter" | "timing"; labels: the only label values recorded (others → "other"); [] = unlabelled ("all").
  declare(name, kind, labels = [], help = "") {
    if (!NAME.test(name) || !["counter", "timing"].includes(kind)) throw new Error(`invalid metric declaration ${name}`);
    for (const l of labels) if (!LABEL.test(l)) throw new Error(`invalid label ${l} for ${name}`);
    const existing = this.defs.get(name);
    if (existing) { for (const l of labels) existing.labels.add(l); return this; } // re-declaration (module reload) extends
    this.defs.set(name, { kind, labels: new Set(labels), help: String(help).slice(0, 160) });
    (kind === "counter" ? this.counters : this.timings).set(name, new Map());
    return this;
  }

  labelOf(def, label) {
    if (!def.labels.size) return "all";
    return typeof label === "string" && def.labels.has(label) ? label : OTHER;
  }

  count(name, label, n = 1) {
    if (!this.enabled) return;
    const def = this.defs.get(name);
    if (!def || def.kind !== "counter" || !Number.isFinite(n) || n <= 0) return; // undeclared: ignored, never a new key
    const m = this.counters.get(name), l = this.labelOf(def, label);
    m.set(l, (m.get(l) || 0) + n);
  }

  time(name, ms, label) {
    if (!this.enabled) return;
    const def = this.defs.get(name);
    if (!def || def.kind !== "timing" || !Number.isFinite(ms) || ms < 0) return;
    const m = this.timings.get(name), l = this.labelOf(def, label);
    let h = m.get(l);
    if (!h) { h = { count: 0, sumMs: 0, maxMs: 0, buckets: new Array(BUCKETS_MS.length + 1).fill(0) }; m.set(l, h); }
    h.count += 1; h.sumMs += ms; if (ms > h.maxMs) h.maxMs = ms;
    let i = 0; while (i < BUCKETS_MS.length && ms > BUCKETS_MS[i]) i += 1;
    h.buckets[i] += 1;
  }

  // Measures fn (sync or async); the duration is recorded only when it succeeds (failures are counted where they happen).
  async timed(name, label, fn) {
    if (!this.enabled) return fn();
    const t = performance.now();
    const out = await fn();
    this.time(name, performance.now() - t, label);
    return out;
  }

  // Total of every counter and timing count: changes whenever anything was recorded (for the summary's "only when changed").
  activity() {
    let n = 0;
    for (const m of this.counters.values()) for (const v of m.values()) n += v;
    for (const m of this.timings.values()) for (const h of m.values()) n += h.count;
    return n;
  }

  snapshot() {
    const counters = {}, timings = {};
    for (const [name, m] of this.counters) { const by = Object.fromEntries(m); counters[name] = { total: Object.values(by).reduce((a, b) => a + b, 0), by }; }
    for (const [name, m] of this.timings) {
      const by = {};
      for (const [l, h] of m) by[l] = summary(h);
      timings[name] = by;
    }
    return { since: new Date(this.startedAt).toISOString(), bucketsMs: [...BUCKETS_MS], counters, timings };
  }

  // One line, no values or identifiers (metric names, fixed labels and numbers only), or null when nothing changed since the
  // last line or the last line is less than 15 minutes old.
  summaryLine(now = this.now()) {
    if (this.lastLogAt !== null && now - this.lastLogAt < SUMMARY_INTERVAL_MS) return null;
    const activity = this.activity();
    if (activity === this.lastLogged) return null;
    this.lastLogAt = now; this.lastLogged = activity;
    const parts = [];
    for (const [name, m] of this.counters) { const total = [...m.values()].reduce((a, b) => a + b, 0); if (total) parts.push(`${name}=${total}${m.size > 1 || !m.has("all") ? `(${[...m].map(([l, v]) => `${l}:${v}`).join(",")})` : ""}`); }
    for (const [name, m] of this.timings) for (const [l, h] of m) { const s = summary(h); parts.push(`${name}${l === "all" ? "" : `.${l}`}=n${s.count}/p50 ${s.p50Ms}ms/p95 ${s.p95Ms}ms/max ${s.maxMs}ms`); }
    return `[metrics] since ${new Date(this.startedAt).toISOString()}: ${parts.join(" ")}`;
  }

  // The periodic summary: checked every minute, logged at most every 15 minutes and only when something changed. unref'd.
  startSummaryLog(logger = console, { checkMs = 60 * 1000 } = {}) {
    this.stopSummaryLog();
    this.summaryTimer = setInterval(() => { try { const line = this.summaryLine(); if (line) (logger.info || logger.log).call(logger, line); } catch { /* never breaks the server */ } }, checkMs);
    this.summaryTimer.unref?.();
    return this;
  }
  stopSummaryLog() { if (this.summaryTimer) clearInterval(this.summaryTimer); this.summaryTimer = null; }

  reset() { for (const m of this.counters.values()) m.clear(); for (const m of this.timings.values()) m.clear(); this.startedAt = this.now(); this.lastLogAt = null; this.lastLogged = 0; }
}

const r1 = (n) => Math.round(n * 10) / 10;
// p50 / p95 from the histogram: the upper bound of the bucket holding that rank (the max for the overflow bucket).
function quantile(h, q) {
  if (!h.count) return 0;
  const rank = Math.ceil(q * h.count);
  let seen = 0;
  for (let i = 0; i < h.buckets.length; i += 1) { seen += h.buckets[i]; if (seen >= rank) return i < BUCKETS_MS.length ? Math.min(BUCKETS_MS[i], r1(h.maxMs)) : r1(h.maxMs); }
  return r1(h.maxMs);
}
function summary(h) {
  return { count: h.count, avgMs: h.count ? r1(h.sumMs / h.count) : 0, p50Ms: quantile(h, 0.5), p95Ms: quantile(h, 0.95), maxMs: r1(h.maxMs), buckets: [...h.buckets] };
}

const QUEUE_SOURCES = ["record", "batch", "engine"];
// The process-wide registry and the write guard's metrics (R4). The conversion engine (R5) declares its own.
const writeMetrics = new WriteMetrics();
const TX_CLASSES = ["record", "batch", "conversion"]; // route classes (record writes, batch writes, the conversion engine); anything else → "other"
writeMetrics
  .declare("tx.calls", "counter", TX_CLASSES, "MongoDB transactions started (withTransaction calls)")
  .declare("tx.retries", "counter", TX_CLASSES, "transaction callback re-runs after a transient error (WriteConflict etc.)")
  .declare("tx.failures", "counter", TX_CLASSES, "transactions that failed after the driver's retries")
  .declare("queue.wait", "timing", [], "time a counted write waited for its board's in-process queue")
  .declare("queue.timeouts", "counter", [], "queue waits that reached the 3 s limit (the write then ran anyway)")
  // The same waits split by who waited: employee single-record writes, employee batch writes (and imports), and the
  // conversion engine (its retried batches, publish and release). queue.wait / queue.timeouts stay the totals.
  .declare("queue.waitBy", "timing", QUEUE_SOURCES, "board-queue wait by writer: record, batch or engine")
  .declare("queue.timeoutsBy", "counter", QUEUE_SOURCES, "board-queue waits that reached the 3 s limit, by writer")
  .declare("write.record", "timing", ["create", "update"], "single-record write latency (server side)")
  .declare("write.batch", "timing", ["create", "update", "delete"], "batch write latency (server side)")
  .declare("guard.refusals", "counter", ["COLUMN_CONVERTING", "BOARD_BUSY", "CONFLICT"], "writes refused by the conversion guard");

module.exports = { WriteMetrics, writeMetrics, BUCKETS_MS, SUMMARY_INTERVAL_MS, TX_CLASSES };
