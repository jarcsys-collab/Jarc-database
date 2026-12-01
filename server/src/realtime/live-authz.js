// Delivery-time authorization helpers for the live-update stream (routes/events.js). Security fix live-auth-fix (plan 56).
//
// BoardScope: the CURRENT workspace of each board an event names, shared by every connection of this server instance, so an
// event is judged by where the board is now (Access.board's rule: the stored board decides), not by the workspace copied
// into the activity entry when it was written. Cost: at most one { _id, workspaceId } $in read per delivered batch for the
// boards not already known, whatever the number of connections (concurrent callers share the read in flight). Entries are
// updated straight from the activity feed (board.moved → its new workspace, board.deleted → gone, workspace.deleted → forgotten)
// before the batch that carries them is authorized, on every instance (every instance reads the same feed). A TTL re-reads
// anything older as a backstop. A failed read rejects: the caller fails closed.
//
// AccountWatch: the cross-instance feed of account-level changes (accountAudit: block, suspend, revoke, End sessions, account role
// or workspace changes). Polled about once a second while this instance has a live connection (one indexed read on "time");
// every person named by a new entry who has a stream open here is re-checked at once (session check + access re-read), so an
// action taken on ANOTHER instance ends or re-scopes the stream within about a second, instead of at the 30 s session check.
// Entries are re-read with an overlap window (late commits) and de-duplicated by ID. A failed read is logged (error class only)
// and retried; the periodic checks stay as the backstop.
const { ObjectId } = require("mongodb");

const HEX = /^[0-9a-f]{24}$/;
const BOARD_TTL_MS = 15000;
const MAX_BOARD_ENTRIES = 5000;
const READ_CHUNK = 500; // = boards.findManyByIds bound
const AUDIT_POLL_MS = 1000;
const AUDIT_OVERLAP_MS = 10000;
const AUDIT_PAGE = 500;
const AUDIT_MAX_PAGES = 4; // per tick (2,000 entries); a larger backlog continues on the next tick
const INITIAL_LOOKBACK_MS = 10 * 60 * 1000; // first read after start-up (tolerates this instance's clock running ahead)

class BoardScope {
  constructor({ boards, ttlMs = BOARD_TTL_MS, now = () => Date.now() }) {
    Object.assign(this, { boards, ttlMs, now });
    this.known = new Map(); // board hex → { ws: hex | null (gone), at }
    this.inFlight = new Map(); // board hex → Promise<ws | null>
    this.observed = new WeakSet(); // event batches already applied (every connection receives the same array)
    this.reads = 0;
  }

  // Applies the board / workspace changes a batch announces. Idempotent per batch.
  observe(events) {
    if (!Array.isArray(events) || this.observed.has(events)) return;
    this.observed.add(events);
    const at = this.now();
    for (const e of events) {
      if (e.action === "board.moved" && e.boardId) this.known.set(e.boardId, { ws: e.workspaceId || null, at });
      else if (e.action === "board.deleted" && e.boardId) this.known.set(e.boardId, { ws: null, at });
      else if (e.action === "workspace.deleted" && e.workspaceId) for (const [id, v] of this.known) if (v.ws === e.workspaceId) this.known.delete(id);
    }
  }

  // Map board hex → current workspace hex, or null when the board no longer exists.
  async workspacesOf(boardIds) {
    const out = new Map(), waits = [], misses = [];
    const at = this.now();
    for (const id of new Set(boardIds)) {
      if (!id || !HEX.test(id)) continue;
      const k = this.known.get(id);
      if (k && at - k.at < this.ttlMs) { out.set(id, k.ws); continue; }
      const pending = this.inFlight.get(id);
      if (pending) waits.push(pending.then((ws) => out.set(id, ws)));
      else misses.push(id);
    }
    if (misses.length) {
      const read = this.read(misses);
      for (const id of misses) {
        const one = read.then((found) => found.get(id) ?? null);
        this.inFlight.set(id, one);
        one.finally(() => { if (this.inFlight.get(id) === one) this.inFlight.delete(id); }).catch(() => {});
        waits.push(one.then((ws) => out.set(id, ws)));
      }
    }
    await Promise.all(waits);
    return out;
  }

