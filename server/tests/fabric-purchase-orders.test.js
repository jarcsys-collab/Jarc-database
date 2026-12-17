// Fabric Data: the Purchase Orders dataset (purchaseOrders → FactPurchaseOrders), one row per purchase order LINE.
//   - every Fabric reader reads it (audience "readers"); prices, unit costs and line amounts are ordinary fields;
//   - its 25 sensitive fields (vendor contacts, staff logins, vendor / pay-to addresses, the free-text reference) need the dataset's OWN list,
//     FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS (unset or empty: nobody). FABRIC_DATA_COST_READER_OIDS and the customer ledger lists
//     never unlock them; they are left out of pages, the record view, fields=, search, filters, value lists, sorts, exports,
//     cursors, logs and errors, and are never filterable, sortable or searchable even for an approved reader;
//   - cancelled orders and cancelled lines are included (no base filter): Status and Cancelled are shown and filterable;
//   - record key Company + Document_No + Line_No; sorts date (fabric_purchaseorders_date) and docNo (fabric_purchaseorders_doc);
//   - 503 FABRIC_INDEX_REQUIRED without the date index once the collection is over FABRIC_UNINDEXED_SCAN_MAX, and System Health
//     then reports Fabric as degraded (it is an every-reader dataset) until BOTH indexes exist, although data is served with
//     the date index alone; the app never creates an index;
//   - the newest Order_Date in the source is reported as it is; the default window ends at the newest one that is not after
//     today (never at today, never in the future); an Order_Date of 0001-01-01 is blank and never the earliest date;
//   - complete exports through the established contract (NDJSON, partitions, checkpoints, cursor / resumeFrom).
// Offline: JARC on its fake MongoDB, local Entra test keys, Fabric on tests/support/fabric-fake.js. Synthetic data only
// (TESTCO1…, VEND001…, PO-00000…, example.invalid); every sensitive field of the fixture carries the marker ZZSENS.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs"), path = require("path"), vm = require("vm");
const express = require("express");
const { createFabricData, fabricDataRouter, fabricLimiter, fabricSessionGrants } = require("../src/fabric");
const { DATASETS, DATASET_NAMES, READER_DATASET_NAMES, PURCHASE_ORDER_FIELDS, PURCHASE_ORDER_SENSITIVE, permittedFields, sensitiveFor } = require("../src/fabric/datasets");
const { detailedView, generalView, overallStatus, requiredFor } = require("../src/fabric/health");
const { ExportSlots } = require("../src/routes/board-export");
const { FABRIC_EXPORT_CAPS } = require("../src/fabric/export");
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
const { FabricFakeClient, row, inventoryRows, ledgerRows, purchaseOrderRows, poRow, oid, dec, DEFAULT_INDEXES, INVENTORY_INDEXES, PO_INDEXES, PO_SENSITIVE_MARKER, ID_ONLY } = require("./support/fabric-fake");

const KEY = crypto.randomBytes(32);
const PO = "purchaseOrders", COLLECTION = "FactPurchaseOrders";
const code = (res) => res.body?.error?.code;
const guid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const baseEnv = (extra = {}) => entraEnv({ JARC_FEATURE_FABRIC_DATA: "true", FABRIC_MONGODB_URI: "mongodb://fabric.invalid", FABRIC_MONGODB_DB_NAME: "FabricTestDb", ...extra });
// Any sensitive value of the fixture, in any letter case (the emails are lower case).
const leaks = (value) => new RegExp(PO_SENSITIVE_MARKER, "i").test(typeof value === "string" ? value : JSON.stringify(value));
const hex = (r) => r._id.toHexString();
const cmpV = (a, b) => (a === b ? 0 : a < b ? -1 : 1);
// The date index { Order_Date: -1, Company: 1, Document_No: 1, Line_No: 1, _id: 1 }: desc walks it forwards, asc is its exact reverse.
const dateOrder = (dir) => (a, b) => dir * (a.Order_Date - b.Order_Date) || -dir * cmpV(a.Company, b.Company) || -dir * cmpV(a.Document_No, b.Document_No) || -dir * (a.Line_No - b.Line_No) || -dir * cmpV(hex(a), hex(b));
const dayOf = (d) => d.toISOString().slice(0, 10);

describe("The registry entry", () => {
  const ds = DATASETS[PO];
  test("116 served fields, typed; audience readers; record key, sorts and their indexes; cancelled rows included", () => {
    // Sales Orders (fabric-sales-orders.test.js) is the dataset after this one, also every reader's.
    assert.deepEqual(DATASET_NAMES, ["sales", "inventory", "customerLedger", PO, "salesOrders", "receivingReport", "issuance"]);
    assert.deepEqual(READER_DATASET_NAMES, ["sales", "inventory", PO, "salesOrders", "receivingReport", "issuance"], "an every-reader dataset");
    assert.equal(ds.collection, COLLECTION);
    assert.equal(ds.label, "Purchase Orders");
    assert.equal(ds.audience, "readers");
    assert.equal(ds.fields, PURCHASE_ORDER_FIELDS);
    assert.equal(PURCHASE_ORDER_FIELDS.length, 116);
    assert.equal(new Set(PURCHASE_ORDER_FIELDS).size, 116);
    assert.deepEqual(ds.recordKey, ["Company", "Document_No", "Line_No"]);
    assert.equal(ds.dateField, "Order_Date");
    assert.deepEqual(Object.keys(ds.sorts), ["date", "docNo"]);
    assert.equal(ds.defaultSort, "date");
    assert.equal(ds.sorts.docNo.requiresCompany, true); assert.equal(ds.sorts.docNo.noDateWindow, true);
    assert.deepEqual(ds.indexes.date, { name: "fabric_purchaseorders_date", keys: { Order_Date: -1, Company: 1, Document_No: 1, Line_No: 1, _id: 1 } });
    assert.deepEqual(ds.indexes.docNo, { name: "fabric_purchaseorders_doc", keys: { Company: 1, Document_No: 1, Line_No: 1, _id: 1 } });
    assert.deepEqual(requiredFor(PO, true), [
      { name: "fabric_purchaseorders_date", keys: { Order_Date: -1, Company: 1, Document_No: 1, Line_No: 1, _id: 1 }, neededFor: ["sort:date"] },
      { name: "fabric_purchaseorders_doc", keys: { Company: 1, Document_No: 1, Line_No: 1, _id: 1 }, neededFor: ["sort:docNo"] }
    ]);
    assert.deepEqual(Object.keys(requiredFor(PO, true)[0].keys), ["Order_Date", "Company", "Document_No", "Line_No", "_id"], "key order matters");
    assert.equal(ds.maxDays, 92); assert.equal(ds.windowOptionalWhenSmall, true);
    assert.equal(ds.baseFilter, undefined, "no base filter: cancelled orders and lines are served");
    // The default window ends at the source's latest order date that is not after today: never in the future, never at "today".
    assert.deepEqual([ds.defaultWindowEndsByToday, ds.defaultWindowAtLatestPast], [true, true]);
    assert.deepEqual(DATASET_NAMES.filter((n) => DATASETS[n].defaultWindowAtLatestPast === true), [PO, "salesOrders", "receivingReport", "issuance"], "only this dataset, Sales Orders, the Receiving Report and Issuance (the other stale sources)");
    assert.equal(ds.blankDateFields[0], "Order_Date", "a blank (0001-01-01) order date is shown as blank");
    assert.deepEqual([ds.types.Order_Date, ds.types.Line_No, ds.types.Cancelled, ds.types.Direct_Unit_Cost, ds.types.Line_Amount, ds.types.Status ?? "string"], ["date", "number", "bool", "decimal", "decimal", "string"]);
    assert.ok(ds.defaultColumns.length >= 40 && ds.defaultColumns.length <= 50, `${ds.defaultColumns.length} default columns`);
    for (const f of ["Order_Date", "Company", "Document_No", "Line_No", "Status", "Cancelled", "Buy_from_Vendor_No", "Buy_from_Vendor_Name", "Direct_Unit_Cost", "Line_Amount"]) assert.ok(ds.defaultColumns.includes(f), `${f} is in the initial table`);
    assert.deepEqual([ds.filters.status.field, ds.filters.cancelled.field], ["Status", "Cancelled"]);
    assert.ok(ds.filtering.categories.includes("Status"));
    assert.ok(Object.isFrozen(ds));
  });

  test("the 25 sensitive fields: exactly the owner's list, in the source order, and never in a default column, filter, search, value list or sort", () => {
    const expected = [
      // The ten named contact and staff fields.
      "Buy_from_Contact", "BuyFromContactEmail", "BuyFromContactPhoneNo", "BuyFromContactMobilePhoneNo", "Pay_to_Contact", "PayToContactEmail", "PayToContactPhoneNo", "PayToContactMobilePhoneNo", "Assigned_User_ID", "Purchaser_Code",
      // Classified by the owner: the delivery contact and phone, and the contact numbers.
      "Ship_to_Contact", "Ship_to_Phone_No", "Buy_from_Contact_No", "Pay_to_Contact_No",
      // Vendor and pay-to addresses: sensitive until confirmed as business locations (classification uncertain).
      "Buy_from_Address", "Buy_from_Address_2", "Buy_from_City", "Buy_from_County", "Buy_from_Post_Code", "Pay_to_Address", "Pay_to_Address_2", "Pay_to_City", "Pay_to_County", "Pay_to_Post_Code",
      // Sensitive until classified (owner decision): the free-text reference.
      "Your_Reference"
    ];
    assert.equal(expected.length, 25);
    assert.deepEqual([...PURCHASE_ORDER_SENSITIVE].sort(), [...expected].sort());
    assert.deepEqual(ds.sensitive, PURCHASE_ORDER_FIELDS.filter((f) => expected.includes(f)), "in the source's field order");
    assert.equal(permittedFields(ds, false).length, 91);
    assert.equal(ds.defaultColumns.length, 45);
    assert.deepEqual(permittedFields(ds, true), ds.fields);
    const used = [...ds.defaultColumns, ...ds.searchFields.map(([f]) => f), ...Object.values(ds.filters).map((f) => f.field), ...ds.filtering.categories, ...ds.filtering.valueSearch, ...ds.recordKey, ...Object.values(ds.indexes).flatMap((i) => Object.keys(i.keys)), ds.dateField];
    for (const f of ds.sensitive) assert.equal(used.includes(f), false, f);
    // Ordinary by the owner's decision: prices and amounts, delivery addresses, the warehouse fields, country codes, the vendor.
    for (const f of ["Direct_Unit_Cost", "Unit_Cost_LCY", "Line_Amount", "Line_Discount_Amount", "Ship_to_Name", "Ship_to_Address", "Ship_to_City", "Ship_to_Post_Code", "warehouse_name", "warehouse_address", "Buy_from_Country_Region_Code", "Pay_to_Country_Region_Code", "Buy_from_Vendor_No", "Buy_from_Vendor_Name", "Pay_to_Name"]) {
      assert.ok(ds.fields.includes(f) && !ds.sensitive.includes(f), `${f} is an ordinary reader field`);
    }
  });

  test("sensitiveFor: only the dataset's own flag; no other permission implies it, and it implies no other", () => {
    assert.equal(ds.sensitiveFlag, "purchaseOrdersSensitive");
    assert.equal(sensitiveFor({ sensitive: true, cost: true }, ds), false, "the sales/inventory sensitive flag");
    assert.equal(sensitiveFor({ customerLedgerSensitive: true }, ds), false, "the ledger's flag");
    assert.equal(sensitiveFor({ sensitive: true, cost: true, customerLedgerSensitive: true }, ds), false);
    assert.equal(sensitiveFor({ purchaseOrdersSensitive: "true" }, ds), false, "only the boolean true");
    assert.equal(sensitiveFor(null, ds), false);
    assert.equal(sensitiveFor({ purchaseOrdersSensitive: true }, ds), true);
    for (const other of ["sales", "inventory", "customerLedger", "receivingReport", "issuance"]) assert.equal(sensitiveFor({ purchaseOrdersSensitive: true }, DATASETS[other]), false, other);
    assert.equal(sensitiveFor({ sensitive: true }, DATASETS.sales), true, "unchanged for sales");
    assert.equal(sensitiveFor({ customerLedgerSensitive: true }, DATASETS.customerLedger), true, "unchanged for the ledger");
  });
});

