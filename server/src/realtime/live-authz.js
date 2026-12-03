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
// EpochWatch: the access epochs (realtime/access-epoch.js), clock-free. forBatch(events) reads them once per delivered batch (shared
// by every connection), AFTER the batch was read, so a batch never goes out without the revocations committed before its events
// being noticed. A background read about once a second (one _id read on `counters`) re-checks streams that receive nothing, so a
// revoked person's stream also ENDS promptly: an account epoch change re-checks every stream on this instance (session check +
// access re-read); an access epoch change marks every stream for an access re-read before its next batch and forgets BoardScope.
const { ObjectId } = require("mongodb");
const { readEpochs, PRIMARY } = require("./access-epoch");

const HEX = /^[0-9a-f]{24}$/;
const BOARD_TTL_MS = 15000;
const MAX_BOARD_ENTRIES = 5000;
const READ_CHUNK = 500; // = boards.findManyByIds bound
const EPOCH_POLL_MS = 1000;

class BoardScope {
  constructor({ boards, ttlMs = BOARD_TTL_MS, now = () => Date.now() }) {
    Object.assign(this, { boards, ttlMs, now });
    this.known = new Map(); // board hex → { ws: hex | null (gone), at }
    this.inFlight = new Map(); // board hex → Promise<ws | null>
    this.observed = new WeakSet(); // event batches already applied (every connection receives the same array)
    this.reads = 0; this.generation = 0;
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
    const found = new Map(), generation = this.generation;
    for (let i = 0; i < ids.length; i += READ_CHUNK) {
      this.reads += 1;
      const rows = await this.boards.findManyByIds(ids.slice(i, i + READ_CHUNK).map((id) => new ObjectId(id)), { _id: 1, workspaceId: 1 }, PRIMARY);
      for (const b of rows) found.set(b._id.toHexString(), b.workspaceId ? b.workspaceId.toHexString() : null);
    }
    const at = this.now();
    if (generation !== this.generation) return found;
    if (this.known.size + ids.length > MAX_BOARD_ENTRIES) this.known.clear();
    for (const id of ids) this.known.set(id, { ws: found.get(id) ?? null, at });
    return found;
  }

  // An access epoch change (a board may have moved without its entry having reached this instance yet): forget everything.
  // Reads already in flight are neither shared with later callers nor cached (generation).
  clear() { this.known.clear(); this.inFlight.clear(); this.generation += 1; }
}

class EpochWatch {
  constructor({ db, onChange, logger = console, pollMs = EPOCH_POLL_MS }) {
    Object.assign(this, { db, onChange, logger, pollMs });
    this.timer = null; this.polling = false; this.users = 0; this.reads = 0;
    this.last = null; // the highest { access, account } read so far (counters only grow)
    this.batches = new WeakMap(); // event batch → Promise of the epochs read for it
  }

  // Started when the first connection opens on this instance, stopped when the last one closes.
  retain() {
    this.users += 1;
    if (this.timer || !this.db) return;
    this.timer = setInterval(() => this.poll(), this.pollMs); this.timer.unref?.();
  }
  release() {
    this.users = Math.max(0, this.users - 1);
    if (!this.users && this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  // One read; records the maximum seen and reports an increase (never a decrease: an older read finishing late changes nothing).
  async read() {
    if (!this.db) return { access: 0, account: 0 }; // no MongoDB data layer (nothing writes epochs either)
    this.reads += 1;
    const e = await readEpochs(this.db);
    const prev = this.last;
    const next = prev ? { access: Math.max(prev.access, e.access), account: Math.max(prev.account, e.account) } : e;
    this.last = next;
    if (prev && (next.access > prev.access || next.account > prev.account)) await this.onChange({ access: next.access > prev.access, account: next.account > prev.account }, next);
    return e;
  }
  // The epochs for one delivered batch: read once, after the batch, shared by every connection. A failed read rejects (fail closed).
  forBatch(events) {
    let p = this.batches.get(events);
    if (!p) { p = this.read(); this.batches.set(events, p); }
    return p;
  }
  async poll() {
    if (this.polling) return;
    this.polling = true;
    try { await this.read(); } catch (error) { this.logger?.error?.(`[events] access epochs could not be read: ${error?.name || "Error"}`); } finally { this.polling = false; }
  }
}

module.exports = { BoardScope, EpochWatch, BOARD_TTL_MS, EPOCH_POLL_MS };
