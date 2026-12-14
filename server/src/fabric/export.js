// Fabric Data export, complete mode (P12 contract + amendments A3-A7): GET /:dataset/export on the shared Fabric router (session
// readers and Fabric API tokens alike). Every row of the query as NDJSON (routes/board-export.js: lines, backpressure, disconnect,
// time limit, shutdown), read through service.listRecords one batch at a time and one query at a time, so permissions, the
// sensitive-field projection, the dataset's server-side exclusions (customer ledger EMPLOYEE rows) and the index requirement
// (503 FABRIC_INDEX_REQUIRED) are exactly the /records route's.
//
// Query: the dataset's /records filters (q, field filters; filter= only where /records accepts it, i.e. the session API) and
// fields, optional dateFrom / dateTo (any span), resumeFrom, cursor. No limit, sort or dir: always the date index, oldest first.
// No dates = the FULL authorized history: from the dataset's earliest to its latest date (service.dateBounds, which applies the
// same exclusions), future-dated rows included, then a final "undated" partition (null, missing or non-date values in the date
// field) when dateBounds reports any.
// Partitions walk the date index: each starts at the next date that exists (one indexed query) and spans at most maxDays (92).
// A partition that can't be read whole (FABRIC_RANGE_TOO_LARGE for a search or filter, a timeout, or a position too long for a
// cursor) is split in halves, down to one day; a "split" line says so, and when rows of it were already sent ("resend": true) they
// come again: de-duplicate by record id within that partition. Still impossible: a complete:false end line, never a silent gap.
//
// Lines (besides start / record / end): {"type":"checkpoint","resumeFrom":"<partition start>","cursor":"<cursor or null>","count":N}
// after every batch; {"type":"partition","dateFrom","dateTo",("undated":true),"count":<rows in it>} when a partition ends.
// Continue with resumeFrom alone (restart-stable: that partition restarts from its beginning, so de-duplicate by record id
// within it) or with cursor (exact, but signed with a per-process key: after a server restart it is refused with 400
// CURSOR_EXPIRED, whose message names the resumeFrom to use). resumeFrom "undated" = the undated partition only.
const { ApiError } = require("../middleware/errors");
const { datasetNamed, sensitiveFor } = require("./datasets");
const { scoped } = require("./repository");
const v = require("./validation");
const { beginExport, ExportSlots, endError, stopReason, NDJSON } = require("../routes/board-export");

// A6: Fabric exports share the Fabric connection pool with interactive readers: at most 2 at once in all, 1 per caller.
const FABRIC_EXPORT_CAPS = Object.freeze({ perCaller: 1, global: 2 });
const fabricSlots = new ExportSlots(FABRIC_EXPORT_CAPS);
const DAY_MS = 24 * 60 * 60 * 1000;
// Waits before retrying a batch refused with FABRIC_BUSY (review MINOR-3); then the export ends complete:false.
const BUSY_RETRY_MS = Object.freeze([500, 1000, 2000]);

const startOf = (p) => (p.undated ? v.UNDATED : p.dateFrom);
const describePartition = (p) => (p.undated ? { dateFrom: null, dateTo: null, undated: true } : { dateFrom: p.dateFrom, dateTo: p.dateTo });
const addDays = (day, n) => v.dayText(new Date(new Date(`${day}T00:00:00.000Z`).getTime() + n * DAY_MS));
const isCursorRefusal = (error) => error?.status === 400 && /cursor/i.test(String(error.message || ""));
// Failures a smaller window can cure.
const SPLITTABLE = new Set(["FABRIC_RANGE_TOO_LARGE", "FABRIC_TIMEOUT", "EXPORT_POSITION_TOO_LONG"]);
const tooLong = () => new ApiError(500, "EXPORT_POSITION_TOO_LONG", "A position in this export can't be carried in a cursor, even in a one-day window. Narrow the export (filters) and try again.");
const unsupported = () => new ApiError(501, "FABRIC_UNDATED_UNSUPPORTED", "This server can't export the rows without a date, so the export can't be completed.");

