// GET /api/v1/events — live updates as Server-Sent Events (see realtime/activity-stream.js).
//
//   auth       mounted after the session check: the HttpOnly session cookie authenticates the stream (EventSource sends
//              it automatically on the same origin). No token ever appears in the URL.
//   access     each event is sent only if its workspace is visible to this person (the same rule as GET /workspaces) AND, when it
//              names a board, the board's CURRENT workspace is visible too (realtime/live-authz.js BoardScope: Access.board's rule,
//              the stored board decides). Events without a workspace go only to people who see every workspace, or, when they
//              name an existing board, to people who see that board's current workspace.
//              Authorized at DELIVERY time (live-auth-fix, plan 56): every batch (live, replayed or held back during a replay)
//              is judged just before it is written. Access is re-read BEFORE a batch that carries a membership / workspace /
//              board-move change is judged (never after, so nothing in that batch goes out on the old scope), whenever the
//              copy is older than 15 s, and at once when the account change feed names this person (below); the 15 s timer
//              stays as a backstop. A deletion or removal that ends someone's access is still announced to them (IDs only), so
//              their screen can drop it.
//   accounts   (live-auth-fix) realtime/live-authz.js AccountWatch reads the accountAudit feed about once a second while this
//              instance has a stream: block, suspend, revoke, End sessions, account role and workspace changes made on ANY
//              instance re-check that person's streams here at once (session check + access re-read).
//   session    re-checked every 30 s: an expired or signed-out session, or a disabled account, ends the stream with a
//              "session-ended" event. The stream itself never extends the session's idle time.
//   fail-closed (P4-0, D-H6) when the access re-read or the session check throws, the stream ends (no "session-ended": the
//              browser reconnects and is authorized again from scratch) instead of keeping the old scope; only the error class
//              is logged. A change of the session's JARC.Admin claim, the users.status or the account (status, role,
//              version) since the stream opened also ends it the same way ("refresh").
//   recheck    (P4-0 O5) router.recheckUser(userId) runs that check at once for every open stream of one person on this instance
//              (Employee Management End sessions): their deleted sessions end the streams with "session-ended" now.
//   resume     ?lastEventId=<activity ID> (or the Last-Event-ID header) replays what was missed; when that isn't
//              possible (too old, too many) a "resync" event tells the browser to reload its data. A first connection
//              may send ?since=<ISO time its data load began> (at most 10 minutes ago) to get changes saved meanwhile.
//              "ready" carries the newest event ID, so even a browser that has received nothing can resume.
//
// Messages: "ready" (connected), "change" (one activity: IDs only), "resync", "session-ended"; ": ping" comments keep
// proxies from closing an idle connection.
const express = require("express");
const { ObjectId } = require("mongodb");
const { allowOnly, queryString, fail } = require("../validation/common");
const { sendError } = require("../middleware/errors");
const { accountOf } = require("../auth/accounts");
const { BoardScope, AccountWatch, BOARD_TTL_MS, AUDIT_POLL_MS } = require("../realtime/live-authz");

const HEARTBEAT_MS = 20000;
const ACCESS_REFRESH_MS = 15000;
const SESSION_CHECK_MS = 30000;
const MAX_STREAMS_PER_USER = 10;
// S0-B (plan 17 §1.2 row 8): column changes (a Connect column re-pointed or added) and board updates also re-read access, so the
// stream's scope follows them at once. Events stay IDs only.
const ACCESS_ACTIONS = /^(member\.|workspace\.(created|deleted)|board\.moved|board\.updated|column\.)/;
// Notices that end someone's access. They are still sent for a workspace the person could see until moments ago
// (access is re-read on its own schedule and may already exclude it); they carry IDs only.
const ENDING_ACTIONS = /^(member\.removed|member\.role_changed|workspace\.deleted|board\.moved)$/;
const LOST_ACCESS_GRACE_MS = 60000;

