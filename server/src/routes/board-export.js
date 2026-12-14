// Complete-retrieval exports (P12 contract): a streamed NDJSON response that returns EVERY authorized row of a query, instead of
// one page. Shared by the board token API (GET /external/boards/:boardId/records/export, this file) and Fabric Data
// (GET /:dataset/export, fabric/export.js).
//
// One JSON object per line ("application/x-ndjson"):
//   {"type":"start",...,"complete":false}
//   {"type":"record","record":{...the same shape as one item of the paged route...}}
//   {"type":"checkpoint","cursor":"...","count":N}            after every batch: where to continue from
//   {"type":"end","complete":true,"count":N}                  the ONLY proof that the export is complete
//   {"type":"end","complete":false,"reason":"time_limit|shutdown|error","cursor":"...",("error":{code,message})}
// A response without an end line (the connection dropped) is partial: continue from the last checkpoint seen.
//
// Limits, per process: one export at a time per caller (token or signed-in person) and EXPORT_DEFAULTS.global at once in all
// (else 429 EXPORT_IN_PROGRESS + Retry-After); at most maxMs per response (then a complete:false end line with the cursor);
// bounded batches read one at a time, each written with backpressure (the next batch is read only after the socket drained);
// a client that disconnects stops the export before its next database read. stopAllExports() (server shutdown) ends every open
// export the same way with reason "shutdown", and destroys a response whose client stopped reading after forceCloseMs.
const { allowOnly, fail } = require("../validation/common");
const { ApiError, sendError } = require("../middleware/errors");

const NDJSON = "application/x-ndjson; charset=utf-8";
// recheckBatches / recheckMs: the caller's access is checked again after this many batches or this long, whichever comes first
// (token validity, scope, the owner's current access; a loss ends the export with reason "access_revoked").
const EXPORT_DEFAULTS = Object.freeze({ perCaller: 1, global: 4, maxMs: 10 * 60 * 1000, retryAfterS: 5, forceCloseMs: 5000, recheckBatches: 10, recheckMs: 60 * 1000 });
// Records read per batch by the board export (the board API's page maximum).
const BOARD_BATCH = 500;

// Export slots: perCaller per key and `global` in all. take(key) → a release function (idempotent), or { refused: "caller" |
// "global" }.
class ExportSlots {
  constructor({ perCaller = EXPORT_DEFAULTS.perCaller, global = EXPORT_DEFAULTS.global } = {}) { this.perCaller = perCaller; this.global = global; this.byKey = new Map(); this.active = 0; }
  take(key) {
    if ((this.byKey.get(key) || 0) >= this.perCaller) return { refused: "caller" };
    if (this.active >= this.global) return { refused: "global" };
    this.byKey.set(key, (this.byKey.get(key) || 0) + 1);
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      const left = (this.byKey.get(key) || 1) - 1;
      if (left > 0) this.byKey.set(key, left); else this.byKey.delete(key);
    };
  }
}
// The board exports' process-wide slots (4 at once, 1 per token). Fabric exports have their own, smaller pool (fabric/export.js).
const sharedSlots = new ExportSlots();
// Every export currently streaming (stopAllExports).
const open = new Set();

// The answer when no slot is free: 429 EXPORT_IN_PROGRESS with Retry-After.
function refuseBusy(res, which, retryAfterS) {
  res.set("Retry-After", String(retryAfterS));
  return sendError(res, 429, "EXPORT_IN_PROGRESS", which === "caller"
    ? "An export for this caller is already running: one at a time. Wait for it to end (or cancel it), then try again."
    : "The server is running as many exports as it allows at once. Try again shortly.");
}

class ExportStream {
  constructor(req, res, { release, maxMs, forceCloseMs, recheckBatches = EXPORT_DEFAULTS.recheckBatches, recheckMs = EXPORT_DEFAULTS.recheckMs, logger }) {
    this.req = req; this.res = res; this.release = release; this.maxMs = maxMs; this.forceCloseMs = forceCloseMs; this.logger = logger;
    this.recheckBatches = recheckBatches; this.recheckMs = recheckMs; this.batchesSinceCheck = 0; this.checkedAt = Date.now();
    this.reason = null; // "aborted" | "time_limit" | "shutdown"
    this.closed = false; this.ended = false;
    this.wakers = new Set();
    this.done = new Promise((resolve) => { this.resolveDone = resolve; });
    // The client went away before the end line: stop before the next database read; the slot is freed when the response closes
    // (also when that happens before the first line).
    res.on("close", () => { if (!this.ended) this.stop("aborted"); this.cleanup(); });
    open.add(this);
  }

