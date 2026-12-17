// Fabric Data: the Sales Orders dataset (salesOrders → FactSalesOrders), one row per sales order LINE.
//   - every Fabric reader reads it (audience "readers"); customer names and numbers, selling prices and amounts are ordinary
//     fields; the dataset has NO sensitive field, no sensitive setting and no sensitive scope;
//   - a row is identified by its _id ONLY (the record id). company + so_order_id names the ORDER, which many lines share, and
//     many lines are identical in every field but _id: lists, cursors and exports return every source row exactly once and
//     never merge rows that look the same;
//   - non-item lines (blank so_order_item_id) are included; itemLines=true / false narrows to item lines / the others;
//   - cancelled orders are included, shown and filterable;
//   - the source can be behind today: the default window is the 30 days ending at the latest posting date not after today, and
//     /status states that date (a business date; the source has no "loaded on" value);
//   - both recommended indexes are needed for a healthy status; nothing ever creates one;
//   - the existing datasets are untouched (registry snapshots below).
// Its API token scope has its own file: fabric-sales-orders-token-scope.test.js.
// Synthetic data only (tests/support/fabric-fake.js salesOrderRows: testco1…, CUST001…, ITEM-001…); never a real database.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs"), path = require("path"), vm = require("vm");
const express = require("express");
const { createFabricData, fabricDataRouter, fabricLimiter, fabricSessionGrants } = require("../src/fabric");
const { DATASETS, DATASET_NAMES, READER_DATASET_NAMES, COLLECTIONS, SALES_ORDER_FIELDS, permittedFields, sensitiveFor, datasetNamed } = require("../src/fabric/datasets");
const { detailedView, generalView, overallStatus } = require("../src/fabric/health");
const { ExportSlots } = require("../src/routes/board-export");
const { FABRIC_EXPORT_CAPS } = require("../src/fabric/export");
const { loadConfig } = require("../src/config");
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
const { FabricFakeClient, row, inventoryRows, ledgerRows, purchaseOrderRows, salesOrderRows, soRow, oid, dec, DEFAULT_INDEXES, INVENTORY_INDEXES, PO_INDEXES, SO_INDEXES, SO_STATUSES, ID_ONLY } = require("./support/fabric-fake");

const KEY = crypto.randomBytes(32);
const SO = "salesOrders", COLLECTION = "FactSalesOrders";
// The one source field JARC does not serve (blank on every sampled row), and a field the source might add later.
const NOT_SERVED = "pulse_id_territory_database_2025_w_whitelisted", UNKNOWN = "upstream_new_field";
const code = (res) => res.body?.error?.code;
const baseEnv = (extra = {}) => entraEnv({ JARC_FEATURE_FABRIC_DATA: "true", FABRIC_MONGODB_URI: "mongodb://fabric.invalid", FABRIC_MONGODB_DB_NAME: "FabricTestDb", ...extra });
const hex = (r) => r._id.toHexString();
const cmpV = (a, b) => (a === b ? 0 : a < b ? -1 : 1);
const dayOf = (d) => d.toISOString().slice(0, 10);
const isItemLine = (r) => typeof r.so_order_item_id === "string" && r.so_order_item_id !== "";
// The date index { so_posting_date: -1, company: 1, so_order_id: 1, _id: 1 }: desc walks it forwards, asc is its exact reverse.
const dateOrder = (dir) => (a, b) => dir * (a.so_posting_date - b.so_posting_date) || -dir * cmpV(a.company, b.company) || -dir * cmpV(a.so_order_id, b.so_order_id) || -dir * cmpV(hex(a), hex(b));
// The order index { company: 1, so_order_id: 1, _id: 1 } within one company.
const orderOrder = (dir) => (a, b) => dir * cmpV(a.so_order_id, b.so_order_id) || dir * cmpV(hex(a), hex(b));
const sha = (value) => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
// n rows that are the SAME in every field and differ only in _id (the source can hold many such rows).
const twinsOf = (model, n) => Array.from({ length: n }, () => ({ ...model, _id: oid() }));
const sameButId = (a, b) => { const x = { ...a }, y = { ...b }; delete x._id; delete y._id; return JSON.stringify(x) === JSON.stringify(y); };

describe("The registry entry", () => {
  const ds = DATASETS[SO];
  test("20 served fields, typed; audience readers; no sensitive field, flag or setting; sorts ending in _id and their indexes", () => {
    assert.deepEqual(DATASET_NAMES, ["sales", "inventory", "customerLedger", "purchaseOrders", SO, "receivingReport", "issuance"]);
    assert.deepEqual(READER_DATASET_NAMES, ["sales", "inventory", "purchaseOrders", SO, "receivingReport", "issuance"], "an every-reader dataset");
    assert.deepEqual(COLLECTIONS, ["FactSales", "FactInventory", "FactDetailedCustLedgerEntry", "FactPurchaseOrders", COLLECTION, "FactReceivingReport", "FactIssuance"]);
    assert.equal(ds.collection, COLLECTION);
    assert.equal(ds.label, "Sales Orders");
    assert.equal(ds.audience, "readers");
    assert.equal(ds.fields, SALES_ORDER_FIELDS);
    assert.equal(SALES_ORDER_FIELDS.length, 20);
    assert.equal(new Set(SALES_ORDER_FIELDS).size, 20);
    assert.deepEqual([SALES_ORDER_FIELDS[0], SALES_ORDER_FIELDS.at(-1)], ["company", "pulse_id_territory_db_with_distributors"]);
    assert.equal(SALES_ORDER_FIELDS.includes(NOT_SERVED), false, "the always-blank source field is not served");
    assert.equal(SALES_ORDER_FIELDS.includes("_id"), false, "_id is the record id, not a named field");
    // No sensitive field, and nothing that could ever switch one on for this dataset.
    assert.deepEqual([...ds.sensitive], []);
    assert.equal(Object.hasOwn(ds, "sensitiveFlag"), false, "no sensitive flag of its own");
    assert.equal(permittedFields(ds, false).length, 20);
    assert.deepEqual(permittedFields(ds, true), permittedFields(ds, false), "a sensitive permission adds nothing here");
    for (const access of [{}, { sensitive: false }, { purchaseOrdersSensitive: true }, { customerLedgerSensitive: true }]) assert.equal(sensitiveFor(access, ds), false, JSON.stringify(access));
    assert.deepEqual([ds.dateField, ds.companyField], ["so_posting_date", "company"]);
    assert.deepEqual(ds.types, { so_posting_date: "date", so_posting_date_month_start: "date", so_order_item_quantity: "decimal", so_order_item_unit_price: "decimal", so_order_item_amount: "decimal", Outstanding_Quantity: "decimal" });
    // _id ends every sort: the only thing that tells two lines of an order apart.
    assert.deepEqual(Object.keys(ds.sorts), ["date", "orderNo"]);
    assert.deepEqual(ds.sorts.date.keys, [["so_posting_date", -1], ["company", 1], ["so_order_id", 1], ["_id", 1]]);
    assert.deepEqual(ds.sorts.orderNo.keys, [["company", 1], ["so_order_id", 1], ["_id", 1]]);
    assert.deepEqual([ds.sorts.orderNo.requiresCompany, ds.sorts.orderNo.noDateWindow, ds.defaultSort], [true, true, "date"]);
    for (const s of Object.values(ds.sorts)) assert.deepEqual(s.keys.at(-1), ["_id", 1]);
    assert.deepEqual(ds.indexes, {
      date: { name: "fabric_salesorders_date", keys: { so_posting_date: -1, company: 1, so_order_id: 1, _id: 1 } },
      orderNo: { name: "fabric_salesorders_order", keys: { company: 1, so_order_id: 1, _id: 1 } }
    });
    assert.deepEqual(Object.keys(ds.indexes.date.keys), ["so_posting_date", "company", "so_order_id", "_id"], "key order matters");
    assert.deepEqual([ds.maxDays, ds.windowOptionalWhenSmall], [92, true]);
    assert.equal(ds.baseFilter, undefined, "no base filter: cancelled orders and non-item lines are served");
    // The stale source: the default window ends at the latest posting date that is not after today.
    assert.deepEqual([ds.defaultWindowEndsByToday, ds.defaultWindowAtLatestPast], [true, true]);
    assert.equal(ds.defaultColumns.length, 15);
    for (const f of ["so_posting_date", "company", "so_order_id", "so_order_status", "customer_id", "customer_name", "so_order_item_id", "so_order_item_unit_price", "so_order_item_amount"]) assert.ok(ds.defaultColumns.includes(f), f);
  });

  test("the record key names the ORDER and is declared not unique; filters, with itemLines the only non-equality one", () => {
    assert.deepEqual(ds.recordKey, ["company", "so_order_id"]);
    assert.equal(ds.recordKeyUnique, false, "company + order number is never a line identity");
    assert.deepEqual(DATASET_NAMES.filter((n) => DATASETS[n].recordKeyUnique === false), [SO, "issuance"], "only this dataset and Issuance (whose rows have no key at all: fabric-issuance.test.js): every other record key is a row key");
    assert.deepEqual(ds.filters, {
      company: { field: "company", type: "company" }, status: { field: "so_order_status", type: "string" }, orderNo: { field: "so_order_id", type: "string" },
      customerId: { field: "customer_id", type: "string" }, itemNo: { field: "so_order_item_id", type: "string" }, locationCode: { field: "Location_Code", type: "string" },
      itemLines: { field: "so_order_item_id", type: "present" }
    });
    const present = DATASET_NAMES.flatMap((n) => Object.entries(DATASETS[n].filters).filter(([, f]) => f.type === "present").map(([name]) => `${n}.${name}`));
    assert.deepEqual(present, [`${SO}.itemLines`], "the new filter type is used by this dataset only");
    assert.deepEqual(ds.searchFields, [["so_order_id", "prefix"], ["customer_id", "prefix"], ["customer_name", "contains"], ["so_order_item_id", "prefix"], ["so_order_item_name", "contains"]]);
    assert.deepEqual(ds.filtering.categories, ["company", "so_order_status", "Location_Code", "uom_code"]);
  });

  test("the existing datasets are untouched: sales, inventory and the customer ledger exactly as in production; Purchase Orders as released apart from Your_Reference", () => {
    // SHA-256 of JSON.stringify(DATASETS[name]). sales, inventory and customerLedger: the values of the production registry
    // (commit 8206ee8), so any change to an existing dataset's fields, filters, sorts, indexes, window rules or sensitive
    // list fails here. purchaseOrders: the registry after the owner's Your_Reference decision (sensitive until classified).
    assert.deepEqual(Object.fromEntries(["sales", "inventory", "customerLedger", "purchaseOrders"].map((n) => [n, sha(DATASETS[n])])), {
      sales: "5c94a485b43b539f7172b68860678d61d3143372006da9e18b7c7d2533a40b32",
      inventory: "94a64a40c366f798cb9da4d2ccb22cad2e18abdb8d2ff512fb838dad797b9ca1",
      customerLedger: "1796d238cd702d5db8f90ef9754adce74c5f9321479ecd7c8ab34c5893cb293a",
      purchaseOrders: "ad3258ac717f6b9e2cc0383bbd034badc1808e1f35091723cbca74fc011b9388"
    });
    assert.equal(DATASETS.sales.collection, "FactSales");
    assert.equal(datasetNamed("sales"), DATASETS.sales);
    for (const n of ["sales", "inventory", "customerLedger", "purchaseOrders"]) {
      assert.equal(Object.hasOwn(DATASETS[n], "recordKeyUnique"), false, n);
      assert.equal(Object.values(DATASETS[n].filters).some((f) => f.type === "present"), false, n);
    }
    // Purchase Orders after part A: the free-text reference is sensitive and nowhere a reader could reach it.
    const po = DATASETS.purchaseOrders;
    assert.ok(po.sensitive.includes("Your_Reference"));
    assert.equal(po.sensitive.length, 25);
    for (const list of [po.defaultColumns, po.searchFields.map(([f]) => f), po.filtering.valueSearch, po.filtering.categories, Object.values(po.filters).map((f) => f.field)]) assert.equal(list.includes("Your_Reference"), false);
  });

  test("configuration and grants: no Sales Orders setting exists; every reader is granted the dataset, nobody else", () => {
    const R1 = "00000000-0000-4000-8000-000000000001", R2 = "00000000-0000-4000-8000-000000000002", OUT = "00000000-0000-4000-8000-000000000009";
    const cfg = loadConfig(baseEnv({ FABRIC_DATA_READER_OIDS: [R1, R2].join(","), FABRIC_CUSTOMER_LEDGER_READER_OIDS: R2 })).fabricData;
    assert.deepEqual(Object.keys(cfg).filter((k) => /salesorder/i.test(k)), [], "no reader list, sensitive list or switch of its own");
    const tenantId = "11111111-1111-4111-8111-111111111111";
    const id = (o, t = tenantId) => ({ tenantId: t, objectId: o });
    assert.deepEqual(fabricSessionGrants(id(R1), cfg, tenantId).datasets, ["sales", "inventory", "purchaseOrders", SO, "receivingReport", "issuance"]);
    assert.deepEqual(fabricSessionGrants(id(R2), cfg, tenantId).datasets, ["sales", "inventory", "customerLedger", "purchaseOrders", SO, "receivingReport", "issuance"]);
    assert.deepEqual(fabricSessionGrants(id(OUT), cfg, tenantId).datasets, []);
    assert.deepEqual(fabricSessionGrants(id(R1, "22222222-2222-4222-8222-222222222222"), cfg, tenantId).datasets, [], "another tenant: nothing");
    assert.equal(Object.keys(fabricSessionGrants(id(R1), cfg, tenantId)).some((k) => /salesorder/i.test(k)), false, "no grant flag of its own");
  });
});

