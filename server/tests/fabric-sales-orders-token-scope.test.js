// Fabric API tokens and Sales Orders: the explicit scope fabric.salesOrders.read.
//   - no other scope maps to the dataset: a key issued before the scope existed, with ANY combination of the other scopes
//     (fabric.sales.read included: "sales" and "salesOrders" are different datasets), gets 403 INSUFFICIENT_SCOPE on
//     /external/fabric/salesOrders/*, nothing is read for it, and everything else about it is unchanged;
//   - any Fabric API administrator who reads Fabric Data may issue it (every reader reads the dataset); someone who is not a
//     reader gets 403 FABRIC_SALES_ORDERS_ACCESS_REQUIRED;
//   - the dataset has no sensitive field: there is NO sensitive scope for it (the name is refused as unknown), and no
//     sensitive scope of another dataset adds or hides anything in it;
//   - a row is identified by its record id only: a key reads one record by id, pages over rows that are identical but for
//     their id, and exports every row exactly once;
//   - board tokens get 403 INSUFFICIENT_SCOPE on Sales Orders, Sales Orders tokens 403 INSUFFICIENT_SCOPE on boards.
// The token routers are composed in front of the app as app.js mounts them, with the REAL Fabric data router and service over
// tests/support/fabric-fake.js. The permission checks are injected from mutable lists (as app.js derives them from config).
// Synthetic data only; never a real database.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const express = require("express");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient, entraEnv } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FabricFakeClient, row, inventoryRows, ledgerRows, purchaseOrderRows, salesOrderRows, oid, DEFAULT_INDEXES, SO_INDEXES, ID_ONLY } = require("./support/fabric-fake");
const { COLLECTIONS } = require("../src/db/bootstrap");
const { sessionAuthentication } = require("../src/auth/session");
const { errorHandler } = require("../src/middleware/errors");
const { loadConfig } = require("../src/config");
const { createFabricData, fabricDataRouter, fabricLimiter } = require("../src/fabric");
const { DATASETS, SALES_ORDER_FIELDS } = require("../src/fabric/datasets");
const { fabricApiTokenRoutes } = require("../src/routes/fabric-api-tokens");
const { externalFabricRoutes } = require("../src/routes/external-fabric");
const { FabricTokenService, ApiTokenService, FABRIC_SCOPES, FABRIC_DATASET_SCOPES } = require("../src/services/api-token-service");

const KEY = crypto.randomBytes(32);
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
const code = (res) => res.body?.error?.code;
const hex = (d) => d._id.toHexString();
const SALES = "fabric.sales.read", INVENTORY = "fabric.inventory.read", SENSITIVE = "fabric.sensitive.read";
const LEDGER = "fabric.customerLedger.read", LEDGER_SENSITIVE = "fabric.customerLedger.sensitive.read";
const PO = "fabric.purchaseOrders.read", PO_SENSITIVE = "fabric.purchaseOrders.sensitive.read";
const SO = "fabric.salesOrders.read";
// Every scope that existed before Sales Orders, in the stored order.
const EARLIER_SCOPES = [SALES, INVENTORY, SENSITIVE, LEDGER, LEDGER_SENSITIVE, PO, PO_SENSITIVE];
const isItemLine = (r) => typeof r.so_order_item_id === "string" && r.so_order_item_id !== "";

// ---- Pure service checks (no HTTP)
function serviceWith(permissions, owner) {
  const tokens = Object.assign(Object.create(ApiTokenService.prototype), { auditOnce() {} });
  const fabric = new FabricTokenService({ tokens, permissions: { isApiAdmin: () => true, isReader: () => true, isSensitiveReader: () => true, ...permissions } });
  if (owner) fabric.ownerAccess = async () => owner;
  return { fabric };
}
// Whether a set of scopes is one the service accepts at all (a sensitive scope needs its dataset, and so on).
const parses = (fabric, scopes) => { try { fabric.parseScopes(scopes); return true; } catch { return false; } };

