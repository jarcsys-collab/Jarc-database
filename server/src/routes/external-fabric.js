// The read-only Fabric Data API for other systems, authenticated ONLY by a Fabric API token (product "fabric"):
//
//   Authorization: Bearer jarc_...
//   GET /external/fabric/status | /:dataset/schema | /:dataset/records | /:dataset/records/:id   (dataset: sales, inventory, customerLedger with
//                                                                                                 fabric.customerLedger.read, purchaseOrders
//                                                                                                 with fabric.purchaseOrders.read, or salesOrders
//                                                                                                 with fabric.salesOrders.read)
//
// Mounted on the `external` router BEFORE the board token API, so /external/fabric/* never reaches it, and ending in its own JSON
// 404. The paths and responses are the session Fabric routes' (the same injected fabricDataRouter); only the caller differs.
//
// Each request, reusing the board token API's pieces (routes/external-api.js): the method (GET/HEAD only), HTTPS in production,
// no token in the URL, the bearer token (tokens.verify: existence, secret, revocation, expiry; failed attempts limited per address),
// this token's request limit (X-RateLimit-* headers), then the Fabric authority (FabricTokenService.authorize: a Fabric token with
// at least one dataset scope, whose owner is still a Fabric reader right now), then recordUse. Board tokens get 403
// INSUFFICIENT_SCOPE here; the data router answers 403 INSUFFICIENT_SCOPE for a dataset that isn't in req.fabricAccess.datasets.
// Nothing here logs the token, the query string or any data.
const express = require("express");
const { apiNotFound } = require("../middleware/errors");
const { hex } = require("../api/serialize");
const { FabricTokenService } = require("../services/api-token-service");
const { readOnlyGuard, verifiedToken, withinTokenLimit, windowLimiter, FAILED_AUTH, bearerToken } = require("./external-api");

const FABRIC_RATE = Object.freeze({ perWindow: 60, windowMs: 60 * 1000 });

// tokens: the configured ApiTokenService. fabricPermissions: { isApiAdmin, isReader, isSensitiveReader } (isCostReader is accepted
// as the earlier name; see FabricTokenService). fabricDataRouter: the shared GET-only data router; it reads
// req.fabricAccess = { datasets: Set of "sales"/"inventory"/"customerLedger", sensitive, cost (= sensitive, for one release),
// customerLedgerSensitive, via: "token", tokenId }. sensitive covers the sales/inventory sensitive fields only (fabric.sensitive.read);
// customerLedgerSensitive the ledger's only (fabric.customerLedger.sensitive.read); neither ever implies the other.
// purchaseOrders (fabric.purchaseOrders.read) and purchaseOrdersSensitive (fabric.purchaseOrders.sensitive.read) likewise: a
// token without the purchase-orders scope gets 403 INSUFFICIENT_SCOPE there, and no other scope unlocks its sensitive fields.
// salesOrders only with fabric.salesOrders.read (fabric.sales.read reads the sales dataset only); it has no sensitive fields.
// receivingReport (fabric.receivingReport.read) and receivingReportSensitive (fabric.receivingReport.sensitive.read) as
// Purchase Orders: 403 INSUFFICIENT_SCOPE without its own scope, and no other scope unlocks its sensitive field.
// issuance (fabric.issuance.read) and issuanceSensitive (fabric.issuance.sensitive.read) in the same way.
// rate: { perWindow, windowMs } per token (FABRIC_API_RATE_PER_MINUTE). failures: optionally the board API's failed-attempt limiter.
function externalFabricRoutes({ tokens, fabricPermissions, fabricDataRouter, environment = "development", rate = FABRIC_RATE, failedAuth = FAILED_AUTH, failures = windowLimiter(failedAuth) }) {
  if (typeof fabricDataRouter !== "function") throw new Error("The Fabric token API needs the Fabric data router.");
  const fabric = new FabricTokenService({ tokens, permissions: fabricPermissions });
  const router = express.Router();
  const limiter = windowLimiter(rate);

  router.use(readOnlyGuard({ environment }));
  router.use(async (req, res, next) => {
    const doc = await verifiedToken(req, res, { tokens, failures });
    if (!doc) return undefined;
    if (!withinTokenLimit(res, { limiter, tokens, doc })) return undefined;
    const accessOf = ({ datasets, sensitive, customerLedgerSensitive, purchaseOrdersSensitive, receivingReportSensitive, issuanceSensitive }, d) => {
      const allowed = sensitive === true;
      return Object.freeze({ datasets, sensitive: allowed, cost: allowed, customerLedgerSensitive: customerLedgerSensitive === true && datasets.has("customerLedger"), purchaseOrdersSensitive: purchaseOrdersSensitive === true && datasets.has("purchaseOrders"), receivingReportSensitive: receivingReportSensitive === true && datasets.has("receivingReport"), issuanceSensitive: issuanceSensitive === true && datasets.has("issuance"), via: "token", tokenId: hex(d._id) });
    };
    req.fabricAccess = accessOf(await fabric.authorize(doc), doc);
    await tokens.recordUse(doc);
    // P12 exports (fabric/export.js): the same checks again during a long response (token still valid, the owner's Fabric and
    // ledger access now), without the rate limit or usage metadata. Throws 401/403 once access is gone.
    req.fabricRecheck = async () => { const again = await tokens.verify(bearerToken(req)); return accessOf(await fabric.authorize(again), again); };
    return next();
  });
  router.use(fabricDataRouter);
  router.use(apiNotFound);
  return router;
}

module.exports = { externalFabricRoutes, FABRIC_RATE };
