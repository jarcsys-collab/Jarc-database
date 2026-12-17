// Fabric API tokens and Issuance: the explicit scopes fabric.issuance.read and fabric.issuance.sensitive.read.
//   - no earlier scope maps to the dataset: a key issued before these scopes existed (sales, inventory, the ledger, Purchase
//     Orders, Sales Orders, the Receiving Report and every sensitive scope) gets 403 INSUFFICIENT_SCOPE on
//     /external/fabric/issuance/*, and everything else about it is unchanged;
//   - fabric.issuance.read: any Fabric API administrator who reads Fabric Data may issue it; never ticked by default;
//   - fabric.issuance.sensitive.read: only together with it (400), issued only by an administrator on
//     FABRIC_ISSUANCE_SENSITIVE_OIDS (403 FABRIC_ISSUANCE_SENSITIVE_ACCESS_REQUIRED), and every request re-checks the OWNER:
//     off that list the three sensitive fields disappear at once, the rest keeps working;
//   - no inheritance in either direction: fabric.sensitive.read, the ledger, Purchase Orders and Receiving Report sensitive
//     scopes never unlock Issuance's fields, and its sensitive scope never unlocks a field of any other dataset;
//   - board tokens get 403 INSUFFICIENT_SCOPE on Issuance, its tokens 403 INSUFFICIENT_SCOPE on boards.
// The token routers are composed in front of the app as app.js mounts them, with the REAL Fabric data router and service over
// tests/support/fabric-fake.js. The permission checks are injected from mutable lists (as app.js derives them from config).
// Synthetic data only (the sensitive fields of the fixture carry the marker ZZISSSENS); never a real database.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const express = require("express");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient, entraEnv } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FabricFakeClient, row, inventoryRows, ledgerRows, purchaseOrderRows, receivingReportRows, issuanceRows, issuanceEmptyRows, DEFAULT_INDEXES, ISS_INDEXES, ID_ONLY, ISS_SENSITIVE_MARKER, RR_SENSITIVE_MARKER, PO_SENSITIVE_MARKER } = require("./support/fabric-fake");
const { COLLECTIONS } = require("../src/db/bootstrap");
const { sessionAuthentication } = require("../src/auth/session");
const { errorHandler } = require("../src/middleware/errors");
const { loadConfig } = require("../src/config");
const { createFabricData, fabricDataRouter, fabricLimiter } = require("../src/fabric");
const { DATASETS, ISSUANCE_FIELDS, permittedFields } = require("../src/fabric/datasets");
const { fabricApiTokenRoutes } = require("../src/routes/fabric-api-tokens");
const { externalFabricRoutes } = require("../src/routes/external-fabric");
const { FabricTokenService, ApiTokenService, FABRIC_SCOPES, FABRIC_DATASET_SCOPES } = require("../src/services/api-token-service");

const KEY = crypto.randomBytes(32);
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
const code = (res) => res.body?.error?.code;
const SALES = "fabric.sales.read", INVENTORY = "fabric.inventory.read", SENSITIVE = "fabric.sensitive.read";
const LEDGER = "fabric.customerLedger.read", LEDGER_SENSITIVE = "fabric.customerLedger.sensitive.read";
const PO = "fabric.purchaseOrders.read", PO_SENSITIVE = "fabric.purchaseOrders.sensitive.read", SO = "fabric.salesOrders.read";
const RR = "fabric.receivingReport.read", RR_SENSITIVE = "fabric.receivingReport.sensitive.read";
const ISS = "fabric.issuance.read", ISS_SENSITIVE = "fabric.issuance.sensitive.read";
// Every scope that existed before Issuance, in the stored order.
const EARLIER_SCOPES = [SALES, INVENTORY, SENSITIVE, LEDGER, LEDGER_SENSITIVE, PO, PO_SENSITIVE, SO, RR, RR_SENSITIVE];
const EARLIER_DATASETS = ["sales", "inventory", "customerLedger", "purchaseOrders", "salesOrders", "receivingReport"];
const FIELDS = ["REASON_FOR_ISSUANCE", "REMARKS", "Column22"];
const leaks = (value) => new RegExp(ISS_SENSITIVE_MARKER, "i").test(typeof value === "string" ? value : JSON.stringify(value));
const enc = encodeURIComponent;

// ---- Pure service checks (no HTTP)
function serviceWith(permissions, owner) {
  const audits = [];
  const tokens = Object.assign(Object.create(ApiTokenService.prototype), { auditOnce: (doc, action, reason) => audits.push({ action, reason }) });
  const fabric = new FabricTokenService({ tokens, permissions: { isApiAdmin: () => true, isReader: () => true, isSensitiveReader: () => true, ...permissions } });
  if (owner) fabric.ownerAccess = async () => owner;
  return { fabric, audits };
}