describe("Configuration: FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS", () => {
  const R1 = guid(1), R2 = guid(2), R3 = guid(3), OUT = guid(9);
  const env = (extra) => baseEnv({ FABRIC_DATA_READER_OIDS: [R1, R2, R3].join(","), FABRIC_DATA_COST_READER_OIDS: R1, FABRIC_CUSTOMER_LEDGER_READER_OIDS: R2, FABRIC_CUSTOMER_LEDGER_SENSITIVE_OIDS: R2, ...extra });
  test("unset or empty: nobody; listed: lower-cased; each must be a reader; at most 50; no other setting changes", () => {
    const without = loadConfig(env({})).fabricData;
    for (const v of [undefined, ""]) assert.deepEqual(loadConfig(env({ FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS: v })).fabricData.purchaseOrdersSensitiveObjectIds, []);
    const cfg = loadConfig(env({ FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS: `${R3.toUpperCase()},${R1}` })).fabricData;
    assert.deepEqual(cfg.purchaseOrdersSensitiveObjectIds, [R3, R1]);
    for (const k of ["readerObjectIds", "costReaderObjectIds", "customerLedgerReaderObjectIds", "customerLedgerSensitiveObjectIds"]) assert.deepEqual(cfg[k], without[k], k);
    assert.throws(() => loadConfig(env({ FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS: OUT })), (e) => e instanceof ConfigError && /FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS must also be in FABRIC_DATA_READER_OIDS/.test(e.message));
    assert.throws(() => loadConfig(env({ FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS: "not-a-guid" })), ConfigError);
    const many = Array.from({ length: 51 }, (_, i) => guid(100 + i));
    assert.throws(() => loadConfig(baseEnv({ FABRIC_DATA_READER_OIDS: many.slice(0, 50).join(","), FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS: many.join(",") })), (e) => e instanceof ConfigError && /at most 50/.test(e.message));
    // (That the collection can never be the employee directory is checked in employees-config.test.js.)
  });

  test("grants: every reader gets the dataset; its sensitive flag only from its own list, never from the cost or ledger lists", () => {
    const tenantId = "11111111-1111-4111-8111-111111111111";
    const cfg = { readerObjectIds: [R1, R2, R3], costReaderObjectIds: [R1], customerLedgerReaderObjectIds: [R2], customerLedgerSensitiveObjectIds: [R2], purchaseOrdersSensitiveObjectIds: [R3] };
    const id = (oid, tid = tenantId) => ({ tenantId: tid, objectId: oid });
    assert.deepEqual(fabricSessionGrants(id(R1), cfg, tenantId), { datasets: ["sales", "inventory", PO, "salesOrders", "receivingReport", "issuance"], customerLedgerSensitive: false, purchaseOrdersSensitive: false, receivingReportSensitive: false, issuanceSensitive: false }, "a cost reader");
    assert.deepEqual(fabricSessionGrants(id(R2), cfg, tenantId), { datasets: ["sales", "inventory", "customerLedger", PO, "salesOrders", "receivingReport", "issuance"], customerLedgerSensitive: true, purchaseOrdersSensitive: false, receivingReportSensitive: false, issuanceSensitive: false }, "a ledger-sensitive reader");
    assert.deepEqual(fabricSessionGrants(id(R3), cfg, tenantId), { datasets: ["sales", "inventory", PO, "salesOrders", "receivingReport", "issuance"], customerLedgerSensitive: false, purchaseOrdersSensitive: true, receivingReportSensitive: false, issuanceSensitive: false });
    assert.deepEqual(fabricSessionGrants(id(OUT), cfg, tenantId), { datasets: [], customerLedgerSensitive: false, purchaseOrdersSensitive: false, receivingReportSensitive: false, issuanceSensitive: false });
    assert.deepEqual(fabricSessionGrants(id(R3, "22222222-2222-4222-8222-222222222222"), cfg, tenantId), { datasets: [], customerLedgerSensitive: false, purchaseOrdersSensitive: false, receivingReportSensitive: false, issuanceSensitive: false }, "another tenant: nothing");
    // On the sensitive list but no longer a reader: nothing at all.
    assert.deepEqual(fabricSessionGrants(id(R3), { ...cfg, readerObjectIds: [R1] }, tenantId), { datasets: [], customerLedgerSensitive: false, purchaseOrdersSensitive: false, receivingReportSensitive: false, issuanceSensitive: false });
    // The list missing from the config (older configs, tests): fails closed.
    assert.equal(fabricSessionGrants(id(R3), { readerObjectIds: [R3], costReaderObjectIds: [R3] }, tenantId).purchaseOrdersSensitive, false);
  });
});

// ---- The real app over fakes
let issuer, people;
const oids = (...ps) => ps.map((p) => p.oid).join(",");
before(async () => {
  issuer = await createTokenIssuer();
  people = {
    reader: issuer.person("Synthetic Reader"), costReader: issuer.person("Synthetic Cost Reader"), ledgerSensitive: issuer.person("Synthetic Ledger Sensitive"),
    poSensitive: issuer.person("Synthetic Purchasing Sensitive"), adminReader: issuer.person("Synthetic Admin Reader", { admin: true }),
    outsider: issuer.person("Synthetic Outsider"), jarcAdmin: issuer.person("Synthetic Jarc Admin", { admin: true })
  };
});
// costReader: sales/inventory sensitive. ledgerSensitive: a ledger reader with its sensitive field (and a cost reader).
// poSensitive: on the Purchase Orders sensitive list ONLY (not a cost reader, not on a ledger list).
const envFor = (extra = {}) => baseEnv({
  FABRIC_DATA_READER_OIDS: oids(people.reader, people.costReader, people.ledgerSensitive, people.poSensitive, people.adminReader),
  FABRIC_DATA_COST_READER_OIDS: oids(people.costReader, people.ledgerSensitive),
  FABRIC_CUSTOMER_LEDGER_READER_OIDS: oids(people.ledgerSensitive), FABRIC_CUSTOMER_LEDGER_SENSITIVE_OIDS: oids(people.ledgerSensitive),
  FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS: oids(people.poSensitive),
  ...extra
});
async function boot({ env = envFor(), rows = purchaseOrderRows(300), indexes = PO_INDEXES } = {}) {
  const fake = new FakeMongoClient();
  const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
  await connection.connect();
  await ensureDatabase(connection.db);
  const logger = { errors: [], warnings: [], error(...a) { this.errors.push(a.map(String).join(" ")); }, warn(...a) { this.warnings.push(a.map(String).join(" ")); } };
  const fabricLog = { lines: [], warn(...a) { this.lines.push(a.map(String).join(" ")); }, error(...a) { this.lines.push(a.map(String).join(" ")); } };
  const dataLayer = createDataLayer({ connection, logger, fileStore: new MemoryFileStore(), environment: "test" });
  const verify = createEntraVerifier({ ...issuer.config, keySet: issuer.keySet });
  // A copy the test may change (the lists are read on every request), to take a permission away while the app runs.
  // Every own property is copied with its enumerability: the connection string is a non-enumerable property (never in JSON or
  // logs), which a spread would drop. Only writability changes.
  const loaded = loadConfig(env).fabricData;
  const config = Object.create(Object.getPrototypeOf(loaded), Object.fromEntries(Object.entries(Object.getOwnPropertyDescriptors(loaded)).map(([k, d]) => [k, "value" in d ? { ...d, writable: true, configurable: true } : { ...d, configurable: true }])));
  const sales = [row({ Company: "TESTCO1", invoice_id: "1001", Line_No: 10000, invoice_date: new Date("2026-03-10T08:00:00Z"), landed_cost: "2.5" })];
  const fabricClient = new FabricFakeClient({ docs: sales, indexes: DEFAULT_INDEXES, inventory: { docs: inventoryRows(50), indexes: INVENTORY_INDEXES }, custLedger: { docs: ledgerRows(30) }, purchaseOrders: { docs: rows, indexes } });
  const stack = createFabricData({ config, logger: fabricLog, createClient: () => fabricClient });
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
  // An NDJSON answer (the export) with the person's session: the lines, or the JSON error body.
  const ndjson = async (person, p) => {
    assert.equal((await as(person, "GET", "/api/v1/me")).status, 200);
    const c = clients.get(person.name);
    const res = await fetch(url + p, { headers: { Cookie: [...c.cookies].map(([k, v]) => `${k}=${v}`).join("; "), Origin: issuer.config.appOrigin } });
    const text = await res.text(), streamed = (res.headers.get("content-type") || "").startsWith("application/x-ndjson");
    return { status: res.status, text, lines: streamed ? text.trim().split("\n").map((l) => JSON.parse(l)) : [], body: streamed ? null : JSON.parse(text) };
  };
  const close = async () => { app.locals.realtime?.closeAll(); await new Promise((resolve) => server.close(resolve)); await stack.close(); };
  return { url, app, as, ndjson, config, connection, fabricClient, rows, logger, fabricLog, close };
}
const get = (env, person, p) => env.as(person, "GET", `/api/v1/fabric${p}`);

