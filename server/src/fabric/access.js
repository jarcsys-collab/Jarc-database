// Who may read Fabric Data. Only the Microsoft Entra object IDs in FABRIC_DATA_READER_OIDS (config.fabricData), only within
// JARC's own tenant, and only with a JARC session. Nothing else grants it: not JARC.Admin, isSystemAdmin, workspace roles,
// ACCESS_POLICY=development_shared, JARC_BETA_OPEN_EDITING or account roles. Empty lists mean nobody (fails closed).
// Which datasets a reader reads is decided per dataset by its audience (datasets.js):
//   "readers"                every reader: sales and inventory (as before) and purchaseOrders. Purchase Orders' sensitive fields
//                            (vendor contacts, staff logins, vendor addresses) need FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS
//                            (purchaseOrdersSensitive), never FABRIC_DATA_COST_READER_OIDS or a ledger list. salesOrders too
//                            (every reader; it has no sensitive fields and no list of its own). receivingReport too: its
//                            sensitive field needs FABRIC_RECEIVING_REPORT_SENSITIVE_OIDS (receivingReportSensitive) only.
//                            issuance too: its sensitive fields need FABRIC_ISSUANCE_SENSITIVE_OIDS (issuanceSensitive) only.
//   "customerLedgerReaders"  only readers also in FABRIC_CUSTOMER_LEDGER_READER_OIDS (config.customerLedgerReaderObjectIds);
//                            unset or empty: nobody. Its sensitive fields need FABRIC_CUSTOMER_LEDGER_SENSITIVE_OIDS
//                            (customerLedgerSensitive), never FABRIC_DATA_COST_READER_OIDS.
// Every place that lists datasets for a session (/status, /features, the tabs, saved filters, System Health) uses the granted set
// from here, never DATASET_NAMES. A dataset a session isn't granted answers 404 when its audience isn't "readers" (router.js), so
// its existence isn't revealed. Fabric API tokens read the ledger only with the explicit fabric.customerLedger.read scope, issued
// to and re-checked against this same ledger reader list (api-token-service.js); existing tokens never gain it.
//   sensitive FABRIC_DATA_COST_READER_OIDS as well (name kept for compatibility): the sensitive financial and inventory fields
//             (landed cost, cost amounts, prices) and, in the invoice views, cost, profit and margin. `cost` is its alias.
//   apiAdmin FABRIC_API_ADMIN_OIDS as well: issues Fabric API tokens and lists, revokes and reads the activity of THEIR OWN tokens
//   apiOversight FABRIC_API_OVERSIGHT_OIDS as well (each must be an apiAdmin): sees, revokes and reads the activity of EVERY
//             Fabric token. Empty or unset: nobody (fails closed: adding people to FABRIC_API_ADMIN_OIDS never lets them manage
//             other people's tokens).
const { sendError, ApiError } = require("../middleware/errors");
const { DATASET_NAMES, DATASETS } = require("./datasets");

