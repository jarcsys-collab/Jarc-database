// Fabric Data paging across null, missing and mixed-type sort keys (repository.js afterInOrder, service.js listRecords).
//
// The continuation of a page is "everything after the cursor". Its bound on the lead sort key used to be a plain $gte / $lte,
// which MongoDB applies only to values of the cursor value's own BSON type (type bracketing). For a sort whose lead key is not
// held to one type by a date window — the company-bound sorts (Purchase Orders docNo, Sales Orders orderNo, Receiving Report
// no; inventory and customer ledger entryNo), and a date sort read without a window in small mode — the rows whose key is
// null, missing or of another type were therefore never reached from the second page on, and the last page still answered
// complete: true. These tests hold every such sort to: every row exactly once, in BSON order, in both directions, over three
// or more pages, with complete: true only on the true last page; and they pin the query shapes (one bounded match on one
// index key, no $or outside the $expr keyset; a date-window read is exactly as before).
// Unit tests on the Fabric fake (tests/support/fabric-fake.js), which applies type bracketing to $gt/$gte/$lt/$lte as MongoDB
// does. Synthetic data only (TESTCO1…, invented numbers); never a database connection.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { createFabricData } = require("../src/fabric");
const { DATASETS, DATASET_NAMES } = require("../src/fabric/datasets");
const { afterInOrder } = require("../src/fabric/repository");
const { loadConfig } = require("../src/config");
const { entraEnv } = require("./helpers");
const { FabricFakeClient, inventoryRows, ledgerRows, purchaseOrderRows, salesOrderRows, receivingReportRows, DEFAULT_INDEXES, INVENTORY_INDEXES, LEDGER_INDEXES, PO_INDEXES, SO_INDEXES, RR_INDEXES, ID_ONLY } = require("./support/fabric-fake");

const NOW = new Date("2026-12-17T10:00:00Z");
const ACCESS = Object.freeze({ datasets: new Set(DATASET_NAMES), sensitive: true, cost: true, customerLedgerSensitive: true, purchaseOrdersSensitive: true, receivingReportSensitive: true });
const hex = (r) => r._id.toHexString();
// BSON order of the kinds of value used here: null and missing first, then numbers, then strings, then dates.
const rank = (v) => (v === null || v === undefined ? 0 : typeof v === "number" ? 1 : typeof v === "string" ? 2 : 3);
const cmpKey = (a, b) => rank(a) - rank(b) || (rank(a) === 0 ? 0 : a < b ? -1 : a > b ? 1 : 0);
// option: the fake's constructor option of the dataset's collection. key: the lead key of the company-bound sort.
const CASES = [
  { name: "purchaseOrders", sort: "docNo", key: "Document_No", option: "purchaseOrders", rows: () => purchaseOrderRows(300), indexes: PO_INDEXES, company: "TESTCO1" },
  { name: "salesOrders", sort: "orderNo", key: "so_order_id", option: "salesOrders", rows: () => salesOrderRows(300), indexes: SO_INDEXES, company: "testco1" },
  { name: "receivingReport", sort: "no", key: "No", option: "receivingReport", rows: () => receivingReportRows(300), indexes: RR_INDEXES, company: "TESTCO1" },
  // The datasets that existed before: the same code path, the same guarantee.
  { name: "inventory", sort: "entryNo", key: "Entry_No", option: "inventory", rows: () => inventoryRows(300), indexes: INVENTORY_INDEXES, company: "Synthetic Co B", text: (i) => `E-${String(i).padStart(4, "0")}` },
  { name: "customerLedger", sort: "entryNo", key: "Entry_No", option: "custLedger", rows: () => ledgerRows(300), indexes: LEDGER_INDEXES, company: "TESTCO1", text: (i) => `E-${String(i).padStart(4, "0")}`, served: (r) => r.Posting_Group !== "EMPLOYEE" }
];
// One company's rows get, in turn: their own key, null, a MISSING key, and a key of the other type (a number where the keys
// are text, text where they are numbers); the other companies' rows are left alone. → the rows the dataset serves for it.
function mixedKeys(c) {
  const rows = c.rows();
  const mine = rows.filter((r) => r[DATASETS[c.name].companyField] === c.company);
  mine.forEach((r, i) => {
    const k = i % 5;
    if (k === 1) r[c.key] = null;
    else if (k === 2) delete r[c.key];
    else if (k === 3) r[c.key] = c.text ? c.text(i) : 900000 + i;
  });
  return { rows, mine: mine.filter(c.served || (() => true)) };
}
function make(option, { docs, indexes }, { indexed }) {
  const config = loadConfig(entraEnv({ JARC_FEATURE_FABRIC_DATA: "true", FABRIC_MONGODB_URI: "mongodb://fabric.invalid", FABRIC_MONGODB_DB_NAME: "FabricTestDb", ...(indexed ? { FABRIC_UNINDEXED_SCAN_MAX: "100" } : {}) })).fabricData;
  const client = new FabricFakeClient({ docs: [], indexes: DEFAULT_INDEXES, [option]: { docs, indexes: indexed ? indexes : ID_ONLY } });
  return { ...createFabricData({ config, logger: { warn() {}, error() {} }, createClient: () => client, now: () => NOW }), client };
}
// Every page of a list: the ids in the order served, each page's match, and what each page said about being complete.
async function walk(s, name, query) {
  const out = { ids: [], values: [], pages: [], matches: [], pipelines: [], modes: new Set() };
  let cursor = null;
  for (let i = 0; i < 200; i += 1) {
    const page = await s.service.listRecords(name, { ...query, ...(cursor ? { cursor } : {}) }, ACCESS);
    out.ids.push(...page.items.map((x) => x.id));
    out.values.push(...page.items.map((x) => x.values));
    out.pages.push({ rows: page.items.length, hasMore: page.pagination.hasMore, complete: page.pagination.complete, cursor: Boolean(page.pagination.nextCursor) });
    out.pipelines.push(s.client.pipelines.at(-1));
    out.matches.push(s.client.pipelines.at(-1)[0].$match);
    out.modes.add(page.mode);
    cursor = page.pagination.nextCursor;
    if (!cursor) return out;
  }
  throw new Error("the list never ended");
}
// complete: true exactly once, on the last page; every earlier page has more and a cursor.
function assertCompleteOnlyAtTheEnd(pages, label) {
  pages.forEach((p, i) => {
    const last = i === pages.length - 1;
    assert.deepEqual([p.complete, p.hasMore, p.cursor], last ? [true, false, false] : [false, true, true], `${label}: page ${i + 1} of ${pages.length}`);
  });
}