describe("Session access (indexed, as production will be once its date index exists)", () => {
  let env;
  const WINDOW = "dateFrom=2026-01-01&dateTo=2026-03-31";
  before(async () => { env = await boot({ env: envFor({ FABRIC_UNINDEXED_SCAN_MAX: "100" }) }); });
  after(() => env.close());

  test("non-readers: 403 as for every Fabric dataset; nothing is read", async () => {
    const before = env.fabricClient.queries(COLLECTION).length;
    for (const person of [people.outsider, people.jarcAdmin]) for (const p of [`/${PO}/schema`, `/${PO}/records`, `/${PO}/records/${"a".repeat(24)}`]) {
      const res = await get(env, person, p);
      assert.deepEqual([res.status, code(res)], [403, "FABRIC_DATA_FORBIDDEN"], `${person.name} ${p}`);
      assert.equal(leaks(res.text), false);
    }
    assert.equal(env.fabricClient.queries(COLLECTION).length, before);
  });

  test("every reader: listed in /status and /features; schema with 91 fields and no sensitive one, whatever their other permissions", async () => {
    for (const person of [people.reader, people.costReader, people.ledgerSensitive, people.adminReader]) {
      const status = await get(env, person, "/status");
      assert.equal(status.status, 200);
      assert.ok(status.body.access.datasets.includes(PO), person.name);
      assert.equal(status.body.datasets.purchaseOrders.label, "Purchase Orders");
      assert.equal(status.body.datasets.purchaseOrders.mode, "indexed");
      assert.ok((await env.as(person, "GET", "/api/v1/features")).body.features.fabricData.datasets.includes(PO), person.name);
      const schema = await get(env, person, `/${PO}/schema`);
      assert.equal(schema.status, 200, schema.text);
      assert.deepEqual(schema.body.fields.map((f) => f.name), permittedFields(DATASETS[PO], false), person.name);
      assert.equal(schema.body.fields.some((f) => f.sensitive), false, person.name);
      assert.equal(schema.body.access.sensitive, false, `${person.name}: no other permission unlocks Purchase Orders' sensitive fields`);
      assert.deepEqual(schema.body.recordKey, ["Company", "Document_No", "Line_No"]);
      assert.deepEqual(schema.body.defaultColumns, DATASETS[PO].defaultColumns);
      for (const f of DATASETS[PO].sensitive) assert.equal(schema.text.includes(`"${f}"`), false, `${person.name}: ${f} is not named`);
    }
    // Their other datasets are as before: a cost reader still sees the sales sensitive fields, a plain reader does not.
    assert.ok((await get(env, people.costReader, "/sales/schema")).body.fields.some((f) => f.name === "landed_cost"));
    assert.equal((await get(env, people.reader, "/sales/schema")).body.fields.some((f) => f.name === "landed_cost"), false);
  });

  test("records for a reader: rows, prices and amounts included, cancelled rows included, never a sensitive value", async () => {
    for (const person of [people.reader, people.costReader, people.ledgerSensitive]) {
      const res = await get(env, person, `/${PO}/records?${WINDOW}&limit=200`);
      assert.equal(res.status, 200, res.text);
      assert.equal(res.body.items.length, 200);
      assert.deepEqual(res.body.fields, DATASETS[PO].defaultColumns);
      assert.equal(leaks(res.text), false, `${person.name}: no sensitive value in a page`);
      assert.equal(leaks(res.body.pagination.nextCursor ? Buffer.from(res.body.pagination.nextCursor, "base64url").toString() : ""), false, "nor in its cursor");
      const first = res.body.items[0].values;
      assert.match(first.Direct_Unit_Cost, /^\d+\.\d{2}$/, "unit cost: an ordinary field, exact decimal text");
      assert.match(first.Line_Amount, /^\d+\.\d{2}$/);
      assert.equal(typeof first.Cancelled, "boolean");
      assert.ok(res.body.items.some((i) => i.values.Status === "Cancelled"), "cancelled orders are included");
      assert.ok(res.body.items.some((i) => i.values.Cancelled === true), "cancelled lines are included");
    }
  });

  test("a reader asking for a sensitive field is answered exactly as for a name that doesn't exist: fields=, a filter parameter, sort=, advanced filter=, orderBy=, searchField= and /values", async () => {
    const swap = (text, f) => text.split(f).join("No_Such_Field");
    // filter= is base64url JSON (the session API's v1 filter model).
    const enc = (field) => Buffer.from(JSON.stringify({ v: 1, op: "and", items: [{ field, op: "eq", value: "x" }] })).toString("base64url");
    // The same filter on an ordinary field is accepted, so the refusals below are about the field, not the encoding.
    for (const p of [`/${PO}/records?${WINDOW}&filter=${enc("Status")}`, `/${PO}/values?field=Status&${WINDOW}&filter=${enc("Company")}`]) { const ok = await get(env, people.reader, p); assert.equal(ok.status, 200, `${p}: ${ok.text.slice(0, 200)}`); }
    // Each asks for the name n in one way; the answer for a sensitive name must be the answer for an unknown one, apart from the
    // name itself where the message repeats what was asked.
    const ASKS = [
      (n) => `/${PO}/records?${WINDOW}&fields=Company,${n}`, (n) => `/${PO}/records?${WINDOW}&${n}=x`, (n) => `/${PO}/records?${WINDOW}&sort=${n}`,
      (n) => `/${PO}/records?${WINDOW}&filter=${enc(n)}`, (n) => `/${PO}/records?${WINDOW}&orderBy=${n}:asc`, (n) => `/${PO}/records?${WINDOW}&q=abc&searchField=${n}`,
      (n) => `/${PO}/values?field=${n}`, (n) => `/${PO}/values?field=Status&${WINDOW}&filter=${enc(n)}`
    ];
    const before = env.fabricClient.queries(COLLECTION).length;
    for (const person of [people.reader, people.costReader, people.ledgerSensitive]) {
      for (const f of DATASETS[PO].sensitive) {
        for (const ask of ASKS) {
          const res = await get(env, person, ask(f));
          const unknown = await get(env, person, ask("No_Such_Field"));
          assert.deepEqual([res.status, code(res)], [400, "VALIDATION_ERROR"], `${person.name} ${ask(f)}`);
          assert.equal(unknown.status, 400, ask("No_Such_Field"));
          assert.notEqual(unknown.body.error.details?.reason, "encoding", `${ask("No_Such_Field")}: refused for the name, not for how it was sent`);
          assert.equal(swap(JSON.stringify(res.body.error), f), JSON.stringify(unknown.body.error), `${ask(f)}: the same answer (message and details) as an unknown name`);
          assert.equal(leaks(res.text), false);
        }
      }
    }
    assert.equal(env.fabricClient.queries(COLLECTION).length, before, "refused before any query");
    // The approved reader sees these fields, but still can't filter, order or search by them: the same answers again. (A value
    // list is "not available" for them rather than "unknown": the field is in their schema.)
    for (const f of ["Buy_from_Contact", "Assigned_User_ID", "Pay_to_City"]) {
      for (const ask of ASKS.slice(1, 6)) {
        const res = await get(env, people.poSensitive, ask(f));
        const unknown = await get(env, people.poSensitive, ask("No_Such_Field"));
        assert.deepEqual([res.status, swap(JSON.stringify(res.body.error), f)], [400, JSON.stringify(unknown.body.error)], ask(f));
      }
      const values = await get(env, people.poSensitive, `/${PO}/values?field=${f}`);
      assert.deepEqual([values.status, code(values)], [400, "VALIDATION_ERROR"], f);
      assert.equal(leaks(values.text), false);
    }
    // Searching for a sensitive value finds nothing: those fields are never searched.
    for (const q of [PO_SENSITIVE_MARKER, `${PO_SENSITIVE_MARKER}-Buy_from_Contact-1`, `${PO_SENSITIVE_MARKER.toLowerCase()}.buyfromcontactemail`, "example.invalid"]) {
      for (const person of [people.reader, people.poSensitive]) {
        const res = await get(env, person, `/${PO}/records?${WINDOW}&q=${encodeURIComponent(q)}`);
        assert.equal(res.status, 200, res.text);
        assert.equal(res.body.items.length, 0, `${person.name} q=${q}`);
      }
    }
  });

  test("the Purchase Orders sensitive reader: all 116 fields, 25 marked sensitive; values by fields=; still not filterable, sortable or searchable; no other dataset's sensitive fields", async () => {
    const schema = await get(env, people.poSensitive, `/${PO}/schema`);
    assert.equal(schema.status, 200, schema.text);
    assert.deepEqual(schema.body.fields.map((f) => f.name), PURCHASE_ORDER_FIELDS);
    assert.deepEqual(schema.body.fields.filter((f) => f.sensitive).map((f) => f.name), DATASETS[PO].sensitive);
    assert.equal(schema.body.access.sensitive, true);
    for (const f of schema.body.fields.filter((x) => x.sensitive)) assert.deepEqual([f.filterable, f.sortable, f.searchable], [false, false, false], f.name);
    assert.deepEqual(schema.body.defaultColumns, DATASETS[PO].defaultColumns, "none is shown until chosen");
    const res = await get(env, people.poSensitive, `/${PO}/records?${WINDOW}&limit=3&fields=${DATASETS[PO].sensitive.join(",")}`);
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(Object.keys(res.body.items[0].values), DATASETS[PO].sensitive);
    for (const [f, v] of Object.entries(res.body.items[0].values)) assert.match(v, new RegExp(`^${PO_SENSITIVE_MARKER}[-.]${f}[-.]\\d`, "i"), f);
    for (const f of ["Buy_from_Contact", "Assigned_User_ID", "Pay_to_City"]) {
      for (const q of [`${f}=x`, `sort=${f}`]) assert.deepEqual([(await get(env, people.poSensitive, `/${PO}/records?${WINDOW}&${q}`)).status], [400], q);
    }
    // Being on this list unlocks nothing else.
    const sales = await get(env, people.poSensitive, "/sales/schema");
    assert.equal(sales.body.fields.some((f) => f.sensitive), false);
    assert.equal(sales.body.access.sensitive, false);
    const ledger = await get(env, people.poSensitive, "/customerLedger/schema");
    assert.equal(ledger.status, 404, "not a ledger reader");
  });

  test("the record view: by id, with its Company + Document_No + Line_No key; sensitive fields only for the sensitive reader", async () => {
    const page = await get(env, people.reader, `/${PO}/records?${WINDOW}&limit=5&fields=Company,Document_No,Line_No`);
    for (const item of page.body.items) {
      const source = env.rows.find((r) => hex(r) === item.id);
      assert.deepEqual(item.values, { Company: source.Company, Document_No: source.Document_No, Line_No: source.Line_No });
      const plain = await get(env, people.reader, `/${PO}/records/${item.id}`);
      assert.equal(plain.status, 200, plain.text);
      assert.deepEqual(plain.body.record.key, item.values);
      assert.deepEqual(plain.body.record.fields.map((f) => f.name), permittedFields(DATASETS[PO], false));
      assert.equal(leaks(plain.text), false);
      for (const person of [people.costReader, people.ledgerSensitive]) assert.equal(leaks((await get(env, person, `/${PO}/records/${item.id}`)).text), false, person.name);
      const full = await get(env, people.poSensitive, `/${PO}/records/${item.id}`);
      assert.deepEqual(full.body.record.fields.map((f) => f.name), PURCHASE_ORDER_FIELDS);
      assert.equal(full.text.includes("never returned"), false, "a field the registry doesn't list is never served");
      const contact = full.body.record.fields.find((f) => f.name === "Buy_from_Contact");
      assert.equal(contact.value, source.Buy_from_Contact);
    }
    // The same order number exists in three companies with three lines each: nine different records.
    const same = await get(env, people.reader, `/${PO}/records?${WINDOW}&documentNo=${page.body.items[0].values.Document_No}&fields=Company,Document_No,Line_No`);
    assert.equal(same.body.items.length, 9);
    assert.equal(new Set(same.body.items.map((i) => `${i.values.Company}|${i.values.Line_No}`)).size, 9);
    assert.equal(new Set(same.body.items.map((i) => i.id)).size, 9);
    const unknown = await get(env, people.reader, `/${PO}/records/${"0".repeat(24)}`);
    assert.deepEqual([unknown.status, code(unknown)], [404, "FABRIC_RECORD_NOT_FOUND"]);
    assert.deepEqual([(await get(env, people.reader, `/${PO}/records/123`)).status], [400]);
  });

  test("cancelled orders and lines: shown, and filterable both ways", async () => {
    const inWindow = env.rows.filter((r) => dayOf(r.Order_Date) <= "2026-03-31");
    const ids = async (q) => { const res = await get(env, people.reader, `/${PO}/records?${WINDOW}&limit=200&fields=Status,Cancelled&${q}`); assert.equal(res.status, 200, res.text); return res.body.items; };
    const cancelledOrders = await ids("status=Cancelled");
    assert.deepEqual(cancelledOrders.map((i) => i.id).sort(), inWindow.filter((r) => r.Status === "Cancelled").map(hex).sort());
    assert.ok(cancelledOrders.length > 0 && cancelledOrders.every((i) => i.values.Status === "Cancelled"));
    const released = await ids("status=Released");
    assert.ok(released.length > 0 && released.every((i) => i.values.Status === "Released"));
    const cancelledLines = await ids("cancelled=true");
    assert.deepEqual(cancelledLines.map((i) => i.id).sort(), inWindow.filter((r) => r.Cancelled === true).map(hex).sort());
    const live = await ids("cancelled=false&status=Released");
    assert.deepEqual(live.map((i) => i.id).sort(), inWindow.filter((r) => r.Cancelled === false && r.Status === "Released").map(hex).sort());
    const values = await get(env, people.reader, `/${PO}/values?field=Status`);
    if (values.status === 200) assert.ok(values.body.values.some((v) => v.value === "Cancelled"), "Cancelled is one of the offered Status values");
    else assert.equal(values.status, 404, "the value picker is switched off in this configuration");
  });
});

