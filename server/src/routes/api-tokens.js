// Managing API tokens from JARC itself (Developer → API Tokens). Mounted after the session check, so every route needs a signed-in
// session and every change needs the CSRF token (auth/session.js). Who may do what (services/api-token-service.js, 03-OFFBOARDING-
// DESIGN.md §9), checked in the service for every route:
//   eligible owner   (an active JARC user of this tenant, not blocked) list, revoke and see the activity of their OWN keys
//   mayCreateKeys    (an eligible owner who is an API administrator, or whose account was granted "May create API keys")
//                    also options, create and rotate (else 403 API_KEY_CREATION_NOT_PERMITTED)
//   mayAdministerKeys (JARC_API_ADMIN_OIDS) every owner's keys: list, revoke anyone's, all activity. Another person's key is
//                    404 for everyone else. The API Explorer stays for API administrators (403 API_ADMIN_REQUIRED).
//                    Every administrator power is asked only after the eligible-owner check: no administrator bypass.
// Reading boards in the app is unaffected.
//
//   GET    /me/api-tokens                { items, isKeyAdmin, canCreateKeys }: own keys, or every owner's for an administrator
//                                        (never the digest, the token or its sealed copy); items carry mine, scopes and access.
//                                        keysViewable: true is added only while JARC_API_TOKEN_REVEAL_KEY is set
//   GET    /me/api-tokens/options        { workspaces, limits, canCreateKeys, isKeyAdmin, writeAvailable, writeReason, write }: the
//                                        workspaces and boards this person could issue a key for (each board's canWrite while
//                                        write is available)
//   GET    /me/api-tokens/activity       the newest token audit entries (API Activity): own keys', or all for an administrator
//   POST   /me/api-tokens                { name, workspaceId?, boardIds, scopes: ["read"] | ["read", "records.write"], expiresAt }
//                                        → the token, this once (records.write: 403 WRITE_DISABLED / WRITE_NOT_PERMITTED)
//   POST   /me/api-tokens/:tokenId/rotate  { expiresAt?, graceHours? } → the replacement, this once (own keys only)
//   POST   /me/api-tokens/:tokenId/revoke  own keys; anyone's for an administrator
//   POST   /me/api-tokens/:tokenId/secret  the key itself, for its OWNER only (not administrators): { available: true, secret }
//                                        or { available: false, reason: "created_before_storage" | "not_configured" | "revoked" |
//                                        "unreadable" }, always 200 for one's own key. Another person's key: 404, or 403
//                                        API_KEY_OWNER_ONLY for an API administrator (who already lists it; that refusal is
//                                        audited). A POST, so it needs the Origin and CSRF token like every change here, and a
//                                        GET or HEAD of the path reaches nothing. Cache-Control: no-store, no ETag; 10 a minute
//                                        per person; every view is audited (token.secret_viewed). The body is not read.
//   GET    /me/api-explorer/boards/:boardId?columns=a,b  a board as GET /external/boards/:boardId returns it, and example records (and,
//                                                 for exactly one column, that column's values), with the caller's own access
//                                                 &record=ID  also that record as GET /external/records/:id returns it (it must be on this board)
const express = require("express");
const { allowOnly, parseId } = require("../validation/common");
const { sendError } = require("../middleware/errors");
const { searchLimiter } = require("./search");
const { authzFor, restrictedFor } = require("../services/relation-guard");
const { columnsOf, groupsOf, boardSummary, cellToExternal, parseColumns, projectionFor, recordToExternal, QUERY_TIME_MS } = require("./external-api");

const EXAMPLE_RECORDS = 3;

