// Fabric Data: the Issuance dataset (issuance → FactIssuance), one row per issuance-slip ROW of the source.
//   - every Fabric reader reads it (audience "readers");
//   - the source holds far more rows that carry NOTHING than rows that carry a value. The dataset's ROW RULE serves a row only
//     when at least one of its 23 served fields holds a value: null and missing are "empty"; zero, false and the empty string
//     are VALUES. The rule is part of every query, and it is the partialFilterExpression of the dataset's one index;
//   - that index is a PARTIAL index, recognised only when its keys AND its expression are exactly the registered ones: a plain
//     index on the same keys, or any other expression, is not accepted; no other dataset accepts any partial index;
//   - three row counts, stated separately: the source's rows (collection metadata, an estimate: never a scan), the rows served,
//     and the difference;
//   - rows without a date are served and labelled "undated"; rows whose date is the spreadsheet zero date (1899-12-31) are
//     served, the date shown as blank, and labelled "placeholder";
//   - rows have no key: identical rows are all served, each under its own record ID; nothing is ever deduplicated;
//   - the source's own field names are kept, including the ones with "#", "/" and "'";
//   - three sensitive fields (two free-text fields and the unclassified Column22) need the dataset's OWN list,
//     FABRIC_ISSUANCE_SENSITIVE_OIDS (unset = nobody); no other permission unlocks them and this list unlocks nothing else;
//   - one source field (BC_DOCUMENT_NO., a name ending in a dot) is not served at all and is not part of the row rule. It is
//     not empty in the source: the values it holds are not exposed, and a row whose only content is that field is left out.
// Unit tests on the Fabric fake (tests/support/fabric-fake.js), then the real app (createApp, Entra sign-in) over fakes, then the
// browser files in a vm. The application never creates an index. Synthetic data only, never a database connection: invented
// values (TESTCO1…, ITEM-0001…, Synthetic Account n); the sensitive fields of the fixture carry the marker ZZISSSENS.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs"), path = require("path"), vm = require("vm");
const express = require("express");
const { createFabricData, fabricDataRouter, fabricLimiter, fabricSessionGrants } = require("../src/fabric");
const { DATASETS, DATASET_NAMES, READER_DATASET_NAMES, COLLECTIONS, ISSUANCE_FIELDS, ISSUANCE_SENSITIVE, VALUE_TYPES, permittedFields, sensitiveFor } = require("../src/fabric/datasets");
const { detectSorts, sameRowRule, canonicalRowRule } = require("../src/fabric/indexes");
const { detailedView, overallStatus, requiredFor } = require("../src/fabric/health");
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
const { FabricFakeClient, row, inventoryRows, purchaseOrderRows, receivingReportRows, issuanceRows, issuanceEmptyRows, issRow, issPlaceholderDate, oid, DEFAULT_INDEXES, INVENTORY_INDEXES, PO_INDEXES, RR_INDEXES, ISS_INDEXES, ISS_PLAIN_INDEXES, ISS_SENSITIVE_MARKER, PO_SENSITIVE_MARKER, RR_SENSITIVE_MARKER, ID_ONLY } = require("./support/fabric-fake");

const KEY = crypto.randomBytes(32);
const ISS = "issuance", COLLECTION = "FactIssuance", UNSERVED = "BC_DOCUMENT_NO.";
const ds = DATASETS[ISS];
const code = (res) => res.body?.error?.code;
const guid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const baseEnv = (extra = {}) => entraEnv({ JARC_FEATURE_FABRIC_DATA: "true", FABRIC_MONGODB_URI: "mongodb://fabric.invalid", FABRIC_MONGODB_DB_NAME: "FabricTestDb", ...extra });
const leaks = (value) => new RegExp(ISS_SENSITIVE_MARKER, "i").test(typeof value === "string" ? value : JSON.stringify(value));
const hex = (r) => r._id.toHexString();
const cmpV = (a, b) => (a === b ? 0 : a < b ? -1 : 1);
const qs = (o) => new URLSearchParams(o).toString();
const READER_FIELDS = permittedFields(ds, false);
const RULE = () => JSON.parse(JSON.stringify(ds.baseFilter));
const KEYS = { DATE_OF_ISSUANCE_SLIP: -1, COMPANY: 1, _id: 1 };
// A query filter carries the row rule when the rule's exact expression is part of it.
const carriesRule = (filter) => JSON.stringify(filter ?? null).includes(JSON.stringify(ds.baseFilter));
// The source's awkward names: "#", "/" and "'" inside a field name.
const AWKWARD = ["ISSUANCE_SLIP_#_/_AR_#", "SERIAL/LOT", "DISTRIBUTOR'S_PRICE", "PRF_#_/_SI_#_/_RMR_#_Reference", "TOTAL_DISTRIBUTOR'S_PRICE"];
// The fixture collection: 300 rows that carry values, 40 rows that carry nothing (spread before and after), and the edge rows:
//   zero / fals / blank   a row whose ONLY value is a zero, a false or an empty string (each is a value: served, undated);
//   undated               fragments with a value and no date;
//   placeholder           a row whose date is the spreadsheet zero date;
//   twins                 three rows identical in every served field;
//   onlyUnserved          a row whose only value is in the field JARC does not serve (outside the rule: not served).
function mixed() {
  const full = issuanceRows(300), empty = issuanceEmptyRows(40);
  const zero = issRow({ COST_PER_TEST: 0 }), fals = issRow({ Column22: false }), blank = issRow({ REMARKS: "" });
  const undated = [issRow({ ITEM_ID: "ITEM-U1", COMPANY: "TESTCO1" }), issRow({ ITEM_DESCRIPTION: "Synthetic fragment" })];
  const placeholder = [issRow({ COMPANY: "TESTCO2", ITEM_ID: "ITEM-P1", DATE_OF_ISSUANCE_SLIP: issPlaceholderDate() })];
  const twinBase = { COMPANY: "TESTCO3", ITEM_ID: "ITEM-TWIN", QUANTITY: 2, DATE_OF_ISSUANCE_SLIP: new Date("2026-02-02T00:00:00Z") };
  const twins = [issRow(twinBase), issRow(twinBase), issRow(twinBase)];
  const onlyUnserved = [{ _id: oid(), [UNSERVED]: "X" }];
  const served = [...full, zero, fals, blank, ...undated, ...placeholder, ...twins];
  return { all: [...empty.slice(0, 20), ...served, ...empty.slice(20), ...onlyUnserved], served, full, empty, zero, fals, blank, undated, placeholder, twins, onlyUnserved };
}