describe("Scopes (service)", () => {
  test("the scope names and map: exactly one scope reads the dataset; stored after every earlier scope, whatever the request order", () => {
    assert.equal(FABRIC_SCOPES.issuance, ISS);
    assert.equal(FABRIC_SCOPES.issuanceSensitive, ISS_SENSITIVE);
    assert.deepEqual(FABRIC_DATASET_SCOPES, { [SALES]: "sales", [INVENTORY]: "inventory", [LEDGER]: "customerLedger", [PO]: "purchaseOrders", [SO]: "salesOrders", [RR]: "receivingReport", [ISS]: "issuance" });
    assert.deepEqual(Object.entries(FABRIC_DATASET_SCOPES).filter(([, ds]) => ds === "issuance").map(([s]) => s), [ISS]);
    const { fabric } = serviceWith({});
    assert.deepEqual(fabric.parseScopes([ISS_SENSITIVE, ISS, RR_SENSITIVE, RR, SO, PO_SENSITIVE, SENSITIVE, PO, LEDGER_SENSITIVE, INVENTORY, LEDGER, SALES]), [...EARLIER_SCOPES, ISS, ISS_SENSITIVE]);
    assert.deepEqual(fabric.parseScopes([ISS_SENSITIVE, ISS]), [ISS, ISS_SENSITIVE]);
    assert.deepEqual(fabric.parseScopes([ISS]), [ISS]);
    assert.deepEqual(fabric.parseScopes([ISS, SALES, SENSITIVE]), [SALES, SENSITIVE, ISS]);
    // The earlier combinations parse exactly as before.
    assert.deepEqual(fabric.parseScopes([RR_SENSITIVE, RR, SO, PO_SENSITIVE, SENSITIVE, PO, LEDGER_SENSITIVE, INVENTORY, LEDGER, SALES]), EARLIER_SCOPES);
    assert.deepEqual(fabric.parseScopes([INVENTORY, SENSITIVE]), [INVENTORY, SENSITIVE]);
  });

  test("invalid combinations are 400: the sensitive scope without Issuance, another dataset's sensitive scope with only Issuance, unknown or repeated names", () => {
    const { fabric } = serviceWith({});
    for (const scopes of [[ISS_SENSITIVE], [SALES, ISS_SENSITIVE], [RR, ISS_SENSITIVE], [RR, RR_SENSITIVE, ISS_SENSITIVE], [PO, PO_SENSITIVE, ISS_SENSITIVE], [ISS, SENSITIVE], [ISS, LEDGER_SENSITIVE], [ISS, PO_SENSITIVE], [ISS, RR_SENSITIVE], [ISS, ISS], ["fabric.Issuance.read"], ["fabric.issuances.read"], ["fabric.issuance.write"], [ISS, "fabric.issuance.sensitive"], ["fabric.issuance"], ["fabric.FactIssuance.read"], [], null, "fabric.issuance.read"]) {
      assert.throws(() => fabric.parseScopes(scopes), (e) => e.status === 400 && e.code === "VALIDATION_ERROR", JSON.stringify(scopes));
    }
  });

  test("authorize(): every valid scope set x owner access; Issuance only with its own scope, its sensitive flag only with both scopes AND the owner's own permission; no sensitive flag ever crosses datasets", async () => {
    const scopes = [...EARLIER_SCOPES, ISS, ISS_SENSITIVE];
    const owners = [];
    for (let m = 0; m < 32; m += 1) owners.push({ read: true, sensitive: Boolean(m & 1), customerLedger: Boolean(m & 2), customerLedgerSensitive: Boolean(m & 2), purchaseOrdersSensitive: Boolean(m & 4), receivingReportSensitive: Boolean(m & 8), issuanceSensitive: Boolean(m & 16) });
    const parser = serviceWith({}).fabric;
    let checked = 0;
    for (let mask = 1; mask < 1 << scopes.length; mask += 1) {
      const chosen = scopes.filter((_, i) => mask & (1 << i));
      try { parser.parseScopes(chosen); } catch { continue; } // only sets a key can be issued with
      for (const owner of owners) {
        const { fabric } = serviceWith({}, owner);
        const label = `${chosen.join(",")} owner=${JSON.stringify(owner)}`;
        const named = Object.entries(FABRIC_DATASET_SCOPES).filter(([s]) => chosen.includes(s)).map(([, ds]) => ds);
        const granted = named.filter((ds) => ds !== "customerLedger" || owner.customerLedger);
        let out;
        try { out = await fabric.authorize({ _id: "t", publicId: "p", product: "fabric", ownerUserId: "u", scopes: chosen }); } catch (error) {
          assert.deepEqual(granted, [], label); assert.equal(error.code, "TOKEN_ACCESS_REVOKED", label);
          continue;
        }
        checked += 1;
        assert.deepEqual([...out.datasets].sort(), [...granted].sort(), label);
        assert.equal(out.datasets.has("issuance"), chosen.includes(ISS), label);
        assert.equal(out.issuanceSensitive, chosen.includes(ISS) && chosen.includes(ISS_SENSITIVE) && owner.issuanceSensitive, label);
        // The other flags depend only on their own scopes and permissions: the same answer with Issuance's permission
        // switched the other way.
        const flipped = await serviceWith({}, { ...owner, issuanceSensitive: !owner.issuanceSensitive }).fabric.authorize({ _id: "t", publicId: "p", product: "fabric", ownerUserId: "u", scopes: chosen });
        assert.deepEqual([out.sensitive, out.customerLedgerSensitive, out.purchaseOrdersSensitive, out.receivingReportSensitive], [flipped.sensitive, flipped.customerLedgerSensitive, flipped.purchaseOrdersSensitive, flipped.receivingReportSensitive], label);
        assert.equal(out.sensitive, chosen.includes(SENSITIVE) && owner.sensitive, label);
        assert.equal(out.purchaseOrdersSensitive, chosen.includes(PO) && chosen.includes(PO_SENSITIVE) && owner.purchaseOrdersSensitive, label);
        assert.equal(out.receivingReportSensitive, chosen.includes(RR) && chosen.includes(RR_SENSITIVE) && owner.receivingReportSensitive, label);
        assert.equal(out.customerLedgerSensitive, granted.includes("customerLedger") && chosen.includes(LEDGER_SENSITIVE) && owner.customerLedgerSensitive, label);
      }
    }
    assert.ok(checked > 1000, `${checked} combinations checked`);
  });

  test("keys with only earlier scopes never get Issuance or its sensitive flag, even when the owner is on every list", async () => {
    const { fabric } = serviceWith({}, { read: true, sensitive: true, customerLedger: true, customerLedgerSensitive: true, purchaseOrdersSensitive: true, receivingReportSensitive: true, issuanceSensitive: true });
    for (const scopes of [[SALES], [INVENTORY], [SALES, SENSITIVE], [PO, PO_SENSITIVE], [SO], [RR, RR_SENSITIVE], [LEDGER, LEDGER_SENSITIVE], EARLIER_SCOPES]) {
      const out = await fabric.authorize({ _id: "t", publicId: "p", product: "fabric", ownerUserId: "u", scopes });
      assert.equal(out.datasets.has("issuance"), false, scopes.join(","));
      assert.equal(out.issuanceSensitive, false, scopes.join(","));
    }
    // The dataset scope alone: the dataset, and no sensitive flag of any kind.
    const only = await fabric.authorize({ _id: "t", publicId: "p", product: "fabric", ownerUserId: "u", scopes: [ISS] });
    assert.deepEqual([...only.datasets], ["issuance"]);
    assert.deepEqual([only.sensitive, only.customerLedgerSensitive, only.purchaseOrdersSensitive, only.receivingReportSensitive, only.issuanceSensitive], [false, false, false, false, false]);
    // Both of its scopes: its own flag, and no other dataset's.
    const both = await fabric.authorize({ _id: "t", publicId: "p", product: "fabric", ownerUserId: "u", scopes: [SALES, PO, RR, ISS, ISS_SENSITIVE] });
    assert.deepEqual([both.sensitive, both.customerLedgerSensitive, both.purchaseOrdersSensitive, both.receivingReportSensitive, both.issuanceSensitive], [false, false, false, false, true]);
  });

  test("board tokens (any product but fabric) are refused whatever their scopes", async () => {
    const { fabric } = serviceWith({}, { read: true, sensitive: true, issuanceSensitive: true });
    for (const doc of [{ scopes: ["read"] }, { scopes: [ISS, ISS_SENSITIVE] }, { product: "boards", scopes: [ISS] }, { product: null, scopes: [ISS] }]) {
      await assert.rejects(fabric.authorize({ _id: "t", publicId: "p", ownerUserId: "u", ...doc }), (e) => e.status === 403 && e.code === "INSUFFICIENT_SCOPE");
    }
  });

  test("who may issue: the dataset scope needs a reader; the sensitive scope fails closed without its injected check, and no other check stands in", async () => {
    const actor = { kind: "entra", tenantId: "t", entraObjectId: "o", userId: new ObjectId() };
    const { fabric } = serviceWith({});
    assert.deepEqual([fabric.issuable(actor).issuance, fabric.issuable(actor).issuanceSensitive], [true, false]);
    await assert.rejects(fabric.create(actor, { name: "x", scopes: [ISS, ISS_SENSITIVE], expiresAt: inDays(5) }), (e) => e.status === 403 && e.code === "FABRIC_ISSUANCE_SENSITIVE_ACCESS_REQUIRED");
    fabric.tokens.ownerRecord = async () => ({ user: { tenantId: "t", entraObjectId: "o" } });
    const out = await fabric.authorize({ _id: "t", publicId: "p", product: "fabric", ownerUserId: "u", scopes: [SALES, ISS, ISS_SENSITIVE] });
    assert.deepEqual([...out.datasets], ["sales", "issuance"]);
    assert.equal(out.issuanceSensitive, false);
    // The other sensitive checks never stand in for it.
    const others = serviceWith({ isSensitiveReader: () => true, isCustomerLedgerReader: () => true, isCustomerLedgerSensitiveReader: () => true, isPurchaseOrdersSensitiveReader: () => true, isReceivingReportSensitiveReader: () => true }).fabric;
    assert.equal(others.issuable(actor).issuanceSensitive, false);
    // Its own check grants only its own flag.
    const own = serviceWith({ isSensitiveReader: () => false, isIssuanceSensitiveReader: () => true }).fabric;
    assert.deepEqual({ ...own.issuable(actor) }, { sensitive: false, customerLedger: false, customerLedgerSensitive: false, purchaseOrders: true, purchaseOrdersSensitive: false, salesOrders: true, receivingReport: true, receivingReportSensitive: false, issuance: true, issuanceSensitive: true });
    // Not a reader: neither scope.
    const notReader = serviceWith({ isReader: () => false, isSensitiveReader: () => false, isIssuanceSensitiveReader: () => true }).fabric;
    assert.deepEqual([notReader.issuable(actor).issuance, notReader.issuable(actor).issuanceSensitive], [false, false]);
    await assert.rejects(notReader.create(actor, { name: "x", scopes: [ISS], expiresAt: inDays(5) }), (e) => e.status === 403 && e.code === "FABRIC_ISSUANCE_ACCESS_REQUIRED");
    assert.throws(() => new FabricTokenService({ tokens: fabric.tokens, permissions: { isApiAdmin: () => true, isReader: () => true, isSensitiveReader: () => true, isIssuanceSensitiveReader: "yes" } }), /isIssuanceSensitiveReader must be a function/);
  });
});