describe("Sales Orders over the service (fixed clock, synthetic rows)", () => {
  // Months after the newest posting date in the fixture, as in production.
  const NOW = new Date("2026-12-17T10:00:00Z");
  const READER = Object.freeze({ datasets: new Set(DATASET_NAMES), sensitive: false });
  const ALL_FIELDS = SALES_ORDER_FIELDS.join(",");
  const rejectsWith = (p, c) => assert.rejects(p, (e) => { assert.equal(e.code, c); return true; });
  function make({ indexes = SO_INDEXES, scanMax = "100", rows = salesOrderRows(300) } = {}) {
    const config = loadConfig(baseEnv({ FABRIC_UNINDEXED_SCAN_MAX: scanMax })).fabricData;
    const client = new FabricFakeClient({ docs: [row({ invoice_date: new Date("2026-03-10T00:00:00Z") })], indexes: DEFAULT_INDEXES, inventory: { docs: inventoryRows(20), indexes: INVENTORY_INDEXES }, salesOrders: { docs: rows, indexes } });
    const log = { lines: [], warn(...a) { this.lines.push(a.map(String).join(" ")); }, error(...a) { this.lines.push(a.map(String).join(" ")); } };
    const fabric = createFabricData({ config, logger: log, createClient: () => client, now: () => NOW });
    return { ...fabric, client, rows, log };
  }
  const walk = async (s, q, access = READER) => {
    const items = []; let cursor, pages = 0, first;
    do {
      const page = await s.service.listRecords(SO, { ...q, ...(cursor ? { cursor } : {}) }, access);
      first ??= page;
      items.push(...page.items); cursor = page.pagination.nextCursor; pages += 1;
      assert.ok(pages < 200);
    } while (cursor);
    return { items, pages, first };
  };
  const latestOf = (rows) => rows.reduce((m, r) => (r.so_posting_date > m ? r.so_posting_date : m), new Date(0));

  test("freshness: /status states the source's latest posting date as it is (months old); the default window is the 30 days ending there, not at today, and is not empty", async () => {
    const s = make();
    try {
      const latest = latestOf(s.rows);
      assert.ok(NOW - latest > 200 * 86400000, "the fixture is months old, like the source");
      const status = (await s.service.status(READER)).datasets.salesOrders;
      assert.deepEqual([status.available, status.mode, status.label], [true, "indexed", "Sales Orders"]);
      assert.equal(status.latestDate, latest.toISOString());
      assert.equal(status.latestDateNotAfterToday, latest.toISOString());
      assert.equal(status.earliestDate, "2026-01-01T00:00:00.000Z");
      assert.deepEqual(status.window, { field: "so_posting_date", defaultDays: 30, maxDays: 92, optional: false });
      // The source has no "loaded on" value, and none is invented: the status states business dates only.
      assert.deepEqual(Object.keys(status).filter((k) => /load|refresh|import|synced|updatedAt/i.test(k)), []);
      const page = await s.service.listRecords(SO, {}, READER);
      assert.deepEqual(page.window, { field: "so_posting_date", dateFrom: dayOf(new Date(latest.getTime() - 29 * 86400000)), dateTo: dayOf(latest), defaulted: true });
      assert.equal(page.pagination.windowIsDefault, true);
      assert.ok(page.items.length > 0, "the first view is not empty although nothing is recent");
      // A window ending today (what a non-stale dataset would default to) holds nothing: the reason for this default.
      const today = await s.service.listRecords(SO, { dateFrom: dayOf(new Date(NOW.getTime() - 29 * 86400000)), dateTo: dayOf(NOW) }, READER);
      assert.equal(today.items.length, 0);
      // Newer rows appear as soon as the source has them: nothing is hard-coded.
      const newer = make({ rows: [...salesOrderRows(300), soRow({ company: "testco1", so_order_id: "SO-90000", so_posting_date: new Date("2026-12-16T00:00:00Z"), so_order_status: "Open", so_order_item_id: "" })] });
      try {
        assert.equal((await newer.service.status(READER)).datasets.salesOrders.latestDate, "2026-12-16T00:00:00.000Z");
        assert.equal((await newer.service.listRecords(SO, {}, READER)).window.dateTo, "2026-12-16");
      } finally { await newer.close(); }
    } finally { await s.close(); }
  });

  test("a future-dated row never moves the default window or the stated date into the future; explicit dates still reach it", async () => {
    const future = soRow({ company: "testco1", so_order_id: "SO-90001", so_posting_date: new Date("2027-03-01T00:00:00Z"), so_order_status: "Open", so_order_item_id: "" });
    const s = make({ rows: [...salesOrderRows(300), future] });
    try {
      const status = (await s.service.status(READER)).datasets.salesOrders;
      assert.equal(status.latestDate, "2027-03-01T00:00:00.000Z", "the source's latest date is reported as it is");
      assert.equal(status.latestDateNotAfterToday, "2026-04-26T00:00:00.000Z");
      const page = await s.service.listRecords(SO, {}, READER);
      assert.deepEqual([page.window.dateFrom, page.window.dateTo, page.window.defaulted], ["2026-03-28", "2026-04-26", true]);
      assert.ok(page.items.length > 0);
      const reached = await s.service.listRecords(SO, { dateFrom: "2027-03-01", dateTo: "2027-03-01" }, READER);
      assert.deepEqual(reached.items.map((i) => i.id), [hex(future)]);
      // Only this dataset and Purchase Orders report the extra date: sales and inventory are unchanged.
      const all = (await s.service.status(READER)).datasets;
      for (const name of ["sales", "inventory"]) assert.equal(Object.hasOwn(all[name], "latestDateNotAfterToday"), false, name);
    } finally { await s.close(); }
  });

  test("many rows identical in everything but _id: the date sort pages over every one exactly once, both directions, across many page boundaries, in index order", async () => {
    const base = salesOrderRows(300);
    const twins = twinsOf(base[4], 1180);
    assert.ok(twins.every((t) => sameButId(t, base[4])) && new Set(twins.map(hex)).size === 1180, "identical rows, distinct ids");
    const s = make({ rows: [...base, ...twins] });
    try {
      const day = dayOf(base[4].so_posting_date);
      const expected = s.rows.filter((r) => dayOf(r.so_posting_date) === day);
      assert.ok(expected.length > 1180);
      for (const [dir, n] of [["desc", -1], ["asc", 1]]) {
        for (const limit of ["200", "37"]) {
          const w = await walk(s, { dateFrom: day, dateTo: day, dir, limit });
          const ids = w.items.map((i) => i.id);
          assert.equal(ids.length, expected.length, `${dir} ${limit}: every row`);
          assert.equal(new Set(ids).size, ids.length, `${dir} ${limit}: no row twice`);
          assert.deepEqual(ids, [...expected].sort(dateOrder(n)).map(hex), `${dir} ${limit}: index order, _id last`);
          assert.ok(w.pages >= Math.ceil(expected.length / Number(limit)), "many pages");
        }
      }
      // The whole collection in 92-day windows: still every row once, twins included.
      const seen = [];
      for (const [dateFrom, dateTo] of [["2026-01-01", "2026-03-31"], ["2026-04-01", "2026-06-30"]]) seen.push(...(await walk(s, { dateFrom, dateTo, limit: "200" })).items.map((i) => i.id));
      assert.deepEqual([...seen].sort(), s.rows.map(hex).sort());
      // Each twin is a row of its own with the same values: nothing was merged, and each opens by its own id.
      const page = await s.service.listRecords(SO, { dateFrom: day, dateTo: day, company: base[4].company, orderNo: base[4].so_order_id, limit: "200", fields: ALL_FIELDS }, READER);
      const twinIds = new Set([hex(base[4]), ...twins.map(hex)]);
      const onPage = page.items.filter((i) => twinIds.has(i.id));
      assert.ok(onPage.length > 100);
      assert.equal(new Set(onPage.map((i) => JSON.stringify(i.values))).size, 1, "the same values on every twin");
      for (const t of [twins[0], twins[599], twins[1179]]) assert.equal((await s.service.getRecord(SO, t._id, READER)).record.id, hex(t));
    } finally { await s.close(); }
  });

  test("one order with very many lines (far larger than a page): sort=orderNo lists every line once in both directions; the order filter does too", async () => {
    const lines = Array.from({ length: 1200 }, (_, i) => soRow({
      company: "testco1", so_order_id: "SO-BIG", customer_id: "CUST001", customer_name: "Synthetic Customer 1", so_posting_date: new Date("2026-02-10T00:00:00Z"),
      so_posting_date_month_start: new Date("2026-02-01T00:00:00Z"), so_order_status: "Released", so_payment_terms: "TEST-TERMS-1",
      so_order_item_id: i % 3 ? "" : "ITEM-001", so_order_item_name: i % 3 ? "Synthetic note" : "Synthetic item 001", Location_Code: "", so_order_item_quantity: dec(i % 3 ? 0 : 1),
      uom_code: "", so_order_item_unit_price: dec(0), so_order_item_amount: dec(0), Outstanding_Quantity: dec(0)
    }));
    const s = make({ rows: [...salesOrderRows(300), ...lines] });
    try {
      for (const [dir, n] of [["asc", 1], ["desc", -1]]) {
        const w = await walk(s, { sort: "orderNo", company: "testco1", orderNo: "SO-BIG", dir, limit: "200" });
        assert.ok(w.pages >= 6, "the order spans several pages");
        assert.deepEqual(w.items.map((i) => i.id), [...lines].sort(orderOrder(n)).map(hex), dir);
        assert.deepEqual([w.first.window.all, w.first.window.dateFrom, w.first.window.dateTo], [true, null, null], "no date window with this sort");
        // The whole company in order-number order: an order's lines stay together.
        const all = await walk(s, { sort: "orderNo", company: "testco1", dir, limit: "200" });
        assert.deepEqual(all.items.map((i) => i.id), s.rows.filter((r) => r.company === "testco1").sort(orderOrder(n)).map(hex), `${dir}: the company`);
      }
      // The date sort with the order filter: the same lines.
      const byDate = await walk(s, { dateFrom: "2026-02-10", dateTo: "2026-02-10", company: "testco1", orderNo: "SO-BIG", limit: "200" });
      assert.deepEqual(byDate.items.map((i) => i.id).sort(), lines.map(hex).sort());
      // Every line shares the order reference: it cannot tell them apart, the ids can.
      assert.equal(new Set(byDate.items.map((i) => `${i.values.company}|${i.values.so_order_id}`)).size, 1);
      assert.equal(new Set(byDate.items.map((i) => i.id)).size, lines.length);
      // The sort lists one company at a time and takes no dates; a cursor is bound to its company.
      await rejectsWith(s.service.listRecords(SO, { sort: "orderNo" }, READER), "VALIDATION_ERROR");
      await rejectsWith(s.service.listRecords(SO, { sort: "orderNo", company: "testco1", dateFrom: "2026-01-01", dateTo: "2026-01-31" }, READER), "VALIDATION_ERROR");
      const first = await s.service.listRecords(SO, { sort: "orderNo", company: "testco1", limit: "50" }, READER);
      await rejectsWith(s.service.listRecords(SO, { sort: "orderNo", company: "testco2", limit: "50", cursor: first.pagination.nextCursor }, READER), "VALIDATION_ERROR");
    } finally { await s.close(); }
  });

  test("item lines only, and its opposite: itemLines=true / false split the rows exactly; null and missing item numbers count as non-item lines", async () => {
    const base = salesOrderRows(300);
    const missing = soRow({ company: "testco1", so_order_id: "SO-80000", so_posting_date: new Date("2026-02-01T00:00:00Z"), so_order_status: "Open" });
    delete missing.so_order_item_id;
    const nulled = soRow({ company: "testco1", so_order_id: "SO-80001", so_posting_date: new Date("2026-02-01T00:00:00Z"), so_order_status: "Open", so_order_item_id: null });
    const s = make({ rows: [...base, missing, nulled] });
    try {
      const W = { dateFrom: "2026-01-01", dateTo: "2026-03-31", limit: "200", fields: "so_order_item_id,so_order_item_name" };
      const inWindow = s.rows.filter((r) => r.so_posting_date < new Date("2026-04-01T00:00:00Z"));
      const all = await walk(s, W), items = await walk(s, { ...W, itemLines: "true" }), others = await walk(s, { ...W, itemLines: "false" });
      assert.equal(all.items.length, inWindow.length);
      assert.deepEqual(items.items.map((i) => i.id).sort(), inWindow.filter(isItemLine).map(hex).sort());
      assert.deepEqual(others.items.map((i) => i.id).sort(), inWindow.filter((r) => !isItemLine(r)).map(hex).sort());
      assert.ok(items.items.length > 0 && others.items.length > items.items.length, "most lines are non-item lines, as in the source");
      assert.equal(items.items.length + others.items.length, all.items.length, "the two halves are the whole, with no row in both");
      assert.ok(items.items.every((i) => typeof i.values.so_order_item_id === "string" && i.values.so_order_item_id !== ""));
      assert.ok(others.items.every((i) => i.values.so_order_item_id === "" || i.values.so_order_item_id === null));
      assert.ok(others.items.some((i) => i.id === hex(missing)) && others.items.some((i) => i.id === hex(nulled)));
      // Without the filter both kinds are listed (the default).
      assert.ok(all.items.some((i) => i.values.so_order_item_id) && all.items.some((i) => !i.values.so_order_item_id));
      // It combines with the other filters, and is a boolean parameter only.
      assert.deepEqual((await walk(s, { ...W, itemLines: "true", itemNo: "ITEM-001" })).items.map((i) => i.id).sort(), inWindow.filter((r) => r.so_order_item_id === "ITEM-001").map(hex).sort());
      assert.equal((await walk(s, { ...W, itemLines: "false", itemNo: "ITEM-001" })).items.length, 0);
      for (const bad of ["yes", "1", "", "TRUE", "~"]) await rejectsWith(s.service.listRecords(SO, { ...W, itemLines: bad }, READER), "VALIDATION_ERROR");
      // A cursor is bound to the filter it was issued with.
      const first = await s.service.listRecords(SO, { ...W, itemLines: "false", limit: "20" }, READER);
      assert.ok(first.pagination.nextCursor);
      await rejectsWith(s.service.listRecords(SO, { ...W, itemLines: "true", limit: "20", cursor: first.pagination.nextCursor }, READER), "VALIDATION_ERROR");
      // The schema describes it, so a client can offer it.
      const schema = s.service.baseSchema(SO, READER);
      assert.deepEqual(schema.filters.find((f) => f.name === "itemLines"), { name: "itemLines", field: "so_order_item_id", type: "present" });
    } finally { await s.close(); }
  });

  test("values: a non-item line keeps its text and blank item number; decimals are exact text; cancelled orders are listed and filterable; filters and search", async () => {
    const s = make();
    try {
      const W = { dateFrom: "2026-01-01", dateTo: "2026-03-31", limit: "200" };
      const inWindow = s.rows.filter((r) => r.so_posting_date < new Date("2026-04-01T00:00:00Z"));
      const byId = new Map(s.rows.map((r) => [hex(r), r]));
      const full = await walk(s, { ...W, fields: ALL_FIELDS });
      assert.deepEqual(Object.keys(full.items[0].values), SALES_ORDER_FIELDS);
      for (const item of full.items) {
        const src = byId.get(item.id);
        assert.equal(item.values.so_order_item_id, src.so_order_item_id);
        assert.equal(item.values.so_order_item_name, src.so_order_item_name);
        assert.equal(item.values.so_order_item_amount, src.so_order_item_amount.toString());
        assert.equal(item.values.so_posting_date, src.so_posting_date.toISOString());
        assert.equal(Object.hasOwn(item.values, NOT_SERVED) || Object.hasOwn(item.values, UNKNOWN), false);
      }
      const nonItem = full.items.find((i) => i.values.so_order_item_id === "");
      assert.match(nonItem.values.so_order_item_name, /^Synthetic note/);
      // Default columns when none are asked for.
      assert.deepEqual(Object.keys((await s.service.listRecords(SO, W, READER)).items[0].values), DATASETS[SO].defaultColumns);
      // Cancelled orders: shown, and filterable both ways; every status is served.
      assert.deepEqual([...new Set(full.items.map((i) => i.values.so_order_status))].sort(), [...SO_STATUSES].sort());
      for (const status of SO_STATUSES) assert.deepEqual((await walk(s, { ...W, status })).items.map((i) => i.id).sort(), inWindow.filter((r) => r.so_order_status === status).map(hex).sort(), status);
      assert.ok(inWindow.some((r) => r.so_order_status === "Cancelled"));
      // The other filters, and search over order number (prefix), customer number (prefix) and names (contains).
      const same = async (q, keep, label) => assert.deepEqual((await walk(s, { ...W, ...q })).items.map((i) => i.id).sort(), inWindow.filter(keep).map(hex).sort(), label);
      await same({ company: "testco2" }, (r) => r.company === "testco2", "company");
      await same({ customerId: "CUST002" }, (r) => r.customer_id === "CUST002", "customerId");
      await same({ locationCode: "WH1" }, (r) => r.Location_Code === "WH1", "locationCode");
      await same({ orderNo: "SO-00003" }, (r) => r.so_order_id === "SO-00003", "orderNo");
      await same({ q: "SO-0000" }, (r) => r.so_order_id.startsWith("SO-0000"), "search: order number prefix");
      await same({ q: "customer 3" }, (r) => /customer 3/i.test(r.customer_name), "search: customer name");
      // Company is the lowercase field of this collection: the capitalised name of the other datasets is not a parameter here.
      await rejectsWith(s.service.listRecords(SO, { Company: "testco1" }, READER), "VALIDATION_ERROR");
      // Value lists (the filter builder's): statuses and companies with counts, order numbers and names by search.
      const statuses = await s.values.list(SO, { field: "so_order_status" }, READER);
      assert.deepEqual(statuses.values.map((v) => v.value).sort(), [...SO_STATUSES].sort());
      assert.ok((await s.values.list(SO, { field: "customer_name", q: "synthetic" }, READER)).values.length > 0);
    } finally { await s.close(); }
  });

  test("the field that is not served, an unknown source field and any other name are refused alike and never returned, in a list or in a record", async () => {
    const s = make();
    try {
      const answers = { fields: new Set(), sort: new Set() };
      for (const name of [NOT_SERVED, UNKNOWN, "_id", "Company", "landed_cost", "nope"]) {
        for (const q of [{ fields: `company,${name}` }, { sort: name }, { [name]: "x" }]) {
          await assert.rejects(s.service.listRecords(SO, q, READER), (e) => { assert.deepEqual([e.status, e.code], [400, "VALIDATION_ERROR"]); answers[Object.keys(q)[0]]?.add(e.message.replaceAll(name, "<name>")); return true; }, `${name} ${JSON.stringify(q)}`);
        }
      }
      assert.deepEqual([answers.fields.size, answers.sort.size], [1, 1], "the same answer whichever name was sent: the unserved field is told apart from no other name");
      const record = (await s.service.getRecord(SO, s.rows[3]._id, READER)).record;
      assert.deepEqual(record.fields.map((f) => f.name), SALES_ORDER_FIELDS, "every served field, in the source order, and nothing else");
      assert.equal(JSON.stringify(record).includes("never returned"), false);
      const schema = s.service.baseSchema(SO, READER);
      assert.deepEqual(schema.fields.map((f) => f.name), SALES_ORDER_FIELDS);
      assert.equal(schema.fields.some((f) => f.sensitive), false);
    } finally { await s.close(); }
  });

  test("the record view: opened by its id only; the key is the order reference and says it is not unique; other datasets' records are unchanged", async () => {
    const base = salesOrderRows(300), twins = twinsOf(base[4], 3);
    const s = make({ rows: [...base, ...twins] });
    try {
      const a = (await s.service.getRecord(SO, twins[0]._id, READER)).record, b = (await s.service.getRecord(SO, twins[1]._id, READER)).record;
      assert.deepEqual([a.id, b.id], [hex(twins[0]), hex(twins[1])]);
      assert.deepEqual(a.key, { company: base[4].company, so_order_id: base[4].so_order_id });
      assert.deepEqual(a.key, b.key, "two lines, one order reference");
      assert.deepEqual([a.keyUnique, b.keyUnique], [false, false]);
      assert.deepEqual(a.fields, b.fields, "identical rows stay two records");
      const schema = s.service.baseSchema(SO, READER);
      assert.deepEqual([schema.recordKey, schema.recordKeyUnique, schema.rowIdentity], [["company", "so_order_id"], false, "id"]);
      // Additive: the other datasets' schemas and records carry neither property.
      for (const name of ["sales", "inventory", "purchaseOrders"]) {
        const other = s.service.baseSchema(name, READER);
        assert.equal(Object.hasOwn(other, "recordKeyUnique") || Object.hasOwn(other, "rowIdentity"), false, name);
      }
      const inv = await s.service.listRecords("inventory", {}, { ...READER, sensitive: true });
      assert.equal(Object.hasOwn((await s.service.getRecord("inventory", s.client.inventory.docs[0]._id, READER)).record, "keyUnique"), false);
      assert.ok(inv.items.length > 0);
      // An id that is not in the source (for example after a reload gave every row a new one): not found.
      await rejectsWith(s.service.getRecord(SO, oid(), READER), "FABRIC_RECORD_NOT_FOUND");
    } finally { await s.close(); }
  });

  test("with the date index only: data is served and only sort=orderNo answers 503, but index health says index_missing and Fabric is degraded until BOTH exist", async () => {
    const s = make({ indexes: [SO_INDEXES[0], SO_INDEXES[1]] });
    try {
      assert.ok((await s.service.listRecords(SO, { limit: "200" }, READER)).items.length > 0);
      await assert.rejects(s.service.listRecords(SO, { sort: "orderNo", company: "testco1" }, READER), (e) => e.status === 503 && e.code === "FABRIC_INDEX_REQUIRED" && e.details.missingIndexes.length === 1 && e.details.missingIndexes[0].name === "fabric_salesorders_order");
      const status = (await s.service.status(READER)).datasets.salesOrders;
      assert.deepEqual([status.available, status.mode, status.missingIndexes.map((m) => m.name)], [true, "indexed", ["fabric_salesorders_order"]]);
      const snap = await s.health.snapshot();
      assert.equal(snap.datasets.salesOrders.state, "index_missing");
      assert.deepEqual(snap.datasets.salesOrders.requiredIndexes.map((r) => [r.name, r.present]), [["fabric_salesorders_date", true], ["fabric_salesorders_order", false]]);
      assert.equal(overallStatus(snap, READER_DATASET_NAMES), "degraded");
      assert.equal(generalView(snap).status, "degraded", "for everyone, until BOTH indexes exist");
      s.client.salesOrders.indexes = SO_INDEXES.map((i) => ({ ...i }));
      await s.health.tick();
      const healthy = await s.health.snapshot();
      assert.deepEqual([healthy.datasets.salesOrders.state, overallStatus(healthy, READER_DATASET_NAMES)], ["ok", "healthy"]);
      assert.equal(s.client.calls.some((c) => /createIndex|dropIndex|insert|update|delete/i.test(c.op)), false, "nothing ever creates or changes anything");
    } finally { await s.close(); }
  });

  test("without the date index (over the scan limit, only _id): lists, value lists and exports are 503 FABRIC_INDEX_REQUIRED before any query; the schema and a record by its id still answer", async () => {
    const s = make({ indexes: ID_ONLY });
    try {
      const before = s.client.queries(COLLECTION).length;
      for (const q of [{}, { dateFrom: "2026-01-01", dateTo: "2026-01-31" }, { sort: "orderNo", company: "testco1" }, { itemLines: "true" }]) {
        await assert.rejects(s.service.listRecords(SO, q, READER), (e) => e.status === 503 && e.code === "FABRIC_INDEX_REQUIRED", JSON.stringify(q));
      }
      await assert.rejects(s.values.list(SO, { field: "so_order_status" }, READER), (e) => e.status === 503 && e.code === "FABRIC_INDEX_REQUIRED");
      assert.equal(s.client.queries(COLLECTION).length, before, "refused before any query reaches the collection");
      const status = (await s.service.status(READER)).datasets.salesOrders;
      assert.deepEqual([status.available, status.mode, status.reason, status.latestDate], [false, "unavailable", "FABRIC_INDEX_REQUIRED", null]);
      assert.deepEqual(status.missingIndexes.map((m) => [m.name, m.keys]), [["fabric_salesorders_date", { so_posting_date: -1, company: 1, so_order_id: 1, _id: 1 }], ["fabric_salesorders_order", { company: 1, so_order_id: 1, _id: 1 }]]);
      // No query: the schema. Through the _id index: one record.
      assert.equal(s.service.baseSchema(SO, READER).fields.length, 20);
      assert.equal((await s.service.getRecord(SO, s.rows[0]._id, READER)).record.id, hex(s.rows[0]));
      // The other datasets keep working; health names the missing indexes; an every-reader dataset degrades the general status.
      assert.equal((await s.service.listRecords("inventory", {}, READER)).mode, "indexed");
      const snap = await s.health.snapshot();
      assert.equal(snap.datasets.salesOrders.state, "index_missing");
      assert.deepEqual([snap.datasets.sales.state, snap.datasets.inventory.state], ["ok", "ok"]);
      assert.deepEqual(generalView(snap), { detail: false, status: "degraded", checkedAt: snap.checkedAt });
      const detail = detailedView(snap);
      assert.deepEqual(Object.keys(detail.datasets), ["sales", "inventory", "purchaseOrders", SO, "receivingReport", "issuance"]);
      assert.equal(detail.datasets.salesOrders.label, "Sales Orders");
      assert.equal(s.client.calls.some((c) => /createIndex|dropIndex|insert|update|delete/i.test(c.op)), false);
      assert.equal(s.client.listCollectionsCalls, 0);
    } finally { await s.close(); }
  });

  test("small mode (a collection under the scan limit with only _id): served without the index and without a window, as for the other datasets", async () => {
    const s = make({ rows: salesOrderRows(60), indexes: ID_ONLY });
    try {
      const page = await s.service.listRecords(SO, { limit: "200" }, READER);
      assert.equal(page.mode, "small");
      assert.equal(page.items.length, 60);
      assert.equal(page.window.all, true);
    } finally { await s.close(); }
  });

  test("logging: no log line ever carries a field value (customer, order number, item), in success or failure", async () => {
    const s = make({ indexes: ID_ONLY });
    try {
      await s.service.status(READER);
      await s.health.snapshot();
      await assert.rejects(s.service.listRecords(SO, { q: "Synthetic Customer 1", orderNo: "SO-00001" }, READER));
      const text = s.log.lines.join("\n");
      for (const value of ["Synthetic", "SO-0", "CUST0", "ITEM-0", "testco"]) assert.equal(text.includes(value), false, value);
    } finally { await s.close(); }
  });
});