describe("Scopes (service)", () => {
  test("the scope name and map: exactly one scope reads the dataset, and it is not the Sales scope; stored after every earlier scope", () => {
    assert.equal(FABRIC_SCOPES.salesOrders, SO);
    assert.equal(FABRIC_DATASET_SCOPES[SO], "salesOrders");
    assert.deepEqual(Object.entries(FABRIC_DATASET_SCOPES).filter(([, ds]) => ds === "salesOrders").map(([s]) => s), [SO]);
    assert.equal(FABRIC_DATASET_SCOPES[SALES], "sales", "fabric.sales.read still reads Sales, and only Sales");
    assert.equal(Object.keys(FABRIC_SCOPES).some((k) => /salesOrders.+/.test(k)), false, "no sensitive (or any second) Sales Orders scope");
    assert.equal(Object.values(FABRIC_SCOPES).some((s) => /^fabric\.salesOrders\./.test(s) && s !== SO), false);
    const { fabric } = serviceWith({});
    assert.deepEqual(fabric.parseScopes([SO, PO_SENSITIVE, SENSITIVE, PO, LEDGER_SENSITIVE, INVENTORY, LEDGER, SALES]), [...EARLIER_SCOPES, SO]);
    assert.deepEqual(fabric.parseScopes([SO]), [SO]);
    assert.deepEqual(fabric.parseScopes([SO, SALES]), [SALES, SO]);
    assert.deepEqual(fabric.parseScopes([SO, SALES, SENSITIVE]), [SALES, SENSITIVE, SO]);
    // The earlier combinations parse exactly as before.
    assert.deepEqual(fabric.parseScopes([PO_SENSITIVE, SENSITIVE, PO, LEDGER_SENSITIVE, INVENTORY, LEDGER, SALES]), EARLIER_SCOPES);
    assert.deepEqual(fabric.parseScopes([INVENTORY, SENSITIVE]), [INVENTORY, SENSITIVE]);
  });

  test("invalid names and combinations are 400: no sensitive scope exists for it, and another dataset's sensitive scope is not accepted with it alone", () => {
    const { fabric } = serviceWith({});
    for (const scopes of [[SO, SO], ["fabric.salesOrders.sensitive.read"], [SO, "fabric.salesOrders.sensitive.read"], ["fabric.sales_orders.read"], ["fabric.salesorders.read"], ["fabric.salesOrders.write"], ["fabric.salesOrders"], ["fabric.salesOrder.read"], [SO, SENSITIVE], [SO, LEDGER_SENSITIVE], [SO, PO_SENSITIVE]]) {
      assert.throws(() => fabric.parseScopes(scopes), (e) => e.status === 400 && e.code === "VALIDATION_ERROR", JSON.stringify(scopes));
    }
  });

  test("authorize(): every valid combination of every scope x owner access; Sales Orders exactly when its own scope is there, never from fabric.sales.read or any other scope, and it changes no other grant", async () => {
    const scopes = [...EARLIER_SCOPES, SO];
    const owners = [];
    for (let m = 0; m < 8; m += 1) owners.push({ read: true, sensitive: Boolean(m & 1), customerLedger: Boolean(m & 2), customerLedgerSensitive: Boolean(m & 2), purchaseOrdersSensitive: Boolean(m & 4) });
    let checked = 0, withoutScope = 0;
    for (const owner of owners) {
      const { fabric } = serviceWith({}, owner);
      for (let mask = 1; mask < 1 << scopes.length; mask += 1) {
        const chosen = scopes.filter((_, i) => mask & (1 << i));
        if (!parses(fabric, chosen)) continue; // a set that can't be issued
        const label = `${chosen.join(",")} owner=${JSON.stringify(owner)}`;
        const doc = (list) => ({ _id: "t", publicId: "p", product: "fabric", ownerUserId: "u", scopes: list });
        const attempt = async (list) => { try { return await fabric.authorize(doc(list)); } catch (error) { return error; } };
        const out = await attempt(chosen);
        const has = out instanceof Error ? false : out.datasets.has("salesOrders");
        assert.equal(has, chosen.includes(SO) && !(out instanceof Error), label);
        if (chosen.includes(SO)) assert.equal(out instanceof Error, false, `${label}: a reader's key with the scope always reads the dataset`);
        else withoutScope += 1;
        // The same key without the Sales Orders scope: every other grant is identical.
        const rest = chosen.filter((s) => s !== SO);
        if (chosen.includes(SO) && rest.length) {
          const base = await attempt(rest);
          if (!(base instanceof Error)) {
            assert.deepEqual([...out.datasets].filter((d) => d !== "salesOrders"), [...base.datasets], label);
            assert.deepEqual([out.sensitive, out.customerLedgerSensitive, out.purchaseOrdersSensitive], [base.sensitive, base.customerLedgerSensitive, base.purchaseOrdersSensitive], label);
          }
        }
        checked += 1;
      }
    }
    assert.ok(checked > 200 && withoutScope > 100, "many combinations, with and without the scope");
  });

  test("keys with only earlier scopes never get Sales Orders, even when the owner reads everything", async () => {
    const { fabric } = serviceWith({}, { read: true, sensitive: true, customerLedger: true, customerLedgerSensitive: true, purchaseOrdersSensitive: true });
    for (const scopes of [[SALES], [INVENTORY], [SALES, SENSITIVE], [SALES, INVENTORY, SENSITIVE], [LEDGER, LEDGER_SENSITIVE], [PO], [PO, PO_SENSITIVE], EARLIER_SCOPES]) {
      const out = await fabric.authorize({ _id: "t", publicId: "p", product: "fabric", ownerUserId: "u", scopes });
      assert.equal(out.datasets.has("salesOrders"), false, scopes.join(","));
    }
    // With the scope: the dataset, and no sensitive flag appears from it.
    const only = await fabric.authorize({ _id: "t", publicId: "p", product: "fabric", ownerUserId: "u", scopes: [SO] });
    assert.deepEqual([...only.datasets], ["salesOrders"]);
    assert.deepEqual([only.sensitive, only.customerLedgerSensitive, only.purchaseOrdersSensitive], [false, false, false]);
    assert.equal(Object.keys(only).some((k) => /salesOrders/i.test(k)), false, "no Sales Orders sensitive flag exists");
  });

  test("board tokens (any product but fabric) are refused whatever their scopes; an owner who no longer reads Fabric is refused", async () => {
    const { fabric } = serviceWith({}, { read: true, sensitive: true, customerLedger: true, customerLedgerSensitive: true, purchaseOrdersSensitive: true });
    for (const doc of [{ scopes: ["read"] }, { scopes: [SO] }, { product: "boards", scopes: [SO] }, { product: null, scopes: [SO] }]) {
      await assert.rejects(fabric.authorize({ _id: "t", publicId: "p", ownerUserId: "u", ...doc }), (e) => e.status === 403 && e.code === "INSUFFICIENT_SCOPE");
    }
    const lost = serviceWith({}, { read: false }).fabric;
    await assert.rejects(lost.authorize({ _id: "t", publicId: "p", product: "fabric", ownerUserId: "u", scopes: [SO] }), (e) => e.status === 403 && e.code === "TOKEN_ACCESS_REVOKED");
  });

  test("who may issue: any administrator who reads Fabric Data; not a reader: 403 FABRIC_SALES_ORDERS_ACCESS_REQUIRED; no sensitive permission is involved", async () => {
    const actor = { kind: "entra", tenantId: "t", entraObjectId: "o", userId: new ObjectId() };
    assert.equal(serviceWith({}).fabric.issuable(actor).salesOrders, true);
    assert.equal(serviceWith({ isSensitiveReader: () => false }).fabric.issuable(actor).salesOrders, true, "not a sensitive reader: still issuable");
    const notReader = serviceWith({ isReader: () => false, isSensitiveReader: () => false, isPurchaseOrdersSensitiveReader: () => true, isCustomerLedgerReader: () => true }).fabric;
    assert.equal(notReader.issuable(actor).salesOrders, false);
    await assert.rejects(notReader.create(actor, { name: "x", scopes: [SO], expiresAt: inDays(5) }), (e) => e.status === 403 && e.code === "FABRIC_SALES_ORDERS_ACCESS_REQUIRED" && /Sales Orders/.test(e.message));
    assert.equal(serviceWith({ isApiAdmin: () => false }).fabric.issuable(actor).salesOrders, false, "not an administrator: nothing is issuable");
    assert.equal(Object.keys(serviceWith({}).fabric.issuable(actor)).some((k) => /salesOrders.+/.test(k)), false, "no second (sensitive) permission for it");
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

let app, issuer, people, stack, lines, indexedStack, manyLines, twins;
const grant = (list, ...persons) => { for (const p of persons) app.lists[list].add(p.oid.toLowerCase()); };
const revokeFrom = (list, ...persons) => { for (const p of persons) app.lists[list].delete(p.oid.toLowerCase()); };
const issue = (person, scopes, name = "Synthetic BI") => app.as(person, "POST", "/api/v1/fabric/api-tokens", { name, scopes, expiresAt: inDays(30) });
// INDEXED: the same token API over a second, indexed Sales Orders collection (above the scan limit, so not small mode) that
// also holds many rows identical but for _id.
const EXTERNAL = "/api/v1/external", INDEXED = "/api/v1/external-indexed";
async function call(token, path, base = EXTERNAL) {
  const res = await fetch(`${app.url}${base}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* an NDJSON export: read it from text */ }
  return { status: res.status, body, text };
}
const SO_PATHS = () => ["/fabric/salesOrders/schema", "/fabric/salesOrders/records", `/fabric/salesOrders/records/${hex(lines[0])}`, "/fabric/salesOrders/export", "/fabric/salesOrders/export?itemLines=true", "/fabric/salesOrders/records?itemLines=false"];
const fieldNames = (schema) => schema.body.fields.map((f) => f.name);
const exportOf = async (secret, query = "", base = EXTERNAL) => {
  for (let i = 0; i < 50; i += 1) { const r = await call(secret, `/fabric/salesOrders/export${query}`, base); if (r.status !== 429) return { ...r, lines: r.status === 200 ? r.text.trim().split("\n").map((l) => JSON.parse(l)) : [] }; await new Promise((x) => setTimeout(x, 20)); }
  throw new Error("export slot never freed");
};
const recordsOf = (r) => r.lines.filter((l) => l.type === "record").map((l) => l.record);
const ids = (docs) => docs.map(hex).sort();

before(async () => {
  issuer = await createTokenIssuer();
  const started = await startEntraApp({ issuer, apiTokens: { key: KEY, issuePerHour: 1000, maxActive: 1000 } });
  const tokens = started.dataLayer.services.apiTokens;
  const { lists, permissions } = permissionsFor(started.entra.tenantId);
  lines = salesOrderRows(60);
  const config = loadConfig(entraEnv({ JARC_FEATURE_FABRIC_DATA: "true", FABRIC_MONGODB_URI: "mongodb://fabric.invalid", FABRIC_MONGODB_DB_NAME: "FabricTestDb" })).fabricData;
  const fabricClient = new FabricFakeClient({
    docs: [row({ Company: "TESTCO1", invoice_id: "1001", Line_No: 10000, invoice_date: new Date("2026-03-10T08:00:00Z") })], indexes: DEFAULT_INDEXES,
    inventory: { docs: inventoryRows(20), indexes: ID_ONLY }, custLedger: { docs: ledgerRows(30), indexes: ID_ONLY }, purchaseOrders: { docs: purchaseOrderRows(30), indexes: ID_ONLY }, salesOrders: { docs: lines, indexes: ID_ONLY }
  });
  stack = createFabricData({ config, logger: { warn() {}, error() {} }, createClient: () => fabricClient });
  const identify = sessionAuthentication({ sessions: started.dataLayer.repos.sessions, users: started.dataLayer.repos.users, entra: started.entra, accountMode: "off" });
  const outer = express();
  outer.use("/api/v1/fabric/api-tokens", express.json(), identify, fabricApiTokenRoutes({ tokens, fabricPermissions: permissions, limiter: () => true }));
  outer.use("/api/v1/external/fabric", externalFabricRoutes({ tokens, fabricPermissions: permissions, fabricDataRouter: fabricDataRouter({ service: stack.service, limiter: fabricLimiter({ perWindow: 100000 }), invoiceViews: false }), rate: { perWindow: 100000, windowMs: 60 * 1000 } }));
  // The same tokens and permissions over an indexed collection (scan limit 100): 300 lines plus 1,180 copies of one of them.
  const base = salesOrderRows(300);
  twins = Array.from({ length: 1180 }, () => ({ ...base[4], _id: oid() }));
  manyLines = [...base, ...twins];
  const indexedConfig = loadConfig(entraEnv({ JARC_FEATURE_FABRIC_DATA: "true", FABRIC_MONGODB_URI: "mongodb://fabric.invalid", FABRIC_MONGODB_DB_NAME: "FabricTestDb", FABRIC_UNINDEXED_SCAN_MAX: "100" })).fabricData;
  const indexedClient = new FabricFakeClient({ docs: [], indexes: DEFAULT_INDEXES, salesOrders: { docs: manyLines, indexes: SO_INDEXES } });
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
    // full: a Fabric API administrator on every list. plain: an administrator who is a reader and nothing more.
    // boards: a JARC API administrator only.
    full: issuer.person("Synthetic Full Admin"), plain: issuer.person("Synthetic Plain Admin"), boards: issuer.person("Synthetic Boards Admin", { admin: true })
  };
  grant("readers", people.full, people.plain);
  grant("admins", people.full, people.plain);
  grant("sensitiveReaders", people.full);
  grant("ledgerReaders", people.full);
  grant("ledgerSensitive", people.full);
  grant("poSensitive", people.full);
  app.tokens.adminObjectIds = Object.freeze([people.boards.oid.toLowerCase()]);
});
after(async () => { await app.close(); });

describe("Issuing Sales Orders tokens", () => {
  test("the list says every reading administrator may issue it, whatever their other permissions", async () => {
    const issuable = async (p) => (await app.as(p, "GET", "/api/v1/fabric/api-tokens")).body.issuable;
    assert.equal((await issuable(people.full)).salesOrders, true);
    assert.equal((await issuable(people.plain)).salesOrders, true);
    assert.equal(Object.keys(await issuable(people.full)).some((k) => /salesOrders.+/.test(k)), false);
  });

  test("a reader who is nothing more issues it: one scope, one dataset, no sensitive flag; stored after every earlier scope", async () => {
    const ok = await issue(people.plain, [SO]);
    assert.equal(ok.status, 201, ok.text);
    assert.deepEqual(ok.body.token.scopes, [SO]);
    assert.deepEqual(ok.body.token.datasets, ["salesOrders"]);
    assert.equal(ok.body.token.sensitive, false);
    assert.equal(Object.keys(ok.body.token).some((k) => /salesOrders/i.test(k)), false, "no Sales Orders sensitive flag on a token");
    const res = await issue(people.full, [SO, PO_SENSITIVE, SENSITIVE, PO, LEDGER, SALES], "Synthetic Full");
    assert.equal(res.status, 201, res.text);
    const stored = await app.db.collection(COLLECTIONS.apiTokens).findOne({ _id: new ObjectId(res.body.token.id) });
    assert.deepEqual(stored.scopes, [SALES, SENSITIVE, LEDGER, PO, PO_SENSITIVE, SO]);
    assert.equal(stored.product, "fabric");
    const listed = (await app.as(people.full, "GET", "/api/v1/fabric/api-tokens")).body.tokens.find((t) => t.id === res.body.token.id);
    assert.deepEqual(listed.scopes, [SALES, SENSITIVE, LEDGER, PO, PO_SENSITIVE, SO]);
    assert.deepEqual(listed.datasets, ["sales", "customerLedger", "purchaseOrders", "salesOrders"]);
    assert.equal(listed.status, "active");
  });

  test("invalid names and combinations are 400 over HTTP too, and nothing is stored", async () => {
    const before = await app.db.collection(COLLECTIONS.apiTokens).countDocuments({});
    for (const scopes of [["fabric.salesOrders.sensitive.read"], [SO, "fabric.salesOrders.sensitive.read"], [SO, SENSITIVE], [SO, PO_SENSITIVE], [SO, LEDGER_SENSITIVE], [SO, SO], ["fabric.salesorders.read"]]) {
      const res = await issue(people.full, scopes);
      assert.deepEqual([res.status, code(res)], [400, "VALIDATION_ERROR"], scopes.join(","));
    }
    assert.equal(await app.db.collection(COLLECTIONS.apiTokens).countDocuments({}), before);
  });
});

describe("Keys without the Sales Orders scope", () => {
  test("every earlier scope together, owner on every list: 403 INSUFFICIENT_SCOPE on every Sales Orders path, nothing read; everything else exactly as before", async () => {
    const made = (await issue(people.full, EARLIER_SCOPES, "Synthetic Earlier")).body;
    assert.deepEqual(made.token.datasets, ["sales", "inventory", "customerLedger", "purchaseOrders"]);
    const before = app.fabricClient.queries("FactSalesOrders").length;
    for (const p of SO_PATHS()) {
      const res = await call(made.secret, p);
      assert.deepEqual([res.status, code(res)], [403, "INSUFFICIENT_SCOPE"], p);
      for (const f of ["so_order_id", "customer_name", "SO-0", "CUST0", "Synthetic Customer"]) assert.equal(res.text.includes(f), false, `${p}: ${f}`);
    }
    assert.equal(app.fabricClient.queries("FactSalesOrders").length, before, "nothing was read for it");
    const status = await call(made.secret, "/fabric/status");
    assert.equal(status.status, 200);
    assert.deepEqual(status.body.access.datasets, ["sales", "inventory", "customerLedger", "purchaseOrders"]);
    assert.deepEqual(Object.keys(status.body.datasets), ["sales", "inventory", "customerLedger", "purchaseOrders"]);
    assert.equal(status.text.includes("salesOrders") || status.text.includes("Sales Orders"), false);
    for (const ds of ["sales", "inventory", "customerLedger", "purchaseOrders"]) assert.equal((await call(made.secret, `/fabric/${ds}/schema`)).status, 200, ds);
    assert.equal((await call(made.secret, "/fabric/sales/records")).status, 200);
    // A name that isn't a dataset is still 404: only the real dataset answers 403.
    for (const name of ["nothingHere", "salesorders", "SalesOrders", "FactSalesOrders", "sales_orders"]) assert.equal((await call(made.secret, `/fabric/${name}/schema`)).status, 404, name);
  });

  test("no inheritance from fabric.sales.read or from any other single scope or pair of scopes", async () => {
    const sets = [[SALES], [INVENTORY], [SALES, INVENTORY], [SALES, SENSITIVE], [SALES, INVENTORY, SENSITIVE], [LEDGER], [LEDGER, LEDGER_SENSITIVE], [PO], [PO, PO_SENSITIVE], [SALES, PO], [SALES, LEDGER, PO]];
    const before = app.fabricClient.queries("FactSalesOrders").length;
    for (const scopes of sets) {
      const made = (await issue(people.full, scopes, `Synthetic ${scopes.length} ${scopes[0]}`)).body;
      assert.ok(made.secret, scopes.join(","));
      assert.equal(made.token.datasets.includes("salesOrders"), false, scopes.join(","));
      for (const p of SO_PATHS()) {
        const res = await call(made.secret, p);
        assert.deepEqual([res.status, code(res)], [403, "INSUFFICIENT_SCOPE"], `${scopes.join(",")} ${p}`);
      }
      assert.equal((await call(made.secret, "/fabric/status")).body.access.datasets.includes("salesOrders"), false, scopes.join(","));
    }
    assert.equal(app.fabricClient.queries("FactSalesOrders").length, before, "nothing was read for any of them");
    // The Sales key reads Sales, as it always did.
    const sales = (await issue(people.full, [SALES], "Synthetic Sales only")).body;
    assert.equal((await call(sales.secret, "/fabric/sales/records")).status, 200);
    assert.equal((await call(sales.secret, "/fabric/sales/schema")).body.fields.some((f) => /^so_/.test(f.name)), false);
  });
});

describe("Using Sales Orders tokens", () => {
  test("the scope alone: schema with all 20 fields and none sensitive; rows with customer, prices and amounts; cancelled and non-item lines; one record by id", async () => {
    const made = (await issue(people.plain, [SO], "Synthetic SO only")).body;
    const schema = await call(made.secret, "/fabric/salesOrders/schema");
    assert.equal(schema.status, 200, schema.text);
    assert.deepEqual(fieldNames(schema), SALES_ORDER_FIELDS);
    assert.equal(schema.body.fields.some((f) => f.sensitive), false);
    assert.equal(schema.body.access.sensitive, false);
    assert.deepEqual([schema.body.recordKey, schema.body.recordKeyUnique, schema.body.rowIdentity], [["company", "so_order_id"], false, "id"]);
    const records = await call(made.secret, `/fabric/salesOrders/records?limit=200&fields=${SALES_ORDER_FIELDS.join(",")}`);
    assert.equal(records.status, 200, records.text);
    assert.equal(records.body.items.length, lines.length);
    assert.ok(records.body.items.some((i) => i.values.so_order_status === "Cancelled"));
    assert.ok(records.body.items.some((i) => i.values.so_order_item_id === "") && records.body.items.some((i) => i.values.so_order_item_id !== ""));
    for (const f of ["customer_id", "customer_name", "so_order_item_unit_price", "so_order_item_amount"]) assert.ok(records.body.items.every((i) => Object.hasOwn(i.values, f)), f);
    assert.equal(records.text.includes("never returned") || records.text.includes("pulse_id_territory_database_2025_w_whitelisted"), false);
    // Item lines only, and the opposite.
    const yes = await call(made.secret, "/fabric/salesOrders/records?limit=200&itemLines=true"), no = await call(made.secret, "/fabric/salesOrders/records?limit=200&itemLines=false");
    assert.deepEqual(yes.body.items.map((i) => i.id).sort(), ids(lines.filter(isItemLine)));
    assert.deepEqual(no.body.items.map((i) => i.id).sort(), ids(lines.filter((d) => !isItemLine(d))));
    assert.deepEqual([(await call(made.secret, "/fabric/salesOrders/records?itemLines=maybe")).status], [400]);
    // One record by its id: the key is the order reference, declared not unique.
    const detail = await call(made.secret, `/fabric/salesOrders/records/${hex(lines[0])}`);
    assert.equal(detail.status, 200);
    assert.deepEqual([detail.body.record.id, detail.body.record.key, detail.body.record.keyUnique], [hex(lines[0]), { company: lines[0].company, so_order_id: lines[0].so_order_id }, false]);
    const gone = await call(made.secret, `/fabric/salesOrders/records/${oid().toHexString()}`);
    assert.deepEqual([gone.status, code(gone)], [404, "FABRIC_RECORD_NOT_FOUND"]);
    // Its export: every row.
    const exported = await exportOf(made.secret);
    assert.equal(exported.status, 200);
    assert.deepEqual(exported.lines.at(-1), { type: "end", complete: true, count: lines.length });
    assert.deepEqual(recordsOf(exported).map((x) => x.id).sort(), ids(lines));
    // Every other dataset is refused; the ledger stays hidden from a key without its scope.
    const status = await call(made.secret, "/fabric/status");
    assert.deepEqual(status.body.access, { datasets: ["salesOrders"], sensitive: false });
    assert.deepEqual(Object.keys(status.body.datasets), ["salesOrders"]);
    for (const p of ["/fabric/sales/records", "/fabric/sales/schema", "/fabric/inventory/schema", "/fabric/purchaseOrders/records"]) {
      const res = await call(made.secret, p);
      assert.deepEqual([res.status, code(res)], [403, "INSUFFICIENT_SCOPE"], p);
    }
    assert.equal((await call(made.secret, "/fabric/customerLedger/schema")).status, 404);
  });

  test("with every sensitive scope of the other datasets: Sales Orders answers exactly as with its scope alone", async () => {
    const alone = (await issue(people.full, [SO], "Synthetic SO alone")).body;
    const every = (await issue(people.full, [...EARLIER_SCOPES, SO], "Synthetic everything")).body;
    const a = await call(alone.secret, "/fabric/salesOrders/schema"), b = await call(every.secret, "/fabric/salesOrders/schema");
    assert.deepEqual(fieldNames(b), fieldNames(a));
    assert.deepEqual(b.body.fields, a.body.fields);
    assert.equal(b.body.fields.some((f) => f.sensitive), false);
    const ra = await call(alone.secret, "/fabric/salesOrders/records?limit=200"), rb = await call(every.secret, "/fabric/salesOrders/records?limit=200");
    assert.deepEqual(rb.body.items, ra.body.items);
    // And its other datasets keep their own sensitive fields.
    assert.ok(fieldNames(await call(every.secret, "/fabric/sales/schema")).includes("landed_cost"));
    assert.deepEqual((await call(every.secret, "/fabric/status")).body.access.datasets, ["sales", "inventory", "customerLedger", "purchaseOrders", "salesOrders"]);
  });

  test("an indexed collection with many rows identical but for their id: pages with cursors and the complete export return each row exactly once; one order larger than a page", async () => {
    const made = (await issue(people.plain, [SO], "Synthetic SO indexed")).body;
    const day = twins[0].so_posting_date.toISOString().slice(0, 10);
    const expected = manyLines.filter((d) => d.so_posting_date.toISOString().slice(0, 10) === day);
    assert.ok(expected.length > 1180);
    const seen = []; let cursor = "", pages = 0;
    do {
      const page = await call(made.secret, `/fabric/salesOrders/records?dateFrom=${day}&dateTo=${day}&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, INDEXED);
      assert.equal(page.status, 200, page.text.slice(0, 200));
      assert.equal(page.body.mode, "indexed");
      seen.push(...page.body.items.map((i) => i.id)); cursor = page.body.pagination.nextCursor || ""; pages += 1;
      assert.ok(pages < 50);
    } while (cursor);
    assert.ok(pages >= 6, "many page boundaries inside the identical rows");
    assert.equal(new Set(seen).size, seen.length, "no row twice");
    assert.deepEqual([...seen].sort(), ids(expected), "no row missing");
    // The order those rows belong to, listed by order number: larger than a page, every line once.
    const order = []; cursor = ""; pages = 0;
    do {
      const page = await call(made.secret, `/fabric/salesOrders/records?sort=orderNo&company=${twins[0].company}&orderNo=${twins[0].so_order_id}&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, INDEXED);
      assert.equal(page.status, 200, page.text.slice(0, 200));
      order.push(...page.body.items.map((i) => i.id)); cursor = page.body.pagination.nextCursor || ""; pages += 1;
      assert.ok(pages < 50);
    } while (cursor);
    assert.ok(pages >= 6);
    assert.deepEqual([...order].sort(), ids(manyLines.filter((d) => d.company === twins[0].company && d.so_order_id === twins[0].so_order_id)));
    // One of the identical rows by its id.
    const one = await call(made.secret, `/fabric/salesOrders/records/${hex(twins[777])}`, INDEXED);
    assert.deepEqual([one.status, one.body.record.id], [200, hex(twins[777])]);
    // The complete export.
    const all = await exportOf(made.secret, "", INDEXED);
    assert.equal(all.status, 200, all.text.slice(0, 200));
    assert.deepEqual(all.lines.at(-1), { type: "end", complete: true, count: manyLines.length });
    const got = recordsOf(all).map((x) => x.id);
    assert.equal(new Set(got).size, got.length, "no record twice");
    assert.deepEqual([...got].sort(), ids(manyLines));
    const parts = all.lines.filter((l) => l.type === "partition" && !l.undated && l.count > 0);
    assert.ok(parts.length > 1, "more than one partition (the lines span more than 92 days)");
    assert.equal(parts.reduce((n, p) => n + p.count, 0), manyLines.length);
    assert.ok(all.lines.filter((l) => l.type === "checkpoint" && l.cursor).length > 5, "checkpoints inside the identical rows");
    const items = await exportOf(made.secret, "?itemLines=true", INDEXED), others = await exportOf(made.secret, "?itemLines=false", INDEXED);
    assert.deepEqual(recordsOf(items).map((x) => x.id).sort(), ids(manyLines.filter(isItemLine)));
    assert.deepEqual(recordsOf(others).map((x) => x.id).sort(), ids(manyLines.filter((d) => !isItemLine(d))));
    // A key without the scope is refused here as everywhere, fabric.sales.read included.
    for (const scopes of [[SALES], EARLIER_SCOPES]) {
      const other = (await issue(people.full, scopes, `Synthetic indexed ${scopes.length}`)).body;
      const none = await exportOf(other.secret, "", INDEXED);
      assert.deepEqual([none.status, code(none)], [403, "INSUFFICIENT_SCOPE"], scopes.join(","));
      assert.deepEqual([(await call(other.secret, `/fabric/salesOrders/records/${hex(twins[0])}`, INDEXED)).status], [403]);
    }
  });

  test("an owner who loses Fabric Data altogether: 403 TOKEN_ACCESS_REVOKED, as for every Fabric key; back on the list it works again", async () => {
    const made = (await issue(people.plain, [SO], "Synthetic Lost all")).body;
    revokeFrom("readers", people.plain);
    try {
      for (const p of ["/fabric/salesOrders/records", "/fabric/salesOrders/export", `/fabric/salesOrders/records/${hex(lines[0])}`]) {
        const res = await call(made.secret, p);
        assert.deepEqual([res.status, code(res)], [403, "TOKEN_ACCESS_REVOKED"], p);
      }
    } finally { grant("readers", people.plain); }
    assert.equal((await call(made.secret, "/fabric/salesOrders/records")).status, 200);
  });

  test("a revoked key stops at once", async () => {
    const made = (await issue(people.plain, [SO], "Synthetic Revoked")).body;
    assert.equal((await call(made.secret, "/fabric/salesOrders/schema")).status, 200);
    const revoked = await app.as(people.plain, "POST", `/api/v1/fabric/api-tokens/${made.token.id}/revoke`);
    assert.equal(revoked.status, 200);
    for (const p of ["/fabric/salesOrders/schema", "/fabric/salesOrders/export"]) {
      const res = await call(made.secret, p);
      assert.deepEqual([res.status, code(res)], [401, "TOKEN_REVOKED"], p);
    }
  });
});

describe("Board tokens and Sales Orders", () => {
  test("a board token gets 403 INSUFFICIENT_SCOPE on every Sales Orders path; a Sales Orders token gets 403 INSUFFICIENT_SCOPE on the board API", async () => {
    const ws = (await app.as(people.boards, "POST", "/api/v1/workspaces", { name: "Synthetic" })).body.workspace;
    const board = (await app.as(people.boards, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Alpha", columns: [{ key: "serial", label: "Item", type: "text" }] })).body.board;
    const boardToken = await app.as(people.boards, "POST", "/api/v1/me/api-tokens", { name: "Board BI", workspaceId: ws.id, boardIds: [board.id], scopes: ["read"], expiresAt: inDays(30) });
    assert.equal(boardToken.status, 201, boardToken.text);
    for (const p of [...SO_PATHS(), "/fabric/status"]) {
      const res = await call(boardToken.body.secret, p);
      assert.deepEqual([res.status, code(res)], [403, "INSUFFICIENT_SCOPE"], p);
    }
    // A board token can't be issued with the Fabric scope at all.
    const sneaky = await app.as(people.boards, "POST", "/api/v1/me/api-tokens", { name: "Board BI 2", workspaceId: ws.id, boardIds: [board.id], scopes: ["read", SO], expiresAt: inDays(30) });
    assert.equal(sneaky.status, 400, sneaky.text);
    const soToken = (await issue(people.plain, [SO], "Synthetic SO on boards")).body;
    for (const p of ["/me", "/workspaces", `/boards/${board.id}`, `/boards/${board.id}/records`]) {
      const res = await call(soToken.secret, p);
      assert.deepEqual([res.status, code(res)], [403, "INSUFFICIENT_SCOPE"], p);
    }
  });
});

// ---- The browser panel (site/assets/FabricApiPanel.js) in a vm: no DOM, no network
describe("Frontend: the Sales Orders checkbox in Create key", () => {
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
  function panelOf(env, issuable) {
    const features = { read: true, apiAdmin: true, apiTokens: true, datasets: ["sales", "inventory", "salesOrders"] };
    const adapter = { async request() { return { tokens: [], scope: "own" }; } };
    const AppView = env.get("AppView"), view = new AppView({ innerHTML: "" });
    view.overlay = (html) => { env.root.innerHTML = html; };
    const fabric = { c: { view }, adapter, features, datasetAllowed: (ds) => features.datasets.includes(ds), redraw() {}, skeleton: () => "" };
    const panel = new (env.get("FabricApiPanel"))(fabric);
    panel.reveal = () => {}; panel.focus = () => {};
    panel.issuable = issuable;
    return panel;
  }
  const plain = (v) => JSON.parse(JSON.stringify(v));

  test("offered only when the server says the administrator may issue it; never ticked by default; the Sales box is a different one", () => {
    const env = load();
    const P = env.get("FabricApiPanel");
    assert.deepEqual(plain(P.DEFAULT_DATASETS), ["sales", "inventory"], "only Sales and Inventory are ever pre-ticked");
    assert.equal(P.SCOPES[SO], "Sales Orders");
    assert.equal(P.SENSITIVE_SCOPES.has(SO), false);
    assert.equal(Object.keys(P.SCOPES).some((s) => /^fabric\.salesOrders\./.test(s) && s !== SO), false, "no sensitive scope is offered for it");
    assert.match(P.CODES.FABRIC_SALES_ORDERS_ACCESS_REQUIRED, /Sales Orders/);
    for (const issuable of [null, {}, { salesOrders: false }, { salesOrders: "true" }, { sensitive: true, purchaseOrders: true }]) {
      assert.equal(panelOf(env, issuable).datasetScopes.some(([ds]) => ds === "salesOrders"), false, JSON.stringify(issuable));
    }
    const panel = panelOf(env, { sensitive: true, customerLedger: false, customerLedgerSensitive: false, purchaseOrders: false, purchaseOrdersSensitive: false, salesOrders: true });
    assert.deepEqual(plain(panel.datasetScopes.map(([ds, scope]) => [ds, scope])), [["sales", SALES], ["inventory", INVENTORY], ["salesOrders", SO]]);
    panel.showCreate();
    const html = env.root.innerHTML;
    assert.match(html, /name="ds-salesOrders" value="salesOrders" >/, "offered, not checked");
    assert.match(html, /name="ds-sales" value="sales" checked/);
    assert.match(html, /name="ds-inventory" value="inventory" checked/);
    assert.match(html, /fabric\.salesOrders\.read/);
  });
});