// ---- Over HTTP, with the real Fabric data router and service
function permissionsFor(tenantId) {
  const lists = { readers: new Set(), sensitiveReaders: new Set(), admins: new Set(), oversight: new Set(), ledgerReaders: new Set(), ledgerSensitive: new Set(), poSensitive: new Set(), rrSensitive: new Set(), issSensitive: new Set() };
  const ok = (identity, ...sets) => Boolean(identity?.kind === "entra" && identity.tenantId === tenantId && typeof identity.entraObjectId === "string" && sets.every((s) => s.has(identity.entraObjectId.toLowerCase())));
  return { lists, permissions: {
    isApiAdmin: (id) => ok(id, lists.readers, lists.admins), isApiOversight: (id) => ok(id, lists.readers, lists.admins, lists.oversight),
    isReader: (id) => ok(id, lists.readers), isSensitiveReader: (id) => ok(id, lists.readers, lists.sensitiveReaders),
    isCustomerLedgerReader: (id) => ok(id, lists.readers, lists.ledgerReaders), isCustomerLedgerSensitiveReader: (id) => ok(id, lists.readers, lists.ledgerReaders, lists.ledgerSensitive),
    isPurchaseOrdersSensitiveReader: (id) => ok(id, lists.readers, lists.poSensitive),
    isReceivingReportSensitiveReader: (id) => ok(id, lists.readers, lists.rrSensitive),
    isIssuanceSensitiveReader: (id) => ok(id, lists.readers, lists.issSensitive)
  } };
}

