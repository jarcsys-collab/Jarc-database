// Column conversions (G4 engine): session API (Entra sign-in + CSRF, or the development actor). Never on the token API.
// Every route loads the board first and needs VIEWER on it (non-members: 404); controlling a conversion additionally needs
// the conversion right (services/conversion-service.js: fresh JARC.Admin or a real WORKSPACE_ADMIN membership row).
//
//   GET  /boards/:boardId/conversions                               recent conversions of the board + { enabled, ready, canControl }
//   GET  /boards/:boardId/conversions/:id                           progress (state, percent, counts; no values)
//   POST /boards/:boardId/columns/:key/conversions/preview          { type, multiple } → full-board counts, previewToken, apiImpact
//   POST /boards/:boardId/columns/:key/conversions                  { type, multiple, expectedVersion, previewToken, confirmApiImpact? } → 202
//   POST /boards/:boardId/conversions/:id/cancel                    (works with the switch off)
//   POST /boards/:boardId/conversions/:id/resume                    (convert jobs: switch on only)
//   POST /boards/:boardId/conversions/:id/undo/preview              counts of restorable / skipped (edited since) / blocking cells
//   POST /boards/:boardId/conversions/:id/undo                      { expectedVersion } → 202 (works with the switch off)
//   POST /boards/:boardId/conversions/:id/resolve-backups           fresh JARC administrators only
const express = require("express");
const { parseId, isSafeKey, fail, allowOnly } = require("../validation/common");
const { ApiError } = require("../middleware/errors");

const readOnly = () => new ApiError(403, "READ_ONLY_BOARD", "This board is synchronized from monday.com and is read-only in JARC.");

function conversionRoutes({ conversions, access }) {
  const router = express.Router();
  const send = (res, status, body) => res.status(status).set("Cache-Control", "no-store").json(body);
  const boardOf = async (req) => (await access.board(req.actor, parseId(req.params.boardId, "boardId"), "VIEWER")).board;
  const keyOf = (req, board) => {
    if (!isSafeKey(req.params.key)) fail("The column key is not valid.");
    if (!board.columns.some((c) => c.key === req.params.key)) throw new ApiError(404, "NOT_FOUND", "This column doesn't exist on the board.");
    return req.params.key;
  };
  const writable = (board) => { if (board?.source?.readOnly) throw readOnly(); };
  const noQuery = (req) => allowOnly(req.query, [], "the query");
  // The actor with P4-0's admin-claim freshness (auth/session.js sets req.adminFreshUntil for Entra sessions).
  const who = (req) => (req.adminFreshUntil !== undefined ? Object.freeze({ ...req.actor, adminFreshUntil: req.adminFreshUntil }) : req.actor);

  router.get("/boards/:boardId/conversions", async (req, res) => { noQuery(req); send(res, 200, await conversions.list(who(req), await boardOf(req))); });
  router.get("/boards/:boardId/conversions/:id", async (req, res) => { noQuery(req); send(res, 200, { conversion: await conversions.status(await boardOf(req), req.params.id) }); });
  router.post("/boards/:boardId/columns/:key/conversions/preview", async (req, res) => {
    noQuery(req);
    const board = await boardOf(req); writable(board);
    send(res, 200, { preview: await conversions.preview(who(req), board, keyOf(req, board), req.body) });
  });
  router.post("/boards/:boardId/columns/:key/conversions", async (req, res) => {
    noQuery(req);
    const board = await boardOf(req); writable(board);
    send(res, 202, { conversion: await conversions.start(who(req), board, keyOf(req, board), req.body) });
  });
  router.post("/boards/:boardId/conversions/:id/cancel", async (req, res) => { noQuery(req); send(res, 200, { conversion: await conversions.cancel(who(req), await boardOf(req), req.params.id) }); });
  router.post("/boards/:boardId/conversions/:id/resume", async (req, res) => { noQuery(req); send(res, 200, { conversion: await conversions.resume(who(req), await boardOf(req), req.params.id) }); });
  router.post("/boards/:boardId/conversions/:id/undo/preview", async (req, res) => { noQuery(req); send(res, 200, { preview: await conversions.undoPreview(who(req), await boardOf(req), req.params.id) }); });
  router.post("/boards/:boardId/conversions/:id/undo", async (req, res) => { noQuery(req); send(res, 202, { conversion: await conversions.undo(who(req), await boardOf(req), req.params.id, req.body) }); });
  router.post("/boards/:boardId/conversions/:id/resolve-backups", async (req, res) => { noQuery(req); send(res, 200, { conversion: await conversions.resolveBackups(who(req), await boardOf(req), req.params.id) }); });
  return router;
}

module.exports = { conversionRoutes };
