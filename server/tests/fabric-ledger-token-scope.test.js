// Fabric API tokens and the customer ledger: the explicit scopes fabric.customerLedger.read and
// fabric.customerLedger.sensitive.read (CONTRACT "Customer Ledger API scope").
//   - issued only by a Fabric API administrator who is on the ledger reader list now (403 FABRIC_CUSTOMER_LEDGER_ACCESS_REQUIRED),
//     the sensitive scope only by one on the ledger sensitive list (403 FABRIC_CUSTOMER_LEDGER_SENSITIVE_ACCESS_REQUIRED), and
//     only together with the ledger scope (400);
//   - every request re-checks the OWNER: off the ledger list, the ledger is dropped from the token's datasets (404 on ledger paths,
//     the other datasets keep working); off the sensitive list, the ledger's sensitive fields disappear;
//   - fabric.sensitive.read never unlocks ledger sensitive fields, and the ledger sensitive scope never unlocks sales/inventory ones;
//   - tokens with only the earlier scopes gain nothing (404 on /external/fabric/customerLedger/*);
//   - board tokens get 403 INSUFFICIENT_SCOPE on the ledger, ledger tokens 403 INSUFFICIENT_SCOPE on boards.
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
const { FabricFakeClient, row, inventoryRows, ledgerRows, DEFAULT_INDEXES, ID_ONLY } = require("./support/fabric-fake");
const { COLLECTIONS } = require("../src/db/bootstrap");
const { sessionAuthentication } = require("../src/auth/session");
const { errorHandler } = require("../src/middleware/errors");
const { loadConfig } = require("../src/config");
const { createFabricData, fabricDataRouter, fabricLimiter } = require("../src/fabric");
const { fabricApiTokenRoutes } = require("../src/routes/fabric-api-tokens");
const { externalFabricRoutes } = require("../src/routes/external-fabric");
const { FabricTokenService, ApiTokenService, FABRIC_SCOPES, FABRIC_DATASET_SCOPES } = require("../src/services/api-token-service");

const KEY = crypto.randomBytes(32);
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
const code = (res) => res.body?.error?.code;
const SALES = "fabric.sales.read", INVENTORY = "fabric.inventory.read", SENSITIVE = "fabric.sensitive.read";
const LEDGER = "fabric.customerLedger.read", LEDGER_SENSITIVE = "fabric.customerLedger.sensitive.read";
const OLD_SCOPES = [SALES, INVENTORY, SENSITIVE];

// ---- Pure service checks (no HTTP)
function serviceWith(permissions, owner) {
  const audits = [];
  const tokens = Object.assign(Object.create(ApiTokenService.prototype), { auditOnce: (doc, action, reason) => audits.push({ action, reason }) });
  const fabric = new FabricTokenService({ tokens, permissions: { isApiAdmin: () => true, isReader: () => true, isSensitiveReader: () => true, ...permissions } });
  if (owner) fabric.ownerAccess = async () => owner;
  return { fabric, audits };
}