  // false when the client has already gone (then nothing is armed or written).
  start(line) {
    if (this.closed) return Promise.resolve(false);
    this.res.status(200).set({ "Content-Type": NDJSON, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Accel-Buffering": "no" });
    this.timer = setTimeout(() => this.stop("time_limit"), this.maxMs);
    this.timer.unref?.();
    return this.write(line);
  }

  // Why the export must stop now, or null.
  get stopped() { return this.reason; }

  // Called once per batch read: runs check() (which throws, or returns false, when access is gone) after recheckBatches batches
  // or recheckMs. → true while access holds.
  async accessHolds(check) {
    if (typeof check !== "function") return true;
    this.batchesSinceCheck += 1;
    if (this.batchesSinceCheck < this.recheckBatches && Date.now() - this.checkedAt < this.recheckMs) return true;
    this.batchesSinceCheck = 0; this.checkedAt = Date.now();
    try { return (await check()) !== false; } catch (error) {
      // Only a refusal means "no access"; anything else (the database) is an ordinary error.
      if (error?.status && error.status >= 400 && error.status < 500) return false;
      throw error;
    }
  }

  stop(reason) {
    if (!this.reason) this.reason = reason;
    for (const wake of [...this.wakers]) wake();
  }

  // Writes one line; waits for 'drain' when the socket buffer is full (or until the export is stopped). False once the response
  // is closed.
  async write(object) {
    if (this.closed || this.ended) return false;
    const ok = this.res.write(`${JSON.stringify(object)}\n`);
    if (!ok && !this.closed) {
      await new Promise((resolve) => {
        const finish = () => { this.res.off("drain", finish); this.res.off("close", finish); this.wakers.delete(finish); resolve(); };
        this.res.once("drain", finish); this.res.once("close", finish); this.wakers.add(finish);
        if (this.reason || this.closed) finish();
      });
    }
    return !this.closed;
  }

  // The last line, then the end of the response. A client that doesn't read it is cut off after forceCloseMs.
  end(object) {
    if (this.ended) return;
    this.ended = true;
    if (!this.closed) {
      this.res.end(`${JSON.stringify(object)}\n`);
      const force = setTimeout(() => { if (!this.closed) this.res.destroy(); }, this.forceCloseMs);
      force.unref?.();
    }
  }

  cleanup() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    this.release();
    open.delete(this);
    for (const wake of [...this.wakers]) wake();
    this.resolveDone();
  }
}

// A slot for this caller, then a stream ready to start; null once a 429 has been sent (nothing was written before).
// key: the caller (token or person). limits: EXPORT_DEFAULTS overrides (tests inject a small maxMs).
function beginExport(req, res, { key, slots = sharedSlots, limits = {}, logger = console }) {
  const l = { ...EXPORT_DEFAULTS, ...limits };
  const release = slots.take(key);
  if (typeof release !== "function") { refuseBusy(res, release.refused, l.retryAfterS); return null; }
  return new ExportStream(req, res, { release, maxMs: l.maxMs, forceCloseMs: l.forceCloseMs, recheckBatches: l.recheckBatches, recheckMs: l.recheckMs, logger });
}

// Server shutdown (server.js): every open export writes its complete:false end line (reason "shutdown") after the batch it is
// reading, and the returned promise settles once all have closed, or after timeoutMs.
function stopAllExports(reason = "shutdown", { timeoutMs = 20000 } = {}) {
  const running = [...open];
  for (const s of running) s.stop(reason);
  return Promise.race([Promise.all(running.map((s) => s.done)), new Promise((resolve) => { const t = setTimeout(resolve, timeoutMs); t.unref?.(); })]).then(() => running.length);
}
const openExports = () => open.size;

// The error object of a complete:false end line: an API error's own code and message (they are safe to show), otherwise a generic
// one. Nothing from the database driver is ever passed through.
function endError(error) {
  if (error instanceof ApiError || (error?.status && error?.code && error.status < 500) || error?.name === "FabricError") return { code: error.code, message: error.message };
  return { code: "INTERNAL_ERROR", message: "The export stopped because of a server error. Continue from the last checkpoint." };
}
// "time_limit" | "shutdown" stay as they are; anything else (the client went away) is not answered at all.
const stopReason = (reason) => (reason === "time_limit" || reason === "shutdown" ? reason : null);

// ---- Board export: GET /external/boards/:boardId/records/export ----
// Query: columns, groupId, includeArchived, updatedSince and cursor (a checkpoint cursor of an earlier export); limit isn't
// accepted. The same scope, restricted (Connect) columns and record shape as /records (the helpers are the board API's own,
// passed in by routes/external-api.js). The order is the paged route's: by ID (every record once), or with updatedSince by last
// change then ID (a record edited during the export comes again later: keep the last copy of each ID). Checkpoint cursors are
// the paged route's cursors: they survive a restart.
// recheck(req, board): throws (401/403/404) or returns false once the token, its board scope or its owner's access is gone.
function boardExportHandler({ repos, scopedBoard, boardParam, parseRecordQuery, parseColumns, restrictedFor, recordToExternal, encodeCursor, projectionFor, queryTimeMs, recheck = null, limits = {}, slots = sharedSlots, batch = BOARD_BATCH, logger = console }) {
  return async (req, res) => {
    const board = await scopedBoard(req, boardParam(req));
    if (Object.hasOwn(req.query, "limit")) fail("limit isn't accepted here: an export returns every record. Continue an interrupted export with cursor=.");
    allowOnly(req.query, ["cursor", "groupId", "includeArchived", "updatedSince", "columns"], "the query");
    const query = parseRecordQuery(req.query, board, ["columns"]);
    const columns = parseColumns(req.query.columns, board) || board.columns;
    // HEAD: checked like a GET (token, scope, query), but nothing is read or streamed and no export slot is used.
    if (req.method === "HEAD") return res.status(200).set("Content-Type", NDJSON).end();
    const restricted = await restrictedFor(req, board);
    const read = (after) => repos.records.listForExternalApi(board._id, { limit: batch, byUpdated: query.byUpdated, updatedSince: query.updatedSince, after, filter: query.filter, projection: projectionFor(columns), maxTimeMS: queryTimeMs });
    const stream = beginExport(req, res, { key: `token:${req.apiToken.doc.publicId}`, slots, limits, logger });
    if (!stream) return undefined;
    let page;
    // The first batch is read before anything is sent, so its errors are ordinary JSON answers.
    try { page = await read(query.after); } catch (error) { stream.cleanup(); throw error; }
    const startCursor = req.query.cursor || null;
    let cursor = startCursor, count = 0;
    const boardId = String(board._id);
    if (!await stream.start({ type: "start", boardId, complete: false, ...(startCursor ? { resumedFrom: startCursor } : {}) })) return undefined;
    try {
      for (;;) {
        for (const doc of page.items) {
          if (!await stream.write({ type: "record", record: recordToExternal(doc, board, columns, restricted) })) return undefined;
          count += 1;
        }
        const last = page.items.at(-1);
        if (last) cursor = encodeCursor(board._id, last, query.byUpdated);
        if (!page.hasMore) return stream.end({ type: "end", complete: true, count });
        if (!await stream.write({ type: "checkpoint", cursor, count })) return undefined;
        // Stopped (time limit, shutdown, or the client went away): no further database read.
        if (stream.stopped) return stream.end({ type: "end", complete: false, reason: stopReason(stream.stopped) || "aborted", cursor, count });
        if (!await stream.accessHolds(recheck && (() => recheck(req, board)))) return stream.end({ type: "end", complete: false, reason: "access_revoked", cursor, count });
        page = await read(query.byUpdated ? { id: last._id, updatedAt: last.updatedAt } : { id: last._id });
      }
    } catch (error) {
      logger.error?.(`[export] board export stopped: ${error?.name || "Error"}${error?.code ? ` ${error.code}` : ""}`);
      return stream.end({ type: "end", complete: false, reason: "error", cursor, count, error: endError(error) });
    }
  };
}
module.exports = { boardExportHandler, beginExport, stopAllExports, openExports, ExportSlots, sharedSlots, endError, stopReason, EXPORT_DEFAULTS, BOARD_BATCH, NDJSON };
