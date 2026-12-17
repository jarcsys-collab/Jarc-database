// Fabric Data: the Receiving Report dataset (receivingReport → FactReceivingReport), one row per receiving DOCUMENT.
//   - every Fabric reader reads it (audience "readers"); the vendor name is an ordinary field;
//   - its one sensitive field (Assigned_User_ID, a staff login) needs the dataset's OWN list, FABRIC_RECEIVING_REPORT_SENSITIVE_OIDS
//     (unset or empty: nobody). No other list unlocks it (not the cost readers', the ledger's or Purchase Orders'), and this list
//     unlocks no other dataset's sensitive field; it is left out of pages, the record view, fields=, search, filters, value
//     lists, sorts, exports, cursors, logs and errors, and is never filterable, sortable or searchable even when visible;
//   - 11 of the source's 14 fields are served: Zone_Code, Bin_Code (blank on every row) and ETag (null on every row) are not;
//     No_Series (one value today) is served, outside the default columns;
//   - record key Company + No (unique today; every sort still ends in _id); sorts date (fabric_receivingreport_date) and no
//     (fabric_receivingreport_no);
//   - Assignment_Date is Business Central's blank date (0001-01-01) on almost every row: served as null, never a real date; a
//     blank Posting_Date would be blank too and never the earliest date;
//   - the source can be behind today: /status reports its newest posting date as it is, and in indexed mode the default window is
//     the 30 days ending at the newest date that is not after today (never at today, never in the future);
//   - under FABRIC_UNINDEXED_SCAN_MAX (as the source is today) it is served in small mode without any index and System Health
//     says small_mode / healthy; above it, 503 FABRIC_INDEX_REQUIRED without the date index and Fabric degraded until BOTH
//     indexes exist. The app never creates an index;
//   - complete exports through the established contract (NDJSON, partitions, checkpoints, cursor / resumeFrom).
// Offline: JARC on its fake MongoDB, local Entra test keys, Fabric on tests/support/fabric-fake.js. Synthetic data only
// (TESTCO1…, RR-00000…, Synthetic Vendor n); the sensitive field of the fixture carries the marker ZZRRSENS.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs"), path = require("path"), vm = require("vm");
const express = require("express");
const { createFabricData, fabricDataRouter, fabricLimiter, fabricSessionGrants } = require("../src/fabric");
const { DATASETS, DATASET_NAMES, READER_DATASET_NAMES, COLLECTIONS, RECEIVING_REPORT_FIELDS, RECEIVING_REPORT_SENSITIVE, permittedFields, sensitiveFor } = require("../src/fabric/datasets");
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
const { FabricFakeClient, row, inventoryRows, purchaseOrderRows, receivingReportRows, rrRow, DEFAULT_INDEXES, INVENTORY_INDEXES, PO_INDEXES, RR_INDEXES, RR_SENSITIVE_MARKER, PO_SENSITIVE_MARKER, ID_ONLY } = require("./support/fabric-fake");

const KEY = crypto.randomBytes(32);
const RR = "receivingReport", COLLECTION = "FactReceivingReport", FIELD = "Assigned_User_ID";
const code = (res) => res.body?.error?.code;
const guid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const baseEnv = (extra = {}) => entraEnv({ JARC_FEATURE_FABRIC_DATA: "true", FABRIC_MONGODB_URI: "mongodb://fabric.invalid", FABRIC_MONGODB_DB_NAME: "FabricTestDb", ...extra });
const leaks = (value) => new RegExp(RR_SENSITIVE_MARKER, "i").test(typeof value === "string" ? value : JSON.stringify(value));
const hex = (r) => r._id.toHexString();
const cmpV = (a, b) => (a === b ? 0 : a < b ? -1 : 1);
// The date index { Posting_Date: -1, Company: 1, No: 1, _id: 1 }: desc walks it forwards, asc is its exact reverse.
const dateOrder = (dir) => (a, b) => dir * (a.Posting_Date - b.Posting_Date) || -dir * cmpV(a.Company, b.Company) || -dir * cmpV(a.No, b.No) || -dir * cmpV(hex(a), hex(b));
const dayOf = (d) => d.toISOString().slice(0, 10);
const READER_FIELDS = permittedFields(DATASETS[RR], false);

describe("The registry entry", () => {
  const ds = DATASETS[RR];
  test("11 served fields of the source's 14, typed; audience readers; record key, sorts ending in _id and their indexes", () => {
    assert.deepEqual(DATASET_NAMES, ["sales", "inventory", "customerLedger", "purchaseOrders", "salesOrders", RR, "issuance"]);
    assert.deepEqual(READER_DATASET_NAMES, ["sales", "inventory", "purchaseOrders", "salesOrders", RR, "issuance"], "an every-reader dataset");
    assert.equal(COLLECTIONS[DATASET_NAMES.indexOf(RR)], COLLECTION);
    assert.deepEqual([ds.collection, ds.label, ds.audience], [COLLECTION, "Receiving Report", "readers"]);
    assert.equal(ds.fields, RECEIVING_REPORT_FIELDS);
    assert.deepEqual([...RECEIVING_REPORT_FIELDS].sort(), ["Assigned_User_ID", "Assignment_Date", "Buy_from_Vendor_Name", "Company", "Document_Status", "Location_Code", "No", "No_Series", "Posting_Date", "Reference_Document_No", "Whse_Receipt_No"]);
    // Not served: blank or null on every row of the source. Asking for one is asking for a name that doesn't exist.
    for (const f of ["Zone_Code", "Bin_Code", "ETag"]) assert.equal(ds.fields.includes(f), false, f);
    // Served although it holds one value today: a second series would otherwise arrive unseen. Not in the initial table.
    assert.ok(ds.fields.includes("No_Series") && !ds.defaultColumns.includes("No_Series"));
    assert.deepEqual(ds.recordKey, ["Company", "No"]);
    assert.equal(ds.recordKeyUnique, undefined, "Company + No names one document (a row key, unlike Sales Orders)");
    assert.deepEqual([ds.dateField, ds.companyField, ds.defaultSort], ["Posting_Date", "Company", "date"]);
    assert.deepEqual(Object.keys(ds.sorts), ["date", "no"]);
    for (const s of Object.values(ds.sorts)) assert.deepEqual(s.keys.at(-1), ["_id", 1], "every sort ends in _id");
    assert.deepEqual([ds.sorts.no.requiresCompany, ds.sorts.no.noDateWindow], [true, true]);
    assert.deepEqual(requiredFor(RR, true), [
      { name: "fabric_receivingreport_date", keys: { Posting_Date: -1, Company: 1, No: 1, _id: 1 }, neededFor: ["sort:date"] },
      { name: "fabric_receivingreport_no", keys: { Company: 1, No: 1, _id: 1 }, neededFor: ["sort:no"] }
    ]);
    assert.deepEqual(Object.keys(requiredFor(RR, true)[0].keys), ["Posting_Date", "Company", "No", "_id"], "key order matters");
    assert.deepEqual([ds.maxDays, ds.windowOptionalWhenSmall, ds.defaultWindowEndsByToday, ds.defaultWindowAtLatestPast], [92, true, true, true]);
    assert.equal(ds.baseFilter, undefined, "no row is left out");
    assert.deepEqual(ds.blankDateFields, ["Posting_Date", "Assignment_Date"]);
    assert.deepEqual([ds.types.Posting_Date, ds.types.Assignment_Date, ds.types.No ?? "string"], ["date", "date", "string"]);
    assert.deepEqual(Object.fromEntries(Object.entries(ds.filters).map(([k, f]) => [k, f.field])), { company: "Company", status: "Document_Status", no: "No", whseReceiptNo: "Whse_Receipt_No", locationCode: "Location_Code" });
    assert.ok(Object.isFrozen(ds));
  });

  test("the one sensitive field: never a default column, filter, search field, value list, key or sort; the vendor name is ordinary", () => {
    assert.deepEqual(ds.sensitive, [FIELD]);
    assert.deepEqual([...RECEIVING_REPORT_SENSITIVE], [FIELD]);
    assert.deepEqual([READER_FIELDS.length, permittedFields(ds, true).length], [10, 11]);
    assert.deepEqual(permittedFields(ds, true), ds.fields);
    const used = [...ds.defaultColumns, ...ds.searchFields.map(([f]) => f), ...Object.values(ds.filters).map((f) => f.field), ...ds.filtering.categories, ...ds.filtering.valueSearch, ...ds.recordKey, ...Object.values(ds.indexes).flatMap((i) => Object.keys(i.keys)), ds.dateField];
    assert.equal(used.includes(FIELD), false);
    assert.ok(READER_FIELDS.includes("Buy_from_Vendor_Name") && ds.defaultColumns.includes("Buy_from_Vendor_Name"));
  });

  test("sensitiveFor: only the dataset's own flag; no other permission implies it, and it implies no other (no inheritance either way)", () => {
    assert.equal(ds.sensitiveFlag, "receivingReportSensitive");
    assert.equal(sensitiveFor({ sensitive: true, cost: true }, ds), false, "the sales/inventory sensitive flag");
    assert.equal(sensitiveFor({ customerLedgerSensitive: true }, ds), false, "the ledger's flag");
    assert.equal(sensitiveFor({ purchaseOrdersSensitive: true }, ds), false, "Purchase Orders' flag, although it guards a field of the same name there");
    assert.equal(sensitiveFor({ sensitive: true, cost: true, customerLedgerSensitive: true, purchaseOrdersSensitive: true }, ds), false);
    assert.equal(sensitiveFor({ receivingReportSensitive: "true" }, ds), false, "only the boolean true");
    assert.equal(sensitiveFor(null, ds), false);
    assert.equal(sensitiveFor({ receivingReportSensitive: true }, ds), true);
    for (const other of ["sales", "inventory", "customerLedger", "purchaseOrders", "salesOrders", "issuance"]) assert.equal(sensitiveFor({ receivingReportSensitive: true }, DATASETS[other]), false, other);
    assert.equal(sensitiveFor({ issuanceSensitive: true }, ds), false, "Issuance's flag");
    assert.equal(sensitiveFor({ purchaseOrdersSensitive: true }, DATASETS.purchaseOrders), true, "unchanged for Purchase Orders");
  });
});