function eventRoutes({ stream, access, repos, sessionCheck = null, timings = {}, logger = console }) {
  const router = express.Router();
  const t = { heartbeat: HEARTBEAT_MS, access: ACCESS_REFRESH_MS, session: SESSION_CHECK_MS, audit: AUDIT_POLL_MS, boardScope: BOARD_TTL_MS, ...timings };
  const openByUser = new Map();
  const checksByUser = new Map(); // user ID (hex) → the re-checks of that person's open streams (O5 End sessions, account feed)
  // Shared by every connection of this instance (live-auth-fix): the boards' current workspaces, and the account change feed.
  const scope = repos?.boards && typeof repos.boards.findManyByIds === "function" ? new BoardScope({ boards: repos.boards, ttlMs: t.boardScope }) : null;
  const watch = new AccountWatch({ audit: repos?.accountAudit, onUsers: (ids) => Promise.all(ids.map((id) => router.recheckUser(id))), logger, pollMs: t.audit });
  router.liveAuthz = { scope, watch };

  router.get("/events", async (req, res) => {
    allowOnly(req.query, ["lastEventId", "since"], "the query");
    const sinceText = queryString(req.query.since, "since");
    const since = sinceText === undefined ? null : new Date(sinceText);
    if (since && (Number.isNaN(since.getTime()) || Date.now() - since.getTime() > 10 * 60 * 1000 || since.getTime() > Date.now() + 60000)) fail("since must be a time within the last 10 minutes.");
    const lastEventId = queryString(req.query.lastEventId, "lastEventId") ?? req.get("last-event-id") ?? null;
    if (lastEventId !== null && !/^[0-9a-f]{24}$/.test(lastEventId)) fail("lastEventId is not valid.");
    const userKey = req.actor.userId.toHexString();
    if ((openByUser.get(userKey) || 0) >= MAX_STREAMS_PER_USER) return sendError(res, 429, "RATE_LIMITED", "Too many live connections are open. Close some JARC tabs and try again.");

    let roles = await access.visibleRoles(req.actor); // null = every workspace
    let rolesAt = Date.now(), stale = false; // when `roles` was read; stale: the account feed named this person
    const lost = new Map(); // workspace ID → when this person stopped seeing it
    // Grace only for notices of changes made no later than when access was lost (the one that ended it), never later.
    const graced = (event) => { const at = lost.get(event.workspaceId); return at !== undefined && ENDING_ACTIONS.test(event.action) && Date.now() - at < LOST_ACCESS_GRACE_MS && Date.parse(event.at) <= at + 5000; };
    // live-auth-fix: an event without a workspace goes only to people who see every workspace (fail closed).
    const visible = (event) => roles === null || (Boolean(event.workspaceId) && roles.has(event.workspaceId)) || graced(event);
    // The board's current workspace (null: the board no longer exists, so the event's own workspace decides: deletion notices).
    const boardVisible = (event, ws) => ws === null || ws === undefined || roles === null || roles.has(ws) || (ws === event.workspaceId && graced(event));
    res.status(200).set({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.flushHeaders?.();
    openByUser.set(userKey, (openByUser.get(userKey) || 0) + 1);
    watch.retain();

    let closed = false, unsubscribe = null, checkNow = null, recheck = null;
    const write = (text) => { if (!closed) res.write(text); };
    const send = (event, data, id) => write(`${id ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const timers = [];
    const close = (reason) => {
      if (closed) return;
      if (reason === "session") send("session-ended", { reason: "Your session has ended. Sign in again." });
      closed = true;
      timers.forEach(clearInterval);
      if (recheck) { const set = checksByUser.get(userKey); set?.delete(recheck); if (set && !set.size) checksByUser.delete(userKey); }
      unsubscribe?.();
      watch.release();
      openByUser.set(userKey, Math.max(0, (openByUser.get(userKey) || 1) - 1));
      if (!openByUser.get(userKey)) openByUser.delete(userKey);
      res.end();
    };
    const refreshAccess = async () => {
      if (closed) return;
      try {
        const next = await access.visibleRoles(req.actor);
        if (roles && next) for (const id of roles.keys()) if (!next.has(id)) lost.set(id, Date.now());
        for (const [id, at] of lost) if (Date.now() - at > LOST_ACCESS_GRACE_MS) lost.delete(id);
        roles = next; rolesAt = Date.now(); stale = false;
      } catch (error) {
        // P4-0 (D-H6): never keep the old scope on a failed re-read: end the stream; the browser reconnects and is re-authorized.
        logger?.error?.(`[events] access re-read failed; live stream closed: ${error?.name || "Error"}`);
        close("refresh");
      }
    };

    // Deliver (live-auth-fix): authorize each batch at delivery time with CURRENT access, then write it synchronously (no await
    // between the decision and the write). Access is re-read first when the batch may change it, when the copy is older than
    // the refresh interval, or when the account feed named this person; the boards' current workspaces come from the shared
    // BoardScope (the batch's own board moves / deletions applied first). A failed board read ends the stream (fail closed).
    // Each event goes out at most once per connection (replay and live delivery can overlap).
    const sent = new Set();
    const emit = (event) => { if (!sent.has(event.id)) { sent.add(event.id); if (sent.size > 2000) sent.delete(sent.values().next().value); send("change", event, event.id); } };
    const authorize = async (events) => {
      if (!events.length || closed) return [];
      scope?.observe(events);
      if (stale || Date.now() - rolesAt >= t.access || events.some((e) => ACCESS_ACTIONS.test(e.action))) await refreshAccess();
      if (closed) return [];
      if (roles === null) return events;
      let where = null;
      const named = scope ? events.filter((e) => e.boardId && (visible(e) || !e.workspaceId)).map((e) => e.boardId) : [];
      if (named.length) {
        try { where = await scope.workspacesOf(named); } catch (error) {
          logger?.error?.(`[events] board access read failed; live stream closed: ${error?.name || "Error"}`);
          close("refresh"); return [];
        }
        if (closed) return [];
      }
      return events.filter((e) => (e.workspaceId ? visible(e) && (!e.boardId || !where || boardVisible(e, where.get(e.boardId))) : attributed(e, where)));
    };
    // An entry written without a workspace (none known on this base; Connect's link entries may) that names an existing board:
    // judged by that board's current workspace, the HTTP rule. Anything else without a workspace: withheld (fail closed).
    const attributed = (e, where) => { const ws = e.boardId && where ? where.get(e.boardId) : null; return Boolean(ws) && roles.has(ws); };
    const deliverNow = async (events) => { for (const e of await authorize(events)) emit(e); };
    let buffered = []; // live deliveries held back while the replay is being sent
    const subscriber = {
      deliver: async (events) => {
        if (buffered) { buffered.push(...events); return; }
        await deliverNow(events);
      },
      close
    };

    req.on("close", () => close("client"));
    write(`retry: 3000\n\n`);
    // "refresh": the person's account role or status changed — the stream ends without "session-ended" and the browser
    // reconnects, with the new permissions.
    // P4-0 (D-H6): a check that throws ends the stream too (fail closed), logging the error class only.
    if (sessionCheck) {
      checkNow = async () => {
        if (closed) return;
        let ok;
        try { ok = await sessionCheck(req); } catch (error) { logger?.error?.(`[events] session check failed; live stream closed: ${error?.name || "Error"}`); close("refresh"); return; }
        if (!ok) close("session"); else if (ok === "refresh") close("refresh");
      };
    }
    // O5 End sessions and the account change feed (live-auth-fix): the session check now, then a fresh access copy; until that
    // copy is read, the next batch re-reads it first (stale). Registered before the replay, so a change during it counts too.
    recheck = async () => { if (closed) return; stale = true; await checkNow?.(); await refreshAccess(); };
    if (!checksByUser.has(userKey)) checksByUser.set(userKey, new Set());
    checksByUser.get(userKey).add(recheck);
    // Subscribe first, then replay: nothing saved in between can slip through the gap.
    unsubscribe = stream.subscribe(subscriber);
    if (lastEventId || since) {
      let missed = null;
      try { missed = lastEventId ? await stream.replaySince(new ObjectId(lastEventId)) : await stream.replayFrom(since); } catch { missed = null; } // e.g. database briefly unavailable
      if (missed === null) send("resync", { reason: "Some changes couldn't be replayed." });
      else await deliverNow(missed); // replayed history is judged with today's access, not the access of its time
    }
    // Held-back live deliveries, judged at the moment they are written (in order; anything arriving meanwhile joins the queue).
    while (buffered.length && !closed) { const held = buffered; buffered = []; await deliverNow(held); }
    buffered = null;
    if (closed) return;
    const latest = await stream.latestId().catch(() => null);
    if (closed) return; // the browser left while we were reading: start no timers for a closed connection
    send("ready", { at: new Date().toISOString(), lastEventId: latest });

    timers.push(setInterval(() => write(": ping\n\n"), t.heartbeat));
    timers.push(setInterval(refreshAccess, t.access)); // backstop (live-auth-fix: no longer the only re-read)
    if (checkNow) timers.push(setInterval(checkNow, t.session));
    timers.forEach((timer) => timer.unref?.());
  });
  // O5 End sessions: run the session check of every open stream of this person now (this instance), instead of at the next
  // interval. The same fail-closed check: a deleted session ends the stream with "session-ended". Returns how many were checked.
  // live-auth-fix: also re-reads that person's access, and is called by the account change feed (AccountWatch) for changes made on
  // any instance.
  router.recheckUser = async (userId) => {
    const key = userId && typeof userId.toHexString === "function" ? userId.toHexString() : String(userId ?? "");
    const checks = [...(checksByUser.get(key) || [])];
    await Promise.all(checks.map((check) => check()));
    return checks.length;
  };
  return router;
}

// The stored session behind this request is still valid (not expired, idle or signed out; the user is active; the
// account isn't blocked). "refresh" when the session's JARC.Admin claim differs from the one the stream opened with (P4-0, F2/F9)
// or the account changed since the stream opened (Account Management: version, status, role or legacy).
function entraSessionCheck({ sessions, users }) {
  return async (req) => {
    const session = await sessions.findBySecret(req.sessionSecret);
    const now = new Date();
    if (!session || session.expiresAt <= now || session.idleExpiresAt <= now) return false;
    const user = await users.findById(session.userId);
    if (!user || user.status !== "active") return false;
    if (req.actor && typeof req.actor.hasAdminAppRole === "boolean" && Boolean(session.isSystemAdmin) !== req.actor.hasAdminAppRole) return "refresh";
    if (!req.actor?.account) return true;
    const account = accountOf(user);
    if (!account.legacy && account.status === "blocked") return false;
    const was = req.actor.account;
    return account.version !== was.version || account.legacy !== was.legacy || account.status !== was.status || account.role !== was.role ? "refresh" : true;
  };
}

module.exports = { eventRoutes, entraSessionCheck, ACCESS_ACTIONS };
