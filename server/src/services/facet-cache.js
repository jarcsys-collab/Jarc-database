// In-process cache for Quick filter counts (GET /boards/:id/records/facets). Entries are short-lived and never shared across
// permission scopes:
//   key    board ID, board version (schema / option changes), the asked columns, a hash of the conditions (filter, also, search text,
//          archived, value search, limit), the day in TIME_ZONE (periods move at midnight), the reader when a condition uses "@me",
//          and the reader's permission scope (role on the board's workspace + the Connect / Mirror columns restricted for them).
//   fresh  each entry carries the board's change stamp (the newest activity entry of the board, read before the counts were
//          computed: every record write appends one, on any server instance — the same source as the live change events). A
//          different stamp is a miss, so a record change is seen by the next request. invalidate(boardId) drops a board's entries
//          at once (writes made through this instance).
//   bound  ttlMs (default 30 s), at most maxEntries, and at most maxBytes in all (oldest dropped first; default 32 MB). An answer
//          over maxEntryBytes (default 1 MB) is never kept. Sizes are the answer's JSON length in bytes, measured at set (review 12
//          I1: one answer could reach 16 MB before values were truncated, so 500 entries could have held about 8 GB).
// Access is always checked before the cache is read (routes/resources.js): a cached answer is never a way around authorization.
const crypto = require("crypto");

class FacetCache {
  constructor({ ttlMs = 30000, maxEntries = 500, maxBytes = 32 * 1024 * 1024, maxEntryBytes = 1024 * 1024, now = () => Date.now() } = {}) {
    Object.assign(this, { ttlMs, maxEntries, maxBytes, maxEntryBytes, now });
    this.entries = new Map();
    this.bytes = 0;
    this.stats = { hits: 0, misses: 0, stale: 0, skipped: 0 };
  }
  static sizeOf(value) { return Buffer.byteLength(JSON.stringify(value) || ""); }
  drop(key) { const e = this.entries.get(key); if (!e) return; this.bytes -= e.bytes; this.entries.delete(key); }
  static keyOf(parts) { return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("base64url"); }
  get(key, stamp) {
    const e = this.entries.get(key);
    if (!e) { this.stats.misses += 1; return null; }
    if (this.now() - e.at > this.ttlMs || e.stamp !== stamp) { this.drop(key); this.stats.stale += 1; this.stats.misses += 1; return null; }
    this.stats.hits += 1;
    return e.value;
  }
  set(key, { boardId, stamp, value }) {
    this.drop(key);
    const bytes = FacetCache.sizeOf(value);
    if (bytes > this.maxEntryBytes || bytes > this.maxBytes) { this.stats.skipped += 1; return false; }
    this.entries.set(key, { at: this.now(), boardId: String(boardId), stamp, value, bytes });
    this.bytes += bytes;
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) this.drop(this.entries.keys().next().value);
    return true;
  }
  invalidate(boardId) { const id = String(boardId); for (const [k, e] of this.entries) if (e.boardId === id) this.drop(k); }
  clear() { this.entries.clear(); this.bytes = 0; }
}

module.exports = { FacetCache };
