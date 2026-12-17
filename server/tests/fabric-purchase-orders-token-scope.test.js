// Fabric API tokens and Purchase Orders: the explicit scopes fabric.purchaseOrders.read and
// fabric.purchaseOrders.sensitive.read.
//   - no earlier scope maps to the dataset: a key issued before these scopes existed (fabric.sales.read, fabric.inventory.read,
//     fabric.sensitive.read, the ledger scopes) gets 403 INSUFFICIENT_SCOPE on /external/fabric/purchaseOrders/*, and everything
//     else about it is unchanged (its listing, its /status, its other datasets);
//   - fabric.purchaseOrders.read: any Fabric API administrator may issue it (every reader reads the dataset);
//   - fabric.purchaseOrders.sensitive.read: only together with it (400), issued only by an administrator on
//     FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS (403 FABRIC_PURCHASE_ORDERS_SENSITIVE_ACCESS_REQUIRED), and every request re-checks the
//     OWNER: off that list the sensitive fields disappear at once, the rest keeps working;
//   - fabric.sensitive.read and the ledger sensitive scope never unlock a Purchase Orders field, and the Purchase Orders
//     sensitive scope never unlocks a sales, inventory or ledger one;
//   - board tokens get 403 INSUFFICIENT_SCOPE on Purchase Orders, Purchase Orders tokens 403 INSUFFICIENT_SCOPE on boards.
// The token routers are composed in front of the app as app.js mounts them, with the REAL Fabric data router and service over
// tests/support/fabric-fake.js. The permission checks are injected from mutable lists (as app.js derives them from config).
// Synthetic data only (every sensitive field of the fixture carries the marker ZZSENS); never a real database.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const express = require("express");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient, entraEnv } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FabricFakeClient, row, inventoryRows, ledgerRows, purchaseOrderRows, DEFAULT_INDEXES, PO_INDEXES, ID_ONLY, PO_SENSITIVE_MARKER } = require("./support/fabric-fake");
const { COLLECTIONS } = require("../src/db/bootstrap");
const { sessionAuthentication } = require("../src/auth/session");
const { errorHandler } = require("../src/middleware/errors");
const { loadConfig } = require("../src/config");
const { createFabricData, fabricDataRouter, fabricLimiter } = require("../src/fabric");
const { DATASETS, PURCHASE_ORDER_FIELDS, permittedFields } = require("../src/fabric/datasets");
const { fabricApiTokenRoutes } = require("../src/routes/fabric-api-tokens");
const { externalFabricRoutes } = require("../src/routes/external-fabric");
const { FabricTokenService, ApiTokenService, FABRIC_SCOPES, FABRIC_DATASET_SCOPES } = require("../src/services/api-token-service");

const KEY = crypto.randomBytes(32);
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
const code = (res) => res.body?.error?.code;
const SALES = "fabric.sales.read", INVENTORY = "fabric.inventory.read", SENSITIVE = "fabric.sensitive.read";
const LEDGER = "fabric.customerLedger.read", LEDGER_SENSITIVE = "fabric.customerLedger.sensitive.read";
const PO = "fabric.purchaseOrders.read", PO_SENSITIVE = "fabric.purchaseOrders.sensitive.read";
// Every scope that existed before Purchase Orders.
const EARLIER_SCOPES = [SALES, INVENTORY, SENSITIVE, LEDGER, LEDGER_SENSITIVE];
const PO_FIELDS_SENSITIVE = DATASETS.purchaseOrders.sensitive;
const leaks = (value) => new RegExp(PO_SENSITIVE_MARKER, "i").test(typeof value === "string" ? value : JSON.stringify(value));

// ---- Pure service checks (no HTTP)
function serviceWith(permissions, owner) {
  const audits = [];
  const tokens = Object.assign(Object.create(ApiTokenService.prototype), { auditOnce: (doc, action, reason) => audits.push({ action, reason }) });
  const fabric = new FabricTokenService({ tokens, permissions: { isApiAdmin: () => true, isReader: () => true, isSensitiveReader: () => true, ...permissions } });
  if (owner) fabric.ownerAccess = async () => owner;
  return { fabric, audits };
}