describe("Configuration: FABRIC_RECEIVING_REPORT_SENSITIVE_OIDS", () => {
  const R1 = guid(1), R2 = guid(2), R3 = guid(3), OUT = guid(9);
  const env = (extra) => baseEnv({ FABRIC_DATA_READER_OIDS: [R1, R2, R3].join(","), FABRIC_DATA_COST_READER_OIDS: R1, FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS: R2, ...extra });
  test("unset or empty: nobody; listed: lower-cased; each must be a reader; at most 50; no other setting changes", () => {
    const without = loadConfig(env({})).fabricData;
    for (const v of [undefined, ""]) assert.deepEqual(loadConfig(env({ FABRIC_RECEIVING_REPORT_SENSITIVE_OIDS: v })).fabricData.receivingReportSensitiveObjectIds, []);
    const cfg = loadConfig(env({ FABRIC_RECEIVING_REPORT_SENSITIVE_OIDS: `${R3.toUpperCase()},${R1}` })).fabricData;
    assert.deepEqual(cfg.receivingReportSensitiveObjectIds, [R3, R1]);
    for (const k of ["readerObjectIds", "costReaderObjectIds", "customerLedgerReaderObjectIds", "customerLedgerSensitiveObjectIds", "purchaseOrdersSensitiveObjectIds"]) assert.deepEqual(cfg[k], without[k], k);
    assert.throws(() => loadConfig(env({ FABRIC_RECEIVING_REPORT_SENSITIVE_OIDS: OUT })), (e) => e instanceof ConfigError && /FABRIC_RECEIVING_REPORT_SENSITIVE_OIDS must also be in FABRIC_DATA_READER_OIDS/.test(e.message));
    assert.throws(() => loadConfig(env({ FABRIC_RECEIVING_REPORT_SENSITIVE_OIDS: "not-a-guid" })), ConfigError);
    const many = Array.from({ length: 51 }, (_, i) => guid(100 + i));
    assert.throws(() => loadConfig(baseEnv({ FABRIC_DATA_READER_OIDS: many.slice(0, 50).join(","), FABRIC_RECEIVING_REPORT_SENSITIVE_OIDS: many.join(",") })), (e) => e instanceof ConfigError && /at most 50/.test(e.message));
    // (That the collection can never be the employee directory is checked in employees-config.test.js.)
  });

  test("grants: every reader gets the dataset; its sensitive flag only from its own list, never from the cost or Purchase Orders lists, and the reverse", () => {
    const tenantId = "11111111-1111-4111-8111-111111111111";
    const cfg = { readerObjectIds: [R1, R2, R3], costReaderObjectIds: [R1], purchaseOrdersSensitiveObjectIds: [R2], receivingReportSensitiveObjectIds: [R3] };
    const id = (oid, tid = tenantId) => ({ tenantId: tid, objectId: oid });
    const ALL = ["sales", "inventory", "purchaseOrders", "salesOrders", RR, "issuance"];
    assert.deepEqual(fabricSessionGrants(id(R1), cfg, tenantId), { datasets: ALL, customerLedgerSensitive: false, purchaseOrdersSensitive: false, receivingReportSensitive: false, issuanceSensitive: false }, "a cost reader");
    assert.deepEqual(fabricSessionGrants(id(R2), cfg, tenantId), { datasets: ALL, customerLedgerSensitive: false, purchaseOrdersSensitive: true, receivingReportSensitive: false, issuanceSensitive: false }, "a Purchase Orders sensitive reader");
    assert.deepEqual(fabricSessionGrants(id(R3), cfg, tenantId), { datasets: ALL, customerLedgerSensitive: false, purchaseOrdersSensitive: false, receivingReportSensitive: true, issuanceSensitive: false });
    assert.deepEqual(fabricSessionGrants(id(OUT), cfg, tenantId), { datasets: [], customerLedgerSensitive: false, purchaseOrdersSensitive: false, receivingReportSensitive: false, issuanceSensitive: false });
    assert.deepEqual(fabricSessionGrants(id(R3, "22222222-2222-4222-8222-222222222222"), cfg, tenantId).receivingReportSensitive, false, "another tenant: nothing");
    // On the sensitive list but no longer a reader: nothing at all.
    assert.deepEqual(fabricSessionGrants(id(R3), { ...cfg, readerObjectIds: [R1] }, tenantId), { datasets: [], customerLedgerSensitive: false, purchaseOrdersSensitive: false, receivingReportSensitive: false, issuanceSensitive: false });
    // The list missing from the config (older configs, tests): fails closed.
    assert.equal(fabricSessionGrants(id(R3), { readerObjectIds: [R3], costReaderObjectIds: [R3], purchaseOrdersSensitiveObjectIds: [R3] }, tenantId).receivingReportSensitive, false);
  });
});

