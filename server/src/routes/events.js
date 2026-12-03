// GET /api/v1/events — live updates as Server-Sent Events (see realtime/activity-stream.js).
//
//   auth       mounted after the session check: the HttpOnly session cookie authenticates the stream (EventSource sends
//              it automatically on the same origin). No token ever appears in the URL.
//   access     each event is sent only if its workspace is visible to this person (the same rule as GET /workspaces) AND, when it
//              names a board, the board's CURRENT workspace is visible too (realtime/live-authz.js BoardScope: Access.board's rule,
//              the stored board decides). Events without a workspace go only to people who see every workspace, or, when they
//              name an existing board, to people who see that board's current workspace.
//              Authorized at DELIVERY time (live-auth-fix, plan 56): every batch (live, replayed or held back during a replay)
//              is judged just before it is written, after reading the ACCESS EPOCHS (realtime/access-epoch.js) once for that batch:
//              every revocation increments one inside its own transaction, so a revocation committed before any event of the
//              batch was written is always noticed, whatever the clocks or commit delays. An access epoch change → access is
//              re-read before the batch is judged; an account epoch change → the session check runs first (it may end the
//              stream). Access is also re-read before a batch carrying a membership / workspace / board change, and when the copy
//              is older than 15 s (the timer stays as a backstop). A removal that ends someone's access is still announced to the
//              person removed (IDs only, their OWN membership's entry only), and a deletion of a workspace to its former members.
//   epochs     (live-auth-fix) read about once a second while this instance has a stream (one _id read on `counters`), so a
//              revoked person's stream ends promptly even when nothing is being delivered: an account epoch change re-checks every
//              stream on this instance (session check + access re-read).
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
// members-only (JARC_MEMBERS_ONLY_WORKSPACE_IDS, auth/access.js) access is a Map then; access.seesWorkspace() also admits an
//              unlisted workspace created since the last re-read (workspace.created reaches everyone, as today). EVENTS WITHOUT A
//              workspaceId: no code path writes one (every activityEntry names its workspace; see EM doc 53 §8), so the only ones
//              are old or hand-made activity documents. They are delivered unchanged while nothing is listed (today). With a
//              members-only list, one that names a board or record is withheld from everyone but system admins (it can't be
//              attributed to a workspace, so it might belong to a listed one). live-release: it must ALSO pass the live-auth rule
//              (global subscribers only, or the named board's current workspace), so for restricted people even a notice naming
//              neither is withheld (the stricter rule wins; plan 56 §13). An access re-read caused by an event never sends anything by itself.
//
// Messages: "ready" (connected), "change" (one activity: IDs only), "resync", "session-ended"; ": ping" comments keep
// proxies from closing an idle connection.
const express = require("express");
const { ObjectId } = require("mongodb");
const { allowOnly, queryString, fail } = require("../validation/common");
const { sendError } = require("../middleware/errors");
const { accountOf } = require("../auth/accounts");
const { adminFlags } = require("../auth/admin-policy");
const { BoardScope, EpochWatch, BOARD_TTL_MS, EPOCH_POLL_MS } = require("../realtime/live-authz");
const { PRIMARY } = require("../realtime/access-epoch");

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
// Bounded memory per connection (plan 56 §12.2). A browser (or proxy) that stops reading: once more than this is waiting in the
// response's buffer, the stream is dropped (no more is queued) and the browser reconnects with Last-Event-ID (replay, or resync).
const MAX_BUFFERED_BYTES = 1024 * 1024;
// Live batches held back while a replay is being sent: beyond this many events, they are dropped and the browser is told to resync.
const MAX_HELD_EVENTS = 5000;