describe("Scopes (service)", () => {
  test("the scope names and map; stored order is deterministic whatever the request order", () => {
    assert.equal(FABRIC_SCOPES.customerLedger, LEDGER);
    assert.equal(FABRIC_SCOPES.customerLedgerSensitive, LEDGER_SENSITIVE);
    assert.deepEqual(FABRIC_DATASET_SCOPES, { [SALES]: "sales", [INVENTORY]: "inventory", [LEDGER]: "customerLedger", "fabric.purchaseOrders.read": "purchaseOrders", "fabric.salesOrders.read": "salesOrders", "fabric.receivingReport.read": "receivingReport", "fabric.issuance.read": "issuance" });
    const { fabric } = serviceWith({});
    assert.deepEqual(fabric.parseScopes([LEDGER_SENSITIVE, SENSITIVE, LEDGER, INVENTORY, SALES]), [SALES, INVENTORY, SENSITIVE, LEDGER, LEDGER_SENSITIVE]);
    assert.deepEqual(fabric.parseScopes([LEDGER_SENSITIVE, LEDGER]), [LEDGER, LEDGER_SENSITIVE]);
    assert.deepEqual(fabric.parseScopes([LEDGER]), [LEDGER]);
    assert.deepEqual(fabric.parseScopes([INVENTORY, SENSITIVE]), [INVENTORY, SENSITIVE]);
  });

  test("invalid combinations are 400: ledger sensitive without the ledger, general sensitive with only the ledger, unknown or repeated names", () => {
    const { fabric } = serviceWith({});
    for (const scopes of [[LEDGER_SENSITIVE], [SALES, LEDGER_SENSITIVE], [LEDGER, SENSITIVE], [SENSITIVE], [LEDGER, LEDGER], ["fabric.customer_ledger.read"], ["fabric.customerledger.read"], ["fabric.customerLedger.write"], [LEDGER, "fabric.customerLedger.sensitive"], [], "x", null]) {
      assert.throws(() => fabric.parseScopes(scopes), (e) => e.status === 400 && e.code === "VALIDATION_ERROR", JSON.stringify(scopes));
    }
  });

  test("authorize(): every scope set x owner access; ledger only with its scope AND a ledger-reader owner, and the two sensitive flags never cross", async () => {
    const scopes = [SALES, INVENTORY, SENSITIVE, LEDGER, LEDGER_SENSITIVE];
    const owners = [];
    for (let m = 0; m < 8; m += 1) owners.push({ read: true, sensitive: Boolean(m & 1), customerLedger: Boolean(m & 2), customerLedgerSensitive: Boolean(m & 2) && Boolean(m & 4) });
    for (const owner of owners) {
      const { fabric } = serviceWith({}, owner);
      for (let mask = 1; mask < 1 << scopes.length; mask += 1) {
        const chosen = scopes.filter((_, i) => mask & (1 << i));
        const label = `${chosen.join(",")} owner=${JSON.stringify(owner)}`;
        const named = ["sales", "inventory", "customerLedger"].filter((ds) => chosen.includes(FABRIC_SCOPES[ds]));
        let out;
        try { out = await fabric.authorize({ _id: "t", publicId: "p", product: "fabric", ownerUserId: "u", scopes: chosen }); } catch (error) {
          // No dataset scope: INSUFFICIENT_SCOPE. Only the ledger, and the owner off its list: TOKEN_ACCESS_REVOKED (A8).
          if (named.length === 0) assert.equal(error.code, "INSUFFICIENT_SCOPE", label);
          else { assert.deepEqual(named, ["customerLedger"], label); assert.equal(owner.customerLedger, false, label); assert.equal(error.code, "TOKEN_ACCESS_REVOKED", label); assert.equal(error.status, 403, label); }
          continue;
        }
        const ledger = chosen.includes(LEDGER) && owner.customerLedger;
        assert.equal(out.datasets.has("customerLedger"), ledger, label);
        assert.equal(out.datasets.has("sales"), chosen.includes(SALES), label);
        assert.equal(out.datasets.has("inventory"), chosen.includes(INVENTORY), label);
        assert.equal(out.sensitive, chosen.includes(SENSITIVE) && owner.sensitive, label);
        assert.equal(out.customerLedgerSensitive, ledger && chosen.includes(LEDGER_SENSITIVE) && owner.customerLedgerSensitive, label);
      }
    }
  });

  test("tokens with only the earlier scopes never get the ledger, even when the owner reads it and its sensitive fields", async () => {
    const { fabric } = serviceWith({}, { read: true, sensitive: true, customerLedger: true, customerLedgerSensitive: true });
    for (const scopes of [[SALES], [INVENTORY], [SALES, SENSITIVE], OLD_SCOPES]) {
      const out = await fabric.authorize({ _id: "t", publicId: "p", product: "fabric", ownerUserId: "u", scopes });
      assert.equal(out.datasets.has("customerLedger"), false);
      assert.equal(out.customerLedgerSensitive, false);
    }
  });

  test("board tokens (any product but fabric) are refused whatever their scopes", async () => {
    const { fabric } = serviceWith({}, { read: true, sensitive: true, customerLedger: true, customerLedgerSensitive: true });
    for (const doc of [{ scopes: ["read"] }, { scopes: [LEDGER, LEDGER_SENSITIVE] }, { product: "boards", scopes: [LEDGER] }, { product: null, scopes: [LEDGER] }]) {
      await assert.rejects(fabric.authorize({ _id: "t", publicId: "p", ownerUserId: "u", ...doc }), (e) => e.status === 403 && e.code === "INSUFFICIENT_SCOPE");
    }
  });

  test("without the injected ledger checks (an app that doesn't wire them): nobody may issue or use the ledger (fails closed)", async () => {
    const { fabric } = serviceWith({});
    const actor = { kind: "entra", tenantId: "t", entraObjectId: "o", userId: new ObjectId() };
    assert.deepEqual({ ...fabric.issuable(actor) }, { sensitive: true, customerLedger: false, customerLedgerSensitive: false, purchaseOrders: true, purchaseOrdersSensitive: false, salesOrders: true, receivingReport: true, receivingReportSensitive: false, issuance: true, issuanceSensitive: false });
    await assert.rejects(fabric.create(actor, { name: "x", scopes: [LEDGER], expiresAt: inDays(5) }), (e) => e.status === 403 && e.code === "FABRIC_CUSTOMER_LEDGER_ACCESS_REQUIRED");
    fabric.tokens.ownerRecord = async () => ({ user: { tenantId: "t", entraObjectId: "o" } });
    const out = await fabric.authorize({ _id: "t", publicId: "p", product: "fabric", ownerUserId: "u", scopes: [SALES, LEDGER, LEDGER_SENSITIVE] });
    assert.deepEqual([...out.datasets], ["sales"]);
    assert.equal(out.customerLedgerSensitive, false);
    assert.throws(() => new FabricTokenService({ tokens: fabric.tokens, permissions: { isApiAdmin: () => true, isReader: () => true, isSensitiveReader: () => true, isCustomerLedgerReader: "yes" } }), /isCustomerLedgerReader must be a function/);
  });
});