describe("The registry entry", () => {
  test("23 served fields in the source's order, typed; audience readers; the last dataset; its own sensitive flag; the unserved field is not in the list", () => {
    assert.deepEqual(DATASET_NAMES, ["sales", "inventory", "customerLedger", "purchaseOrders", "salesOrders", "receivingReport", ISS]);
    assert.deepEqual(READER_DATASET_NAMES, ["sales", "inventory", "purchaseOrders", "salesOrders", "receivingReport", ISS], "an every-reader dataset");
    assert.equal(COLLECTIONS.at(-1), COLLECTION);
    assert.deepEqual([ds.collection, ds.label, ds.audience, ds.sensitiveFlag], [COLLECTION, "Issuance", "readers", "issuanceSensitive"]);
    assert.equal(ds.fields, ISSUANCE_FIELDS);
    assert.equal(ISSUANCE_FIELDS.length, 23);
    assert.equal(new Set(ISSUANCE_FIELDS).size, 23);
    assert.deepEqual([ISSUANCE_FIELDS[0], ISSUANCE_FIELDS.at(-1)], ["COMPANY", "PRODUCT_CATEGORY"]);
    for (const n of AWKWARD) assert.ok(ISSUANCE_FIELDS.includes(n), `the source's own name is kept: ${n}`);
    assert.equal(ISSUANCE_FIELDS.includes(UNSERVED), false, "not served");
    assert.equal(ISSUANCE_FIELDS.some((f) => f.includes(".") || f.startsWith("$")), false, "no served name has a dot or starts with $");
    assert.deepEqual(ds.sensitive, ["REASON_FOR_ISSUANCE", "REMARKS", "Column22"]);
    assert.deepEqual([...ISSUANCE_SENSITIVE], ds.sensitive);
    assert.equal(READER_FIELDS.length, 20);
    assert.deepEqual([ds.types.DATE_OF_ISSUANCE_SLIP, ds.types.EXPIRY, ds.types.QUANTITY, ds.types.COST_PER_TEST, ds.types.COMPANY ?? "string"], ["date", "date", "number", "number", "string"]);
    assert.deepEqual([ds.dateField, ds.companyField], ["DATE_OF_ISSUANCE_SLIP", "COMPANY"]);
    assert.ok(ds.defaultColumns.every((c) => READER_FIELDS.includes(c)), "no sensitive field is a default column");
    assert.ok(Object.isFrozen(ds) && Object.isFrozen(ds.fields) && Object.isFrozen(ds.sensitive));
  });

  test("rows have no key: the record key names the SLIP and is declared not unique; one sort, ending in _id; blank dates; the date-status label", () => {
    assert.deepEqual(ds.recordKey, ["COMPANY", "ISSUANCE_SLIP_#_/_AR_#"]);
    assert.equal(ds.recordKeyUnique, false, "company + slip number is never a row identity");
    assert.deepEqual(Object.keys(ds.sorts), ["date"]);
    assert.deepEqual(ds.sorts.date.keys, [["DATE_OF_ISSUANCE_SLIP", -1], ["COMPANY", 1], ["_id", 1]]);
    assert.deepEqual(ds.blankDateFields, ["DATE_OF_ISSUANCE_SLIP", "EXPIRY"], "a date before 1900 (the spreadsheet zero date) is shown as blank");
    assert.equal(ds.dateStatus, true);
    assert.deepEqual([ds.defaultWindowEndsByToday, ds.defaultWindowAtLatestPast, ds.maxDays], [true, true, 92]);
    for (const f of ds.sensitive) {
      assert.equal(Object.values(ds.filters).some((x) => x.field === f), false, `${f} is not a filter`);
      assert.equal(ds.searchFields.some((x) => (x.field ?? x) === f), false, `${f} is never searched`);
    }
  });

  test("the row rule: one branch per served field, in the source's order, each a $type test on every BSON type that is a value (never null, never missing); the unserved field is not in it", () => {
    assert.equal(ds.rowCounts, true);
    assert.deepEqual(ds.rowRule.fields, ISSUANCE_FIELDS);
    assert.deepEqual(ds.rowRule.types, VALUE_TYPES);
    assert.deepEqual(Object.keys(ds.baseFilter), ["$or"]);
    assert.deepEqual(ds.baseFilter.$or.map((b) => Object.keys(b)), ISSUANCE_FIELDS.map((f) => [f]));
    for (const b of ds.baseFilter.$or) assert.deepEqual(Object.values(b)[0], { $type: [...VALUE_TYPES] });
    assert.deepEqual([...VALUE_TYPES], ["double", "string", "object", "array", "binData", "objectId", "bool", "date", "regex", "int", "timestamp", "long", "decimal"]);
    for (const t of ["null", "undefined", "missing", "number"]) assert.equal(VALUE_TYPES.includes(t), false, t);
    for (const t of ["bool", "string", "double", "int", "long", "decimal", "date"]) assert.ok(VALUE_TYPES.includes(t), `${t}: false, "" and 0 are values`);
    assert.equal(JSON.stringify(ds.baseFilter).includes("BC_DOCUMENT"), false, "the unserved field is outside the rule");
    for (const f of ds.sensitive) assert.ok(ds.baseFilter.$or.some((b) => Object.hasOwn(b, f)), `${f} counts as a value of the row`);
  });

  test("the one recommended index is PARTIAL: exact keys in order, and the row rule itself as its expression; no other dataset names a partial index, a row rule, row counts or a date status", () => {
    assert.deepEqual(Object.keys(ds.indexes), ["date"]);
    assert.equal(ds.indexes.date.name, "fabric_issuance_date");
    assert.deepEqual(Object.entries(ds.indexes.date.keys), [["DATE_OF_ISSUANCE_SLIP", -1], ["COMPANY", 1], ["_id", 1]], "key order matters");
    assert.equal(ds.indexes.date.partialFilterExpression, ds.baseFilter, "the very same expression: the queries and the index cannot drift apart");
    const required = requiredFor(ISS, true);
    assert.deepEqual(required.map((r) => [r.name, r.keys, r.neededFor]), [["fabric_issuance_date", KEYS, ["sort:date"]]]);
    assert.deepEqual(required[0].partialFilterExpression, RULE());
    for (const n of DATASET_NAMES.filter((x) => x !== ISS)) {
      assert.ok(requiredFor(n, true).every((r) => r.partialFilterExpression === undefined), n);
      assert.ok(Object.values(DATASETS[n].indexes).every((i) => i.partialFilterExpression === undefined), n);
      assert.deepEqual([DATASETS[n].rowRule, DATASETS[n].rowCounts, DATASETS[n].dateStatus], [undefined, undefined, undefined], n);
    }
  });

  test("sensitive access comes only from the dataset's own flag: no other flag unlocks it, and its flag unlocks no other dataset", () => {
    const others = [{ sensitive: true }, { cost: true }, { customerLedgerSensitive: true }, { purchaseOrdersSensitive: true }, { receivingReportSensitive: true },
      { sensitive: true, cost: true, customerLedgerSensitive: true, purchaseOrdersSensitive: true, receivingReportSensitive: true }];
    for (const access of others) assert.equal(sensitiveFor(access, ds), false, JSON.stringify(access));
    assert.equal(sensitiveFor({ issuanceSensitive: "true" }, ds), false, "only the boolean true");
    assert.equal(sensitiveFor(null, ds), false);
    assert.equal(sensitiveFor({ issuanceSensitive: true }, ds), true);
    for (const n of DATASET_NAMES.filter((x) => x !== ISS)) assert.equal(sensitiveFor({ issuanceSensitive: true }, DATASETS[n]), false, n);
    assert.equal(sensitiveFor({ receivingReportSensitive: true }, DATASETS.receivingReport), true, "unchanged for the Receiving Report");
  });
});

describe("Index detection: only the registered partial index, with exactly the registered expression", () => {
  const det = (indexes, dataset = ds) => detectSorts(dataset, [{ v: 2, key: { _id: 1 }, name: "_id_" }, ...indexes]);
  test("accepted: the exact definition; the same definition under another name; its exact reverse; the same expression written with numeric type codes or in another order", () => {
    const rule = RULE();
    assert.deepEqual(det([{ key: KEYS, name: "fabric_issuance_date", partialFilterExpression: rule }]).hints, { date: "fabric_issuance_date" });
    assert.deepEqual(det([{ key: KEYS, name: "another_name", partialFilterExpression: rule }]).hints, { date: "another_name" });
    assert.deepEqual(det([{ key: { DATE_OF_ISSUANCE_SLIP: 1, COMPANY: -1, _id: -1 }, name: "reverse", partialFilterExpression: rule }]).hints, { date: "reverse" });
    const numeric = { $or: [...rule.$or].reverse().map((b) => ({ [Object.keys(b)[0]]: { $type: [1, 2, 3, 4, 5, 7, 8, 9, 11, 16, 17, 18, 19].reverse() } })) };
    assert.deepEqual(det([{ key: KEYS, name: "numeric", partialFilterExpression: numeric }]).hints, { date: "numeric" }, "the same meaning, as a server may report it");
    assert.equal(sameRowRule(numeric, ds.baseFilter), true);
  });

  test("refused: a plain index on the same keys, and every expression that is not exactly the rule; the missing index is reported with its expression", () => {
    const rule = RULE(), first = Object.keys(rule.$or[0])[0];
    const plain = det([{ key: KEYS, name: "fabric_issuance_date" }]);
    assert.deepEqual(plain.hints, { date: null }, "a plain index is not this dataset's index");
    assert.equal(plain.missingIndexes.length, 1);
    assert.equal(plain.missingIndexes[0].name, "fabric_issuance_date");
    assert.deepEqual(plain.missingIndexes[0].partialFilterExpression, rule);
    const bad = {
      "one branch fewer": { $or: rule.$or.slice(1) },
      "one branch more": { $or: [...rule.$or, { Another_Field: { $type: [...VALUE_TYPES] } }] },
      "the unserved field added": { $or: [...rule.$or, { [UNSERVED]: { $type: [...VALUE_TYPES] } }] },
      "null added to a type list": { $or: rule.$or.map((b, i) => (i ? b : { [first]: { $type: [...VALUE_TYPES, "null"] } })) },
      "a type missing from a list": { $or: rule.$or.map((b, i) => (i ? b : { [first]: { $type: VALUE_TYPES.slice(1) } })) },
      "the number alias": { $or: rule.$or.map((b) => ({ [Object.keys(b)[0]]: { $type: "number" } })) },
      "$exists instead of $type": { $or: rule.$or.map((b) => ({ [Object.keys(b)[0]]: { $exists: true } })) },
      "$gt null instead of $type": { $or: rule.$or.map((b) => ({ [Object.keys(b)[0]]: { $gt: null } })) },
      "$and instead of $or": { $and: rule.$or },
      "the rule wrapped in $and": { $and: [rule] },
      "the rule and another condition": { ...rule, COMPANY: "TESTCO1" },
      "a single branch": rule.$or[0],
      "a branch repeated": { $or: [...rule.$or, rule.$or[0]] },
      "an empty expression": {}
    };
    for (const [why, expression] of Object.entries(bad)) {
      assert.deepEqual(det([{ key: KEYS, name: "fabric_issuance_date", partialFilterExpression: expression }]).hints, { date: null }, why);
      assert.equal(sameRowRule(expression, ds.baseFilter), false, why);
    }
    assert.deepEqual(det([{ key: KEYS, name: "s", partialFilterExpression: rule, sparse: true }]).hints, { date: null }, "sparse");
    assert.deepEqual(det([{ key: KEYS, name: "c", partialFilterExpression: rule, collation: { locale: "en" } }]).hints, { date: null }, "collated");
    assert.deepEqual(det([{ key: { DATE_OF_ISSUANCE_SLIP: -1, _id: 1 }, name: "k", partialFilterExpression: rule }]).hints, { date: null }, "other keys");
    assert.deepEqual(det([{ key: { COMPANY: 1, DATE_OF_ISSUANCE_SLIP: -1, _id: 1 }, name: "o", partialFilterExpression: rule }]).hints, { date: null }, "the keys in another order");
    assert.equal(sameRowRule(null, ds.baseFilter), false);
    assert.equal(canonicalRowRule({ $or: [] }), null);
  });

  test("no other dataset accepts ANY partial index (its own keys with the Issuance rule, with another expression or with an empty one); its plain indexes are accepted as before", () => {
    for (const n of DATASET_NAMES.filter((x) => x !== ISS)) {
      const d = DATASETS[n];
      for (const expression of [RULE(), { [d.companyField]: { $exists: true } }, {}]) {
        const partial = Object.values(d.indexes).map((i) => ({ key: i.keys, name: i.name, partialFilterExpression: expression }));
        assert.ok(Object.values(det(partial, d).hints).every((h) => h === null), `${n}: ${JSON.stringify(expression).slice(0, 40)}`);
      }
      assert.ok(Object.values(det(Object.values(d.indexes).map((i) => ({ key: i.keys, name: i.name })), d).hints).every(Boolean), `${n}: plain indexes`);
    }
  });
});