let app, issuer, people, stack, docs, emptyDocs, indexedStack, manyDocs, manyEmpty;
const grant = (list, ...persons) => { for (const p of persons) app.lists[list].add(p.oid.toLowerCase()); };
const revokeFrom = (list, ...persons) => { for (const p of persons) app.lists[list].delete(p.oid.toLowerCase()); };
const issue = (person, scopes, name = "Synthetic BI") => app.as(person, "POST", "/api/v1/fabric/api-tokens", { name, scopes, expiresAt: inDays(30) });
// INDEXED: the same token API over a second Issuance collection with its partial index (above the scan limit: not small mode).
const EXTERNAL = "/api/v1/external", INDEXED = "/api/v1/external-indexed";
async function call(token, path, base = EXTERNAL) {
  const res = await fetch(`${app.url}${base}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* an NDJSON export: read it from text */ }
  return { status: res.status, body, text };
}
const ISS_PATHS = () => ["/fabric/issuance/schema", "/fabric/issuance/records", `/fabric/issuance/records/${docs[0]._id.toHexString()}`, "/fabric/issuance/export"];
const fieldNames = (schema) => schema.body.fields.map((f) => f.name);
const READER_FIELDS = permittedFields(DATASETS.issuance, false);

before(async () => {
  issuer = await createTokenIssuer();
  const started = await startEntraApp({ issuer, apiTokens: { key: KEY, issuePerHour: 1000, maxActive: 1000 } });
  const tokens = started.dataLayer.services.apiTokens;
  const { lists, permissions } = permissionsFor(started.entra.tenantId);
  // 60 rows that carry values among 12 rows that carry nothing (never served).
  docs = issuanceRows(60);
  emptyDocs = issuanceEmptyRows(12);
  const config = loadConfig(entraEnv({ JARC_FEATURE_FABRIC_DATA: "true", FABRIC_MONGODB_URI: "mongodb://fabric.invalid", FABRIC_MONGODB_DB_NAME: "FabricTestDb" })).fabricData;
  const fabricClient = new FabricFakeClient({
    docs: [row({ Company: "TESTCO1", invoice_id: "1001", Line_No: 10000, invoice_date: new Date("2026-03-10T08:00:00Z") })], indexes: DEFAULT_INDEXES,
    inventory: { docs: inventoryRows(20), indexes: ID_ONLY }, custLedger: { docs: ledgerRows(30), indexes: ID_ONLY }, purchaseOrders: { docs: purchaseOrderRows(30), indexes: ID_ONLY },
    receivingReport: { docs: receivingReportRows(30), indexes: ID_ONLY },
    issuance: { docs: [...emptyDocs.slice(0, 6), ...docs, ...emptyDocs.slice(6)], indexes: ID_ONLY }
  });
  stack = createFabricData({ config, logger: { warn() {}, error() {} }, createClient: () => fabricClient });
  const identify = sessionAuthentication({ sessions: started.dataLayer.repos.sessions, users: started.dataLayer.repos.users, entra: started.entra, accountMode: "off" });
  const outer = express();
  outer.use("/api/v1/fabric/api-tokens", express.json(), identify, fabricApiTokenRoutes({ tokens, fabricPermissions: permissions, limiter: () => true }));
  outer.use("/api/v1/external/fabric", externalFabricRoutes({ tokens, fabricPermissions: permissions, fabricDataRouter: fabricDataRouter({ service: stack.service, limiter: fabricLimiter({ perWindow: 100000 }), invoiceViews: false }), rate: { perWindow: 100000, windowMs: 60 * 1000 } }));
  // The same tokens and permissions over an indexed collection (scan limit 100): 300 served rows among 40 empty ones.
  manyDocs = issuanceRows(300);
  manyEmpty = issuanceEmptyRows(40);
  const indexedConfig = loadConfig(entraEnv({ JARC_FEATURE_FABRIC_DATA: "true", FABRIC_MONGODB_URI: "mongodb://fabric.invalid", FABRIC_MONGODB_DB_NAME: "FabricTestDb", FABRIC_UNINDEXED_SCAN_MAX: "100" })).fabricData;
  const indexedClient = new FabricFakeClient({ docs: [], indexes: DEFAULT_INDEXES, issuance: { docs: [...manyEmpty.slice(0, 20), ...manyDocs, ...manyEmpty.slice(20)], indexes: ISS_INDEXES } });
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
  app = { ...started, url, lists, tokens, as, fabricClient, indexedClient, close: async () => { await new Promise((resolve) => server.close(resolve)); await stack.close(); await indexedStack.close(); await started.close(); } };
  people = {
    // full: a Fabric API administrator on every list. plain: an administrator on every list EXCEPT Issuance's sensitive one.
    // boards: a JARC API administrator only.
    full: issuer.person("Synthetic Full Admin"), plain: issuer.person("Synthetic Plain Admin"), boards: issuer.person("Synthetic Boards Admin", { admin: true })
  };
  grant("readers", people.full, people.plain);
  grant("admins", people.full, people.plain);
  grant("sensitiveReaders", people.full, people.plain);
  grant("ledgerReaders", people.full, people.plain);
  grant("ledgerSensitive", people.full, people.plain);
  grant("poSensitive", people.full, people.plain);
  grant("rrSensitive", people.full, people.plain);
  grant("issSensitive", people.full);
  app.tokens.adminObjectIds = Object.freeze([people.boards.oid.toLowerCase()]);
});
after(async () => { await app.close(); });

describe("Issuing Issuance tokens", () => {
  test("the list says what each administrator may issue", async () => {
    const issuable = async (p) => (await app.as(p, "GET", "/api/v1/fabric/api-tokens")).body.issuable;
    assert.deepEqual(await issuable(people.full), { sensitive: true, customerLedger: true, customerLedgerSensitive: true, purchaseOrders: true, purchaseOrdersSensitive: true, salesOrders: true, receivingReport: true, receivingReportSensitive: true, issuance: true, issuanceSensitive: true });
    assert.deepEqual(await issuable(people.plain), { sensitive: true, customerLedger: true, customerLedgerSensitive: true, purchaseOrders: true, purchaseOrdersSensitive: true, salesOrders: true, receivingReport: true, receivingReportSensitive: true, issuance: true, issuanceSensitive: false });
  });

  test("not on the Issuance sensitive list: the dataset scope is fine, the sensitive scope is 403 and nothing is stored (no other permission stands in)", async () => {
    const before = await app.db.collection(COLLECTIONS.apiTokens).countDocuments({});
    for (const scopes of [[ISS, ISS_SENSITIVE], [...EARLIER_SCOPES, ISS, ISS_SENSITIVE]]) {
      const res = await issue(people.plain, scopes);
      assert.deepEqual([res.status, code(res)], [403, "FABRIC_ISSUANCE_SENSITIVE_ACCESS_REQUIRED"], scopes.join(","));
      assert.match(res.body.error.message, /Issuance/);
    }
    assert.equal(await app.db.collection(COLLECTIONS.apiTokens).countDocuments({}), before);
    const ok = await issue(people.plain, [ISS]);
    assert.equal(ok.status, 201, ok.text);
    assert.deepEqual(ok.body.token.scopes, [ISS]);
    assert.deepEqual(ok.body.token.datasets, ["issuance"]);
    assert.equal(ok.body.token.sensitive, false);
    assert.equal(ok.body.token.customerLedgerSensitive, false);
    assert.equal("issuanceSensitive" in ok.body.token, false, "named only on a token that has the scope");
    assert.equal("receivingReportSensitive" in ok.body.token, false);
    assert.equal("purchaseOrdersSensitive" in ok.body.token, false);
  });

  test("invalid combinations are 400 over HTTP too, and nothing is stored", async () => {
    const before = await app.db.collection(COLLECTIONS.apiTokens).countDocuments({});
    for (const scopes of [[ISS_SENSITIVE], [SALES, ISS_SENSITIVE], [RR, RR_SENSITIVE, ISS_SENSITIVE], [ISS, SENSITIVE], [ISS, LEDGER_SENSITIVE], [ISS, PO_SENSITIVE], [ISS, RR_SENSITIVE], [ISS, ISS], ["fabric.Issuance.read"]]) {
      const res = await issue(people.full, scopes);
      assert.deepEqual([res.status, code(res)], [400, "VALIDATION_ERROR"], scopes.join(","));
    }
    assert.equal(await app.db.collection(COLLECTIONS.apiTokens).countDocuments({}), before);
  });

  test("a full token: stored in the fixed order (Issuance after every earlier scope); the listing shows it", async () => {
    const res = await issue(people.full, [ISS_SENSITIVE, SENSITIVE, ISS, RR, SO, PO, LEDGER, SALES], "Synthetic Full");
    assert.equal(res.status, 201, res.text);
    const stored = await app.db.collection(COLLECTIONS.apiTokens).findOne({ _id: new ObjectId(res.body.token.id) });
    assert.deepEqual(stored.scopes, [SALES, SENSITIVE, LEDGER, PO, SO, RR, ISS, ISS_SENSITIVE]);
    assert.equal(stored.product, "fabric");
    const listed = (await app.as(people.full, "GET", "/api/v1/fabric/api-tokens")).body.tokens.find((t) => t.id === res.body.token.id);
    assert.deepEqual(listed.scopes, [SALES, SENSITIVE, LEDGER, PO, SO, RR, ISS, ISS_SENSITIVE]);
    assert.deepEqual(listed.datasets, ["sales", "customerLedger", "purchaseOrders", "salesOrders", "receivingReport", "issuance"]);
    assert.equal(listed.issuanceSensitive, true);
    assert.equal("receivingReportSensitive" in listed, false, "another dataset's sensitive flag is not implied");
    assert.equal("purchaseOrdersSensitive" in listed, false);
    assert.equal(listed.status, "active");
  });
});

describe("Keys without the Issuance scope", () => {
  test("every earlier scope, owner on every list: 403 INSUFFICIENT_SCOPE on every Issuance path, nothing read; everything else exactly as before", async () => {
    const made = (await issue(people.full, EARLIER_SCOPES, "Synthetic Earlier")).body;
    assert.equal("issuanceSensitive" in made.token, false, "its description is unchanged");
    assert.deepEqual(made.token.datasets, EARLIER_DATASETS);
    const before = app.fabricClient.queries("FactIssuance").length;
    for (const p of ISS_PATHS()) {
      const res = await call(made.secret, p);
      assert.deepEqual([res.status, code(res)], [403, "INSUFFICIENT_SCOPE"], p);
      assert.equal(leaks(res.text), false, p);
      for (const f of ["ACCOUNT_NAME", "ITEM_DESCRIPTION", "Synthetic Account", "Synthetic Item"]) assert.equal(res.text.includes(f), false, `${p}: ${f}`);
    }
    assert.equal(app.fabricClient.queries("FactIssuance").length, before, "nothing was read for it");
    const status = await call(made.secret, "/fabric/status");
    assert.equal(status.status, 200);
    assert.deepEqual(status.body.access, { datasets: EARLIER_DATASETS, sensitive: true }, "the same shape and datasets as before");
    assert.deepEqual(Object.keys(status.body.datasets), EARLIER_DATASETS);
    assert.equal(/issuance/i.test(status.text), false);
    for (const ds of EARLIER_DATASETS) assert.equal((await call(made.secret, `/fabric/${ds}/schema`)).status, 200, ds);
    assert.ok(fieldNames(await call(made.secret, "/fabric/sales/schema")).includes("landed_cost"));
    assert.ok(fieldNames(await call(made.secret, "/fabric/receivingReport/schema")).includes("Assigned_User_ID"), "the Receiving Report's own sensitive field, under its own scope");
    // A name that isn't a dataset is still 404: only the real dataset answers 403.
    assert.deepEqual([(await call(made.secret, "/fabric/nothingHere/schema")).status], [404]);
    assert.deepEqual([(await call(made.secret, "/fabric/FactIssuance/schema")).status], [404], "the collection's name is not a dataset");
  });

  test("no single earlier scope and no pair of them reads it", async () => {
    const sets = [[SALES], [INVENTORY], [PO], [SO], [RR], [LEDGER], [SALES, SENSITIVE], [PO, PO_SENSITIVE], [RR, RR_SENSITIVE], [LEDGER, LEDGER_SENSITIVE], [SALES, INVENTORY], [PO, SO], [INVENTORY, SENSITIVE]];
    for (const scopes of sets) {
      const made = (await issue(people.full, scopes, `Synthetic ${scopes.length}`)).body;
      for (const p of ISS_PATHS()) {
        const res = await call(made.secret, p);
        assert.deepEqual([res.status, code(res)], [403, "INSUFFICIENT_SCOPE"], `${scopes.join(",")} ${p}`);
      }
    }
  });
});

describe("Using Issuance tokens", () => {
  test("the dataset scope with every other sensitive scope: the rows that carry a value, prices and the customer included, never Issuance's sensitive fields", async () => {
    const made = (await issue(people.full, [...EARLIER_SCOPES, ISS], "Synthetic ISS + other sensitive")).body;
    const schema = await call(made.secret, "/fabric/issuance/schema");
    assert.equal(schema.status, 200, schema.text);
    assert.deepEqual(fieldNames(schema), READER_FIELDS);
    assert.equal(READER_FIELDS.length, 20);
    assert.equal(schema.body.access.sensitive, false, "no other sensitive scope unlocks them");
    for (const f of ["ACCOUNT_NAME", "Customer_ID", "DISTRIBUTOR'S_PRICE", "COST_PER_TEST", "ISSUANCE_SLIP_#_/_AR_#"]) assert.ok(fieldNames(schema).includes(f), f);
    for (const FIELD of FIELDS) {
      for (const ask of [`fields=COMPANY,${FIELD}`, `${FIELD}=x`, `sort=${FIELD}`]) {
        const asked = await call(made.secret, `/fabric/issuance/records?${ask}`);
        const unknown = await call(made.secret, `/fabric/issuance/records?${ask.replace(FIELD, "No_Such_Field")}`);
        assert.deepEqual([asked.status, code(asked)], [400, "VALIDATION_ERROR"], ask);
        assert.equal(JSON.stringify(asked.body.error).split(FIELD).join("No_Such_Field"), JSON.stringify(unknown.body.error), `${ask}: the same answer as a name that doesn't exist`);
      }
    }
    const records = await call(made.secret, "/fabric/issuance/records?limit=200");
    assert.equal(records.status, 200, records.text);
    assert.equal(records.body.items.length, docs.length, "the rows that carry nothing are not in the dataset");
    assert.deepEqual(records.body.items.map((i) => i.id).sort(), docs.map((d) => d._id.toHexString()).sort());
    assert.equal(leaks(records.text), false);
    assert.ok(records.body.items.every((i) => /^Synthetic Account \d$/.test(i.values.ACCOUNT_NAME)), "the account name is an ordinary field");
    // The source's own names, URL-encoded.
    const awkward = await call(made.secret, `/fabric/issuance/records?limit=3&fields=${enc("ISSUANCE_SLIP_#_/_AR_#")},${enc("SERIAL/LOT")},${enc("DISTRIBUTOR'S_PRICE")}`);
    assert.equal(awkward.status, 200, awkward.text);
    assert.deepEqual(Object.keys(awkward.body.items[0].values), ["ISSUANCE_SLIP_#_/_AR_#", "SERIAL/LOT", "DISTRIBUTOR'S_PRICE"]);
    const detail = await call(made.secret, `/fabric/issuance/records/${docs[0]._id.toHexString()}`);
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.body.record.fields.map((f) => f.name), READER_FIELDS);
    assert.equal(leaks(detail.text), false);
    for (const gone of ["BC_DOCUMENT", "upstream_new_field", "never returned"]) assert.equal(detail.text.includes(gone), false, gone);
    const none = await call(made.secret, `/fabric/issuance/records/${emptyDocs[0]._id.toHexString()}`);
    assert.equal(none.status, 404, "a row that carries nothing can't be opened either");
    const exported = await call(made.secret, "/fabric/issuance/export");
    assert.equal(exported.status, 200);
    const lines = exported.text.trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.at(-1), { type: "end", complete: true, count: docs.length });
    assert.equal(leaks(exported.text), false);
    assert.equal(exported.text.includes("BC_DOCUMENT"), false);
    // Its other scopes work as before, their own sensitive fields included.
    assert.ok(fieldNames(await call(made.secret, "/fabric/sales/schema")).includes("landed_cost"));
    assert.ok(fieldNames(await call(made.secret, "/fabric/purchaseOrders/schema")).includes("Buy_from_Contact"));
    assert.ok(fieldNames(await call(made.secret, "/fabric/receivingReport/schema")).includes("Assigned_User_ID"));
  });

  test("both Issuance scopes without any other sensitive scope: its three sensitive fields; no sensitive field of any other dataset", async () => {
    const made = (await issue(people.full, [SALES, INVENTORY, PO, RR, ISS, ISS_SENSITIVE], "Synthetic ISS sensitive")).body;
    const schema = await call(made.secret, "/fabric/issuance/schema");
    assert.equal(schema.status, 200, schema.text);
    assert.deepEqual(fieldNames(schema), [...ISSUANCE_FIELDS]);
    assert.deepEqual(schema.body.fields.filter((f) => f.sensitive).map((f) => f.name), FIELDS);
    assert.equal(schema.body.access.sensitive, true);
    const rows = await call(made.secret, `/fabric/issuance/records?limit=3&fields=COMPANY,${FIELDS.join(",")}`);
    assert.equal(rows.status, 200, rows.text);
    assert.match(rows.body.items[0].values.REASON_FOR_ISSUANCE, new RegExp(`^${ISS_SENSITIVE_MARKER}-REASON-\\d$`));
    assert.match(rows.body.items[0].values.REMARKS, new RegExp(`^${ISS_SENSITIVE_MARKER}-REMARK-\\d$`));
    assert.ok("Column22" in rows.body.items[0].values);
    for (const FIELD of FIELDS) for (const q of [`${FIELD}=x`, `sort=${FIELD}`]) assert.equal((await call(made.secret, `/fabric/issuance/records?${q}`)).status, 400, `${q}: never filterable or sortable by a query parameter`);
    for (const ds of ["sales", "inventory", "purchaseOrders", "receivingReport"]) {
      const s = await call(made.secret, `/fabric/${ds}/schema`);
      assert.equal(s.status, 200);
      assert.equal(s.body.fields.some((f) => f.sensitive), false, ds);
      assert.equal(s.body.access.sensitive, false, ds);
    }
    assert.equal(new RegExp(PO_SENSITIVE_MARKER, "i").test((await call(made.secret, "/fabric/purchaseOrders/records?limit=200")).text), false);
    assert.equal(new RegExp(RR_SENSITIVE_MARKER, "i").test((await call(made.secret, "/fabric/receivingReport/records?limit=200")).text), false);
    const status = await call(made.secret, "/fabric/status");
    assert.deepEqual(status.body.access.datasets, ["sales", "inventory", "purchaseOrders", "receivingReport", "issuance"]);
  });

  test("an indexed collection (its partial index; not small mode): pages of 100, and a complete export of more than 100 rows over more than one partition, every served row once; the sensitive fields only with both scopes", async () => {
    const exportOf = async (secret, query = "") => {
      for (let i = 0; i < 50; i += 1) { const r = await call(secret, `/fabric/issuance/export${query}`, INDEXED); if (r.status !== 429) return { ...r, lines: r.status === 200 ? r.text.trim().split("\n").map((l) => JSON.parse(l)) : [] }; await new Promise((x) => setTimeout(x, 20)); }
      throw new Error("export slot never freed");
    };
    const recordsOf = (r) => r.lines.filter((l) => l.type === "record").map((l) => l.record);
    const ids = (list) => list.map((d) => d._id.toHexString()).sort();
    const made = (await issue(people.full, [ISS], "Synthetic ISS indexed")).body;
    const page = await call(made.secret, "/fabric/issuance/records?dateFrom=2026-01-01&dateTo=2026-03-31", INDEXED);
    assert.equal(page.status, 200, page.text);
    assert.deepEqual([page.body.mode, page.body.items.length, page.body.pagination.hasMore], ["indexed", 100, true], "the index is used, and one page is not everything");
    const all = await exportOf(made.secret);
    assert.equal(all.status, 200, all.text.slice(0, 200));
    assert.ok(manyDocs.length > 100);
    assert.deepEqual(all.lines.at(-1), { type: "end", complete: true, count: manyDocs.length });
    const got = recordsOf(all).map((x) => x.id);
    assert.equal(new Set(got).size, got.length, "no record twice");
    assert.deepEqual([...got].sort(), ids(manyDocs), "every row that carries a value, none of the empty ones");
    const parts = all.lines.filter((l) => l.type === "partition" && !l.undated && l.count > 0);
    assert.ok(parts.length > 1, "more than one partition (the rows span more than 92 days)");
    assert.equal(parts.reduce((n, p) => n + p.count, 0), manyDocs.length);
    assert.equal(leaks(all.text), false, "no sensitive value in records, checkpoints or cursors");
    const rule = JSON.stringify(DATASETS.issuance.baseFilter);
    const queries = app.indexedClient.queries("FactIssuance");
    assert.ok(queries.length > 0 && queries.every((q) => JSON.stringify(q.filter ?? null).includes(rule)), "every query carries the row rule");
    const refused = await exportOf(made.secret, `?fields=COMPANY,${FIELDS[0]}`);
    assert.deepEqual([refused.status, code(refused)], [400, "VALIDATION_ERROR"], "the dataset scope alone never exports a sensitive field");
    const both = (await issue(people.full, [ISS, ISS_SENSITIVE], "Synthetic ISS indexed sensitive")).body;
    const allowed = await exportOf(both.secret, `?fields=COMPANY,${FIELDS.join(",")}`);
    assert.equal(allowed.status, 200, allowed.text.slice(0, 200));
    assert.deepEqual(allowed.lines.at(-1), { type: "end", complete: true, count: manyDocs.length });
    const byId = new Map(manyDocs.map((d) => [d._id.toHexString(), d]));
    for (const rec of recordsOf(allowed)) for (const FIELD of FIELDS) assert.equal(rec.values[FIELD] ?? null, byId.get(rec.id)[FIELD] ?? null);
    const earlier = (await issue(people.full, EARLIER_SCOPES, "Synthetic earlier indexed")).body;
    const none = await exportOf(earlier.secret);
    assert.deepEqual([none.status, code(none)], [403, "INSUFFICIENT_SCOPE"]);
  });

  test("an Issuance-only token: its dataset works; every other dataset is 403 INSUFFICIENT_SCOPE", async () => {
    const made = (await issue(people.plain, [ISS], "Synthetic ISS only")).body;
    assert.equal((await call(made.secret, "/fabric/issuance/records")).status, 200);
    const status = await call(made.secret, "/fabric/status");
    assert.deepEqual(status.body.access, { datasets: ["issuance"], sensitive: false });
    assert.deepEqual(Object.keys(status.body.datasets), ["issuance"]);
    for (const p of ["/fabric/sales/records", "/fabric/inventory/schema", "/fabric/purchaseOrders/schema", "/fabric/salesOrders/records", "/fabric/receivingReport/schema"]) {
      const res = await call(made.secret, p);
      assert.deepEqual([res.status, code(res)], [403, "INSUFFICIENT_SCOPE"], p);
    }
    assert.equal((await call(made.secret, "/fabric/customerLedger/schema")).status, 404, "the ledger stays hidden from a key without its scope");
  });

  test("every request re-checks the owner: off the Issuance sensitive list its sensitive fields disappear at once, the rest keeps working; back on, they return", async () => {
    const made = (await issue(people.full, [ISS, ISS_SENSITIVE], "Synthetic Sensitive recheck")).body;
    assert.deepEqual(fieldNames(await call(made.secret, "/fabric/issuance/schema")), [...ISSUANCE_FIELDS]);
    revokeFrom("issSensitive", people.full);
    try {
      const schema = await call(made.secret, "/fabric/issuance/schema");
      assert.equal(schema.status, 200);
      assert.deepEqual(fieldNames(schema), READER_FIELDS);
      assert.equal(schema.body.access.sensitive, false);
      for (const FIELD of FIELDS) {
        const asked = await call(made.secret, `/fabric/issuance/records?fields=COMPANY,${FIELD}`);
        assert.deepEqual([asked.status, code(asked)], [400, "VALIDATION_ERROR"], FIELD);
      }
      const records = await call(made.secret, "/fabric/issuance/records?limit=200");
      assert.equal(records.status, 200);
      assert.equal(records.body.items.length, docs.length);
      assert.equal(leaks(records.text), false);
      assert.equal(leaks((await call(made.secret, "/fabric/issuance/export")).text), false);
      const list = (await app.as(people.full, "GET", "/api/v1/fabric/api-tokens")).body;
      assert.equal(list.tokens.find((t) => t.id === made.token.id).status, "active", "the key still reads Issuance");
      assert.equal(list.issuable.issuanceSensitive, false);
      assert.equal(list.issuable.receivingReportSensitive, true, "still on the Receiving Report list: that changes nothing here");
      const refused = await issue(people.full, [ISS, ISS_SENSITIVE]);
      assert.deepEqual([refused.status, code(refused)], [403, "FABRIC_ISSUANCE_SENSITIVE_ACCESS_REQUIRED"]);
    } finally { grant("issSensitive", people.full); }
    assert.deepEqual(fieldNames(await call(made.secret, "/fabric/issuance/schema")), [...ISSUANCE_FIELDS], "back on the list: works again");
  });

  test("an owner who loses Fabric Data altogether: 403 TOKEN_ACCESS_REVOKED, as for every Fabric key", async () => {
    const made = (await issue(people.plain, [ISS], "Synthetic Lost all")).body;
    revokeFrom("readers", people.plain);
    try {
      const res = await call(made.secret, "/fabric/issuance/records");
      assert.deepEqual([res.status, code(res)], [403, "TOKEN_ACCESS_REVOKED"]);
    } finally { grant("readers", people.plain); }
    assert.equal((await call(made.secret, "/fabric/issuance/records")).status, 200);
  });
});

