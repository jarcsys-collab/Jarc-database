// In-process cache for Quick filter counts (GET /boards/:id/records/facets). Entries are short-lived and never shared across
// permission scopes:
//   key    board ID, board version (schema / option changes), the asked columns, a hash of the conditions (filter, also, search text,
//          archived, value search, limit), the day in TIME_ZONE (periods move at midnight), the reader when a condition uses "@me",
//          and the reader's permission scope (role on the board's workspace + the Connect / Mirror columns restricted for them).
//   fresh  each entry carries the board's change stamp (the newest activity entry of the board, read before the counts were
//          computed: every record write appends one, on any server instance — the same source as the live change events). A
//          different stamp is a miss, so a record change is seen by the next request. invalidate(boardId) drops a board's entries
//          at once (writes made through this instance).
//   bound  ttlMs (default 30 s) and at most maxEntries (oldest dropped first).
// Access is always checked before the cache is read (routes/resources.js): a cached answer is never a way around authorization.
const crypto = require("crypto");

class FacetCache {
  constructor({ ttlMs = 30000, maxEntries = 500, now = () => Date.now() } = {}) {
    Object.assign(this, { ttlMs, maxEntries, now });
    this.entries = new Map();
    this.stats = { hits: 0, misses: 0, stale: 0 };
  }
  static keyOf(parts) { return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("base64url"); }
  get(key, stamp) {
    const e = this.entries.get(key);
    if (!e) { this.stats.misses += 1; return null; }
    if (this.now() - e.at > this.ttlMs || e.stamp !== stamp) { this.entries.delete(key); this.stats.stale += 1; this.stats.misses += 1; return null; }
    this.stats.hits += 1;
    return e.value;
  }
  set(key, { boardId, stamp, value }) {
    this.entries.delete(key);
    this.entries.set(key, { at: this.now(), boardId: String(boardId), stamp, value });
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value);
  }
  invalidate(boardId) { const id = String(boardId); for (const [k, e] of this.entries) if (e.boardId === id) this.entries.delete(k); }
  clear() { this.entries.clear(); }
}

module.exports = { FacetCache };