describe("The session mount: saved filters and the complete export", () => {
  let env;
  before(async () => { env = await boot({ env: envFor({ FABRIC_UNINDEXED_SCAN_MAX: "100" }) }); });
  after(() => env.close());
  const SAVED = `/api/v1/fabric/saved-filters/${PO}`;
  const filterOf = (...items) => ({ v: 1, op: "and", items });
  const SENS = ["Buy_from_Contact", "Pay_to_City"];
  const named = (text) => SENS.some((f) => text.includes(f));

  test("saved filters: a sensitive column is kept only while its owner is approved, and dropped once the approval is removed; never a filter or a sort", async () => {
    const approved = people.poSensitive;
    // Never filterable or orderable, for anyone, and never named in the refusal.
    for (const person of [approved, people.reader, people.costReader]) {
      for (const state of [{ filter: filterOf({ field: SENS[0], op: "eq", value: "x" }) }, { orderBy: [[SENS[0], "asc"]] }]) {
        const res = await env.as(person, "POST", SAVED, { name: "Refused", state });
        assert.equal(res.status, 400, `${person.name}: ${res.text}`);
        assert.equal(named(res.text), false);
      }
    }
    // A reader's columns never include one: nothing sensitive is stored for them. No other permission stands in.
    for (const person of [people.reader, people.costReader, people.ledgerSensitive]) {
      const plain = await env.as(person, "POST", SAVED, { name: "Plain", state: { columns: ["Company", ...SENS, "Status"] } });
      assert.equal(plain.status, 201, plain.text);
      assert.deepEqual(plain.body.state.columns, ["Company", "Status"], person.name);
    }
    const stored = async () => JSON.stringify(await env.connection.db.collection("fabricSavedFilters").find({}).toArray());
    assert.equal(named(await stored()), false);
    // The approved reader keeps them as columns.
    const state = { columns: ["Company", "Document_No", ...SENS, "Status"], filter: filterOf({ field: "Status", op: "eq", value: "Released" }), orderBy: [["Order_Date", "desc"]] };
    const made = await env.as(approved, "POST", SAVED, { name: "With contacts", state });
    assert.equal(made.status, 201, made.text);
    assert.deepEqual(made.body.state.columns, state.columns);
    assert.deepEqual((await env.as(approved, "GET", SAVED)).body.items[0].state.columns, state.columns);
    // The approval is removed while the app runs (the list is read on every request).
    const list = env.config.purchaseOrdersSensitiveObjectIds;
    env.config.purchaseOrdersSensitiveObjectIds = [];
    try {
      const res = await env.as(approved, "GET", SAVED);
      assert.equal(res.status, 200, res.text);
      const [item] = res.body.items;
      assert.deepEqual(item.state.columns, ["Company", "Document_No", "Status"], "the sensitive columns are dropped at once");
      assert.deepEqual([item.state.filter, item.state.orderBy], [state.filter, state.orderBy], "the rest of the filter is theirs as before");
      assert.equal(named(res.text), false, "and are not named");
      assert.equal((await get(env, approved, `/${PO}/records?fields=Company,${SENS[0]}`)).status, 400, "nor readable");
      // Saving again stores only what they may see now, even when the request still names the columns.
      const saved = await env.as(approved, "PUT", `${SAVED}/${item.id}`, { state: { ...item.state, columns: state.columns } });
      assert.equal(saved.status, 200, saved.text);
      assert.deepEqual(saved.body.state.columns, ["Company", "Document_No", "Status"]);
      assert.equal(named(await stored()), false, "nothing sensitive is left in the stored filters");
    } finally { env.config.purchaseOrdersSensitiveObjectIds = list; }
  });

  test("the complete export with a session: more than 200 rows and more than one partition, every row once; filter= is accepted; sensitive fields only for the approved reader", async () => {
    const exportOf = async (person, query = "") => {
      for (let i = 0; i < 50; i += 1) { const r = await env.ndjson(person, `/api/v1/fabric/${PO}/export${query}`); if (r.status !== 429) return r; await new Promise((x) => setTimeout(x, 20)); }
      throw new Error("export slot never freed");
    };
    const recordsOf = (r) => r.lines.filter((l) => l.type === "record").map((l) => l.record);
    assert.ok(env.rows.length > 200, "more than the largest page");
    const all = await exportOf(people.reader);
    assert.equal(all.status, 200, all.text.slice(0, 200));
    assert.deepEqual(all.lines.at(-1), { type: "end", complete: true, count: env.rows.length });
    const ids = recordsOf(all).map((x) => x.id);
    assert.equal(new Set(ids).size, ids.length, "no record twice");
    assert.deepEqual([...ids].sort(), env.rows.map(hex).sort());
    assert.ok(all.lines.filter((l) => l.type === "partition" && !l.undated && l.count > 0).length > 1, "more than one partition");
    assert.ok(all.lines.some((l) => l.type === "checkpoint" && l.cursor), "a checkpoint inside a partition of more than 200 rows");
    assert.deepEqual(Object.keys(recordsOf(all)[0].values), DATASETS[PO].defaultColumns);
    assert.equal(leaks(all.text), false, "no sensitive value in records, checkpoints or cursors");
    // The session API's advanced filter is kept by the export.
    // The session API's advanced filter (base64url JSON, as on /records) is kept by the export.
    const released = await exportOf(people.reader, `?filter=${Buffer.from(JSON.stringify({ v: 1, op: "and", items: [{ field: "Status", op: "eq", value: "Released" }] })).toString("base64url")}`);
    assert.equal(released.status, 200, released.text.slice(0, 200));
    assert.equal(released.lines.at(-1).complete, true);
    assert.deepEqual(recordsOf(released).map((x) => x.id).sort(), env.rows.filter((r) => r.Status === "Released").map(hex).sort());
    // Sensitive fields: refused for every reader who is not on the dataset's own list, exported for the one who is.
    for (const person of [people.reader, people.costReader, people.ledgerSensitive]) {
      const refused = await exportOf(person, "?fields=Company,Buy_from_Contact");
      assert.deepEqual([refused.status, refused.body?.error?.code], [400, "VALIDATION_ERROR"], person.name);
      assert.equal(leaks(refused.text), false);
    }
    const allowed = await exportOf(people.poSensitive, "?fields=Company,Document_No,Buy_from_Contact");
    assert.equal(allowed.status, 200, allowed.text.slice(0, 200));
    assert.deepEqual(allowed.lines.at(-1), { type: "end", complete: true, count: env.rows.length });
    const byId = new Map(env.rows.map((r) => [hex(r), r]));
    for (const rec of recordsOf(allowed)) assert.equal(rec.values.Buy_from_Contact, byId.get(rec.id).Buy_from_Contact);
    assert.equal((await env.ndjson(people.outsider, `/api/v1/fabric/${PO}/export`)).status, 403, "not a reader");
  });
});