describe("The Receiving Report over the service (fixed clock, synthetic rows)", () => {
  // Months after the newest document in the fixture, as in production.
  const NOW = new Date("2026-12-17T10:00:00Z");
  // Every OTHER sensitive permission, and not this dataset's.
  const READER = Object.freeze({ datasets: new Set(DATASET_NAMES), sensitive: true, cost: true, customerLedgerSensitive: true, purchaseOrdersSensitive: true, receivingReportSensitive: false, issuanceSensitive: false });
  const SENS = Object.freeze({ datasets: new Set(DATASET_NAMES), sensitive: false, customerLedgerSensitive: false, purchaseOrdersSensitive: false, receivingReportSensitive: true, issuanceSensitive: false });
  const rejectsWith = (p, c) => assert.rejects(p, (e) => { assert.equal(e.code, c); return true; });
  function make({ indexes = RR_INDEXES, scanMax = "100", rows = receivingReportRows(300) } = {}) {
    const config = loadConfig(baseEnv(scanMax === null ? {} : { FABRIC_UNINDEXED_SCAN_MAX: scanMax })).fabricData;
    const client = new FabricFakeClient({ docs: [row({ invoice_date: new Date("2026-03-10T00:00:00Z") })], indexes: DEFAULT_INDEXES, inventory: { docs: inventoryRows(20), indexes: INVENTORY_INDEXES }, receivingReport: { docs: rows, indexes } });
    const log = { lines: [], warn(...a) { this.lines.push(a.map(String).join(" ")); }, error(...a) { this.lines.push(a.map(String).join(" ")); } };
    const fabric = createFabricData({ config, logger: log, createClient: () => client, now: () => NOW });
    return { ...fabric, client, rows, log, config };
  }
  const walk = async (s, q, access = READER) => {
    const items = []; let cursor, pages = 0, first;
    do {
      const page = await s.service.listRecords(RR, { ...q, ...(cursor ? { cursor } : {}) }, access);
      first ??= page;
      assert.equal(leaks(cursor || ""), false);
      items.push(...page.items); cursor = page.pagination.nextCursor; pages += 1;
      assert.ok(pages < 200);
    } while (cursor);
    return { items, pages, first };
  };
  const W = { dateFrom: "2026-01-01", dateTo: "2026-03-31" };
  const inW = (rows) => rows.filter((r) => dayOf(r.Posting_Date) <= "2026-03-31" && dayOf(r.Posting_Date) >= "2026-01-01");

  test("freshness: /status reports the source's newest posting date as it is; the default window is the 30 days ending there, not at today", async () => {
    const s = make();
    try {
      const latest = s.rows.reduce((m, r) => (r.Posting_Date > m ? r.Posting_Date : m), new Date(0));
      const st = (await s.service.status(READER)).datasets[RR];
      assert.deepEqual([st.label, st.mode, st.available], ["Receiving Report", "indexed", true]);
      assert.equal(st.latestDate, latest.toISOString());
      assert.equal(st.latestDateNotAfterToday, latest.toISOString());
      assert.ok(Date.parse(st.latestDate) < NOW.getTime() - 200 * 86400000, "the fixture's newest date is months before the clock");
      assert.equal(st.undated, false);
      const page = await s.service.listRecords(RR, {}, READER);
      assert.deepEqual(page.window, { field: "Posting_Date", dateFrom: dayOf(new Date(latest.getTime() - 29 * 86400000)), dateTo: dayOf(latest), defaulted: true });
      assert.ok(page.items.length > 0, "the default view is not empty although nothing was posted in the last 30 days");
      assert.deepEqual(page.fields, DATASETS[RR].defaultColumns);
    } finally { await s.close(); }
  });

  test("a future-dated document never moves the default window or the stated latest date into the future; explicit dates still reach it", async () => {
    const rows = [...receivingReportRows(300), rrRow({ Company: "TESTCO1", No: "RR-90000", Posting_Date: new Date("2027-03-01T00:00:00Z"), Document_Status: " ", Assignment_Date: new Date("0001-01-01T00:00:00Z") })];
    const s = make({ rows });
    try {
      const st = (await s.service.status(READER)).datasets[RR];
      assert.equal(st.latestDate, "2027-03-01T00:00:00.000Z", "the source's newest date is reported as it is");
      assert.equal(st.latestDateNotAfterToday, "2026-04-28T00:00:00.000Z");
      assert.equal((await s.service.listRecords(RR, {}, READER)).window.dateTo, "2026-04-28");
      assert.equal((await s.service.listRecords(RR, { dateFrom: "2027-03-01", dateTo: "2027-03-01" }, READER)).items.length, 1);
    } finally { await s.close(); }
  });

  test("blank dates: Assignment_Date 0001-01-01 is served as null (and a real one as a date); a blank Posting_Date is shown blank and is never the earliest date", async () => {
    const blank = rrRow({ Company: "TESTCO1", No: "RR-BLANK", Posting_Date: new Date("0001-01-01T00:00:00Z"), Document_Status: " ", Assignment_Date: new Date("0001-01-01T00:00:00Z"), Buy_from_Vendor_Name: "Synthetic Vendor 1" });
    const s = make({ rows: [...receivingReportRows(300), blank] });
    try {
      const st = (await s.service.status(READER)).datasets[RR];
      assert.equal(st.earliestDate, "2026-01-01T00:00:00.000Z", "never year 1");
      // The sort and index contract is untouched: the row keeps its stored place, so a window over year 1 still reaches it.
      const old = await s.service.listRecords(RR, { dateFrom: "0001-01-01", dateTo: "0001-01-31", fields: "No,Posting_Date" }, READER);
      assert.deepEqual(old.items.map((i) => [i.id, i.values.Posting_Date]), [[hex(blank), null]]);
      assert.equal((await s.service.listRecords(RR, {}, READER)).window.dateTo, "2026-04-28", "the default window is where it was");
      const all = await walk(s, { ...W, limit: "200", fields: "No,Posting_Date,Assignment_Date" });
      assert.equal(all.items.length, inW(s.rows.slice(0, 300)).length);
      const dated = all.items.filter((i) => i.values.Assignment_Date !== null);
      assert.ok(dated.length > 0 && dated.length < all.items.length / 10, "almost every row has no assignment date");
      for (const i of dated) assert.match(i.values.Assignment_Date, /^2026-/);
      assert.equal(JSON.stringify(all.items).includes("0001-01-01"), false);
      const rec = await s.service.getRecord(RR, blank._id, READER);
      assert.deepEqual(rec.record.fields.filter((f) => f.type === "date").map((f) => [f.name, f.value]), [["Posting_Date", null], ["Assignment_Date", null]]);
    } finally { await s.close(); }
  });

  test("the date sort: keyset paging in both directions over every row, in index order, each row once; page sizes 200 (max), 37 and the default", async () => {
    const s = make();
    try {
      const expected = inW(s.rows);
      for (const [dir, sign] of [["desc", -1], ["asc", 1]]) for (const limit of ["200", "37", undefined]) {
        const got = await walk(s, { ...W, dir, ...(limit ? { limit } : {}), fields: "Company,No" });
        assert.deepEqual(got.items.map((i) => i.id), [...expected].sort(dateOrder(sign)).map(hex), `${dir} ${limit}`);
        assert.ok(got.pages >= Math.ceil(expected.length / Number(limit || 100)), `${dir} ${limit}: more than one page`);
      }
    } finally { await s.close(); }
  });

  test("the no sort: per company, no date window, in key order both ways; needs a company; a cursor is bound to its company", async () => {
    const s = make();
    try {
      const mine = s.rows.filter((r) => r.Company === "TESTCO1").sort((a, b) => cmpV(a.No, b.No) || cmpV(hex(a), hex(b)));
      const asc = await walk(s, { sort: "no", company: "TESTCO1", dir: "asc", limit: "37" });
      assert.deepEqual(asc.items.map((i) => i.id), mine.map(hex));
      assert.deepEqual(asc.first.window, { field: "Posting_Date", dateFrom: null, dateTo: null, defaulted: false, all: true });
      const desc = await walk(s, { sort: "no", company: "TESTCO1", dir: "desc", limit: "200" });
      assert.deepEqual(desc.items.map((i) => i.id), [...mine].reverse().map(hex));
      await rejectsWith(s.service.listRecords(RR, { sort: "no" }, READER), "VALIDATION_ERROR");
      await rejectsWith(s.service.listRecords(RR, { sort: "no", company: "TESTCO1", ...W }, READER), "VALIDATION_ERROR");
      await rejectsWith(s.service.listRecords(RR, { sort: "no", company: "TESTCO2", cursor: asc.first.pagination.nextCursor, limit: "37", dir: "asc" }, READER), "VALIDATION_ERROR");
    } finally { await s.close(); }
  });

  test("filters, search and value lists; the source's single-space status is a value of its own in a filter and a blank in a value list", async () => {
    const s = make();
    try {
      const expected = inW(s.rows);
      const cases = [
        [{ status: "Completely Put Away" }, (r) => r.Document_Status === "Completely Put Away"], [{ status: " " }, (r) => r.Document_Status === " "],
        [{ company: "TESTCO2" }, (r) => r.Company === "TESTCO2"], [{ no: "RR-00007" }, (r) => r.No === "RR-00007"], [{ whseReceiptNo: "WR-00008" }, (r) => r.Whse_Receipt_No === "WR-00008"],
        [{ locationCode: "WH2" }, (r) => r.Location_Code === "WH2"], [{ q: "RR-0001" }, (r) => r.No.startsWith("RR-0001")], [{ q: "vendor 3" }, (r) => /vendor 3/i.test(r.Buy_from_Vendor_Name)]
      ];
      for (const [q, f] of cases) {
        const got = await walk(s, { ...W, limit: "200", ...q });
        assert.deepEqual(got.items.map((i) => i.id).sort(), expected.filter(f).map(hex).sort(), JSON.stringify(q));
        assert.ok(got.items.length > 0, JSON.stringify(q));
      }
      const statuses = await s.values.list(RR, { field: "Document_Status" }, READER);
      assert.deepEqual(statuses.values.map((v) => v.value), [null, "Completely Put Away", "Partially Put Away"]);
      assert.equal(statuses.values[0].blank, true);
      assert.deepEqual((await s.values.list(RR, { field: "No_Series" }, READER)).values.map((v) => v.value), ["TEST-SERIES"]);
      assert.equal((await s.values.list(RR, { field: "Buy_from_Vendor_Name", q: "s" }, READER)).values.length, 7, "the vendor name is an ordinary, searchable field");
      // Searching for the sensitive value finds nothing: that field is never searched, whoever asks.
      for (const access of [READER, SENS]) assert.equal((await s.service.listRecords(RR, { ...W, q: RR_SENSITIVE_MARKER }, access)).items.length, 0);
    } finally { await s.close(); }
  });

  test("the sensitive field and the three unserved fields are refused exactly like a name that doesn't exist, before any query; no other permission unlocks the sensitive one", async () => {
    const s = make();
    try {
      const before = s.client.queries(COLLECTION).length;
      const answer = async (q, access) => { try { await s.service.listRecords(RR, { ...W, ...q }, access); return "ok"; } catch (e) { return JSON.stringify([e.status, e.code, e.message, e.details ?? null]); } };
      const asks = [(n) => ({ fields: `No,${n}` }), (n) => ({ sort: n }), (n) => ({ q: "abc", searchField: n })];
      for (const name of [FIELD, "Zone_Code", "Bin_Code", "ETag", "upstream_new_field"]) for (const ask of asks) {
        const got = await answer(ask(name), READER), unknown = await answer(ask("No_Such_Field"), READER);
        assert.match(got, /^\[400,"VALIDATION_ERROR"/, `${name} ${JSON.stringify(ask(name))}`);
        assert.equal(got.split(name).join("No_Such_Field"), unknown, `${name}: the same answer as an unknown name`);
      }
      await rejectsWith(s.service.listRecords(RR, { ...W, [FIELD]: "x" }, READER), "VALIDATION_ERROR");
      await rejectsWith(s.values.list(RR, { field: FIELD }, READER), "VALIDATION_ERROR");
      assert.equal(s.client.queries(COLLECTION).length, before, "refused before any query");
      // The approved reader gets the column, and still can't filter, order, search or list values by it.
      const own = await s.service.listRecords(RR, { ...W, fields: `No,${FIELD}`, limit: "5" }, SENS);
      for (const i of own.items) assert.match(i.values[FIELD], new RegExp(`^${RR_SENSITIVE_MARKER}-USER-\\d$`));
      for (const q of [{ sort: FIELD }, { [FIELD]: "x" }, { q: "abc", searchField: FIELD }]) await rejectsWith(s.service.listRecords(RR, { ...W, ...q }, SENS), "VALIDATION_ERROR");
      await rejectsWith(s.values.list(RR, { field: FIELD }, SENS), "VALIDATION_ERROR");
      for (const f of ["Zone_Code", "Bin_Code", "ETag"]) await rejectsWith(s.service.listRecords(RR, { ...W, fields: `No,${f}` }, SENS), "VALIDATION_ERROR");
      // Pages for everyone else: never the value, in items or cursors.
      const reader = await walk(s, { ...W, limit: "37" });
      assert.equal(leaks(reader.items), false);
      assert.equal(JSON.stringify(reader.items).includes("never returned"), false);
    } finally { await s.close(); }
  });

  test("the record view: by id, with its Company + No key; 10 fields for a reader, 11 for the approved reader", async () => {
    const s = make();
    try {
      const source = s.rows[3];
      const plain = await s.service.getRecord(RR, source._id, READER);
      assert.deepEqual(plain.record.key, { Company: source.Company, No: source.No });
      assert.equal(plain.record.keyUnique, undefined, "a row key: nothing says otherwise");
      assert.deepEqual(plain.record.fields.map((f) => f.name), READER_FIELDS);
      assert.equal(leaks(plain), false);
      assert.equal(plain.access.sensitive, false);
      const full = await s.service.getRecord(RR, source._id, SENS);
      assert.deepEqual(full.record.fields.map((f) => f.name), RECEIVING_REPORT_FIELDS);
      assert.equal(full.record.fields.find((f) => f.name === FIELD).value, source[FIELD]);
      assert.equal(full.access.sensitive, true);
      for (const gone of ["Zone_Code", "Bin_Code", "ETag", "never returned"]) assert.equal(JSON.stringify(full).includes(gone), false, gone);
    } finally { await s.close(); }
  });

  test("a collection under the default scan limit with only _id (the source's situation): small mode, every row without a window, both sorts; System Health says small_mode and stays healthy; nothing is created", async () => {
    // A synthetic size: some thousands of documents, under the default scan limit.
    const SMALL_N = 5000;
    const s = make({ rows: receivingReportRows(SMALL_N, { days: 1000 }), indexes: ID_ONLY, scanMax: null });
    try {
      assert.equal(s.config.unindexedScanMax, 20000);
      const st = (await s.service.status(READER)).datasets[RR];
      assert.deepEqual([st.available, st.mode, st.estimate, st.sorts], [true, "small", SMALL_N, { date: "small", no: "small" }]);
      assert.deepEqual(st.missingIndexes.map((m) => m.name), ["fabric_receivingreport_date", "fabric_receivingreport_no"], "still named, so the owner can see what is recommended");
      assert.deepEqual([st.window.optional, st.window.maxDays], [true, null]);
      const first = await s.service.listRecords(RR, {}, READER);
      assert.deepEqual(first.window, { field: "Posting_Date", dateFrom: null, dateTo: null, defaulted: false, all: true }, "no default window: the newest documents first, all of them reachable");
      const all = await walk(s, { limit: "200", fields: "No" });
      assert.equal(all.items.length, SMALL_N);
      assert.equal(new Set(all.items.map((i) => i.id)).size, SMALL_N);
      assert.equal((await walk(s, { sort: "no", company: "TESTCO1", limit: "200", fields: "No" })).items.length, s.rows.filter((r) => r.Company === "TESTCO1").length);
      assert.equal((await walk(s, { dateFrom: "2026-01-01", dateTo: "2026-01-31", limit: "200" })).items.length, s.rows.filter((r) => dayOf(r.Posting_Date) <= "2026-01-31").length, "a date filter still works");
      const snap = await s.health.snapshot();
      assert.deepEqual([snap.datasets[RR].state, snap.datasets[RR].mode, snap.datasets[RR].estimate, snap.datasets[RR].scanMax], ["small_mode", "small", SMALL_N, 20000]);
      assert.deepEqual(snap.datasets[RR].requiredIndexes.map((r) => [r.name, r.present]), [["fabric_receivingreport_date", false], ["fabric_receivingreport_no", false]]);
      assert.equal(overallStatus(snap, READER_DATASET_NAMES), "healthy");
      assert.equal(generalView(snap).status, "healthy");
      assert.equal(s.client.calls.some((c) => /createIndex|dropIndex|insert|update|delete/i.test(c.op)), false);
      assert.equal(s.client.listCollectionsCalls, 0);
    } finally { await s.close(); }
  });

  test("over the scan limit: without the date index 503 FABRIC_INDEX_REQUIRED before any query and Fabric degraded; with the date index only, data is served, sort=no answers 503 and health still says index_missing; both: ok", async () => {
    const none = make({ indexes: ID_ONLY });
    try {
      const before = none.client.queries(COLLECTION).length;
      await rejectsWith(none.service.listRecords(RR, {}, READER), "FABRIC_INDEX_REQUIRED");
      await rejectsWith(none.values.list(RR, { field: "Document_Status" }, READER), "FABRIC_INDEX_REQUIRED");
      assert.equal(none.client.queries(COLLECTION).length, before, "no unindexed query was sent");
      const st = (await none.service.status(READER)).datasets[RR];
      assert.deepEqual([st.available, st.mode, st.reason], [false, "unavailable", "FABRIC_INDEX_REQUIRED"]);
      const snap = await none.health.snapshot();
      assert.equal(snap.datasets[RR].state, "index_missing");
      assert.equal(overallStatus(snap, READER_DATASET_NAMES), "degraded");
      assert.deepEqual(generalView(snap), { detail: false, status: "degraded", checkedAt: snap.checkedAt });
      assert.deepEqual(Object.keys(detailedView(snap).datasets), ["sales", "inventory", "purchaseOrders", "salesOrders", RR, "issuance"]);
      assert.equal((await none.service.listRecords("inventory", {}, READER)).items.length > 0, true, "the other datasets are unaffected");
      assert.equal(none.client.calls.some((c) => /createIndex/i.test(c.op)), false);
    } finally { await none.close(); }
    const dateOnly = make({ indexes: [RR_INDEXES[0], RR_INDEXES[1]] });
    try {
      assert.ok((await dateOnly.service.listRecords(RR, {}, READER)).items.length > 0);
      await rejectsWith(dateOnly.service.listRecords(RR, { sort: "no", company: "TESTCO1" }, READER), "FABRIC_INDEX_REQUIRED");
      const snap = await dateOnly.health.snapshot();
      assert.deepEqual(snap.datasets[RR].requiredIndexes.map((r) => [r.name, r.present]), [["fabric_receivingreport_date", true], ["fabric_receivingreport_no", false]]);
      assert.deepEqual([snap.datasets[RR].state, overallStatus(snap, READER_DATASET_NAMES)], ["index_missing", "degraded"]);
    } finally { await dateOnly.close(); }
    const both = make();
    try {
      const snap = await both.health.snapshot();
      assert.deepEqual([snap.datasets[RR].state, overallStatus(snap, READER_DATASET_NAMES)], ["ok", "healthy"]);
    } finally { await both.close(); }
  });

  test("logging: no log line ever carries a field value (vendor, document number, staff login), in success or failure", async () => {
    const s = make();
    try {
      await walk(s, { ...W, limit: "200" });
      await walk(s, { ...W, limit: "200", fields: `No,${FIELD}` }, SENS);
      await s.service.listRecords(RR, { ...W, [FIELD]: "x" }, READER).catch(() => {});
      await s.service.getRecord(RR, s.rows[0]._id, SENS);
      s.client.failNext(Object.assign(new Error(`E11000 ${RR_SENSITIVE_MARKER}-USER-1 RR-00001 Synthetic Vendor 1`), { code: 50, codeName: "MaxTimeMSExpired" }));
      await s.service.listRecords(RR, { ...W }, SENS).catch(() => {});
      await s.health.snapshot(); await s.health.tick();
      const text = s.log.lines.join("\n");
      assert.equal(leaks(text), false);
      assert.doesNotMatch(text, /RR-\d{5}|WR-\d{5}|Synthetic Vendor|TEST-SERIES|TESTCO\d/);
    } finally { await s.close(); }
  });
});

describe("Complete export (GET /receivingReport/export)", () => {
  const NOW = new Date("2026-12-17T10:00:00Z");
  const ROWS = receivingReportRows(900);
  const SESSION = Object.freeze({ datasets: new Set(DATASET_NAMES), sensitive: true, cost: true, customerLedgerSensitive: true, purchaseOrdersSensitive: true, receivingReportSensitive: false, via: "session", actorId: "u1" });
  const SESSION_SENS = Object.freeze({ ...SESSION, sensitive: false, cost: false, customerLedgerSensitive: false, purchaseOrdersSensitive: false, receivingReportSensitive: true, actorId: "u2" });
  const servers = [];
  after(async () => { for (const s of servers) await new Promise((r) => s.close(r)); });
  async function stack({ rows = ROWS, access = SESSION, indexes = RR_INDEXES, scanMax = "100" } = {}) {
    const config = loadConfig(baseEnv(scanMax === null ? {} : { FABRIC_UNINDEXED_SCAN_MAX: scanMax })).fabricData;
    const client = new FabricFakeClient({ docs: [], indexes: DEFAULT_INDEXES, receivingReport: { docs: rows, indexes } });
    const fabric = createFabricData({ config, logger: { warn() {}, error() {} }, createClient: () => client, now: () => NOW });
    const app = express();
    app.use("/fabric", (req, res, next) => { req.fabricAccess = access; next(); }, fabricDataRouter({ service: fabric.service, logger: { error() {} }, limiter: fabricLimiter({ perWindow: 100000 }), exportSlots: new ExportSlots(FABRIC_EXPORT_CAPS) }));
    const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    servers.push(server);
    return { url: `http://127.0.0.1:${server.address().port}/fabric`, client, fabric };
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

  test("full history with no dates: every document once, complete:true with the count, more than one page and more than one partition", async () => {
    const s = await stack();
    const r = await exportOf(`${s.url}/${RR}/export`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /^application\/x-ndjson; charset=utf-8/);
    const [start] = r.lines;
    assert.deepEqual([start.type, start.dataset, start.complete, start.fullHistory, start.dateFrom, start.dateTo], ["start", RR, false, true, "2026-01-01", "2026-04-28"]);
    assert.deepEqual(endOf(r), { type: "end", complete: true, count: ROWS.length });
    const got = records(r).map((x) => x.id);
    assert.equal(new Set(got).size, got.length, "no record twice");
    assert.deepEqual([...got].sort(), idsOf(ROWS));
    const parts = r.lines.filter((l) => l.type === "partition");
    assert.ok(parts.filter((p) => !p.undated && p.count > 0).length > 1, "more than one dated partition (the fixture spans more than 92 days)");
    for (const p of parts.filter((x) => !x.undated)) assert.ok((Date.parse(p.dateTo) - Date.parse(p.dateFrom)) / 86400000 + 1 <= 92);
    assert.equal(parts.reduce((n, p) => n + p.count, 0), ROWS.length);
    assert.ok(r.lines.some((l) => l.type === "checkpoint" && l.cursor), "checkpoints inside a partition of more than 200 rows");
    assert.deepEqual(Object.keys(records(r)[0].values), DATASETS[RR].defaultColumns);
    assert.equal(leaks(r.lines), false, "no sensitive value anywhere in the export (records, checkpoints, cursors)");
    assert.equal(JSON.stringify(r.lines).includes("0001-01-01"), false, "blank dates are null in an export too");
  });

  test("filters, fields and explicit dates are kept; the sensitive field is refused without the dataset's own permission and exported with it", async () => {
    const s = await stack();
    const filtered = await exportWhenFree(`${s.url}/${RR}/export?${qs({ company: "TESTCO3", status: "Completely Put Away", dateFrom: "2026-01-01", dateTo: "2026-02-28", fields: "Company,No,Document_Status" })}`);
    const expected = ROWS.filter((d) => d.Company === "TESTCO3" && d.Document_Status === "Completely Put Away" && dayOf(d.Posting_Date) <= "2026-02-28");
    assert.deepEqual(endOf(filtered), { type: "end", complete: true, count: expected.length });
    assert.ok(expected.length > 0);
    assert.deepEqual(records(filtered).map((x) => x.id).sort(), idsOf(expected));
    assert.deepEqual(Object.keys(records(filtered)[0].values), ["Company", "No", "Document_Status"]);
    const refused = await exportWhenFree(`${s.url}/${RR}/export?${qs({ fields: `Company,${FIELD}` })}`);
    assert.deepEqual([refused.status, refused.body?.error?.code], [400, "VALIDATION_ERROR"], "every other sensitive permission together does not unlock it");
    for (const bad of [{ limit: "10" }, { sort: "no" }, { dir: "asc" }]) assert.equal((await exportWhenFree(`${s.url}/${RR}/export?${qs(bad)}`)).status, 400, JSON.stringify(bad));
    const own = await stack({ access: SESSION_SENS });
    const allowed = await exportOf(`${own.url}/${RR}/export?${qs({ fields: `Company,No,${FIELD}` })}`);
    assert.deepEqual(endOf(allowed), { type: "end", complete: true, count: ROWS.length });
    const byId = new Map(ROWS.map((d) => [hex(d), d]));
    for (const rec of records(allowed)) assert.equal(rec.values[FIELD], byId.get(rec.id)[FIELD]);
  });

  test("an interrupted export continues from the last checkpoint cursor and from resumeFrom; the union is the full set", async () => {
    const s = await stack();
    const first = await exportWhenFree(`${s.url}/${RR}/export`, { stopWhen: (line, n) => line.type === "checkpoint" && n >= 250 });
    assert.equal(first.aborted, true);
    assert.equal(endOf(first), null, "an interrupted export has no end line: it is not complete");
    const checkpoint = first.lines.filter((l) => l.type === "checkpoint").at(-1);
    const seen = records(first).map((x) => x.id);
    const rest = await exportWhenFree(`${s.url}/${RR}/export?${qs({ cursor: checkpoint.cursor })}`);
    assert.equal(rest.status, 200, JSON.stringify(rest.body));
    assert.equal(endOf(rest).complete, true);
    const more = records(rest).map((x) => x.id);
    assert.equal(more.some((id) => seen.includes(id)), false, "nothing is sent twice");
    assert.deepEqual([...seen, ...more].sort(), idsOf(ROWS));
    const from = await exportWhenFree(`${s.url}/${RR}/export?${qs({ resumeFrom: checkpoint.resumeFrom })}`);
    assert.equal(endOf(from).complete, true);
    const again = new Set(records(from).map((x) => x.id));
    for (const id of more) assert.ok(again.has(id), "resumeFrom restarts its partition: everything after the checkpoint is there");
  });

  test("documents without a posting date (null or missing), one with the blank date and one dated in the future are each exported exactly once, the undated ones in the last partition", async () => {
    const missing = rrRow({ Company: "TESTCO1", No: "RR-U0001", Document_Status: " " });
    delete missing.Posting_Date;
    const extra = [
      missing,
      rrRow({ Company: "TESTCO2", No: "RR-U0002", Posting_Date: null, Document_Status: " " }),
      rrRow({ Company: "TESTCO2", No: "RR-B0001", Posting_Date: new Date("0001-01-01T00:00:00Z"), Document_Status: " " }),
      rrRow({ Company: "TESTCO3", No: "RR-F0001", Posting_Date: new Date("2027-03-01T00:00:00Z"), Document_Status: " " })
    ];
    const rows = [...receivingReportRows(300), ...extra];
    const s = await stack({ rows });
    const r = await exportWhenFree(`${s.url}/${RR}/export`);
    assert.deepEqual(endOf(r), { type: "end", complete: true, count: rows.length });
    const got = records(r).map((x) => x.id);
    assert.equal(new Set(got).size, got.length);
    assert.deepEqual([...got].sort(), idsOf(rows));
    assert.equal(r.lines[0].undated, true);
    const undated = r.lines.filter((l) => l.type === "partition" && l.undated);
    assert.deepEqual(undated.map((p) => p.count), [2]);
    assert.equal(r.lines.findLast((l) => l.type === "partition").undated, true, "the undated partition is the last one");
    // A date range is a filter, not "all data": it leaves the undated documents out, and says so.
    const dated = await exportWhenFree(`${s.url}/${RR}/export?${qs({ dateFrom: "2026-01-01", dateTo: "2027-12-31" })}`);
    assert.deepEqual([dated.lines[0].fullHistory, endOf(dated).count], [false, rows.length - 3]);
    assert.equal(JSON.stringify(records(r)).includes("0001-01-01"), false, "the blank date is exported as null, in its stored place");
  });

  test("small mode (as the source is today: only _id, under the scan limit): the export is complete without any index", async () => {
    const rows = receivingReportRows(700);
    const s = await stack({ rows, indexes: ID_ONLY, scanMax: null });
    const r = await exportWhenFree(`${s.url}/${RR}/export`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(endOf(r), { type: "end", complete: true, count: rows.length });
    assert.deepEqual(records(r).map((x) => x.id).sort(), idsOf(rows));
    assert.equal(s.client.calls.some((c) => /createIndex/i.test(c.op)), false);
  });

  test("access to another dataset is not access to this one: 403 INSUFFICIENT_SCOPE on schema, records, record and export", async () => {
    const s = await stack({ access: Object.freeze({ datasets: new Set(["sales", "inventory", "purchaseOrders", "salesOrders"]), sensitive: true, purchaseOrdersSensitive: true, receivingReportSensitive: true, via: "token", tokenId: "t1" }) });
    const before = s.client.queries(COLLECTION).length;
    for (const p of [`/${RR}/schema`, `/${RR}/records`, `/${RR}/records/${hex(ROWS[0])}`, `/${RR}/export`]) {
      const res = await fetch(s.url + p);
      assert.deepEqual([res.status, (await res.json()).error.code], [403, "INSUFFICIENT_SCOPE"], p);
    }
    assert.equal(s.client.queries(COLLECTION).length, before);
  });
});

// ---- The real app over fakes
let issuer, people;
const oids = (...ps) => ps.map((p) => p.oid).join(",");
before(async () => {
  issuer = await createTokenIssuer();
  people = {
    reader: issuer.person("Synthetic Reader"), costReader: issuer.person("Synthetic Cost Reader"), poSensitive: issuer.person("Synthetic Purchasing Sensitive"),
    rrSensitive: issuer.person("Synthetic Receiving Sensitive"), adminReader: issuer.person("Synthetic Admin Reader", { admin: true }),
    outsider: issuer.person("Synthetic Outsider"), jarcAdmin: issuer.person("Synthetic Jarc Admin", { admin: true })
  };
});
// costReader: sales/inventory sensitive. poSensitive: on the Purchase Orders sensitive list (and a cost reader).
// rrSensitive: on the Receiving Report sensitive list ONLY.
const envFor = (extra = {}) => baseEnv({
  FABRIC_DATA_READER_OIDS: oids(people.reader, people.costReader, people.poSensitive, people.rrSensitive, people.adminReader),
  FABRIC_DATA_COST_READER_OIDS: oids(people.costReader, people.poSensitive),
  FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS: oids(people.poSensitive),
  FABRIC_RECEIVING_REPORT_SENSITIVE_OIDS: oids(people.rrSensitive),
  ...extra
});
async function boot({ env = envFor(), rows = receivingReportRows(300), indexes = RR_INDEXES } = {}) {
  const fake = new FakeMongoClient();
  const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
  await connection.connect();
  await ensureDatabase(connection.db);
  const logger = { errors: [], warnings: [], error(...a) { this.errors.push(a.map(String).join(" ")); }, warn(...a) { this.warnings.push(a.map(String).join(" ")); } };
  const fabricLog = { lines: [], warn(...a) { this.lines.push(a.map(String).join(" ")); }, error(...a) { this.lines.push(a.map(String).join(" ")); } };
  const dataLayer = createDataLayer({ connection, logger, fileStore: new MemoryFileStore(), environment: "test" });
  const verify = createEntraVerifier({ ...issuer.config, keySet: issuer.keySet });
  // A copy the test may change (the lists are read on every request). Every own property is copied with its enumerability:
  // the connection string is a non-enumerable property (never in JSON or logs), which a spread would drop.
  const loaded = loadConfig(env).fabricData;
  const config = Object.create(Object.getPrototypeOf(loaded), Object.fromEntries(Object.entries(Object.getOwnPropertyDescriptors(loaded)).map(([k, d]) => [k, "value" in d ? { ...d, writable: true, configurable: true } : { ...d, configurable: true }])));
  const sales = [row({ Company: "TESTCO1", invoice_id: "1001", Line_No: 10000, invoice_date: new Date("2026-03-10T08:00:00Z"), landed_cost: "2.5" })];
  const fabricClient = new FabricFakeClient({ docs: sales, indexes: DEFAULT_INDEXES, inventory: { docs: inventoryRows(50), indexes: INVENTORY_INDEXES }, purchaseOrders: { docs: purchaseOrderRows(300), indexes: PO_INDEXES }, receivingReport: { docs: rows, indexes } });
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

describe("Session access (indexed)", () => {
  let env;
  const WINDOW = "dateFrom=2026-01-01&dateTo=2026-03-31";
  before(async () => { env = await boot({ env: envFor({ FABRIC_UNINDEXED_SCAN_MAX: "100" }) }); });
  after(() => env.close());

  test("non-readers: 403 as for every Fabric dataset; nothing is read", async () => {
    const before = env.fabricClient.queries(COLLECTION).length;
    for (const person of [people.outsider, people.jarcAdmin]) for (const p of [`/${RR}/schema`, `/${RR}/records`, `/${RR}/records/${"a".repeat(24)}`, `/${RR}/export`]) {
      const res = await get(env, person, p);
      assert.deepEqual([res.status, code(res)], [403, "FABRIC_DATA_FORBIDDEN"], `${person.name} ${p}`);
      assert.equal(leaks(res.text), false);
    }
    assert.equal(env.fabricClient.queries(COLLECTION).length, before);
  });

  test("every reader: listed in /status and /features; schema with 10 fields and no sensitive one, whatever their other permissions (Purchase Orders sensitive included)", async () => {
    for (const person of [people.reader, people.costReader, people.poSensitive, people.adminReader]) {
      const status = await get(env, person, "/status");
      assert.equal(status.status, 200);
      assert.deepEqual(status.body.access.datasets, ["sales", "inventory", "purchaseOrders", "salesOrders", RR, "issuance"], person.name);
      assert.deepEqual([status.body.datasets[RR].label, status.body.datasets[RR].mode], ["Receiving Report", "indexed"]);
      assert.ok((await env.as(person, "GET", "/api/v1/features")).body.features.fabricData.datasets.includes(RR), person.name);
      const schema = await get(env, person, `/${RR}/schema`);
      assert.equal(schema.status, 200, schema.text);
      assert.deepEqual(schema.body.fields.map((f) => f.name), READER_FIELDS, person.name);
      assert.equal(schema.body.fields.some((f) => f.sensitive), false, person.name);
      assert.equal(schema.body.access.sensitive, false, `${person.name}: no other permission unlocks the Receiving Report's sensitive field`);
      assert.deepEqual(schema.body.recordKey, ["Company", "No"]);
      assert.deepEqual(schema.body.defaultColumns, DATASETS[RR].defaultColumns);
      assert.equal(schema.text.includes(`"${FIELD}"`), false, `${person.name}: the field is not named`);
      const page = await get(env, person, `/${RR}/records?${WINDOW}&limit=200`);
      assert.equal(page.status, 200, page.text);
      assert.equal(page.body.items.length, 200);
      assert.equal(leaks(page.text), false, `${person.name}: no sensitive value in a page`);
      assert.equal(leaks(page.body.pagination.nextCursor ? Buffer.from(page.body.pagination.nextCursor, "base64url").toString() : ""), false, "nor in its cursor");
      assert.match(page.body.items[0].values.Buy_from_Vendor_Name, /^Synthetic Vendor \d$/, "the vendor name is an ordinary field");
    }
    // The Purchase Orders sensitive reader still sees Purchase Orders' own field of the same name: that is that dataset's rule.
    assert.ok((await get(env, people.poSensitive, "/purchaseOrders/schema")).body.fields.some((f) => f.name === FIELD && f.sensitive));
  });

  test("a reader asking for the sensitive field is answered exactly as for a name that doesn't exist: fields=, a filter parameter, sort=, advanced filter=, orderBy=, searchField= and /values", async () => {
    const swap = (text) => text.split(FIELD).join("No_Such_Field");
    const enc = (field) => Buffer.from(JSON.stringify({ v: 1, op: "and", items: [{ field, op: "eq", value: "x" }] })).toString("base64url");
    for (const p of [`/${RR}/records?${WINDOW}&filter=${enc("Document_Status")}`, `/${RR}/values?field=Document_Status&${WINDOW}&filter=${enc("Company")}`]) { const ok = await get(env, people.reader, p); assert.equal(ok.status, 200, `${p}: ${ok.text.slice(0, 200)}`); }
    const ASKS = [
      (n) => `/${RR}/records?${WINDOW}&fields=Company,${n}`, (n) => `/${RR}/records?${WINDOW}&${n}=x`, (n) => `/${RR}/records?${WINDOW}&sort=${n}`,
      (n) => `/${RR}/records?${WINDOW}&filter=${enc(n)}`, (n) => `/${RR}/records?${WINDOW}&orderBy=${n}:asc`, (n) => `/${RR}/records?${WINDOW}&q=abc&searchField=${n}`,
      (n) => `/${RR}/values?field=${n}`, (n) => `/${RR}/values?field=Document_Status&${WINDOW}&filter=${enc(n)}`, (n) => `/${RR}/export?fields=Company,${n}`
    ];
    const before = env.fabricClient.queries(COLLECTION).length;
    for (const person of [people.reader, people.costReader, people.poSensitive]) for (const ask of ASKS) {
      const res = await get(env, person, ask(FIELD));
      const unknown = await get(env, person, ask("No_Such_Field"));
      assert.deepEqual([res.status, code(res)], [400, "VALIDATION_ERROR"], `${person.name} ${ask(FIELD)}`);
      assert.equal(unknown.status, 400, ask("No_Such_Field"));
      assert.equal(swap(JSON.stringify(res.body.error)), JSON.stringify(unknown.body.error), `${ask(FIELD)}: the same answer (message and details) as an unknown name`);
      assert.equal(leaks(res.text), false);
    }
    assert.equal(env.fabricClient.queries(COLLECTION).length, before, "refused before any query");
  });

  test("the Receiving Report sensitive reader: all 11 fields, one marked sensitive; its value by fields=; still not filterable, sortable or searchable; no other dataset's sensitive fields", async () => {
    const schema = await get(env, people.rrSensitive, `/${RR}/schema`);
    assert.equal(schema.status, 200, schema.text);
    assert.deepEqual(schema.body.fields.map((f) => f.name), RECEIVING_REPORT_FIELDS);
    assert.deepEqual(schema.body.fields.filter((f) => f.sensitive).map((f) => f.name), [FIELD]);
    assert.equal(schema.body.access.sensitive, true);
    const own = schema.body.fields.find((f) => f.name === FIELD);
    assert.deepEqual([own.filterable, own.sortable, own.searchable], [false, false, false]);
    assert.deepEqual(schema.body.defaultColumns, DATASETS[RR].defaultColumns, "it is not shown until chosen");
    const res = await get(env, people.rrSensitive, `/${RR}/records?${WINDOW}&limit=3&fields=No,${FIELD}`);
    assert.equal(res.status, 200, res.text);
    for (const i of res.body.items) assert.match(i.values[FIELD], new RegExp(`^${RR_SENSITIVE_MARKER}-USER-\\d$`));
    for (const q of [`${FIELD}=x`, `sort=${FIELD}`, `q=abc&searchField=${FIELD}`]) assert.equal((await get(env, people.rrSensitive, `/${RR}/records?${WINDOW}&${q}`)).status, 400, q);
    assert.equal((await get(env, people.rrSensitive, `/${RR}/values?field=${FIELD}`)).status, 400);
    // Being on this list unlocks nothing else: not sales' cost fields, and not Purchase Orders' field of the same name.
    const sales = await get(env, people.rrSensitive, "/sales/schema");
    assert.deepEqual([sales.body.fields.some((f) => f.sensitive), sales.body.access.sensitive], [false, false]);
    const po = await get(env, people.rrSensitive, "/purchaseOrders/schema");
    assert.deepEqual([po.body.fields.some((f) => f.sensitive), po.body.access.sensitive], [false, false]);
    assert.equal((await get(env, people.rrSensitive, `/purchaseOrders/records?fields=Company,${FIELD}`)).status, 400);
    assert.equal(new RegExp(PO_SENSITIVE_MARKER, "i").test((await get(env, people.rrSensitive, "/purchaseOrders/records?dateFrom=2026-01-01&dateTo=2026-03-31&limit=200")).text), false);
  });

  test("the record view and the complete export with a session; the approval is read on every request", async () => {
    const page = await get(env, people.reader, `/${RR}/records?${WINDOW}&limit=3&fields=Company,No`);
    const item = page.body.items[0], source = env.rows.find((r) => hex(r) === item.id);
    const plain = await get(env, people.reader, `/${RR}/records/${item.id}`);
    assert.equal(plain.status, 200, plain.text);
    assert.deepEqual(plain.body.record.key, { Company: source.Company, No: source.No });
    assert.deepEqual(plain.body.record.fields.map((f) => f.name), READER_FIELDS);
    assert.equal(leaks(plain.text), false);
    const full = await get(env, people.rrSensitive, `/${RR}/records/${item.id}`);
    assert.equal(full.body.record.fields.find((f) => f.name === FIELD).value, source[FIELD]);
    assert.deepEqual([(await get(env, people.reader, `/${RR}/records/${"0".repeat(24)}`)).status, (await get(env, people.reader, `/${RR}/records/123`)).status], [404, 400]);
    const all = await env.ndjson(people.reader, `/api/v1/fabric/${RR}/export`);
    assert.equal(all.status, 200, all.text.slice(0, 300));
    assert.deepEqual(all.lines.at(-1), { type: "end", complete: true, count: env.rows.length });
    assert.equal(leaks(all.text), false);
    const withField = await env.ndjson(people.rrSensitive, `/api/v1/fabric/${RR}/export?fields=No,${FIELD}`);
    assert.equal(withField.status, 200, withField.text.slice(0, 300));
    assert.equal(withField.lines.filter((l) => l.type === "record").every((l) => leaks(l.record.values[FIELD])), true);
    // Taken off the list while the app runs: the field is gone at the next request, the dataset stays.
    const list = env.config.receivingReportSensitiveObjectIds;
    env.config.receivingReportSensitiveObjectIds = [];
    try {
      const schema = await get(env, people.rrSensitive, `/${RR}/schema`);
      assert.deepEqual(schema.body.fields.map((f) => f.name), READER_FIELDS);
      assert.equal((await get(env, people.rrSensitive, `/${RR}/records?${WINDOW}&fields=No,${FIELD}`)).status, 400);
      assert.equal(leaks((await get(env, people.rrSensitive, `/${RR}/records/${item.id}`)).text), false);
    } finally { env.config.receivingReportSensitiveObjectIds = list; }
  });
});

describe("System Health over HTTP", () => {
  test("as the source is today (under the scan limit, only _id): the dataset is served, health says small_mode and Fabric stays healthy", async () => {
    const env = await boot({ indexes: ID_ONLY });
    try {
      const res = await get(env, people.reader, `/${RR}/records?limit=200`);
      assert.equal(res.status, 200, res.text);
      assert.deepEqual([res.body.mode, res.body.items.length, res.body.window.all], ["small", 200, true]);
      const detail = (await env.as(people.adminReader, "GET", "/api/v1/admin/system-health")).body.fabric;
      assert.deepEqual(Object.keys(detail.datasets), ["sales", "inventory", "purchaseOrders", "salesOrders", RR, "issuance"]);
      assert.deepEqual([detail.datasets[RR].state, detail.datasets[RR].mode], ["small_mode", "small"]);
      assert.deepEqual(detail.datasets[RR].requiredIndexes.map((r) => [r.name, r.present]), [["fabric_receivingreport_date", false], ["fabric_receivingreport_no", false]]);
      assert.notEqual(detail.datasets[RR].state, "index_missing");
      assert.equal(env.fabricClient.calls.some((c) => /createIndex/i.test(c.op)), false);
    } finally { await env.close(); }
  });

  test("over the scan limit with only _id: records answer 503 FABRIC_INDEX_REQUIRED naming the indexes; Fabric is degraded for administrators; the schema still answers", async () => {
    const env = await boot({ env: envFor({ FABRIC_UNINDEXED_SCAN_MAX: "100" }), indexes: ID_ONLY });
    try {
      const before = env.fabricClient.queries(COLLECTION).length;
      for (const p of [`/${RR}/records`, `/${RR}/records?sort=no&company=TESTCO1`]) {
        const res = await get(env, people.reader, p);
        assert.deepEqual([res.status, code(res)], [503, "FABRIC_INDEX_REQUIRED"], p);
        assert.ok(res.body.error.details.missingIndexes.length > 0 && res.body.error.details.missingIndexes.every((m) => m.name.startsWith("fabric_receivingreport_")), p);
      }
      assert.equal(env.fabricClient.queries(COLLECTION).length, before, "no unindexed query was sent");
      const status = await get(env, people.reader, "/status");
      assert.deepEqual([status.body.datasets[RR].mode, status.body.datasets[RR].reason], ["unavailable", "FABRIC_INDEX_REQUIRED"]);
      assert.equal((await get(env, people.reader, `/${RR}/schema`)).status, 200, "the schema needs no query");
      assert.equal((await get(env, people.reader, "/inventory/records")).status, 200);
      const general = (await env.as(people.jarcAdmin, "GET", "/api/v1/admin/system-health")).body.fabric;
      assert.equal(general.status, "degraded", "an every-reader dataset counts in the general status");
      assert.equal(JSON.stringify(general).toLowerCase().includes("receivingreport"), false, "the general view names nothing");
      const detail = (await env.as(people.adminReader, "GET", "/api/v1/admin/system-health")).body.fabric;
      assert.deepEqual([detail.status, detail.datasets[RR].state], ["degraded", "index_missing"]);
    } finally { await env.close(); }
  });
});

// ---- The browser files in a vm (no DOM, no network)
describe("Frontend: the Receiving Report tab", () => {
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
    assert.equal(tabs({ read: true }), "inventory,sales", "an older server without the list: no Receiving Report tab");
    assert.equal(tabs({ read: true, datasets: ["sales", "inventory", "purchaseOrders", "salesOrders"] }), "inventory,sales,purchaseOrders,salesOrders");
    assert.equal(tabs({ read: true, datasets: ["sales", "inventory", "purchaseOrders", "salesOrders", RR] }), `inventory,sales,purchaseOrders,salesOrders,${RR}`);
    const shown = panelFor(get, { read: true, datasets: ["sales", "inventory", RR] });
    assert.match(shown.html(), /Receiving Report/);
    const FabricDataPanel = get("FabricDataPanel");
    const route = FabricDataPanel.parsePath(`/fabric/${RR}`);
    assert.equal(route.view, RR);
    shown.applyRoute(route);
    assert.equal(shown.route.view, RR);
    const hidden = panelFor(get, { read: true, datasets: ["sales", "inventory"] });
    assert.doesNotMatch(hidden.html(), /Receiving Report/);
    hidden.applyRoute(route);
    assert.notEqual(hidden.route.view, RR, "a Receiving Report link opens the first tab they may see");
    assert.equal(get("EntraAuth").FABRIC_PATH.test(`/fabric/${RR}/records/${"a".repeat(24)}`), true);
    assert.equal(get("EntraAuth").FABRIC_PATH.test("/fabric/receivingReportX"), false);
  });

  test("freshness: the latest posting date in the source is stated from /status as a business date, never as a load time; nothing before the server answers; never a future date", () => {
    const get = load();
    const panel = panelFor(get, { read: true, datasets: ["sales", "inventory", RR] });
    const x = panel.explorers[RR];
    assert.equal(x.freshnessText(), "", "no date yet: no line (never a guessed date)");
    panel.status = { available: true, datasets: { [RR]: { mode: "small", latestDate: "2026-02-03T00:00:00.000Z", latestDateNotAfterToday: "2026-02-03T00:00:00.000Z" }, sales: { mode: "indexed", latestDate: "2026-03-10T00:00:00.000Z" } }, access: { datasets: ["sales", "inventory", RR] } };
    assert.match(x.freshnessText(), /^Latest posting date in the source \(a business date, not a load time\): .*2026.* \(UTC\)$/);
    assert.doesNotMatch(x.freshnessText(), /loaded|updated|refreshed|synced/i, "no load time is claimed: the source has none");
    assert.equal(panel.explorers.sales.freshnessText(), "", "other datasets are unchanged");
    panel.status = { available: true, datasets: { [RR]: { mode: "small", latestDate: "2031-05-05T00:00:00.000Z", latestDateNotAfterToday: "2026-02-03T00:00:00.000Z" } } };
    assert.doesNotMatch(x.freshnessText(), /2031/, "never a date in the future");
    panel.status = { available: true, datasets: { [RR]: { mode: "small", latestDate: "<img src=x>" } } };
    assert.equal(x.freshnessText(), "", "anything that isn't a date is not shown");
  });

  test("field metadata: a label and one group for every served field; the record key; a blank date is a dash; nothing about visibility", () => {
    const M = load()("FabricFieldMeta");
    assert.deepEqual([...M.verified(RR)].sort(), [...RECEIVING_REPORT_FIELDS].sort());
    assert.equal(new Set(M.verified(RR)).size, RECEIVING_REPORT_FIELDS.length);
    assert.deepEqual(plain(M.recordKey(RR)), ["Company", "No"]);
    assert.equal(M.keyNote(RR), "", "Company + No is a row key: no not-unique note");
    assert.deepEqual(["No", "Posting_Date", "Document_Status", "Whse_Receipt_No", "Buy_from_Vendor_Name"].map((f) => M.label(RR, f)), ["Receiving no.", "Posting date", "Document status", "Warehouse receipt no.", "Vendor name"]);
    assert.equal(M.format(null, "date", "Assignment_Date").text, "—");
    // arrange() places only what the server returned: a reader's response has no sensitive field, so none is drawn.
    const placed = M.arrange(RR, READER_FIELDS).flatMap((g) => g.fields.map((f) => (typeof f === "string" ? f : f.name)));
    assert.deepEqual([...placed].sort(), [...READER_FIELDS].sort());
    assert.equal(placed.includes(FIELD), false);
    for (const f of ["Zone_Code", "Bin_Code"]) assert.equal(M.verified(RR).includes(f), false, f);
  });

  test("no export button; the record title; System Health names the collection; the API documentation lists the restricted field exactly as the server does", () => {
    const get = load();
    const html = panelFor(get, { read: true, datasets: ["sales", "inventory", RR] }).html();
    assert.doesNotMatch(html, /\/export\b|data-action="[^"]*export/i, "no export control in the Fabric Data screen");
    assert.equal(get("FabricRecordView").DATASET_TITLES[RR], "Receiving document");
    assert.deepEqual(plain(get("FabricApiDocs").RESTRICTED[RR]), DATASETS[RR].sensitive);
    assert.match(fs.readFileSync(path.join(ASSETS, "SystemHealthPanel.js"), "utf8"), /FactReceivingReport/, "System Health can say which collection needs its index");
    const docs = fs.readFileSync(path.join(ASSETS, "FabricApiDocs.js"), "utf8");
    for (const s of ["fabric.receivingReport.read", "fabric.receivingReport.sensitive.read"]) assert.ok(docs.includes(s), s);
  });

  test("API keys: the Receiving Report is offered only when the server says so, and is never ticked by default; its sensitive box only for its own list", () => {
    const get = load();
    const panel = panelFor(get, { read: true, apiAdmin: true, apiTokens: true, datasets: ["sales", "inventory", RR] });
    assert.ok(panel.api);
    assert.deepEqual(plain(panel.api.datasetScopes.map(([ds]) => ds)), ["sales", "inventory"], "before the list answers: not offered");
    let html = "";
    panel.api.view.overlay = (h) => { html = h; };
    panel.api.focus = () => {};
    panel.api.issuable = { sensitive: true, customerLedger: false, customerLedgerSensitive: false, purchaseOrders: false, purchaseOrdersSensitive: false, salesOrders: false, receivingReport: true, receivingReportSensitive: false };
    assert.deepEqual(plain(panel.api.datasetScopes.map(([ds]) => ds)), ["sales", "inventory", RR]);
    panel.api.showCreate();
    assert.match(html, /name="ds-receivingReport" value="receivingReport" >/, "offered, not checked");
    assert.match(html, /name="ds-sales" value="sales" checked/);
    assert.doesNotMatch(html, /name="rrSensitive"/, "the sensitive box only for someone on the sensitive list");
    panel.api.issuable = { ...panel.api.issuable, receivingReportSensitive: true };
    panel.api.showCreate();
    assert.match(html, /name="rrSensitive" >/, "offered, not checked");
    assert.deepEqual(plain(get("FabricApiPanel").DEFAULT_DATASETS), ["sales", "inventory"]);
  });
});
