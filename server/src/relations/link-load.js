// Connect load protection (doc 25 §22.2, Atlas Flex): the cleanup worker slows down instead of slowing employees.
//
// Inputs, observed in this process only (nothing persisted; a restart starts from zero):
//   write     relationship writes through RecordLinkService (a Connect cell save, a deletion with its in-transaction cleanup): latency
//   batch     cleanup worker batches: latency
//   retry     a relationship-write or cleanup-batch transaction that had to run again (WriteConflict / TransientTransactionError)
//   failure   a relationship-write or cleanup-batch transaction that failed after its retries
//   queue     R4's board-queue wait (`queue.wait`), read from the G4 D7 write-metrics registry WHEN that module is present (R4 merged);
//             without it there is no queue and this input is simply absent
// Decision (pressure()), over the last LOAD_BOUNDS.windowMS: write p95 > writeP95MS or batch p95 > batchP95MS → "latency"; queue
// wait p95 > queueWaitP95MS → "queue"; retries > retriesPerWindow or failures ≥ failuresPerWindow → "retries"; else null. A p95
// needs ≥ minSamples samples in the window. The worker (link-cleanup.js runCleanups) checks it before every batch and, while there is
// pressure, sleeps pauseMS and checks again — at most maxPausePerBatchMS per batch, then it runs ONE batch anyway (slowed, never
// stalled: the lease is renewed by that batch's checkpoint, and a sweep always finishes). Employees' requests are never delayed by it.
//
// Metrics (System Health, administrators only): through the G4 D7 registry (monitoring/write-metrics.js, `writeMetrics`) when it is
// on the branch, otherwise through a minimal local registry with the same declare / count / time / snapshot contract (fixed names,
// fixed labels, anything else "other"). This file never defines write-metrics.js itself: when R4 / G4 merge, the shared registry is
// used automatically and nothing here duplicates it. No identifiers, values or free text ever become a metric key or label.
const { AsyncLocalStorage } = require("async_hooks");
// Set by the cleanup worker around a batch: the relationship writes it makes (pullRows through the gate) are batch work, not
// employee writes, so they are measured as the batch (once), not again as "write".
const WORKER = new AsyncLocalStorage();
const BOUNDS = Object.freeze({
  windowMS: 60 * 1000,
  minSamples: 5,
  writeP95MS: 1500,       // doc 25 §19.7: staging p95 > 1.5 s is the "too slow" line
  batchP95MS: 2000,       // §22.1: a batch slower than 2 s already doubles the worker's pause
  queueWaitP95MS: 500,    // §22.2
  retriesPerWindow: 5,
  failuresPerWindow: 1,   // "transaction failures rose in the last minute"
  pauseMS: 5000,          // §22.2: sleep 5 s and check again
  maxPausePerBatchMS: 30000, // < the 60 s lease: the batch that follows renews it
  maxSamples: 500         // ring size per input (bounded memory)
});
const REASONS = Object.freeze(["latency", "queue", "retries"]);
const RETRY_LABELS = Object.freeze(["WriteConflict", "TransientTransactionError", "LeaseLost", "MaxTimeMSExpired"]);

