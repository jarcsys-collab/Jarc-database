// Fabric Data: the customer ledger dataset (customerLedger → FactDetailedCustLedgerEntry). Its own reader list
// (FABRIC_CUSTOMER_LEDGER_READER_OIDS) and sensitive list (FABRIC_CUSTOMER_LEDGER_SENSITIVE_OIDS), both failing closed; 404 (not 403)
// for people without it; never in /status, /features, saved filters or System Health for them; never readable or issuable with a
// Fabric API token; Posting_Group "EMPLOYEE" rows never returned; blank due dates, decimals, booleans; keyset paging on the
// record key; 503 FABRIC_INDEX_REQUIRED without its index; the tab hidden in the browser without access.
// Offline: JARC on its fake MongoDB, local Entra test keys, Fabric on tests/support/fabric-fake.js. Synthetic data only
// (TESTCO1…, C0001…, DOCL-…, TESTUSER…).
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs"), path = require("path"), vm = require("vm");
const { createFabricData, fabricLimiter, fabricSessionGrants } = require("../src/fabric");
const { DATASETS, DATASET_NAMES, READER_DATASET_NAMES, CUSTOMER_LEDGER_FIELDS, sensitiveFor } = require("../src/fabric/datasets");
const { detailedView, generalView } = require("../src/fabric/health");
const { FABRIC_DATASET_SCOPES, FabricTokenService, ApiTokenService } = require("../src/services/api-token-service");
const { loadConfig, ConfigError } = require("../src/config");
const { createApp } = require("../src/app");
const { MemoryStateRepository } = require("../src/repositories/memory-state-repository");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase } = require("../src/db/bootstrap");
const { createDataLayer } = require("../src/data-layer");
const { MemoryFileStore } = require("../src/files/file-store");
const { createEntraVerifier } = require("../src/auth/entra-token");
const { SessionClient, entraEnv } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FakeMongoClient } = require("./support/fake-mongo");
const { FabricFakeClient, row, inventoryRows, ledgerRows, DEFAULT_INDEXES, INVENTORY_INDEXES, LEDGER_INDEXES, ID_ONLY } = require("./support/fabric-fake");

const KEY = crypto.randomBytes(32);
const LEDGER = "customerLedger";
// Purchase Orders (fabric-purchase-orders.test.js): an every-reader dataset, so it is in each reader's lists below, after the
// ledger (the registry order). Nothing here reads it: its fake collection is empty (small mode, healthy).
const PO = "purchaseOrders";
// Sales Orders: the next every-reader dataset (its own tests: fabric-sales-orders.test.js). Listed after Purchase Orders.
const SO = "salesOrders";
// The Receiving Report (fabric-receiving-report.test.js): the every-reader dataset after Sales Orders.
const RR = "receivingReport";
const ISS = "issuance";
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
const code = (res) => res.body?.error?.code;
const guid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const baseEnv = (extra = {}) => entraEnv({ JARC_FEATURE_FABRIC_DATA: "true", FABRIC_MONGODB_URI: "mongodb://fabric.invalid", FABRIC_MONGODB_DB_NAME: "FabricTestDb", ...extra });

describe("The registry entry", () => {
  test("26 fields after _id, typed; audience customerLedgerReaders; record key, sorts and their recommended indexes; nothing sensitive outside the projection", () => {
    const ds = DATASETS[LEDGER];
    assert.deepEqual(DATASET_NAMES, ["sales", "inventory", LEDGER, PO, SO, RR, ISS]);
    assert.deepEqual(READER_DATASET_NAMES, ["sales", "inventory", PO, SO, RR, ISS], "the ledger is not a every-reader dataset");
    assert.equal(ds.collection, "FactDetailedCustLedgerEntry");
    assert.equal(ds.label, "Customer Ledger");
    assert.equal(ds.audience, "customerLedgerReaders");
    assert.equal(CUSTOMER_LEDGER_FIELDS.length, 26);
    assert.equal(ds.fields, CUSTOMER_LEDGER_FIELDS);
    assert.deepEqual(Object.entries(ds.types).filter(([, t]) => t === "decimal").map(([f]) => f), ["Amount", "Amount_LCY", "Debit_Amount", "Debit_Amount_LCY", "Credit_Amount", "Credit_Amount_LCY"]);
    assert.deepEqual([ds.types.Entry_No, ds.types.Posting_Date, ds.types.Initial_Entry_Due_Date, ds.types.Unapplied], ["number", "date", "date", "bool"]);
    assert.deepEqual(ds.recordKey, ["Company", "Entry_No"]);
    assert.deepEqual(ds.blankDateFields, ["Initial_Entry_Due_Date"]);
    assert.deepEqual(ds.sensitive, ["User_ID"]);
    assert.deepEqual(ds.indexes.date, { name: "fabric_custledger_date", keys: { Posting_Date: -1, Company: 1, Entry_No: 1, _id: 1 } });
    assert.deepEqual(ds.indexes.entryNo, { name: "fabric_custledger_entry", keys: { Company: 1, Entry_No: 1, _id: 1 } });
    assert.equal(ds.sorts.entryNo.requiresCompany, true); assert.equal(ds.sorts.entryNo.noDateWindow, true);
    assert.equal(ds.maxDays, 92); assert.equal(ds.windowOptionalWhenSmall, true);
    assert.deepEqual(ds.defaultColumns, ["Posting_Date", "Company", "Customer_No", "Document_Type", "Document_No", "Entry_Type", "Amount", "Currency_Code", "Initial_Entry_Due_Date", "Unapplied"]);
    const used = [...ds.defaultColumns, ...ds.searchFields.map(([f]) => f), ...Object.values(ds.filters).map((f) => f.field), ...ds.filtering.categories, ...ds.filtering.valueSearch, ...ds.recordKey];
    assert.equal(used.includes("User_ID"), false, "User_ID is never shown by default, filtered, searched or listed");
    // No enumeration: no customer list, no posting-group counts (they would describe the excluded employee rows).
    assert.deepEqual(ds.filtering.valueSearch, ["Document_No"]);
    assert.equal(ds.filtering.categories.includes("Posting_Group"), false);
    assert.deepEqual(ds.filtering.disabled, ["ETag", "Reason_Code"]);
    assert.deepEqual(ds.baseFilter, { Posting_Group: { $not: { $regex: "^\\s*[Ee][Mm][Pp][Ll][Oo][Yy][Ee][Ee]\\s*$" } } });
    // Any spelling of the employee group is excluded; the other groups (and a missing value) are kept.
    const re = new RegExp(ds.baseFilter.Posting_Group.$not.$regex);
    for (const v of ["EMPLOYEE", "Employee", "employee", " EMPLOYEE ", "EMPLOYEE\t"]) assert.equal(re.test(v), true, v);
    for (const v of ["DOMESTIC", "INTERCOMPANY", "FOREIGN", "EMPLOYEES", "EX-EMPLOYEE", ""]) assert.equal(re.test(v), false, v);
    assert.ok(Object.isFrozen(ds) && Object.isFrozen(ds.baseFilter));
  });

  test("sensitiveFor: the ledger has its own flag; the sales/inventory flag never implies it", () => {
    const ds = DATASETS[LEDGER];
    assert.equal(sensitiveFor({ sensitive: true }, ds), false);
    assert.equal(sensitiveFor({ sensitive: true, cost: true }, ds), false);
    assert.equal(sensitiveFor({ customerLedgerSensitive: true }, ds), true);
    assert.equal(sensitiveFor({ customerLedgerSensitive: true }, DATASETS.sales), false);
    assert.equal(sensitiveFor({ sensitive: true }, DATASETS.sales), true);
    assert.equal(sensitiveFor(null, ds), false);
  });
});