describe("Purchase Orders over the service (fixed clock, synthetic rows)", () => {
  // Months after the newest order in the fixture, as in production (the source's newest order date is well before today).
  const NOW = new Date("2026-12-17T10:00:00Z");
  const READER = Object.freeze({ datasets: new Set(DATASET_NAMES), sensitive: true, cost: true, customerLedgerSensitive: true, purchaseOrdersSensitive: false });
  const SENS = Object.freeze({ datasets: new Set(DATASET_NAMES), sensitive: false, customerLedgerSensitive: false, purchaseOrdersSensitive: true });
  const rejectsWith = (p, c) => assert.rejects(p, (e) => { assert.equal(e.code, c); return true; });
  function make({ indexes = PO_INDEXES, scanMax = "100", rows = purchaseOrderRows(300) } = {}) {
    const config = loadConfig(baseEnv({ FABRIC_UNINDEXED_SCAN_MAX: scanMax })).fabricData;
    const client = new FabricFakeClient({ docs: [row({ invoice_date: new Date("2026-03-10T00:00:00Z") })], indexes: DEFAULT_INDEXES, inventory: { docs: inventoryRows(20), indexes: INVENTORY_INDEXES }, purchaseOrders: { docs: rows, indexes } });
    const log = { lines: [], warn(...a) { this.lines.push(a.map(String).join(" ")); }, error(...a) { this.lines.push(a.map(String).join(" ")); } };
    const fabric = createFabricData({ config, logger: log, createClient: () => client, now: () => NOW });
    return { ...fabric, client, rows, log };
  }
  const walk = async (s, q, access = READER, opts = {}) => {
    const items = []; let cursor, pages = 0, first;
    do {
      const page = await s.service.listRecords(PO, { ...q, ...(cursor ? { cursor } : {}) }, access, opts);
      first ??= page;
      assert.equal(leaks(cursor || ""), false);
      items.push(...page.items); cursor = page.pagination.nextCursor; pages += 1;
      assert.ok(pages < 100);
    } while (cursor);
    return { items, pages, first };
  };
  const latestOf = (rows) => rows.reduce((m, r) => (r.Order_Date > m ? r.Order_Date : m), new Date(0));

  test("freshness: /status reports the source's newest order date as it is; the default window is the 30 days ending there, not at today", async () => {
    const s = make();
    try {
      const latest = latestOf(s.rows);
      assert.ok(NOW - latest > 200 * 86400000, "the fixture is months old, like the source");
      const status = await s.service.status(READER);
      assert.equal(status.datasets.purchaseOrders.mode, "indexed");
      assert.equal(status.datasets.purchaseOrders.latestDate, latest.toISOString());
      assert.equal(status.datasets.purchaseOrders.earliestDate, "2026-01-01T00:00:00.000Z");
      const page = await s.service.listRecords(PO, {}, READER);
      assert.deepEqual(page.window, { field: "Order_Date", dateFrom: dayOf(new Date(latest.getTime() - 29 * 86400000)), dateTo: dayOf(latest), defaulted: true });
      assert.ok(page.items.length > 0, "the default view is not empty although nothing is recent");
      // Newer rows appear as soon as the source has them: nothing is hard-coded.
      const newer = make({ rows: [...purchaseOrderRows(300), poRow({ Company: "TESTCO1", Document_No: "PO-90000", Line_No: 10000, Order_Date: new Date("2026-12-16T00:00:00Z"), Status: "Open", Cancelled: false })] });
      try {
        assert.equal((await newer.service.status(READER)).datasets.purchaseOrders.latestDate, "2026-12-16T00:00:00.000Z");
        assert.equal((await newer.service.listRecords(PO, {}, READER)).window.dateTo, "2026-12-16");
      } finally { await newer.close(); }
    } finally { await s.close(); }
  });

  test("a future-dated order never moves the default window or the stated latest date into the future; explicit dates still reach it", async () => {
    const future = poRow({ Company: "TESTCO1", Document_No: "PO-90001", Line_No: 10000, Order_Date: new Date("2031-05-05T00:00:00Z"), Status: "Open", Cancelled: false });
    for (const [label, opts] of [["indexed", {}], ["small mode", { indexes: ID_ONLY, scanMax: "20000" }]]) {
      const base = purchaseOrderRows(300), latest = latestOf(base);
      const s = make({ rows: [...base, future], ...opts });
      try {
        const status = (await s.service.status(READER)).datasets.purchaseOrders;
        assert.equal(status.latestDate, "2031-05-05T00:00:00.000Z", `${label}: the source's latest date is reported as it is`);
        assert.equal(status.latestDateNotAfterToday, latest.toISOString(), `${label}: and the latest one that is not after today`);
        assert.equal(status.earliestDate, "2026-01-01T00:00:00.000Z");
        // The stale-source behaviour is kept: the 30 days ending at the latest order date that is not after today.
        const page = await s.service.listRecords(PO, { dateFrom: dayOf(new Date(latest.getTime() - 29 * 86400000)), dateTo: dayOf(latest), limit: "200" }, READER);
        const byDefault = await s.service.listRecords(PO, { limit: "200" }, READER);
        if (label === "indexed") {
          assert.deepEqual(byDefault.window, { field: "Order_Date", dateFrom: dayOf(new Date(latest.getTime() - 29 * 86400000)), dateTo: dayOf(latest), defaulted: true });
          assert.deepEqual(byDefault.items.map((i) => i.id), page.items.map((i) => i.id));
          assert.ok(byDefault.items.length > 0 && !byDefault.items.some((i) => i.id === hex(future)));
        }
        const reached = await s.service.listRecords(PO, { dateFrom: "2031-05-01", dateTo: "2031-05-31" }, READER);
        assert.deepEqual(reached.items.map((i) => i.id), [hex(future)], `${label}: explicit dates reach it`);
        assert.equal((await s.service.listRecords(PO, { dateFrom: "2031-05-01" }, READER)).items.length, 1, "so does dateFrom alone");
      } finally { await s.close(); }
    }
    // Nothing but future-dated rows: no date is stated, and the default window ends today (it is empty rather than in the future).
    const only = make({ rows: [future] });
    try {
      const status = (await only.service.status(READER)).datasets.purchaseOrders;
      assert.deepEqual([status.latestDate, status.latestDateNotAfterToday], ["2031-05-05T00:00:00.000Z", null]);
      const page = await only.service.listRecords(PO, {}, READER);
      assert.deepEqual([page.window.dateTo, page.items.length], [dayOf(NOW), 0]);
    } finally { await only.close(); }
    // The other datasets' /status is unchanged: the key exists for this dataset only.
    const plain = make();
    try {
      const status = await plain.service.status(READER);
      assert.equal(status.datasets.purchaseOrders.latestDateNotAfterToday, status.datasets.purchaseOrders.latestDate, "nothing in the future: the same date");
      for (const name of ["sales", "inventory"]) assert.equal(Object.hasOwn(status.datasets[name], "latestDateNotAfterToday"), false, name);
    } finally { await plain.close(); }
  });

  test("an order date of 0001-01-01 (Business Central's blank; none exist today) is shown as blank and is never the earliest date", async () => {
    const blankDate = new Date(Date.UTC(2000, 0, 1)); blankDate.setUTCFullYear(1);
    const blank = poRow({ Company: "TESTCO1", Document_No: "PO-90002", Line_No: 10000, Order_Date: blankDate, Status: "Open", Cancelled: false });
    for (const [label, opts] of [["indexed", {}], ["small mode", { indexes: ID_ONLY, scanMax: "20000" }]]) {
      const s = make({ rows: [...purchaseOrderRows(300), blank], ...opts });
      try {
        for (let i = 0; i < 2; i += 1) {
          const status = (await s.service.status(READER)).datasets.purchaseOrders;
          assert.deepEqual([status.earliestDate, status.latestDate], ["2026-01-01T00:00:00.000Z", "2026-04-26T00:00:00.000Z"], `${label}: the earliest REAL order date`);
        }
        const record = await s.service.getRecord(PO, blank._id, READER);
        assert.equal(record.record.fields.find((f) => f.name === "Order_Date").value, null, `${label}: never shown as year 1`);
        // The sort and index contract is untouched: the row keeps its stored place, so a window over year 1 still reaches it
        // (shown blank), and the default window is where it was.
        const old = await s.service.listRecords(PO, { dateFrom: "0001-01-01", dateTo: "0001-01-31", fields: "Company,Document_No,Order_Date" }, READER);
        assert.deepEqual(old.items.map((i) => [i.id, i.values.Order_Date]), [[hex(blank), null]]);
        if (label === "indexed") assert.equal((await s.service.listRecords(PO, {}, READER)).window.dateTo, "2026-04-26");
      } finally { await s.close(); }
    }
    // Nothing but blank dates: no date at all is reported.
    const only = make({ rows: [blank] });
    try {
      const status = (await only.service.status(READER)).datasets.purchaseOrders;
      assert.deepEqual([status.earliestDate, status.latestDate, status.latestDateNotAfterToday], [null, null, null]);
    } finally { await only.close(); }
  });

  test("with the date index only: data is served and only sort=docNo answers 503, but index health still says index_missing and Fabric is degraded", async () => {
    const s = make({ indexes: PO_INDEXES.filter((i) => i.name !== "fabric_purchaseorders_doc") });
    try {
      const page = await s.service.listRecords(PO, { limit: "200" }, READER);
      assert.deepEqual([page.mode, page.items.length > 0], ["indexed", true]);
      assert.ok((await s.values.list(PO, { field: "Status" }, READER)).values.length > 0, "value lists are served too");
      assert.equal((await s.service.getRecord(PO, s.rows[0]._id, READER)).record.id, hex(s.rows[0]));
      await assert.rejects(s.service.listRecords(PO, { sort: "docNo", company: "TESTCO1" }, READER), (e) => e.status === 503 && e.code === "FABRIC_INDEX_REQUIRED" && e.details.missingIndexes.length === 1 && e.details.missingIndexes[0].name === "fabric_purchaseorders_doc");
      const status = (await s.service.status(READER)).datasets.purchaseOrders;
      assert.deepEqual([status.available, status.mode, status.missingIndexes.map((m) => m.name)], [true, "indexed", ["fabric_purchaseorders_doc"]]);
      const snap = await s.health.snapshot();
      assert.equal(snap.datasets.purchaseOrders.state, "index_missing", "a sort without its index: not healthy, although data is served");
      assert.deepEqual(snap.datasets.purchaseOrders.requiredIndexes.map((r) => [r.name, r.present]), [["fabric_purchaseorders_date", true], ["fabric_purchaseorders_doc", false]]);
      assert.equal(overallStatus(snap, READER_DATASET_NAMES), "degraded");
      assert.equal(generalView(snap).status, "degraded", "for everyone, until BOTH indexes exist");
      assert.equal(s.client.calls.some((c) => /createIndex|dropIndex|insert|update|delete/i.test(c.op)), false);
      s.client.purchaseOrders.indexes = PO_INDEXES.map((i) => ({ ...i }));
      await s.health.tick();
      const healthy = await s.health.snapshot();
      assert.deepEqual([healthy.datasets.purchaseOrders.state, overallStatus(healthy, READER_DATASET_NAMES)], ["ok", "healthy"]);
    } finally { await s.close(); }
  });

  test("the date sort: keyset paging in both directions over every row, in index order, each row once; page sizes 200 (max), 37 and the default", async () => {
    const s = make();
    try {
      const all = { dateFrom: "2026-01-01", dateTo: "2026-03-31" }; // 90 days: inside the 92-day limit
      const expected = s.rows.filter((r) => dayOf(r.Order_Date) <= "2026-03-31");
      for (const [dir, sign] of [["desc", -1], ["asc", 1]]) for (const limit of ["200", "37", undefined]) {
        const out = await walk(s, { ...all, dir, fields: "Company,Document_No,Line_No", ...(limit ? { limit } : {}) });
        assert.deepEqual(out.items.map((i) => i.id), [...expected].sort(dateOrder(sign)).map(hex), `${dir} limit ${limit}`);
        assert.ok(out.pages >= Math.ceil(expected.length / Number(limit || 100)) && out.pages > 1, `${dir} limit ${limit}: more than one page`);
        assert.equal(new Set(out.items.map((i) => i.id)).size, expected.length);
      }
      await rejectsWith(s.service.listRecords(PO, { ...all, limit: "201" }, READER), "VALIDATION_ERROR");
      await rejectsWith(s.service.listRecords(PO, { dateFrom: "2026-01-01", dateTo: "2026-04-30" }, READER), "VALIDATION_ERROR");
      // Every query was hinted with the date index: no unindexed read of a collection over the scan limit.
      const queries = s.client.queries(COLLECTION).filter((c) => c.op === "aggregate" && c.options.hint !== "_id_");
      assert.ok(queries.length > 0 && queries.every((c) => c.options.hint === "fabric_purchaseorders_date"));
    } finally { await s.close(); }
  });

  test("the docNo sort: per company, no date window, in key order both ways; needs a company; a cursor is bound to its company", async () => {
    const s = make();
    try {
      for (const company of ["TESTCO1", "TESTCO3"]) {
        const mine = s.rows.filter((r) => r.Company === company);
        const key = (a, b) => cmpV(a.Document_No, b.Document_No) || a.Line_No - b.Line_No || cmpV(hex(a), hex(b));
        for (const [dir, sign] of [["asc", 1], ["desc", -1]]) {
          const out = await walk(s, { sort: "docNo", dir, company, limit: "40", fields: "Company,Document_No,Line_No" });
          assert.deepEqual(out.items.map((i) => i.id), [...mine].sort((a, b) => sign * key(a, b)).map(hex), `${company} ${dir}`);
          assert.deepEqual([out.first.window.all, out.first.window.dateFrom, out.first.window.dateTo], [true, null, null], "no date window in this sort");
        }
      }
      await rejectsWith(s.service.listRecords(PO, { sort: "docNo" }, READER), "VALIDATION_ERROR");
      const first = await s.service.listRecords(PO, { sort: "docNo", company: "TESTCO1", limit: "5" }, READER);
      await rejectsWith(s.service.listRecords(PO, { sort: "docNo", company: "TESTCO2", limit: "5", cursor: first.pagination.nextCursor }, READER), "VALIDATION_ERROR");
      const queries = s.client.queries(COLLECTION).filter((c) => c.op === "aggregate" && c.options.hint !== "_id_");
      assert.ok(queries.length > 0 && queries.every((c) => c.options.hint === "fabric_purchaseorders_doc"));
      // Without the optional docNo index: a clear 503 naming only that index, before any query; the date sort still works.
      const dateOnly = make({ indexes: PO_INDEXES.filter((i) => i.name !== "fabric_purchaseorders_doc") });
      try {
        const before = dateOnly.client.queries(COLLECTION).length;
        await assert.rejects(dateOnly.service.listRecords(PO, { sort: "docNo", company: "TESTCO1" }, READER), (e) => e.status === 503 && e.code === "FABRIC_INDEX_REQUIRED" && e.details.missingIndexes.map((m) => m.name).join() === "fabric_purchaseorders_doc");
        assert.equal(dateOnly.client.queries(COLLECTION).length, before);
        assert.equal((await dateOnly.service.listRecords(PO, {}, READER)).mode, "indexed");
      } finally { await dateOnly.close(); }
    } finally { await s.close(); }
  });

  test("values: Business Central's blank dates are null, decimals exact text, Cancelled a boolean, Line_No a number; filters and search", async () => {
    const s = make();
    try {
      const win = { dateFrom: "2026-01-01", dateTo: "2026-03-31", limit: "200" };
      const out = await walk(s, { ...win, fields: "Company,Document_No,Line_No,Order_Date,Due_Date,Pmt_Discount_Date,Expected_Receipt_Date_line,Quantity,Direct_Unit_Cost,Line_Amount,Cancelled" });
      for (const item of out.items) {
        const src = s.rows.find((r) => hex(r) === item.id), v = item.values;
        assert.equal(v.Order_Date, src.Order_Date.toISOString());
        assert.equal(v.Due_Date, src.Due_Date.getUTCFullYear() === 1 ? null : src.Due_Date.toISOString());
        assert.equal(v.Pmt_Discount_Date, null);
        assert.equal(v.Expected_Receipt_Date_line, src.Expected_Receipt_Date_line.getUTCFullYear() === 1 ? null : src.Expected_Receipt_Date_line.toISOString());
        assert.deepEqual([v.Quantity, v.Direct_Unit_Cost, v.Line_Amount], [src.Quantity.toString(), src.Direct_Unit_Cost.toString(), src.Line_Amount.toString()]);
        assert.deepEqual([typeof v.Cancelled, typeof v.Line_No], ["boolean", "number"]);
      }
      assert.ok(out.items.some((i) => i.values.Due_Date === null) && out.items.some((i) => i.values.Due_Date !== null));
      const inWindow = s.rows.filter((r) => dayOf(r.Order_Date) <= "2026-03-31");
      const ids = async (q) => (await walk(s, { ...win, ...q, fields: "Company" })).items.map((i) => i.id).sort();
      const want = (pred) => inWindow.filter(pred).map(hex).sort();
      assert.deepEqual(await ids({ company: "TESTCO2" }), want((r) => r.Company === "TESTCO2"));
      assert.deepEqual(await ids({ vendorNo: "VEND002" }), want((r) => r.Buy_from_Vendor_No === "VEND002"));
      assert.deepEqual(await ids({ documentNo: "PO-00003" }), want((r) => r.Document_No === "PO-00003"));
      assert.deepEqual(await ids({ itemNo: "ITEM-004" }), want((r) => r.No_line === "ITEM-004"));
      assert.deepEqual(await ids({ locationCode: "WH2" }), want((r) => r.Location_Code_line === "WH2"));
      assert.deepEqual(await ids({ currencyCode: "USD" }), want((r) => r.Currency_Code === "USD"));
      assert.deepEqual(await ids({ q: "PO-00003" }), want((r) => r.Document_No.startsWith("PO-00003")));
      assert.deepEqual(await ids({ q: "Synthetic Vendor 3" }), want((r) => r.Buy_from_Vendor_Name.includes("Synthetic Vendor 3")));
    } finally { await s.close(); }
  });

  test("sensitive fields are never filterable, orderable or searchable, even for the sensitive reader; columns only with the permission", async () => {
    const s = make();
    try {
      const win = { dateFrom: "2026-01-01", dateTo: "2026-03-31" };
      const enc = (model) => Buffer.from(JSON.stringify({ v: 1, ...model })).toString("base64url");
      for (const access of [READER, SENS]) for (const f of DATASETS[PO].sensitive) {
        await rejectsWith(s.service.listRecords(PO, { ...win, [f]: "x" }, access), "VALIDATION_ERROR");
        await rejectsWith(s.service.listRecords(PO, { ...win, sort: f }, access), "VALIDATION_ERROR");
        await rejectsWith(s.service.listRecords(PO, { ...win, filter: enc({ op: "and", items: [{ field: f, op: "eq", value: "x" }] }) }, access, { advanced: true }), "VALIDATION_ERROR");
        await rejectsWith(s.service.listRecords(PO, { ...win, orderBy: `${f}:asc` }, access, { advanced: true }), "VALIDATION_ERROR");
        await rejectsWith(s.service.listRecords(PO, { ...win, searchField: f, q: PO_SENSITIVE_MARKER }, access, { advanced: true }), "VALIDATION_ERROR");
        await rejectsWith(s.values.list(PO, { field: f }, access), "VALIDATION_ERROR");
        const listed = s.service.schema(PO, access, { advanced: true }).fields.find((x) => x.name === f);
        if (access === READER) assert.equal(listed, undefined, `${f}: not even listed without the permission`);
        else assert.deepEqual([listed.sensitive, listed.filterable, listed.sortable, listed.searchable, listed.operators.length, listed.orderable, listed.valueSource], [true, false, false, false, 0, false, "none"], f);
      }
      for (const f of DATASETS[PO].sensitive) await rejectsWith(s.service.listRecords(PO, { ...win, fields: `Company,${f}` }, READER), "VALIDATION_ERROR");
      const shown = await s.service.listRecords(PO, { ...win, fields: `Company,${DATASETS[PO].sensitive.join(",")}`, limit: "3" }, SENS);
      assert.equal(leaks(shown.items), true, "the sensitive reader gets the values as columns");
      // Nothing a reader is sent ever carries one: pages, records, cursors, value lists, and the queries themselves.
      const plain = make();
      try {
        const page = await walk(plain, { ...win, limit: "200", q: "Synthetic" });
        assert.equal(leaks(page.items), false);
        assert.equal(leaks(await plain.service.getRecord(PO, plain.rows[0]._id, READER)), false);
        for (const field of ["Status", "Buy_from_Vendor_Name", "Document_No"]) assert.equal(leaks(await plain.values.list(PO, { field, ...(field === "Status" ? {} : { q: "S" }) }, READER).catch((e) => e.code)), false, field);
        const text = JSON.stringify(plain.client.pipelines);
        for (const f of DATASETS[PO].sensitive) assert.equal(text.includes(`"${f}"`), false, `${f} is never projected, matched or sorted for a reader`);
      } finally { await plain.close(); }
    } finally { await s.close(); }
  });

  test("without the date index (over the scan limit, only _id): 503 FABRIC_INDEX_REQUIRED before any query; System Health degraded for everyone; nothing is created", async () => {
    const s = make({ indexes: ID_ONLY });
    try {
      for (const q of [{}, { dateFrom: "2026-01-01", dateTo: "2026-01-31" }, { sort: "docNo", company: "TESTCO1" }]) {
        await assert.rejects(s.service.listRecords(PO, q, READER), (e) => e.status === 503 && e.code === "FABRIC_INDEX_REQUIRED" && e.details.missingIndexes.every((m) => m.name.startsWith("fabric_purchaseorders_")) && !leaks(e.message) && !leaks(e.details));
      }
      await rejectsWith(s.values.list(PO, { field: "Status" }, READER), "FABRIC_INDEX_REQUIRED");
      assert.deepEqual(s.client.queries(COLLECTION), [], "no unindexed query was sent");
      const status = await s.service.status(READER);
      assert.deepEqual([status.datasets.purchaseOrders.mode, status.datasets.purchaseOrders.reason, status.datasets.purchaseOrders.latestDate], ["unavailable", "FABRIC_INDEX_REQUIRED", null]);
      assert.deepEqual(status.datasets.purchaseOrders.missingIndexes.map((m) => m.name), ["fabric_purchaseorders_date", "fabric_purchaseorders_doc"]);
      assert.equal(status.available, true, "the other datasets keep working");
      assert.equal((await s.service.listRecords("inventory", {}, READER)).mode, "indexed");
      const snap = await s.health.snapshot();
      assert.equal(snap.datasets.purchaseOrders.state, "index_missing");
      assert.deepEqual(snap.datasets.purchaseOrders.requiredIndexes.map((r) => [r.name, r.present]), [["fabric_purchaseorders_date", false], ["fabric_purchaseorders_doc", false]]);
      assert.deepEqual([snap.datasets.sales.state, snap.datasets.inventory.state], ["ok", "ok"]);
      // An every-reader dataset: its missing index degrades the general status too (unlike the customer ledger's).
      assert.equal(overallStatus(snap, READER_DATASET_NAMES), "degraded");
      assert.deepEqual(generalView(snap), { detail: false, status: "degraded", checkedAt: snap.checkedAt });
      const detail = detailedView(snap);
      assert.deepEqual(Object.keys(detail.datasets), ["sales", "inventory", PO, "salesOrders", "receivingReport", "issuance"]);
      assert.equal(detail.status, "degraded");
      assert.equal(detail.datasets.purchaseOrders.label, "Purchase Orders");
      assert.deepEqual(detail.datasets.purchaseOrders.requiredIndexes[0].keys, { Order_Date: -1, Company: 1, Document_No: 1, Line_No: 1, _id: 1 });
      assert.deepEqual(s.log.lines.filter((l) => l.startsWith("[fabric] index health:")), ["[fabric] index health: purchaseOrders index_missing (mode unavailable; missing fabric_purchaseorders_date, fabric_purchaseorders_doc)"]);
      assert.equal(s.client.calls.some((c) => /createIndex|dropIndex|insert|update|delete/i.test(c.op)), false, "read-only: the app never creates the index");
      // Once the owner creates the indexes it serves, with no restart.
      s.client.purchaseOrders.indexes = PO_INDEXES.map((i) => ({ ...i }));
      await s.health.tick();
      assert.equal((await s.health.snapshot()).datasets.purchaseOrders.state, "ok");
    } finally { await s.close(); }
  });

  test("small mode (a collection under the scan limit with only _id): served without the index and without a window, as for the other datasets", async () => {
    const s = make({ indexes: ID_ONLY, scanMax: "20000", rows: purchaseOrderRows(90) });
    try {
      const page = await s.service.listRecords(PO, { limit: "200" }, READER);
      assert.equal(page.mode, "small");
      assert.equal(page.items.length, 90);
      assert.equal(leaks(page), false);
      assert.equal((await s.health.snapshot()).datasets.purchaseOrders.state, "small_mode");
    } finally { await s.close(); }
  });

  test("logging: no log line ever carries a field value (vendor, order number, contact), in success or failure", async () => {
    const s = make();
    try {
      await walk(s, { dateFrom: "2026-01-01", dateTo: "2026-03-31", limit: "200", q: "Synthetic" }, SENS);
      await s.service.getRecord(PO, s.rows[0]._id, SENS);
      await s.service.listRecords(PO, { fields: "Company,Buy_from_Contact" }, READER).catch(() => {});
      await s.service.listRecords(PO, { Buy_from_Contact: `${PO_SENSITIVE_MARKER}-Buy_from_Contact-1` }, READER).catch(() => {});
      s.client.failNext(Object.assign(new Error(`E11000 ${PO_SENSITIVE_MARKER}-Buy_from_Contact-1 VEND001 PO-00001`), { code: 50, codeName: "MaxTimeMSExpired" }));
      await s.service.listRecords(PO, { dateFrom: "2026-01-01", dateTo: "2026-01-31" }, SENS).catch(() => {});
      await s.health.snapshot(); await s.health.tick();
      const text = s.log.lines.join("\n");
      assert.equal(leaks(text), false);
      assert.doesNotMatch(text, /VEND\d{3}|PO-\d{5}|Synthetic Vendor|example\.invalid|TESTCO\d/);
    } finally { await s.close(); }
  });
});

