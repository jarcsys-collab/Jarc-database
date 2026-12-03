// Authentication routes.
//
// PUBLIC
//   GET  /api/v1/auth/config          what the browser needs to start Microsoft sign-in (tenant, the SPA's client ID,
//                                     authority, scopes, redirect URI). Public identifiers only; no secrets exist.
//   POST /api/v1/auth/sign-in/start   (AUTH_MODE=entra) a single-use nonce for one sign-in attempt, bound to a short-
//                                     lived HttpOnly cookie in this browser.
//   POST /api/v1/auth/session         (AUTH_MODE=entra) { idToken } from Microsoft → verified (incl. the nonce) →
//                                     a new JARC session cookie. Nothing else from the browser is trusted.
// SIGNED IN
//   GET  /api/v1/auth/session         the signed-in user, admin flag, session expiry and the CSRF token
//   POST /api/v1/auth/sign-out        ends the session (CSRF-protected like every other change)
//   GET  /api/v1/me                   the user's display details, admin flag and workspace roles
// Signed-in responses also carry the access policy and whether the caller may create workspaces (display only; every
// request is still authorized by the server). The policy and beta flag are the ones IN EFFECT (ACCOUNT_MANAGEMENT=
// enforced switches both open-access settings off). With Account Management on (staged/enforced) they add
// `account` { status, role, legacy } and `accountManagement` { mode, enforced, overridden, canManage, canClaimSuperAdmin }.
const express = require("express");
const { allowOnly, requireBody } = require("../validation/common");
const { userToApi } = require("../api/serialize");
const { InvalidTokenError, AuthUnavailableError } = require("../auth/entra-token");
const { readCookie, cookieHeader, clearCookie, cookieOptionsOf, csrfTokenFor, originAllowed, randomSecret, adminFreshUntil, adminReauthMs, SESSION_COOKIE, SIGN_IN_COOKIE } = require("../auth/session");
const { sendError } = require("../middleware/errors");
const { accountOf, isActiveSuperAdmin } = require("../auth/accounts");
const { adminFlags, readinessVerified, READINESS_ACTION } = require("../auth/admin-policy");
const { sessionEnded } = require("../realtime/access-epoch");

const SIGN_IN_ATTEMPT_MS = 10 * 60 * 1000;
const SCOPES = Object.freeze(["openid", "profile", "email"]);
const permissionsOf = (access, actor, { canClaimSuperAdmin = false } = {}) => ({
  accessPolicy: access.policy, betaOpenEditing: Boolean(access.betaOpenEditing), canCreateWorkspaces: access.canManageWorkspaces(actor),
  ...(access.accountMode === "off" ? {} : {
    account: actor.account ? { status: actor.account.legacy ? "legacy" : actor.account.status, role: actor.account.role, legacy: actor.account.legacy } : null,
    accountManagement: { mode: access.accountMode, enforced: access.enforced, overridden: access.overridden, canManage: isActiveSuperAdmin(actor.account), canClaimSuperAdmin }
  })
});
// P4-0 (F2): adminFreshUntil, only for a session carrying the JARC.Admin claim: until when sensitive administrator writes accept
// it (auth/session.js sensitiveAdminRequest); after that they answer 403 REAUTH_REQUIRED until the person signs in again.
const freshness = (until) => (until instanceof Date ? { adminFreshUntil: until.toISOString() } : {});
// Only the configured administrator's own session runs the (few) eligibility queries.
async function claimable(accounts, actor, session) {
  if (!accounts?.tracking || !accounts.superAdmin || !session || String(session.objectId).toLowerCase() !== accounts.superAdmin.objectId || isActiveSuperAdmin(actor.account)) return false;
  return (await accounts.eligibility(actor, session)).eligible;
}

function authConfigRoutes({ mode, entra }) {
  const router = express.Router();
  router.get("/auth/config", (req, res) => {
    allowOnly(req.query, [], "the query");
    const body = mode === "entra"
      ? { mode, tenantId: entra.tenantId, clientId: entra.clientId, authority: `https://login.microsoftonline.com/${entra.tenantId}`, scopes: [...SCOPES], redirectUri: entra.redirectUri }
      : { mode: "dev" };
    res.set("Cache-Control", "no-store").json(body);
  });
  return router;
}