describe("Scopes (service)", () => {
  test("the scope names and map; stored after every earlier scope, whatever the request order", () => {
    assert.equal(FABRIC_SCOPES.purchaseOrders, PO);
    assert.equal(FABRIC_SCOPES.purchaseOrdersSensitive, PO_SENSITIVE);
    assert.deepEqual(FABRIC_DATASET_SCOPES, { [SALES]: "sales", [INVENTORY]: "inventory", [LEDGER]: "customerLedger", [PO]: "purchaseOrders", "fabric.salesOrders.read": "salesOrders", "fabric.receivingReport.read": "receivingReport", "fabric.issuance.read": "issuance" });
    assert.equal(Object.entries(FABRIC_DATASET_SCOPES).filter(([, ds]) => ds === "purchaseOrders").length, 1, "exactly one scope reads the dataset");
    const { fabric } = serviceWith({});
    assert.deepEqual(fabric.parseScopes([PO_SENSITIVE, SENSITIVE, PO, LEDGER_SENSITIVE, INVENTORY, LEDGER, SALES]), [SALES, INVENTORY, SENSITIVE, LEDGER, LEDGER_SENSITIVE, PO, PO_SENSITIVE]);
    assert.deepEqual(fabric.parseScopes([PO_SENSITIVE, PO]), [PO, PO_SENSITIVE]);
    assert.deepEqual(fabric.parseScopes([PO]), [PO]);
    assert.deepEqual(fabric.parseScopes([PO, SALES, SENSITIVE]), [SALES, SENSITIVE, PO]);
    // The earlier combinations parse exactly as before.
    assert.deepEqual(fabric.parseScopes([LEDGER_SENSITIVE, SENSITIVE, LEDGER, INVENTORY, SALES]), [SALES, INVENTORY, SENSITIVE, LEDGER, LEDGER_SENSITIVE]);
    assert.deepEqual(fabric.parseScopes([INVENTORY, SENSITIVE]), [INVENTORY, SENSITIVE]);
  });

  test("invalid combinations are 400: the sensitive scope without Purchase Orders, another sensitive scope with only Purchase Orders, unknown or repeated names", () => {
    const { fabric } = serviceWith({});
    for (const scopes of [[PO_SENSITIVE], [SALES, PO_SENSITIVE], [LEDGER, PO_SENSITIVE], [PO, SENSITIVE], [PO, LEDGER_SENSITIVE], [PO, PO], ["fabric.purchase_orders.read"], ["fabric.purchaseorders.read"], ["fabric.purchaseOrders.write"], [PO, "fabric.purchaseOrders.sensitive"], ["fabric.purchaseOrders"]]) {
      assert.throws(() => fabric.parseScopes(scopes), (e) => e.status === 400 && e.code === "VALIDATION_ERROR", JSON.stringify(scopes));
    }
  });

  test("authorize(): every scope set x owner access; Purchase Orders only with its scope, its sensitive flag only with both scopes AND the owner's own permission; the three sensitive flags never cross", async () => {
    const scopes = [SALES, SENSITIVE, LEDGER, LEDGER_SENSITIVE, PO, PO_SENSITIVE];
    const owners = [];
    for (let m = 0; m < 8; m += 1) owners.push({ read: true, sensitive: Boolean(m & 1), customerLedger: Boolean(m & 2), customerLedgerSensitive: Boolean(m & 2), purchaseOrdersSensitive: Boolean(m & 4) });
    for (const owner of owners) {
      const { fabric } = serviceWith({}, owner);
      for (let mask = 1; mask < 1 << scopes.length; mask += 1) {
        const chosen = scopes.filter((_, i) => mask & (1 << i));
        const label = `${chosen.join(",")} owner=${JSON.stringify(owner)}`;
        const named = ["sales", "customerLedger", "purchaseOrders"].filter((ds) => chosen.includes(FABRIC_SCOPES[ds]));
        const granted = named.filter((ds) => ds !== "customerLedger" || owner.customerLedger);
        let out;
        try { out = await fabric.authorize({ _id: "t", publicId: "p", product: "fabric", ownerUserId: "u", scopes: chosen }); } catch (error) {
          if (named.length === 0) assert.equal(error.code, "INSUFFICIENT_SCOPE", label);
          else { assert.deepEqual(granted, [], label); assert.equal(error.code, "TOKEN_ACCESS_REVOKED", label); }
          continue;
        }
        assert.deepEqual([...out.datasets].sort(), [...granted].sort(), label);
        assert.equal(out.datasets.has("purchaseOrders"), chosen.includes(PO), label);
        assert.equal(out.purchaseOrdersSensitive, chosen.includes(PO) && chosen.includes(PO_SENSITIVE) && owner.purchaseOrdersSensitive, label);
        assert.equal(out.sensitive, chosen.includes(SENSITIVE) && owner.sensitive, label);
        assert.equal(out.customerLedgerSensitive, granted.includes("customerLedger") && chosen.includes(LEDGER_SENSITIVE) && owner.customerLedgerSensitive, label);
      }
    }
  });

  test("tokens with only earlier scopes never get Purchase Orders, even when the owner reads everything", async () => {
    const { fabric } = serviceWith({}, { read: true, sensitive: true, customerLedger: true, customerLedgerSensitive: true, purchaseOrdersSensitive: true });
    for (const scopes of [[SALES], [INVENTORY], [SALES, SENSITIVE], [SALES, INVENTORY, SENSITIVE], [LEDGER, LEDGER_SENSITIVE], EARLIER_SCOPES]) {
      const out = await fabric.authorize({ _id: "t", publicId: "p", product: "fabric", ownerUserId: "u", scopes });
      assert.equal(out.datasets.has("purchaseOrders"), false, scopes.join(","));
      assert.equal(out.purchaseOrdersSensitive, false, scopes.join(","));
    }
  });

  test("board tokens (any product but fabric) are refused whatever their scopes", async () => {
    const { fabric } = serviceWith({}, { read: true, sensitive: true, customerLedger: true, customerLedgerSensitive: true, purchaseOrdersSensitive: true });
    for (const doc of [{ scopes: ["read"] }, { scopes: [PO, PO_SENSITIVE] }, { product: "boards", scopes: [PO] }, { product: null, scopes: [PO] }]) {
      await assert.rejects(fabric.authorize({ _id: "t", publicId: "p", ownerUserId: "u", ...doc }), (e) => e.status === 403 && e.code === "INSUFFICIENT_SCOPE");
    }
  });

  test("who may issue: the dataset scope needs a reader; the sensitive scope fails closed without its injected check", async () => {
    const actor = { kind: "entra", tenantId: "t", entraObjectId: "o", userId: new ObjectId() };
    const { fabric } = serviceWith({});
    assert.deepEqual({ ...fabric.issuable(actor) }, { sensitive: true, customerLedger: false, customerLedgerSensitive: false, purchaseOrders: true, purchaseOrdersSensitive: false, salesOrders: true, receivingReport: true, receivingReportSensitive: false, issuance: true, issuanceSensitive: false });
    await assert.rejects(fabric.create(actor, { name: "x", scopes: [PO, PO_SENSITIVE], expiresAt: inDays(5) }), (e) => e.status === 403 && e.code === "FABRIC_PURCHASE_ORDERS_SENSITIVE_ACCESS_REQUIRED");
    fabric.tokens.ownerRecord = async () => ({ user: { tenantId: "t", entraObjectId: "o" } });
    const out = await fabric.authorize({ _id: "t", publicId: "p", product: "fabric", ownerUserId: "u", scopes: [SALES, PO, PO_SENSITIVE] });
    assert.deepEqual([...out.datasets], ["sales", "purchaseOrders"]);
    assert.equal(out.purchaseOrdersSensitive, false);
    // The other sensitive checks never stand in for it.
    const others = serviceWith({ isSensitiveReader: () => true, isCustomerLedgerReader: () => true, isCustomerLedgerSensitiveReader: () => true }).fabric;
    assert.equal(others.issuable(actor).purchaseOrdersSensitive, false);
    const own = serviceWith({ isSensitiveReader: () => false, isPurchaseOrdersSensitiveReader: () => true }).fabric;
    assert.deepEqual({ ...own.issuable(actor) }, { sensitive: false, customerLedger: false, customerLedgerSensitive: false, purchaseOrders: true, purchaseOrdersSensitive: true, salesOrders: true, receivingReport: true, receivingReportSensitive: false, issuance: true, issuanceSensitive: false });
    // Not a reader: neither scope (403 FABRIC_PURCHASE_ORDERS_ACCESS_REQUIRED).
    const notReader = serviceWith({ isReader: () => false, isSensitiveReader: () => false, isPurchaseOrdersSensitiveReader: () => true }).fabric;
    assert.deepEqual([notReader.issuable(actor).purchaseOrders, notReader.issuable(actor).purchaseOrdersSensitive], [false, false]);
    await assert.rejects(notReader.create(actor, { name: "x", scopes: [PO], expiresAt: inDays(5) }), (e) => e.status === 403 && e.code === "FABRIC_PURCHASE_ORDERS_ACCESS_REQUIRED");
    assert.throws(() => new FabricTokenService({ tokens: fabric.tokens, permissions: { isApiAdmin: () => true, isReader: () => true, isSensitiveReader: () => true, isPurchaseOrdersSensitiveReader: "yes" } }), /isPurchaseOrdersSensitiveReader must be a function/);
  });
});

