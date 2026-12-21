// OPTIONAL: Fabric Data "all records" (window=all) against a REAL local MongoDB: the keyset walk over a real index with mixed
// BSON types in the date field, at a size where a wrong plan shows (thousands of undated rows, thousands of rows on one date),
// and the query shapes and their measured cost (explain). The other fabric-all-records tests use an in-memory stand-in.
// Skipped unless both variables are set (the conventions of fabric-real-mongo.test.js); it never connects anywhere by default,
// and it refuses any host that isn't this machine. It drops and re-creates, in its database, ONLY the five collections it
// seeds (FactSales, FactIssuance, FactSalesOrders, FactDetailedCustLedgerEntry, FactReceivingReport), and drops them again
// afterwards (FABRIC_REAL_MONGO_TEST_KEEP=1 keeps them):
//   FABRIC_REAL_MONGO_TEST_URI        a login with ONLY read@<db>, e.g. mongodb://fabric_reader:…@127.0.0.1:27037/?authSource=admin
//   FABRIC_REAL_MONGO_TEST_ADMIN_URI  an admin login on the same server (seeds data, creates the indexes, explains)
//   FABRIC_REAL_MONGO_TEST_DB         the database the reader may read (default FabricTest)
// A database test: start it only under the machine-wide test lock, never together with another database test.
// Synthetic data only: invented companies, order numbers, customers and amounts.
//
// What is seeded:
//   sales (FactSales, the 4-key date index) and issuance (FactIssuance, the PARTIAL date index with the full row rule), SCALED:
//     the fixture's 46 mixed rows + 3,000 dated rows over 700 days + 5,200 rows on ONE date (in the middle of those days) +
//     4,200 undated rows (null, missing, text, a number) + 300 placeholder dates (issuance) + 40 rows of a rare company;
//     issuance also gets 1,500 rows that carry nothing (outside the row rule, so outside the partial index);
//   salesOrders and customerLedger: the fixture's mixed rows plus a few thousand ordinary ones, as before;
//   receivingReport: the fixture's rows plus six rows with an ARRAY in the date field (their own collection: an array makes
//     the index multikey, which must not touch the plans measured on the others).
// What is measured: for the first page, a DEEP page inside the one-date run, the first and a DEEP page of the undated phase and
// the last page, in both directions, each page query is explained and one line is printed:
//   FABRIC_ALL_EXPLAIN {"dataset":…,"dir":…,"what":…,"phase":…,"stages":…,"index":…,"keysExamined":…,"docsExamined":…,
//                       "nReturned":…,"ms":…,"wallMs":…,"scannedBeforeCursor":…,"bound":…}
// (ms: the server's execution time of that one query in the explain; wallMs: the whole request through the reader login).
// Asserted for every one of them: the dataset's own date index (IXSCAN), no COLLSCAN, no blocking SORT, and keys and documents
// examined within an HONEST bound: the rows the query has to pass before its first result (below) + one page + a small slack.
//   dated / placeholder phase: the rows that share the cursor's date and come before it (the date bound can't skip them);
//   undated phase: every undated row before the cursor (its keyset has no index bound: KNOWN, DOCUMENTED LIMITATION, see the
//     deep-page line for the measured cost; undated rows in production are few). Never the dated rows again.
// A regression to a whole-index or collection scan is thousands of keys over these bounds.
// EXCEPT Issuance, a KNOWN LIMITATION: "Issuance pages walk the partial index without date bounds" (see UNBOUNDED_WALK below).
// Its bound is the number of keys in its partial index; its tight bound is still printed (tightBound, withinTightBound), and a
// WINDOWED Issuance read (existing behaviour, no window=all) is explained and printed to show whether that predates this change.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { MongoClient, ObjectId } = require("mongodb");
const { createFabricData } = require("../src/fabric");
const { DATASETS } = require("../src/fabric/datasets");
const fake = require("./support/fabric-fake");
const { SETS, rowsFor, expectedOrder, phaseOf, phasesOf, hasPlaceholder } = require("./support/fabric-all-records-fixture");