// Sign-in: nonce, then ID token → session. Mounted before session authentication (no session exists yet).
function signInRoutes({ entra, verify, repos, access, accounts = null, logger = console, adminPolicy = null, adminObserver = null }) {
  const router = express.Router();
  const sessionLifetimeMs = entra.sessionMaxHours * 60 * 60 * 1000;
  const idleMs = entra.sessionIdleMinutes * 60 * 1000;
  const cookies = cookieOptionsOf(entra); // SameSite=Strict, or partitioned for OneJarc's frame

  router.post("/auth/sign-in/start", async (req, res) => {
    allowOnly(req.query, [], "the query");
    if (!originAllowed(req, entra.appOrigin)) return sendError(res, 403, "CSRF_INVALID", "This request didn't come from JARC.");
    const attemptSecret = randomSecret(), nonce = randomSecret();
    await repos.sessions.createAttempt({ attemptSecret, nonce, now: new Date(), ttlMs: SIGN_IN_ATTEMPT_MS });
    res.append("Set-Cookie", cookieHeader(SIGN_IN_COOKIE, attemptSecret, SIGN_IN_ATTEMPT_MS / 1000, cookies));
    res.set("Cache-Control", "no-store").json({ nonce });
  });

  router.post("/auth/session", async (req, res) => {
    allowOnly(req.query, [], "the query");
    if (!originAllowed(req, entra.appOrigin)) return sendError(res, 403, "CSRF_INVALID", "This request didn't come from JARC.");
    const body = requireBody(req.body);
    allowOnly(body, ["idToken"], "the sign-in"); // e.g. a browser-supplied email or name is refused, not ignored
    const attemptSecret = readCookie(req, SIGN_IN_COOKIE);
    res.append("Set-Cookie", clearCookie(SIGN_IN_COOKIE, cookies));
    const nonce = attemptSecret ? await repos.sessions.consumeAttempt(attemptSecret, new Date()) : null;
    if (!nonce) return sendError(res, 401, "UNAUTHENTICATED", "This sign-in has expired or was already used. Start again.");
    let identity;
    try { identity = await verify(body.idToken, { nonce }); }
    catch (error) {
      if (error instanceof InvalidTokenError) return sendError(res, 401, "UNAUTHENTICATED", "The Microsoft sign-in couldn't be verified. Start again.");
      if (error instanceof AuthUnavailableError) return sendError(res, 503, "SERVICE_UNAVAILABLE", "Sign-in can't be checked right now. Try again in a moment.");
      throw error;
    }
    const tracking = access.accountMode !== "off";
    const now = new Date();
    const { user, created } = await repos.users.signInFromEntra(identity, now, { trackAccounts: tracking });
    if (user.status !== "active") return sendError(res, 403, "ACCOUNT_DISABLED", "Your JARC account is disabled. Contact a JARC administrator.");
    const account = tracking ? accountOf(user) : null;
    if (account && !account.legacy && account.status === "blocked") return sendError(res, 403, "ACCOUNT_DISABLED", "Your JARC account is blocked. Contact a JARC administrator.");
    // A new session every time (never reuse an earlier cookie's session).
    const previous = readCookie(req, SESSION_COOKIE);
    // live-auth-fix: its streams end. Signalled only when a session was actually deleted (an expired or stale cookie costs nothing).
    if (previous && (await repos.sessions.removeBySecret(previous))) await sessionEnded(repos, logger);
    const sessionSecret = randomSecret();
    const session = await repos.sessions.create({ sessionSecret, userId: user._id, tenantId: identity.tenantId, objectId: identity.objectId, isSystemAdmin: identity.isSystemAdmin, now, idleMs, maxMs: sessionLifetimeMs });
    await accounts?.onSignIn(user, created, now);
    // P4-0: when the JARC.Admin role was last seen (or no longer seen) at a sign-in, for the P3 JARC administrator guard. Evidence
    // only; nothing is granted from it. Never fatal: the session already exists, so a failed write is logged (its class only) and
    // the sign-in goes on (the P3 guard then relies on the earlier record and live sessions).
    try { await repos.users.recordAdminRole?.(user, identity.isSystemAdmin === true, now); }
    catch (error) { logger?.error?.(`[auth] couldn't record the JARC.Admin role seen at sign-in: ${error?.name || "Error"}`); }
    res.append("Set-Cookie", cookieHeader(SESSION_COOKIE, sessionSecret, sessionLifetimeMs / 1000, cookies));
    // The same rules the session check applies to every later request (auth/session.js).
    // JARC_ADMIN_POLICY observe: two counters, after the decision, never fatal and never changing it.
    try { adminObserver?.observe({ claim: identity.isSystemAdmin === true, tenantId: identity.tenantId, objectId: identity.objectId }); } catch { /* counters only */ }
    // JARC_ADMIN_POLICY observe / list: a FRESH sign-in that passes the would-be list policy is recorded as readiness evidence
    // (spec 52 §10; auth/admin-policy.js readinessVerified). After the decision, never fatal, never changing it.
    if (adminPolicy && readinessVerified(adminPolicy, { session, user, account, accountMode: access.enforced ? "enforced" : "off" })) {
      try { await repos.accountAudit?.append({ action: READINESS_ACTION, targetUserId: user._id, actorUserId: user._id, actorName: user.displayName || null, changes: [{ field: "adminPolicy", from: adminPolicy.mode, to: "list" }], at: now }); }
      catch (error) { logger?.error?.(`[auth] couldn't record the administrator readiness check: ${error?.name || "Error"}`); }
    }
    const flags = adminFlags(adminPolicy, { session, accountMode: access.enforced ? "enforced" : "off", account });
    const actor = { userId: user._id, kind: "entra", account, hasAdminAppRole: flags.hasAdminAppRole, isSystemAdmin: flags.isSystemAdmin };
    res.status(201).set("Cache-Control", "no-store").json({ user: userToApi(user), isSystemAdmin: actor.isSystemAdmin, ...permissionsOf(access, actor, { canClaimSuperAdmin: await claimable(accounts, actor, session) }), csrfToken: csrfTokenFor(sessionSecret), expiresAt: session.expiresAt.toISOString(), ...freshness(adminFreshUntil(session, adminReauthMs(entra))) });
  });
  return router;
}