function eventRoutes({ stream, access, repos, sessionCheck = null, timings = {}, logger = console }) {
  const router = express.Router();
  const t = { heartbeat: HEARTBEAT_MS, access: ACCESS_REFRESH_MS, session: SESSION_CHECK_MS, epoch: EPOCH_POLL_MS, boardScope: BOARD_TTL_MS, maxBuffered: MAX_BUFFERED_BYTES, maxHeld: MAX_HELD_EVENTS, ...timings };
  const openByUser = new Map();
  const checksByUser = new Map(); // user ID (hex) → the re-checks of that person's open streams (O5 End sessions)
  const connections = new Set(); // every open stream's { onEpochs } on this instance
  // Shared by every connection of this instance (live-auth-fix): the boards' current workspaces, and the access epochs.
  const scope = repos?.boards && typeof repos.boards.findManyByIds === "function" ? new BoardScope({ boards: repos.boards, ttlMs: t.boardScope }) : null;
  const epochs = new EpochWatch({
    db: repos?.activities?.db || null, logger, pollMs: t.epoch,
    onChange: async (changed, next) => {
      if (changed.access) scope?.clear();
      await Promise.all([...connections].map((c) => c.onEpochs(changed, next)));
    }
  });
  router.liveAuthz = { scope, epochs };

  router.get("/events", async (req, res) => {
    allowOnly(req.query, ["lastEventId", "since"], "the query");
    const sinceText = queryString(req.query.since, "since");
    const since = sinceText === undefined ? null : new Date(sinceText);
    if (since && (Number.isNaN(since.getTime()) || Date.now() - since.getTime() > 10 * 60 * 1000 || since.getTime() > Date.now() + 60000)) fail("since must be a time within the last 10 minutes.");
    const lastEventId = queryString(req.query.lastEventId, "lastEventId") ?? req.get("last-event-id") ?? null;
    if (lastEventId !== null && !/^[0-9a-f]{24}$/.test(lastEventId)) fail("lastEventId is not valid.");
    const userKey = req.actor.userId.toHexString();
    if ((openByUser.get(userKey) || 0) >= MAX_STREAMS_PER_USER) return sendError(res, 429, "RATE_LIMITED", "Too many live connections are open. Close some JARC tabs and try again.");

    // The epochs known BEFORE access is read (older is safe: a later mismatch only causes one more re-read). null: unknown yet.
    let seenEpochs = epochs.last;
    let roles = await access.visibleRoles(req.actor, PRIMARY); // null = every workspace
    // This person's own membership IDs per workspace (only when memberships decide), to recognise their own removal notice.
    const ownMemberships = async (r) => (r === null ? new Map() : new Map((await repos.memberships.listForUser(req.actor.userId, PRIMARY)).map((m) => [m.workspaceId.toHexString(), m._id.toHexString()])));
    let own = await ownMemberships(roles);
    let rolesAt = Date.now(), stale = false; // when `roles` was read; stale: re-read before the next batch
    const lost = new Map(); // workspace ID → { at: when this person stopped seeing it (this instance's clock only), memberId }
    // Grace (clock-free, live-auth-fix): within a minute of losing a workspace, only the notice about THIS person's own membership
    // there (member.removed / member.role_changed whose entity is that membership), or the deletion of that workspace, is sent.
    // Never any other entry of that workspace (e.g. someone else's removal), whatever its timestamp says.
    const graced = (event) => {
      const l = lost.get(event.workspaceId);
      if (!l || Date.now() - l.at >= LOST_ACCESS_GRACE_MS || !ENDING_ACTIONS.test(event.action)) return false;
      if (event.action === "workspace.deleted") return true;
      return event.action.startsWith("member.") && Boolean(l.memberId) && event.entityId === l.memberId;
    };
    // MO1 (members-only): access.seesWorkspace() decides, so an UNLISTED workspace created after the Map was read is still visible.
    const restricted = access.membersOnlyIds?.size > 0 && !req.actor.isSystemAdmin;
    // MO1 rule for an event WITHOUT a workspace: with a members-only list, one naming a board or record is withheld from everyone but
    // system admins. live-auth rule (attributed below): only global subscribers, or the named board's CURRENT workspace. BOTH apply.
    const unattributed = (event) => !restricted || (!event.boardId && !event.recordId);
    const sees = (id) => (typeof access.seesWorkspace === "function" ? access.seesWorkspace(roles, id) : roles === null || roles.has(id));
    // live-auth-fix: an event without a workspace goes only to people who see every workspace (fail closed).
    const visible = (event) => roles === null || (Boolean(event.workspaceId) && sees(event.workspaceId)) || graced(event);
    // The board's current workspace (null: the board no longer exists, so the event's own workspace decides: deletion notices).
    const boardVisible = (event, ws) => ws === null || ws === undefined || roles === null || sees(ws) || (ws === event.workspaceId && graced(event));
    res.status(200).set({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    res.flushHeaders?.();
    openByUser.set(userKey, (openByUser.get(userKey) || 0) + 1);
    epochs.retain();

    let closed = false, unsubscribe = null, checkNow = null, recheck = null;
    const connection = { onEpochs: async () => {} };
    const write = (text) => {
      if (closed) return;
      // Backpressure: nothing more is queued for a reader this far behind; it reconnects and resumes from its last event.
      if ((res.writableLength || 0) > t.maxBuffered) { logger?.warn?.("[events] a live stream was not being read; closed (the browser resumes)"); close("overflow"); return; }
      res.write(text);
    };
    const send = (event, data, id) => write(`${id ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const timers = [];
    let expiryTimer = null; // the session's own expiry (scheduleExpiry below)
    const close = (reason) => {
      if (closed) return;
      if (reason === "session" && (res.writableLength || 0) <= t.maxBuffered) send("session-ended", { reason: "Your session has ended. Sign in again." });
      closed = true;
      timers.forEach(clearInterval);
      clearTimeout(expiryTimer);
      if (recheck) { const set = checksByUser.get(userKey); set?.delete(recheck); if (set && !set.size) checksByUser.delete(userKey); }
      unsubscribe?.();
      connections.delete(connection);
      epochs.release();
      openByUser.set(userKey, Math.max(0, (openByUser.get(userKey) || 1) - 1));
      if (!openByUser.get(userKey)) openByUser.delete(userKey);
      if (reason === "overflow") res.destroy(); else res.end(); // overflow: drop what is queued (memory), don't wait for the reader
    };
    const refreshAccess = async () => {
      if (closed) return;
      try {
        const next = await access.visibleRoles(req.actor, PRIMARY);
        const nextOwn = await ownMemberships(next);
        if (closed) return;
        if (roles && next) for (const id of roles.keys()) if (!next.has(id)) lost.set(id, { at: Date.now(), memberId: own.get(id) || null });
        for (const [id, l] of lost) if (Date.now() - l.at > LOST_ACCESS_GRACE_MS) lost.delete(id);
        roles = next; own = nextOwn; rolesAt = Date.now(); stale = false;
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
      // The epochs, read AFTER this batch was read (shared by every connection). Failure → fail closed.
      let now;
      try { now = await epochs.forBatch(events); } catch (error) {
        logger?.error?.(`[events] access epochs could not be read; live stream closed: ${error?.name || "Error"}`);
        close("refresh"); return [];
      }
      if (closed) return [];
      scope?.observe(events);
      if (!seenEpochs || now.account !== seenEpochs.account) { await checkNow?.(); if (closed) return []; stale = true; }
      if (stale || !seenEpochs || now.access !== seenEpochs.access || Date.now() - rolesAt >= t.access || events.some((e) => ACCESS_ACTIONS.test(e.action))) await refreshAccess();
      if (closed) return [];
      // Access (and the session) are now at least as new as `now` (read after it).
      seenEpochs = { access: Math.max(now.access, seenEpochs?.access ?? 0), account: Math.max(now.account, seenEpochs?.account ?? 0) };
      let where = null;
      const named = roles !== null && scope ? events.filter((e) => e.boardId && (visible(e) || !e.workspaceId)).map((e) => e.boardId) : [];
      if (named.length) {
        try { where = await scope.workspacesOf(named); } catch (error) {
          logger?.error?.(`[events] board access read failed; live stream closed: ${error?.name || "Error"}`);
          close("refresh"); return [];
        }
        if (closed) return [];
      }
      // The session's stored end (absolute or idle) has passed by this instance's clock: the session check decides BEFORE anything is
      // written (no query otherwise). Together with the expiry timer, nothing is written after the stored end (plan 56 §12.1).
      if (checkNow && req.sessionEndsAt instanceof Date && Date.now() >= req.sessionEndsAt.getTime()) { await checkNow(); if (closed) return []; }
      if (roles === null) return events.filter((e) => Boolean(e.workspaceId) || unattributed(e));
      return events.filter((e) => (e.workspaceId ? visible(e) && (!e.boardId || !where || boardVisible(e, where.get(e.boardId))) : unattributed(e) && attributed(e, where)));
    };
    // An entry written without a workspace (none known on this base; Connect's link entries may) that names an existing board:
    // judged by that board's current workspace, the HTTP rule. Anything else without a workspace: withheld (fail closed).
    const attributed = (e, where) => { const ws = e.boardId && where ? where.get(e.boardId) : null; return Boolean(ws) && sees(ws); };
    const deliverNow = async (events) => { for (const e of await authorize(events)) emit(e); };
    let buffered = []; // live deliveries held back while the replay is being sent (at most t.maxHeld; beyond: dropped + resync)
    let heldOverflow = false;
    const subscriber = {
      deliver: async (events) => {
        if (buffered) {
          if (heldOverflow) return;
          if (buffered.length + events.length > t.maxHeld) { buffered = []; heldOverflow = true; return; }
          buffered.push(...events); return;
        }
        await deliverNow(events);
      },
      close
    };

    req.on("close", () => close("client"));
    write(`retry: 3000\n\n`);
    // Expiry timer (live-auth-fix, session ends by itself): the session check runs AT the moment the session's absolute or idle
    // expiry is due (known from the sign-in check of this request, then from each session check), not up to 30 s later. No query
    // until then; if other requests extended the idle time meanwhile, the check simply schedules the new moment.
    const scheduleExpiry = () => {
      clearTimeout(expiryTimer); expiryTimer = null;
      const at = req.sessionEndsAt instanceof Date ? req.sessionEndsAt.getTime() : NaN;
      if (closed || !checkNow || !Number.isFinite(at) || t.expiryTimer === false) return; // expiryTimer false: tests of the delivery gate only
      expiryTimer = setTimeout(() => checkNow(), Math.min(Math.max(0, at - Date.now()) + 5, 2147483647)); expiryTimer.unref?.();
    };
    // "refresh": the person's account role or status changed — the stream ends without "session-ended" and the browser
    // reconnects, with the new permissions.
    // P4-0 (D-H6): a check that throws ends the stream too (fail closed), logging the error class only.
    if (sessionCheck) {
      checkNow = async () => {
        if (closed) return;
        let ok;
        try { ok = await sessionCheck(req); } catch (error) { logger?.error?.(`[events] session check failed; live stream closed: ${error?.name || "Error"}`); close("refresh"); return; }
        if (!ok) close("session"); else if (ok === "refresh") close("refresh"); else scheduleExpiry();
      };
    }
    // O5 End sessions and the account change feed (live-auth-fix): the session check now, then a fresh access copy; until that
    // copy is read, the next batch re-reads it first (stale). Registered before the replay, so a change during it counts too.
    recheck = async () => { if (closed) return; stale = true; await checkNow?.(); await refreshAccess(); };
    // The background epoch read saw a change (made on any instance): an account change re-checks the session now (the stream may
    // end at once); an access change makes the next batch re-read access first. Records what this stream has caught up with.
    connection.onEpochs = async (changed, next) => {
      if (closed) return;
      if (changed.account) { await recheck(); if (closed) return; seenEpochs = { access: seenEpochs?.access ?? 0, account: next.account }; }
      if (changed.access) stale = true;
    };
    connections.add(connection);
    scheduleExpiry();
    if (!checksByUser.has(userKey)) checksByUser.set(userKey, new Set());
    checksByUser.get(userKey).add(recheck);
    // Open-time check on the PRIMARY (plan 56 §12.3): the request's own session read (HTTP middleware) follows the connection's
    // default read preference; this one doesn't, so a session already signed out can't open a stream that then waits for the next
    // epoch change or the 30 s check. 2 small _id reads per stream opened; nothing per event.
    await checkNow?.();
    if (closed) return;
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
    if (heldOverflow) send("resync", { reason: "Too many changes arrived while catching up." });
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
// adminPolicy (JARC_ADMIN_POLICY): the claim is compared as the policy reads it (auth/admin-policy.js adminFlags), effective with
// effective, so an unlisted claim-holder under list mode is not refreshed in a loop.
function entraSessionCheck({ sessions, users, adminPolicy = null }) {
  return async (req) => {
    const session = await sessions.findBySecret(req.sessionSecret, PRIMARY);
    const now = new Date();
    if (!session || session.expiresAt <= now || session.idleExpiresAt <= now) return false;
    // live-auth-fix: when this session ends by itself (absolute or idle expiry, as stored now), for the stream's expiry timer.
    req.sessionEndsAt = new Date(Math.min(session.expiresAt.getTime(), session.idleExpiresAt.getTime()));
    const user = await users.findById(session.userId, PRIMARY);
    if (!user || user.status !== "active") return false;
    if (req.actor && typeof req.actor.hasAdminAppRole === "boolean" && adminFlags(adminPolicy, { session }).hasAdminAppRole !== req.actor.hasAdminAppRole) return "refresh";
    if (!req.actor?.account) return true;
    const account = accountOf(user);
    if (!account.legacy && account.status === "blocked") return false;
    const was = req.actor.account;
    return account.version !== was.version || account.legacy !== was.legacy || account.status !== was.status || account.role !== was.role ? "refresh" : true;
  };
}

module.exports = { eventRoutes, entraSessionCheck, ACCESS_ACTIONS };
