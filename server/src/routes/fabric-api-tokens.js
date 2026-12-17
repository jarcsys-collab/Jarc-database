// Managing Fabric Data API tokens from JARC (Fabric Data → Fabric API). Mounted at /fabric/api-tokens after the session check
// (`identify`) and BEFORE the GET-only Fabric data router, so every route needs a signed-in session and every change needs the
// CSRF token (auth/session.js), exactly like the board token routes (routes/api-tokens.js). Every route is for the Fabric API
// administrators only (fabricPermissions.isApiAdmin): anyone else gets 403 FABRIC_API_ADMIN_REQUIRED before anything is read.
// Workspace roles, open access (development_shared), JARC.Admin and JARC_API_ADMIN_OIDS never grant it. An administrator manages
// only THEIR OWN tokens; only Fabric API oversight (fabricPermissions.isApiOversight, FABRIC_API_OVERSIGHT_OIDS) covers everyone's.
// Another person's token is 404 NOT_FOUND without oversight, exactly like an unknown ID.
//
//   GET    /fabric/api-tokens                   { tokens, scope: "own" | "all", issuable }: own tokens, or every owner's with
//                                               oversight (never the digest or the token; each token has mine: boolean).
//                                               issuable = { sensitive, customerLedger, customerLedgerSensitive, purchaseOrders,
//                                               purchaseOrdersSensitive, salesOrders, receivingReport, receivingReportSensitive, issuance, issuanceSensitive }: which optional
//                                               scopes this session may put on a new token now (POST enforces it again)
//   GET    /fabric/api-tokens/activity          { items, scope }: audit entries about own tokens, or every Fabric token with oversight
//   POST   /fabric/api-tokens                   { name, description?, scopes, expiresAt } → the token, and its secret this once
//   POST   /fabric/api-tokens/:tokenId/revoke   an own Fabric token, or anyone's with oversight
//   POST   /fabric/api-tokens/:tokenId/secret   the key itself, for its OWNER only (never through oversight), who must also be
//                                               an eligible JARC owner now: { available: true, secret } or { available: false,
//                                               reason } as for board keys. Another person's token: 404, or 403
//                                               API_KEY_OWNER_ONLY with oversight (audited). A POST (Origin and CSRF token as
//                                               every change; GET and HEAD of the path are a JSON 404). no-store, no ETag,
//                                               10 a minute per person, every view audited (token.secret_viewed).
//                                               GET / adds keysViewable: true only while JARC_API_TOKEN_REVEAL_KEY is set.
// Unknown paths and methods here answer a JSON 404, so nothing falls through to the data router.
const express = require("express");
const { allowOnly, parseId } = require("../validation/common");
const { sendError, apiNotFound } = require("../middleware/errors");
const { searchLimiter } = require("./search");
const { FabricTokenService } = require("../services/api-token-service");

function fabricApiTokenRoutes({ tokens, fabricPermissions, limiter = searchLimiter({ perWindow: 20, windowMs: 60 * 60 * 1000 }), viewLimiter = searchLimiter({ perWindow: 10, windowMs: 60 * 1000 }) }) {
  const fabric = new FabricTokenService({ tokens, permissions: fabricPermissions });
  const router = express.Router();
  const send = (res, status, body) => res.status(status).set("Cache-Control", "no-store").json(body);
  const noQuery = (req) => allowOnly(req.query, [], "the query");
  const tokenId = (req) => parseId(req.params.tokenId, "tokenId");

  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    // API tokens never work on session routes.
    if (req.get("authorization")) return sendError(res, 401, "UNAUTHENTICATED", "Sign in to JARC to manage Fabric API tokens.");
    if (!req.actor) return sendError(res, 401, "UNAUTHENTICATED", "Sign in to JARC to manage Fabric API tokens.");
    fabric.requireAdmin(req.actor);
    return next();
  });
  router.get("/", async (req, res) => { noQuery(req); send(res, 200, { tokens: await fabric.list(req.actor), scope: fabric.scopeOf(req.actor), issuable: fabric.issuable(req.actor), ...(fabric.keysViewable ? { keysViewable: true } : {}) }); });
  router.get("/activity", async (req, res) => { noQuery(req); send(res, 200, await fabric.activity(req.actor)); });
  router.post("/", async (req, res) => {
    noQuery(req);
    if (!limiter(req.actor.userId.toHexString())) return sendError(res, 429, "RATE_LIMITED", "Too many new tokens in the last hour. Try again later.");
    return send(res, 201, await fabric.create(req.actor, req.body));
  });
  router.post("/:tokenId/revoke", async (req, res) => { noQuery(req); send(res, 200, await fabric.revoke(req.actor, tokenId(req))); });
  // The key itself, for its OWNER only (FabricTokenService.viewSecret). Written without res.json, so no ETag is ever made of it.
  router.post("/:tokenId/secret", async (req, res) => {
    noQuery(req);
    const id = tokenId(req);
    if (!viewLimiter(req.actor.userId.toHexString())) return sendError(res, 429, "RATE_LIMITED", "Too many requests. Wait a moment and try again.");
    const body = await fabric.viewSecret(req.actor, id);
    res.status(200).set({ "Cache-Control": "no-store", Pragma: "no-cache", "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify(body));
  });
  router.use(apiNotFound);
  return router;
}

module.exports = { fabricApiTokenRoutes };