// ---- The export, on the shared Fabric router with the caller's access injected as the session and token mounts do
describe("Complete export (GET /purchaseOrders/export)", () => {
  const NOW = new Date("2026-12-17T10:00:00Z");
  const ROWS = purchaseOrderRows(900);
  const SESSION = Object.freeze({ datasets: new Set(DATASET_NAMES), sensitive: true, cost: true, customerLedgerSensitive: true, purchaseOrdersSensitive: false, via: "session", actorId: "u1" });
  const SESSION_SENS = Object.freeze({ ...SESSION, sensitive: false, cost: false, customerLedgerSensitive: false, purchaseOrdersSensitive: true, actorId: "u2" });
  const servers = [];
  after(async () => { for (const s of servers) await new Promise((r) => s.close(r)); });
  async function stack({ rows = ROWS, access = SESSION } = {}) {
    const config = loadConfig(baseEnv({ FABRIC_UNINDEXED_SCAN_MAX: "100" })).fabricData;
    const client = new FabricFakeClient({ docs: [], indexes: DEFAULT_INDEXES, purchaseOrders: { docs: rows, indexes: PO_INDEXES } });
    const fabric = createFabricData({ config, logger: { warn() {}, error() {} }, createClient: () => client, now: () => NOW });
    const app = express();
    let current = access;
    app.use("/fabric", (req, res, next) => { req.fabricAccess = current; next(); }, fabricDataRouter({ service: fabric.service, logger: { error() {} }, limiter: fabricLimiter({ perWindow: 100000 }), exportSlots: new ExportSlots(FABRIC_EXPORT_CAPS) }));
    const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    servers.push(server);
    return { url: `http://127.0.0.1:${server.address().port}/fabric`, client, fabric, setAccess: (a) => { current = a; } };
  }
  // Reads an NDJSON export; stopWhen(line, records): abort right after a line for which it answers true.
  async function exportOf(url, { stopWhen = null } = {}) {
    const controller = new AbortController();
    const res = await fetch(url, { signal: controller.signal });
    const out = { status: res.status, headers: res.headers, lines: [], aborted: false };
    if (!res.headers.get("content-type")?.startsWith("application/x-ndjson")) { out.body = await res.json().catch(() => null); return out; }
    const decoder = new TextDecoder();
    let buffer = "", records = 0;
    try {
      for await (const chunk of res.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let nl;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = JSON.parse(buffer.slice(0, nl)); buffer = buffer.slice(nl + 1);
          out.lines.push(line);
          if (line.type === "record") records += 1;
          if (stopWhen?.(line, records)) { out.aborted = true; controller.abort(); throw new Error("stopped"); }
        }
      }
    } catch (error) { if (!out.aborted) throw error; }
    return out;
  }
  const records = (r) => r.lines.filter((l) => l.type === "record").map((l) => l.record);
  const endOf = (r) => (r.lines.at(-1)?.type === "end" ? r.lines.at(-1) : null);
  const qs = (o) => new URLSearchParams(o).toString();
  const idsOf = (docs) => docs.map(hex).sort();
  async function exportWhenFree(url, opts) {
    for (let i = 0; i < 50; i += 1) { const r = await exportOf(url, opts); if (r.status !== 429) return r; await new Promise((x) => setTimeout(x, 20)); }
    throw new Error("export slot never freed");
  }

  test("full history with no dates: every row once, complete:true with the count, more than one page and more than one partition", async () => {
    const s = await stack();
    const r = await exportOf(`${s.url}/${PO}/export`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /^application\/x-ndjson; charset=utf-8/);
    const [start] = r.lines;
    assert.deepEqual([start.type, start.complete, start.fullHistory, start.dateFrom, start.dateTo], ["start", false, true, "2026-01-01", "2026-04-26"]);
    assert.deepEqual(endOf(r), { type: "end", complete: true, count: ROWS.length });
    assert.ok(ROWS.length > 100, "more rows than a default page");
    const got = records(r).map((x) => x.id);
    assert.equal(new Set(got).size, got.length, "no record twice");
    assert.deepEqual([...got].sort(), idsOf(ROWS), "exactly the source's rows: cancelled orders and lines included");
    const parts = r.lines.filter((l) => l.type === "partition");
    assert.ok(parts.filter((p) => !p.undated && p.count > 0).length > 1, "more than one dated partition (the fixture spans more than 92 days)");
    for (const p of parts.filter((x) => !x.undated)) assert.ok((Date.parse(p.dateTo) - Date.parse(p.dateFrom)) / 86400000 + 1 <= 92);
    assert.equal(parts.reduce((n, p) => n + p.count, 0), ROWS.length);
    assert.ok(r.lines.some((l) => l.type === "checkpoint" && l.cursor), "checkpoints inside a partition of more than 200 rows");
    // The /records item shape, the default columns, and no sensitive value.
    const page = await (await fetch(`${s.url}/${PO}/records?${qs({ dateFrom: "2026-01-01", dateTo: "2026-01-10", limit: "1" })}`)).json();
    assert.deepEqual(Object.keys(records(r)[0]), Object.keys(page.items[0]));
    assert.deepEqual(Object.keys(records(r)[0].values), DATASETS[PO].defaultColumns);
    assert.equal(leaks(r.lines), false, "no sensitive value anywhere in the export (records, checkpoints, cursors)");
    assert.ok(records(r).some((x) => x.values.Status === "Cancelled") && records(r).some((x) => x.values.Cancelled === true));
  });

  test("filters, fields and explicit dates are kept; a sensitive field is refused without the permission and exported with it", async () => {
    const s = await stack();
    const filtered = await exportOf(`${s.url}/${PO}/export?${qs({ company: "TESTCO2", status: "Released", fields: "Company,Document_No,Line_No,Status" })}`);
    assert.equal(endOf(filtered).complete, true);
    assert.deepEqual(records(filtered).map((x) => x.id).sort(), idsOf(ROWS.filter((d) => d.Company === "TESTCO2" && d.Status === "Released")));
    assert.deepEqual(Object.keys(records(filtered)[0].values), ["Company", "Document_No", "Line_No", "Status"]);
    const dated = await exportWhenFree(`${s.url}/${PO}/export?${qs({ dateFrom: "2026-02-01", dateTo: "2026-02-28" })}`);
    assert.equal(dated.lines[0].fullHistory, false);
    assert.deepEqual(records(dated).map((x) => x.id).sort(), idsOf(ROWS.filter((d) => dayOf(d.Order_Date) >= "2026-02-01" && dayOf(d.Order_Date) <= "2026-02-28")));
    for (const f of ["Buy_from_Contact", "Assigned_User_ID", "Pay_to_Address"]) {
      const refused = await exportOf(`${s.url}/${PO}/export?${qs({ fields: `Company,${f}` })}`);
      assert.deepEqual([refused.status, refused.body.error.code], [400, "VALIDATION_ERROR"], `${f}: the cost and ledger flags don't unlock it`);
      assert.equal(leaks(refused.body), false);
    }
    s.setAccess(SESSION_SENS);
    const allowed = await exportWhenFree(`${s.url}/${PO}/export?${qs({ fields: `Company,Document_No,Line_No,${DATASETS[PO].sensitive.join(",")}` })}`);
    assert.deepEqual(endOf(allowed), { type: "end", complete: true, count: ROWS.length });
    const byId = new Map(ROWS.map((d) => [hex(d), d]));
    for (const rec of records(allowed)) for (const f of DATASETS[PO].sensitive) assert.equal(rec.values[f], byId.get(rec.id)[f], f);
    // Their export without fields= is the default columns: still no sensitive value until chosen.
    assert.equal(leaks(records(await exportWhenFree(`${s.url}/${PO}/export?${qs({ dateFrom: "2026-01-01", dateTo: "2026-01-10" })}`))), false);
  });

  test("an interrupted export continues from the last checkpoint cursor and from resumeFrom; the union is the full set", async () => {
    const s = await stack();
    let mark = null;
    const first = await exportOf(`${s.url}/${PO}/export`, { stopWhen: (l, n) => { if (!mark && l.type === "checkpoint" && l.cursor && n >= 200) mark = n; return mark !== null && n >= mark + 7; } });
    assert.equal(first.aborted, true);
    assert.equal(endOf(first), null, "no end line: partial, and the client can tell");
    const checkpoint = first.lines.filter((l) => l.type === "checkpoint").at(-1);
    assert.ok(checkpoint.cursor && checkpoint.resumeFrom);
    assert.equal(leaks(Buffer.from(checkpoint.cursor, "base64url").toString()), false);
    const kept = first.lines.slice(0, first.lines.lastIndexOf(checkpoint)).filter((l) => l.type === "record").map((l) => l.record.id);
    const byCursor = await exportWhenFree(`${s.url}/${PO}/export?${qs({ cursor: checkpoint.cursor })}`);
    assert.equal(endOf(byCursor).complete, true);
    const union1 = [...kept, ...records(byCursor).map((x) => x.id)];
    assert.equal(new Set(union1).size, union1.length, "a cursor continues exactly: no duplicate");
    assert.deepEqual([...union1].sort(), idsOf(ROWS));
    const byDate = await exportWhenFree(`${s.url}/${PO}/export?${qs({ resumeFrom: checkpoint.resumeFrom })}`);
    assert.equal(endOf(byDate).complete, true);
    assert.deepEqual([...new Set([...kept, ...records(byDate).map((x) => x.id)])].sort(), idsOf(ROWS), "resumeFrom: nothing missing");
    for (const p of ["limit=5", "sort=docNo", "dir=asc"]) assert.equal((await exportWhenFree(`${s.url}/${PO}/export?${p}`)).status, 400, `${p} is refused, as for every dataset`);
  });

  test("rows identical in everything but _id, and rows without an order date, are each exported exactly once", async () => {
    const base = purchaseOrderRows(300);
    // 230 copies of one line (more than a page of 200: the position inside identical index keys is the _id), and four rows no
    // date window can match: null (twice, identical but for _id), not a date, and no Order_Date at all.
    const twins = Array.from({ length: 230 }, () => ({ ...base[4], _id: oid() }));
    const missing = { ...base[12], _id: oid() }; delete missing.Order_Date;
    const undated = [{ ...base[10], _id: oid(), Order_Date: null }, { ...base[10], _id: oid(), Order_Date: null }, { ...base[11], _id: oid(), Order_Date: "not a date" }, missing];
    const rows = [...base, ...twins, ...undated];
    const s = await stack({ rows });
    const r = await exportOf(`${s.url}/${PO}/export`);
    assert.deepEqual(endOf(r), { type: "end", complete: true, count: rows.length });
    const got = records(r);
    assert.equal(new Set(got.map((x) => x.id)).size, got.length, "no record twice");
    assert.deepEqual(got.map((x) => x.id).sort(), idsOf(rows), "none missing");
    const twinIds = new Set([hex(base[4]), ...twins.map(hex)]);
    const sameLine = got.filter((x) => twinIds.has(x.id));
    assert.equal(sameLine.length, 231);
    for (const x of sameLine) assert.deepEqual(x.values, sameLine[0].values, "identical but for the id");
    const last = r.lines.filter((l) => l.type === "partition").at(-1);
    assert.deepEqual([last.undated, last.count], [true, undated.length], "the rows without an order date come last, in their own partition");
    const undatedIds = new Set(undated.map(hex));
    assert.equal(got.filter((x) => undatedIds.has(x.id) && x.values.Order_Date === null).length, 3, "null and missing order dates are shown without a date");
    // A date window never reaches them; resumeFrom=undated returns exactly them.
    const dated = await exportWhenFree(`${s.url}/${PO}/export?${qs({ dateFrom: "2026-01-01", dateTo: "2026-12-31" })}`);
    assert.deepEqual(endOf(dated), { type: "end", complete: true, count: rows.length - undated.length });
    const only = await exportWhenFree(`${s.url}/${PO}/export?${qs({ resumeFrom: "undated" })}`);
    assert.deepEqual(records(only).map((x) => x.id).sort(), idsOf(undated));
    assert.equal(leaks(r.lines), false);
  });

  test("access to another dataset is not access to this one: 403 INSUFFICIENT_SCOPE on schema, records, record and export", async () => {
    const s = await stack({ access: Object.freeze({ datasets: new Set(["sales", "inventory"]), sensitive: true, via: "token", tokenId: "t1" }) });
    const before = s.client.queries(COLLECTION).length;
    for (const p of ["schema", "records", `records/${hex(ROWS[0])}`, "export"]) {
      const res = await fetch(`${s.url}/${PO}/${p}`);
      const body = await res.json();
      assert.deepEqual([res.status, body.error.code], [403, "INSUFFICIENT_SCOPE"], p);
      assert.equal(leaks(body), false);
    }
    assert.equal(s.client.queries(COLLECTION).length, before, "nothing was read");
  });
});

