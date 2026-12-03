// Live updates (Server-Sent Events). The source of events is the activities collection in MongoDB, not an in-memory
// broadcaster: every write appends its activity entry only after the change is saved (inside the same transaction for
// structural changes), so an event never announces something that wasn't stored, and every server instance sees every
// change — this works with one Railway replica or several.
//
// One poller per server instance reads new entries (about once a second, only while someone is connected) and hands
// them to each open connection, which filters them by that person's workspace access. Events carry IDs only
// ({ id, action, workspaceId, boardId, recordId, actorId, at }); browsers fetch the changed data through the normal,
// authorised REST API.
//
// Ordering: entries are read by loggedAt (when the entry was written; createdAt for entries written before that field
// existed). Entries from several instances or transactions still become visible slightly out of order, so each poll
// re-reads a short overlap window and skips entries already delivered (by ID); and every 15 s a sweep re-reads the last
// two minutes, so even a very slow commit is delivered (late rather than never). Browsers that reconnect replay from
// their last event ID; when that isn't possible they are told to resync.
const POLL_MS = 1000;
const OVERLAP_MS = 5000;
const SWEEP_EVERY_MS = 15000;
const SWEEP_WINDOW_MS = 120000;
const BATCH_LIMIT = 500;
// Keyset paging (plan 56 §12.2): at most this many pages of BATCH_LIMIT per tick; a longer backlog resumes on the next read.
const MAX_PAGES_PER_TICK = 4;
// A backlog is read on at least this gap (plan 56 §14, D2): each delivered batch costs one epoch read per instance, so the reads stay
// bounded (≤ 1 + 1000 / CONTINUE_MS batches a second) however large the backlog. Backlog throughput: ≤ 2,000 entries per 100 ms.
const CONTINUE_MS = 100;

const logTime = (doc) => (doc.loggedAt instanceof Date ? doc.loggedAt : doc.createdAt).getTime();
// entityId (live-auth-fix): kept on the event for the server's own authorization (which membership a member.* entry is about) but
// NOT enumerable, so it is never serialised to the browser (the event shape is unchanged).
const toEvent = (doc) => Object.defineProperty({
  id: doc._id.toHexString(), action: doc.action,
  workspaceId: doc.workspaceId ? doc.workspaceId.toHexString() : null,
  boardId: doc.boardId ? doc.boardId.toHexString() : null,
  recordId: doc.recordId ? doc.recordId.toHexString() : null,
  actorId: doc.actorUserId ? doc.actorUserId.toHexString() : null,
  at: doc.createdAt instanceof Date ? doc.createdAt.toISOString() : null
}, "entityId", { value: doc.entityId && typeof doc.entityId.toHexString === "function" ? doc.entityId.toHexString() : null, enumerable: false });

class ActivityStream {
  constructor({ activities, logger = console, pollMs = POLL_MS, overlapMs = OVERLAP_MS, sweepEveryMs = SWEEP_EVERY_MS, sweepWindowMs = SWEEP_WINDOW_MS, now = () => new Date() }) {
    Object.assign(this, { activities, logger, pollMs, overlapMs, sweepEveryMs, sweepWindowMs, now });
    this.subscribers = new Set();
    this.observers = new Set(); // observe(fn): told of the same new entries while the stream runs, without keeping it running
    this.seen = new Map(); // activity ID → log time (ms); kept for the sweep window
    this.cursor = null;     // newest log time delivered (ms)
    this.resume = null;     // { at, id }: where the previous read stopped inside a window holding more than it read
    this.lastSweep = 0;
    this.startedAt = null; // when the stream (re)started: entries written before it are each connection's replay's job
    this.timer = null; this.polling = false;
    this.continueTimer = null; // the one pending follow-on read of a backlog (never two chains)
  }

  // subscriber: { deliver(events) → Promise, close(reason) }. Returns an unsubscribe function.
  subscribe(subscriber) {
    this.subscribers.add(subscriber);
    if (!this.timer) {
      if (this.cursor === null) { this.cursor = this.now().getTime(); this.lastSweep = this.cursor; this.startedAt = this.cursor; }
      this.timer = setInterval(() => this.poll(), this.pollMs); this.timer.unref?.();
    }
    return () => {
      this.subscribers.delete(subscriber);
      if (!this.subscribers.size && this.timer) { clearInterval(this.timer); this.timer = null; this.stopContinue(); this.cursor = null; this.resume = null; this.seen.clear(); this.primed = false; }
    };
  }

  // fn(events): called with each batch of new entries (for instance to drop cached Quick counts of the boards they name). It never
  // starts the stream by itself: entries are read only while a browser is connected. Returns a function that stops it.
  observe(fn) { this.observers.add(fn); return () => this.observers.delete(fn); }

