// How many whole-board reads (filtered counts, Quick filter counts) may RUN at once, per person and in this process (review 12 I3).
// The per-window limiters (routes/search.js searchLimiter) bound how many start in 10 s, not how many run together: a script or
// several tabs could keep dozens of aggregations going on the shared cluster. This bounds that.
//
//   acquire(key) → Promise<release | null>
//     a free slot (fewer than perKey running for this person and fewer than global in all): at once
//     otherwise the request waits in line, at most queueMs, for a slot; still none → null (the route answers 429 + Retry-After)
//     a line already longer than maxQueuedPerKey for this person, or maxQueued in all → null at once
//   release() frees the slot (call it once, in finally); the next in line, oldest first, that fits takes it.
// In memory and per process (as the per-window limiters): each server instance has its own bound.
function inFlightLimiter({ perKey = 2, global = 8, queueMs = 2000, maxQueuedPerKey = 4, maxQueued = 64 } = {}) {
  const running = new Map(); // key → count
  let total = 0;
  const queue = []; // { key, grant, timer }
  const fits = (key) => (running.get(key) || 0) < perKey && total < global;
  const take = (key) => {
    running.set(key, (running.get(key) || 0) + 1); total += 1;
    let done = false;
    return () => {
      if (done) return; done = true;
      const n = (running.get(key) || 1) - 1; if (n) running.set(key, n); else running.delete(key); total -= 1;
      for (let i = 0; i < queue.length; i += 1) { const w = queue[i]; if (fits(w.key)) { queue.splice(i, 1); clearTimeout(w.timer); w.grant(take(w.key)); i -= 1; if (total >= global) break; } }
    };
  };
  const acquire = (key) => {
    if (fits(key) && !queue.some((w) => w.key === key)) return Promise.resolve(take(key));
    if (queue.length >= maxQueued || queue.filter((w) => w.key === key).length >= maxQueuedPerKey) return Promise.resolve(null);
    return new Promise((resolve) => {
      const w = { key, grant: resolve, timer: null };
      w.timer = setTimeout(() => { const i = queue.indexOf(w); if (i >= 0) queue.splice(i, 1); resolve(null); }, queueMs);
      w.timer.unref?.();
      queue.push(w);
    });
  };
  acquire.stats = () => ({ running: total, queued: queue.length, people: running.size });
  return acquire;
}

module.exports = { inFlightLimiter };