// ---- The registry: G4's when present (same process-wide object R4's write guard reports into), else a local minimal one.
const BUCKETS_MS = Object.freeze([1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]);
class MiniMetrics {
  constructor() { this.defs = new Map(); this.counters = new Map(); this.timings = new Map(); this.startedAt = Date.now(); }
  declare(name, kind, labels = []) {
    const d = this.defs.get(name);
    if (d) { for (const l of labels) d.labels.add(l); return this; }
    this.defs.set(name, { kind, labels: new Set(labels) });
    (kind === "counter" ? this.counters : this.timings).set(name, new Map());
    return this;
  }
  labelOf(def, label) { return !def.labels.size ? "all" : typeof label === "string" && def.labels.has(label) ? label : "other"; }
  count(name, label, n = 1) { const def = this.defs.get(name); if (!def || def.kind !== "counter" || !(n > 0)) return; const m = this.counters.get(name), l = this.labelOf(def, label); m.set(l, (m.get(l) || 0) + n); }
  time(name, ms, label) {
    const def = this.defs.get(name);
    if (!def || def.kind !== "timing" || !Number.isFinite(ms) || ms < 0) return;
    const m = this.timings.get(name), l = this.labelOf(def, label);
    let h = m.get(l);
    if (!h) { h = { count: 0, sumMs: 0, maxMs: 0, buckets: new Array(BUCKETS_MS.length + 1).fill(0) }; m.set(l, h); }
    h.count += 1; h.sumMs += ms; if (ms > h.maxMs) h.maxMs = ms;
    let i = 0; while (i < BUCKETS_MS.length && ms > BUCKETS_MS[i]) i += 1;
    h.buckets[i] += 1;
  }
  snapshot() {
    const counters = {}, timings = {};
    for (const [name, m] of this.counters) { const by = Object.fromEntries(m); counters[name] = { total: Object.values(by).reduce((a, b) => a + b, 0), by }; }
    for (const [name, m] of this.timings) { const by = {}; for (const [l, h] of m) by[l] = { count: h.count, maxMs: Math.round(h.maxMs * 10) / 10, buckets: [...h.buckets] }; timings[name] = by; }
    return { since: new Date(this.startedAt).toISOString(), bucketsMs: [...BUCKETS_MS], counters, timings };
  }
}
let shared = null, source = "local";
function registry() {
  if (shared) return shared;
  try { shared = require("../monitoring/write-metrics").writeMetrics; source = "shared"; }
  catch (error) { if (error?.code !== "MODULE_NOT_FOUND" || !/write-metrics/.test(String(error.message))) throw error; shared = new MiniMetrics(); source = "local"; }
  shared
    .declare("cleanup.batches", "counter", [], "Connect cleanup batches committed")
    .declare("cleanup.batch", "timing", [], "Connect cleanup batch latency")
    .declare("cleanup.retries", "counter", RETRY_LABELS, "Connect cleanup batch transactions re-run")
    .declare("cleanup.failures", "counter", RETRY_LABELS, "Connect cleanup batches that failed")
    .declare("cleanup.pauses", "counter", REASONS, "Connect cleanup worker pauses for database load (back-pressure)")
    .declare("link.write", "timing", ["write", "delete"], "Connect relationship write latency (cell saves, deletions with cleanup)")
    .declare("link.retries", "counter", [], "Connect relationship write transactions re-run")
    .declare("link.failures", "counter", RETRY_LABELS, "Connect relationship write transactions that failed");
  return shared;
}
const registrySource = () => { registry(); return source; };

// p95 of a list of numbers (exact; the windows are small and bounded).
const p95 = (xs) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)]; };
// p95 from a histogram (bucket upper bound), for the registry's queue.wait deltas.
function bucketP95(buckets, maxMs) {
  const n = buckets.reduce((a, b) => a + b, 0);
  if (!n) return { n: 0, p95: 0 };
  const rank = Math.ceil(0.95 * n);
  let seen = 0;
  for (let i = 0; i < buckets.length; i += 1) { seen += buckets[i]; if (seen >= rank) return { n, p95: i < BUCKETS_MS.length ? BUCKETS_MS[i] : maxMs }; }
  return { n, p95: maxMs };
}
const TRANSIENT = (error) => Boolean(error?.hasErrorLabel?.("TransientTransactionError")) || error?.codeName === "WriteConflict" || error?.code === 112;

class LoadMonitor {
  // metrics: a registry (default: the shared one); bounds: overrides for tests / staging tuning (constants otherwise).
  constructor({ now = () => Date.now(), bounds = null, metrics = undefined } = {}) {
    this.now = now;
    this.bounds = Object.freeze({ ...BOUNDS, ...(bounds || {}) });
    this.metrics = metrics === undefined ? registry() : metrics;
    this.samples = { write: [], batch: [] };
    this.events = { retry: [], failure: [] };
    this.queueHistory = []; // [{ at, buckets, maxMs }] snapshots of queue.wait (only when the G4 registry has it)
    this.pauses = Object.fromEntries(REASONS.map((r) => [r, 0]));
    this.last = null; // the last pressure reason seen by the worker
  }
  #push(list, item) { list.push(item); if (list.length > this.bounds.maxSamples) list.splice(0, list.length - this.bounds.maxSamples); }
  #recent(list, t) { const from = t - this.bounds.windowMS; let i = 0; while (i < list.length && (Array.isArray(list[i]) ? list[i][0] : list[i]) < from) i += 1; if (i) list.splice(0, i); return list; }