// identity: { tenantId, objectId } as verified at Microsoft sign-in (a session, or a token owner's stored user).
const listed = (identity, list = [], tenantId) => {
  const tid = typeof identity?.tenantId === "string" ? identity.tenantId.toLowerCase() : null;
  const oid = typeof identity?.objectId === "string" ? identity.objectId.toLowerCase() : null;
  return Boolean(tenantId && tid && oid && tid === String(tenantId).toLowerCase() && Array.isArray(list) && list.includes(oid));
};
// { read, sensitive, cost (= sensitive), apiAdmin, apiOversight } for a verified identity: for token owners, re-checked on every use (the
// user record's tenantId and entraObjectId).
function fabricIdentityAccess(identity, cfg, tenantId) {
  const read = listed(identity, cfg?.readerObjectIds, tenantId);
  const sensitive = read && listed(identity, cfg?.costReaderObjectIds, tenantId);
  const apiAdmin = read && listed(identity, cfg?.apiAdminObjectIds, tenantId);
  return { read, sensitive, cost: sensitive, apiAdmin, apiOversight: apiAdmin && listed(identity, cfg?.apiOversightObjectIds, tenantId) };
}
// Per audience: whether a reader (read already true) is in it. Unknown audiences: nobody.
const AUDIENCE_LISTS = Object.freeze({ readers: null, customerLedgerReaders: "customerLedgerReaderObjectIds" });
function inAudience(audience, identity, cfg, tenantId) {
  if (!Object.hasOwn(AUDIENCE_LISTS, audience)) return false;
  const list = AUDIENCE_LISTS[audience];
  return list === null ? true : listed(identity, cfg?.[list], tenantId);
}
// The dataset names a verified identity's JARC session may read (DATASET_NAMES order), and whether it sees the customer
// ledger's sensitive fields. Not readers: nothing.
// purchaseOrdersSensitive: the Purchase Orders dataset's own sensitive fields (FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS; unset or
// empty: nobody). Never implied by FABRIC_DATA_COST_READER_OIDS or by the customer ledger's lists.
function fabricSessionGrants(identity, cfg, tenantId) {
  const read = listed(identity, cfg?.readerObjectIds, tenantId);
  if (!read) return { datasets: [], customerLedgerSensitive: false, purchaseOrdersSensitive: false, receivingReportSensitive: false, issuanceSensitive: false };
  const datasets = DATASET_NAMES.filter((n) => inAudience(DATASETS[n].audience, identity, cfg, tenantId));
  const customerLedgerSensitive = datasets.includes("customerLedger") && listed(identity, cfg?.customerLedgerSensitiveObjectIds, tenantId);
  const purchaseOrdersSensitive = datasets.includes("purchaseOrders") && listed(identity, cfg?.purchaseOrdersSensitiveObjectIds, tenantId);
  // receivingReportSensitive: the Receiving Report's own sensitive field (FABRIC_RECEIVING_REPORT_SENSITIVE_OIDS; unset or empty:
  // nobody). Never implied by any other list.
  const receivingReportSensitive = datasets.includes("receivingReport") && listed(identity, cfg?.receivingReportSensitiveObjectIds, tenantId);
  // issuanceSensitive: Issuance's own sensitive fields (FABRIC_ISSUANCE_SENSITIVE_OIDS; unset or empty: nobody). Never implied
  // by any other list.
  const issuanceSensitive = datasets.includes("issuance") && listed(identity, cfg?.issuanceSensitiveObjectIds, tenantId);
  return { datasets, customerLedgerSensitive, purchaseOrdersSensitive, receivingReportSensitive, issuanceSensitive };
}
const identityOf = (actor) => (actor?.kind === "entra" ? { tenantId: actor.tenantId, objectId: actor.entraObjectId } : null);
const canReadFabric = (actor, cfg, tenantId) => fabricIdentityAccess(identityOf(actor), cfg, tenantId).read;
const canReadFabricSensitive = (actor, cfg, tenantId) => fabricIdentityAccess(identityOf(actor), cfg, tenantId).sensitive;
const canReadFabricCost = canReadFabricSensitive; // the earlier name
const canManageFabricApi = (actor, cfg, tenantId) => fabricIdentityAccess(identityOf(actor), cfg, tenantId).apiAdmin;
const canOverseeFabricApi = (actor, cfg, tenantId) => fabricIdentityAccess(identityOf(actor), cfg, tenantId).apiOversight;
const fabricDatasetsFor = (actor, cfg, tenantId) => fabricSessionGrants(identityOf(actor), cfg, tenantId).datasets;

// Session routes (/api/v1/fabric/*), after `identify`. A bearer token is never accepted here (tokens use /external/fabric).
function requireFabricDataRead({ config, tenantId }) {
  return (req, res, next) => {
    if (req.get("authorization") !== undefined) return sendError(res, 401, "UNAUTHENTICATED", "Sign in to JARC to use Fabric Data. API tokens are accepted only under /api/v1/external/fabric.");
    if (!req.actor) return sendError(res, 401, "UNAUTHENTICATED", "Sign in to JARC to use Fabric Data.");
    const access = fabricIdentityAccess(identityOf(req.actor), config, tenantId);
    if (!access.read) return sendError(res, 403, "FABRIC_DATA_FORBIDDEN", "You don't have access to Fabric Data. Ask a JARC administrator if you need it.");
    // Session readers read the datasets their audiences grant (sales and inventory: every reader). sensitive covers the
    // "readers" datasets; the customer ledger's sensitive fields have their own list (customerLedgerSensitive).
    const accessNow = () => {
      const a = fabricIdentityAccess(identityOf(req.actor), config, tenantId);
      if (!a.read) throw new ApiError(403, "FABRIC_DATA_FORBIDDEN", "You don't have access to Fabric Data.");
      const grants = fabricSessionGrants(identityOf(req.actor), config, tenantId);
      return Object.freeze({ datasets: new Set(grants.datasets), sensitive: a.sensitive, cost: a.sensitive, customerLedgerSensitive: grants.customerLedgerSensitive, purchaseOrdersSensitive: grants.purchaseOrdersSensitive, receivingReportSensitive: grants.receivingReportSensitive, issuanceSensitive: grants.issuanceSensitive, via: "session", actorId: String(req.actor.userId) });
    };
    req.fabricAccess = accessNow();
    // P12 exports (fabric/export.js): the reader and ledger lists checked again during a long response.
    req.fabricRecheck = async () => accessNow();
    return next();
  };
}

module.exports = { canReadFabric, canReadFabricSensitive, canReadFabricCost, canManageFabricApi, canOverseeFabricApi, fabricIdentityAccess, fabricSessionGrants, fabricDatasetsFor, requireFabricDataRead };