// ---- Over HTTP, with the real Fabric data router and service
function permissionsFor(tenantId) {
  const lists = { readers: new Set(), sensitiveReaders: new Set(), admins: new Set(), oversight: new Set(), ledgerReaders: new Set(), ledgerSensitive: new Set() };
  const ok = (identity, ...sets) => Boolean(identity?.kind === "entra" && identity.tenantId === tenantId && typeof identity.entraObjectId === "string" && sets.every((s) => s.has(identity.entraObjectId.toLowerCase())));
  return { lists, permissions: {
    isApiAdmin: (id) => ok(id, lists.readers, lists.admins), isApiOversight: (id) => ok(id, lists.readers, lists.admins, lists.oversight),
    isReader: (id) => ok(id, lists.readers), isSensitiveReader: (id) => ok(id, lists.readers, lists.sensitiveReaders),
    isCustomerLedgerReader: (id) => ok(id, lists.readers, lists.ledgerReaders), isCustomerLedgerSensitiveReader: (id) => ok(id, lists.readers, lists.ledgerReaders, lists.ledgerSensitive)
  } };
}

let app, issuer, people, stack, ledger;
const grant = (list, ...persons) => { for (const p of persons) app.lists[list].add(p.oid.toLowerCase()); };
const revokeFrom = (list, ...persons) => { for (const p of persons) app.lists[list].delete(p.oid.toLowerCase()); };
const issue = (person, scopes, name = "Synthetic BI") => app.as(person, "POST", "/api/v1/fabric/api-tokens", { name, scopes, expiresAt: inDays(30) });
async function call(token, path) {
  const res = await fetch(`${app.url}/api/v1/external${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, text };
}
const ledgerRow = () => ledger.find((d) => d.Posting_Group !== "EMPLOYEE");
const LEDGER_PATHS = () => ["/fabric/customerLedger/schema", "/fabric/customerLedger/records", `/fabric/customerLedger/records/${ledgerRow()._id.toHexString()}`];
const fieldNames = (schema) => schema.body.fields.map((f) => f.name);

before(async () => {
  issuer = await createTokenIssuer();
  const started = await startEntraApp({ issuer, apiTokens: { key: KEY, issuePerHour: 1000, maxActive: 1000 } });
  const tokens = started.dataLayer.services.apiTokens;
  const { lists, permissions } = permissionsFor(started.entra.tenantId);
  ledger = ledgerRows(60);
  const config = loadConfig(entraEnv({ JARC_FEATURE_FABRIC_DATA: "true", FABRIC_MONGODB_URI: "mongodb://fabric.invalid", FABRIC_MONGODB_DB_NAME: "FabricTestDb" })).fabricData;
  const fabricClient = new FabricFakeClient({ docs: [row({ Company: "TESTCO1", invoice_id: "1001", Line_No: 10000, invoice_date: new Date("2026-03-10T08:00:00Z") })], indexes: DEFAULT_INDEXES, inventory: { docs: inventoryRows(20), indexes: ID_ONLY }, custLedger: { docs: ledger, indexes: ID_ONLY } });
  stack = createFabricData({ config, logger: { warn() {}, error() {} }, createClient: () => fabricClient });
  const identify = sessionAuthentication({ sessions: started.dataLayer.repos.sessions, users: started.dataLayer.repos.users, entra: started.entra, accountMode: "off" });
  const outer = express();
  outer.use("/api/v1/fabric/api-tokens", express.json(), identify, fabricApiTokenRoutes({ tokens, fabricPermissions: permissions, limiter: () => true }));
  outer.use("/api/v1/external/fabric", externalFabricRoutes({ tokens, fabricPermissions: permissions, fabricDataRouter: fabricDataRouter({ service: stack.service, limiter: fabricLimiter({ perWindow: 100000 }), invoiceViews: false }), rate: { perWindow: 100000, windowMs: 60 * 1000 } }));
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
  app = { ...started, url, lists, tokens, as, close: async () => { await new Promise((resolve) => server.close(resolve)); await stack.close(); await started.close(); } };
  people = {
    // full: everything. ledgerOnly: a ledger reader (and sales/inventory sensitive), not ledger-sensitive.
    // plain: an administrator and sensitive reader without the ledger. boards: a JARC API administrator only.
    full: issuer.person("Synthetic Full Admin"), ledgerOnly: issuer.person("Synthetic Ledger Admin"), plain: issuer.person("Synthetic Plain Admin"),
    boards: issuer.person("Synthetic Boards Admin", { admin: true })
  };
  grant("readers", people.full, people.ledgerOnly, people.plain);
  grant("admins", people.full, people.ledgerOnly, people.plain);
  grant("sensitiveReaders", people.full, people.ledgerOnly, people.plain);
  grant("ledgerReaders", people.full, people.ledgerOnly);
  grant("ledgerSensitive", people.full);
  app.tokens.adminObjectIds = Object.freeze([people.boards.oid.toLowerCase()]);
});
after(async () => { await app.close(); });

describe("Issuing ledger tokens", () => {
  test("the list says what each administrator may issue; the panel offers only that", async () => {
    const issuable = async (p) => (await app.as(p, "GET", "/api/v1/fabric/api-tokens")).body.issuable;
    // purchaseOrders: every administrator who is a reader may issue its scope; purchaseOrdersSensitive: nobody here (this app
    // wires no Purchase Orders sensitive check, so it fails closed). salesOrders: every administrator who is a reader.
    // receivingReport: every administrator who is a reader; receivingReportSensitive: nobody here (no check wired: fails closed).
    const PO = { purchaseOrders: true, purchaseOrdersSensitive: false, salesOrders: true, receivingReport: true, receivingReportSensitive: false, issuance: true, issuanceSensitive: false };
    assert.deepEqual(await issuable(people.full), { sensitive: true, customerLedger: true, customerLedgerSensitive: true, ...PO });
    assert.deepEqual(await issuable(people.ledgerOnly), { sensitive: true, customerLedger: true, customerLedgerSensitive: false, ...PO });
    assert.deepEqual(await issuable(people.plain), { sensitive: true, customerLedger: false, customerLedgerSensitive: false, ...PO });
  });

  test("not on the ledger reader list: 403 FABRIC_CUSTOMER_LEDGER_ACCESS_REQUIRED, nothing stored", async () => {
    const before = await app.db.collection(COLLECTIONS.apiTokens).countDocuments({});
    for (const scopes of [[LEDGER], [SALES, LEDGER], [LEDGER, LEDGER_SENSITIVE]]) {
      const res = await issue(people.plain, scopes);
      assert.equal(res.status, 403, res.text);
      assert.equal(code(res), "FABRIC_CUSTOMER_LEDGER_ACCESS_REQUIRED");
      assert.match(res.body.error.message, /Customer Ledger/);
    }
    assert.equal(await app.db.collection(COLLECTIONS.apiTokens).countDocuments({}), before);
  });

  test("not on the ledger sensitive list: the ledger alone is fine, the ledger sensitive scope is 403", async () => {
    const res = await issue(people.ledgerOnly, [LEDGER, LEDGER_SENSITIVE]);
    assert.deepEqual([res.status, code(res)], [403, "FABRIC_CUSTOMER_LEDGER_SENSITIVE_ACCESS_REQUIRED"]);
    const ok = await issue(people.ledgerOnly, [LEDGER]);
    assert.equal(ok.status, 201, ok.text);
    assert.deepEqual(ok.body.token.scopes, [LEDGER]);
    assert.deepEqual(ok.body.token.datasets, ["customerLedger"]);
    assert.equal(ok.body.token.sensitive, false);
    assert.equal(ok.body.token.customerLedgerSensitive, false);
  });

  test("invalid combinations are 400 over HTTP too", async () => {
    for (const scopes of [[LEDGER_SENSITIVE], [SALES, LEDGER_SENSITIVE], [LEDGER, SENSITIVE]]) {
      const res = await issue(people.full, scopes);
      assert.deepEqual([res.status, code(res)], [400, "VALIDATION_ERROR"], scopes.join(","));
    }
  });

  test("a full token: stored in the fixed order; the listing shows both ledger scopes", async () => {
    const res = await issue(people.full, [LEDGER_SENSITIVE, SENSITIVE, LEDGER, SALES], "Synthetic Full");
    assert.equal(res.status, 201, res.text);
    const stored = await app.db.collection(COLLECTIONS.apiTokens).findOne({ _id: new ObjectId(res.body.token.id) });
    assert.deepEqual(stored.scopes, [SALES, SENSITIVE, LEDGER, LEDGER_SENSITIVE]);
    assert.equal(stored.product, "fabric");
    const listed = (await app.as(people.full, "GET", "/api/v1/fabric/api-tokens")).body.tokens.find((t) => t.id === res.body.token.id);
    assert.deepEqual(listed.scopes, [SALES, SENSITIVE, LEDGER, LEDGER_SENSITIVE]);
    assert.deepEqual(listed.datasets, ["sales", "customerLedger"]);
    assert.equal(listed.sensitive, true);
    assert.equal(listed.customerLedgerSensitive, true);
    assert.equal(listed.status, "active");
  });
});

describe("Using ledger tokens", () => {
  test("a token with every earlier scope (owner reads the ledger and its sensitive fields): 404 on every ledger path; status lists no ledger", async () => {
    const made = (await issue(people.full, OLD_SCOPES, "Synthetic Old")).body;
    for (const p of LEDGER_PATHS()) {
      const res = await call(made.secret, p);
      assert.deepEqual([res.status, code(res)], [404, "NOT_FOUND"], p);
      assert.equal(res.text.includes("Ledger") || res.text.includes("customerLedger"), false, p);
    }
    const status = await call(made.secret, "/fabric/status");
    assert.equal(status.status, 200);
    assert.deepEqual(status.body.access, { datasets: ["sales", "inventory"], sensitive: true }, "unchanged shape for tokens without ledger scopes");
    assert.equal(status.text.includes("customerLedger"), false);
    assert.equal((await call(made.secret, "/fabric/sales/records")).status, 200);
  });

  test("ledger scope + fabric.sensitive.read: ledger rows without User_ID; sales sensitive fields still there", async () => {
    const made = (await issue(people.full, [SALES, SENSITIVE, LEDGER], "Synthetic Ledger+Sales sensitive")).body;
    const schema = await call(made.secret, "/fabric/customerLedger/schema");
    assert.equal(schema.status, 200, schema.text);
    assert.equal(fieldNames(schema).includes("User_ID"), false);
    assert.equal(schema.body.access.sensitive, false);
    const asked = await call(made.secret, "/fabric/customerLedger/records?fields=Entry_No,User_ID");
    assert.deepEqual([asked.status, code(asked)], [400, "VALIDATION_ERROR"]);
    const records = await call(made.secret, "/fabric/customerLedger/records");
    assert.equal(records.status, 200);
    assert.ok(records.body.items.length > 0);
    assert.equal(records.text.includes("TESTUSER"), false);
    const detail = await call(made.secret, `/fabric/customerLedger/records/${ledgerRow()._id.toHexString()}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.record.fields.some((f) => f.name === "User_ID"), false);
    assert.ok(fieldNames(await call(made.secret, "/fabric/sales/schema")).includes("landed_cost"));
  });

  test("ledger sensitive scope without fabric.sensitive.read: User_ID on the ledger; no sales/inventory sensitive field", async () => {
    const made = (await issue(people.full, [SALES, INVENTORY, LEDGER, LEDGER_SENSITIVE], "Synthetic Ledger sensitive")).body;
    const schema = await call(made.secret, "/fabric/customerLedger/schema");
    assert.equal(schema.status, 200, schema.text);
    assert.deepEqual(schema.body.fields.filter((f) => f.sensitive).map((f) => f.name), ["User_ID"]);
    const rows = await call(made.secret, "/fabric/customerLedger/records?fields=Entry_No,User_ID&limit=3");
    assert.equal(rows.status, 200, rows.text);
    assert.match(rows.body.items[0].values.User_ID, /^TESTUSER\d$/);
    for (const ds of ["sales", "inventory"]) {
      const s = await call(made.secret, `/fabric/${ds}/schema`);
      assert.equal(s.status, 200);
      assert.equal(s.body.fields.some((f) => f.sensitive), false, ds);
      assert.equal(s.body.access.sensitive, false, ds);
    }
  });

  test("every request re-checks the owner: off the ledger list the ledger is dropped (404), the rest keeps working; a ledger-only token is 403 TOKEN_ACCESS_REVOKED; back on, it returns", async () => {
    const mixed = (await issue(people.ledgerOnly, [SALES, LEDGER], "Synthetic Mixed")).body;
    const only = (await issue(people.ledgerOnly, [LEDGER], "Synthetic Ledger only")).body;
    assert.equal((await call(mixed.secret, "/fabric/customerLedger/records")).status, 200);
    revokeFrom("ledgerReaders", people.ledgerOnly);
    try {
      for (const p of LEDGER_PATHS()) {
        const res = await call(mixed.secret, p);
        assert.deepEqual([res.status, code(res)], [404, "NOT_FOUND"], p);
      }
      for (const p of [...LEDGER_PATHS(), "/fabric/status"]) {
        const res = await call(only.secret, p);
        assert.deepEqual([res.status, code(res)], [403, "TOKEN_ACCESS_REVOKED"], p);
      }
      assert.equal((await call(mixed.secret, "/fabric/sales/records")).status, 200, "sales keeps working");
      const status = await call(mixed.secret, "/fabric/status");
      assert.equal(status.status, 200);
      assert.deepEqual(status.body.access, { datasets: ["sales"], sensitive: false });
      // The listing: the mixed token is still active (sales), the ledger-only one has no access now.
      const list = (await app.as(people.ledgerOnly, "GET", "/api/v1/fabric/api-tokens")).body;
      assert.equal(list.tokens.find((t) => t.id === mixed.token.id).status, "active");
      assert.equal(list.tokens.find((t) => t.id === only.token.id).status, "no_access");
      assert.equal(list.issuable.customerLedger, false);
      const refused = await issue(people.ledgerOnly, [LEDGER]);
      assert.deepEqual([refused.status, code(refused)], [403, "FABRIC_CUSTOMER_LEDGER_ACCESS_REQUIRED"]);
      // Recorded once in the Fabric token activity.
      await new Promise((resolve) => setTimeout(resolve, 30));
      const activity = (await app.as(people.ledgerOnly, "GET", "/api/v1/fabric/api-tokens/activity")).body.items;
      assert.ok(activity.some((e) => e.action === "token.use_refused" && e.reason === "owner lost customer ledger access" && e.token?.id === only.token.id));
    } finally { grant("ledgerReaders", people.ledgerOnly); }
    assert.equal((await call(only.secret, "/fabric/customerLedger/records")).status, 200, "back on the list: works again");
    assert.equal((await app.as(people.ledgerOnly, "GET", "/api/v1/fabric/api-tokens")).body.tokens.find((t) => t.id === only.token.id).status, "active");
  });

  test("off the ledger sensitive list: User_ID disappears at once, the ledger stays readable", async () => {
    const made = (await issue(people.full, [LEDGER, LEDGER_SENSITIVE], "Synthetic Sensitive recheck")).body;
    assert.ok(fieldNames(await call(made.secret, "/fabric/customerLedger/schema")).includes("User_ID"));
    revokeFrom("ledgerSensitive", people.full);
    try {
      const schema = await call(made.secret, "/fabric/customerLedger/schema");
      assert.equal(schema.status, 200);
      assert.equal(fieldNames(schema).includes("User_ID"), false);
      assert.equal((await call(made.secret, "/fabric/customerLedger/records?fields=Entry_No,User_ID")).status, 400);
    } finally { grant("ledgerSensitive", people.full); }
  });

  test("an owner who loses Fabric Data altogether: 403 TOKEN_ACCESS_REVOKED, as before", async () => {
    const made = (await issue(people.ledgerOnly, [LEDGER], "Synthetic Lost all")).body;
    revokeFrom("readers", people.ledgerOnly);
    try {
      const res = await call(made.secret, "/fabric/customerLedger/records");
      assert.deepEqual([res.status, code(res)], [403, "TOKEN_ACCESS_REVOKED"]);
    } finally { grant("readers", people.ledgerOnly); }
  });
});