// Whether this service can read the undated partition (service.listRecords option { undated: true }).
const undatedSupported = (service) => Array.isArray(service?.constructor?.EXPORT_OPTIONS) && service.constructor.EXPORT_OPTIONS.includes("undated");

// The first date on or after `day` (YYYY-MM-DD) in the dataset's date field, rows it never serves excluded; null when none. One
// query on the date index (hinted; unindexed only in small mode, as every other query of the dataset).
async function nextDate(service, ds, day) {
  const plan = await service.source(ds.name).plan(ds.defaultSort);
  const field = ds.dateField;
  const match = { $match: scoped(ds, { [field]: { $gte: new Date(`${day}T00:00:00.000Z`) } }) };
  const project = { $project: { _id: 0, [field]: 1 } };
  const pipeline = plan.hint ? [match, { $sort: { [field]: 1 } }, { $limit: 1 }, project] : [match, project, { $sort: { [field]: 1 } }, { $limit: 1 }];
  const [doc] = await service.repository.aggregate(pipeline, { collection: ds.collection, ...(plan.hint ? { hint: plan.hint } : { unindexed: true }) });
  return doc?.[field] instanceof Date ? v.dayText(doc[field]) : null;
}

// datasetOf(req) → the dataset name (404 / 403 as the router decides); accessOf(req) → the router's access object.
// advanced: the session API (listRecords { advanced: true }); limits / slots: board-export.js overrides (tests).
function fabricExportHandler({ service, datasetOf, accessOf, advanced = false, limits = {}, slots = fabricSlots, logger = console }) {
  return async (req, res) => {
    const name = datasetOf(req);
    const access = accessOf(req);
    const ds = datasetNamed(name);
    const q = v.exportQuery(req.query);
    // The remaining parameters exactly as /records checks them (400 before any database call); the export always uses the date sort.
    v.recordsQuery(ds, q.rest, { sensitive: sensitiveFor(access, ds), advanced });
    // A4: HEAD is checked like a GET, then only the headers: no database work, no export slot.
    if (req.method === "HEAD") return res.status(200).set("Content-Type", NDJSON).end();

    const key = access.via === "token" ? `token:${access.tokenId}` : `session:${access.actorId}`;
    const stream = beginExport(req, res, { key, slots, limits, logger });
    if (!stream) return undefined;

    const fullHistory = !q.from && !q.to;
    const retryDelays = Array.isArray(limits.busyRetryMs) ? limits.busyRetryMs : BUSY_RETRY_MS;
    const pause = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });
    // One batch. FABRIC_BUSY (the shared Fabric pool is full) is retried after a bounded backoff, FABRIC_UNAVAILABLE once; still
    // failing (or the export stopped meanwhile): the error, and the export ends complete:false.
    const fetch = async (p, inner) => {
      for (let attempt = 0; ; attempt += 1) {
        try { return await fetchOnce(p, inner); } catch (error) {
          const retry = (error?.code === "FABRIC_BUSY" && attempt < retryDelays.length) || (error?.code === "FABRIC_UNAVAILABLE" && attempt < 1);
          if (!retry || stream.stopped) throw error;
          await pause(retryDelays[Math.min(attempt, retryDelays.length - 1)] ?? 1000);
        }
      }
    };
    // P12 review MINOR-4: the caller's access again (req.fabricRecheck, set by the token and session mounts) every few batches:
    // the dataset must still be granted, and sensitive fields still allowed when this export started with them.
    const accessHolds = () => stream.accessHolds(typeof req.fabricRecheck === "function" ? async () => {
      const now = await req.fabricRecheck();
      return Boolean(now?.datasets?.has?.(name)) && (!sensitiveFor(access, ds) || sensitiveFor(now, ds));
    } : null);
    const fetchOnce = async (p, inner) => {
      if (p.undated && !undatedSupported(service)) throw unsupported();
      const page = await service.listRecords(name, { ...q.rest, ...(p.undated ? {} : { dateFrom: p.dateFrom, dateTo: p.dateTo }), dir: "asc", limit: String(v.LIMITS.recordPageMax), ...(inner ? { cursor: inner } : {}) }, access, { ...(advanced ? { advanced: true } : {}), ...(p.undated ? { undated: true } : {}) });
      // Fail closed: a service that ignored { undated } would have answered with its default window instead.
      if (p.undated && page?.window?.undated !== true) throw unsupported();
      // A3: a page with more rows but no cursor is never "partition done".
      if (page.pagination?.hasMore && !page.pagination.nextCursor) throw tooLong();
      return page;
    };

    // Before the first line (ordinary JSON answers): the date bounds (FABRIC_INDEX_REQUIRED / FABRIC_UNAVAILABLE) and, when
    // continuing with a cursor, that cursor's first batch (400 CURSOR_EXPIRED once the server has restarted).
    let bounds = null, queue = [], walkFrom = null, undatedPending = false, page = null, to = null, resumeSplit = null;
    try {
      // Fresh bounds (P12 review MINOR-1): a reload in the last minute may have added later (or earlier) dates.
      if (fullHistory || !q.from || !q.to) { service.source(name).invalidate({ bounds: true }); bounds = await service.dateBounds(name); }
      const from = q.from || bounds?.dateFrom || null;
      to = q.to || bounds?.dateTo || null;
      undatedPending = fullHistory && bounds?.undated === true;
      if (q.resumeFrom === v.UNDATED) walkFrom = null;
      else if (q.cursor?.window) { queue = [{ dateFrom: q.cursor.window[0], dateTo: q.cursor.window[1] }]; walkFrom = addDays(q.cursor.window[1], 1); }
      else if (q.cursor) { queue = [{ undated: true }]; undatedPending = false; }
      else walkFrom = q.resumeFrom && (!from || q.resumeFrom > from) ? q.resumeFrom : from;
      if (q.resumeFrom === v.UNDATED && !q.cursor) undatedPending = bounds?.undated === true;
      if (q.cursor) {
        try { page = await fetch(queue[0], q.cursor.inner); } catch (error) {
          if (isCursorRefusal(error)) throw new ApiError(400, "CURSOR_EXPIRED", `This cursor has expired (the server restarted since it was issued) or doesn't belong to this request. Resume with resumeFrom=${startOf(queue[0])}.`, { resumeFrom: startOf(queue[0]) });
          // A recount on resume found the window too large (or it timed out): split it as mid-stream (NIT-4).
          resumeSplit = SPLITTABLE.has(error?.code) && !queue[0].undated ? v.halves(queue[0]) : null;
          if (!resumeSplit) throw error;
        }
      }
    } catch (error) {
      stream.cleanup();
      throw error;
    }
    // The next partition: a queued (split or resumed) one, else the next existing date's window, else the undated one.
    const nextPartition = async () => {
      if (queue.length) return queue[0];
      if (walkFrom && to && walkFrom <= to) {
        const day = await nextDate(service, ds, walkFrom);
        if (day && day <= to) {
          const start = day < walkFrom ? walkFrom : day;
          const end = addDays(start, ds.maxDays - 1) < to ? addDays(start, ds.maxDays - 1) : to;
          queue.push({ dateFrom: start, dateTo: end });
          walkFrom = addDays(end, 1);
          return queue[0];
        }
      }
      walkFrom = null;
      if (undatedPending) { undatedPending = false; queue.push({ undated: true }); return queue[0]; }
      return null;
    };
    // Where to restart when nothing of the next partition has been read yet.
    const nextStart = () => (queue[0] ? startOf(queue[0]) : walkFrom && to && walkFrom <= to ? walkFrom : undatedPending ? v.UNDATED : null);

    let count = 0, inPartition = 0;
    let position = { resumeFrom: queue[0] ? startOf(queue[0]) : nextStart(), cursor: q.cursor ? req.query.cursor : null };
    const incomplete = (reason, extra = {}) => stream.end({ type: "end", complete: false, reason, resumeFrom: position.resumeFrom, cursor: position.cursor, count, ...extra });
    // A7: from the first line on, every failure ends with a complete:false end line.
    try {
      if (!await stream.start({
        type: "start", dataset: name, dateFrom: q.from || bounds?.dateFrom || null, dateTo: to, fullHistory, undated: fullHistory ? bounds?.undated === true : false,
        partitioning: { maxDays: ds.maxDays, startsAt: "next existing date" }, ...(q.resumeFrom ? { resumedFrom: q.resumeFrom } : {}), complete: false
      })) return undefined; // the client has gone
      if (resumeSplit) {
        // The client already holds rows of this window from the earlier response: they come again.
        if (!await stream.write({ type: "split", ...describePartition(queue[0]), into: resumeSplit, resend: true })) return undefined;
        queue.splice(0, 1, ...resumeSplit);
        position = { resumeFrom: startOf(queue[0]), cursor: null };
      }
      let p = page || resumeSplit ? queue[0] : await nextPartition();
      while (p) {
        if (!page) {
          try { page = await fetch(p, null); } catch (error) {
            const parts = SPLITTABLE.has(error?.code) && !p.undated ? v.halves(p) : null;
            if (!parts) throw error;
            if (!await stream.write({ type: "split", ...describePartition(p), into: parts, resend: inPartition > 0 })) return undefined;
            queue.splice(0, 1, ...parts); inPartition = 0;
            position = { resumeFrom: startOf(queue[0]), cursor: null };
            p = queue[0];
            continue;
          }
        }
        for (const item of page.items) {
          if (!await stream.write({ type: "record", record: item })) return undefined;
          count += 1; inPartition += 1;
        }
        const next = page.pagination.nextCursor || null;
        page = null;
        if (next) {
          position = { resumeFrom: startOf(p), cursor: v.encodeExportCursor(p.undated ? null : p, next) };
          if (!await stream.write({ type: "checkpoint", ...position, count })) return undefined;
          if (stream.stopped) return incomplete(stopReason(stream.stopped) || "aborted");
          if (!await accessHolds()) return incomplete("access_revoked");
          try { page = await fetch(p, next); } catch (error) {
            // Mid-partition: split and read the halves from their start (the rows already sent come again).
            const parts = SPLITTABLE.has(error?.code) && !p.undated ? v.halves(p) : null;
            if (!parts) throw error;
            if (!await stream.write({ type: "split", ...describePartition(p), into: parts, resend: true })) return undefined;
            queue.splice(0, 1, ...parts); inPartition = 0;
            position = { resumeFrom: startOf(queue[0]), cursor: null };
            p = queue[0];
          }
          continue;
        }
        if (!await stream.write({ type: "partition", ...describePartition(p), count: inPartition })) return undefined;
        queue.shift(); inPartition = 0;
        position = { resumeFrom: nextStart(), cursor: null };
        // Stopped after the last partition: everything was sent, so the export is complete (review MINOR-6).
        if (stream.stopped && position.resumeFrom !== null) return incomplete(stopReason(stream.stopped) || "aborted");
        if (stream.stopped) return stream.end({ type: "end", complete: true, count });
        if (!await accessHolds()) return incomplete("access_revoked");
        p = await nextPartition();
        if (p) {
          position = { resumeFrom: startOf(p), cursor: null };
          if (!await stream.write({ type: "checkpoint", ...position, count })) return undefined;
        }
      }
      return stream.end({ type: "end", complete: true, count });
    } catch (error) {
      if (!(error instanceof ApiError) && !error?.status) logger.error?.(`[fabric] export stopped: ${error?.name || "Error"}${error?.code ? ` ${error.code}` : ""}`); // never the message or the query
      return incomplete("error", { error: endError(error) });
    }
  };
}

module.exports = { fabricExportHandler, undatedSupported, nextDate, fabricSlots, FABRIC_EXPORT_CAPS };