describe("System Health over HTTP: the missing Purchase Orders index", () => {
  let env;
  before(async () => { env = await boot({ env: envFor({ FABRIC_UNINDEXED_SCAN_MAX: "100" }), indexes: ID_ONLY }); });
  after(() => env.close());

  test("records answer 503 FABRIC_INDEX_REQUIRED naming the indexes; /status says so; the other datasets and the reader's status stay available", async () => {
    const before = env.fabricClient.queries(COLLECTION).length;
    for (const p of [`/${PO}/records`, `/${PO}/records?sort=docNo&company=TESTCO1`]) {
      const res = await get(env, people.reader, p);
      assert.deepEqual([res.status, code(res)], [503, "FABRIC_INDEX_REQUIRED"], p);
      assert.ok(res.body.error.details.missingIndexes.length > 0 && res.body.error.details.missingIndexes.every((m) => m.name.startsWith("fabric_purchaseorders_")), p);
      assert.equal(leaks(res.text), false);
    }
    assert.equal(env.fabricClient.queries(COLLECTION).length, before, "no unindexed query was sent");
    const status = await get(env, people.reader, "/status");
    assert.equal(status.body.available, true);
    assert.deepEqual([status.body.datasets.purchaseOrders.mode, status.body.datasets.purchaseOrders.reason], ["unavailable", "FABRIC_INDEX_REQUIRED"]);
    assert.deepEqual(status.body.datasets.purchaseOrders.missingIndexes.map((m) => m.name), ["fabric_purchaseorders_date", "fabric_purchaseorders_doc"]);
    assert.equal((await get(env, people.reader, "/inventory/records")).status, 200);
    assert.equal((await get(env, people.reader, `/${PO}/schema`)).status, 200, "the schema needs no query");
    assert.equal(env.fabricClient.calls.some((c) => /createIndex/i.test(c.op)), false);
  });

  test("System Health: degraded for an administrator who doesn't read Fabric (general view) and for one who does (detail naming the index)", async () => {
    const health = async (person) => (await env.as(person, "GET", "/api/v1/admin/system-health")).body.fabric;
    const general = await health(people.jarcAdmin);
    assert.deepEqual(Object.keys(general).sort(), ["checkedAt", "detail", "status"]);
    assert.equal(general.status, "degraded", "an every-reader dataset counts in the general status");
    assert.equal(JSON.stringify(general).includes("purchaseorders"), false, "the general view names nothing");
    const detail = await health(people.adminReader);
    assert.equal(detail.detail, true);
    assert.deepEqual(Object.keys(detail.datasets), ["sales", "inventory", PO, "salesOrders", "receivingReport", "issuance"]);
    assert.equal(detail.status, "degraded");
    assert.equal(detail.datasets.purchaseOrders.state, "index_missing");
    assert.deepEqual(detail.datasets.purchaseOrders.requiredIndexes.map((r) => [r.name, r.present]), [["fabric_purchaseorders_date", false], ["fabric_purchaseorders_doc", false]]);
    assert.deepEqual([detail.datasets.sales.state, detail.datasets.inventory.state], ["ok", "ok"]);
  });
});