describe("Configuration", () => {
  const R1 = guid(1), R2 = guid(2), R3 = guid(3), OUT = guid(9);
  const env = (extra) => baseEnv({ FABRIC_DATA_READER_OIDS: [R1, R2, R3].join(","), FABRIC_DATA_COST_READER_OIDS: R1, ...extra });
  test("unset or empty: nobody; listed: lower-cased; each must be a reader; sensitive must be a ledger reader; at most 50", () => {
    for (const v of [undefined, ""]) {
      const cfg = loadConfig(env({ FABRIC_CUSTOMER_LEDGER_READER_OIDS: v, FABRIC_CUSTOMER_LEDGER_SENSITIVE_OIDS: v })).fabricData;
      assert.deepEqual([cfg.customerLedgerReaderObjectIds, cfg.customerLedgerSensitiveObjectIds], [[], []]);
    }
    const cfg = loadConfig(env({ FABRIC_CUSTOMER_LEDGER_READER_OIDS: `${R2.toUpperCase()},${R3}`, FABRIC_CUSTOMER_LEDGER_SENSITIVE_OIDS: R3 })).fabricData;
    assert.deepEqual(cfg.customerLedgerReaderObjectIds, [R2, R3]);
    assert.deepEqual(cfg.customerLedgerSensitiveObjectIds, [R3]);
    assert.throws(() => loadConfig(env({ FABRIC_CUSTOMER_LEDGER_READER_OIDS: OUT })), (e) => e instanceof ConfigError && /FABRIC_CUSTOMER_LEDGER_READER_OIDS must also be in FABRIC_DATA_READER_OIDS/.test(e.message));
    assert.throws(() => loadConfig(env({ FABRIC_CUSTOMER_LEDGER_READER_OIDS: R2, FABRIC_CUSTOMER_LEDGER_SENSITIVE_OIDS: R1 })), (e) => e instanceof ConfigError && /FABRIC_CUSTOMER_LEDGER_SENSITIVE_OIDS must also be in FABRIC_CUSTOMER_LEDGER_READER_OIDS/.test(e.message));
    assert.throws(() => loadConfig(env({ FABRIC_CUSTOMER_LEDGER_READER_OIDS: "not-a-guid" })), ConfigError);
    const many = Array.from({ length: 51 }, (_, i) => guid(100 + i));
    assert.throws(() => loadConfig(baseEnv({ FABRIC_DATA_READER_OIDS: many.slice(0, 50).join(","), FABRIC_CUSTOMER_LEDGER_READER_OIDS: many.join(",") })), ConfigError);
  });

  test("grants: readers get sales + inventory; only the ledger list adds the ledger; ledger-sensitive only from its own list", () => {
    const tenantId = "11111111-1111-4111-8111-111111111111";
    const cfg = { readerObjectIds: [R1, R2, R3], costReaderObjectIds: [R1, R2], customerLedgerReaderObjectIds: [R2, R3], customerLedgerSensitiveObjectIds: [R3] };
    const id = (oid, tid = tenantId) => ({ tenantId: tid, objectId: oid });
    assert.deepEqual(fabricSessionGrants(id(R1), cfg, tenantId), { datasets: ["sales", "inventory", PO, SO, RR, ISS], customerLedgerSensitive: false, purchaseOrdersSensitive: false, receivingReportSensitive: false, issuanceSensitive: false });
    assert.deepEqual(fabricSessionGrants(id(R2), cfg, tenantId), { datasets: ["sales", "inventory", LEDGER, PO, SO, RR, ISS], customerLedgerSensitive: false, purchaseOrdersSensitive: false, receivingReportSensitive: false, issuanceSensitive: false }, "a cost reader is not ledger-sensitive");
    assert.deepEqual(fabricSessionGrants(id(R3), cfg, tenantId), { datasets: ["sales", "inventory", LEDGER, PO, SO, RR, ISS], customerLedgerSensitive: true, purchaseOrdersSensitive: false, receivingReportSensitive: false, issuanceSensitive: false });
    assert.deepEqual(fabricSessionGrants(id(OUT), cfg, tenantId), { datasets: [], customerLedgerSensitive: false, purchaseOrdersSensitive: false, receivingReportSensitive: false, issuanceSensitive: false });
    assert.deepEqual(fabricSessionGrants(id(R3, "22222222-2222-4222-8222-222222222222"), cfg, tenantId).datasets, [], "another tenant: nothing");
    // A ledger list member who isn't (or no longer is) a reader: nothing.
    assert.deepEqual(fabricSessionGrants(id(R3), { ...cfg, readerObjectIds: [R1] }, tenantId).datasets, []);
    // Lists missing from the config (older configs, tests): fail closed.
    assert.deepEqual(fabricSessionGrants(id(R3), { readerObjectIds: [R3] }, tenantId), { datasets: ["sales", "inventory", PO, SO, RR, ISS], customerLedgerSensitive: false, purchaseOrdersSensitive: false, receivingReportSensitive: false, issuanceSensitive: false });
  });
});