  observe(kind, ms, label) {
    if (!this.samples[kind] || !Number.isFinite(ms) || ms < 0) return;
    this.#push(this.samples[kind], [this.now(), ms]);
    if (kind === "write") this.metrics?.time("link.write", ms, label);
    else if (kind === "batch") { this.metrics?.time("cleanup.batch", ms); this.metrics?.count("cleanup.batches"); }
  }
  retry(kind = "write", label = "TransientTransactionError") {
    this.#push(this.events.retry, this.now());
    if (kind === "batch") this.metrics?.count("cleanup.retries", label); else this.metrics?.count("link.retries");
  }
  failure(kind = "write", label = "other") {
    this.#push(this.events.failure, this.now());
    this.metrics?.count(kind === "batch" ? "cleanup.failures" : "link.failures", label);
  }
  // A relationship write: timed; a transient failure that escaped the transaction's retries is a failure.
  async track(label, fn) {
    const t = Date.now();
    try { const out = await fn(); this.observe("write", Date.now() - t, label); return out; }
    catch (error) { if (TRANSIENT(error)) this.failure("write", error?.codeName === "WriteConflict" ? "WriteConflict" : "TransientTransactionError"); throw error; }
  }

  // Queue wait p95 over the window, from the G4 registry's cumulative histogram (difference to the oldest snapshot in the window).
  #queue(t) {
    const h = this.metrics?.snapshot?.().timings?.["queue.wait"]?.all;
    if (!h || !Array.isArray(h.buckets)) return null;
    this.queueHistory.push({ at: t, buckets: [...h.buckets], maxMs: h.maxMs || 0 });
    while (this.queueHistory.length > 2 && this.queueHistory[1].at <= t - this.bounds.windowMS) this.queueHistory.shift();
    const base = this.queueHistory[0];
    if (base.at === t && this.queueHistory.length === 1) return null; // the first look has no window yet
    return bucketP95(h.buckets.map((n, i) => n - (base.buckets[i] || 0)), h.maxMs || 0);
  }
  // → null | "latency" | "queue" | "retries"
  pressure() {
    const t = this.now(), b = this.bounds;
    const write = this.#recent(this.samples.write, t).map(([, ms]) => ms), batch = this.#recent(this.samples.batch, t).map(([, ms]) => ms);
    if ((write.length >= b.minSamples && p95(write) > b.writeP95MS) || (batch.length >= b.minSamples && p95(batch) > b.batchP95MS)) return "latency";
    const q = this.#queue(t);
    if (q && q.n >= b.minSamples && q.p95 > b.queueWaitP95MS) return "queue";
    if (this.#recent(this.events.retry, t).length > b.retriesPerWindow || this.#recent(this.events.failure, t).length >= b.failuresPerWindow) return "retries";
    return null;
  }
  // The worker's wait before a batch: while there is pressure, sleep pauseMS, at most maxPausePerBatchMS in all (then the batch runs).
  // stop() ends the wait at once (SIGTERM). sleep is injectable (tests). → { waitedMS, reason }
  async beforeBatch({ stop = () => false, sleep } = {}) {
    let waited = 0, reason = this.pressure();
    this.last = reason;
    while (reason && !stop() && waited < this.bounds.maxPausePerBatchMS) {
      this.pauses[reason] += 1;
      this.metrics?.count("cleanup.pauses", reason);
      const ms = Math.min(this.bounds.pauseMS, this.bounds.maxPausePerBatchMS - waited);
      await sleep(ms);
      waited += ms;
      reason = this.pressure();
      this.last = reason;
    }
    return { waitedMS: waited, reason };
  }
  // System Health (administrators only): words and numbers, never an identifier.
  summary() {
    const t = this.now();
    const write = this.#recent(this.samples.write, t).map(([, ms]) => ms), batch = this.#recent(this.samples.batch, t).map(([, ms]) => ms);
    const reason = this.pressure();
    return {
      state: reason ? "slowed" : "normal", reason,
      windowSec: Math.round(this.bounds.windowMS / 1000),
      writes: { samples: write.length, p95Ms: Math.round(p95(write)) },
      batches: { samples: batch.length, p95Ms: Math.round(p95(batch)) },
      retries: this.#recent(this.events.retry, t).length, failures: this.#recent(this.events.failure, t).length,
      pauses: { ...this.pauses },
      bounds: { writeP95MS: this.bounds.writeP95MS, batchP95MS: this.bounds.batchP95MS, queueWaitP95MS: this.bounds.queueWaitP95MS, retriesPerWindow: this.bounds.retriesPerWindow, pauseMS: this.bounds.pauseMS },
      metrics: this.metrics === shared ? source : "custom"
    };
  }
}

module.exports = { LOAD_BOUNDS: BOUNDS, LoadMonitor, WORKER, MiniMetrics, registry, registrySource, REASONS, RETRY_LABELS, TRANSIENT };