// ---- Over HTTP, with the real Fabric data router and service
function permissionsFor(tenantId) {
  const lists = { readers: new Set(), sensitiveReaders: new Set(), admins: new Set(), oversight: new Set(), ledgerReaders: new Set(), ledgerSensitive: new Set(), poSensitive: new Set() };
  const ok = (identity, ...sets) => Boolean(identity?.kind === "entra" && identity.tenantId === tenantId && typeof identity.entraObjectId === "string" && sets.every((s) => s.has(identity.entraObjectId.toLowerCase())));
  return { lists, permissions: {
    isApiAdmin: (id) => ok(id, lists.readers, lists.admins), isApiOversight: (id) => ok(id, lists.readers, lists.admins, lists.oversight),
    isReader: (id) => ok(id, lists.readers), isSensitiveReader: (id) => ok(id, lists.readers, lists.sensitiveReaders),
    isCustomerLedgerReader: (id) => ok(id, lists.readers, lists.ledgerReaders), isCustomerLedgerSensitiveReader: (id) => ok(id, lists.readers, lists.ledgerReaders, lists.ledgerSensitive),
    isPurchaseOrdersSensitiveReader: (id) => ok(id, lists.readers, lists.poSensitive)
  } };
}

let app, issuer, people, stack, orders, indexedStack, manyOrders;
const grant = (list, ...persons) => { for (const p of persons) app.lists[list].add(p.oid.toLowerCase()); };
const revokeFrom = (list, ...persons) => { for (const p of persons) app.lists[list].delete(p.oid.toLowerCase()); };
const issue = (person, scopes, name = "Synthetic BI") => app.as(person, "POST", "/api/v1/fabric/api-tokens", { name, scopes, expiresAt: inDays(30) });
// INDEXED: the same token API over a second, indexed Purchase Orders collection (above the scan limit, so not small mode).
const EXTERNAL = "/api/v1/external", INDEXED = "/api/v1/external-indexed";
async function call(token, path, base = EXTERNAL) {
  const res = await fetch(`${app.url}${base}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* an NDJSON export: read it from text */ }
  return { status: res.status, body, text };
}
const PO_PATHS = () => ["/fabric/purchaseOrders/schema", "/fabric/purchaseOrders/records", `/fabric/purchaseOrders/records/${orders[0]._id.toHexString()}`, "/fabric/purchaseOrders/export"];
const fieldNames = (schema) => schema.body.fields.map((f) => f.name);

before(async () => {
  issuer = await createTokenIssuer();
  const started = await startEntraApp({ issuer, apiTokens: { key: KEY, issuePerHour: 1000, maxActive: 1000 } });
  const tokens = started.dataLayer.services.apiTokens;
  const { lists, permissions } = permissionsFor(started.entra.tenantId);
  orders = purchaseOrderRows(60);
  const config = loadConfig(entraEnv({ JARC_FEATURE_FABRIC_DATA: "true", FABRIC_MONGODB_URI: "mongodb://fabric.invalid", FABRIC_MONGODB_DB_NAME: "FabricTestDb" })).fabricData;
  const fabricClient = new FabricFakeClient({
    docs: [row({ Company: "TESTCO1", invoice_id: "1001", Line_No: 10000, invoice_date: new Date("2026-03-10T08:00:00Z") })], indexes: DEFAULT_INDEXES,
    inventory: { docs: inventoryRows(20), indexes: ID_ONLY }, custLedger: { docs: ledgerRows(30), indexes: ID_ONLY }, purchaseOrders: { docs: orders, indexes: ID_ONLY }
  });
  stack = createFabricData({ config, logger: { warn() {}, error() {} }, createClient: () => fabricClient });
  const identify = sessionAuthentication({ sessions: started.dataLayer.repos.sessions, users: started.dataLayer.repos.users, entra: started.entra, accountMode: "off" });
  const outer = express();
  outer.use("/api/v1/fabric/api-tokens", express.json(), identify, fabricApiTokenRoutes({ tokens, fabricPermissions: permissions, limiter: () => true }));
  outer.use("/api/v1/external/fabric", externalFabricRoutes({ tokens, fabricPermissions: permissions, fabricDataRouter: fabricDataRouter({ service: stack.service, limiter: fabricLimiter({ perWindow: 100000 }), invoiceViews: false }), rate: { perWindow: 100000, windowMs: 60 * 1000 } }));
  // The same tokens and permissions over an indexed collection of 300 lines (scan limit 100): pages, partitions and checkpoints.
  manyOrders = purchaseOrderRows(300);
  const indexedConfig = loadConfig(entraEnv({ JARC_FEATURE_FABRIC_DATA: "true", FABRIC_MONGODB_URI: "mongodb://fabric.invalid", FABRIC_MONGODB_DB_NAME: "FabricTestDb", FABRIC_UNINDEXED_SCAN_MAX: "100" })).fabricData;
  const indexedClient = new FabricFakeClient({ docs: [], indexes: DEFAULT_INDEXES, purchaseOrders: { docs: manyOrders, indexes: PO_INDEXES } });
  indexedStack = createFabricData({ config: indexedConfig, logger: { warn() {}, error() {} }, createClient: () => indexedClient });
  outer.use(`${INDEXED}/fabric`, externalFabricRoutes({ tokens, fabricPermissions: permissions, fabricDataRouter: fabricDataRouter({ service: indexedStack.service, limiter: fabricLimiter({ perWindow: 100000 }), invoiceViews: false }), rate: { perWindow: 100000, windowMs: 60 * 1000 } }));
  outer.use(started.app);
  outer.use(errorHandler(started.logger));
  const server = await new Promise((resolve) => { const s = outer.listen(0, "127.0.0.1", () => resolve(s)); });
  server.keepAliveTimeout = 30000;
  const url = `http://127.0.0.1:${server.address().port}`;
  const clients = new Map();
  const as = async (person, method, path, body) => {
    if (!clients.has(person.name)) { const c = new SessionClient(url, started.entra.appOrigin); assert.equal((await c.signIn(person)).status, 201); clients.set(person.name, c); }
    return clients.get(person.name).request(method, path, body);
  };
  app = { ...started, url, lists, tokens, as, fabricClient, close: async () => { await new Promise((resolve) => server.close(resolve)); await stack.close(); await indexedStack.close(); await started.close(); } };
  people = {
    // full: a Fabric API administrator on every list. plain: an administrator, a sales/inventory sensitive reader and a
    // ledger-sensitive reader, NOT on the Purchase Orders sensitive list. boards: a JARC API administrator only.
    full: issuer.person("Synthetic Full Admin"), plain: issuer.person("Synthetic Plain Admin"), boards: issuer.person("Synthetic Boards Admin", { admin: true })
  };
  grant("readers", people.full, people.plain);
  grant("admins", people.full, people.plain);
  grant("sensitiveReaders", people.full, people.plain);
  grant("ledgerReaders", people.full, people.plain);
  grant("ledgerSensitive", people.full, people.plain);
  grant("poSensitive", people.full);
  app.tokens.adminObjectIds = Object.freeze([people.boards.oid.toLowerCase()]);
});
after(async () => { await app.close(); });