describe("Company-bound sorts: null, missing and mixed-type keys over several pages", () => {
  for (const c of CASES) for (const indexed of [true, false]) for (const dir of ["asc", "desc"]) {
    test(`${c.name} sort=${c.sort} ${dir} (${indexed ? "indexed" : "small mode"}): every row exactly once, in BSON order; complete only at the true end`, async () => {
      const { rows, mine } = mixedKeys(c);
      assert.ok(mine.length >= 60, `${mine.length} rows for the company`);
      for (const kind of [(r) => r[c.key] === null, (r) => !Object.hasOwn(r, c.key), (r) => typeof r[c.key] === "number", (r) => typeof r[c.key] === "string"]) assert.ok(mine.filter(kind).length >= 10, "every kind of key is present");
      const s = make(c.option, { docs: rows, indexes: c.indexes }, { indexed });
      try {
        const label = `${c.name} ${dir}`;
        const w = await walk(s, c.name, { sort: c.sort, dir, company: c.company, limit: "17", fields: c.key });
        assert.deepEqual([...w.modes], [indexed ? "indexed" : "small"]);
        assert.ok(w.pages.length >= 3, `${w.pages.length} pages`);
        assert.equal(new Set(w.ids).size, w.ids.length, `${label}: no row twice`);
        assert.deepEqual([...w.ids].sort(), mine.map(hex).sort(), `${label}: every row of the company, and only those`);
        assertCompleteOnlyAtTheEnd(w.pages, label);
        // In BSON order of the lead key: null and missing together, then numbers, then text (reversed going down).
        const keys = w.values.map((v) => v[c.key]);
        for (let i = 1; i < keys.length; i += 1) assert.ok((dir === "asc" ? 1 : -1) * cmpKey(keys[i - 1], keys[i]) <= 0, `${label}: row ${i} (${JSON.stringify(keys[i - 1])} then ${JSON.stringify(keys[i])})`);
        const kinds = keys.map(rank).filter((k, i, all) => i === 0 || all[i - 1] !== k);
        assert.deepEqual(kinds, dir === "asc" ? [0, 1, 2] : [2, 1, 0], `${label}: each kind of key is one run`);
        // The page boundaries fell inside every kind of key (so each kind was a cursor value at least once is not required,
        // but the null / missing run spans a boundary: more than one page of it).
        assert.ok(keys.filter((k) => rank(k) === 0).length > 17, "more than one page of null / missing keys");
      } finally { await s.close(); }
    });
  }

  test("a company whose keys are ALL null or missing, and one with none: complete in both directions", async () => {
    for (const c of CASES.slice(0, 3)) for (const dir of ["asc", "desc"]) {
      const rows = c.rows();
      const field = DATASETS[c.name].companyField;
      const mine = rows.filter((r) => r[field] === c.company);
      mine.forEach((r, i) => { if (i % 2) r[c.key] = null; else delete r[c.key]; });
      const s = make(c.option, { docs: rows, indexes: c.indexes }, { indexed: true });
      try {
        const w = await walk(s, c.name, { sort: c.sort, dir, company: c.company, limit: "17", fields: c.key });
        assert.deepEqual([...w.ids].sort(), mine.map(hex).sort(), `${c.name} ${dir}`);
        assert.equal(new Set(w.ids).size, w.ids.length);
        assertCompleteOnlyAtTheEnd(w.pages, `${c.name} ${dir}`);
        // Another company, untouched: exactly as before.
        const other = rows.find((r) => r[field] !== c.company)[field];
        const o = await walk(s, c.name, { sort: c.sort, dir, company: other, limit: "17", fields: c.key });
        assert.deepEqual([...o.ids].sort(), rows.filter((r) => r[field] === other).map(hex).sort(), `${c.name} ${dir} ${other}`);
        assertCompleteOnlyAtTheEnd(o.pages, `${c.name} ${dir} other company`);
      } finally { await s.close(); }
    }
  });
});