describe("Configuration: FABRIC_ISSUANCE_SENSITIVE_OIDS", () => {
  const R1 = guid(1), R2 = guid(2), R3 = guid(3), OUT = guid(9);
  const env = (extra) => baseEnv({ FABRIC_DATA_READER_OIDS: [R1, R2, R3].join(","), FABRIC_DATA_COST_READER_OIDS: R1, FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS: R2, FABRIC_RECEIVING_REPORT_SENSITIVE_OIDS: R2, ...extra });
  test("unset or empty: nobody; listed: lower-cased; each must be a reader; at most 50; no other setting changes", () => {
    const without = loadConfig(env({})).fabricData;
    assert.deepEqual(without.issuanceSensitiveObjectIds, [], "the list starts empty");
    for (const v of [undefined, ""]) assert.deepEqual(loadConfig(env({ FABRIC_ISSUANCE_SENSITIVE_OIDS: v })).fabricData.issuanceSensitiveObjectIds, []);
    const cfg = loadConfig(env({ FABRIC_ISSUANCE_SENSITIVE_OIDS: `${R3.toUpperCase()},${R1}` })).fabricData;
    assert.deepEqual(cfg.issuanceSensitiveObjectIds, [R3, R1]);
    for (const k of ["readerObjectIds", "costReaderObjectIds", "customerLedgerReaderObjectIds", "customerLedgerSensitiveObjectIds", "purchaseOrdersSensitiveObjectIds", "receivingReportSensitiveObjectIds"]) assert.deepEqual(cfg[k], without[k], k);
    assert.throws(() => loadConfig(env({ FABRIC_ISSUANCE_SENSITIVE_OIDS: OUT })), (e) => e instanceof ConfigError && /FABRIC_ISSUANCE_SENSITIVE_OIDS must also be in FABRIC_DATA_READER_OIDS/.test(e.message));
    assert.throws(() => loadConfig(env({ FABRIC_ISSUANCE_SENSITIVE_OIDS: "not-a-guid" })), ConfigError);
    const many = Array.from({ length: 51 }, (_, i) => guid(100 + i));
    assert.throws(() => loadConfig(baseEnv({ FABRIC_DATA_READER_OIDS: many.slice(0, 50).join(","), FABRIC_ISSUANCE_SENSITIVE_OIDS: many.join(",") })), (e) => e instanceof ConfigError && /at most 50/.test(e.message));
    // (That the collection can never be the employee directory is checked in employees-config.test.js.)
  });

  test("grants: every reader gets the dataset; its sensitive flag only from its own list, never from the cost, Purchase Orders or Receiving Report lists, and the reverse", () => {
    const tenantId = "11111111-1111-4111-8111-111111111111";
    const cfg = { readerObjectIds: [R1, R2, R3], costReaderObjectIds: [R1], purchaseOrdersSensitiveObjectIds: [R2], receivingReportSensitiveObjectIds: [R2], issuanceSensitiveObjectIds: [R3] };
    const id = (o, tid = tenantId) => ({ tenantId: tid, objectId: o });
    const ALL = ["sales", "inventory", "purchaseOrders", "salesOrders", "receivingReport", ISS];
    assert.deepEqual(fabricSessionGrants(id(R1), cfg, tenantId), { datasets: ALL, customerLedgerSensitive: false, purchaseOrdersSensitive: false, receivingReportSensitive: false, issuanceSensitive: false }, "a cost reader");
    assert.deepEqual(fabricSessionGrants(id(R2), cfg, tenantId), { datasets: ALL, customerLedgerSensitive: false, purchaseOrdersSensitive: true, receivingReportSensitive: true, issuanceSensitive: false }, "on the two other sensitive lists");
    assert.deepEqual(fabricSessionGrants(id(R3), cfg, tenantId), { datasets: ALL, customerLedgerSensitive: false, purchaseOrdersSensitive: false, receivingReportSensitive: false, issuanceSensitive: true });
    assert.deepEqual(fabricSessionGrants(id(OUT), cfg, tenantId), { datasets: [], customerLedgerSensitive: false, purchaseOrdersSensitive: false, receivingReportSensitive: false, issuanceSensitive: false });
    assert.equal(fabricSessionGrants(id(R3, "22222222-2222-4222-8222-222222222222"), cfg, tenantId).issuanceSensitive, false, "another tenant: nothing");
    // On the sensitive list but no longer a reader: nothing at all.
    assert.deepEqual(fabricSessionGrants(id(R3), { ...cfg, readerObjectIds: [R1] }, tenantId), { datasets: [], customerLedgerSensitive: false, purchaseOrdersSensitive: false, receivingReportSensitive: false, issuanceSensitive: false });
    // The list missing from the config (older configs, tests): fails closed.
    assert.equal(fabricSessionGrants(id(R3), { readerObjectIds: [R3], costReaderObjectIds: [R3], purchaseOrdersSensitiveObjectIds: [R3], receivingReportSensitiveObjectIds: [R3] }, tenantId).issuanceSensitive, false);
  });
});