  async read(ids) {
    const found = new Map();
    for (let i = 0; i < ids.length; i += READ_CHUNK) {
      this.reads += 1;
      const rows = await this.boards.findManyByIds(ids.slice(i, i + READ_CHUNK).map((id) => new ObjectId(id)), { _id: 1, workspaceId: 1 });
      for (const b of rows) found.set(b._id.toHexString(), b.workspaceId ? b.workspaceId.toHexString() : null);
    }
    const at = this.now();
    if (this.known.size + ids.length > MAX_BOARD_ENTRIES) this.known.clear();
    for (const id of ids) this.known.set(id, { ws: found.get(id) ?? null, at });
    return found;
  }
}

class AccountWatch {
  constructor({ audit, onUsers, logger = console, pollMs = AUDIT_POLL_MS, overlapMs = AUDIT_OVERLAP_MS, pageSize = AUDIT_PAGE, maxPages = AUDIT_MAX_PAGES, now = () => Date.now() }) {
    Object.assign(this, { audit, onUsers, logger, pollMs, overlapMs, pageSize, maxPages, now });
    this.timer = null; this.cursor = null; this.seen = new Map(); this.polling = false; this.users = 0;
    this.resume = null; this.floor = null; this.pages = 0;
  }

  // Started when the first connection opens on this instance, stopped when the last one closes.
  retain() {
    this.users += 1;
    if (this.timer || !this.audit || typeof this.audit.listChangesSince !== "function") return;
    this.cursor = this.now() - INITIAL_LOOKBACK_MS + this.overlapMs; this.resume = null; this.seen.clear();
    this.timer = setInterval(() => this.poll(), this.pollMs); this.timer.unref?.();
  }
  release() {
    this.users = Math.max(0, this.users - 1);
    if (!this.users && this.timer) { clearInterval(this.timer); this.timer = null; this.seen.clear(); }
  }

  // V-1 (review of f70c00b): pages through EVERY entry from the scan floor on, keyset (at, _id), at most pageSize × maxPages per
  // tick; a backlog larger than that is continued on the next tick from where it stopped (resume), never skipped.
  // V-2 (clock skew): the cursor is the newest `at` read (the WRITERS' clocks), capped by this instance's clock (a writer whose clock
  // runs ahead can't push it past entries still to come), and starts INITIAL_LOOKBACK_MS back. So this instance's own clock skew
  // doesn't matter; only skew BETWEEN writers beyond the overlap (10 s) can still miss an entry (the 30 s session check then).
  async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      const now = this.now();
      if (!this.resume) this.floor = new Date(this.cursor - this.overlapMs);
      let after = this.resume, complete = false, newest = -Infinity;
      const users = new Set();
      for (let page = 0; page < this.maxPages; page += 1) {
        const rows = await this.audit.listChangesSince(this.floor, { limit: this.pageSize, after });
        for (const r of rows) {
          const id = r._id.toHexString();
          const at = r.at instanceof Date ? r.at.getTime() : now;
          newest = Math.max(newest, at);
          if (this.seen.has(id)) continue;
          this.seen.set(id, at);
          if (r.targetUserId && typeof r.targetUserId.toHexString === "function") users.add(r.targetUserId.toHexString());
        }
        if (rows.length < this.pageSize) { complete = true; break; }
        const last = rows[rows.length - 1];
        after = { at: last.at, id: last._id };
      }
      this.pages += 1;
      if (complete) {
        this.resume = null;
        if (newest > -Infinity) this.cursor = Math.min(Math.max(this.cursor, newest), now);
        // Entries below the next floor are never read again, so they needn't be remembered.
        const floor = this.cursor - this.overlapMs;
        for (const [id, at] of this.seen) if (at < floor) this.seen.delete(id);
      } else this.resume = after;
      if (users.size) await this.onUsers([...users]);
    } catch (error) {
      this.logger?.error?.(`[events] account change feed could not be read: ${error?.name || "Error"}`);
    } finally { this.polling = false; }
  }
}

module.exports = { BoardScope, AccountWatch, BOARD_TTL_MS, AUDIT_POLL_MS };