describe("Issuing Purchase Orders tokens", () => {
  test("the list says what each administrator may issue", async () => {
    const issuable = async (p) => (await app.as(p, "GET", "/api/v1/fabric/api-tokens")).body.issuable;
    assert.deepEqual(await issuable(people.full), { sensitive: true, customerLedger: true, customerLedgerSensitive: true, purchaseOrders: true, purchaseOrdersSensitive: true, salesOrders: true, receivingReport: true, receivingReportSensitive: false, issuance: true, issuanceSensitive: false });
    assert.deepEqual(await issuable(people.plain), { sensitive: true, customerLedger: true, customerLedgerSensitive: true, purchaseOrders: true, purchaseOrdersSensitive: false, salesOrders: true, receivingReport: true, receivingReportSensitive: false, issuance: true, issuanceSensitive: false });
  });

  test("not on the Purchase Orders sensitive list: the dataset scope is fine, the sensitive scope is 403 and nothing is stored (no other permission stands in)", async () => {
    const before = await app.db.collection(COLLECTIONS.apiTokens).countDocuments({});
    for (const scopes of [[PO, PO_SENSITIVE], [SALES, SENSITIVE, LEDGER, LEDGER_SENSITIVE, PO, PO_SENSITIVE]]) {
      const res = await issue(people.plain, scopes);
      assert.deepEqual([res.status, code(res)], [403, "FABRIC_PURCHASE_ORDERS_SENSITIVE_ACCESS_REQUIRED"], scopes.join(","));
      assert.match(res.body.error.message, /Purchase Orders/);
    }
    assert.equal(await app.db.collection(COLLECTIONS.apiTokens).countDocuments({}), before);
    const ok = await issue(people.plain, [PO]);
    assert.equal(ok.status, 201, ok.text);
    assert.deepEqual(ok.body.token.scopes, [PO]);
    assert.deepEqual(ok.body.token.datasets, ["purchaseOrders"]);
    assert.equal(ok.body.token.sensitive, false);
    assert.equal(ok.body.token.customerLedgerSensitive, false);
    assert.equal("purchaseOrdersSensitive" in ok.body.token, false, "named only on a token that has the scope");
  });

  test("invalid combinations are 400 over HTTP too", async () => {
    for (const scopes of [[PO_SENSITIVE], [SALES, PO_SENSITIVE], [PO, SENSITIVE], [PO, LEDGER_SENSITIVE]]) {
      const res = await issue(people.full, scopes);
      assert.deepEqual([res.status, code(res)], [400, "VALIDATION_ERROR"], scopes.join(","));
    }
  });

  test("a full token: stored in the fixed order (Purchase Orders after every earlier scope); the listing shows it", async () => {
    const res = await issue(people.full, [PO_SENSITIVE, SENSITIVE, PO, LEDGER, SALES], "Synthetic Full");
    assert.equal(res.status, 201, res.text);
    const stored = await app.db.collection(COLLECTIONS.apiTokens).findOne({ _id: new ObjectId(res.body.token.id) });
    assert.deepEqual(stored.scopes, [SALES, SENSITIVE, LEDGER, PO, PO_SENSITIVE]);
    assert.equal(stored.product, "fabric");
    const listed = (await app.as(people.full, "GET", "/api/v1/fabric/api-tokens")).body.tokens.find((t) => t.id === res.body.token.id);
    assert.deepEqual(listed.scopes, [SALES, SENSITIVE, LEDGER, PO, PO_SENSITIVE]);
    assert.deepEqual(listed.datasets, ["sales", "customerLedger", "purchaseOrders"]);
    assert.equal(listed.sensitive, true);
    assert.equal(listed.purchaseOrdersSensitive, true);
    assert.equal(listed.status, "active");
  });
});