// Mounted after session authentication.
// onSignedOut (optional): (userId) → re-check that person's live streams on THIS instance at once (app.js: the events router's
// recheckUser). It needs no counter, so this instance's streams of the session end even when the epoch increment fails.
function sessionRoutes({ repos, access, accounts = null, logger = console, onSignedOut = null, entra = null }) {
  const router = express.Router();
  router.get("/auth/session", async (req, res) => {
    allowOnly(req.query, [], "the query");
    const [user, session] = await Promise.all([repos.users.findById(req.actor.userId), repos.sessions.findBySecret(req.sessionSecret)]);
    res.set("Cache-Control", "no-store").json({ user: userToApi(user), isSystemAdmin: req.actor.isSystemAdmin, ...permissionsOf(access, req.actor, { canClaimSuperAdmin: await claimable(accounts, req.actor, session) }), csrfToken: csrfTokenFor(req.sessionSecret), expiresAt: session.expiresAt.toISOString(), idleExpiresAt: session.idleExpiresAt.toISOString(), ...freshness(req.adminFreshUntil) });
  });
  router.post("/auth/sign-out", async (req, res) => {
    allowOnly(req.query, [], "the query");
    await repos.sessions.remove(req.actor.sessionId);
    await sessionEnded(repos, logger); // live-auth-fix: live streams of this session (any tab, any instance) end now
    try { await onSignedOut?.(req.actor.userId); } catch (error) { logger?.error?.(`[auth] live streams not re-checked at sign-out: ${error?.name || "Error"}`); }
    res.append("Set-Cookie", clearCookie(SESSION_COOKIE, cookieOptionsOf(entra)));
    res.set("Cache-Control", "no-store").json({ signedOut: true });
  });
  return router;
}

function meRoutes({ repos, mode, access }) {
  const router = express.Router();
  router.get("/me", async (req, res) => {
    allowOnly(req.query, [], "the query");
    const user = await repos.users.findById(req.actor.userId);
    // A pending (enforced) account sees no workspace IDs; otherwise each role as it is in effect.
    const memberships = access.enforced && req.actor.account && !req.actor.account.legacy && req.actor.account.status !== "active" ? [] : await repos.memberships.listForUser(req.actor.userId);
    res.set("Cache-Control", "no-store").json({
      user: userToApi(user), authMode: mode, isSystemAdmin: Boolean(req.actor.isSystemAdmin), ...permissionsOf(access, req.actor),
      memberships: memberships.map((m) => ({ workspaceId: m.workspaceId.toHexString(), role: access.effective(req.actor, m.role) })).filter((m) => m.role)
    });
  });
  return router;
}

module.exports = { authConfigRoutes, signInRoutes, sessionRoutes, meRoutes, SCOPES };