const READER_URI = process.env.FABRIC_REAL_MONGO_TEST_URI;
const ADMIN_URI = process.env.FABRIC_REAL_MONGO_TEST_ADMIN_URI;
const DB = process.env.FABRIC_REAL_MONGO_TEST_DB || "FabricTest";
const loopbackOnly = (uri) => {
  const m = /^mongodb:\/\/(?:[^@/]*@)?([^/?#]+)/.exec(String(uri || ""));
  return Boolean(m) && m[1].split(",").every((h) => /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(h.trim()));
};
const SKIP = !READER_URI || !ADMIN_URI ? "set FABRIC_REAL_MONGO_TEST_URI and FABRIC_REAL_MONGO_TEST_ADMIN_URI to run against a local MongoDB"
  : !loopbackOnly(READER_URI) || !loopbackOnly(ADMIN_URI) ? "FABRIC_REAL_MONGO_TEST_* must point at 127.0.0.1 / localhost only" : false;

const OPTS = { advanced: true, allRecords: true };
const SCALED = ["sales", "issuance"];
const PLAIN = ["salesOrders", "customerLedger"];
const NAMES = [...SCALED, ...PLAIN];
const ARRAY_SET = "receivingReport";
const A = { datasets: new Set([...NAMES, ARRAY_SET]), sensitive: false, via: "session", actorId: "user-a" };
const hex = (doc) => doc._id.toHexString();
const blankDate = () => new Date("0001-01-01T00:00:00Z");
const DAY = 86400000;
const RUN_DATE = () => new Date(Date.UTC(2024, 0, 1) + 350 * DAY); // the one date of the equal-date run, mid-way through the dated rows
const SIZES = Object.freeze({ dated: 3000, days: 700, run: 5200, undated: 4200, placeholder: 300, rare: 40, empty: 1500 });
const RARE = "ZZ-RARE", COMPANIES = ["TESTCO1", "TESTCO2", "TESTCO3"];
const SLACK = 100; // index seeks, the page's look-ahead row and rounding; never thousands
const log = (line) => console.log(`FABRIC_ALL_EXPLAIN ${JSON.stringify(line)}`);
const ODD_COMPANY = "ZZ-ODD";
const ODD_DATES = () => [NaN, new Date("2026-03-10T00:00:00Z"), Infinity, null, -Infinity, undefined, NaN, 0, "2026-03-10", -1, new Date("2025-11-01T00:00:00Z"), Infinity, new Date("0001-01-01T00:00:00Z"), NaN, 20260310, null];

// ---- Seeds ----
// salesOrders / customerLedger: the fixture's mixed rows plus a few thousand ordinary ones (some blank dates, some undated).
function plainSeed(name) {
  const mixed = rowsFor(name);
  const bulk = name === "salesOrders" ? fake.salesOrderRows(6000, { days: 900 }) : fake.ledgerRows(3000, { days: 900 });
  const f = DATASETS[name].dateField;
  bulk.forEach((doc, i) => { if (i % 50 === 7) doc[f] = blankDate(); else if (i % 75 === 11) doc[f] = null; else if (i % 300 === 13) delete doc[f]; });
  const servedBulk = name === "customerLedger" ? bulk.filter((doc) => doc.Posting_Group !== "EMPLOYEE") : bulk;
  // Sales orders only: one small company whose date field holds numbers that are not finite next to ordinary values, so a list
  // of that company alone can be walked a row at a time across NaN and ±Infinity on a real server.
  const odd = name === "salesOrders" ? ODD_DATES().map((value, i) => {
    const doc = SETS[name].make();
    doc[DATASETS[name].companyField] = ODD_COMPANY; doc.so_order_id = `ODD-${i % 3}`; doc[SETS[name].tag] = `SYN-ODD-${i}`;
    if (value === undefined) delete doc[f]; else doc[f] = value;
    return doc;
  }) : [];
  return { all: [...mixed.all, ...bulk, ...odd], served: [...mixed.served, ...servedBulk, ...odd] };
}
// sales / issuance, scaled (see the header). Every row carries a company and a tag, so it is inside the issuance row rule.
function scaledSeed(name) {
  const ds = DATASETS[name], set = SETS[name], f = ds.dateField, mixed = rowsFor(name);
  const others = ds.sorts[ds.defaultSort].keys.map(([k]) => k).filter((k) => k !== f && k !== "_id" && k !== ds.companyField);
  let n = 0;
  const make = (date, company) => {
    n += 1;
    const doc = set.make();
    doc[ds.companyField] = company;
    for (const k of others) doc[k] = ds.types[k] === "number" ? 1000 + (n % 97) : `BULK-${String(n % 97).padStart(3, "0")}`;
    doc[set.tag] = `SYN-BULK-${String(n).padStart(6, "0")}`;
    if (date === undefined) delete doc[f]; else doc[f] = date;
    return doc;
  };
  const bulk = [];
  for (let i = 0; i < SIZES.dated; i += 1) bulk.push(make(new Date(Date.UTC(2024, 0, 1) + (i % SIZES.days) * DAY), COMPANIES[i % 3]));
  for (let i = 0; i < SIZES.run; i += 1) bulk.push(make(RUN_DATE(), COMPANIES[i % 3]));
  for (let i = 0; i < SIZES.undated; i += 1) bulk.push(make(i % 10 < 7 ? null : i % 10 < 9 ? undefined : i % 20 === 9 ? "2026-01-01" : 20260101, COMPANIES[i % 3]));
  if (hasPlaceholder(name)) for (let i = 0; i < SIZES.placeholder; i += 1) bulk.push(make(i % 2 ? blankDate() : new Date("1899-12-31T00:00:00Z"), COMPANIES[i % 3]));
  for (let i = 0; i < SIZES.rare; i += 1) bulk.push(make(i % 4 === 0 ? RUN_DATE() : i % 4 === 1 ? null : new Date(Date.UTC(2024, 0, 1) + i * 17 * DAY), RARE));
  const empty = name === "issuance" ? fake.issuanceEmptyRows(SIZES.empty) : [];
  // Interleaved, so nothing can rely on where a row sits in the collection.
  const all = [...mixed.all];
  bulk.forEach((doc, i) => { all.push(doc); if (empty[i]) all.push(empty[i]); });
  return { all, served: [...mixed.served, ...bulk] };
}
// The receiving report's fixture plus six rows with an array in the date field.
const ARRAY_VALUES = () => [[new Date("2020-01-01T00:00:00Z"), new Date("1800-01-01T00:00:00Z")], [new Date("2026-03-10T00:00:00Z")], [new Date("1800-01-01T00:00:00Z")], ["a"], [], [null]];
function arraySeed() {
  const base = rowsFor(ARRAY_SET), f = DATASETS[ARRAY_SET].dateField;
  const extra = ARRAY_VALUES().map((value, i) => { const doc = { ...base.served[i], _id: new ObjectId() }; doc[f] = value; return doc; });
  return { all: [...base.all, ...extra], served: [...base.served, ...extra], extra };
}

// ---- Explain helpers ----
function planOf(explain) {
  const stages = [], indexes = new Set();
  let keys = 0, docs = 0, returned = null, ms = 0;
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object" || node._bsontype || node instanceof Date) return;
    if (typeof node.stage === "string") stages.push(node.stage);
    if (typeof node.indexName === "string") indexes.add(node.indexName);
    if (typeof node.totalKeysExamined === "number") { keys = Math.max(keys, node.totalKeysExamined); if (typeof node.nReturned === "number") returned = Math.max(returned ?? 0, node.nReturned); }
    if (typeof node.totalDocsExamined === "number") docs = Math.max(docs, node.totalDocsExamined);
    if (typeof node.executionTimeMillis === "number") ms = Math.max(ms, node.executionTimeMillis);
    for (const [k, value] of Object.entries(node)) if (k !== "rejectedPlans") walk(value);
  };
  walk(explain);
  // The plan's stage names as the planner states them (IXSCAN, FETCH, COLLSCAN, SORT, …), once each.
  return { stages: [...new Set(stages.filter((s) => s === s.toUpperCase()))], indexes: [...indexes], keys, docs, returned, ms };
}
const sameDate = (a, b) => a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
// The rows a page query of `phase` has to pass before its first result, for the page that starts at `offset` of `expected`:
// nothing when the page (or the phase) starts fresh; in the undated phase every undated row before the position; in a dated
// phase the rows of the cursor's own date that come before it.
function scannedBefore(name, expected, offset, phase) {
  if (offset === 0) return 0;
  const f = DATASETS[name].dateField, prev = expected[offset - 1];
  if (phaseOf(name, prev) !== phase) return 0;
  let count = 0;
  for (let i = offset - 1; i >= 0 && phaseOf(name, expected[i]) === phase && (phase === "undated" || sameDate(expected[i][f], prev[f])); i -= 1) count += 1;
  return count;
}

describe("Fabric Data all records on a real MongoDB", { skip: SKIP }, () => {
  let admin, adb, fabric, calls, sets;
  const config = () => Object.defineProperty({ enabled: true, dbName: DB, queryTimeMs: 8000, poolSize: 3, maxWindowRows: 50000, unindexedScanMax: 0, invoiceViews: false, readerObjectIds: [], costReaderObjectIds: [], apiAdminObjectIds: [], apiRatePerMinute: 60 }, "uri", { value: READER_URI });
  // Every page of a list. → [{ page, calls (the database calls of that request), ms (the whole request) }]
  async function walk(name, params) {
    const pages = [];
    let cursor;
    for (let guard = 0; guard < 5000; guard += 1) {
      const sent = calls.length, started = process.hrtime.bigint();
      const page = await fabric.service.listRecords(name, { ...params, ...(cursor ? { cursor } : {}) }, A, OPTS);
      pages.push({ page, calls: calls.slice(sent), ms: Number(process.hrtime.bigint() - started) / 1e6 });
      cursor = page.pagination.nextCursor;
      if (!cursor) return pages;
    }
    throw new Error("the list never ended");
  }
  const pageQueries = (entry) => entry.calls.filter((c) => c.kind === "aggregate" && c.pipeline.some((st) => st.$sort));
  const explainOf = async (name, pipeline, hint) => planOf(await adb.collection(DATASETS[name].collection).aggregate(pipeline, hint ? { hint } : {}).explain("executionStats"));
  // The shape every page query must have: the dataset's own date index, walked in order.
  function assertIndexWalk(name, plan, what) {
    const index = DATASETS[name].indexes[DATASETS[name].defaultSort].name;
    assert.deepEqual(plan.indexes, [index], `${what}: only the dataset's date index (${JSON.stringify(plan)})`);
    assert.ok(plan.stages.includes("IXSCAN"), `${what}: an index scan (${plan.stages})`);
    assert.ok(!plan.stages.includes("COLLSCAN"), `${what}: never a collection scan (${plan.stages})`);
    assert.ok(!plan.stages.includes("SORT"), `${what}: the index gives the order, no blocking sort (${plan.stages})`);
  }
  // Rows that are in the date index but not served (the ledger's employee rows): a page passes over some of them. Issuance's
  // excluded rows are NOT in its partial index.
  const passedOver = (name) => (DATASETS[name].indexes[DATASETS[name].defaultSort].partialFilterExpression ? 0 : sets[name].all.length - sets[name].served.length);

  before(async () => {
    admin = new MongoClient(ADMIN_URI, { directConnection: true });
    await admin.connect();
    adb = admin.db(DB);
    sets = {};
    for (const name of [...NAMES, ARRAY_SET]) {
      const ds = DATASETS[name], index = ds.indexes[ds.defaultSort];
      sets[name] = name === ARRAY_SET ? arraySeed() : SCALED.includes(name) ? scaledSeed(name) : plainSeed(name);
      await adb.collection(ds.collection).drop().catch(() => {});
      await adb.collection(ds.collection).insertMany(sets[name].all, { ordered: false });
      // The dataset's own date index, exactly as registered (issuance: its partial index). Created here by the ADMIN login of
      // this local test database only; the application itself never creates an index.
      await adb.collection(ds.collection).createIndex(index.keys, { name: index.name, ...(index.partialFilterExpression ? { partialFilterExpression: index.partialFilterExpression } : {}) });
    }
    calls = [];
    fabric = createFabricData({ config: config(), logger: { warn() {}, error() {} } });
    const aggregate = fabric.repository.aggregate.bind(fabric.repository);
    fabric.repository.aggregate = (pipeline, options) => { calls.push({ kind: "aggregate", pipeline, hint: options.hint, collection: options.collection }); return aggregate(pipeline, options); };
    const count = fabric.repository.countDocuments.bind(fabric.repository);
    fabric.repository.countDocuments = (filter, options) => { calls.push({ kind: "count", filter, hint: options.hint, limit: options.limit, collection: options.collection }); return count(filter, options); };
  });
  after(async () => {
    await fabric?.close();
    if (adb && !process.env.FABRIC_REAL_MONGO_TEST_KEEP) for (const name of [...NAMES, ARRAY_SET]) await adb.collection(DATASETS[name].collection).drop().catch(() => {});
    await admin?.close();
  });

  test("the seed is what the header says: at least 4,000 undated rows and a run of at least 5,000 rows on one date, in sales and in issuance", () => {
    for (const name of SCALED) {
      const f = DATASETS[name].dateField, served = sets[name].served;
      const undated = served.filter((doc) => phaseOf(name, doc) === "undated").length, run = served.filter((doc) => sameDate(doc[f], RUN_DATE())).length;
      assert.ok(undated >= 4000, `${name}: ${undated} undated rows`);
      assert.ok(run >= 5000, `${name}: ${run} rows on one date`);
      log({ dataset: name, what: "seed", collectionRows: sets[name].all.length, servedRows: served.length, undatedRows: undated, equalDateRun: run, rareCompanyRows: served.filter((doc) => doc[DATASETS[name].companyField] === RARE).length });
    }
  });

  for (const name of NAMES) {
    for (const dir of ["desc", "asc"]) {
      // The scaled sets are walked whole at the request maximum; the smaller ones also at an odd page size.
      for (const limit of SCALED.includes(name) ? [200] : [200, 37]) {
        test(`${name} ${dir}, ${limit} a page: every served row once, in phase order, over the real index`, async () => {
          const expected = expectedOrder(name, sets[name].served, dir);
          const pages = await walk(name, { window: "all", dir, limit: String(limit), fields: DATASETS[name].dateField });
          const ids = pages.flatMap((p) => p.page.items.map((i) => i.id));
          assert.equal(ids.length, expected.length);
          assert.equal(new Set(ids).size, ids.length, "no row twice");
          assert.deepEqual(ids, expected.map(hex), "the order of the index walk, phase by phase");
          const order = phasesOf(name);
          for (const { page, calls: sent } of pages) {
            assert.equal(page.mode, "indexed");
            assert.ok(sent.filter((c) => c.kind === "aggregate" && c.pipeline.some((st) => st.$sort)).length <= order.length, "at most one page query per phase");
            assert.ok(order.includes(page.pagination.phase));
          }
          assert.equal(pages.at(-1).page.pagination.complete, true);
          assert.ok(pages.slice(0, -1).every((p) => p.page.pagination.complete === false && p.page.items.length === limit));
        });
      }
    }
  }

  // KNOWN LIMITATION (measured on a real server, MongoDB 8.0.12): Issuance pages walk the partial index WITHOUT date bounds.
  // Its base filter is the 23-field row rule ({ $or: [{ field: { $type: [...] } } × 23] }, datasets.js ISSUANCE_ROW_RULE), which
  // is also the index's partialFilterExpression. The plan is still the hinted partial index in order (IXSCAN, FETCH, no
  // COLLSCAN, no blocking SORT), but the planner puts no bounds on the date key: every page query reads the index from one end
  // up to its page, so its honest bound is the number of keys in the partial index (the served rows), not the page.
  // The match is assembled the same way for a read with explicit dates (repository.js scoped(): unchanged since 3f8c0a4), so
  // this is expected to predate "all records": the WINDOWED explain below prints what an existing-behaviour read does.
  const UNBOUNDED_WALK = new Set(["issuance"]);
  const indexKeysOf = (name) => sets[name].served.length + passedOver(name);
  for (const name of NAMES) {
    for (const dir of ["desc", "asc"]) {
      test(`explain ${name} ${dir}: first, deep and edge pages walk the date index in order (IXSCAN, no COLLSCAN, no blocking SORT) within the honest bound${UNBOUNDED_WALK.has(name) ? " — KNOWN LIMITATION: Issuance pages walk the partial index without date bounds (bound: the keys in the partial index)" : ""}; measured numbers are printed`, async () => {
        const ds = DATASETS[name], limit = 200, f = ds.dateField, order = phasesOf(name);
        const expected = expectedOrder(name, sets[name].served, dir);
        const pages = await walk(name, { window: "all", dir, limit: String(limit) });
        assert.equal(pages.length, Math.max(1, Math.ceil(expected.length / limit)), "the pages line up with the expected order");
        assert.deepEqual(pages.flatMap((p) => p.page.items.map((i) => i.id)), expected.map(hex));
        const firstOf = (phase) => expected.findIndex((doc) => phaseOf(name, doc) === phase);
        const lastPage = pages.length - 1, firstUndated = firstOf("undated");
        // What to look at: the first page, the page after it, the pages around each phase edge, the last page (the DEEPEST
        // position in the undated phase) and, in the scaled sets, the page that starts deepest inside the one-date run.
        const chosen = new Map([[0, "first page"], [1, "second page"], [lastPage, "last page (deepest undated position)"]]);
        for (const phase of order.slice(1)) {
          const at = firstOf(phase);
          if (at > 0) { const p = Math.min(lastPage, Math.floor(at / limit)); if (!chosen.has(p)) chosen.set(p, `page where the ${phase} phase begins`); if (p + 1 <= lastPage && !chosen.has(p + 1)) chosen.set(p + 1, `first page wholly after the start of the ${phase} phase`); }
        }
        let runBefore = null;
        if (SCALED.includes(name)) {
          const runEnd = expected.findLastIndex((doc) => sameDate(doc[f], RUN_DATE()));
          const p = Math.floor(runEnd / limit);
          chosen.set(p, "DEEP page inside the one-date run");
          runBefore = scannedBefore(name, expected, p * limit, "dated");
          assert.ok(runBefore >= 4500, `the deep page really is deep in the run (${runBefore} rows of that date before it)`);
          assert.ok(scannedBefore(name, expected, lastPage * limit, "undated") >= 3500, "the last page really is deep in the undated phase");
        }
        for (const [p, what] of [...chosen].sort((a, b) => a[0] - b[0])) {
          if (p < 0 || p > lastPage) continue;
          const offset = p * limit, queries = pageQueries(pages[p]);
          const startPhase = offset === 0 ? 0 : order.indexOf(phaseOf(name, expected[offset - 1]));
          assert.ok(queries.length >= 1 && startPhase + queries.length <= order.length, `${name} page ${p}: one query per phase from the cursor's phase on`);
          for (const [j, call] of queries.entries()) {
            const phase = order[startPhase + j];
            const plan = await explainOf(name, call.pipeline, call.hint);
            const before_ = j === 0 ? scannedBefore(name, expected, offset, phase) : 0;
            // tightBound: what a date-bounded walk needs (asserted for every dataset but Issuance, and printed for all).
            // Issuance (KNOWN LIMITATION above): the keys in its partial index; never more than the index holds.
            const tightBound = before_ + limit + 1 + SLACK + passedOver(name), unbounded = UNBOUNDED_WALK.has(name);
            const bound = unbounded ? indexKeysOf(name) + SLACK : tightBound;
            log({ dataset: name, dir, what, page: p + 1, pages: pages.length, phase, stages: plan.stages.join(">"), index: plan.indexes.join(","), keysExamined: plan.keys, docsExamined: plan.docs, nReturned: plan.returned, ms: plan.ms, wallMs: Math.round(pages[p].ms * 10) / 10, scannedBeforeCursor: before_, bound, limit, servedRows: expected.length, undatedRows: expected.length - (firstUndated < 0 ? expected.length : firstUndated),
              ...(unbounded ? { knownLimitation: "Issuance pages walk the partial index without date bounds", tightBound, withinTightBound: plan.keys <= tightBound, indexKeys: indexKeysOf(name) } : {}) });
            assert.equal(call.hint, ds.indexes[ds.defaultSort].name, "the application hints the date index");
            assertIndexWalk(name, plan, `${name} ${dir} page ${p + 1} (${phase})`);
            assert.ok(plan.keys <= bound, `${name} ${dir} page ${p + 1} (${phase}, ${what}): ${plan.keys} keys examined, bound ${bound}`);
            assert.ok(plan.docs <= bound, `${name} ${dir} page ${p + 1} (${phase}, ${what}): ${plan.docs} documents examined, bound ${bound}`);
            if (unbounded) assert.ok(plan.docs <= plan.keys, `${name} ${dir} page ${p + 1} (${phase}, ${what}): ${plan.docs} documents for ${plan.keys} keys (never a document that is not in the index)`);
          }
        }
      });
    }
  }

  test("issuance, the undated phase: the HINTED query the application sends uses the partial index; the same query WITHOUT the hint (never sent by the application) is recorded for contrast", async () => {
    const name = "issuance", ds = DATASETS[name], limit = 200, index = ds.indexes[ds.defaultSort].name;
    const rule = JSON.stringify(ds.baseFilter);
    const expected = expectedOrder(name, sets[name].served, "desc");
    const pages = await walk(name, { window: "all", limit: String(limit) });
    const firstUndated = expected.findIndex((doc) => phaseOf(name, doc) === "undated");
    // The first query of the undated phase (no cursor in it yet) and the deepest one (the last page).
    const edge = pages[Math.floor(firstUndated / limit)], deep = pages.at(-1);
    const cases = [["first undated query (no position yet)", pageQueries(edge).at(-1), 0], ["deepest undated query (last page)", pageQueries(deep)[0], scannedBefore(name, expected, (pages.length - 1) * limit, "undated")]];
    for (const [what, call, before_] of cases) {
      assert.ok(JSON.stringify(call.pipeline[0].$match).includes(rule), "the query carries the full row rule (what makes the partial index usable)");
      assert.ok(JSON.stringify(call.pipeline[0].$match).includes("$not"), "it is the undated range");
      assert.equal(call.hint, index);
      const hinted = await explainOf(name, call.pipeline, call.hint);
      assertIndexWalk(name, hinted, `issuance ${what}, hinted`);
      // KNOWN LIMITATION (see UNBOUNDED_WALK): Issuance pages walk the partial index without date bounds, so the undated
      // query passes every dated key first. Honest bound: the keys in the partial index. The tight bound is printed.
      const tightBound = before_ + limit + 1 + SLACK, indexKeys = indexKeysOf(name);
      log({ dataset: name, dir: "desc", what: `${what}, HINTED (as the application sends it)`, phase: "undated", stages: hinted.stages.join(">"), index: hinted.indexes.join(","), keysExamined: hinted.keys, docsExamined: hinted.docs, nReturned: hinted.returned, ms: hinted.ms, scannedBeforeCursor: before_, knownLimitation: "Issuance pages walk the partial index without date bounds", tightBound, withinTightBound: hinted.keys <= tightBound, bound: indexKeys + SLACK, indexKeys });
      assert.ok(hinted.keys <= indexKeys + SLACK, `${what}: ${hinted.keys} keys examined with the hint, the partial index holds ${indexKeys}`);
      assert.ok(hinted.docs <= hinted.keys, `${what}: ${hinted.docs} documents for ${hinted.keys} keys`);
      // RECORDED, NOT ASSERTED: what the planner does on its own with this data. (In production an unhinted undated query was
      // seen to scan the collection; the planner's choice depends on the data, so nothing here depends on it.)
      const unhinted = await explainOf(name, call.pipeline, null);
      log({ dataset: name, dir: "desc", what: `${what}, UNHINTED (never sent by the application; recorded only)`, phase: "undated", stages: unhinted.stages.join(">"), index: unhinted.indexes.join(","), collectionScan: unhinted.stages.includes("COLLSCAN"), keysExamined: unhinted.keys, docsExamined: unhinted.docs, nReturned: unhinted.returned, ms: unhinted.ms });
    }
    // Every query of the walk carried the rule, and the rows it leaves out never appeared.
    assert.equal(pages.flatMap((p) => p.page.items).length, sets[name].served.length);
    for (const entry of pages) for (const call of entry.calls) assert.ok(JSON.stringify(call.kind === "count" ? call.filter : call.pipeline[0].$match).includes(rule));
  });

  test("issuance WINDOWED read (existing behaviour: explicit dates, no window=all, the same hint): its plan is printed so the run shows whether the walk without date bounds predates \"all records\" — KNOWN LIMITATION, plan shape asserted only", async () => {
    // The read every Issuance page made before "all records" existed: dateFrom/dateTo, the same match assembly (the row rule
    // AND the window AND the keyset) and the same hinted partial index. Only the plan's shape is asserted; the numbers are
    // printed: boundedByDate false here means the unbounded walk is EXISTING behaviour, not something window=all introduced.
    // A customer ledger read of the same kind (a base filter that is one plain predicate) is printed next to it for contrast.
    const day = (date) => date.toISOString().slice(0, 10), limit = 200;
    const reads = [["issuance", new Date(RUN_DATE().getTime() - 10 * DAY), new Date(RUN_DATE().getTime() + 10 * DAY), true], ["customerLedger", new Date(Date.UTC(2026, 1, 1)), new Date(Date.UTC(2026, 1, 20)), false]];
    for (const [name, from, to, asserted] of reads) {
      const ds = DATASETS[name], f = ds.dateField, index = ds.indexes[ds.defaultSort].name;
      const inWindow = sets[name].served.filter((doc) => doc[f] instanceof Date && doc[f] >= from && doc[f] < new Date(to.getTime() + DAY));
      const newerThanWindow = sets[name].served.filter((doc) => doc[f] instanceof Date && doc[f] >= new Date(to.getTime() + DAY)).length;
      try {
        let cursor;
        for (let p = 0; p < 2; p += 1) {
          const sent = calls.length, started = process.hrtime.bigint();
          // No allRecords option and no window=all: exactly the session read of production 3f8c0a4.
          const page = await fabric.service.listRecords(name, { dateFrom: day(from), dateTo: day(to), limit: String(limit), fields: f, ...(cursor ? { cursor } : {}) }, A, { advanced: true });
          const wallMs = Math.round(Number(process.hrtime.bigint() - started) / 1e5) / 10;
          const queries = calls.slice(sent).filter((c) => c.kind === "aggregate" && c.pipeline.some((st) => st.$sort));
          assert.equal(queries.length, 1, `${name}: one page query`);
          const call = queries[0], plan = await explainOf(name, call.pipeline, call.hint);
          const tightBound = (p === 0 ? 0 : limit) + limit + 1 + SLACK + passedOver(name);
          log({ dataset: name, what: `WINDOWED read (existing behaviour)${asserted ? "" : ", for contrast"}`, dir: "desc", page: p + 1, window: [day(from), day(to)], stages: plan.stages.join(">"), index: plan.indexes.join(","), keysExamined: plan.keys, docsExamined: plan.docs, nReturned: plan.returned, ms: plan.ms, wallMs,
            rowsInWindow: inWindow.length, rowsNewerThanWindow: newerThanWindow, indexKeys: indexKeysOf(name), tightBound, boundedByDate: plan.keys <= tightBound, carriesRowRule: ds.baseFilter ? JSON.stringify(call.pipeline[0].$match).includes(JSON.stringify(ds.baseFilter)) : null });
          if (asserted) {
            assert.equal(page.window.all, undefined, "not an all-records read"); assert.equal(call.hint, index, "the application hints the date index");
            assertIndexWalk(name, plan, `${name} windowed page ${p + 1}`);
            assert.ok(plan.keys <= indexKeysOf(name) + SLACK && plan.docs <= plan.keys, `${name} windowed page ${p + 1}: ${plan.keys} keys, ${plan.docs} documents, the index holds ${indexKeysOf(name)}`);
          }
          cursor = page.pagination.nextCursor;
          if (!cursor) break;
        }
      } catch (error) {
        if (asserted) throw error;
        // The contrast read is recorded only: a refusal or a failure of it is printed, never a failure of this test.
        log({ dataset: name, what: "WINDOWED read (existing behaviour), for contrast", notRecorded: `${error?.status ?? ""} ${error?.code ?? error?.message ?? error}`.trim() });
      }
    }
  });

  test("NaN, Infinity and -Infinity in the date field: undated rows, served once in MongoDB's own order, and a page that ends on one continues (a row at a time, both directions)", async () => {
    // The real comparison semantics, which the in-memory stand-in only imitates: { $gte: <date> } never matches a number, NaN is
    // below every other number and equal to itself in the index and in the keyset's $expr, and the position of a page ending on
    // NaN or ±Infinity is carried exactly (service.js allRecordsPosition).
    const name = "salesOrders", ds = DATASETS[name], f = ds.dateField;
    const rows = sets[name].served.filter((doc) => doc[ds.companyField] === ODD_COMPANY);
    assert.equal(rows.length, ODD_DATES().length);
    for (const dir of ["desc", "asc"]) {
      const expected = expectedOrder(name, rows, dir).map(hex);
      for (const limit of [1, 2, 5, 200]) {
        const pages = await walk(name, { window: "all", company: ODD_COMPANY, dir, limit: String(limit), fields: f });
        const ids = pages.flatMap((p) => p.page.items.map((i) => i.id));
        console.log(`FABRIC_ALL_NAN ${JSON.stringify({ dataset: name, dir, limit, pages: pages.length, rows: ids.length, expectedRows: expected.length, missing: expected.filter((id) => !ids.includes(id)).length, repeated: ids.length - new Set(ids).size, inOrder: JSON.stringify(ids) === JSON.stringify(expected), cursorTooLong: pages.some((p) => p.page.pagination.cursorTooLong === true), complete: pages.at(-1).page.pagination.complete })}`);
        assert.deepEqual(ids, expected, `${dir}, ${limit} a page: no row skipped, repeated or out of order`);
        assert.ok(pages.every((p) => p.page.pagination.cursorTooLong !== true));
        assert.equal(pages.at(-1).page.pagination.complete, true);
      }
    }
  });

  test("a company and no dates (window=all&company=): exactly that company's rows in phase order, from the date index; the cost of a common and of a rare company is printed", async () => {
    for (const name of SCALED) {
      const ds = DATASETS[name], limit = 200, indexKeys = sets[name].served.length + passedOver(name);
      for (const company of [COMPANIES[0], RARE]) {
        const expected = expectedOrder(name, sets[name].served.filter((doc) => doc[ds.companyField] === company), "desc");
        const pages = await walk(name, { window: "all", company, limit: String(limit), fields: ds.dateField });
        assert.deepEqual(pages.flatMap((p) => p.page.items.map((i) => i.id)), expected.map(hex), `${name} ${company}`);
        assert.equal(pages.at(-1).page.pagination.complete, true);
        for (const p of [...new Set([0, pages.length - 1])]) {
          for (const call of pageQueries(pages[p])) {
            const plan = await explainOf(name, call.pipeline, call.hint);
            log({ dataset: name, dir: "desc", what: `company only (${company === RARE ? "a RARE company" : "a common company"}), page ${p + 1} of ${pages.length}`, stages: plan.stages.join(">"), index: plan.indexes.join(","), keysExamined: plan.keys, docsExamined: plan.docs, nReturned: plan.returned, ms: plan.ms, wallMs: Math.round(pages[p].ms * 10) / 10, companyRows: expected.length, indexKeys });
            assertIndexWalk(name, plan, `${name} company ${company} page ${p + 1}`);
            // Honest bound: with no dates a company's rows are spread over the whole date index, so a page may pass over all
            // of it (never the collection, never more than the index holds); the documents read stay within the index too.
            assert.ok(plan.keys <= indexKeys + SLACK, `${plan.keys} keys examined, the index holds ${indexKeys}`);
            assert.ok(plan.docs <= indexKeys + SLACK, `${plan.docs} documents examined`);
          }
        }
      }
    }
  });

  test("explain: the bounded counts (/count and the search safeguard) are hinted with the same index, never scan the collection and stop at their limit", async () => {
    for (const name of NAMES) {
      const ds = DATASETS[name], coll = adb.collection(ds.collection), index = ds.indexes[ds.defaultSort].name;
      const company = name === "salesOrders" ? "testco1" : "TESTCO1";
      const sent = calls.length;
      const whole = await fabric.service.countRecords(name, { window: "all" }, A);
      const ofCompany = await fabric.service.countRecords(name, { window: "all", company }, A);
      assert.ok(["exact", "estimate", "unavailable"].includes(whole.kind));
      assert.equal(ofCompany.kind, "exact");
      assert.equal(ofCompany.total, sets[name].served.filter((doc) => doc[ds.companyField] === company).length, `${name}: the company's served rows`);
      if (name === "issuance") assert.deepEqual([whole.kind, whole.total], ["exact", sets[name].served.length], "issuance: the rows of its partial index, the empty rows not counted");
      const counts = calls.slice(sent).filter((c) => c.kind === "count");
      assert.ok(counts.length >= 1);
      for (const call of counts) {
        assert.ok(Number.isInteger(call.limit) && call.limit >= 1, "never an unbounded count");
        assert.equal(call.hint, index, "hinted with the date index");
        const plan = planOf(await coll.aggregate([{ $match: call.filter }, { $limit: call.limit }, { $group: { _id: 1, n: { $sum: 1 } } }], { hint: call.hint }).explain("executionStats"));
        log({ dataset: name, what: `hinted count (limit ${call.limit})`, stages: plan.stages.join(">"), index: plan.indexes.join(","), keysExamined: plan.keys, docsExamined: plan.docs, ms: plan.ms, indexKeys: sets[name].served.length + passedOver(name) });
        assert.ok(!plan.stages.includes("COLLSCAN"), `${name}: ${plan.stages}`);
        assert.deepEqual(plan.indexes, [index]);
        assert.ok(plan.keys <= sets[name].served.length + passedOver(name) + SLACK, `${name}: ${plan.keys} keys examined by a count`);
      }
    }
  });

  test("an array in the date field (its own collection): nothing crashes; at the request maximum every other row comes exactly once and no array row is lost; at every page size never \"complete\" with a row missing (each walk is still printed)", async () => {
    // A real MongoDB matches an array element by element, so an array row can be in more than one phase, and its index is
    // multikey (no ordered walk). The source is not known to write arrays in a date column. Asserted: no crash at any page
    // size; with one page (no cursor involved) no row lost; and at EVERY page size, never "complete" with a row missing (other
    // rows or array rows), and a list that stops short says so (cursorTooLong). Still printed as
    // FABRIC_ALL_ARRAY for the coordinator: how often each array row comes at each page size (it may come more than once).
    const name = ARRAY_SET, f = DATASETS[name].dateField, set = sets[name];
    const arrayIds = set.extra.map(hex), plainIds = set.served.map(hex).filter((id) => !arrayIds.includes(id));
    for (const dir of ["desc", "asc"]) {
      for (const limit of [200, 50, 10, 3, 2, 1]) {
        const record = { dataset: name, dir, limit, ended: false, refusal: null, pages: 0, rows: 0, arrayRowTimes: null, otherRowsMissing: null, otherRowsRepeated: null, lastPage: null };
        const ids = [];
        let cursor, last = null;
        try {
          // At most 400 requests (the collection has 52 rows): a list that still continues then is recorded as not ended.
          for (let guard = 0; guard < 400 && !record.ended; guard += 1) {
            const page = await fabric.service.listRecords(name, { window: "all", dir, limit: String(limit), fields: f, ...(cursor ? { cursor } : {}) }, A, OPTS);
            record.pages += 1;
            ids.push(...page.items.map((i) => i.id));
            last = page.pagination;
            cursor = page.pagination.nextCursor;
            if (!cursor) record.ended = true;
          }
        } catch (error) {
          // A refusal in words (a status and a code) is an answer; anything else is a crash.
          assert.ok(Number.isInteger(error?.status) && typeof error?.code === "string", `not a crash: ${error?.stack || error}`);
          record.refusal = `${error.status} ${error.code}`;
        }
        const times = (id) => ids.filter((x) => x === id).length;
        // Which row came how often: each array row by its (synthetic) value, and the other rows that came 0 or 2+ times by their
        // synthetic tag and date value.
        const labelOf = (doc) => `${doc[SETS[name].tag]} ${JSON.stringify(doc[f] ?? null)}`;
        const others = set.served.filter((doc) => !arrayIds.includes(hex(doc)));
        Object.assign(record, { arrayRows: Object.fromEntries(set.extra.map((doc) => [JSON.stringify(doc[f]), times(hex(doc))])), otherRowsServed0: others.filter((doc) => times(hex(doc)) === 0).map(labelOf), otherRowsServed2Plus: others.filter((doc) => times(hex(doc)) > 1).map((doc) => `${labelOf(doc)} x${times(hex(doc))}`) });
        Object.assign(record, { rows: ids.length, arrayRowTimes: arrayIds.map(times), otherRowsMissing: plainIds.filter((id) => times(id) === 0).length, otherRowsRepeated: plainIds.filter((id) => times(id) > 1).length, lastPage: last ? { hasMore: last.hasMore, complete: last.complete, cursorTooLong: last.cursorTooLong === true, phase: last.phase } : null });
        console.log(`FABRIC_ALL_ARRAY ${JSON.stringify(record)}`);
        // At EVERY page size: a list never ends "complete" with a row missing. (A page that ends on an array row has no position
        // to continue from: service.js allRecordsPosition answers cursorTooLong true, complete false, and the list stops there.)
        const context = `${dir}, ${limit} a page: ${JSON.stringify(record)}`;
        assert.ok(!(record.otherRowsMissing > 0 && record.lastPage?.complete === true), `"complete" with other rows missing (${context})`);
        // The array rows themselves too (kept matched on every page of their phase: repository.js afterInOrder { arrayKeys }).
        assert.ok(!(record.lastPage?.complete === true && record.arrayRowTimes.some((n) => n === 0)), `"complete" with an array row never returned (${context})`);
        // A list that didn't end "complete" and wasn't refused stopped on purpose, saying so.
        if (!record.refusal && record.ended && record.lastPage && record.lastPage.complete !== true) assert.deepEqual([record.lastPage.hasMore, record.lastPage.cursorTooLong], [true, true], `stopped without saying so (${context})`);
        if (limit === 200) {
          assert.equal(record.ended, true, "one page: it answers");
          assert.equal(record.otherRowsMissing, 0, "no other row is lost");
          assert.equal(record.otherRowsRepeated, 0, "no other row is repeated");
          assert.ok(record.arrayRowTimes.every((n) => n >= 1), `no array row is lost (times each came: ${record.arrayRowTimes})`);
        }
      }
    }
  });

  test("an array in a sort key that is NOT the date (the company, a document number; same collection): at every page size never \"complete\" with a row missing, and every list ends (each walk is printed)", async () => {
    // Among rows of ONE date the continuation compares the next sort key as one value while the sort places an array by one of
    // its elements. Such a row stays matched (repository.js afterInOrder { arrayKeys }: every sort key but _id) and a page
    // that ends on it stops the list saying so. The rows are added here and removed again, so the test above reads the
    // collection as seeded. One key at a time (an index can't hold two array keys of one document, and neither does a row).
    const name = ARRAY_SET, ds = DATASETS[name], f = ds.dateField, set = sets[name], coll = adb.collection(ds.collection);
    const nonLead = ds.sorts[ds.defaultSort].keys.map(([k]) => k).filter((k) => k !== f && k !== "_id");
    const tpl = set.served.find((doc) => doc[f] instanceof Date && doc[f].getTime() > Date.UTC(1900, 0, 1) && !set.extra.includes(doc));
    for (const key of nonLead) {
      // Four rows that differ only in _id (a tie group larger than the small pages) and one row per array value in `key`.
      const fill = Array.from({ length: 4 }, () => ({ ...tpl, _id: new ObjectId() }));
      const odd = [["AA"], [], [null], [["AA"]], [tpl[key], "ZZ"]].map((value) => ({ ...tpl, _id: new ObjectId(), [key]: value }));
      const added = [...fill, ...odd], oddIds = odd.map(hex);
      const plainIds = [...set.served, ...fill].map(hex).filter((id) => !set.extra.map(hex).includes(id));
      await coll.insertMany(added, { ordered: false });
      try {
        for (const dir of ["desc", "asc"]) {
          for (const limit of [200, 50, 10, 5, 3, 2, 1]) {
            const record = { dataset: name, key, dir, limit, ended: false, refusal: null, pages: 0, rows: 0, keyArrayRows: null, otherRowsMissing: null, otherRowsRepeated: null, lastPage: null };
            const ids = [];
            let cursor, last = null;
            try {
              // At most 400 requests (the collection has under 70 rows): a list that still continues then is recorded as not ended.
              for (let guard = 0; guard < 400 && !record.ended; guard += 1) {
                const page = await fabric.service.listRecords(name, { window: "all", dir, limit: String(limit), fields: `${f},${key}`, ...(cursor ? { cursor } : {}) }, A, OPTS);
                record.pages += 1;
                ids.push(...page.items.map((i) => i.id));
                last = page.pagination;
                cursor = page.pagination.nextCursor;
                if (!cursor) record.ended = true;
              }
            } catch (error) {
              assert.ok(Number.isInteger(error?.status) && typeof error?.code === "string", `not a crash: ${error?.stack || error}`);
              record.refusal = `${error.status} ${error.code}`;
            }
            const times = (id) => ids.filter((x) => x === id).length;
            Object.assign(record, { rows: ids.length, keyArrayRows: Object.fromEntries(odd.map((doc) => [JSON.stringify(doc[key]), times(hex(doc))])), otherRowsMissing: plainIds.filter((id) => times(id) === 0).length, otherRowsRepeated: plainIds.filter((id) => times(id) > 1).length, lastPage: last ? { hasMore: last.hasMore, nextCursor: last.nextCursor ? "(a cursor)" : null, cursorTooLong: last.cursorTooLong ?? null, complete: last.complete ?? null, phase: last.phase ?? null } : null });
            console.log(`FABRIC_ALL_ARRAY_KEY ${JSON.stringify(record)}`);
            const context = `${key} ${dir}, ${limit} a page: ${JSON.stringify(record)}`;
            assert.equal(record.refusal, null, `it answers (${context})`);
            assert.equal(record.ended, true, `the list ends (${context})`);
            assert.ok(!(record.otherRowsMissing > 0 && record.lastPage?.complete === true), `"complete" with other rows missing (${context})`);
            assert.ok(!(record.lastPage?.complete === true && oddIds.some((id) => times(id) === 0)), `"complete" with an array row never returned (${context})`);
            if (record.lastPage && record.lastPage.complete !== true) assert.deepEqual([record.lastPage.hasMore, record.lastPage.cursorTooLong], [true, true], `stopped without saying so (${context})`);
            if (limit === 200) {
              assert.equal(record.otherRowsMissing, 0, "one page: no other row is lost");
              assert.ok(oddIds.every((id) => times(id) >= 1), "one page: no array row is lost");
            }
          }
        }
      } finally {
        await coll.deleteMany({ _id: { $in: added.map((doc) => doc._id) } });
      }
    }
  });
});