describe("Complete export (GET /salesOrders/export)", () => {
  const NOW = new Date("2026-12-17T10:00:00Z");
  const BASE = salesOrderRows(900);
  // Many rows identical but for _id on one day, rows without a posting date, and a future-dated row.
  const TWINS = twinsOf(BASE[4], 1180);
  const noDate = { ...BASE[12], _id: oid() }; delete noDate.so_posting_date;
  const UNDATED = [{ ...BASE[10], _id: oid(), so_posting_date: null }, { ...BASE[10], _id: oid(), so_posting_date: null }, noDate];
  const FUTURE = [{ ...BASE[0], _id: oid(), so_posting_date: new Date("2027-03-01T00:00:00Z") }];
  const ROWS = [...BASE, ...TWINS, ...UNDATED, ...FUTURE];
  const SESSION = Object.freeze({ datasets: new Set(DATASET_NAMES), sensitive: false, via: "session", actorId: "u1" });
  const servers = [];
  after(async () => { for (const s of servers) await new Promise((r) => s.close(r)); });
  async function stack({ rows = ROWS, access = SESSION, indexes = SO_INDEXES } = {}) {
    const config = loadConfig(baseEnv({ FABRIC_UNINDEXED_SCAN_MAX: "100" })).fabricData;
    const client = new FabricFakeClient({ docs: [], indexes: DEFAULT_INDEXES, salesOrders: { docs: rows, indexes } });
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

  test("no dates = every authorized source row exactly once: all dated partitions, the future-dated row, the undated rows, non-item lines, cancelled orders and many identical rows", async () => {
    const s = await stack();
    const r = await exportWhenFree(`${s.url}/${SO}/export`);
    assert.equal(r.status, 200);
    assert.deepEqual(endOf(r), { type: "end", complete: true, count: ROWS.length });
    const got = records(r), ids = got.map((x) => x.id);
    assert.equal(ids.length, ROWS.length);
    assert.equal(new Set(ids).size, ids.length, "no row twice");
    assert.deepEqual([...ids].sort(), idsOf(ROWS), "no row missing: nothing was merged or de-duplicated");
    const start = r.lines[0];
    assert.deepEqual([start.type, start.dataset, start.fullHistory, start.undated], ["start", SO, true, true]);
    const parts = r.lines.filter((l) => l.type === "partition");
    assert.ok(parts.filter((p) => !p.undated && p.count > 0).length > 2, "several dated partitions (92 days at most each), the future one included");
    assert.deepEqual(parts.filter((p) => p.undated).map((p) => p.count), [UNDATED.length], "then the rows without a date");
    assert.equal(parts.reduce((n, p) => n + p.count, 0), ROWS.length);
    assert.ok(r.lines.filter((l) => l.type === "checkpoint" && l.cursor).length > 5, "checkpoints inside the partition that holds the identical rows");
    // The identical rows: all 1,181 (the model and its 1,180 copies), each with the same values and its own id.
    const twinIds = new Set([hex(BASE[4]), ...TWINS.map(hex)]);
    const twins = got.filter((x) => twinIds.has(x.id));
    assert.equal(twins.length, 1181);
    assert.equal(new Set(twins.map((x) => JSON.stringify(x.values))).size, 1, "identical values");
    assert.equal(new Set(twins.map((x) => x.id)).size, 1181, "distinct rows");
    // Every kind of row is there.
    const byId = new Map(ROWS.map((d) => [hex(d), d]));
    assert.ok(got.some((x) => byId.get(x.id).so_order_status === "Cancelled"), "cancelled orders");
    assert.equal(got.filter((x) => !isItemLine(byId.get(x.id))).length, ROWS.filter((d) => !isItemLine(d)).length, "non-item lines");
    assert.ok(got.some((x) => x.id === hex(FUTURE[0])), "the future-dated row");
    for (const u of UNDATED) assert.equal(got.find((x) => x.id === hex(u)).values.so_posting_date, null, "an undated row, shown without a date");
    assert.deepEqual(Object.keys(got[0].values), DATASETS[SO].defaultColumns);
    assert.equal(r.lines.some((l) => JSON.stringify(l).includes(NOT_SERVED) || JSON.stringify(l).includes("never returned")), false);
    // Only the undated rows, on request; a dated range leaves them (and the rows outside it) out.
    const only = await exportWhenFree(`${s.url}/${SO}/export?resumeFrom=undated`);
    assert.deepEqual([endOf(only).complete, records(only).map((x) => x.id).sort()], [true, idsOf(UNDATED)]);
    const dated = await exportWhenFree(`${s.url}/${SO}/export?${qs({ dateFrom: "2026-01-01", dateTo: "2026-12-31" })}`);
    assert.deepEqual([endOf(dated).complete, endOf(dated).count], [true, ROWS.length - UNDATED.length - FUTURE.length]);
  });

  test("item lines only and its opposite in the export; with the other filters and fields; refused parameters", async () => {
    const s = await stack();
    const items = await exportWhenFree(`${s.url}/${SO}/export?itemLines=true`);
    assert.equal(items.status, 200);
    assert.equal(endOf(items).complete, true);
    assert.deepEqual(records(items).map((x) => x.id).sort(), idsOf(ROWS.filter(isItemLine)));
    const others = await exportWhenFree(`${s.url}/${SO}/export?itemLines=false`);
    assert.equal(endOf(others).complete, true);
    assert.deepEqual(records(others).map((x) => x.id).sort(), idsOf(ROWS.filter((d) => !isItemLine(d))));
    assert.equal(records(items).length + records(others).length, ROWS.length, "together: every row, none in both");
    assert.ok(records(others).length > 1180, "the identical non-item rows are all in the non-item export");
    const cancelled = await exportWhenFree(`${s.url}/${SO}/export?${qs({ status: "Cancelled", company: "testco2", fields: "company,so_order_id,so_order_status" })}`);
    assert.equal(endOf(cancelled).complete, true);
    assert.deepEqual(records(cancelled).map((x) => x.id).sort(), idsOf(ROWS.filter((d) => d.so_order_status === "Cancelled" && d.company === "testco2")));
    assert.deepEqual(Object.keys(records(cancelled)[0].values), ["company", "so_order_id", "so_order_status"]);
    for (const q of ["itemLines=maybe", `fields=company,${NOT_SERVED}`, "limit=10", "sort=orderNo", "dir=asc"]) {
      const bad = await exportWhenFree(`${s.url}/${SO}/export?${q}`);
      assert.deepEqual([bad.status, bad.body?.error?.code], [400, "VALIDATION_ERROR"], q);
    }
  });

  test("an export interrupted in the middle of the identical rows continues from its last checkpoint; the union is every row exactly once", async () => {
    const s = await stack();
    const twinIds = new Set([hex(BASE[4]), ...TWINS.map(hex)]);
    let inTwins = 0;
    // Stop at a checkpoint reached after several hundred of the identical rows were sent.
    const first = await exportWhenFree(`${s.url}/${SO}/export`, { stopWhen: (line) => { if (line.type === "record" && twinIds.has(line.record.id)) inTwins += 1; return line.type === "checkpoint" && Boolean(line.cursor) && inTwins >= 500 && inTwins < 1181; } });
    assert.equal(first.aborted, true);
    const checkpoint = first.lines.at(-1);
    assert.equal(checkpoint.type, "checkpoint");
    // Everything up to the checkpoint is kept; rows after it are sent again by the continuation.
    const sent = records(first).map((x) => x.id);
    assert.equal(new Set(sent).size, sent.length);
    assert.ok(sent.filter((id) => twinIds.has(id)).length >= 500 && sent.filter((id) => twinIds.has(id)).length < 1181, "stopped inside the identical rows");
    const rest = await exportWhenFree(`${s.url}/${SO}/export?${qs({ cursor: checkpoint.cursor })}`);
    assert.equal(rest.status, 200);
    assert.equal(endOf(rest).complete, true);
    const later = records(rest).map((x) => x.id);
    assert.equal(sent.some((id) => later.includes(id)), false, "the continuation starts after the checkpoint: no identical row is sent twice");
    assert.deepEqual([...sent, ...later].sort(), idsOf(ROWS), "and none is lost");
    // Without the cursor, resumeFrom restarts that partition: rows come again and are recognised by id, never by their values.
    const again = await exportWhenFree(`${s.url}/${SO}/export?${qs({ resumeFrom: checkpoint.resumeFrom })}`);
    assert.equal(endOf(again).complete, true);
    const union = new Set([...sent, ...records(again).map((x) => x.id)]);
    assert.deepEqual([...union].sort(), idsOf(ROWS));
  });

  test("records by HTTP: paging over the identical rows with cursors, each once; one record by its id; the schema says how rows are identified", async () => {
    const s = await stack();
    const json = async (p) => { const res = await fetch(`${s.url}${p}`); return { status: res.status, body: await res.json() }; };
    const day = dayOf(BASE[4].so_posting_date);
    const expected = ROWS.filter((d) => d.so_posting_date instanceof Date && dayOf(d.so_posting_date) === day);
    const ids = []; let cursor = "", pages = 0;
    do {
      const page = await json(`/${SO}/records?${qs({ dateFrom: day, dateTo: day, limit: "200", ...(cursor ? { cursor } : {}) })}`);
      assert.equal(page.status, 200);
      ids.push(...page.body.items.map((i) => i.id)); cursor = page.body.pagination.nextCursor || ""; pages += 1;
      assert.ok(pages < 50);
    } while (cursor);
    assert.ok(pages >= 6);
    assert.deepEqual(ids, [...expected].sort(dateOrder(-1)).map(hex));
    const rec = await json(`/${SO}/records/${hex(TWINS[700])}`);
    assert.deepEqual([rec.status, rec.body.record.id, rec.body.record.keyUnique], [200, hex(TWINS[700]), false]);
    assert.equal((await json(`/${SO}/records/${oid().toHexString()}`)).body.error.code, "FABRIC_RECORD_NOT_FOUND");
    const schema = await json(`/${SO}/schema`);
    assert.deepEqual([schema.status, schema.body.recordKey, schema.body.recordKeyUnique, schema.body.rowIdentity], [200, ["company", "so_order_id"], false, "id"]);
    assert.deepEqual(schema.body.sorts.map((x) => [x.name, x.keys.at(-1), x.requiresCompany, x.dateRange]), [["date", "_id", false, true], ["orderNo", "_id", true, false]]);
  });

  test("access to another dataset is not access to this one: 403 INSUFFICIENT_SCOPE on schema, records, record and export; without the index the export is 503", async () => {
    const s = await stack({ access: Object.freeze({ datasets: new Set(["sales", "inventory", "customerLedger", "purchaseOrders"]), sensitive: true, purchaseOrdersSensitive: true, customerLedgerSensitive: true, via: "token", tokenId: "t1" }) });
    for (const p of [`/${SO}/schema`, `/${SO}/records`, `/${SO}/records/${hex(BASE[0])}`, `/${SO}/export`, `/${SO}/export?itemLines=true`]) {
      const res = await fetch(`${s.url}${p}`);
      assert.deepEqual([res.status, (await res.json()).error.code], [403, "INSUFFICIENT_SCOPE"], p);
    }
    assert.equal(s.client.queries(COLLECTION).length, 0, "the collection is never queried");
    const none = await stack({ indexes: ID_ONLY });
    const refused = await exportWhenFree(`${none.url}/${SO}/export`);
    assert.deepEqual([refused.status, refused.body?.error?.code], [503, "FABRIC_INDEX_REQUIRED"]);
    assert.equal((await fetch(`${none.url}/${SO}/schema`)).status, 200);
    assert.equal((await fetch(`${none.url}/${SO}/records/${hex(BASE[0])}`)).status, 200);
  });
});

// ---- The real app over fakes
let issuer, people;
const oids = (...ps) => ps.map((p) => p.oid).join(",");
before(async () => {
  issuer = await createTokenIssuer();
  people = {
    reader: issuer.person("Synthetic Reader"), costReader: issuer.person("Synthetic Cost Reader"), adminReader: issuer.person("Synthetic Admin Reader", { admin: true }),
    outsider: issuer.person("Synthetic Outsider"), jarcAdmin: issuer.person("Synthetic Jarc Admin", { admin: true })
  };
});
const envFor = (extra = {}) => baseEnv({
  FABRIC_DATA_READER_OIDS: oids(people.reader, people.costReader, people.adminReader),
  FABRIC_DATA_COST_READER_OIDS: oids(people.costReader),
  ...extra
});
async function boot({ env = envFor(), rows = salesOrderRows(300), indexes = SO_INDEXES } = {}) {
  const fake = new FakeMongoClient();
  const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
  await connection.connect();
  await ensureDatabase(connection.db);
  const logger = { errors: [], warnings: [], error(...a) { this.errors.push(a.map(String).join(" ")); }, warn(...a) { this.warnings.push(a.map(String).join(" ")); } };
  const fabricLog = { lines: [], warn(...a) { this.lines.push(a.map(String).join(" ")); }, error(...a) { this.lines.push(a.map(String).join(" ")); } };
  const dataLayer = createDataLayer({ connection, logger, fileStore: new MemoryFileStore(), environment: "test" });
  const verify = createEntraVerifier({ ...issuer.config, keySet: issuer.keySet });
  const config = loadConfig(env).fabricData;
  const sales = [row({ Company: "TESTCO1", invoice_id: "1001", Line_No: 10000, invoice_date: new Date("2026-03-10T08:00:00Z"), landed_cost: "2.5" })];
  const fabricClient = new FabricFakeClient({ docs: sales, indexes: DEFAULT_INDEXES, inventory: { docs: inventoryRows(50), indexes: INVENTORY_INDEXES }, custLedger: { docs: ledgerRows(30) }, purchaseOrders: { docs: purchaseOrderRows(30), indexes: PO_INDEXES }, salesOrders: { docs: rows, indexes } });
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

describe("Session access (indexed, as production will be once its indexes exist)", () => {
  let env;
  const WINDOW = "dateFrom=2026-01-01&dateTo=2026-03-31";
  const TWINS = twinsOf(salesOrderRows(300)[4], 3);
  before(async () => { env = await boot({ env: envFor({ FABRIC_UNINDEXED_SCAN_MAX: "100" }), rows: [...salesOrderRows(300), ...TWINS] }); });
  after(() => env.close());

  test("non-readers: 403 as for every Fabric dataset; nothing is read", async () => {
    for (const person of [people.outsider, people.jarcAdmin]) {
      for (const p of [`/${SO}/schema`, `/${SO}/records`, `/${SO}/records/${hex(env.rows[0])}`, `/${SO}/export`, `/${SO}/values?field=so_order_status`]) {
        assert.equal((await get(env, person, p)).status, 403, `${person.name} ${p}`);
      }
    }
    assert.equal(env.fabricClient.queries(COLLECTION).length, 0);
  });

  test("every reader: listed in /status and /features after Purchase Orders; the same 20 fields whatever their other permissions; no sensitive field exists", async () => {
    const schemas = [];
    for (const person of [people.reader, people.costReader, people.adminReader]) {
      const status = await get(env, person, "/status");
      assert.equal(status.status, 200);
      assert.deepEqual(status.body.access.datasets, ["sales", "inventory", "purchaseOrders", SO, "receivingReport", "issuance"], person.name);
      assert.deepEqual([status.body.datasets.salesOrders.label, status.body.datasets.salesOrders.mode], ["Sales Orders", "indexed"]);
      assert.deepEqual((await env.as(person, "GET", "/api/v1/features")).body.features.fabricData.datasets, ["sales", "inventory", "purchaseOrders", SO, "receivingReport", "issuance"], person.name);
      const schema = await get(env, person, `/${SO}/schema`);
      assert.equal(schema.status, 200);
      assert.deepEqual(schema.body.fields.map((f) => f.name), SALES_ORDER_FIELDS);
      assert.equal(schema.body.fields.some((f) => f.sensitive), false);
      assert.deepEqual([schema.body.recordKeyUnique, schema.body.rowIdentity], [false, "id"]);
      schemas.push(JSON.stringify({ ...schema.body, access: null }));
    }
    assert.equal(new Set(schemas).size, 1, "a cost (sensitive) reader sees exactly what any reader sees");
  });

  test("records for a reader: customer, prices and amounts included; cancelled and non-item lines included; the item-lines filter both ways", async () => {
    const res = await get(env, people.reader, `/${SO}/records?${WINDOW}&limit=200`);
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body.items[0].values), DATASETS[SO].defaultColumns);
    for (const f of ["customer_id", "customer_name", "so_order_item_unit_price", "so_order_item_amount"]) assert.ok(res.body.items.every((i) => Object.hasOwn(i.values, f)), f);
    assert.ok(res.body.items.some((i) => i.values.so_order_status === "Cancelled"));
    assert.ok(res.body.items.some((i) => i.values.so_order_item_id === "") && res.body.items.some((i) => i.values.so_order_item_id !== ""));
    const yes = await get(env, people.reader, `/${SO}/records?${WINDOW}&limit=200&itemLines=true`);
    const no = await get(env, people.reader, `/${SO}/records?${WINDOW}&limit=200&itemLines=false`);
    assert.deepEqual([yes.status, no.status], [200, 200]);
    assert.ok(yes.body.items.length > 0 && yes.body.items.every((i) => i.values.so_order_item_id !== ""));
    assert.ok(no.body.items.length > 0 && no.body.items.every((i) => i.values.so_order_item_id === ""));
    assert.equal(code(await get(env, people.reader, `/${SO}/records?${WINDOW}&itemLines=x`)), "VALIDATION_ERROR");
    // The session API's advanced filter reaches the same rows with "is blank" / "is not blank" on the item number.
    const enc = (op) => Buffer.from(JSON.stringify({ v: 1, op: "and", items: [{ field: "so_order_item_id", op }] })).toString("base64url");
    const blank = await get(env, people.reader, `/${SO}/records?${WINDOW}&limit=200&filter=${enc("blank")}`);
    const notBlank = await get(env, people.reader, `/${SO}/records?${WINDOW}&limit=200&filter=${enc("notBlank")}`);
    assert.deepEqual([blank.status, notBlank.status], [200, 200], JSON.stringify([blank.body.error, notBlank.body.error]));
    assert.deepEqual(notBlank.body.items.map((i) => i.id), yes.body.items.map((i) => i.id));
    assert.ok(blank.body.items.length > 0 && blank.body.items.every((i) => i.values.so_order_item_id === ""));
  });

  test("the record view by id: identical rows are separate records with one order reference; an unknown id is 404", async () => {
    const a = await get(env, people.reader, `/${SO}/records/${hex(TWINS[0])}`), b = await get(env, people.reader, `/${SO}/records/${hex(TWINS[1])}`);
    assert.deepEqual([a.status, b.status], [200, 200]);
    assert.deepEqual([a.body.record.id, b.body.record.id], [hex(TWINS[0]), hex(TWINS[1])]);
    assert.deepEqual(a.body.record.key, b.body.record.key);
    assert.deepEqual(a.body.record.key, { company: TWINS[0].company, so_order_id: TWINS[0].so_order_id });
    assert.equal(a.body.record.keyUnique, false);
    assert.deepEqual(a.body.record.fields.map((f) => f.name), SALES_ORDER_FIELDS);
    const missing = await get(env, people.reader, `/${SO}/records/${oid().toHexString()}`);
    assert.deepEqual([missing.status, code(missing)], [404, "FABRIC_RECORD_NOT_FOUND"]);
  });

  test("the complete export with a session: every row once, the identical ones included; the item-lines filter is kept", async () => {
    const exportOf = async (person, query = "") => {
      for (let i = 0; i < 50; i += 1) { const r = await env.ndjson(person, `/api/v1/fabric/${SO}/export${query}`); if (r.status !== 429) return r; await new Promise((x) => setTimeout(x, 20)); }
      throw new Error("export slot never freed");
    };
    const recordsOf = (r) => r.lines.filter((l) => l.type === "record").map((l) => l.record);
    const all = await exportOf(people.reader);
    assert.equal(all.status, 200, all.text.slice(0, 200));
    assert.deepEqual(all.lines.at(-1), { type: "end", complete: true, count: env.rows.length });
    const ids = recordsOf(all).map((x) => x.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual([...ids].sort(), env.rows.map(hex).sort());
    for (const t of TWINS) assert.ok(ids.includes(hex(t)));
    const items = await exportOf(people.reader, "?itemLines=true");
    assert.equal(items.status, 200, items.text.slice(0, 200));
    assert.equal(items.lines.at(-1).complete, true);
    assert.deepEqual(recordsOf(items).map((x) => x.id).sort(), env.rows.filter(isItemLine).map(hex).sort());
    assert.equal((await env.ndjson(people.outsider, `/api/v1/fabric/${SO}/export`)).status, 403, "not a reader");
  });

  test("the other datasets answer as before next to it: sales and inventory schemas, and the sales sensitive fields only for a cost reader", async () => {
    const plain = await get(env, people.reader, "/sales/schema"), cost = await get(env, people.costReader, "/sales/schema");
    assert.deepEqual([plain.status, cost.status], [200, 200]);
    assert.equal(plain.body.fields.some((f) => f.sensitive), false);
    assert.deepEqual(cost.body.fields.filter((f) => f.sensitive).map((f) => f.name), DATASETS.sales.sensitive);
    assert.deepEqual(plain.body.recordKey, ["Company", "invoice_id", "Line_No"]);
    assert.equal(Object.hasOwn(plain.body, "recordKeyUnique"), false);
    assert.equal((await get(env, people.reader, "/inventory/schema")).status, 200);
    // "sales" and "salesOrders" are different datasets with different collections.
    const sales = await get(env, people.reader, "/sales/records");
    assert.equal(sales.status, 200);
    assert.equal(JSON.stringify(sales.body).includes("so_order_id"), false);
  });
});

describe("System Health over HTTP: the missing Sales Orders indexes", () => {
  let env;
  before(async () => { env = await boot({ env: envFor({ FABRIC_UNINDEXED_SCAN_MAX: "100" }), indexes: ID_ONLY }); });
  after(() => env.close());

  test("records answer 503 FABRIC_INDEX_REQUIRED naming the indexes; a record by its id and the schema still answer; the other datasets stay available", async () => {
    const res = await get(env, people.reader, `/${SO}/records`);
    assert.deepEqual([res.status, code(res)], [503, "FABRIC_INDEX_REQUIRED"]);
    assert.deepEqual(res.body.error.details.missingIndexes.map((m) => m.name), ["fabric_salesorders_date"], "a refused request names the index its own sort needs (the default sort is by date)");
    assert.equal((await get(env, people.reader, `/${SO}/schema`)).status, 200);
    assert.equal((await get(env, people.reader, `/${SO}/records/${hex(env.rows[0])}`)).status, 200);
    const status = await get(env, people.reader, "/status");
    assert.deepEqual(status.body.datasets.salesOrders.missingIndexes.map((m) => m.name), ["fabric_salesorders_date", "fabric_salesorders_order"], "/status lists both missing indexes");
    assert.deepEqual([status.body.datasets.salesOrders.mode, status.body.datasets.salesOrders.reason], ["unavailable", "FABRIC_INDEX_REQUIRED"]);
    assert.equal(status.body.available, true);
    assert.equal((await get(env, people.reader, "/inventory/records")).status, 200);
    assert.equal(env.fabricClient.calls.some((c) => /createIndex|dropIndex|insert|update|delete/i.test(c.op)), false);
  });

  test("System Health: degraded for an administrator who doesn't read Fabric (general view, naming nothing) and for one who does (detail naming the indexes)", async () => {
    const health = async (person) => (await env.as(person, "GET", "/api/v1/admin/system-health")).body.fabric;
    const general = await health(people.jarcAdmin);
    assert.deepEqual(Object.keys(general).sort(), ["checkedAt", "detail", "status"]);
    assert.equal(general.status, "degraded");
    assert.equal(/salesorders/i.test(JSON.stringify(general)), false, "the general view names nothing");
    const detail = await health(people.adminReader);
    assert.equal(detail.detail, true);
    assert.deepEqual(Object.keys(detail.datasets), ["sales", "inventory", "purchaseOrders", SO, "receivingReport", "issuance"]);
    assert.equal(detail.datasets.salesOrders.state, "index_missing");
    assert.deepEqual(detail.datasets.salesOrders.requiredIndexes.map((r) => [r.name, r.present]), [["fabric_salesorders_date", false], ["fabric_salesorders_order", false]]);
  });
});

describe("Frontend: the Sales Orders tab", () => {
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
  // A stand-in for the explorer, with only what the record view and the cell formatter read.
  const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  test("the tab: shown when /features lists the dataset, hidden otherwise (fails closed); its links open it; the Sales tab is not it", () => {
    const get = load();
    const tabs = (features) => panelFor(get, features).sections().map(([id]) => id).join(",");
    assert.equal(tabs({ read: true }), "inventory,sales", "an older server without the list: no Sales Orders tab");
    assert.equal(tabs({ read: true, datasets: ["sales", "inventory"] }), "inventory,sales", "Sales alone never shows Sales Orders");
    assert.equal(tabs({ read: true, datasets: ["sales", "inventory", "purchaseOrders"] }), "inventory,sales,purchaseOrders");
    assert.equal(tabs({ read: true, datasets: ["sales", "inventory", "purchaseOrders", SO] }), `inventory,sales,purchaseOrders,${SO}`);
    const shown = panelFor(get, { read: true, datasets: ["sales", "inventory", SO] });
    assert.match(shown.html(), /Sales Orders/);
    const FabricDataPanel = get("FabricDataPanel");
    const route = FabricDataPanel.parsePath(`/fabric/${SO}`);
    assert.equal(route.view, SO);
    assert.equal(FabricDataPanel.parsePath("/fabric/sales").view, "sales", "the Sales link still opens Sales");
    shown.applyRoute(route);
    assert.equal(shown.route.view, SO);
    const hidden = panelFor(get, { read: true, datasets: ["sales", "inventory"] });
    assert.doesNotMatch(hidden.html(), /Sales Orders/);
    hidden.applyRoute(route);
    assert.notEqual(hidden.route.view, SO, "a Sales Orders link opens the first tab they may see");
    const E = get("EntraAuth");
    assert.equal(E.FABRIC_PATH.test(`/fabric/${SO}/records/${"a".repeat(24)}`), true);
    assert.equal(E.FABRIC_PATH.test(`/fabric/${SO}`), true);
    assert.equal(E.FABRIC_PATH.test("/fabric/sales"), true);
    assert.equal(E.FABRIC_PATH.test("/fabric/salesOrdersX"), false);
    assert.equal(get("FabricExplorer").DATASETS[SO], "Sales Orders");
  });

  test("freshness: the latest posting date in the source is stated as a business date, never as a load time or as 'current'; nothing before the server answers", () => {
    const get = load();
    const panel = panelFor(get, { read: true, datasets: ["sales", "inventory", SO] });
    const x = panel.explorers[SO];
    assert.equal(x.freshnessText(), "", "no date yet: no line (never a guessed date)");
    panel.status = { available: true, datasets: { [SO]: { mode: "indexed", latestDate: "2026-02-03T00:00:00.000Z", latestDateNotAfterToday: "2026-02-03T00:00:00.000Z" }, sales: { mode: "indexed", latestDate: "2026-03-10T00:00:00.000Z" } }, access: { datasets: ["sales", "inventory", SO] } };
    const text = x.freshnessText();
    assert.match(text, /^Latest posting date in the source \(a business date, not a load time\): .*2026.* \(UTC\)$/);
    assert.match(text, /\b0?3\b/, "the day the server reported");
    assert.doesNotMatch(text, /loaded on|refreshed|up to date|current|as of today|synced/i, "nothing that reads as a load time or as current data");
    assert.equal(panel.explorers.sales.freshnessText(), "", "the Sales dataset is unchanged");
    // A future-dated row: the latest date not after today is the one stated; only future rows: no line.
    panel.status = { available: true, datasets: { [SO]: { mode: "indexed", latestDate: "2031-05-05T00:00:00.000Z", latestDateNotAfterToday: "2026-02-03T00:00:00.000Z" } } };
    assert.doesNotMatch(x.freshnessText(), /2031/);
    panel.status = { available: true, datasets: { [SO]: { mode: "indexed", latestDate: "2031-05-05T00:00:00.000Z", latestDateNotAfterToday: null } } };
    assert.equal(x.freshnessText(), "");
    panel.status = { available: true, datasets: { [SO]: { mode: "indexed", latestDate: "<img src=x>" } } };
    assert.equal(x.freshnessText(), "", "anything that isn't a date is not shown");
  });

  test("field metadata: a label and one group for every served field; the record key is the order reference; nothing about the field that is not served", () => {
    const M = load()("FabricFieldMeta");
    assert.deepEqual([...M.verified(SO)].sort(), [...SALES_ORDER_FIELDS].sort());
    assert.equal(new Set(M.verified(SO)).size, SALES_ORDER_FIELDS.length);
    assert.deepEqual(plain(M.recordKey(SO)), ["company", "so_order_id"]);
    assert.deepEqual(plain(M.recordKey(SO)), DATASETS[SO].recordKey);
    assert.deepEqual(["so_order_id", "so_posting_date", "so_order_status", "customer_name", "so_order_item_id", "so_order_item_amount"].map((f) => M.label(SO, f)), ["Order no.", "Posting date", "Status", "Customer name", "Item no.", "Line amount"]);
    for (const f of SALES_ORDER_FIELDS) assert.ok(M.label(SO, f) && M.label(SO, f) !== f, f);
    assert.equal(M.verified(SO).includes(NOT_SERVED), false);
    // The other datasets' metadata is as it was.
    assert.deepEqual(plain(M.recordKey("sales")), ["Company", "invoice_id", "Line_No"]);
    assert.equal(M.keyNote("sales"), "");
    assert.equal(M.keyNote("purchaseOrders"), "");
    assert.equal(M.blankText("sales", "invoice_item_id"), null);
  });

  test("non-item lines are labelled: a blank item number reads 'Non-item line' in the grid and on the record page, in this dataset only", () => {
    const get = load();
    const M = get("FabricFieldMeta");
    assert.deepEqual(plain(M.blankText(SO, "so_order_item_id")), { text: "Non-item line", title: "This order line has no item number" });
    assert.equal(M.blankText(SO, "Location_Code"), null, "other blanks stay blank");
    assert.equal(M.blankText("purchaseOrders", "No_line"), null);
    const panel = panelFor(get, { read: true, datasets: ["sales", "inventory", SO] });
    const x = panel.explorers[SO];
    for (const blank of ["", null, undefined]) {
      const cell = x.gridCell(blank, "string", "so_order_item_id");
      assert.equal(cell.html, "Non-item line", JSON.stringify(blank));
      assert.match(cell.cls, /fx-blank-label/);
    }
    assert.notEqual(x.gridCell("", "string", "Location_Code").html, "Non-item line");
    assert.equal(x.gridCell("ITEM-001", "string", "so_order_item_id").html, "ITEM-001", "an item line shows its item number");
    assert.notEqual(panel.explorers.sales.gridCell("", "string", "so_order_item_id").html, "Non-item line", "only in Sales Orders");
    const V = get("FabricRecordView");
    const stub = { ds: SO, esc, attr: esc, info: { byName: new Map() } };
    assert.match(V.valueHtml(stub, { name: "so_order_item_id", value: "", type: "string" }), /Non-item line/);
    assert.doesNotMatch(V.valueHtml(stub, { name: "uom_code", value: "", type: "string" }), /Non-item line/);
    assert.doesNotMatch(V.valueHtml({ ...stub, ds: "sales" }, { name: "so_order_item_id", value: "", type: "string" }), /Non-item line/);
    assert.match(V.allFieldsHtml(stub, [{ name: "so_order_item_id", value: "", type: "string" }, { name: "uom_code", value: "", type: "string" }], ""), /Non-item line/);
  });

  test("the record page: the order reference is shown as not unique to the line, and the row link is said to change after a source reload; other datasets keep 'Record key'", () => {
    const get = load();
    const V = get("FabricRecordView"), M = get("FabricFieldMeta");
    assert.equal(V.DATASET_TITLES[SO], "Sales order line");
    assert.match(M.keyNote(SO), /identify the order, not this line/);
    assert.match(M.keyNote(SO), /record ID identifies this row/i);
    assert.match(M.keyNote(SO), /changes when the source reloads/);
    const record = { id: "a".repeat(24), key: { company: "testco1", so_order_id: "SO-00001" }, keyUnique: false, fields: [{ name: "company", value: "testco1", type: "string" }, { name: "so_order_id", value: "SO-00001", type: "string" }] };
    const byName = new Map(record.fields.map((f) => [f.name, f]));
    const stub = { ds: SO, esc, attr: esc, info: { byName: new Map(), recordKey: ["company", "so_order_id"] } };
    const keys = V.keysHtml(stub, record, V.keyEntries(stub, record, byName), byName);
    assert.match(keys, /Record ID and order reference \(the order reference is not unique to this line\)/);
    assert.match(keys, /data-key-unique="false"/);
    assert.match(keys, /Record ID<\/dt>/);
    assert.match(keys, /identify the order, not this line/);
    assert.doesNotMatch(keys, />Record key</);
    // Another dataset: the legend and note as before.
    const other = { ds: "inventory", esc, attr: esc, info: { byName: new Map(), recordKey: ["Company", "Entry_No"] } };
    const inv = { id: "b".repeat(24), key: { Company: "TESTCO1", Entry_No: 5 }, fields: [{ name: "Company", value: "TESTCO1", type: "string" }, { name: "Entry_No", value: 5, type: "number" }] };
    const invBy = new Map(inv.fields.map((f) => [f.name, f]));
    const invKeys = V.keysHtml(other, inv, V.keyEntries(other, inv, invBy), invBy);
    assert.match(invKeys, />Record key</);
    assert.doesNotMatch(invKeys, /data-key-unique/);
    // The page's own note about links (every dataset): a saved link may stop finding its record after an upstream refresh.
    assert.match(fs.readFileSync(path.join(ASSETS, "FabricRecordView.js"), "utf8"), /Record links aren't permanent: when the Fabric data is refreshed upstream, a saved link may no longer find its record\./);
  });

  test("the toolbar offers All lines / Item lines only / Non-item lines only, sent as itemLines=; it is never turned into 'item number equals true'", () => {
    const get = load();
    const X = get("FabricExplorer");
    assert.deepEqual(plain(X.presentWords({ name: "itemLines" })), { label: "Lines", all: "All lines", yes: "Item lines only", no: "Non-item lines only" });
    const panel = panelFor(get, { read: true, datasets: ["sales", "inventory", SO] });
    const x = panel.explorers[SO];
    const schema = {
      label: "Sales Orders", dateField: "so_posting_date", companyField: "company", recordKey: ["company", "so_order_id"], defaultColumns: ["so_posting_date", "company", "so_order_id", "so_order_item_id"],
      fields: SALES_ORDER_FIELDS.map((name) => ({ name, type: DATASETS[SO].types[name] || "string", sensitive: false, filterable: true, sortable: false, searchable: false })),
      filters: Object.entries(DATASETS[SO].filters).map(([name, f]) => ({ name, field: f.field, type: f.type })),
      sorts: [{ name: "date", field: "so_posting_date", keys: ["so_posting_date", "company", "so_order_id", "_id"], default: true, requiresCompany: false, dateRange: true }, { name: "orderNo", field: "so_order_id", keys: ["company", "so_order_id", "_id"], default: false, requiresCompany: true, dateRange: false }]
    };
    // The schema as the explorer holds it once /schema answered (no request is made here), with the columns it would show.
    x.info = X.normalize(schema);
    x.columns = [...schema.defaultColumns];
    assert.equal(x.info.filters.find((f) => f.name === "itemLines").type, "present");
    // The builder's legacy fields never include the present filter (its field already has an equality: itemNo).
    assert.equal(x.filterFields().some((f) => f.legacy === "itemLines"), false);
    assert.equal(x.optionText(x.info.filters.find((f) => f.name === "itemLines"), "true"), "Item lines only");
    assert.equal(x.optionText(x.info.filters.find((f) => f.name === "itemLines"), "false"), "Non-item lines only");
    assert.equal(x.filterLabel(x.info.filters.find((f) => f.name === "itemLines")), "Lines");
    const html = x.toolbarHtml();
    assert.match(html, /data-action="fabric-x-present"[^>]*data-name="itemLines"/);
    for (const label of ["All lines", "Item lines only", "Non-item lines only"]) assert.ok(html.includes(`>${label}</option>`), label);
    // Choosing one sets the parameter; the request carries it as itemLines= and nothing else.
    x.onChange({ dataset: { action: "fabric-x-present", name: "itemLines", ds: SO }, value: "true" });
    assert.equal(x.query.filters.itemLines, "true");
    assert.match(x.recordsPath(), /[?&]itemLines=true(&|$)/);
    assert.equal(x.migrateLegacy(), false, "left as its own parameter");
    assert.equal(x.query.filters.itemLines, "true");
    assert.equal(JSON.stringify(x.query.filter || null).includes("true"), false);
    assert.ok(x.activeFilters().some((c) => c.label === "Lines" && c.text === "Item lines only"), "shown as an active filter");
    x.onChange({ dataset: { action: "fabric-x-present", name: "itemLines", ds: SO }, value: "false" });
    assert.match(x.recordsPath(), /[?&]itemLines=false(&|$)/);
    x.onChange({ dataset: { action: "fabric-x-present", name: "itemLines", ds: SO }, value: "" });
    assert.doesNotMatch(x.recordsPath(), /itemLines/);
    x.onChange({ dataset: { action: "fabric-x-present", name: "itemLines", ds: SO }, value: "maybe" });
    assert.doesNotMatch(x.recordsPath(), /itemLines/, "only true, false or all");
    // A dataset without such a filter has no such control.
    assert.doesNotMatch(fs.readFileSync(path.join(ASSETS, "FabricExplorer.js"), "utf8"), /so_order_item_id/, "no field name is written into the explorer");
  });

  test("no export button; System Health can name the collection; the API documentation covers the scope, the row identity and the freshness", () => {
    const get = load();
    const html = panelFor(get, { read: true, datasets: ["sales", "inventory", SO] }).html();
    assert.doesNotMatch(html, /\/export\b|data-action="[^"]*export/i, "no export control in the Fabric Data screen");
    assert.match(fs.readFileSync(path.join(ASSETS, "SystemHealthPanel.js"), "utf8"), /FactSalesOrders/);
    const docs = fs.readFileSync(path.join(ASSETS, "FabricApiDocs.js"), "utf8");
    assert.match(docs, /fabric\.salesOrders\.read/);
    assert.match(docs, /Sales Orders rows have no line number/);
    assert.match(docs, /never remove "duplicate" rows/);
    assert.match(docs, /no "loaded on" value/);
    assert.equal(Object.hasOwn(get("FabricApiDocs").RESTRICTED, SO) ? get("FabricApiDocs").RESTRICTED[SO].length : 0, 0, "no restricted field is documented for it");
  });

  test("API keys: Sales Orders is offered only when the server says so, is never ticked by default, and the Sales scope is a different box", () => {
    const get = load();
    const panel = panelFor(get, { read: true, apiAdmin: true, apiTokens: true, datasets: ["sales", "inventory", SO] });
    assert.ok(panel.api);
    assert.deepEqual(plain(panel.api.datasetScopes.map(([ds]) => ds)), ["sales", "inventory"], "before the list answers: not offered");
    let html = "";
    panel.api.view.overlay = (h) => { html = h; };
    panel.api.focus = () => {};
    panel.api.issuable = { sensitive: true, customerLedger: false, customerLedgerSensitive: false, purchaseOrders: false, purchaseOrdersSensitive: false, salesOrders: false };
    assert.deepEqual(plain(panel.api.datasetScopes.map(([ds]) => ds)), ["sales", "inventory"], "the server says no: not offered");
    panel.api.issuable = { ...panel.api.issuable, salesOrders: true };
    assert.deepEqual(plain(panel.api.datasetScopes.map(([ds, scope]) => [ds, scope])), [["sales", "fabric.sales.read"], ["inventory", "fabric.inventory.read"], [SO, "fabric.salesOrders.read"]]);
    panel.api.showCreate();
    assert.match(html, /name="ds-salesOrders" value="salesOrders" >/, "offered, not checked");
    assert.match(html, /name="ds-sales" value="sales" checked/);
    assert.match(html, /fabric\.salesOrders\.read/);
    const P = get("FabricApiPanel");
    assert.deepEqual(plain(P.DEFAULT_DATASETS), ["sales", "inventory"]);
    assert.equal(P.SCOPES["fabric.salesOrders.read"], "Sales Orders");
    assert.equal(P.SENSITIVE_SCOPES.has("fabric.salesOrders.read"), false);
    assert.equal(Object.keys(P.SCOPES).some((s) => /salesOrders\.sensitive/.test(s)), false, "no sensitive scope exists for it");
  });
});