describe("The service on the Fabric fake", () => {
  const NOW = new Date("2026-12-17T10:00:00Z");
  // Every OTHER sensitive permission, and not this dataset's.
  const READER = Object.freeze({ datasets: new Set(DATASET_NAMES), sensitive: true, cost: true, customerLedgerSensitive: true, purchaseOrdersSensitive: true, receivingReportSensitive: true, issuanceSensitive: false });
  const SENS = Object.freeze({ datasets: new Set(DATASET_NAMES), sensitive: false, customerLedgerSensitive: false, purchaseOrdersSensitive: false, receivingReportSensitive: false, issuanceSensitive: true });
  const W = { dateFrom: "2026-01-01", dateTo: "2026-03-31" };
  const rejectsWith = (p, c) => assert.rejects(p, (e) => { assert.equal(e.code, c); return true; });
  function make({ indexes = ISS_INDEXES, scanMax = "100", m = mixed() } = {}) {
    const config = loadConfig(baseEnv(scanMax === null ? {} : { FABRIC_UNINDEXED_SCAN_MAX: scanMax })).fabricData;
    const client = new FabricFakeClient({ docs: [], indexes: DEFAULT_INDEXES, issuance: { docs: m.all, indexes } });
    return { ...createFabricData({ config, logger: { warn() {}, error() {} }, createClient: () => client, now: () => NOW }), client, m };
  }

  test("indexed: the status states the three counts separately; the source total is collection metadata, never a scan; every query carries the row rule and is hinted to the partial index", async () => {
    const s = make(), m = s.m;
    try {
      const st = (await s.service.status(READER)).datasets[ISS];
      assert.deepEqual([st.label, st.mode], ["Issuance", "indexed"]);
      assert.deepEqual(st.rowCounts, { raw: m.all.length, included: m.served.length, excluded: m.all.length - m.served.length, rawIsEstimate: true });
      assert.equal(st.rowCounts.raw, st.rowCounts.included + st.rowCounts.excluded);
      assert.equal(st.undated, true, "rows without a date exist and are said to exist");
      assert.equal(st.earliestDate, "2026-01-01T00:00:00.000Z", "the placeholder date is never the earliest date");
      assert.match(st.latestDate, /^2026-/);
      const calls = s.client.calls.filter((c) => c.collection === COLLECTION);
      assert.ok(calls.some((c) => c.op === "estimatedDocumentCount"), "the source total comes from collection metadata");
      const queries = s.client.queries(COLLECTION);
      assert.ok(queries.length > 0);
      for (const q of queries) {
        assert.equal(q.options?.hint, "fabric_issuance_date", q.op);
        assert.equal(carriesRule(q.filter), true, `${q.op}: no query reads the collection without the row rule (so none counts or scans every source row)`);
      }
      assert.equal(s.client.calls.some((c) => /createIndex|dropIndex|insert|update|delete/i.test(c.op)), false);
      assert.equal(s.client.listCollectionsCalls, 0);
    } finally { await s.close(); }
  });

  test("a page: default columns, every row labelled dated, in the index order across pages, each row once; no sensitive value for a reader with every other sensitive permission", async () => {
    const s = make(), m = s.m;
    try {
      const seen = [];
      let cursor = null;
      for (let i = 0; i < 50; i += 1) {
        const page = await s.service.listRecords(ISS, { ...W, limit: "37", ...(cursor ? { cursor } : {}) }, READER);
        assert.deepEqual(page.fields, ds.defaultColumns);
        assert.equal(leaks(page), false);
        for (const item of page.items) assert.equal(item.dateStatus, "dated");
        seen.push(...page.items.map((x) => x.id));
        cursor = page.pagination.nextCursor;
        if (!cursor) break;
      }
      const inWindow = m.served.filter((r) => r.DATE_OF_ISSUANCE_SLIP instanceof Date && r.DATE_OF_ISSUANCE_SLIP >= new Date("2026-01-01T00:00:00Z") && r.DATE_OF_ISSUANCE_SLIP < new Date("2026-04-01T00:00:00Z"));
      const want = [...inWindow].sort((a, b) => (b.DATE_OF_ISSUANCE_SLIP - a.DATE_OF_ISSUANCE_SLIP) || cmpV(a.COMPANY, b.COMPANY) || cmpV(hex(a), hex(b))).map(hex);
      assert.equal(new Set(seen).size, seen.length, "no row twice");
      assert.deepEqual(seen, want);
      for (const twin of m.twins) assert.ok(seen.includes(hex(twin)), "identical rows are all served");
      assert.ok(s.client.queries(COLLECTION).every((q) => carriesRule(q.filter)));
    } finally { await s.close(); }
  });

  test("the row rule on real rows: a row whose only value is a zero, a false or an empty string is served; a row with nothing, or with a value only in the unserved field, is not", async () => {
    const s = make(), m = s.m;
    try {
      for (const [why, r] of [["only a zero", m.zero], ["only a false", m.fals], ["only an empty string", m.blank]]) {
        const rec = await s.service.getRecord(ISS, r._id, SENS);
        assert.equal(rec.record.id, hex(r), why);
        assert.equal(rec.record.dateStatus, "undated", why);
      }
      assert.equal((await s.service.getRecord(ISS, m.zero._id, READER)).record.fields.find((f) => f.name === "COST_PER_TEST").value, 0, "the zero is returned as a zero");
      assert.equal((await s.service.getRecord(ISS, m.fals._id, SENS)).record.fields.find((f) => f.name === "Column22").value, false);
      assert.equal((await s.service.getRecord(ISS, m.blank._id, SENS)).record.fields.find((f) => f.name === "REMARKS").value, "");
      // A reader without the sensitive list still gets the row (it is a row of the dataset), without the sensitive fields.
      assert.equal((await s.service.getRecord(ISS, m.fals._id, READER)).record.fields.some((f) => ds.sensitive.includes(f.name)), false);
      for (const r of [...m.empty, ...m.onlyUnserved]) await rejectsWith(s.service.getRecord(ISS, r._id, SENS), "FABRIC_RECORD_NOT_FOUND");
      // None of the left-out rows is in any page either.
      const und = await s.service.listRecords(ISS, { limit: "200" }, READER, { undated: true });
      assert.deepEqual(und.items.map((x) => x.id).sort(), [m.zero, m.fals, m.blank, ...m.undated].map(hex).sort());
    } finally { await s.close(); }
  });

  test("undated rows are labelled undated; a placeholder-date row is labelled placeholder, its date shown as blank and never as the earliest date", async () => {
    const s = make(), m = s.m;
    try {
      const und = await s.service.listRecords(ISS, { limit: "200" }, READER, { undated: true });
      for (const item of und.items) assert.deepEqual([item.dateStatus, item.values.DATE_OF_ISSUANCE_SLIP], ["undated", null]);
      const ph = await s.service.listRecords(ISS, { dateFrom: "1899-12-01", dateTo: "1899-12-31" }, READER);
      assert.deepEqual(ph.items.map((x) => [x.id, x.dateStatus, x.values.DATE_OF_ISSUANCE_SLIP]), [[hex(m.placeholder[0]), "placeholder", null]]);
      const rec = await s.service.getRecord(ISS, m.placeholder[0]._id, READER);
      assert.deepEqual([rec.record.dateStatus, rec.record.keyUnique, rec.record.fields.length], ["placeholder", false, 20]);
      assert.equal(rec.record.fields.find((f) => f.name === "DATE_OF_ISSUANCE_SLIP").value, null);
      assert.equal(JSON.stringify(rec).includes("1899"), false);
      assert.equal((await s.service.getRecord(ISS, m.full[1]._id, READER)).record.dateStatus, "dated");
      // The label is there whatever columns were asked for.
      const few = await s.service.listRecords(ISS, { ...W, fields: "ITEM_ID", limit: "3" }, READER);
      for (const item of few.items) assert.deepEqual([Object.keys(item.values), item.dateStatus], [["ITEM_ID"], "dated"]);
    } finally { await s.close(); }
  });

  test("the record view: the reader's 20 fields or all 23; the slip key is not unique; the unserved field and unknown upstream fields are never returned", async () => {
    const s = make(), m = s.m;
    try {
      const source = m.full[0];
      const plain = await s.service.getRecord(ISS, source._id, READER);
      assert.deepEqual(plain.record.fields.map((f) => f.name), READER_FIELDS);
      assert.deepEqual(plain.record.key, { COMPANY: source.COMPANY, "ISSUANCE_SLIP_#_/_AR_#": source["ISSUANCE_SLIP_#_/_AR_#"] });
      assert.equal(plain.record.keyUnique, false);
      assert.equal(leaks(plain), false);
      const full = await s.service.getRecord(ISS, source._id, SENS);
      assert.deepEqual(full.record.fields.map((f) => f.name), ISSUANCE_FIELDS);
      assert.equal(full.record.fields.find((f) => f.name === "REMARKS").value, source.REMARKS);
      for (const rec of [plain, full]) {
        assert.equal(JSON.stringify(rec).includes("BC_DOCUMENT"), false);
        assert.equal(JSON.stringify(rec).includes("never returned"), false);
      }
    } finally { await s.close(); }
  });

  test("a sensitive field is refused exactly like a name that doesn't exist; the unserved field is refused for everyone; the sensitive reader gets values only by asking", async () => {
    const s = make();
    try {
      const answer = async (q, access) => { try { await s.service.listRecords(ISS, { ...W, ...q }, access); return "ok"; } catch (e) { return JSON.stringify([e.status, e.code, e.message, e.details ?? null]); } };
      for (const f of ds.sensitive) {
        const swap = (text) => text.split(f).join("No_Such_Field");
        for (const q of [(n) => ({ fields: `COMPANY,${n}` }), (n) => ({ [n]: "x" }), (n) => ({ sort: n }), (n) => ({ q: "abc", searchField: n })]) {
          const refused = await answer(q(f), READER);
          assert.notEqual(refused, "ok", `${f}: ${JSON.stringify(q(f))}`);
          assert.equal(swap(refused), await answer(q("No_Such_Field"), READER), `${f}: the same answer as an unknown name`);
        }
        await rejectsWith(s.values.list(ISS, { field: f }, READER), "VALIDATION_ERROR");
        // Never a filter, a sort, a search field or a value list, even for the sensitive reader.
        for (const q of [{ [f]: "x" }, { sort: f }, { q: "abc", searchField: f }]) await rejectsWith(s.service.listRecords(ISS, { ...W, ...q }, SENS), "VALIDATION_ERROR");
        await rejectsWith(s.values.list(ISS, { field: f }, SENS), "VALIDATION_ERROR");
      }
      for (const access of [READER, SENS]) {
        await rejectsWith(s.service.listRecords(ISS, { ...W, fields: `COMPANY,${UNSERVED}` }, access), "VALIDATION_ERROR");
        assert.equal((await s.service.listRecords(ISS, { ...W, q: ISS_SENSITIVE_MARKER }, access)).items.length, 0, "the sensitive fields are never searched");
      }
      const own = await s.service.listRecords(ISS, { ...W, fields: "REMARKS,Column22,REASON_FOR_ISSUANCE,ISSUANCE_SLIP_#_/_AR_#", limit: "5" }, SENS);
      assert.equal(own.access.sensitive, true);
      for (const item of own.items) assert.match(item.values.REMARKS, new RegExp(`^${ISS_SENSITIVE_MARKER}-REMARK-\\d$`));
      const dflt = await s.service.listRecords(ISS, { ...W, limit: "5" }, SENS);
      assert.equal(leaks(dflt), false, "not shown until chosen");
      const schema = s.service.schema(ISS, SENS);
      assert.deepEqual(schema.fields.filter((f) => f.sensitive).map((f) => f.name), ds.sensitive);
      for (const f of schema.fields.filter((x) => x.sensitive)) assert.deepEqual([f.filterable, f.sortable, f.searchable], [false, false, false], f.name);
      assert.deepEqual(s.service.schema(ISS, READER).fields.map((f) => f.name), READER_FIELDS);
    } finally { await s.close(); }
  });

  test("only a plain index on the same keys (collection over the scan limit): unavailable, FABRIC_INDEX_REQUIRED, the served count unknown, and no data query is sent", async () => {
    const s = make({ indexes: ISS_PLAIN_INDEXES });
    try {
      const st = (await s.service.status(READER)).datasets[ISS];
      assert.deepEqual([st.mode, st.reason], ["unavailable", "FABRIC_INDEX_REQUIRED"]);
      assert.deepEqual(st.rowCounts, { raw: s.m.all.length, included: null, excluded: null, rawIsEstimate: true }, "a number that can't be read is null, never a guess");
      await rejectsWith(s.service.listRecords(ISS, {}, READER), "FABRIC_INDEX_REQUIRED");
      await rejectsWith(s.values.list(ISS, { field: "DIVISION" }, READER), "FABRIC_INDEX_REQUIRED");
      assert.equal(s.client.queries(COLLECTION).length, 0, "the plain index is never used, and nothing is scanned");
      const snap = await s.health.snapshot();
      assert.equal(snap.datasets[ISS].state, "index_missing");
      assert.deepEqual(snap.datasets[ISS].requiredIndexes.map((r) => [r.name, r.present]), [["fabric_issuance_date", false]]);
      assert.equal(overallStatus(snap, READER_DATASET_NAMES), "degraded");
      assert.equal(s.client.calls.some((c) => /createIndex/i.test(c.op)), false, "the application never creates an index");
    } finally { await s.close(); }
  });

  test("a stale estimate below the included count: the difference is unknown (null), never a silent 0; the two numbers that were read are still stated", async () => {
    const s = make();
    try {
      const stale = s.m.served.length - 5;
      s.client.issuance.estimate = stale;
      const st = (await s.service.status(READER)).datasets[ISS];
      assert.equal(st.mode, "indexed");
      assert.deepEqual(st.rowCounts, { raw: stale, included: s.m.served.length, excluded: null, rawIsEstimate: true });
    } finally { await s.close(); }
    // Equal numbers are a real difference of zero, and it is stated.
    const even = make();
    try {
      even.client.issuance.estimate = even.m.served.length;
      assert.deepEqual((await even.service.status(READER)).datasets[ISS].rowCounts, { raw: even.m.served.length, included: even.m.served.length, excluded: 0, rawIsEstimate: true });
    } finally { await even.close(); }
  });

  test("small mode (under the scan limit, only _id): served without the index, the row rule still part of every query, the three counts stated", async () => {
    const s = make({ indexes: ID_ONLY, scanMax: "5000" });
    try {
      const st = (await s.service.status(READER)).datasets[ISS];
      assert.equal(st.mode, "small");
      assert.deepEqual(st.rowCounts, { raw: s.m.all.length, included: s.m.served.length, excluded: s.m.all.length - s.m.served.length, rawIsEstimate: true });
      const all = await s.service.listRecords(ISS, { limit: "200" }, READER);
      assert.equal(all.window.all, true);
      assert.equal(all.items.length, 200);
      const ids = new Set(s.m.served.map(hex));
      assert.ok(all.items.every((x) => ids.has(x.id)), "only rows of the dataset");
      assert.ok(s.client.queries(COLLECTION).every((q) => carriesRule(q.filter)));
    } finally { await s.close(); }
  });

  test("health with the partial index present: ok, the requirement shown with its expression; no other dataset's requirement has one", async () => {
    const s = make();
    try {
      const snap = await s.health.snapshot();
      const view = detailedView(snap);
      assert.deepEqual(Object.keys(view.datasets), ["sales", "inventory", "purchaseOrders", "salesOrders", "receivingReport", ISS]);
      const d = view.datasets[ISS];
      assert.deepEqual([d.state, d.mode], ["ok", "indexed"]);
      assert.deepEqual(d.requiredIndexes.map((r) => [r.name, r.present]), [["fabric_issuance_date", true]]);
      assert.deepEqual(JSON.parse(JSON.stringify(d.requiredIndexes[0].partialFilterExpression)), RULE());
      for (const [n, x] of Object.entries(view.datasets)) if (n !== ISS) assert.ok(x.requiredIndexes.every((r) => r.partialFilterExpression === undefined), n);
    } finally { await s.close(); }
  });
});