describe("Board tokens and the ledger", () => {
  test("a board token gets 403 INSUFFICIENT_SCOPE on every ledger path; a ledger token gets 403 INSUFFICIENT_SCOPE on the board API", async () => {
    const ws = (await app.as(people.boards, "POST", "/api/v1/workspaces", { name: "Synthetic" })).body.workspace;
    const board = (await app.as(people.boards, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Alpha", columns: [{ key: "serial", label: "Item", type: "text" }] })).body.board;
    const boardToken = await app.as(people.boards, "POST", "/api/v1/me/api-tokens", { name: "Board BI", workspaceId: ws.id, boardIds: [board.id], scopes: ["read"], expiresAt: inDays(30) });
    assert.equal(boardToken.status, 201, boardToken.text);
    for (const p of [...LEDGER_PATHS(), "/fabric/status"]) {
      const res = await call(boardToken.body.secret, p);
      assert.deepEqual([res.status, code(res)], [403, "INSUFFICIENT_SCOPE"], p);
      assert.equal(res.text.includes("TESTUSER") || res.text.includes("Customer_No"), false, p);
    }
    // A board token can't be issued with a Fabric scope at all.
    const sneaky = await app.as(people.boards, "POST", "/api/v1/me/api-tokens", { name: "Board BI 2", workspaceId: ws.id, boardIds: [board.id], scopes: ["read", LEDGER], expiresAt: inDays(30) });
    assert.equal(sneaky.status, 400, sneaky.text);
    const ledgerToken = (await issue(people.full, [LEDGER, LEDGER_SENSITIVE], "Synthetic Ledger on boards")).body;
    for (const p of ["/me", "/workspaces", `/boards/${board.id}`, `/boards/${board.id}/records`]) {
      const res = await call(ledgerToken.secret, p);
      assert.deepEqual([res.status, code(res)], [403, "INSUFFICIENT_SCOPE"], p);
    }
  });
});

// ---- The browser panel (site/assets/FabricApiPanel.js) in a vm: no DOM, no network
describe("Frontend: the ledger checkboxes in Create key", () => {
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
  function panelOf(env, { features = { read: true, apiAdmin: true, apiTokens: true, datasets: ["sales", "inventory"] }, list = { tokens: [], scope: "own" } } = {}) {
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

  test("no ledger access: neither ledger checkbox, and no ledger scope is ever sent", async () => {
    const env = load();
    const { panel, calls } = panelOf(env, { list: { tokens: [], scope: "own", issuable: { sensitive: true, customerLedger: false, customerLedgerSensitive: false } } });
    await panel.load();
    panel.showCreate();
    assert.doesNotMatch(env.root.innerHTML, /customerLedger|Customer Ledger/);
    await panel.submitCreate(form(panel, { "ds-sales": true, "ds-customerLedger": true, ledgerSensitive: true }));
    assert.deepEqual(plain(calls.at(-1)[2].scopes), ["fabric.sales.read"]);
  });

  test("a ledger reader: the ledger checkbox (unchecked by default), no ledger sensitive checkbox; with issuable sensitive: both", async () => {
    const env = load();
    const reader = panelOf(env, { list: { tokens: [], scope: "own", issuable: { sensitive: false, customerLedger: true, customerLedgerSensitive: false } } });
    await reader.panel.load();
    reader.panel.showCreate();
    assert.match(env.root.innerHTML, /name="ds-customerLedger" value="customerLedger" >/, "offered, not checked");
    assert.match(env.root.innerHTML, /fabric\.customerLedger\.read/);
    assert.doesNotMatch(env.root.innerHTML, /name="ledgerSensitive"/);
    assert.match(env.root.innerHTML, /name="ds-sales" value="sales" checked/);
    await reader.panel.submitCreate(form(reader.panel, { "ds-customerLedger": true, ledgerSensitive: true }));
    assert.deepEqual(plain(reader.calls.at(-1)[2].scopes), ["fabric.customerLedger.read"]);

    const full = panelOf(env, { list: { tokens: [], scope: "own", issuable: { sensitive: true, customerLedger: true, customerLedgerSensitive: true } } });
    await full.panel.load();
    full.panel.showCreate();
    assert.match(env.root.innerHTML, /name="ledgerSensitive"/);
    assert.match(env.root.innerHTML, /fabric\.customerLedger\.sensitive\.read/);
    await full.panel.submitCreate(form(full.panel, { "ds-sales": true, sensitive: true, "ds-customerLedger": true, ledgerSensitive: true }));
    assert.deepEqual(plain(full.calls.at(-1)[2].scopes), ["fabric.sales.read", "fabric.customerLedger.read", "fabric.sensitive.read", "fabric.customerLedger.sensitive.read"]);
    // Each sensitive box needs its own datasets (checked here before asking the server).
    const said = { text: "" }, before = full.calls.length;
    await full.panel.submitCreate(form(full.panel, { "ds-sales": true, ledgerSensitive: true }, said));
    assert.match(said.text, /Customer Ledger sensitive fields need Customer Ledger/);
    await full.panel.submitCreate(form(full.panel, { "ds-customerLedger": true, sensitive: true }, said));
    assert.match(said.text, /Sensitive fields apply to Sales or Inventory/);
    assert.equal(full.calls.length, before);
  });

  test("before the list loads: the ledger box follows /features (the ledger in datasets), the ledger sensitive box stays hidden", () => {
    const env = load();
    const { panel } = panelOf(env, { features: { read: true, apiAdmin: true, apiTokens: true, datasets: ["sales", "inventory", "customerLedger"] } });
    panel.showCreate();
    assert.match(env.root.innerHTML, /name="ds-customerLedger"/);
    assert.doesNotMatch(env.root.innerHTML, /name="ledgerSensitive"/);
    const none = panelOf(env, { features: { read: true, apiAdmin: true, apiTokens: true } });
    none.panel.showCreate();
    assert.doesNotMatch(env.root.innerHTML, /customerLedger/, "no datasets list: not offered (fails closed)");
  });

  test("listing: ledger badges (the ledger sensitive one in the warning tone); connection details list the ledger endpoints", () => {
    const env = load();
    const { panel } = panelOf(env);
    const badges = panel.scopeBadges(["fabric.customerLedger.sensitive.read", "fabric.customerLedger.read", "fabric.sales.read"]);
    assert.match(badges, /^<span class="account-badge ">Customer Ledger<\/span> <span class="account-badge ">Sales<\/span> <span class="account-badge is-warn fabric-sensitive">Customer Ledger sensitive fields<\/span>$/);
    const text = panel.connectionText({ name: "BI", scopes: ["fabric.customerLedger.read"] });
    assert.match(text, /Customer Ledger \(dataset ID: customerLedger, scope fabric\.customerLedger\.read\)/);
    assert.match(text, /\/api\/v1\/external\/fabric\/customerLedger\/records/);
    assert.match(text, /Customer Ledger sensitive fields: not included/);
  });
});