describe("Keys issued before Purchase Orders existed", () => {
  test("every earlier scope, owner on every list: 403 INSUFFICIENT_SCOPE on every Purchase Orders path, nothing read; everything else exactly as before", async () => {
    const made = (await issue(people.full, EARLIER_SCOPES, "Synthetic Earlier")).body;
    assert.deepEqual(Object.keys(made.token).includes("purchaseOrdersSensitive"), false, "its description is unchanged");
    assert.deepEqual(made.token.datasets, ["sales", "inventory", "customerLedger"]);
    const before = app.fabricClient.queries("FactPurchaseOrders").length;
    for (const p of PO_PATHS()) {
      const res = await call(made.secret, p);
      assert.deepEqual([res.status, code(res)], [403, "INSUFFICIENT_SCOPE"], p);
      assert.equal(leaks(res.text), false, p);
      for (const f of ["Buy_from_Vendor_Name", "Document_No", "VEND0"]) assert.equal(res.text.includes(f), false, `${p}: ${f}`);
    }
    assert.equal(app.fabricClient.queries("FactPurchaseOrders").length, before, "nothing was read for it");
    const status = await call(made.secret, "/fabric/status");
    assert.equal(status.status, 200);
    assert.deepEqual(status.body.access, { datasets: ["sales", "inventory", "customerLedger"], sensitive: true }, "the same shape and datasets as before");
    assert.deepEqual(Object.keys(status.body.datasets), ["sales", "inventory", "customerLedger"]);
    assert.equal(status.text.includes("purchaseOrders") || status.text.includes("Purchase Orders"), false);
    for (const ds of ["sales", "inventory", "customerLedger"]) assert.equal((await call(made.secret, `/fabric/${ds}/schema`)).status, 200, ds);
    assert.equal((await call(made.secret, "/fabric/sales/records")).status, 200);
    assert.ok(fieldNames(await call(made.secret, "/fabric/sales/schema")).includes("landed_cost"));
    assert.ok(fieldNames(await call(made.secret, "/fabric/customerLedger/schema")).includes("User_ID"));
    // A name that isn't a dataset is still 404: only the real dataset answers 403.
    assert.deepEqual([(await call(made.secret, "/fabric/nothingHere/schema")).status], [404]);
  });
});