describe("The router: awkward field names, the complete export", () => {
  const NOW = new Date("2026-12-17T10:00:00Z");
  const SESSION = Object.freeze({ datasets: new Set(DATASET_NAMES), sensitive: true, cost: true, customerLedgerSensitive: true, purchaseOrdersSensitive: true, receivingReportSensitive: true, issuanceSensitive: false, via: "session", actorId: "u1" });
  const SESSION_SENS = Object.freeze({ ...SESSION, sensitive: false, cost: false, customerLedgerSensitive: false, purchaseOrdersSensitive: false, receivingReportSensitive: false, issuanceSensitive: true, actorId: "u2" });
  const W = { dateFrom: "2026-01-01", dateTo: "2026-03-31" };
  const servers = [];
  after(async () => { for (const s of servers) await new Promise((r) => s.close(r)); });
  async function stack({ m = mixed(), access = SESSION, indexes = ISS_INDEXES, scanMax = "100" } = {}) {
    const config = loadConfig(baseEnv(scanMax === null ? {} : { FABRIC_UNINDEXED_SCAN_MAX: scanMax })).fabricData;
    const client = new FabricFakeClient({ docs: [], indexes: DEFAULT_INDEXES, issuance: { docs: m.all, indexes } });
    const fabric = createFabricData({ config, logger: { warn() {}, error() {} }, createClient: () => client, now: () => NOW });
    const app = express();
    app.use("/fabric", (req, res, next) => { req.fabricAccess = access; next(); }, fabricDataRouter({ service: fabric.service, advanced: true, values: fabric.values, logger: { error() {} }, limiter: fabricLimiter({ perWindow: 100000 }), exportSlots: new ExportSlots(FABRIC_EXPORT_CAPS) }));
    const server = await new Promise((resolve) => { const x = app.listen(0, "127.0.0.1", () => resolve(x)); });
    servers.push(server);
    return { url: `http://127.0.0.1:${server.address().port}/fabric`, client, fabric, m };
  }
  const json = async (url) => { const res = await fetch(url); return { status: res.status, body: await res.json() }; };
  async function exportOf(url) {
    const res = await fetch(url);
    const text = await res.text(), streamed = (res.headers.get("content-type") || "").startsWith("application/x-ndjson");
    return { status: res.status, text, lines: streamed ? text.trim().split("\n").map((l) => JSON.parse(l)) : [], body: streamed ? null : JSON.parse(text) };
  }
  const records = (r) => r.lines.filter((l) => l.type === "record").map((l) => l.record);

  test("the source's own names (with #, / and ') work, URL-encoded, in fields=, an advanced filter, searchField=, /values, the schema and the record view", async () => {
    const s = await stack();
    const page = await json(`${s.url}/${ISS}/records?${qs({ ...W, fields: AWKWARD.join(","), limit: "5" })}`);
    assert.equal(page.status, 200, JSON.stringify(page.body).slice(0, 300));
    assert.deepEqual(page.body.fields, AWKWARD);
    assert.equal(page.body.items.length, 5);
    for (const item of page.body.items) assert.deepEqual(Object.keys(item.values), AWKWARD);
    const filter = Buffer.from(JSON.stringify({ v: 1, op: "and", items: [{ field: "SERIAL/LOT", op: "startsWith", value: "LOT-0000" }, { field: "DISTRIBUTOR'S_PRICE", op: "gte", value: "10.5" }] })).toString("base64url");
    const filtered = await json(`${s.url}/${ISS}/records?${qs({ ...W, filter, fields: "SERIAL/LOT,DISTRIBUTOR'S_PRICE" })}`);
    assert.equal(filtered.status, 200, JSON.stringify(filtered.body).slice(0, 300));
    assert.ok(filtered.body.items.length > 0 && filtered.body.items.every((x) => x.values["SERIAL/LOT"].startsWith("LOT-0000") && x.values["DISTRIBUTOR'S_PRICE"] >= 10.5));
    const searched = await json(`${s.url}/${ISS}/records?${qs({ ...W, q: "PRF-0000", searchField: "PRF_#_/_SI_#_/_RMR_#_Reference", fields: "PRF_#_/_SI_#_/_RMR_#_Reference", limit: "5" })}`);
    assert.equal(searched.status, 200, JSON.stringify(searched.body).slice(0, 300));
    assert.ok(searched.body.items.length > 0 && searched.body.items.every((x) => x.values["PRF_#_/_SI_#_/_RMR_#_Reference"].includes("PRF-0000")));
    const values = await json(`${s.url}/${ISS}/values?${qs({ ...W, field: "SERIAL/LOT", q: "LOT-0000" })}`);
    assert.equal(values.status, 200, JSON.stringify(values.body).slice(0, 300));
    assert.ok(values.body.values.length > 0 && values.body.values.every((v) => String(v.value).startsWith("LOT-0000")));
    const schema = await json(`${s.url}/${ISS}/schema`);
    assert.deepEqual(schema.body.fields.map((f) => f.name), READER_FIELDS);
    assert.deepEqual([schema.body.recordKey, schema.body.recordKeyUnique, schema.body.rowIdentity], [["COMPANY", "ISSUANCE_SLIP_#_/_AR_#"], false, "id"]);
    const rec = await json(`${s.url}/${ISS}/records/${hex(s.m.full[0])}`);
    assert.equal(rec.status, 200);
    for (const n of AWKWARD) assert.ok(rec.body.record.fields.some((f) => f.name === n), n);
    // An order on a field that is not an index key needs an index of its own: refused in indexed mode, whatever the name.
    const ordered = await json(`${s.url}/${ISS}/records?${qs({ ...W, orderBy: "ISSUANCE_SLIP_#_/_AR_#:desc", limit: "3" })}`);
    assert.equal(ordered.status, 400);
    assert.ok(s.client.queries(COLLECTION).every((q) => carriesRule(q.filter)), "every request path carries the row rule");
  });

  test("small mode: an order on an awkward name is applied", async () => {
    const s = await stack({ indexes: ID_ONLY, scanMax: "5000" });
    const ordered = await json(`${s.url}/${ISS}/records?${qs({ ...W, orderBy: "ISSUANCE_SLIP_#_/_AR_#:desc", fields: "ISSUANCE_SLIP_#_/_AR_#", limit: "20" })}`);
    assert.equal(ordered.status, 200, JSON.stringify(ordered.body).slice(0, 300));
    const got = ordered.body.items.map((x) => x.values["ISSUANCE_SLIP_#_/_AR_#"]);
    assert.equal(got.length, 20);
    assert.deepEqual(got, [...got].sort((a, b) => b - a));
    assert.ok(s.client.queries(COLLECTION).every((q) => carriesRule(q.filter)));
  });

  test("the complete export: every served row exactly once (identical rows included), none of the left-out rows, complete:true with the count; undated rows last and labelled; the placeholder date never shown as a date", async () => {
    const s = await stack(), m = s.m;
    const r = await exportOf(`${s.url}/${ISS}/export`);
    assert.equal(r.status, 200, r.text.slice(0, 300));
    const start = r.lines[0], end = r.lines.at(-1), recs = records(r), ids = recs.map((x) => x.id);
    assert.deepEqual([start.type, start.dataset, start.fullHistory], ["start", ISS, true]);
    assert.deepEqual(end, { type: "end", complete: true, count: m.served.length });
    assert.deepEqual([ids.length, new Set(ids).size], [m.served.length, m.served.length], "each row once: nothing lost, nothing collapsed");
    assert.deepEqual([...ids].sort(), m.served.map(hex).sort());
    for (const twin of m.twins) assert.ok(ids.includes(hex(twin)), "identical rows are separate records");
    for (const out of [...m.empty, ...m.onlyUnserved]) assert.equal(ids.includes(hex(out)), false, "a row that carries nothing is not in the dataset");
    const by = new Map(recs.map((x) => [x.id, x]));
    assert.deepEqual([m.zero, m.fals, m.blank, ...m.undated].map((x) => by.get(hex(x)).dateStatus), ["undated", "undated", "undated", "undated", "undated"]);
    assert.equal(by.get(hex(m.placeholder[0])).dateStatus, "placeholder");
    assert.equal(by.get(hex(m.full[0])).dateStatus, "dated");
    assert.equal(recs.filter((x) => x.dateStatus === "undated").length, 5);
    assert.equal(recs.filter((x) => x.dateStatus === "placeholder").length, 1);
    assert.equal(recs.some((x) => JSON.stringify(x).includes("1899")), false, "a placeholder date is blank in the record");
    const partitions = r.lines.filter((l) => l.type === "partition");
    assert.ok(partitions.length > 2, "more than one dated partition, then the undated one");
    assert.equal(partitions.at(-1).undated, true);
    const firstUndated = r.lines.findIndex((l) => l.type === "record" && l.record.dateStatus === "undated");
    assert.equal(r.lines.slice(firstUndated).some((l) => l.type === "record" && l.record.dateStatus !== "undated"), false, "the undated rows come last");
    assert.equal(leaks(r.text), false);
    assert.equal(r.text.includes("BC_DOCUMENT"), false);
    assert.equal(r.text.includes("never returned"), false);
    const queries = s.client.queries(COLLECTION);
    assert.ok(queries.length > 0 && queries.every((q) => carriesRule(q.filter) && q.options?.hint === "fabric_issuance_date"), "the export reads only through the partial index, with the row rule");
  });

  test("a filtered export is complete for its filter; the sensitive reader's export carries the fields asked for; a reader's request for them is refused before the stream", async () => {
    const s = await stack(), m = s.m;
    const one = await exportOf(`${s.url}/${ISS}/export?${qs({ company: "TESTCO3" })}`);
    assert.deepEqual(one.lines.at(-1), { type: "end", complete: true, count: m.served.filter((x) => x.COMPANY === "TESTCO3").length });
    assert.ok(records(one).every((x) => x.values.COMPANY === "TESTCO3"));
    const refused = await exportOf(`${s.url}/${ISS}/export?${qs({ fields: "COMPANY,REMARKS" })}`);
    const unknown = await exportOf(`${s.url}/${ISS}/export?${qs({ fields: "COMPANY,No_Such_Field" })}`);
    assert.deepEqual([refused.status, refused.body?.error?.code], [400, "VALIDATION_ERROR"]);
    assert.equal(JSON.stringify(refused.body.error).split("REMARKS").join("No_Such_Field"), JSON.stringify(unknown.body.error));
    assert.equal((await exportOf(`${s.url}/${ISS}/export?${qs({ fields: `COMPANY,${UNSERVED}` })}`)).status, 400);
    const sens = await stack({ access: SESSION_SENS });
    const full = await exportOf(`${sens.url}/${ISS}/export?${qs({ fields: "REMARKS,Column22" })}`);
    assert.equal(full.status, 200, full.text.slice(0, 300));
    assert.deepEqual(full.lines.at(-1), { type: "end", complete: true, count: sens.m.served.length });
    assert.equal(leaks(full.text), true);
    assert.equal(full.text.includes("BC_DOCUMENT"), false);
    for (const x of records(full)) assert.deepEqual(Object.keys(x.values), ["REMARKS", "Column22"]);
  });

  test("the export without the partial index (collection over the scan limit): refused, never a partial file, and nothing is read", async () => {
    const s = await stack({ indexes: ISS_PLAIN_INDEXES });
    const r = await exportOf(`${s.url}/${ISS}/export`);
    assert.deepEqual([r.status, r.body?.error?.code], [503, "FABRIC_INDEX_REQUIRED"]);
    assert.equal(s.client.queries(COLLECTION).length, 0);
  });

  test("a token whose scopes do not name the dataset: 403 on every path, nothing read, whatever sensitive flags it carries", async () => {
    const s = await stack({ access: Object.freeze({ datasets: new Set(DATASET_NAMES.filter((n) => n !== ISS)), sensitive: true, purchaseOrdersSensitive: true, receivingReportSensitive: true, issuanceSensitive: true, via: "token", tokenId: "t1" }) });
    for (const p of [`/${ISS}/schema`, `/${ISS}/records`, `/${ISS}/records/${hex(s.m.full[0])}`, `/${ISS}/export`]) {
      const res = await fetch(s.url + p);
      assert.equal(res.status, 403, p);
      const text = await res.text();
      assert.equal(JSON.parse(text).error.code, "INSUFFICIENT_SCOPE", p);
      assert.equal(leaks(text), false);
    }
    assert.equal(s.client.queries(COLLECTION).length, 0);
  });
});