describe("Board tokens and Issuance", () => {
  test("a board token gets 403 INSUFFICIENT_SCOPE on every Issuance path; an Issuance token gets 403 INSUFFICIENT_SCOPE on the board API", async () => {
    const ws = (await app.as(people.boards, "POST", "/api/v1/workspaces", { name: "Synthetic" })).body.workspace;
    const board = (await app.as(people.boards, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Alpha", columns: [{ key: "serial", label: "Item", type: "text" }] })).body.board;
    const boardToken = await app.as(people.boards, "POST", "/api/v1/me/api-tokens", { name: "Board BI", workspaceId: ws.id, boardIds: [board.id], scopes: ["read"], expiresAt: inDays(30) });
    assert.equal(boardToken.status, 201, boardToken.text);
    for (const p of [...ISS_PATHS(), "/fabric/status"]) {
      const res = await call(boardToken.body.secret, p);
      assert.deepEqual([res.status, code(res)], [403, "INSUFFICIENT_SCOPE"], p);
      assert.equal(leaks(res.text), false, p);
    }
    // A board token can't be issued with a Fabric scope at all.
    const sneaky = await app.as(people.boards, "POST", "/api/v1/me/api-tokens", { name: "Board BI 2", workspaceId: ws.id, boardIds: [board.id], scopes: ["read", ISS], expiresAt: inDays(30) });
    assert.equal(sneaky.status, 400, sneaky.text);
    const issToken = (await issue(people.full, [ISS, ISS_SENSITIVE], "Synthetic ISS on boards")).body;
    for (const p of ["/me", "/workspaces", `/boards/${board.id}`, `/boards/${board.id}/records`]) {
      const res = await call(issToken.secret, p);
      assert.deepEqual([res.status, code(res)], [403, "INSUFFICIENT_SCOPE"], p);
    }
  });
});

// ---- The browser panel (site/assets/FabricApiPanel.js) in a vm: no DOM, no network
describe("Frontend: the Issuance checkboxes in Create key", () => {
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
  function panelOf(env, { features = { read: true, apiAdmin: true, apiTokens: true, datasets: ["sales", "inventory", "receivingReport", "issuance"] }, list = { tokens: [], scope: "own" } } = {}) {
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
  // Every permission that existed before Issuance, the Receiving Report's included.
  const NONE = { sensitive: true, customerLedger: false, customerLedgerSensitive: false, purchaseOrders: true, purchaseOrdersSensitive: true, salesOrders: true, receivingReport: true, receivingReportSensitive: true };

  test("a server that doesn't say (an older one, or before the list loads): no Issuance box, and no Issuance scope is ever sent", async () => {
    const env = load();
    const early = panelOf(env);
    early.panel.showCreate();
    assert.doesNotMatch(env.root.innerHTML, /ds-issuance|issSensitive|fabric\.issuance/, "before the list answers: not offered, even though /features lists the dataset");
    const { panel, calls } = panelOf(env, { list: { tokens: [], scope: "own", issuable: NONE } });
    await panel.load();
    panel.showCreate();
    assert.doesNotMatch(env.root.innerHTML, /ds-issuance|issSensitive|fabric\.issuance/, "every other permission, the Receiving Report sensitive one included, offers nothing here");
    await panel.submitCreate(form(panel, { "ds-sales": true, "ds-issuance": true, issSensitive: true }));
    assert.deepEqual(plain(calls.at(-1)[2].scopes), ["fabric.sales.read"]);
  });

  test("an administrator: the Issuance box, NOT ticked by default; the sensitive box only for someone on its list; each scope is sent only when chosen", async () => {
    const env = load();
    const admin = panelOf(env, { list: { tokens: [], scope: "own", issuable: { ...NONE, issuance: true, issuanceSensitive: false } } });
    await admin.panel.load();
    admin.panel.showCreate();
    assert.match(env.root.innerHTML, /name="ds-issuance" value="issuance" >/, "offered, not checked");
    assert.match(env.root.innerHTML, /name="ds-sales" value="sales" checked/);
    assert.match(env.root.innerHTML, /fabric\.issuance\.read/);
    assert.doesNotMatch(env.root.innerHTML, /name="issSensitive"|fabric\.issuance\.sensitive\.read/);
    // The form as it opens (the default ticks): no Issuance scope.
    await admin.panel.submitCreate(form(admin.panel, { "ds-sales": true, "ds-inventory": true }));
    assert.deepEqual(plain(admin.calls.at(-1)[2].scopes), ["fabric.sales.read", "fabric.inventory.read"]);
    await admin.panel.submitCreate(form(admin.panel, { "ds-issuance": true, issSensitive: true }));
    assert.deepEqual(plain(admin.calls.at(-1)[2].scopes), ["fabric.issuance.read"], "the sensitive scope is not sent by someone who may not grant it");

    const full = panelOf(env, { list: { tokens: [], scope: "own", issuable: { ...NONE, issuance: true, issuanceSensitive: true } } });
    await full.panel.load();
    full.panel.showCreate();
    assert.match(env.root.innerHTML, /name="issSensitive" >/, "offered, not checked");
    assert.match(env.root.innerHTML, /fabric\.issuance\.sensitive\.read/);
    await full.panel.submitCreate(form(full.panel, { "ds-sales": true, sensitive: true, "ds-issuance": true, issSensitive: true }));
    assert.deepEqual(plain(full.calls.at(-1)[2].scopes), ["fabric.sales.read", "fabric.issuance.read", "fabric.sensitive.read", "fabric.issuance.sensitive.read"]);
    // Its sensitive box needs its own dataset (checked here before asking the server).
    const said = { text: "" }, before = full.calls.length;
    await full.panel.submitCreate(form(full.panel, { "ds-sales": true, issSensitive: true }, said));
    assert.match(said.text, /Issuance sensitive fields need Issuance/);
    said.text = "";
    await full.panel.submitCreate(form(full.panel, { "ds-receivingReport": true, issSensitive: true }, said));
    assert.match(said.text, /Issuance sensitive fields need Issuance/, "the Receiving Report is not Issuance");
    assert.equal(full.calls.length, before);
  });

  test("listing: Issuance badges (the sensitive one in the warning tone); connection details list its endpoints; the refusals are explained", () => {
    const env = load();
    const { panel } = panelOf(env);
    const badges = panel.scopeBadges(["fabric.issuance.sensitive.read", "fabric.issuance.read", "fabric.sales.read"]);
    assert.match(badges, /<span class="account-badge ">Issuance<\/span>/);
    assert.match(badges, /<span class="account-badge is-warn fabric-sensitive">Issuance sensitive fields<\/span>/);
    const text = panel.connectionText({ name: "BI", scopes: ["fabric.issuance.read"] });
    assert.match(text, /Issuance \(dataset ID: issuance, scope fabric\.issuance\.read\)/);
    assert.match(text, /\/api\/v1\/external\/fabric\/issuance\/export/);
    assert.match(text, /\/api\/v1\/external\/fabric\/issuance\/records/);
    assert.match(text, /Issuance sensitive fields: not included/);
    assert.match(panel.connectionText({ name: "BI", scopes: ["fabric.issuance.read", "fabric.issuance.sensitive.read"] }), /Issuance sensitive fields: included \(fabric\.issuance\.sensitive\.read\)/);
    // A key without the scope says nothing about the dataset: its details are as before.
    assert.doesNotMatch(panel.connectionText({ name: "BI", scopes: ["fabric.sales.read", "fabric.sensitive.read"] }), /Issuance|issuance/);
    const Panel = env.get("FabricApiPanel");
    assert.match(Panel.CODES.FABRIC_ISSUANCE_SENSITIVE_ACCESS_REQUIRED, /Issuance sensitive fields/);
    assert.match(Panel.CODES.FABRIC_ISSUANCE_ACCESS_REQUIRED, /Issuance/);
    assert.deepEqual(plain(Panel.DEFAULT_DATASETS), ["sales", "inventory"]);
    assert.deepEqual(plain(env.get("FabricApiDocs").RESTRICTED.issuance), DATASETS.issuance.sensitive);
  });
});