describe("Using Purchase Orders tokens", () => {
  test("the dataset scope with fabric.sensitive.read and the ledger sensitive scope: rows, prices and amounts, no Purchase Orders sensitive field", async () => {
    const made = (await issue(people.full, [SALES, SENSITIVE, LEDGER, LEDGER_SENSITIVE, PO], "Synthetic PO + other sensitive")).body;
    const schema = await call(made.secret, "/fabric/purchaseOrders/schema");
    assert.equal(schema.status, 200, schema.text);
    assert.deepEqual(fieldNames(schema), permittedFields(DATASETS.purchaseOrders, false));
    assert.equal(schema.body.access.sensitive, false);
    for (const f of ["Direct_Unit_Cost", "Line_Amount", "Status", "Cancelled"]) assert.ok(fieldNames(schema).includes(f), f);
    for (const f of PO_FIELDS_SENSITIVE) {
      const asked = await call(made.secret, `/fabric/purchaseOrders/records?fields=Company,${f}`);
      assert.deepEqual([asked.status, code(asked)], [400, "VALIDATION_ERROR"], f);
    }
    const records = await call(made.secret, "/fabric/purchaseOrders/records?limit=200");
    assert.equal(records.status, 200, records.text);
    assert.equal(records.body.items.length, orders.length);
    assert.equal(leaks(records.text), false);
    const detail = await call(made.secret, `/fabric/purchaseOrders/records/${orders[0]._id.toHexString()}`);
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.body.record.key, { Company: orders[0].Company, Document_No: orders[0].Document_No, Line_No: orders[0].Line_No });
    assert.equal(leaks(detail.text), false);
    const exported = await call(made.secret, "/fabric/purchaseOrders/export");
    assert.equal(exported.status, 200);
    const lines = exported.text.trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.at(-1), { type: "end", complete: true, count: orders.length });
    assert.equal(leaks(exported.text), false);
    // Its other scopes work as before.
    assert.ok(fieldNames(await call(made.secret, "/fabric/sales/schema")).includes("landed_cost"));
    assert.ok(fieldNames(await call(made.secret, "/fabric/customerLedger/schema")).includes("User_ID"));
  });

  test("both Purchase Orders scopes without any other sensitive scope: its sensitive fields; no sales or inventory sensitive field", async () => {
    const made = (await issue(people.full, [SALES, INVENTORY, PO, PO_SENSITIVE], "Synthetic PO sensitive")).body;
    const schema = await call(made.secret, "/fabric/purchaseOrders/schema");
    assert.equal(schema.status, 200, schema.text);
    assert.deepEqual(fieldNames(schema), PURCHASE_ORDER_FIELDS);
    assert.deepEqual(schema.body.fields.filter((f) => f.sensitive).map((f) => f.name), PO_FIELDS_SENSITIVE);
    assert.equal(schema.body.access.sensitive, true);
    const rows = await call(made.secret, `/fabric/purchaseOrders/records?limit=3&fields=Company,${PO_FIELDS_SENSITIVE.join(",")}`);
    assert.equal(rows.status, 200, rows.text);
    for (const f of PO_FIELDS_SENSITIVE) assert.match(rows.body.items[0].values[f], new RegExp(`^${PO_SENSITIVE_MARKER}[-.]${f}[-.]\\d`, "i"), f);
    for (const f of ["Buy_from_Contact", "Purchaser_Code"]) for (const q of [`${f}=x`, `sort=${f}`]) assert.equal((await call(made.secret, `/fabric/purchaseOrders/records?${q}`)).status, 400, `${q}: never filterable or sortable`);
    for (const ds of ["sales", "inventory"]) {
      const s = await call(made.secret, `/fabric/${ds}/schema`);
      assert.equal(s.status, 200);
      assert.equal(s.body.fields.some((f) => f.sensitive), false, ds);
      assert.equal(s.body.access.sensitive, false, ds);
    }
    const status = await call(made.secret, "/fabric/status");
    assert.deepEqual(status.body.access.datasets, ["sales", "inventory", "purchaseOrders"]);
  });

  test("an indexed collection (not small mode): pages of 100, and a complete export of more than 100 rows over more than one partition, every row once; sensitive fields only with both scopes", async () => {
    const exportOf = async (secret, query = "") => {
      for (let i = 0; i < 50; i += 1) { const r = await call(secret, `/fabric/purchaseOrders/export${query}`, INDEXED); if (r.status !== 429) return { ...r, lines: r.status === 200 ? r.text.trim().split("\n").map((l) => JSON.parse(l)) : [] }; await new Promise((x) => setTimeout(x, 20)); }
      throw new Error("export slot never freed");
    };
    const recordsOf = (r) => r.lines.filter((l) => l.type === "record").map((l) => l.record);
    const ids = (docs) => docs.map((d) => d._id.toHexString()).sort();
    const made = (await issue(people.full, [PO], "Synthetic PO indexed")).body;
    const page = await call(made.secret, "/fabric/purchaseOrders/records?dateFrom=2026-01-01&dateTo=2026-03-31", INDEXED);
    assert.equal(page.status, 200, page.text);
    assert.deepEqual([page.body.mode, page.body.items.length, page.body.pagination.hasMore], ["indexed", 100, true], "the index is used, and one page is not everything");
    const all = await exportOf(made.secret);
    assert.equal(all.status, 200, all.text.slice(0, 200));
    assert.ok(manyOrders.length > 100);
    assert.deepEqual(all.lines.at(-1), { type: "end", complete: true, count: manyOrders.length });
    const got = recordsOf(all).map((x) => x.id);
    assert.equal(new Set(got).size, got.length, "no record twice");
    assert.deepEqual([...got].sort(), ids(manyOrders));
    const parts = all.lines.filter((l) => l.type === "partition" && !l.undated && l.count > 0);
    assert.ok(parts.length > 1, "more than one partition (the lines span more than 92 days)");
    assert.equal(parts.reduce((n, p) => n + p.count, 0), manyOrders.length);
    assert.ok(all.lines.some((l) => l.type === "checkpoint" && l.cursor), "a checkpoint inside a partition");
    assert.equal(leaks(all.text), false, "no sensitive value in records, checkpoints or cursors");
    const refused = await exportOf(made.secret, "?fields=Company,Buy_from_Contact");
    assert.deepEqual([refused.status, code(refused)], [400, "VALIDATION_ERROR"], "the dataset scope alone never exports a sensitive field");
    const both = (await issue(people.full, [PO, PO_SENSITIVE], "Synthetic PO indexed sensitive")).body;
    const allowed = await exportOf(both.secret, "?fields=Company,Document_No,Buy_from_Contact");
    assert.equal(allowed.status, 200, allowed.text.slice(0, 200));
    assert.deepEqual(allowed.lines.at(-1), { type: "end", complete: true, count: manyOrders.length });
    const byId = new Map(manyOrders.map((d) => [d._id.toHexString(), d]));
    for (const rec of recordsOf(allowed)) assert.equal(rec.values.Buy_from_Contact, byId.get(rec.id).Buy_from_Contact);
    // A key without the scope is refused here as everywhere.
    const earlier = (await issue(people.full, EARLIER_SCOPES, "Synthetic earlier indexed")).body;
    const none = await exportOf(earlier.secret);
    assert.deepEqual([none.status, code(none)], [403, "INSUFFICIENT_SCOPE"]);
  });

  test("a Purchase Orders-only token: its dataset works; every other dataset is 403 INSUFFICIENT_SCOPE", async () => {
    const made = (await issue(people.plain, [PO], "Synthetic PO only")).body;
    assert.equal((await call(made.secret, "/fabric/purchaseOrders/records")).status, 200);
    const status = await call(made.secret, "/fabric/status");
    assert.deepEqual(status.body.access, { datasets: ["purchaseOrders"], sensitive: false });
    assert.deepEqual(Object.keys(status.body.datasets), ["purchaseOrders"]);
    for (const p of ["/fabric/sales/records", "/fabric/inventory/schema"]) {
      const res = await call(made.secret, p);
      assert.deepEqual([res.status, code(res)], [403, "INSUFFICIENT_SCOPE"], p);
    }
    assert.equal((await call(made.secret, "/fabric/customerLedger/schema")).status, 404, "the ledger stays hidden from a key without its scope");
  });

  test("every request re-checks the owner: off the Purchase Orders sensitive list its sensitive fields disappear at once, the rest keeps working; back on, they return", async () => {
    const made = (await issue(people.full, [PO, PO_SENSITIVE], "Synthetic Sensitive recheck")).body;
    assert.deepEqual(fieldNames(await call(made.secret, "/fabric/purchaseOrders/schema")), PURCHASE_ORDER_FIELDS);
    revokeFrom("poSensitive", people.full);
    try {
      const schema = await call(made.secret, "/fabric/purchaseOrders/schema");
      assert.equal(schema.status, 200);
      assert.deepEqual(fieldNames(schema), permittedFields(DATASETS.purchaseOrders, false));
      assert.equal(schema.body.access.sensitive, false);
      const asked = await call(made.secret, "/fabric/purchaseOrders/records?fields=Company,Buy_from_Contact");
      assert.deepEqual([asked.status, code(asked)], [400, "VALIDATION_ERROR"]);
      const records = await call(made.secret, "/fabric/purchaseOrders/records?limit=200");
      assert.equal(records.status, 200);
      assert.equal(leaks(records.text), false);
      assert.equal(leaks((await call(made.secret, "/fabric/purchaseOrders/export")).text), false);
      const list = (await app.as(people.full, "GET", "/api/v1/fabric/api-tokens")).body;
      assert.equal(list.tokens.find((t) => t.id === made.token.id).status, "active", "the key still reads Purchase Orders");
      assert.equal(list.issuable.purchaseOrdersSensitive, false);
      const refused = await issue(people.full, [PO, PO_SENSITIVE]);
      assert.deepEqual([refused.status, code(refused)], [403, "FABRIC_PURCHASE_ORDERS_SENSITIVE_ACCESS_REQUIRED"]);
    } finally { grant("poSensitive", people.full); }
    assert.deepEqual(fieldNames(await call(made.secret, "/fabric/purchaseOrders/schema")), PURCHASE_ORDER_FIELDS, "back on the list: works again");
  });

  test("an owner who loses Fabric Data altogether: 403 TOKEN_ACCESS_REVOKED, as for every Fabric key", async () => {
    const made = (await issue(people.plain, [PO], "Synthetic Lost all")).body;
    revokeFrom("readers", people.plain);
    try {
      const res = await call(made.secret, "/fabric/purchaseOrders/records");
      assert.deepEqual([res.status, code(res)], [403, "TOKEN_ACCESS_REVOKED"]);
    } finally { grant("readers", people.plain); }
    assert.equal((await call(made.secret, "/fabric/purchaseOrders/records")).status, 200);
  });
});