// ---- The real app over fakes
let issuer, people;
const oids = (...ps) => ps.map((p) => p.oid).join(",");
before(async () => {
  issuer = await createTokenIssuer();
  people = {
    reader: issuer.person("Synthetic Reader"), costReader: issuer.person("Synthetic Cost Reader"), poSensitive: issuer.person("Synthetic Purchasing Sensitive"),
    rrSensitive: issuer.person("Synthetic Receiving Sensitive"), issSensitive: issuer.person("Synthetic Issuance Sensitive"),
    adminReader: issuer.person("Synthetic Admin Reader", { admin: true }), outsider: issuer.person("Synthetic Outsider"), jarcAdmin: issuer.person("Synthetic Jarc Admin", { admin: true })
  };
});
// costReader: sales/inventory sensitive. poSensitive / rrSensitive: on those datasets' sensitive lists (poSensitive also a cost
// reader). issSensitive: on the Issuance sensitive list ONLY.
const envFor = (extra = {}) => baseEnv({
  FABRIC_DATA_READER_OIDS: oids(people.reader, people.costReader, people.poSensitive, people.rrSensitive, people.issSensitive, people.adminReader),
  FABRIC_DATA_COST_READER_OIDS: oids(people.costReader, people.poSensitive),
  FABRIC_PURCHASE_ORDERS_SENSITIVE_OIDS: oids(people.poSensitive),
  FABRIC_RECEIVING_REPORT_SENSITIVE_OIDS: oids(people.rrSensitive),
  FABRIC_ISSUANCE_SENSITIVE_OIDS: oids(people.issSensitive),
  ...extra
});
async function boot({ env = envFor(), m = mixed(), indexes = ISS_INDEXES } = {}) {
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
  const fabricClient = new FabricFakeClient({
    docs: sales, indexes: DEFAULT_INDEXES, inventory: { docs: inventoryRows(50), indexes: INVENTORY_INDEXES }, purchaseOrders: { docs: purchaseOrderRows(300), indexes: PO_INDEXES },
    receivingReport: { docs: receivingReportRows(300), indexes: RR_INDEXES }, issuance: { docs: m.all, indexes }
  });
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
  return { url, app, as, ndjson, config, connection, fabricClient, m, logger, fabricLog, close };
}
const get = (env, person, p) => env.as(person, "GET", `/api/v1/fabric${p}`);