// ---- The browser files in a vm (no DOM, no network)
describe("Frontend: the Purchase Orders tab", () => {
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
  const plain = (v) => JSON.parse(JSON.stringify(v));

  test("the tab: shown when /features lists the dataset, hidden otherwise (fails closed); its links open it", () => {
    const get = load();
    const tabs = (features) => panelFor(get, features).sections().map(([id]) => id).join(",");
    assert.equal(tabs({ read: true }), "inventory,sales", "an older server without the list: no Purchase Orders tab");
    assert.equal(tabs({ read: true, datasets: ["sales", "inventory"] }), "inventory,sales");
    assert.equal(tabs({ read: true, datasets: ["sales", "inventory", PO] }), `inventory,sales,${PO}`);
    assert.equal(tabs({ read: true, datasets: ["sales", "inventory", "customerLedger", PO] }), `inventory,sales,customerLedger,${PO}`);
    const shown = panelFor(get, { read: true, datasets: ["sales", "inventory", PO] });
    assert.match(shown.html(), /Purchase Orders/);
    const FabricDataPanel = get("FabricDataPanel");
    const route = FabricDataPanel.parsePath(`/fabric/${PO}`);
    assert.equal(route.view, PO);
    shown.applyRoute(route);
    assert.equal(shown.route.view, PO);
    const hidden = panelFor(get, { read: true, datasets: ["sales", "inventory"] });
    assert.doesNotMatch(hidden.html(), /Purchase Orders/);
    hidden.applyRoute(route);
    assert.notEqual(hidden.route.view, PO, "a Purchase Orders link opens the first tab they may see");
    assert.equal(get("EntraAuth").FABRIC_PATH.test(`/fabric/${PO}/records/${"a".repeat(24)}`), true);
    assert.equal(get("EntraAuth").FABRIC_PATH.test("/fabric/purchaseOrdersX"), false);
  });

  test("freshness: the latest order date in the source is stated from /status, and only for this dataset; nothing before the server answers", () => {
    const get = load();
    const panel = panelFor(get, { read: true, datasets: ["sales", "inventory", PO] });
    const x = panel.explorers[PO];
    assert.equal(x.freshnessText(), "", "no date yet: no line (never a guessed date)");
    panel.status = { available: true, datasets: { [PO]: { mode: "indexed", latestDate: "2026-02-03T00:00:00.000Z" }, sales: { mode: "indexed", latestDate: "2026-03-10T00:00:00.000Z" } }, access: { datasets: ["sales", "inventory", PO] } };
    assert.match(x.freshnessText(), /^Latest order date in the source: .*2026.* \(UTC\)$/);
    assert.match(x.freshnessText(), /\b0?3\b/, "the day the server reported");
    assert.match(x.freshnessHtml(), /^<span class="fabric-freshness" data-latest-date>Latest order date in the source: [^<]+<\/span>$/);
    assert.equal(panel.explorers.sales.freshnessText(), "", "other datasets are unchanged");
    panel.status = { available: true, datasets: { [PO]: { mode: "indexed", latestDate: "<img src=x>" } } };
    assert.equal(x.freshnessText(), "", "anything that isn't a date is not shown");
    // A future-dated order: the server also reports the latest date that is not after today, and that one is stated.
    panel.status = { available: true, datasets: { [PO]: { mode: "indexed", latestDate: "2031-05-05T00:00:00.000Z", latestDateNotAfterToday: "2026-02-03T00:00:00.000Z" } } };
    assert.match(x.freshnessText(), /^Latest order date in the source: .*2026.* \(UTC\)$/);
    assert.doesNotMatch(x.freshnessText(), /2031/, "never a date in the future");
    panel.status = { available: true, datasets: { [PO]: { mode: "indexed", latestDate: "2031-05-05T00:00:00.000Z", latestDateNotAfterToday: null } } };
    assert.equal(x.freshnessText(), "", "only future-dated orders: no line rather than a future date");
  });

  test("field metadata: a label and one group for every served field; the line flag is told apart from the order's status; nothing about visibility", () => {
    const M = load()("FabricFieldMeta");
    assert.deepEqual([...M.verified(PO)].sort(), [...PURCHASE_ORDER_FIELDS].sort());
    assert.equal(new Set(M.verified(PO)).size, PURCHASE_ORDER_FIELDS.length);
    assert.deepEqual(plain(M.recordKey(PO)), ["Company", "Document_No", "Line_No"]);
    assert.deepEqual(["Document_No", "Order_Date", "Status", "Cancelled"].map((f) => M.label(PO, f)), ["Order no.", "Order date", "Status", "Line cancelled"]);
    assert.equal(M.format(true, "bool", "Cancelled").text, "Yes");
    assert.equal(M.format(null, "date", "Due_Date").text, "—");
    // arrange() places only what the server returned: a reader's response has no sensitive field, so none is drawn.
    const readerFields = permittedFields(DATASETS[PO], false);
    const placed = M.arrange(PO, readerFields).flatMap((g) => g.fields.map((f) => (typeof f === "string" ? f : f.name)));
    assert.deepEqual([...placed].sort(), [...readerFields].sort());
    for (const f of DATASETS[PO].sensitive) assert.equal(placed.includes(f), false, f);
  });

  test("no export button, and no sensitive field name anywhere in the explorer, panel or record view", () => {
    for (const f of ["FabricExplorer.js", "FabricDataPanel.js", "FabricRecordView.js", "FabricObjects.js", "FabricApiPanel.js", "SystemHealthPanel.js"]) {
      const text = fs.readFileSync(path.join(ASSETS, f), "utf8");
      for (const name of DATASETS[PO].sensitive) assert.equal(text.includes(name), false, `${f} doesn't name ${name}`);
    }
    const get = load();
    const html = panelFor(get, { read: true, datasets: ["sales", "inventory", PO] }).html();
    assert.doesNotMatch(html, /\/export\b|data-action="[^"]*export/i, "no export control in the Fabric Data screen");
    // The API documentation names the restricted fields exactly as the server lists them, and nowhere else.
    assert.deepEqual(plain(get("FabricApiDocs").RESTRICTED[PO]), DATASETS[PO].sensitive);
    assert.match(fs.readFileSync(path.join(ASSETS, "SystemHealthPanel.js"), "utf8"), /FactPurchaseOrders/, "System Health can say which collection needs its index");
  });

  test("API keys: Purchase Orders is offered only when the server says so, and is never ticked by default", () => {
    const get = load();
    const panel = panelFor(get, { read: true, apiAdmin: true, apiTokens: true, datasets: ["sales", "inventory", PO] });
    assert.ok(panel.api);
    assert.deepEqual(plain(panel.api.datasetScopes.map(([ds]) => ds)), ["sales", "inventory"], "before the list answers: not offered");
    let html = "";
    panel.api.view.overlay = (h) => { html = h; };
    panel.api.focus = () => {};
    panel.api.issuable = { sensitive: true, customerLedger: false, customerLedgerSensitive: false, purchaseOrders: true, purchaseOrdersSensitive: false };
    assert.deepEqual(plain(panel.api.datasetScopes.map(([ds]) => ds)), ["sales", "inventory", PO]);
    panel.api.showCreate();
    assert.match(html, /name="ds-purchaseOrders" value="purchaseOrders" >/, "offered, not checked");
    assert.match(html, /name="ds-sales" value="sales" checked/);
    assert.match(html, /fabric\.purchaseOrders\.read/);
    assert.doesNotMatch(html, /name="poSensitive"/, "the sensitive box only for someone on the sensitive list");
    panel.api.issuable = { ...panel.api.issuable, purchaseOrdersSensitive: true };
    panel.api.showCreate();
    assert.match(html, /name="poSensitive" >/, "offered, not checked");
    assert.match(html, /fabric\.purchaseOrders\.sensitive\.read/);
    assert.deepEqual(plain(get("FabricApiPanel").DEFAULT_DATASETS), ["sales", "inventory"]);
  });
});