describe("Board tokens and Purchase Orders", () => {
  test("a board token gets 403 INSUFFICIENT_SCOPE on every Purchase Orders path; a Purchase Orders token gets 403 INSUFFICIENT_SCOPE on the board API", async () => {
    const ws = (await app.as(people.boards, "POST", "/api/v1/workspaces", { name: "Synthetic" })).body.workspace;
    const board = (await app.as(people.boards, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Alpha", columns: [{ key: "serial", label: "Item", type: "text" }] })).body.board;
    const boardToken = await app.as(people.boards, "POST", "/api/v1/me/api-tokens", { name: "Board BI", workspaceId: ws.id, boardIds: [board.id], scopes: ["read"], expiresAt: inDays(30) });
    assert.equal(boardToken.status, 201, boardToken.text);
    for (const p of [...PO_PATHS(), "/fabric/status"]) {
      const res = await call(boardToken.body.secret, p);
      assert.deepEqual([res.status, code(res)], [403, "INSUFFICIENT_SCOPE"], p);
      assert.equal(leaks(res.text), false, p);
    }
    // A board token can't be issued with a Fabric scope at all.
    const sneaky = await app.as(people.boards, "POST", "/api/v1/me/api-tokens", { name: "Board BI 2", workspaceId: ws.id, boardIds: [board.id], scopes: ["read", PO], expiresAt: inDays(30) });
    assert.equal(sneaky.status, 400, sneaky.text);
    const poToken = (await issue(people.full, [PO, PO_SENSITIVE], "Synthetic PO on boards")).body;
    for (const p of ["/me", "/workspaces", `/boards/${board.id}`, `/boards/${board.id}/records`]) {
      const res = await call(poToken.secret, p);
      assert.deepEqual([res.status, code(res)], [403, "INSUFFICIENT_SCOPE"], p);
    }
  });
});

// ---- The browser panel (site/assets/FabricApiPanel.js) in a vm: no DOM, no network
describe("Frontend: the Purchase Orders checkboxes in Create key", () => {
  const fs = require("fs"), path = require("path"), vm = require("vm");
  const ASSETS = path.resolve(__dirname, "..", "..", "site", "assets");
  function load() {
    const root = { innerHTML: "", dataset: {} };
    const document = { documentElement: { dataset: {}, style: { setProperty() {} } }, querySelectorAll: () => [], addEventListener() {}, body: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false } }, querySelector: (sel) => (sel === "#overlay-root" ? root : null) };
    const window = { location: { origin: "https://jarc.example.test", pathname: "/fabric/api", search: "" }, addEventListener() {}, dispatchEvent() {} };
    const context = vm.createContext({ window, document, navigator: {}, console, Intl, Date, URL, URLSearchParams, encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout, CSS: { escape: (v) => v } });
    for (const f of ["AppView.js", "FabricApiDocs.js", "FabricApiPanel.js"]) vm.runInContext(fs.readFileSync(path.join(ASSETS, f), "utf8"), context, { filename: f });
    return { root, get: (n) => vm.runInContext(n, context) };
  }
  function panelOf(env, { features = { read: true, apiAdmin: true, apiTokens: true, datasets: ["sales", "inventory", "purchaseOrders"] }, list = { tokens: [], scope: "own" } } = {}) {
    const calls = [];
    const answers = { "GET /fabric/api-tokens": list, "GET /fabric/api-tokens/activity": { items: [] }, "POST /fabric/api-tokens": { token: {}, secret: "x" } };
    const adapter = { async request(method, p, body) { calls.push([method, p, body]); return answers[`${method} ${p}`]; } };
    const AppView = env.get("AppView"), view = new AppView({ innerHTML: "" });
    view.overlay = (html) => { env.root.innerHTML = html; };
    const fabric = { c: { view }, adapter, features, datasetAllowed: (ds) => (Array.isArray(features.datasets) ? features.datasets.includes(ds) : ds !== "customerLedger"), redraw() {}, skeleton: () => "" };
    const panel = new (env.get("FabricApiPanel"))(fabric);
    panel.reveal = () => {};
    return { panel, calls };
  }
  const plain = (v) => JSON.parse(JSON.stringify(v));
  const form = (panel, checks, said = { text: "" }) => ({ elements: { name: { value: "BI" }, description: { value: "" }, expires: { value: panel.dateInput(30) }, ...Object.fromEntries(Object.entries(checks).map(([k, v]) => [k, { checked: v }])) }, querySelector: (q) => (q === ".apitok-error" ? { set textContent(t) { said.text = t; } } : null) });

  test("a server that doesn't say (an older one, or before the list loads): no Purchase Orders box, and no Purchase Orders scope is ever sent", async () => {
    const env = load();
    const early = panelOf(env);
    early.panel.showCreate();
    assert.doesNotMatch(env.root.innerHTML, /purchaseOrders|Purchase Orders/, "before the list answers: not offered, even though /features lists the dataset");
    const { panel, calls } = panelOf(env, { list: { tokens: [], scope: "own", issuable: { sensitive: true, customerLedger: false, customerLedgerSensitive: false } } });
    await panel.load();
    panel.showCreate();
    assert.doesNotMatch(env.root.innerHTML, /purchaseOrders|Purchase Orders/);
    await panel.submitCreate(form(panel, { "ds-sales": true, "ds-purchaseOrders": true, poSensitive: true }));
    assert.deepEqual(plain(calls.at(-1)[2].scopes), ["fabric.sales.read"]);
  });

  test("an administrator: the Purchase Orders box, NOT ticked by default; the sensitive box only for someone on its list; each scope is sent only when chosen", async () => {
    const env = load();
    const admin = panelOf(env, { list: { tokens: [], scope: "own", issuable: { sensitive: true, customerLedger: false, customerLedgerSensitive: false, purchaseOrders: true, purchaseOrdersSensitive: false } } });
    await admin.panel.load();
    admin.panel.showCreate();
    assert.match(env.root.innerHTML, /name="ds-purchaseOrders" value="purchaseOrders" >/, "offered, not checked");
    assert.match(env.root.innerHTML, /name="ds-sales" value="sales" checked/);
    assert.match(env.root.innerHTML, /name="ds-inventory" value="inventory" checked/);
    assert.match(env.root.innerHTML, /fabric\.purchaseOrders\.read/);
    assert.doesNotMatch(env.root.innerHTML, /name="poSensitive"|fabric\.purchaseOrders\.sensitive\.read/);
    // The form as it opens (the default ticks): no Purchase Orders scope.
    await admin.panel.submitCreate(form(admin.panel, { "ds-sales": true, "ds-inventory": true }));
    assert.deepEqual(plain(admin.calls.at(-1)[2].scopes), ["fabric.sales.read", "fabric.inventory.read"]);
    await admin.panel.submitCreate(form(admin.panel, { "ds-purchaseOrders": true, poSensitive: true }));
    assert.deepEqual(plain(admin.calls.at(-1)[2].scopes), ["fabric.purchaseOrders.read"], "the sensitive scope is not sent by someone who may not grant it");

    const full = panelOf(env, { list: { tokens: [], scope: "own", issuable: { sensitive: true, customerLedger: false, customerLedgerSensitive: false, purchaseOrders: true, purchaseOrdersSensitive: true } } });
    await full.panel.load();
    full.panel.showCreate();
    assert.match(env.root.innerHTML, /name="poSensitive" >/, "offered, not checked");
    assert.match(env.root.innerHTML, /fabric\.purchaseOrders\.sensitive\.read/);
    await full.panel.submitCreate(form(full.panel, { "ds-sales": true, sensitive: true, "ds-purchaseOrders": true, poSensitive: true }));
    assert.deepEqual(plain(full.calls.at(-1)[2].scopes), ["fabric.sales.read", "fabric.purchaseOrders.read", "fabric.sensitive.read", "fabric.purchaseOrders.sensitive.read"]);
    // Each sensitive box needs its own dataset (checked here before asking the server).
    const said = { text: "" }, before = full.calls.length;
    await full.panel.submitCreate(form(full.panel, { "ds-sales": true, poSensitive: true }, said));
    assert.match(said.text, /Purchase Orders sensitive fields need Purchase Orders/);
    await full.panel.submitCreate(form(full.panel, { "ds-purchaseOrders": true, sensitive: true }, said));
    assert.match(said.text, /Sensitive fields apply to Sales or Inventory/);
    assert.equal(full.calls.length, before);
  });

  test("listing: Purchase Orders badges (the sensitive one in the warning tone); connection details list its endpoints; the refusals are explained", () => {
    const env = load();
    const { panel } = panelOf(env);
    const badges = panel.scopeBadges(["fabric.purchaseOrders.sensitive.read", "fabric.purchaseOrders.read", "fabric.sales.read"]);
    assert.match(badges, /^<span class="account-badge ">Purchase Orders<\/span> <span class="account-badge ">Sales<\/span> <span class="account-badge is-warn fabric-sensitive">Purchase Orders sensitive fields<\/span>$/);
    const text = panel.connectionText({ name: "BI", scopes: ["fabric.purchaseOrders.read"] });
    assert.match(text, /Purchase Orders \(dataset ID: purchaseOrders, scope fabric\.purchaseOrders\.read\)/);
    assert.match(text, /\/api\/v1\/external\/fabric\/purchaseOrders\/export/);
    assert.match(text, /\/api\/v1\/external\/fabric\/purchaseOrders\/records/);
    assert.match(text, /Purchase Orders sensitive fields: not included/);
    assert.match(panel.connectionText({ name: "BI", scopes: ["fabric.purchaseOrders.read", "fabric.purchaseOrders.sensitive.read"] }), /Purchase Orders sensitive fields: included \(fabric\.purchaseOrders\.sensitive\.read\)/);
    // A key without the scope says nothing about the dataset: its details are as before.
    assert.doesNotMatch(panel.connectionText({ name: "BI", scopes: ["fabric.sales.read", "fabric.sensitive.read"] }), /Purchase Orders|purchaseOrders/);
    const Panel = env.get("FabricApiPanel");
    assert.match(Panel.CODES.FABRIC_PURCHASE_ORDERS_SENSITIVE_ACCESS_REQUIRED, /Purchase Orders sensitive fields/);
    assert.match(Panel.CODES.FABRIC_PURCHASE_ORDERS_ACCESS_REQUIRED, /Purchase Orders/);
    assert.deepEqual(plain(Panel.DEFAULT_DATASETS), ["sales", "inventory"]);
  });
});