describe("A date sort read without a window (small mode): null, missing and non-date dates", () => {
  for (const dir of ["desc", "asc"]) {
    test(`receivingReport ${dir}: every row exactly once; complete only at the true end`, async () => {
      const rows = receivingReportRows(120);
      rows.forEach((r, i) => { if (i % 4 === 1) r.Posting_Date = null; else if (i % 4 === 2) delete r.Posting_Date; else if (i % 8 === 3) r.Posting_Date = "not a date"; });
      const s = make("receivingReport", { docs: rows, indexes: RR_INDEXES }, { indexed: false });
      try {
        const w = await walk(s, "receivingReport", { dir, limit: "17", fields: "No" });
        assert.deepEqual([...w.modes], ["small"]);
        assert.ok(w.pages.length >= 3);
        assert.equal(new Set(w.ids).size, w.ids.length, "no row twice");
        assert.deepEqual([...w.ids].sort(), rows.map(hex).sort(), "every row");
        assertCompleteOnlyAtTheEnd(w.pages, `receivingReport date ${dir}`);
      } finally { await s.close(); }
    });
  }
});

describe("Query shapes", () => {
  const leadBound = (match, key) => {
    const found = [];
    const visit = (node) => {
      if (Array.isArray(node)) { node.forEach(visit); return; }
      if (!node || typeof node !== "object" || node instanceof Date) return;
      for (const [k, v] of Object.entries(node)) { if (k === "$expr") continue; if (k === key) found.push(v); else visit(v); }
    };
    visit(match);
    return found;
  };
  const orOutsideExpr = (match) => {
    let seen = false;
    const visit = (node) => {
      if (Array.isArray(node)) { node.forEach(visit); return; }
      if (!node || typeof node !== "object" || node instanceof Date) return;
      for (const [k, v] of Object.entries(node)) { if (k === "$expr") continue; if (k === "$or" || k === "$nor") seen = true; visit(v); }
    };
    visit(match);
    return seen;
  };

  test("a company-bound sort, indexed: the first page has no bound; a later page has the company, ONE complement bound on the lead key and the $expr keyset; the index is walked in order ($match, $sort, $limit, $project; hinted)", async () => {
    for (const c of CASES) for (const dir of ["asc", "desc"]) {
      const rows = c.rows();
      const s = make(c.option, { docs: rows, indexes: c.indexes }, { indexed: true });
      try {
        const w = await walk(s, c.name, { sort: c.sort, dir, company: c.company, limit: "17", fields: c.key });
        const label = `${c.name} ${dir}`;
        assert.ok(w.pages.length >= 3, label);
        assert.deepEqual(leadBound(w.matches[0], c.key), [], `${label}: the first page has no bound on the key`);
        for (const [i, match] of w.matches.entries()) {
          assert.equal(orOutsideExpr(match), false, `${label}: page ${i + 1} has no $or outside the keyset expression`);
          assert.deepEqual(w.pipelines[i].map((stage) => Object.keys(stage)[0]), ["$match", "$sort", "$limit", "$project"], `${label}: the index order is used, nothing is sorted in memory`);
          if (i === 0) continue;
          const bounds = leadBound(match, c.key);
          assert.equal(bounds.length, 1, `${label}: one bound on the lead key`);
          assert.deepEqual(Object.keys(bounds[0]), ["$not"], label);
          assert.deepEqual(Object.keys(bounds[0].$not), [dir === "asc" ? "$lt" : "$gt"], `${label}: the complement of "before the cursor"`);
          assert.notEqual(bounds[0].$not[dir === "asc" ? "$lt" : "$gt"], null);
          assert.ok(JSON.stringify(match).includes("\"$expr\""), `${label}: the exact keyset is the $expr`);
        }
        const hinted = s.client.queries(DATASETS[c.name].collection).filter((q) => q.op === "aggregate");
        assert.ok(hinted.length >= w.pages.length && hinted.every((q) => typeof q.options?.hint === "string" && q.options.hint.length > 0), `${label}: every page is hinted`);
        assert.equal(s.client.calls.some((x) => /createIndex|dropIndex|insert|update|delete/i.test(x.op)), false);
      } finally { await s.close(); }
    }
  });

  test("a date-window read is exactly as before: the window, and the plain typed bound on the date on later pages", async () => {
    const CHECKS = [
      { name: "purchaseOrders", option: "purchaseOrders", rows: purchaseOrderRows(300), indexes: PO_INDEXES },
      { name: "salesOrders", option: "salesOrders", rows: salesOrderRows(300), indexes: SO_INDEXES },
      { name: "receivingReport", option: "receivingReport", rows: receivingReportRows(300), indexes: RR_INDEXES },
      { name: "inventory", option: "inventory", rows: inventoryRows(300), indexes: INVENTORY_INDEXES }
    ];
    for (const c of CHECKS) for (const dir of ["desc", "asc"]) {
      const s = make(c.option, { docs: c.rows, indexes: c.indexes }, { indexed: true });
      try {
        const date = DATASETS[c.name].dateField;
        const w = await walk(s, c.name, { dateFrom: "2026-01-01", dateTo: "2026-03-31", dir, limit: "30", fields: date });
        assert.ok(w.pages.length >= 2, c.name);
        for (const [i, match] of w.matches.entries()) {
          const bounds = leadBound(match, date);
          assert.deepEqual(Object.keys(bounds[0]), ["$gte", "$lt"], `${c.name} ${dir}: the window`);
          assert.equal(JSON.stringify(match).includes("$not"), false, `${c.name} ${dir}: no complement bound where the window fixes the type`);
          if (i === 0) { assert.equal(bounds.length, 1); continue; }
          assert.equal(bounds.length, 2, `${c.name} ${dir}: the window and the cursor bound`);
          assert.deepEqual(Object.keys(bounds[1]), [dir === "asc" ? "$gte" : "$lte"], `${c.name} ${dir}: the plain bound, as before`);
        }
        assert.equal(new Set(w.ids).size, w.ids.length);
      } finally { await s.close(); }
    }
  });

  test("afterInOrder: the default is unchanged (typed bound); openBound writes the complement; a null cursor value and the undated read are unchanged", () => {
    const keys = [["Company", 1], ["No", 1], ["_id", 1]], down = keys.map(([f]) => [f, -1]);
    const values = ["TESTCO1", "RR-00010", "a"];
    const bound = (match) => (match.$and ? match.$and[0] : {});
    assert.deepEqual(bound(afterInOrder(keys, values, 1)), { No: { $gte: "RR-00010" } });
    assert.deepEqual(bound(afterInOrder(down, values, 1)), { No: { $lte: "RR-00010" } });
    assert.deepEqual(bound(afterInOrder(keys, values, 1, { openBound: true })), { No: { $not: { $lt: "RR-00010" } } });
    assert.deepEqual(bound(afterInOrder(down, values, 1, { openBound: true })), { No: { $not: { $gt: "RR-00010" } } });
    assert.deepEqual(bound(afterInOrder(keys, values, 0, { openBound: true })), { Company: { $not: { $lt: "TESTCO1" } } }, "no pinned key: the first key is the lead");
    // After a null (or missing) lead value: going up, no bound; going down, only the other null / missing ones. As before.
    for (const options of [undefined, { openBound: true }]) {
      const up = afterInOrder(keys, ["TESTCO1", null, "a"], 1, options), dn = afterInOrder(down, ["TESTCO1", null, "a"], 1, options);
      assert.deepEqual(Object.keys(up), ["$expr"]);
      assert.deepEqual(dn.$and[0], { No: null });
    }
    // The undated read: no bound at all, whatever else is asked.
    for (const options of [{ typedBound: false }, { typedBound: false, openBound: true }]) assert.deepEqual(Object.keys(afterInOrder(down, values, 1, options)), ["$expr"]);
    assert.equal(afterInOrder(keys, null, 1, { openBound: true }), null, "no cursor: no keyset");
    // The $expr keyset itself is the same in every form.
    const expr = (m) => JSON.stringify(m.$and ? m.$and[1] : m);
    assert.equal(expr(afterInOrder(keys, values, 1, { openBound: true })), expr(afterInOrder(keys, values, 1)));
    assert.equal(expr(afterInOrder(keys, values, 1, { typedBound: false })), expr(afterInOrder(keys, values, 1)));
  });
});