  // Reads new entries and delivers them. Exposed for tests (and called by the timer).
  async poll() {
    if (this.polling || !this.subscribers.size) return;
    this.polling = true;
    try {
      const now = this.now().getTime();
      const sweep = now - this.lastSweep >= this.sweepEveryMs;
      const since = new Date((sweep ? Math.min(this.cursor - this.overlapMs, now - this.sweepWindowMs) : this.cursor - this.overlapMs));
      if (sweep) this.lastSweep = now;
      // Page through the window by (log time, _id), continuing where the previous tick stopped. Before this, a window holding a
      // full page of entries already delivered (an import or bulk edit: hundreds of entries with one loggedAt) was re-read from
      // its start on every tick: no progress, and an immediate re-read loop until those entries aged out of `seen` (2 minutes),
      // then duplicates. Now each read moves forward; at most MAX_PAGES_PER_TICK pages are read per tick (the sweep: one).
      const limit = sweep ? BATCH_LIMIT * 4 : BATCH_LIMIT;
      let after = sweep ? null : this.resume, full = false, pages = 0;
      const unseen = [];
      for (;;) {
        const page = await this.activities.listSince(since, after ? { limit, after } : { limit });
        pages += 1;
        for (const d of page) if (!this.seen.has(d._id.toHexString())) unseen.push(d);
        full = page.length >= limit;
        const last = page[page.length - 1];
        const next = last ? { at: new Date(logTime(last)), id: last._id } : after;
        const moved = Boolean(last) && !(after && next.at.getTime() === after.at.getTime() && String(next.id) === String(after.id));
        after = next;
        if (!full || !moved) { full = full && moved; break; }
        if (sweep || pages >= MAX_PAGES_PER_TICK) break;
      }
      if (!sweep) this.resume = full ? after : null;
      for (const d of unseen) { this.seen.set(d._id.toHexString(), logTime(d)); this.cursor = Math.max(this.cursor, logTime(d)); }
      // Entries already visible when the stream started were covered by each connection's replay; only later ones (and
      // slow commits that become visible later) are new. After the first read every unseen entry is new.
      const fresh = this.primed ? unseen : unseen.filter((d) => logTime(d) >= this.startedAt);
      this.primed = true;
      for (const [id, at] of this.seen) if (at < now - this.sweepWindowMs - this.overlapMs) this.seen.delete(id);
      if (fresh.length) {
        const events = fresh.map(toEvent);
        for (const fn of this.observers) { try { fn(events); } catch { /* an observer never stops delivery */ } }
        await Promise.all([...this.subscribers].map((s) => s.deliver(events).catch(() => s.close("error"))));
      }
      // More are waiting beyond the pages read: read again straight away, from where this read stopped (always forward).
      if (!sweep && full && !this.continueTimer) { this.continueTimer = setTimeout(() => { this.continueTimer = null; this.poll(); }, CONTINUE_MS); this.continueTimer.unref?.(); }
    } catch (error) {
      this.logger.error(`[live] could not read activity: ${error?.name || "Error"}`);
    } finally { this.polling = false; }
  }

  // Entries after a given activity ID (a reconnecting browser's Last-Event-ID). null → the browser must resync.
  async replaySince(lastEventId, { maxAgeMs = 24 * 60 * 60 * 1000, limit = 1000 } = {}) {
    const last = await this.activities.findById(lastEventId);
    if (!last || this.now().getTime() - logTime(last) > maxAgeMs) return null;
    // Everything written from shortly before the last one on; the browser ignores entries it has already seen.
    const docs = await this.activities.listSince(new Date(logTime(last) - this.overlapMs), { limit: limit + 1 });
    if (docs.length > limit) return null;
    const lastId = last._id.toHexString();
    return docs.filter((d) => d._id.toHexString() !== lastId).map(toEvent);
  }

  // Entries since a moment (a browser's first connection: changes saved while it was loading its data).
  async replayFrom(since, { limit = 1000 } = {}) {
    const docs = await this.activities.listSince(new Date(since.getTime() - this.overlapMs), { limit: limit + 1 });
    return docs.length > limit ? null : docs.map(toEvent);
  }
  // The newest entry's ID (sent with "ready", so a browser that hasn't received anything yet can still resume).
  async latestId() { const [last] = await this.activities.listRecent({ limit: 1 }); return last ? last._id.toHexString() : null; }

  // Server shutdown: end every stream so the process can exit (browsers reconnect to the next instance).
  closeAll() { this.stopContinue(); for (const s of [...this.subscribers]) s.close("shutdown"); }
  stopContinue() { clearTimeout(this.continueTimer); this.continueTimer = null; }
}

module.exports = { ActivityStream, toEvent };