function apiTokenRoutes({ tokens, access, repos, limiter = searchLimiter({ perWindow: 20, windowMs: 60 * 60 * 1000 }), explorerLimiter = searchLimiter({ perWindow: 60, windowMs: 60 * 1000 }), viewLimiter = searchLimiter({ perWindow: 10, windowMs: 60 * 1000 }) }) {
  const router = express.Router();
  const send = (res, status, body) => res.status(status).set("Cache-Control", "no-store").json(body);
  const sendSecret = (res, body) => { res.status(200).set({ "Cache-Control": "no-store", Pragma: "no-cache", "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(body)); };
  const noQuery = (req) => allowOnly(req.query, [], "the query");
  const tokenId = (req) => parseId(req.params.tokenId, "tokenId");
  const tooMany = (res) => sendError(res, 429, "RATE_LIMITED", "Too many new tokens in the last hour. Try again later.");

  // The administrators' check for the API Explorer (an eligible owner AND an API administrator), before any rate limit is counted
  // or anything else is read. Key routes check the person in the service (eligible owner / mayCreateKeys / mayAdministerKeys).
  router.use("/me/api-explorer", async (req, res, next) => { await tokens.requireKeyAdmin(req.actor); next(); });
  router.get("/me/api-tokens", async (req, res) => { noQuery(req); send(res, 200, await tokens.listResponse(req.actor)); });
  router.get("/me/api-tokens/options", async (req, res) => { noQuery(req); send(res, 200, await tokens.options(req.actor)); });
  router.get("/me/api-tokens/activity", async (req, res) => { noQuery(req); send(res, 200, await tokens.activity(req.actor)); });
  router.post("/me/api-tokens", async (req, res) => {
    noQuery(req);
    await tokens.requireCreator(req.actor); // before the rate limit is counted
    if (!limiter(req.actor.userId.toHexString())) return tooMany(res);
    send(res, 201, await tokens.create(req.actor, req.body));
  });
  router.post("/me/api-tokens/:tokenId/rotate", async (req, res) => {
    noQuery(req);
    const id = tokenId(req);
    await tokens.requireCreator(req.actor);
    if (!limiter(req.actor.userId.toHexString())) return tooMany(res);
    send(res, 201, await tokens.rotate(req.actor, id, req.body));
  });
  router.post("/me/api-tokens/:tokenId/revoke", async (req, res) => { noQuery(req); send(res, 200, await tokens.revoke(req.actor, tokenId(req))); });
  // The key itself, for its OWNER only (services/api-token-service.js viewSecret). The eligible-owner check comes before the
  // rate limit is counted. The answer is written without res.json, so no ETag (a hash of a body that holds a key) is ever made.
  // POST: the session check has already required the Origin and the CSRF token, and no GET or HEAD can cause an audit entry.
  router.post("/me/api-tokens/:tokenId/secret", async (req, res) => {
    noQuery(req);
    const id = tokenId(req);
    await tokens.requireOwner(req.actor);
    if (!viewLimiter(req.actor.userId.toHexString())) return sendError(res, 429, "RATE_LIMITED", "Too many requests. Wait a moment and try again.");
    return sendSecret(res, await tokens.viewSecret(req.actor, id));
  });

  // API Explorer (API administrators): a board's IDs and a small example, in the token API's format, under the caller's OWN
  // session and role.
  router.get("/me/api-explorer/boards/:boardId", async (req, res) => {
    await tokens.requireKeyAdmin(req.actor);
    const id = parseId(req.params.boardId, "boardId");
    const { board } = await access.board(req.actor, id, "VIEWER");
    allowOnly(req.query, ["columns", "record"], "the query");
    const selected = parseColumns(req.query.columns, board) || board.columns;
    const recordId = req.query.record === undefined ? null : parseId(req.query.record, "record");
    if (!explorerLimiter(req.actor.userId.toHexString())) return sendError(res, 429, "RATE_LIMITED", "Too many requests. Wait a moment and try again.");
    const [page, recordCount, record] = await Promise.all([
      repos.records.listForExternalApi(board._id, { limit: EXAMPLE_RECORDS, byUpdated: false, updatedSince: null, after: null, filter: { archived: false }, projection: projectionFor(selected), maxTimeMS: QUERY_TIME_MS }),
      repos.records.countActive(board._id),
      recordId ? repos.records.findById(recordId) : null
    ]);
    if (recordId && (!record || !record.boardId.equals(board._id))) return sendError(res, 404, "NOT_FOUND", "This record isn't on this board, or doesn't exist.");
    // S0-B row 9: Connect cells whose linked board the API administrator can't open (their own session) are null + restricted,
    // in all three shapes. Only Connect keys, exactly as the token API names them (a Mirror is always null there, never listed).
    const restricted = new Set([...await restrictedFor(authzFor(req, access), board)].filter((key) => board.columns.find((c) => c.key === key)?.type === "connect"));
    const pagination = { limit: EXAMPLE_RECORDS, hasMore: page.hasMore };
    const single = selected.length === 1 && req.query.columns !== undefined ? selected[0] : null;
    send(res, 200, {
      board: { ...boardSummary(board, recordCount), columns: columnsOf(board), groups: groupsOf(board) }, columns: columnsOf(board),
      example: { items: page.items.map((r) => recordToExternal(r, board, selected, restricted)), pagination },
      ...(single ? { values: { items: page.items.map((r) => cellToExternal(r, single, board, restricted)), pagination } } : {}),
      ...(record ? { record: recordToExternal(record, board, board.columns, restricted) } : {})
    });
  });
  return router;
}

module.exports = { apiTokenRoutes };