describe("Session access (indexed)", () => {
  let env;
  const WINDOW = "dateFrom=2026-01-01&dateTo=2026-03-31";
  before(async () => { env = await boot({ env: envFor({ FABRIC_UNINDEXED_SCAN_MAX: "100" }) }); });
  after(() => env.close());

  test("non-readers: 403 as for every Fabric dataset; nothing is read", async () => {
    const before = env.fabricClient.queries(COLLECTION).length;
    for (const person of [people.outsider, people.jarcAdmin]) for (const p of [`/${ISS}/schema`, `/${ISS}/records`, `/${ISS}/records/${"a".repeat(24)}`, `/${ISS}/export`]) {
      const res = await get(env, person, p);
      assert.deepEqual([res.status, code(res)], [403, "FABRIC_DATA_FORBIDDEN"], `${person.name} ${p}`);
      assert.equal(leaks(res.text), false);
    }
    assert.equal(env.fabricClient.queries(COLLECTION).length, before);
  });

  test("every reader: listed last in /status and /features with the three counts; the 20 ordinary fields; pages without a sensitive value, whatever other sensitive list they are on", async () => {
    const m = env.m;
    for (const person of [people.reader, people.costReader, people.poSensitive, people.rrSensitive, people.adminReader]) {
      const status = await get(env, person, "/status");
      assert.equal(status.status, 200);
      assert.deepEqual(status.body.access.datasets, ["sales", "inventory", "purchaseOrders", "salesOrders", "receivingReport", ISS], person.name);
      assert.deepEqual([status.body.datasets[ISS].label, status.body.datasets[ISS].mode], ["Issuance", "indexed"]);
      assert.deepEqual(status.body.datasets[ISS].rowCounts, { raw: m.all.length, included: m.served.length, excluded: m.all.length - m.served.length, rawIsEstimate: true });
      for (const [n, d] of Object.entries(status.body.datasets)) if (n !== ISS) assert.equal(Object.hasOwn(d, "rowCounts"), false, `${n}: unchanged`);
      assert.ok((await env.as(person, "GET", "/api/v1/features")).body.features.fabricData.datasets.includes(ISS), person.name);
      const schema = await get(env, person, `/${ISS}/schema`);
      assert.equal(schema.status, 200);
      assert.deepEqual(schema.body.fields.map((f) => f.name), READER_FIELDS);
      assert.equal(schema.body.fields.some((f) => f.sensitive), false);
      assert.equal(schema.body.access.sensitive, false);
      assert.deepEqual(schema.body.defaultColumns, ds.defaultColumns);
      const page = await get(env, person, `/${ISS}/records?${WINDOW}&limit=200`);
      assert.equal(page.status, 200, page.text);
      assert.equal(page.body.items.length, 200);
      assert.ok(page.body.items.every((x) => x.dateStatus === "dated"));
      assert.equal(leaks(page.text), false, `${person.name}: no sensitive value in a page`);
      assert.equal(leaks(page.body.pagination.nextCursor ? Buffer.from(page.body.pagination.nextCursor, "base64url").toString() : ""), false, "nor in its cursor");
      assert.equal(page.text.includes("BC_DOCUMENT"), false);
    }
  });

  test("a reader asking for a sensitive field is answered exactly as for a name that doesn't exist: fields=, a filter parameter, sort=, advanced filter=, orderBy=, searchField=, /values and the export", async () => {
    const enc = (field) => Buffer.from(JSON.stringify({ v: 1, op: "and", items: [{ field, op: "eq", value: "x" }] })).toString("base64url");
    const ASKS = [
      (n) => `/${ISS}/records?${WINDOW}&fields=COMPANY,${n}`, (n) => `/${ISS}/records?${WINDOW}&${n}=x`, (n) => `/${ISS}/records?${WINDOW}&sort=${n}`,
      (n) => `/${ISS}/records?${WINDOW}&filter=${enc(n)}`, (n) => `/${ISS}/records?${WINDOW}&orderBy=${n}:asc`, (n) => `/${ISS}/records?${WINDOW}&q=abc&searchField=${n}`,
      (n) => `/${ISS}/values?field=${n}`, (n) => `/${ISS}/values?field=DIVISION&${WINDOW}&filter=${enc(n)}`, (n) => `/${ISS}/export?fields=COMPANY,${n}`
    ];
    const before = env.fabricClient.queries(COLLECTION).length;
    for (const person of [people.reader, people.costReader, people.poSensitive, people.rrSensitive]) for (const field of ds.sensitive) for (const ask of ASKS) {
      const res = await get(env, person, ask(field));
      const unknown = await get(env, person, ask("No_Such_Field"));
      assert.deepEqual([res.status, code(res)], [400, "VALIDATION_ERROR"], `${person.name} ${ask(field)}`);
      assert.equal(unknown.status, 400, ask("No_Such_Field"));
      assert.equal(JSON.stringify(res.body.error).split(field).join("No_Such_Field"), JSON.stringify(unknown.body.error), `${ask(field)}: the same answer (message and details) as an unknown name`);
      assert.equal(leaks(res.text), false);
    }
    // The field JARC does not serve is refused for everyone, the sensitive reader included.
    for (const person of [people.reader, people.issSensitive]) for (const p of [`/${ISS}/records?${WINDOW}&fields=${encodeURIComponent(`COMPANY,${UNSERVED}`)}`, `/${ISS}/values?field=${encodeURIComponent(UNSERVED)}`, `/${ISS}/export?fields=${encodeURIComponent(`COMPANY,${UNSERVED}`)}`]) {
      assert.equal((await get(env, person, p)).status, 400, `${person.name} ${p}`);
    }
    assert.equal(env.fabricClient.queries(COLLECTION).length, before, "refused before any query");
  });

  test("the Issuance sensitive reader: all 23 fields, three marked sensitive; values by fields=; still not filterable, sortable or searchable; no other dataset's sensitive fields", async () => {
    const schema = await get(env, people.issSensitive, `/${ISS}/schema`);
    assert.equal(schema.status, 200, schema.text);
    assert.deepEqual(schema.body.fields.map((f) => f.name), ISSUANCE_FIELDS);
    assert.deepEqual(schema.body.fields.filter((f) => f.sensitive).map((f) => f.name), ds.sensitive);
    assert.equal(schema.body.access.sensitive, true);
    for (const f of schema.body.fields.filter((x) => x.sensitive)) assert.deepEqual([f.filterable, f.sortable, f.searchable], [false, false, false], f.name);
    assert.deepEqual(schema.body.defaultColumns, ds.defaultColumns, "not shown until chosen");
    const res = await get(env, people.issSensitive, `/${ISS}/records?${WINDOW}&limit=3&fields=ITEM_ID,REMARKS,REASON_FOR_ISSUANCE`);
    assert.equal(res.status, 200, res.text);
    for (const i of res.body.items) assert.match(i.values.REASON_FOR_ISSUANCE, new RegExp(`^${ISS_SENSITIVE_MARKER}-REASON-\\d$`));
    for (const f of ds.sensitive) {
      for (const q of [`${f}=x`, `sort=${f}`, `q=abc&searchField=${f}`]) assert.equal((await get(env, people.issSensitive, `/${ISS}/records?${WINDOW}&${q}`)).status, 400, q);
      assert.equal((await get(env, people.issSensitive, `/${ISS}/values?field=${f}`)).status, 400, f);
    }
    // Being on this list unlocks nothing else.
    for (const other of ["sales", "purchaseOrders", "receivingReport"]) {
      const s = await get(env, people.issSensitive, `/${other}/schema`);
      assert.deepEqual([s.body.fields.some((f) => f.sensitive), s.body.access.sensitive], [false, false], other);
    }
    const po = await get(env, people.issSensitive, "/purchaseOrders/records?dateFrom=2026-01-01&dateTo=2026-03-31&limit=200");
    assert.equal(new RegExp(PO_SENSITIVE_MARKER, "i").test(po.text), false);
    const rr = await get(env, people.issSensitive, "/receivingReport/records?dateFrom=2026-01-01&dateTo=2026-03-31&limit=200");
    assert.equal(new RegExp(RR_SENSITIVE_MARKER, "i").test(rr.text), false);
  });

  test("the record view and the complete export with a session; the awkward names over the real routes; the approval is read on every request", async () => {
    const m = env.m, source = m.full[0];
    const plain = await get(env, people.reader, `/${ISS}/records/${hex(source)}`);
    assert.equal(plain.status, 200, plain.text);
    assert.deepEqual(plain.body.record.fields.map((f) => f.name), READER_FIELDS);
    assert.deepEqual([plain.body.record.keyUnique, plain.body.record.dateStatus], [false, "dated"]);
    assert.equal(leaks(plain.text), false);
    const full = await get(env, people.issSensitive, `/${ISS}/records/${hex(source)}`);
    assert.equal(full.body.record.fields.find((f) => f.name === "REMARKS").value, source.REMARKS);
    assert.deepEqual([(await get(env, people.reader, `/${ISS}/records/${hex(m.empty[0])}`)).status, (await get(env, people.reader, `/${ISS}/records/${"0".repeat(24)}`)).status, (await get(env, people.reader, `/${ISS}/records/123`)).status], [404, 404, 400], "a left-out row answers like an id that doesn't exist");
    const named = await get(env, people.reader, `/${ISS}/records?${WINDOW}&limit=3&${qs({ fields: AWKWARD.join(",") })}`);
    assert.equal(named.status, 200, named.text);
    assert.deepEqual(named.body.fields, AWKWARD);
    const all = await env.ndjson(people.reader, `/api/v1/fabric/${ISS}/export`);
    assert.equal(all.status, 200, all.text.slice(0, 300));
    assert.deepEqual(all.lines.at(-1), { type: "end", complete: true, count: m.served.length });
    const ids = all.lines.filter((l) => l.type === "record").map((l) => l.record.id);
    assert.equal(new Set(ids).size, m.served.length);
    assert.equal(leaks(all.text), false);
    const withFields = await env.ndjson(people.issSensitive, `/api/v1/fabric/${ISS}/export?fields=ITEM_ID,REMARKS`);
    assert.equal(withFields.status, 200, withFields.text.slice(0, 300));
    assert.equal(leaks(withFields.text), true);
    // Taken off the list while the app runs: the fields are gone at the next request, the dataset stays.
    const list = env.config.issuanceSensitiveObjectIds;
    env.config.issuanceSensitiveObjectIds = [];
    try {
      const schema = await get(env, people.issSensitive, `/${ISS}/schema`);
      assert.deepEqual(schema.body.fields.map((f) => f.name), READER_FIELDS);
      assert.equal((await get(env, people.issSensitive, `/${ISS}/records?${WINDOW}&fields=ITEM_ID,REMARKS`)).status, 400);
      assert.equal(leaks((await get(env, people.issSensitive, `/${ISS}/records/${hex(source)}`)).text), false);
    } finally { env.config.issuanceSensitiveObjectIds = list; }
  });
});

describe("System Health over HTTP", () => {
  test("under the scan limit with only _id: served in small mode; health says small_mode and shows the partial index it would need; nothing creates it", async () => {
    const env = await boot({ indexes: ID_ONLY });
    try {
      const res = await get(env, people.reader, `/${ISS}/records?limit=200`);
      assert.equal(res.status, 200, res.text);
      assert.deepEqual([res.body.mode, res.body.items.length, res.body.window.all], ["small", 200, true]);
      const detail = (await env.as(people.adminReader, "GET", "/api/v1/admin/system-health")).body.fabric;
      assert.deepEqual(Object.keys(detail.datasets), ["sales", "inventory", "purchaseOrders", "salesOrders", "receivingReport", ISS]);
      assert.deepEqual([detail.datasets[ISS].state, detail.datasets[ISS].mode], ["small_mode", "small"]);
      assert.deepEqual(detail.datasets[ISS].requiredIndexes.map((r) => [r.name, r.present]), [["fabric_issuance_date", false]]);
      assert.deepEqual(detail.datasets[ISS].requiredIndexes[0].partialFilterExpression, RULE());
      for (const [n, d] of Object.entries(detail.datasets)) if (n !== ISS) assert.ok(d.requiredIndexes.every((r) => r.partialFilterExpression === undefined), n);
      assert.equal(env.fabricClient.calls.some((c) => /createIndex/i.test(c.op)), false);
    } finally { await env.close(); }
  });

  test("over the scan limit with only a PLAIN index on the same keys: records answer 503 FABRIC_INDEX_REQUIRED naming the index; Fabric is degraded for administrators; the schema and the other datasets still answer", async () => {
    const env = await boot({ env: envFor({ FABRIC_UNINDEXED_SCAN_MAX: "100" }), indexes: ISS_PLAIN_INDEXES });
    try {
      const before = env.fabricClient.queries(COLLECTION).length;
      const res = await get(env, people.reader, `/${ISS}/records`);
      assert.deepEqual([res.status, code(res)], [503, "FABRIC_INDEX_REQUIRED"]);
      assert.deepEqual(res.body.error.details.missingIndexes.map((x) => x.name), ["fabric_issuance_date"]);
      assert.equal(env.fabricClient.queries(COLLECTION).length, before, "no unindexed query was sent");
      const status = await get(env, people.reader, "/status");
      assert.deepEqual([status.body.datasets[ISS].mode, status.body.datasets[ISS].reason], ["unavailable", "FABRIC_INDEX_REQUIRED"]);
      assert.deepEqual([status.body.datasets[ISS].rowCounts.included, status.body.datasets[ISS].rowCounts.excluded], [null, null]);
      assert.equal((await get(env, people.reader, `/${ISS}/schema`)).status, 200, "the schema needs no query");
      assert.equal((await get(env, people.reader, "/inventory/records")).status, 200);
      const general = (await env.as(people.jarcAdmin, "GET", "/api/v1/admin/system-health")).body.fabric;
      assert.equal(general.status, "degraded", "an every-reader dataset counts in the general status");
      assert.equal(JSON.stringify(general).toLowerCase().includes("issuance"), false, "the general view names nothing");
      const detail = (await env.as(people.adminReader, "GET", "/api/v1/admin/system-health")).body.fabric;
      assert.deepEqual([detail.status, detail.datasets[ISS].state], ["degraded", "index_missing"]);
      assert.deepEqual(detail.datasets[ISS].requiredIndexes.map((r) => [r.name, r.present]), [["fabric_issuance_date", false]]);
    } finally { await env.close(); }
  });
});