// ---- The real app over fakes
let issuer, people;
const oids = (...ps) => ps.map((p) => p.oid).join(",");
before(async () => {
  issuer = await createTokenIssuer();
  people = {
    reader: issuer.person("Synthetic Reader"), costReader: issuer.person("Synthetic Cost Reader"),
    ledger: issuer.person("Synthetic Ledger Reader"), ledgerSensitive: issuer.person("Synthetic Ledger Sensitive"),
    apiAdmin: issuer.person("Synthetic Fabric Api Admin", { admin: true }), adminLedger: issuer.person("Synthetic Admin Ledger", { admin: true }),
    outsider: issuer.person("Synthetic Outsider"), jarcAdmin: issuer.person("Synthetic Jarc Admin", { admin: true })
  };
});
// costReader is a sales/inventory sensitive reader AND a ledger reader, but not ledger-sensitive.
const envFor = (extra = {}) => baseEnv({
  FABRIC_DATA_READER_OIDS: oids(people.reader, people.costReader, people.ledger, people.ledgerSensitive, people.apiAdmin, people.adminLedger),
  FABRIC_DATA_COST_READER_OIDS: oids(people.costReader, people.ledgerSensitive, people.apiAdmin),
  FABRIC_API_ADMIN_OIDS: oids(people.apiAdmin),
  FABRIC_CUSTOMER_LEDGER_READER_OIDS: oids(people.costReader, people.ledger, people.ledgerSensitive, people.adminLedger),
  FABRIC_CUSTOMER_LEDGER_SENSITIVE_OIDS: oids(people.ledgerSensitive),
  ...extra
});
async function boot({ env = envFor(), ledger = ledgerRows(300), ledgerIndexes = ID_ONLY, inventoryIndexes = ID_ONLY } = {}) {
  const fake = new FakeMongoClient();
  const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
  await connection.connect();
  await ensureDatabase(connection.db);
  const logger = { errors: [], warnings: [], error(...a) { this.errors.push(a.map(String).join(" ")); }, warn(...a) { this.warnings.push(a.map(String).join(" ")); } };
  const dataLayer = createDataLayer({ connection, logger, fileStore: new MemoryFileStore(), environment: "test" });
  const verify = createEntraVerifier({ ...issuer.config, keySet: issuer.keySet });
  const config = loadConfig(env).fabricData;
  const sales = [row({ Company: "TESTCO1", invoice_id: "1001", Line_No: 10000, invoice_date: new Date("2026-03-10T08:00:00Z") })];
  const fabricClient = new FabricFakeClient({ docs: sales, indexes: DEFAULT_INDEXES, inventory: { docs: inventoryRows(50), indexes: inventoryIndexes }, custLedger: { docs: ledger, indexes: ledgerIndexes } });
  const stack = createFabricData({ config, logger: { warn() {}, error() {} }, createClient: () => fabricClient });
  const app = createApp({
    repository: new MemoryStateRepository(), environment: "test", logger, dataLayer, auth: { mode: "entra", entra: issuer.config, verify },
    accessPolicy: "development_shared", betaOpenEditing: true,
    apiTokens: { key: KEY, adminObjectIds: [], issuePerHour: 1000, maxActive: 1000 },
    fabricData: { config, service: stack.service, values: stack.values, health: stack.health, limiter: fabricLimiter({ perWindow: 100000 }) }
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  server.keepAliveTimeout = 30000; server.headersTimeout = 31000;
  const url = `http://127.0.0.1:${server.address().port}`;
  const clients = new Map();
  const as = async (person, method, p, body, options) => {
    if (!clients.has(person.name)) { const c = new SessionClient(url, issuer.config.appOrigin); assert.equal((await c.signIn(person)).status, 201, person.name); clients.set(person.name, c); }
    return clients.get(person.name).request(method, p, body, options);
  };
  const call = async (token, p) => { const res = await fetch(`${url}/api/v1/external${p}`, { headers: { Authorization: `Bearer ${token}` } }); const text = await res.text(); return { status: res.status, body: text ? JSON.parse(text) : null, text }; };
  const close = async () => { app.locals.realtime?.closeAll(); await new Promise((resolve) => server.close(resolve)); await stack.close(); };
  return { url, app, as, call, fabricClient, ledger, close };
}
const get = (env, person, p) => env.as(person, "GET", `/api/v1/fabric${p}`);

describe("Session access (small mode: the ledger has only _id and few rows)", () => {
  let env;
  before(async () => { env = await boot(); });
  after(() => env.close());

  test("a reader without the ledger list: 404 NOT_FOUND on every ledger path (as an unknown name), never listed, nothing read", async () => {
    const before = env.fabricClient.queries("FactDetailedCustLedgerEntry").length;
    for (const p of ["/customerLedger/schema", "/customerLedger/records", `/customerLedger/records/${"a".repeat(24)}`, "/customerLedger/values?field=Document_No", "/saved-filters/customerLedger"]) {
      const res = await get(env, people.reader, p);
      assert.deepEqual([res.status, code(res)], [404, "NOT_FOUND"], p);
      assert.equal(res.text.includes("Ledger") || res.text.includes("customerLedger"), false, p);
    }
    const unknown = await get(env, people.reader, "/nothingHere/schema");
    assert.deepEqual([unknown.status, unknown.body], [404, (await get(env, people.reader, "/customerLedger/schema")).body], "the same answer as a name that doesn't exist");
    const status = await get(env, people.reader, "/status");
    assert.equal(status.status, 200);
    assert.deepEqual(Object.keys(status.body.datasets), ["sales", "inventory", PO, SO, RR, ISS]);
    assert.deepEqual(status.body.access.datasets, ["sales", "inventory", PO, SO, RR, ISS]);
    const features = await env.as(people.reader, "GET", "/api/v1/features");
    assert.deepEqual(features.body.features.fabricData.datasets, ["sales", "inventory", PO, SO, RR, ISS]);
    assert.equal(env.fabricClient.queries("FactDetailedCustLedgerEntry").length, before, "nothing was read for them");
    // Sales and inventory are unchanged for them.
    assert.equal((await get(env, people.reader, "/inventory/schema")).status, 200);
  });

  test("non-readers: 403 FABRIC_DATA_FORBIDDEN as before (the ledger list never grants on its own)", async () => {
    for (const person of [people.outsider, people.jarcAdmin]) {
      const res = await get(env, person, "/customerLedger/schema");
      assert.deepEqual([res.status, code(res)], [403, "FABRIC_DATA_FORBIDDEN"]);
    }
  });

  test("a ledger reader: listed in /status and /features; schema 200 without User_ID; a sales cost reader is NOT ledger-sensitive", async () => {
    const status = await get(env, people.ledger, "/status");
    assert.deepEqual(Object.keys(status.body.datasets), ["sales", "inventory", LEDGER, PO, SO, RR, ISS]);
    assert.equal(status.body.datasets.customerLedger.label, "Customer Ledger");
    assert.equal(status.body.datasets.customerLedger.mode, "small");
    assert.deepEqual((await env.as(people.ledger, "GET", "/api/v1/features")).body.features.fabricData.datasets, ["sales", "inventory", LEDGER, PO, SO, RR, ISS]);
    for (const person of [people.ledger, people.costReader]) {
      const schema = await get(env, person, "/customerLedger/schema");
      assert.equal(schema.status, 200);
      assert.equal(schema.body.fields.some((f) => f.name === "User_ID"), false);
      assert.equal(schema.body.fields.length, 25);
      assert.equal(schema.body.access.sensitive, false, "the ledger's own flag");
      const asked = await get(env, person, "/customerLedger/records?fields=Entry_No,User_ID");
      assert.deepEqual([asked.status, code(asked)], [400, "VALIDATION_ERROR"]);
      const detail = await get(env, person, `/customerLedger/records/${env.ledger[1]._id.toHexString()}`);
      assert.equal(detail.status, 200);
      assert.equal(detail.body.record.fields.some((f) => f.name === "User_ID"), false);
      assert.equal(detail.text.includes("TESTUSER"), false);
    }
    // The cost reader still sees sales' sensitive fields.
    assert.ok((await get(env, people.costReader, "/sales/schema")).body.fields.some((f) => f.name === "landed_cost"));
    const sensitive = await get(env, people.ledgerSensitive, "/customerLedger/schema");
    assert.deepEqual(sensitive.body.fields.filter((f) => f.sensitive).map((f) => f.name), ["User_ID"]);
    assert.equal(sensitive.body.access.sensitive, true);
    const withUser = await get(env, people.ledgerSensitive, "/customerLedger/records?fields=Entry_No,User_ID&limit=3");
    assert.equal(withUser.status, 200);
    assert.match(withUser.body.items[0].values.User_ID, /^TESTUSER\d$/);
    assert.equal((await get(env, people.ledgerSensitive, "/customerLedger/records?User_ID=x")).status, 400, "never a filter");
  });

  test("EMPLOYEE rows are never returned: records, record by id (404), search, value lists", async () => {
    const employee = env.ledger.filter((d) => d.Posting_Group === "EMPLOYEE");
    assert.ok(employee.length > 10);
    const all = [];
    let cursor = null;
    do {
      const res = await get(env, people.ledger, `/customerLedger/records?limit=97&fields=Document_No,Posting_Group${cursor ? `&cursor=${cursor}` : ""}`);
      assert.equal(res.status, 200, res.text);
      all.push(...res.body.items); cursor = res.body.pagination.nextCursor;
    } while (cursor);
    assert.equal(all.length, env.ledger.length - employee.length);
    assert.equal(all.some((i) => i.values.Posting_Group === "EMPLOYEE"), false);
    const one = await get(env, people.ledger, `/customerLedger/records/${employee[0]._id.toHexString()}`);
    assert.deepEqual([one.status, code(one)], [404, "FABRIC_RECORD_NOT_FOUND"]);
    const search = await get(env, people.ledger, `/customerLedger/records?q=${employee[1].Document_No}`);
    assert.equal(search.body.items.length, 0);
    const found = await get(env, people.ledger, `/customerLedger/records?q=${env.ledger[1].Document_No}`);
    assert.equal(found.body.items.length, 1);
    const filtered = await get(env, people.ledger, "/customerLedger/records?postingGroup=EMPLOYEE");
    assert.equal(filtered.body.items.length, 0, "not even by asking for it");
    const values = await get(env, people.ledger, "/customerLedger/values?field=Document_No&limit=1000");
    assert.equal(values.status, 200, values.text);
    const listed = new Set(values.body.values.map((v) => v.value));
    assert.equal(employee.some((d) => listed.has(d.Document_No)), false);
    assert.equal(listed.size, env.ledger.length - employee.length);
    for (const field of ["Customer_No", "Posting_Group", "User_ID"]) {
      for (const person of [people.ledger, people.ledgerSensitive]) {
        const res = await get(env, person, `/customerLedger/values?field=${field}`);
        assert.deepEqual([res.status, code(res)], [400, "VALIDATION_ERROR"], `${field}: no value list`);
      }
    }
    // The base filter is in every ledger query that reached the fake.
    const base = JSON.stringify(DATASETS.customerLedger.baseFilter.Posting_Group);
    for (const p of env.fabricClient.pipelines.filter((pl) => JSON.stringify(pl).includes("DOCL-"))) assert.ok(JSON.stringify(p[0]).includes(base));
  });

  test("values: blank due dates are null, decimals exact text, Unapplied boolean, Entry_No a number", async () => {
    const res = await get(env, people.ledger, "/customerLedger/records?sort=entryNo&company=TESTCO1&limit=30&fields=Entry_No,Initial_Entry_Due_Date,Amount,Credit_Amount,Unapplied,Posting_Group");
    assert.equal(res.status, 200, res.text);
    const byEntry = new Map(env.ledger.filter((d) => d.Company === "TESTCO1").map((d) => [d.Entry_No, d]));
    let blanks = 0;
    for (const item of res.body.items) {
      const src = byEntry.get(item.values.Entry_No);
      assert.equal(typeof item.values.Entry_No, "number");
      if (src.Initial_Entry_Due_Date.getUTCFullYear() === 1) { assert.equal(item.values.Initial_Entry_Due_Date, null); blanks += 1; }
      else assert.equal(item.values.Initial_Entry_Due_Date, src.Initial_Entry_Due_Date.toISOString());
      assert.equal(item.values.Amount, src.Amount.toString());
      assert.match(item.values.Amount, /^-?\d+\.\d\d$/);
      assert.equal(typeof item.values.Unapplied, "boolean");
    }
    assert.ok(blanks > 0, "the fixture has blank due dates");
    const detail = await get(env, people.ledger, `/customerLedger/records/${env.ledger[7]._id.toHexString()}`);
    assert.equal(detail.body.record.fields.find((f) => f.name === "Initial_Entry_Due_Date").value, null, "0001-01-01 → null");
    assert.deepEqual(detail.body.record.key, { Company: env.ledger[7].Company, Entry_No: env.ledger[7].Entry_No });
  });

  test("keyset paging on the record key: entryNo per company in both directions, the date sort over everything, each row once", async () => {
    const visible = env.ledger.filter((d) => d.Posting_Group !== "EMPLOYEE");
    const walk = async (q) => {
      const ids = []; let cursor = null, pages = 0;
      do {
        const res = await get(env, people.ledger, `/customerLedger/records?${q}&limit=13&fields=Entry_No${cursor ? `&cursor=${cursor}` : ""}`);
        assert.equal(res.status, 200, res.text);
        ids.push(...res.body.items.map((i) => i.id)); cursor = res.body.pagination.nextCursor; pages += 1;
        assert.ok(pages < 200);
      } while (cursor);
      return ids;
    };
    for (const company of ["TESTCO1", "TESTCO2"]) for (const dir of ["asc", "desc"]) {
      const ids = await walk(`sort=entryNo&company=${company}&dir=${dir}`);
      const f = dir === "asc" ? 1 : -1;
      const expected = visible.filter((d) => d.Company === company).sort((a, b) => f * (a.Entry_No - b.Entry_No) || f * (a._id.toHexString() < b._id.toHexString() ? -1 : 1));
      assert.deepEqual(ids, expected.map((d) => d._id.toHexString()), `${company} ${dir}`);
    }
    const byDate = await walk("sort=date");
    assert.equal(byDate.length, visible.length); assert.equal(new Set(byDate).size, visible.length);
    const entryNoWindow = await get(env, people.ledger, "/customerLedger/records?sort=entryNo&company=TESTCO1&dateFrom=2026-01-01&dateTo=2026-01-31");
    assert.equal(entryNoWindow.status, 400, "entryNo refuses a date window");
    assert.equal((await get(env, people.ledger, "/customerLedger/records?sort=entryNo")).status, 400, "entryNo needs a company");
  });
});

describe("Without its index (more rows than FABRIC_UNINDEXED_SCAN_MAX, only _id, as in production)", () => {
  let env;
  before(async () => { env = await boot({ env: envFor({ FABRIC_UNINDEXED_SCAN_MAX: "100" }), ledger: ledgerRows(300), inventoryIndexes: INVENTORY_INDEXES }); });
  after(() => env.close());

  test("503 FABRIC_INDEX_REQUIRED naming fabric_custledger_*, before any ledger query; /status says so; nothing is created", async () => {
    const before = env.fabricClient.queries("FactDetailedCustLedgerEntry").length;
    for (const p of ["/customerLedger/records", "/customerLedger/records?sort=entryNo&company=TESTCO1", "/customerLedger/values?field=Document_No"]) {
      const res = await get(env, people.ledger, p);
      assert.deepEqual([res.status, code(res)], [503, "FABRIC_INDEX_REQUIRED"], p);
      assert.ok(res.body.error.details.missingIndexes.every((m) => m.name.startsWith("fabric_custledger_")), p);
    }
    assert.equal(env.fabricClient.queries("FactDetailedCustLedgerEntry").length, before, "no unindexed query was sent");
    const status = await get(env, people.ledger, "/status");
    assert.equal(status.body.datasets.customerLedger.mode, "unavailable");
    assert.equal(status.body.datasets.customerLedger.reason, "FABRIC_INDEX_REQUIRED");
    assert.deepEqual(status.body.datasets.customerLedger.missingIndexes.map((m) => m.name), ["fabric_custledger_date", "fabric_custledger_entry"]);
    assert.equal(env.fabricClient.calls.some((c) => /createIndex/i.test(c.op)), false);
    // A reader without the ledger never sees any of it, and their status stays available.
    const plain = await get(env, people.reader, "/status");
    assert.deepEqual(Object.keys(plain.body.datasets), ["sales", "inventory", PO, SO, RR, ISS]);
    assert.equal(plain.body.available, true);
  });

  test("with the recommended indexes it serves, hinted", async () => {
    const indexed = await boot({ env: envFor({ FABRIC_UNINDEXED_SCAN_MAX: "100" }), ledger: ledgerRows(300), ledgerIndexes: LEDGER_INDEXES, inventoryIndexes: INVENTORY_INDEXES });
    try {
      const res = await get(indexed, people.ledger, "/customerLedger/records?dateFrom=2026-01-01&dateTo=2026-03-31&limit=5");
      assert.equal(res.status, 200, res.text);
      assert.equal(res.body.mode, "indexed");
      const q = indexed.fabricClient.queries("FactDetailedCustLedgerEntry").filter((c) => c.op === "aggregate" && c.options.hint !== "_id_");
      assert.ok(q.length && q.every((c) => c.options.hint === "fabric_custledger_date"));
    } finally { await indexed.close(); }
  });

  test("System Health: the ledger's missing index never shows to, or degrades the status of, viewers without it", async () => {
    const health = async (person) => (await env.as(person, "GET", "/api/v1/admin/system-health")).body.fabric;
    const plainAdmin = await health(people.jarcAdmin); // not a Fabric reader: general view
    assert.deepEqual(Object.keys(plainAdmin).sort(), ["checkedAt", "detail", "status"]);
    assert.equal(plainAdmin.status, "healthy", "the ledger is not counted in the general status");
    const readerAdmin = await health(people.apiAdmin); // a reader, not a ledger reader
    assert.equal(readerAdmin.detail, true);
    assert.deepEqual(Object.keys(readerAdmin.datasets), ["sales", "inventory", PO, SO, RR, ISS]);
    assert.equal(readerAdmin.status, "healthy");
    assert.equal(JSON.stringify(readerAdmin).includes("custledger") || JSON.stringify(readerAdmin).includes("Ledger"), false);
    const ledgerAdmin = await health(people.adminLedger);
    assert.deepEqual(Object.keys(ledgerAdmin.datasets), ["sales", "inventory", LEDGER, PO, SO, RR, ISS]);
    assert.equal(ledgerAdmin.datasets.customerLedger.state, "index_missing");
    assert.equal(ledgerAdmin.status, "degraded");
  });

  test("health views (unit): detailedView defaults to the readers' datasets; generalView ignores the ledger", () => {
    const d = (state) => ({ label: "x", state, mode: state === "ok" ? "indexed" : "unavailable", requiredIndexes: [] });
    const snap = { checkedAt: "2026-11-27T03:00:00.000Z", datasets: { sales: d("ok"), inventory: d("ok"), customerLedger: d("index_missing"), purchaseOrders: d("ok"), salesOrders: d("ok"), receivingReport: d("ok"), issuance: d("ok") } };
    assert.deepEqual(Object.keys(detailedView(snap).datasets), ["sales", "inventory", PO, SO, RR, ISS]);
    assert.equal(detailedView(snap).status, "healthy");
    assert.deepEqual(Object.keys(detailedView(snap, { datasets: DATASET_NAMES }).datasets), DATASET_NAMES);
    assert.equal(detailedView(snap, { datasets: DATASET_NAMES }).status, "degraded");
    assert.equal(detailedView(snap, { datasets: [] }).datasets && Object.keys(detailedView(snap, { datasets: [] }).datasets).length, 0);
    assert.equal(generalView(snap).status, "healthy");
  });
});

describe("Fabric API tokens read the customer ledger only with its explicit scope", () => {
  let env;
  before(async () => { env = await boot(); });
  after(() => env.close());

  test("the scope map: sales, inventory and the explicit ledger scope (fabric.customerLedger.read)", () => {
    assert.deepEqual(FABRIC_DATASET_SCOPES, { "fabric.sales.read": "sales", "fabric.inventory.read": "inventory", "fabric.customerLedger.read": "customerLedger", "fabric.purchaseOrders.read": "purchaseOrders", "fabric.salesOrders.read": "salesOrders", "fabric.receivingReport.read": "receivingReport", "fabric.issuance.read": "issuance" });
  });

  test("issuing: ledger-like names are 400, the ledger scope is 403 for a non-ledger reader; a token with every earlier scope gets 404 on every ledger path", async () => {
    const issue = (scopes) => env.as(people.apiAdmin, "POST", "/api/v1/fabric/api-tokens", { name: "Synthetic BI", scopes, expiresAt: inDays(30) });
    for (const scopes of [["fabric.customer_ledger.read"], ["fabric.custledger.read"], ["fabric.ledger.read", "fabric.sensitive.read"], ["fabric.customerLedger.sensitive.read"]]) {
      const res = await issue(scopes);
      assert.deepEqual([res.status, code(res)], [400, "VALIDATION_ERROR"], scopes.join(","));
    }
    // apiAdmin reads Fabric (and its sensitive fields) but is not on FABRIC_CUSTOMER_LEDGER_READER_OIDS.
    for (const scopes of [["fabric.customerLedger.read"], ["fabric.sales.read", "fabric.customerLedger.read"]]) {
      const res = await issue(scopes);
      assert.deepEqual([res.status, code(res)], [403, "FABRIC_CUSTOMER_LEDGER_ACCESS_REQUIRED"], scopes.join(","));
    }
    const made = await issue(["fabric.sales.read", "fabric.inventory.read", "fabric.sensitive.read"]);
    assert.equal(made.status, 201, made.text);
    assert.deepEqual(made.body.token.datasets, ["sales", "inventory"]);
    const status = await env.call(made.body.secret, "/fabric/status");
    assert.equal(status.status, 200);
    assert.deepEqual(Object.keys(status.body.datasets), ["sales", "inventory"]);
    assert.deepEqual(status.body.access, { datasets: ["sales", "inventory"], sensitive: true });
    for (const p of ["/fabric/customerLedger/schema", "/fabric/customerLedger/records", `/fabric/customerLedger/records/${env.ledger[1]._id.toHexString()}`]) {
      const res = await env.call(made.body.secret, p);
      assert.deepEqual([res.status, code(res)], [404, "NOT_FOUND"], p);
    }
  });

  test("authorize(): the ledger only with its own scope AND a ledger-reader owner; earlier scopes never yield it", async () => {
    const service = (owner) => {
      const fabric = new FabricTokenService({ tokens: Object.assign(Object.create(ApiTokenService.prototype), { auditOnce() {} }), permissions: { isApiAdmin: () => true, isApiOversight: () => true, isReader: () => true, isSensitiveReader: () => true } });
      fabric.ownerAccess = async () => owner;
      return fabric;
    };
    const scopes = ["fabric.sales.read", "fabric.inventory.read", "fabric.sensitive.read", "fabric.customerLedger.read", "fabric.customer_ledger.read", "fabric.ledger.read"];
    for (const owner of [{ read: true, sensitive: true }, { read: true, sensitive: true, customerLedger: true, customerLedgerSensitive: true }]) {
      const fabric = service(owner);
      for (let mask = 1; mask < 1 << scopes.length; mask += 1) {
        const chosen = scopes.filter((_, i) => mask & (1 << i));
        const label = `${chosen.join(",")} ledger owner=${owner.customerLedger === true}`;
        const datasetScopes = chosen.filter((s) => ["fabric.sales.read", "fabric.inventory.read", "fabric.customerLedger.read"].includes(s));
        let out = null;
        try { out = await fabric.authorize({ _id: "x", product: "fabric", ownerUserId: "u", scopes: chosen }); } catch (error) {
          if (!datasetScopes.length) assert.equal(error.code, "INSUFFICIENT_SCOPE", label);
          else { assert.deepEqual([datasetScopes, owner.customerLedger === true, error.code], [["fabric.customerLedger.read"], false, "TOKEN_ACCESS_REVOKED"], label); }
          continue;
        }
        assert.equal(out.datasets.has(LEDGER), chosen.includes("fabric.customerLedger.read") && owner.customerLedger === true, label);
        assert.equal(out.customerLedgerSensitive, false, label);
      }
    }
  });
});

// ---- Release audit (p12): default window vs future-dated rows, dates, filters, sorts, paging, ids, decimals, date bounds
// Service level over the fake with a fixed clock (createFabricData now), plus a few HTTP checks on the boot() app.
describe("Release audit: the ledger over the service (fixed clock, synthetic rows)", () => {
  const NOW = new Date("2026-12-14T10:00:00Z");
  const READER = Object.freeze({ datasets: new Set(DATASET_NAMES), sensitive: true, customerLedgerSensitive: false });
  const SENS = Object.freeze({ datasets: new Set(DATASET_NAMES), sensitive: false, customerLedgerSensitive: true });
  const day = (text, ms = 0) => new Date(Date.parse(`${text}T00:00:00.000Z`) + ms);
  const { ledRow, dec, FabricFakeClient: Fake, INVENTORY_INDEXES: INV_IDX } = require("./support/fabric-fake");
  // 260 rows tied on one recent Posting_Date (more than two default pages and more than one 200-row page), 40 spread over the
  // last six weeks, future-dated outliers (years ahead), EMPLOYEE rows everywhere (including the very latest date), a row
  // without a company, UTC day edges, and high-precision decimals.
  function fixture() {
    const rows = [];
    const add = (f) => { const r = ledRow({ Company: "TESTCO1", Entry_No: 1, Customer_No: "C0001", Document_No: `DOCA-${rows.length}`, Document_Type: "Invoice", Entry_Type: "Initial Entry", Posting_Group: "DOMESTIC", Currency_Code: "PHP", Amount: dec("1.00"), Initial_Entry_Due_Date: day("2027-01-31"), Unapplied: false, User_ID: `TESTUSER${rows.length % 3}`, ...f }); rows.push(r); return r; };
    for (let i = 0; i < 260; i += 1) add({ Posting_Date: day("2026-12-10"), Company: ["TESTCO1", "TESTCO2", "TESTCO3"][i % 3], Entry_No: 7000 + (i % 50), Document_Type: ["Invoice", "Payment"][i % 2], Customer_No: `C${String(i % 5).padStart(4, "0")}`, Currency_Code: i % 4 ? "PHP" : "USD", Entry_Type: i % 3 ? "Initial Entry" : "Application", Amount: dec(i % 2 ? "-5.25" : "10.50"), Initial_Entry_Due_Date: i % 9 ? day("2027-01-15") : day("0001-01-01") });
    for (let i = 0; i < 40; i += 1) add({ Posting_Date: day("2026-10-20", i * 86400000 + (i % 5) * 3600000), Company: i % 2 ? "TESTCO2" : "TESTCO1", Entry_No: 6000 + i });
    const future = ["2027-01-05", "2030-06-01", "2036-01-20"].map((d, i) => add({ Posting_Date: day(d), Entry_No: 9000 + i, Document_No: `DOCF-${d}` }));
    add({ Posting_Date: day("2036-02-01"), Posting_Group: "EMPLOYEE", Document_No: "DOCE-LATEST" }); // later than every visible row
    add({ Posting_Date: day("2022-01-01"), Posting_Group: " Employee ", Document_No: "DOCE-EARLIEST" }); // earlier than every visible row
    for (let i = 0; i < 12; i += 1) add({ Posting_Date: day("2026-12-10"), Posting_Group: "EMPLOYEE", Document_No: `DOCE-${i}` });
    add({ Posting_Date: day("2022-08-16"), Entry_No: 1, Document_No: "DOCA-EARLIEST" });
    add({ Posting_Date: day("2026-12-01", 86400000 - 1), Document_No: "EDGE-LAST-MS", Entry_No: 8001 }); // 23:59:59.999 on 12-01
    add({ Posting_Date: day("2026-12-02"), Document_No: "EDGE-NEXT-DAY", Entry_No: 8002 });
    add({ Posting_Date: day("2026-12-03"), Company: null, Document_No: "NOCO-1", Entry_No: 8003 });
    add({ Posting_Date: day("2026-12-03"), Document_No: "DEC-1", Entry_No: 8004, Amount: dec("12345678901234567890.123456789012"), Amount_LCY: dec("-0.000000000000000001"), Credit_Amount: dec("0E-12") });
    return { rows, future };
  }
  const visible = (rows) => rows.filter((r) => !/^\s*employee\s*$/i.test(r.Posting_Group || ""));
  const hex = (r) => r._id.toHexString();
  const cmpV = (a, b) => (a === b ? 0 : a === null || a === undefined ? -1 : b === null || b === undefined ? 1 : a < b ? -1 : 1);
  // The date index { Posting_Date: -1, Company: 1, Entry_No: 1, _id: 1 }: desc walks it forwards, asc is its exact reverse.
  const dateOrder = (dir) => (a, b) => dir * (a.Posting_Date - b.Posting_Date) || -dir * cmpV(a.Company, b.Company) || -dir * (a.Entry_No - b.Entry_No) || -dir * cmpV(hex(a), hex(b));
  function make({ indexes = LEDGER_INDEXES, scanMax = "50", rows = fixture().rows } = {}) {
    const config = loadConfig(baseEnv({ FABRIC_UNINDEXED_SCAN_MAX: scanMax })).fabricData;
    const client = new Fake({ docs: [row({ invoice_date: day("2026-03-10") })], indexes: DEFAULT_INDEXES, inventory: { docs: inventoryRows(20), indexes: INV_IDX }, custLedger: { docs: rows, indexes } });
    const fabric = createFabricData({ config, logger: { warn() {}, error() {} }, createClient: () => client, now: () => NOW });
    return { ...fabric, client, rows };
  }
  const walk = async (s, q, access = READER, opts = {}) => {
    const items = []; let cursor, pages = 0, first;
    do {
      const page = await s.service.listRecords(LEDGER, { ...q, ...(cursor ? { cursor } : {}) }, access, opts);
      first ??= page;
      items.push(...page.items); cursor = page.pagination.nextCursor; pages += 1;
      assert.ok(pages < 100);
    } while (cursor);
    return { items, pages, first };
  };
  const rejectsWith = (p, c) => assert.rejects(p, (e) => { assert.equal(e.code, c); return true; });

  test("default window (no dates): ends at today UTC, not at the future-dated latest date; 30 days; future rows only by explicit dates", async () => {
    const s = make();
    try {
      const { items, first, pages } = await walk(s, { fields: "Posting_Date,Document_No" });
      assert.equal(first.mode, "indexed");
      assert.deepEqual(first.window, { field: "Posting_Date", dateFrom: "2026-11-15", dateTo: "2026-12-14", defaulted: true });
      const expected = visible(s.rows).filter((r) => r.Posting_Date >= day("2026-11-15") && r.Posting_Date < day("2026-12-15")).sort(dateOrder(-1));
      assert.ok(expected.length > 260);
      assert.deepEqual(items.map((i) => i.id), expected.map(hex), "every row of the window once, in index order, across default 100-row pages");
      assert.ok(pages >= 3);
      assert.equal(items.some((i) => i.values.Posting_Date >= "2027"), false);
      // Explicit dates reach the outliers: a window, dateTo alone, dateFrom alone (its 30 days are not cut at today).
      for (const [q, docs] of [[{ dateFrom: "2036-01-01", dateTo: "2036-01-31" }, ["DOCF-2036-01-20"]], [{ dateTo: "2036-01-20" }, ["DOCF-2036-01-20"]], [{ dateFrom: "2036-01-01" }, ["DOCF-2036-01-20"]], [{ dateFrom: "2030-06-01" }, ["DOCF-2030-06-01"]], [{ dateFrom: "2027-01-01", dateTo: "2027-01-31" }, ["DOCF-2027-01-05"]]]) {
        const page = await s.service.listRecords(LEDGER, { ...q, fields: "Document_No" }, READER);
        assert.deepEqual(page.items.map((i) => i.values.Document_No), docs, JSON.stringify(q));
        assert.equal(page.window.defaulted, false);
      }
      assert.equal((await s.service.listRecords(LEDGER, { dateFrom: "2036-01-01" }, READER)).window.dateTo, "2036-01-20", "dateFrom alone: up to the latest date");
      // The latest EMPLOYEE row (2036-02-01) never shapes a window.
      assert.equal((await s.service.listRecords(LEDGER, { dateTo: "2036-02-28", dateFrom: "2036-01-21" }, READER)).items.length, 0);
    } finally { await s.close(); }
  });

  test("default window when every visible row is in the past: ends at the latest date, as before", async () => {
    const rows = fixture().rows.filter((r) => r.Posting_Date < day("2026-12-05"));
    const s = make({ rows });
    try {
      const page = await s.service.listRecords(LEDGER, {}, READER);
      assert.deepEqual([page.window.dateFrom, page.window.dateTo], ["2026-11-04", "2026-12-03"]);
    } finally { await s.close(); }
  });

  test("small mode (whole collection under the scan limit): no default window, as before; explicit windows still apply", async () => {
    const s = make({ indexes: ID_ONLY, scanMax: "20000" });
    try {
      const page = await s.service.listRecords(LEDGER, { limit: "5", fields: "Document_No" }, READER);
      assert.equal(page.mode, "small");
      assert.equal(page.window.all, true);
      assert.equal(page.items[0].values.Document_No, "DOCF-2036-01-20", "date desc over everything (an explicit choice in small mode)");
      const win = await s.service.listRecords(LEDGER, { dateFrom: "2026-12-01", dateTo: "2026-12-01", fields: "Document_No" }, READER);
      assert.deepEqual(win.items.map((i) => i.values.Document_No), ["EDGE-LAST-MS"]);
    } finally { await s.close(); }
  });

  test("paging over > 200 rows tied on Posting_Date: limit 200 (max), 37, default 100, both directions; no duplicates or omissions; 201 refused", async () => {
    const s = make();
    try {
      const q = { dateFrom: "2026-12-10", dateTo: "2026-12-10", fields: "Entry_No,Company" };
      const tied = visible(s.rows).filter((r) => +r.Posting_Date === +day("2026-12-10"));
      assert.equal(tied.length, 260);
      for (const [limit, dir, pagesWanted] of [["200", "desc", 2], ["37", "desc", 8], [undefined, "asc", 3], ["200", "asc", 2]]) {
        const { items, pages } = await walk(s, { ...q, ...(limit ? { limit } : {}), dir });
        assert.equal(pages, pagesWanted, `${limit} ${dir}`);
        assert.deepEqual(items.map((i) => i.id), [...tied].sort(dateOrder(dir === "asc" ? 1 : -1)).map(hex), `${limit} ${dir}`);
      }
      await rejectsWith(s.service.listRecords(LEDGER, { ...q, limit: "201" }, READER), "VALIDATION_ERROR");
      // The same through the session (advanced) API, whose cursors are timed.
      const adv = await walk(s, { ...q, limit: "200" }, READER, { advanced: true });
      assert.equal(adv.items.length, 260); assert.equal(new Set(adv.items.map((i) => i.id)).size, 260);
    } finally { await s.close(); }
  });

  test("UTC days, both ends inclusive: 23:59:59.999 is in its day, midnight is in the next", async () => {
    const s = make();
    try {
      const docs = async (q) => (await s.service.listRecords(LEDGER, { ...q, fields: "Document_No" }, READER)).items.map((i) => i.values.Document_No).sort();
      assert.deepEqual(await docs({ dateFrom: "2026-12-01", dateTo: "2026-12-01" }), ["EDGE-LAST-MS"]);
      assert.deepEqual(await docs({ dateFrom: "2026-12-02", dateTo: "2026-12-02" }), ["EDGE-NEXT-DAY"]);
      assert.deepEqual(await docs({ dateFrom: "2026-12-01", dateTo: "2026-12-02" }), ["EDGE-LAST-MS", "EDGE-NEXT-DAY"]);
      await rejectsWith(s.service.listRecords(LEDGER, { dateFrom: "2026-12-02", dateTo: "2026-12-01" }, READER), "VALIDATION_ERROR");
      await rejectsWith(s.service.listRecords(LEDGER, { dateFrom: "2026-01-01", dateTo: "2026-04-30" }, READER), "VALIDATION_ERROR"); // > 92 days
      await rejectsWith(s.service.listRecords(LEDGER, { dateFrom: "2026-02-30" }, READER), "VALIDATION_ERROR");
    } finally { await s.close(); }
  });

  test("every filter parameter, company=~ (no company), search, and the EMPLOYEE exclusion under each", async () => {
    const s = make();
    try {
      const win = { dateFrom: "2026-11-15", dateTo: "2026-12-14" };
      const inWin = visible(s.rows).filter((r) => r.Posting_Date >= day(win.dateFrom) && r.Posting_Date < day("2026-12-15"));
      const ids = async (q) => (await walk(s, { ...win, ...q, limit: "200", fields: "Entry_No" })).items.map((i) => i.id).sort();
      const want = (pred) => inWin.filter(pred).map(hex).sort();
      const cases = [
        [{ company: "TESTCO2" }, (r) => r.Company === "TESTCO2"], [{ company: "~" }, (r) => r.Company === null],
        [{ documentType: "Payment" }, (r) => r.Document_Type === "Payment"], [{ entryType: "Application" }, (r) => r.Entry_Type === "Application"],
        [{ customerNo: "C0003" }, (r) => r.Customer_No === "C0003"], [{ documentNo: "DEC-1" }, (r) => r.Document_No === "DEC-1"],
        [{ postingGroup: "DOMESTIC" }, (r) => r.Posting_Group === "DOMESTIC"], [{ currencyCode: "USD" }, (r) => r.Currency_Code === "USD"],
        [{ company: "TESTCO1", currencyCode: "USD", documentType: "Invoice" }, (r) => r.Company === "TESTCO1" && r.Currency_Code === "USD" && r.Document_Type === "Invoice"],
        [{ q: "C0002" }, (r) => r.Customer_No.startsWith("C0002")], [{ q: "DOCA-1" }, (r) => r.Document_No.startsWith("DOCA-1")]
      ];
      for (const [q, pred] of cases) {
        const expected = want(pred);
        assert.ok(expected.length > 0, JSON.stringify(q));
        assert.deepEqual(await ids(q), expected, JSON.stringify(q));
      }
      assert.deepEqual(await ids({ postingGroup: "EMPLOYEE" }), []);
      assert.deepEqual(await ids({ q: "DOCE-" }), [], "employee rows are not found by search either");
      assert.deepEqual(await ids({ q: "TESTUSER1" }), [], "User_ID is never searched");
      for (const p of ["User_ID", "userId", "posting_group", "Company"]) await rejectsWith(s.service.listRecords(LEDGER, { ...win, [p]: "x" }, SENS), "VALIDATION_ERROR");
    } finally { await s.close(); }
  });

  test("advanced filter (session API): categories, numbers, blank due dates; User_ID never filterable, orderable or a search field, even ledger-sensitive", async () => {
    const s = make();
    try {
      const win = { dateFrom: "2026-12-10", dateTo: "2026-12-10" };
      const enc = (model) => Buffer.from(JSON.stringify({ v: 1, ...model })).toString("base64url");
      const ids = async (model, access = READER) => (await walk(s, { ...win, filter: enc(model), limit: "200", fields: "Entry_No" }, access, { advanced: true })).items.map((i) => i.id).sort();
      const tied = visible(s.rows).filter((r) => +r.Posting_Date === +day("2026-12-10"));
      const want = (pred) => tied.filter(pred).map(hex).sort();
      assert.deepEqual(await ids({ op: "and", items: [{ field: "Document_Type", op: "in", values: ["Payment"] }, { field: "Amount", op: "lt", value: "0" }] }), want((r) => r.Document_Type === "Payment" && Number(r.Amount.toString()) < 0));
      assert.deepEqual(await ids({ op: "and", items: [{ field: "Initial_Entry_Due_Date", op: "blank" }] }), want((r) => r.Initial_Entry_Due_Date.getUTCFullYear() === 1));
      assert.deepEqual(await ids({ op: "or", items: [{ field: "Currency_Code", op: "eq", value: "USD" }, { field: "Company", op: "eq", value: "TESTCO3" }] }), want((r) => r.Currency_Code === "USD" || r.Company === "TESTCO3"));
      for (const access of [READER, SENS]) {
        await rejectsWith(ids({ op: "and", items: [{ field: "User_ID", op: "eq", value: "TESTUSER1" }] }, access), "VALIDATION_ERROR");
        await rejectsWith(s.service.listRecords(LEDGER, { ...win, orderBy: "User_ID:asc" }, access, { advanced: true }), "VALIDATION_ERROR");
        await rejectsWith(s.service.listRecords(LEDGER, { ...win, searchField: "User_ID", q: "TESTUSER" }, access, { advanced: true }), "VALIDATION_ERROR");
        const schema = s.service.schema(LEDGER, access, { advanced: true });
        const user = schema.fields.find((f) => f.name === "User_ID");
        if (access === READER) assert.equal(user, undefined, "not even listed without ledger-sensitive access");
        else assert.deepEqual([user.filterable, user.sortable, user.searchable, user.operators.length, user.orderable, user.valueSource], [false, false, false, 0, false, "none"]);
      }
      // Ledger-sensitive callers may read User_ID as a column (fields=), nothing more.
      const withUser = await s.service.listRecords(LEDGER, { ...win, fields: "Entry_No,User_ID", limit: "3" }, SENS);
      assert.match(withUser.items[0].values.User_ID, /^TESTUSER\d$/);
      await rejectsWith(s.service.listRecords(LEDGER, { ...win, fields: "Entry_No,User_ID" }, READER), "VALIDATION_ERROR");
    } finally { await s.close(); }
  });

  test("sorts: entryNo per company in index order; without the optional entry index a clear 503 naming only fabric_custledger_entry, before any ledger query", async () => {
    const s = make({ indexes: [ID_ONLY[0], LEDGER_INDEXES[1]] });
    try {
      const before = s.client.queries("FactDetailedCustLedgerEntry").length;
      await assert.rejects(s.service.listRecords(LEDGER, { sort: "entryNo", company: "TESTCO1" }, READER), (e) => {
        assert.equal(e.code, "FABRIC_INDEX_REQUIRED"); assert.equal(e.status, 503);
        assert.deepEqual(e.details.missingIndexes.map((m) => [m.name, m.keys]), [["fabric_custledger_entry", { Company: 1, Entry_No: 1, _id: 1 }]]);
        return true;
      });
      assert.equal(s.client.queries("FactDetailedCustLedgerEntry").length, before, "no scan was attempted");
      const page = await s.service.listRecords(LEDGER, { dateFrom: "2026-12-01", dateTo: "2026-12-14", limit: "5" }, READER);
      assert.equal(page.mode, "indexed", "the date sort still serves");
      const status = await s.service.datasetStatus(LEDGER);
      assert.deepEqual([status.mode, status.sorts], ["indexed", { date: "indexed", entryNo: "unavailable" }]);
    } finally { await s.close(); }
    const full = make();
    try {
      for (const dir of ["asc", "desc"]) {
        const { items } = await walk(full, { sort: "entryNo", company: "TESTCO2", dir, limit: "41", fields: "Entry_No" });
        const f = dir === "asc" ? 1 : -1;
        const expected = visible(full.rows).filter((r) => r.Company === "TESTCO2").sort((a, b) => f * (a.Entry_No - b.Entry_No) || f * cmpV(hex(a), hex(b)));
        assert.deepEqual(items.map((i) => i.id), expected.map(hex), dir);
      }
      const q = full.client.queries("FactDetailedCustLedgerEntry").filter((c) => c.op === "aggregate" && c.options.hint && c.options.hint !== "_id_");
      assert.ok(q.some((c) => c.options.hint === "fabric_custledger_entry"));
      assert.equal(full.client.queries("FactDetailedCustLedgerEntry").some((c) => c.op === "aggregate" && !c.options.hint), false, "indexed mode never sends an unhinted query");
    } finally { await full.close(); }
  });

  test("record ids: each listed id round-trips through getRecord with its (Company, Entry_No) key; decimals exact; blank due date null", async () => {
    const s = make();
    try {
      const page = await s.service.listRecords(LEDGER, { dateFrom: "2026-12-03", dateTo: "2026-12-03", fields: "Company,Entry_No,Amount,Amount_LCY,Credit_Amount" }, READER);
      assert.equal(page.items.length, 2);
      const { ObjectId } = require("mongodb");
      for (const item of page.items) {
        const detail = await s.service.getRecord(LEDGER, ObjectId.createFromHexString(item.id), READER);
        assert.equal(detail.record.id, item.id);
        assert.deepEqual(detail.record.key, { Company: item.values.Company, Entry_No: item.values.Entry_No });
        assert.equal(detail.record.fields.length, 25);
      }
      const decRow = page.items.find((i) => i.values.Entry_No === 8004);
      assert.deepEqual([decRow.values.Amount, decRow.values.Amount_LCY, decRow.values.Credit_Amount], ["12345678901234567890.123456789012", "-1E-18", "0E-12"], "Decimal128 text, never through a JS number");
      assert.equal(page.items.find((i) => i.values.Entry_No === 8003).values.Company, null);
      const blank = visible(s.rows).find((r) => r.Initial_Entry_Due_Date.getUTCFullYear() === 1);
      const detail = await s.service.getRecord(LEDGER, blank._id, READER);
      assert.deepEqual(detail.record.fields.find((f) => f.name === "Initial_Entry_Due_Date"), { name: "Initial_Entry_Due_Date", value: null, type: "date" });
      const employee = s.rows.find((r) => r.Document_No === "DOCE-LATEST");
      await rejectsWith(s.service.getRecord(LEDGER, employee._id, READER), "FABRIC_RECORD_NOT_FOUND");
    } finally { await s.close(); }
  });

  test("dateBounds (for the export): earliest / latest with EMPLOYEE rows excluded and future rows included; undated rows detected", async () => {
    const s = make();
    try {
      const b = await s.service.dateBounds(LEDGER);
      assert.deepEqual(b, { dataset: LEDGER, field: "Posting_Date", mode: "indexed", earliestDate: day("2022-08-16"), latestDate: day("2036-01-20"), dateFrom: "2022-08-16", dateTo: "2036-01-20", undated: false });
      const counts = s.client.queries("FactDetailedCustLedgerEntry").filter((c) => c.op === "countDocuments");
      assert.ok(counts.length && counts.every((c) => c.options.hint === "fabric_custledger_date" && c.options.limit === 1));
    } finally { await s.close(); }
    // Undated rows (null, missing, another type): reported, and DatasetSource.undatedMatch selects exactly the visible ones.
    const { DatasetSource } = require("../src/fabric/source");
    const { rows } = fixture();
    const missing = ledRow({ Company: "TESTCO1", Entry_No: 1, Posting_Group: "DOMESTIC" }); delete missing.Posting_Date;
    const undated = [ledRow({ Company: "TESTCO1", Entry_No: 2, Posting_Group: "DOMESTIC", Posting_Date: null }), missing, ledRow({ Company: "TESTCO1", Entry_No: 3, Posting_Group: "DOMESTIC", Posting_Date: "2026-12-01" })];
    for (const [indexes, scanMax, mode] of [[LEDGER_INDEXES, "50", "indexed"], [ID_ONLY, "20000", "small"]]) {
      const u = make({ rows: [...rows, ...undated, ledRow({ Posting_Group: "EMPLOYEE", Posting_Date: null })], indexes, scanMax });
      try {
        const b = await u.service.dateBounds(LEDGER);
        assert.deepEqual([b.mode, b.dateFrom, b.dateTo, b.undated], [mode, "2022-08-16", "2036-01-20", true], mode);
        const n = await u.repository.countMatching(DATASETS[LEDGER], DatasetSource.undatedMatch(DATASETS[LEDGER]), { hint: mode === "indexed" ? "fabric_custledger_date" : null, limit: 100 });
        assert.equal(n, 3, "null, missing and a string; the EMPLOYEE one excluded");
      } finally { await u.close(); }
    }
    // Empty (or only EMPLOYEE rows): no span, no error.
    const e = make({ rows: [ledRow({ Posting_Group: "EMPLOYEE", Posting_Date: day("2026-12-01") })], indexes: LEDGER_INDEXES });
    try { assert.deepEqual(await e.service.dateBounds(LEDGER), { dataset: LEDGER, field: "Posting_Date", mode: "indexed", earliestDate: null, latestDate: null, dateFrom: null, dateTo: null, undated: false }); } finally { await e.close(); }
  });

  test("dateBounds never reports an empty span by mistake: dates unreadable (timeout) while dated rows exist → FABRIC_UNAVAILABLE; no index and large → FABRIC_INDEX_REQUIRED", async () => {
    const { serverError: se } = require("./support/fabric-fake");
    const s = make();
    try {
      await s.sources[LEDGER].info();
      s.client.failNext(se(50, "MaxTimeMSExpired", "operation exceeded time limit"));
      await rejectsWith(s.service.dateBounds(LEDGER), "FABRIC_UNAVAILABLE");
    } finally { await s.close(); }
    const n = make({ indexes: ID_ONLY, scanMax: "50" });
    try {
      const before = n.client.queries("FactDetailedCustLedgerEntry").length;
      await rejectsWith(n.service.dateBounds(LEDGER), "FABRIC_INDEX_REQUIRED");
      assert.equal(n.client.queries("FactDetailedCustLedgerEntry").length, before, "no scan");
    } finally { await n.close(); }
  });

  test("index health: while FABRIC_CUSTOMER_LEDGER_READER_OIDS is empty the ledger's missing index is not logged (review NIT 2); with a reader it is", async () => {
    const lines = async (ledgerReaders) => {
      const base = loadConfig(baseEnv({ FABRIC_UNINDEXED_SCAN_MAX: "50" })).fabricData;
      const config = Object.defineProperty({ ...base, customerLedgerReaderObjectIds: ledgerReaders }, "uri", { value: base.uri });
      const client = new Fake({ docs: [row({ invoice_date: day("2026-03-10") })], indexes: DEFAULT_INDEXES, inventory: { docs: inventoryRows(20), indexes: INV_IDX }, custLedger: { docs: fixture().rows, indexes: ID_ONLY } });
      const log = { warns: [], warn(...a) { this.warns.push(a.join(" ")); }, error() {} };
      const f = createFabricData({ config, logger: log, createClient: () => client, now: () => NOW });
      try {
        const snap = await f.health.snapshot(); await f.health.tick();
        assert.equal(snap.datasets.customerLedger.state, "index_missing", "still checked");
        return log.warns.filter((l) => l.startsWith("[fabric] index health:"));
      } finally { await f.close(); }
    };
    assert.deepEqual(await lines([]), []);
    assert.deepEqual(await lines([guid(1)]), ["[fabric] index health: customerLedger index_missing (mode unavailable; missing fabric_custledger_date, fabric_custledger_entry)"]);
  });

  test("registry: the default-window rule is the ledger's (and Purchase Orders', which ends at its latest past date), never sales' or inventory's; the index requirements are exactly the two documented ones", () => {
    assert.deepEqual(DATASET_NAMES.filter((n) => DATASETS[n].defaultWindowEndsByToday === true), [LEDGER, PO, SO, RR, ISS]);
    assert.notEqual(DATASETS[LEDGER].defaultWindowAtLatestPast, true, "the ledger's default window still ends at today when its latest date is in the future");
    const { requiredFor } = require("../src/fabric/health");
    assert.deepEqual(requiredFor(LEDGER, true), [
      { name: "fabric_custledger_date", keys: { Posting_Date: -1, Company: 1, Entry_No: 1, _id: 1 }, neededFor: ["sort:date"] },
      { name: "fabric_custledger_entry", keys: { Company: 1, Entry_No: 1, _id: 1 }, neededFor: ["sort:entryNo"] }
    ]);
    assert.deepEqual(Object.keys(requiredFor(LEDGER, true)[0].keys), ["Posting_Date", "Company", "Entry_No", "_id"], "key order matters");
  });
});

describe("Release audit over HTTP: ids and companies with unusual characters", () => {
  const ODD = "Test Co/Ü & #%+?=;,'\"<x>";
  let env;
  before(async () => {
    const { ledRow, dec } = require("./support/fabric-fake");
    const odd = Array.from({ length: 30 }, (_, i) => ledRow({ Company: ODD, Entry_No: 100 + i, Posting_Group: "DOMESTIC", Posting_Date: new Date(Date.UTC(2026, 10, 1 + (i % 10))), Document_No: `ODD-${i}`, Amount: dec("1.00"), User_ID: "TESTUSER9" }));
    env = await boot({ ledger: [...ledgerRows(60), ...odd] });
  });
  after(() => env.close());

  test("entryNo paging for an odd company (URL-encoded), and every id round-trips (also in upper case); malformed ids are 400", async () => {
    const ids = []; let cursor = null;
    do {
      const res = await get(env, people.ledger, `/customerLedger/records?sort=entryNo&dir=asc&company=${encodeURIComponent(ODD)}&limit=7&fields=Company,Entry_No${cursor ? `&cursor=${cursor}` : ""}`);
      assert.equal(res.status, 200, res.text);
      for (const item of res.body.items) assert.equal(item.values.Company, ODD);
      ids.push(...res.body.items.map((i) => [i.id, i.values.Entry_No])); cursor = res.body.pagination.nextCursor;
    } while (cursor);
    assert.deepEqual(ids.map(([, n]) => n), Array.from({ length: 30 }, (_, i) => 100 + i));
    for (const [id, entryNo] of ids.slice(0, 5)) {
      for (const shown of [id, id.toUpperCase()]) {
        const res = await get(env, people.ledger, `/customerLedger/records/${shown}`);
        assert.equal(res.status, 200, res.text);
        assert.equal(res.body.record.id, id);
        assert.deepEqual(res.body.record.key, { Company: ODD, Entry_No: entryNo });
      }
    }
    for (const bad of ["123", "g".repeat(24), `${ids[0][0]}0`, encodeURIComponent(`${ODD}|100`)]) {
      const res = await get(env, people.ledger, `/customerLedger/records/${bad}`);
      assert.deepEqual([res.status, code(res)], [400, "VALIDATION_ERROR"], bad);
    }
    const unknown = await get(env, people.ledger, `/customerLedger/records/${"0".repeat(24)}`);
    assert.deepEqual([unknown.status, code(unknown)], [404, "FABRIC_RECORD_NOT_FOUND"]);
    // A cursor is bound to its company: reusing it for another company is refused.
    const first = await get(env, people.ledger, `/customerLedger/records?sort=entryNo&company=${encodeURIComponent(ODD)}&limit=7`);
    const other = await get(env, people.ledger, `/customerLedger/records?sort=entryNo&company=TESTCO1&limit=7&cursor=${first.body.pagination.nextCursor}`);
    assert.deepEqual([other.status, code(other)], [400, "VALIDATION_ERROR"]);
  });
});

// ---- The browser files in a vm (no DOM, no network)
describe("Frontend: the Customer Ledger tab", () => {
  const ASSETS = path.resolve(__dirname, "..", "..", "site", "assets");
  function load() {
    const window = { location: { pathname: "/", search: "", origin: "https://jarc.example.test" }, history: {}, localStorage: { getItem: () => null, setItem() {} }, addEventListener() {}, dispatchEvent() {} };
    const document = { documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false } } };
    const context = vm.createContext({ window, document, console, Intl, Date, URL, URLSearchParams, encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout, CSS: { escape: (v) => v } });
    for (const f of ["AppView.js", "EntraAuth.js", "AppModules.js", "FabricFieldMeta.js", "FabricRecordView.js", "FabricFilterModel.js", "FabricFilterBuilder.js", "FabricApiDocs.js", "FabricApiPanel.js", "FabricExplorer.js", "FabricObjects.js", "FabricDataPanel.js"].filter((f) => fs.existsSync(path.join(ASSETS, f)))) {
      vm.runInContext(fs.readFileSync(path.join(ASSETS, f), "utf8"), context, { filename: f });
    }
    return (name) => vm.runInContext(name, context);
  }
  const panelFor = (get, features) => {
    const AppView = get("AppView"), FabricDataPanel = get("FabricDataPanel");
    const adapter = { mode: "resource", async request() { throw Object.assign(new Error("no answer"), { code: "NOT_FOUND", cause: { status: 404 } }); } };
    const view = new AppView({ innerHTML: "" });
    const controller = { model: { features: { fabricData: features }, storage: { adapter }, screen: "fabric" }, view, update() {}, syncBoardUrl() {} };
    const panel = new FabricDataPanel(controller);
    view.fabricPanel = panel; controller.fabric = panel;
    return panel;
  };

  test("hidden without access (no list, or a list without it); shown only when /features lists it; its page falls back otherwise", () => {
    const get = load();
    const tabs = (features) => panelFor(get, features).sections().map(([id]) => id).join(",");
    assert.equal(tabs({ read: true }), "inventory,sales", "no list: only the every-reader datasets (fails closed)");
    assert.equal(tabs({ read: true, datasets: ["sales", "inventory"] }), "inventory,sales");
    assert.equal(tabs({ read: true, datasets: ["sales", "inventory", LEDGER] }), "inventory,sales,customerLedger");
    const hidden = panelFor(get, { read: true, datasets: ["sales", "inventory"] });
    assert.doesNotMatch(hidden.html(), /Customer Ledger/);
    const FabricDataPanel = get("FabricDataPanel");
    const route = FabricDataPanel.parsePath("/fabric/customerLedger");
    assert.equal(route.view, LEDGER);
    hidden.applyRoute(route);
    assert.notEqual(hidden.route.view, LEDGER, "a ledger link opens the first tab they may see");
    const shown = panelFor(get, { read: true, datasets: ["sales", "inventory", LEDGER] });
    assert.match(shown.html(), /Customer Ledger/);
    shown.applyRoute(route);
    assert.equal(shown.route.view, LEDGER);
    assert.equal(get("EntraAuth").FABRIC_PATH.test("/fabric/customerLedger/records/" + "a".repeat(24)), true);
  });

  test("API keys offer the ledger only to a person who reads it (explicit scope)", () => {
    const get = load();
    const panel = panelFor(get, { read: true, apiAdmin: true, apiTokens: true, datasets: ["sales", "inventory", LEDGER] });
    assert.ok(panel.api);
    assert.deepEqual(JSON.parse(JSON.stringify(panel.api.datasetScopes.map(([ds]) => ds))), ["sales", "inventory", LEDGER]);
    const without = panelFor(get, { read: true, apiAdmin: true, apiTokens: true, datasets: ["sales", "inventory"] });
    assert.deepEqual(JSON.parse(JSON.stringify(without.api.datasetScopes.map(([ds]) => ds))), ["sales", "inventory"]);
  });

  test("field metadata: labels, every field in one group, money-like amounts with their sign, blank dates and booleans", () => {
    const M = load()("FabricFieldMeta");
    assert.deepEqual([...M.verified(LEDGER)].sort(), [...CUSTOMER_LEDGER_FIELDS].sort());
    assert.equal(new Set(M.verified(LEDGER)).size, CUSTOMER_LEDGER_FIELDS.length);
    assert.deepEqual(JSON.parse(JSON.stringify(M.recordKey(LEDGER))), ["Company", "Entry_No"]);
    assert.deepEqual(["Posting_Date", "Customer_No", "Amount_LCY", "Document_No"].map((f) => M.label(LEDGER, f)), ["Posting date", "Customer no.", "Amount (LCY)", "Document no."]);
    assert.equal(M.format("-1234.5", "decimal", "Amount").text, "-1,234.50");
    assert.match(M.format("-1234.5", "decimal", "Amount").cls, /fx-neg/);
    assert.equal(M.format("100", "decimal", "Credit_Amount_LCY").text, "100.00");
    assert.equal(M.format("0.125000", "decimal", "Debit_Amount").text, "0.125", "never rounded");
    assert.equal(M.format("1.5E+3", "decimal", "Amount").text, "1.5E+3", "unexpected forms shown as received");
    assert.equal(M.format(null, "date", "Initial_Entry_Due_Date").text, "—");
    assert.equal(M.format(true, "bool", "Unapplied").text, "Yes");
    assert.equal(M.format(5001, "number", "Entry_No").text, "5001");
    // Other datasets' decimals are unchanged.
    assert.equal(M.format("1234.5", "decimal", "Quantity").text, "1,234.5");
  });
});