// ---- The browser files in a vm (no DOM, no network)
describe("Frontend: the Issuance tab", () => {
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
    assert.equal(tabs({ read: true }), "inventory,sales", "an older server without the list: no Issuance tab");
    assert.equal(tabs({ read: true, datasets: ["sales", "inventory", "purchaseOrders", "salesOrders", "receivingReport"] }), "inventory,sales,purchaseOrders,salesOrders,receivingReport");
    assert.equal(tabs({ read: true, datasets: ["sales", "inventory", "purchaseOrders", "salesOrders", "receivingReport", ISS] }), `inventory,sales,purchaseOrders,salesOrders,receivingReport,${ISS}`);
    const shown = panelFor(get, { read: true, datasets: ["sales", "inventory", ISS] });
    assert.match(shown.html(), /Issuance/);
    const FabricDataPanel = get("FabricDataPanel");
    const route = FabricDataPanel.parsePath(`/fabric/${ISS}`);
    assert.equal(route.view, ISS);
    shown.applyRoute(route);
    assert.equal(shown.route.view, ISS);
    const hidden = panelFor(get, { read: true, datasets: ["sales", "inventory"] });
    assert.doesNotMatch(hidden.html(), /Issuance/);
    hidden.applyRoute(route);
    assert.notEqual(hidden.route.view, ISS, "an Issuance link opens the first tab they may see");
    assert.equal(get("EntraAuth").FABRIC_PATH.test(`/fabric/${ISS}/records/${"a".repeat(24)}`), true);
    assert.equal(get("EntraAuth").FABRIC_PATH.test("/fabric/issuanceX"), false);
  });

  test("freshness: the latest issuance date in the source is a business date, never a load time; the three row counts are stated separately, the source total as an estimate; nothing is guessed", () => {
    const get = load();
    const panel = panelFor(get, { read: true, datasets: ["sales", "inventory", ISS] });
    const x = panel.explorers[ISS];
    assert.equal(x.freshnessText(), "", "no date yet: no line (never a guessed date)");
    assert.equal(x.rowCountsText(), "", "no counts yet: no line");
    panel.status = { available: true, datasets: { [ISS]: { mode: "indexed", latestDate: "2026-02-03T00:00:00.000Z", latestDateNotAfterToday: "2026-02-03T00:00:00.000Z", rowCounts: { raw: 900, included: 40, excluded: 860, rawIsEstimate: true } }, sales: { mode: "indexed", latestDate: "2026-03-10T00:00:00.000Z" } }, access: { datasets: ["sales", "inventory", ISS] } };
    assert.match(x.freshnessText(), /^Latest issuance date in the source \(a business date, not a load time\): .*2026.* \(UTC\)$/);
    assert.doesNotMatch(x.freshnessText(), /loaded|updated|refreshed|synced/i, "no load time is claimed: the source has none");
    assert.equal(x.rowCountsText(), "Source rows: about 900 · shown here: 40 · without any value (left out): about 860");
    assert.match(x.freshnessHtml(), /data-row-counts/);
    assert.equal(panel.explorers.sales.rowCountsText(), "", "other datasets are unchanged");
    assert.doesNotMatch(panel.explorers.sales.freshnessHtml(), /data-row-counts/);
    panel.status = { available: true, datasets: { [ISS]: { mode: "unavailable", rowCounts: { raw: 900, included: null, excluded: null, rawIsEstimate: true } } } };
    assert.equal(x.rowCountsText(), "Source rows: about 900", "a number the server couldn't read is left out, never guessed");
    panel.status = { available: true, datasets: { [ISS]: { mode: "indexed", rowCounts: { raw: "<img src=x>", included: -1, excluded: 1.5 } } } };
    assert.equal(x.rowCountsText(), "", "anything that isn't a count is not shown");
  });

  test("the browser accepts the source's field names (additively): #, / and ' inside a name; everything it refused before is still refused", () => {
    const get = load();
    const X = get("FabricExplorer"), FM = get("FabricFilterModel");
    for (const re of [X.FIELD, FM.FIELD]) {
      for (const n of ISSUANCE_FIELDS) assert.equal(re.test(n), true, n);
      for (const n of ["Company", "invoice_date", "Custom.2", "Buy_from_Vendor_Name", "_x"]) assert.equal(re.test(n), true, `${n}: accepted as before`);
      for (const n of ["", "1abc", "#abc", "/abc", "'abc", "a b", "a$b", "$where", "a<b", "a\"b", "a&b", "a=b", "a,b", "a:b", "a\\b", "a`b", "a(b", "a{b", "x".repeat(129)]) assert.equal(re.test(n), false, JSON.stringify(n));
    }
    assert.equal(X.FIELD.source, FM.FIELD.source, "one pattern in both files");
  });

  test("a row without a real date is labelled in the grid and the record view; a dated row and every other field are not", () => {
    const X = load()("FabricExplorer");
    assert.equal(X.dateStatusLabel("undated", "DATE_OF_ISSUANCE_SLIP", "DATE_OF_ISSUANCE_SLIP").text, "No date");
    assert.equal(X.dateStatusLabel("placeholder", "DATE_OF_ISSUANCE_SLIP", "DATE_OF_ISSUANCE_SLIP").text, "Placeholder date (unknown)");
    assert.equal(X.dateStatusLabel("dated", "DATE_OF_ISSUANCE_SLIP", "DATE_OF_ISSUANCE_SLIP"), null);
    assert.equal(X.dateStatusLabel("undated", "EXPIRY", "DATE_OF_ISSUANCE_SLIP"), null, "only the row's own date field");
    for (const s of [undefined, null, "", "constructor", "__proto__", "toString", 1, {}]) assert.equal(X.dateStatusLabel(s, "DATE_OF_ISSUANCE_SLIP", "DATE_OF_ISSUANCE_SLIP"), null, String(s));
  });

  test("field metadata: a label and one group for every served field; the slip key with its not-unique note; nothing about visibility", () => {
    const M = load()("FabricFieldMeta");
    assert.deepEqual([...M.verified(ISS)].sort(), [...ISSUANCE_FIELDS].sort());
    assert.equal(new Set(M.verified(ISS)).size, ISSUANCE_FIELDS.length);
    assert.deepEqual(plain(M.recordKey(ISS)), ["COMPANY", "ISSUANCE_SLIP_#_/_AR_#"]);
    assert.match(M.keyNote(ISS), /not this row/);
    assert.match(M.keyNote(ISS), /record ID/);
    assert.deepEqual(["ISSUANCE_SLIP_#_/_AR_#", "SERIAL/LOT", "DISTRIBUTOR'S_PRICE", "DATE_OF_ISSUANCE_SLIP", "Column22"].map((f) => M.label(ISS, f)), ["Issuance slip / AR no.", "Serial / lot", "Distributor's price", "Date of issuance slip", "Column22 (unclassified)"]);
    // arrange() places only what the server returned: a reader's response has no sensitive field, so none is drawn.
    const placed = M.arrange(ISS, READER_FIELDS).flatMap((g) => g.fields.map((f) => (typeof f === "string" ? f : f.name)));
    assert.deepEqual([...placed].sort(), [...READER_FIELDS].sort());
    for (const f of ds.sensitive) assert.equal(placed.includes(f), false, f);
    assert.equal(M.verified(ISS).includes(UNSERVED), false);
    assert.equal(M.keyNote("receivingReport"), "", "other datasets are unchanged");
  });

  test("no export button; the record title; System Health names the collection and shows the partial expression in its command; the API documentation lists the restricted fields exactly as the server does", () => {
    const get = load();
    const html = panelFor(get, { read: true, datasets: ["sales", "inventory", ISS] }).html();
    assert.doesNotMatch(html, /\/export\b|data-action="[^"]*export/i, "no export control in the Fabric Data screen");
    assert.equal(get("FabricRecordView").DATASET_TITLES[ISS], "Issuance line");
    assert.deepEqual(plain(get("FabricApiDocs").RESTRICTED[ISS]), ds.sensitive);
    const health = fs.readFileSync(path.join(ASSETS, "SystemHealthPanel.js"), "utf8");
    assert.match(health, /FactIssuance/, "System Health can say which collection needs its index");
    assert.match(health, /partialFilterExpression/, "and shows the expression the index must have");
    const docs = fs.readFileSync(path.join(ASSETS, "FabricApiDocs.js"), "utf8");
    for (const s of ["fabric.issuance.read", "fabric.issuance.sensitive.read", "dateStatus", "rowCounts", "BC_DOCUMENT_NO."]) assert.ok(docs.includes(s), s);
  });

  test("API keys: Issuance is offered only when the server says so, and is never ticked by default; its sensitive box only for its own list", () => {
    const get = load();
    const panel = panelFor(get, { read: true, apiAdmin: true, apiTokens: true, datasets: ["sales", "inventory", ISS] });
    assert.ok(panel.api);
    assert.deepEqual(plain(panel.api.datasetScopes.map(([d]) => d)), ["sales", "inventory"], "before the list answers: not offered");
    let html = "";
    panel.api.view.overlay = (h) => { html = h; };
    panel.api.focus = () => {};
    panel.api.issuable = { sensitive: true, customerLedger: false, customerLedgerSensitive: false, purchaseOrders: false, purchaseOrdersSensitive: false, salesOrders: false, receivingReport: false, receivingReportSensitive: true, issuance: true, issuanceSensitive: false };
    assert.deepEqual(plain(panel.api.datasetScopes.map(([d]) => d)), ["sales", "inventory", ISS]);
    panel.api.showCreate();
    assert.match(html, /name="ds-issuance" value="issuance" >/, "offered, not checked");
    assert.match(html, /name="ds-sales" value="sales" checked/);
    assert.doesNotMatch(html, /name="issSensitive"/, "the sensitive box only for someone on the Issuance sensitive list (no other flag stands in)");
    panel.api.issuable = { ...panel.api.issuable, issuanceSensitive: true };
    panel.api.showCreate();
    assert.match(html, /name="issSensitive" >/, "offered, not checked");
    panel.api.issuable = { ...panel.api.issuable, issuance: false };
    panel.api.showCreate();
    assert.doesNotMatch(html, /name="issSensitive"/, "never without the dataset itself");
    assert.deepEqual(plain(get("FabricApiPanel").DEFAULT_DATASETS), ["sales", "inventory"]);
  });
});
