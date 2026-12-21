// Fabric Data "all records" (session API only): GET /:dataset/records?window=all and GET /:dataset/count, for all seven datasets.
//   - window=all reads every record the dataset serves with no date window, in phases (dated, then the placeholder dates, then
//     the undated rows) in both sort directions, each row exactly once, with at most one bounded query per phase a request;
//   - cursors are signed and bound to the dataset, phase, order, filters, access level and person;
//   - every safeguard stays (a search or filter runs only over a counted range under FABRIC_MAX_WINDOW_ROWS), and a refusal
//     says why in words; nothing ever falls back to a default date window;
//   - /count answers exact / estimate / atLeast / unavailable and never counts without a bound;
//   - the Fabric API tokens' routes are unchanged: `window` is an unknown parameter there and /count does not exist.
// Service and router tests on the Fabric fake (tests/support/fabric-fake.js): never a database connection, synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createFabricData, fabricDataRouter, fabricLimiter } = require("../src/fabric");
const { DATASETS } = require("../src/fabric/datasets");
const { MIN_DATE } = require("../src/fabric/source");
const { ExportSlots } = require("../src/routes/board-export");
const { FABRIC_EXPORT_CAPS } = require("../src/fabric/export");
const { loadConfig } = require("../src/config");
const { entraEnv } = require("./helpers");
const fake = require("./support/fabric-fake");
const { NAMES, SETS, BLANK_BEFORE, buildClient, expectedOrder, phaseOf, phasesOf, hasPlaceholder, tagOf } = require("./support/fabric-all-records-fixture");

const NOW = new Date("2026-06-15T03:00:00Z");
const ALL_OPTS = { advanced: true, allRecords: true };
const access = (actorId, extra = {}) => ({ datasets: new Set(NAMES), sensitive: false, via: "session", actorId, ...extra });
const A = access("user-a"), B = access("user-b");
const TOKEN = { datasets: new Set(NAMES), sensitive: false, via: "token", tokenId: "token-1" };
const hex = (doc) => doc._id.toHexString();
const codeOf = async (promise) => { try { await promise; return null; } catch (error) { return error.code || error.message; } };
const rejects = async (promise, code, pattern = null) => {
  let caught = null;
  try { await promise; } catch (error) { caught = error; }
  assert.ok(caught, `expected ${code}`);
  assert.equal(caught.code, code, caught.message);
  if (pattern) assert.match(caught.message, pattern);
  return caught;
};
const baseEnv = (extra = {}) => entraEnv({ JARC_FEATURE_FABRIC_DATA: "true", FABRIC_MONGODB_URI: "mongodb://fabric.invalid", FABRIC_MONGODB_DB_NAME: "FabricTestDb", ...extra });
const carriesText = (filter, part) => JSON.stringify(filter ?? null).includes(JSON.stringify(part));
// filter= as the browser sends it: the v1 model as base64url JSON.
const filterOf = (...items) => Buffer.from(JSON.stringify({ v: 1, op: "and", items })).toString("base64url");

// The Fabric stack over the fixture. scanMax "0": never small mode (every dataset has its indexes) unless a test asks for it.
function make({ overrides = {}, env = {} } = {}) {
  const { client, sets } = buildClient(overrides);
  const config = loadConfig(baseEnv({ FABRIC_UNINDEXED_SCAN_MAX: "0", FABRIC_MAX_WINDOW_ROWS: "1000", ...env })).fabricData;
  const stack = createFabricData({ config, logger: { warn() {}, error() {} }, createClient: () => client, now: () => NOW });
  return { ...stack, client, sets };
}
// Every page of a list, following nextCursor. → { pages, items, queries: data queries per page }.
async function walk(s, name, params, who = A, opts = ALL_OPTS) {
  const collection = DATASETS[name].collection;
  const pages = [], queries = [];
  let cursor;
  for (let guard = 0; guard < 500; guard += 1) {
    const before_ = s.client.queries(collection).length;
    const page = await s.service.listRecords(name, { ...params, ...(cursor ? { cursor } : {}) }, who, opts);
    queries.push(s.client.queries(collection).slice(before_));
    pages.push(page);
    cursor = page.pagination.nextCursor;
    if (!cursor) return { pages, items: pages.flatMap((p) => p.items), queries };
  }
  throw new Error("the list never ended");
}
const fieldsOf = (name) => `${DATASETS[name].dateField},${SETS[name].tag}`;

describe("window=all: every record of each dataset, once, in phase order", () => {
  let s;
  before(() => { s = make(); });
  after(() => s.close());

  for (const name of NAMES) {
    for (const dir of ["desc", "asc"]) {
      for (const limit of [1, 7, 200]) {
        test(`${name} ${dir}, ${limit} a page: the union of the pages is exactly the served rows, in order`, async () => {
          const ds = DATASETS[name], expected = expectedOrder(name, s.sets[name].served, dir);
          const { pages, items, queries } = await walk(s, name, { window: "all", dir, limit: String(limit), fields: fieldsOf(name) });
          assert.deepEqual(items.map((i) => i.id), expected.map(hex), "no row skipped, repeated or out of order");
          assert.equal(new Set(items.map((i) => i.id)).size, s.sets[name].served.length);
          const byId = new Map(s.sets[name].served.map((doc) => [hex(doc), doc]));
          const order = phasesOf(name);
          let at = 0;
          pages.forEach((page, p) => {
            const lastPage = p === pages.length - 1;
            assert.equal(page.mode, "indexed");
            assert.deepEqual(page.window, { field: ds.dateField, dateFrom: null, dateTo: null, defaulted: false, all: true });
            assert.equal(page.pagination.window, null);
            assert.equal(page.pagination.windowIsDefault, false);
            assert.equal(page.pagination.limit, limit);
            assert.equal(page.pagination.hasMore, !lastPage);
            assert.equal(page.pagination.complete, lastPage, "complete only when the last phase is exhausted");
            if (!lastPage) assert.equal(page.items.length, limit, "a page is filled across phase boundaries");
            // phase: the phase of the page's last row, never going backwards.
            const lastDoc = byId.get(page.items.at(-1).id);
            assert.equal(page.pagination.phase, phaseOf(name, lastDoc));
            assert.ok(order.indexOf(page.pagination.phase) >= at);
            at = order.indexOf(page.pagination.phase);
            // Bounded: at most one data query per phase, each an aggregate with a $limit and the dataset's index.
            assert.ok(queries[p].length >= 1 && queries[p].length <= order.length, `${queries[p].length} queries`);
            for (const q of queries[p]) { assert.equal(q.op, "aggregate"); assert.equal(typeof q.options.hint, "string"); }
          });
          // The values: a date in the placeholder phase and every undated value read as null (issuance labels each row).
          for (const item of items) {
            const doc = byId.get(item.id), phase = phaseOf(name, doc), shown = item.values[ds.dateField];
            if (phase === "dated") assert.equal(shown, doc[ds.dateField].toISOString());
            else if (phase === "placeholder") assert.equal(shown, null);
            else assert.ok(shown === null || !(doc[ds.dateField] instanceof Date));
            if (ds.dateStatus === true) assert.equal(item.dateStatus, phase);
          }
        });
      }
    }
  }

  test("the phases are an exact partition: the three range expressions match every served row exactly once, mixed BSON types included", async () => {
    for (const name of NAMES) {
      const ds = DATASETS[name], f = ds.dateField;
      const pipelines = [];
      const before_ = s.client.pipelines.length;
      await s.service.listRecords(name, { window: "all", limit: "200" }, A, ALL_OPTS);
      for (const p of s.client.pipelines.slice(before_)) if (p[0]?.$match && p.some((st) => st.$sort)) pipelines.push(p[0].$match);
      const expected = hasPlaceholder(name)
        ? [{ [f]: { $gte: BLANK_BEFORE } }, { [f]: { $gte: MIN_DATE, $lt: BLANK_BEFORE } }, { [f]: { $not: { $gte: MIN_DATE } } }]
        : [{ [f]: { $gte: MIN_DATE } }, { [f]: { $not: { $gte: MIN_DATE } } }];
      assert.equal(pipelines.length, expected.length, name);
      expected.forEach((range, i) => assert.ok(carriesText(pipelines[i], range), `${name} phase ${i} reads ${JSON.stringify(range)}`));
      // Each phase read on its own (a 1-row page per phase start) returns only rows of that phase.
      const seen = new Map();
      for (const phase of phasesOf(name)) seen.set(phase, 0);
      const { items } = await walk(s, name, { window: "all", limit: "200", fields: f });
      const byId = new Map(s.sets[name].served.map((doc) => [hex(doc), doc]));
      for (const item of items) seen.set(phaseOf(name, byId.get(item.id)), seen.get(phaseOf(name, byId.get(item.id))) + 1);
      assert.equal([...seen.values()].reduce((a, b) => a + b, 0), s.sets[name].served.length);
      for (const [phase, n] of seen) assert.ok(n > 0, `${name} has ${phase} rows in the fixture`);
    }
  });

  test("a page that ends exactly at a phase edge: the next page starts with the first row of the next phase", async () => {
    for (const name of NAMES) {
      const expected = expectedOrder(name, s.sets[name].served, "desc");
      for (const phase of phasesOf(name).slice(0, -1)) {
        const end = expected.findLastIndex((doc) => phaseOf(name, doc) === phase) + 1; // rows up to and including this phase
        const first = await s.service.listRecords(name, { window: "all", limit: String(end) }, A, ALL_OPTS);
        assert.equal(first.items.length, end);
        assert.equal(first.pagination.phase, phase, `${name}: the page ends in ${phase}`);
        assert.equal(first.pagination.hasMore, true);
        assert.equal(first.pagination.complete, false, "a later phase still has rows: never complete");
        const next = await s.service.listRecords(name, { window: "all", limit: String(end), cursor: first.pagination.nextCursor }, A, ALL_OPTS);
        assert.equal(next.items[0].id, hex(expected[end]));
        assert.notEqual(phaseOf(name, expected[end]), phase);
      }
    }
  });

  test("rows with the same date (and the same other keys) on both sides of a page edge are neither lost nor repeated", async () => {
    for (const name of NAMES) {
      const f = DATASETS[name].dateField;
      const expected = expectedOrder(name, s.sets[name].served, "desc");
      const sameDay = expected.filter((doc) => doc[f] instanceof Date && doc[f].toISOString() === "2026-03-10T00:00:00.000Z");
      assert.ok(sameDay.length >= 5);
      const start = expected.indexOf(sameDay[0]);
      // A page edge inside the run of equal dates, at every offset.
      for (let cut = 1; cut < sameDay.length; cut += 1) {
        const first = await s.service.listRecords(name, { window: "all", limit: String(start + cut) }, A, ALL_OPTS);
        const next = await s.service.listRecords(name, { window: "all", limit: String(start + cut), cursor: first.pagination.nextCursor }, A, ALL_OPTS);
        assert.deepEqual([...first.items, ...next.items].map((i) => i.id), expected.slice(0, 2 * (start + cut)).map(hex), `${name} cut ${cut}`);
      }
    }
  });

  test("an empty dataset: one empty, complete page (never a default window)", async () => {
    const empty = make({ overrides: { salesOrders: { docs: [] } } });
    try {
      const page = await empty.service.listRecords("salesOrders", { window: "all" }, A, ALL_OPTS);
      assert.deepEqual(page.items, []);
      assert.deepEqual([page.pagination.hasMore, page.pagination.complete, page.pagination.nextCursor, page.pagination.phase], [false, true, null, "undated"]);
      assert.equal(page.window.all, true);
    } finally { await empty.close(); }
  });
});

describe("window=all: small mode (inventory without its indexes) and orderBy", () => {
  let s;
  before(() => { s = make({ overrides: { inventory: { indexes: fake.ID_ONLY } }, env: { FABRIC_UNINDEXED_SCAN_MAX: "20000" } }); });
  after(() => s.close());

  test("inventory in small mode: the same visible order, every row once, at every page size", async () => {
    for (const dir of ["desc", "asc"]) for (const limit of [1, 7, 200]) {
      const { pages, items, queries } = await walk(s, "inventory", { window: "all", dir, limit: String(limit), fields: fieldsOf("inventory") });
      assert.deepEqual(items.map((i) => i.id), expectedOrder("inventory", s.sets.inventory.served, dir).map(hex), `${dir} ${limit}`);
      assert.ok(pages.every((p) => p.mode === "small" && p.window.all === true));
      assert.ok(queries.every((list) => list.length <= 2));
    }
  });

  test("orderBy that is a prefix of the date index is served in phases too; an order with no index stays refused in indexed mode", async () => {
    const f = DATASETS.salesOrders.dateField;
    const { items, pages } = await walk(s, "salesOrders", { window: "all", orderBy: `${f}:asc`, limit: "7" });
    assert.deepEqual(items.map((i) => i.id), expectedOrder("salesOrders", s.sets.salesOrders.served, "asc").map(hex));
    assert.ok(pages.every((p) => typeof p.pagination.phase === "string"));
    const refused = await rejects(s.service.listRecords("salesOrders", { window: "all", orderBy: "customer_name:asc" }, A, ALL_OPTS), "VALIDATION_ERROR", /needs an index/);
    assert.equal(refused.status, 400);
  });

  test("small mode, an order not led by the date: one unwindowed read of every row, no phases", async () => {
    const { items, pages } = await walk(s, "inventory", { window: "all", orderBy: "Item_No:desc", limit: "7" });
    assert.equal(new Set(items.map((i) => i.id)).size, s.sets.inventory.served.length);
    assert.deepEqual(items.map((i) => i.id).sort(), s.sets.inventory.served.map(hex).sort());
    assert.ok(pages.every((p) => p.window.all === true && !("phase" in p.pagination)));
  });

  test("a company-bound sort keeps working unwindowed (window=all changes nothing for it)", async () => {
    const withAll = await walk(s, "salesOrders", { window: "all", sort: "orderNo", company: "CO-A", limit: "7" });
    const without = await walk(s, "salesOrders", { sort: "orderNo", company: "CO-A", limit: "7" });
    assert.deepEqual(withAll.items.map((i) => i.id), without.items.map((i) => i.id));
    assert.equal(withAll.items.length, s.sets.salesOrders.served.filter((doc) => doc.company === "CO-A").length);
    assert.ok(withAll.pages.every((p) => !("phase" in p.pagination)));
    await rejects(s.service.listRecords("salesOrders", { window: "all", sort: "orderNo" }, A, ALL_OPTS), "VALIDATION_ERROR", /needs a company/);
  });
});

describe("window=all: parameters and cursors", () => {
  let s;
  before(() => { s = make(); });
  after(() => s.close());

  test("window must be \"all\", and can't be combined with dateFrom or dateTo (400 before any database call)", async () => {
    for (const name of NAMES) {
      const sent = s.client.calls.length;
      for (const params of [{ window: "all", dateFrom: "2026-01-01" }, { window: "all", dateTo: "2026-01-31" }, { window: "all", dateFrom: "2026-01-01", dateTo: "2026-01-31" }]) {
        const error = await rejects(s.service.listRecords(name, params, A, ALL_OPTS), "VALIDATION_ERROR", /window=all can't be combined with dateFrom or dateTo/);
        assert.equal(error.status, 400);
        await rejects(s.service.countRecords(name, params, A), "VALIDATION_ERROR", /window=all can't be combined/);
      }
      for (const value of ["ALL", "", "30", "none", "all "]) await rejects(s.service.listRecords(name, { window: value }, A, ALL_OPTS), "VALIDATION_ERROR", /window must be "all"/);
      assert.equal(s.client.calls.length, sent, "refused before any database call");
    }
  });

  test("`window` is accepted only where the caller opts in: not on the token API, not without allRecords, not for the export's undated read", async () => {
    for (const name of NAMES) {
      await rejects(s.service.listRecords(name, { window: "all" }, TOKEN), "VALIDATION_ERROR", /Unknown parameter "window"/);
      await rejects(s.service.listRecords(name, { window: "all" }, A, { advanced: true }), "VALIDATION_ERROR", /Unknown parameter "window"/);
      await rejects(s.service.listRecords(name, { window: "all" }, A, { advanced: true, allRecords: true, undated: true }), "VALIDATION_ERROR", /Unknown parameter "window"/);
      await rejects(s.service.listRecords(name, { window: "all" }, A, { allRecords: true }), "VALIDATION_ERROR", /Unknown parameter "window"/);
    }
  });

  test("a cursor works only for the list it was issued for: another dataset, direction, filter, search, access level or person is refused", async () => {
    const REFUSED = /cursor belongs to a different list or filter, or has expired/;
    const first = await s.service.listRecords("receivingReport", { window: "all", limit: "5" }, A, ALL_OPTS);
    const cursor = first.pagination.nextCursor;
    assert.ok(cursor);
    assert.equal((await s.service.listRecords("receivingReport", { window: "all", limit: "5", cursor }, A, ALL_OPTS)).items.length, 5, "its own list accepts it");
    // Inventory has the same date field name and key shape as the receiving report: still refused.
    await rejects(s.service.listRecords("inventory", { window: "all", limit: "5", cursor }, A, ALL_OPTS), "VALIDATION_ERROR", REFUSED);
    await rejects(s.service.listRecords("customerLedger", { window: "all", limit: "5", cursor }, A, ALL_OPTS), "VALIDATION_ERROR", REFUSED);
    await rejects(s.service.listRecords("receivingReport", { window: "all", limit: "5", cursor, dir: "asc" }, A, ALL_OPTS), "VALIDATION_ERROR", REFUSED);
    await rejects(s.service.listRecords("receivingReport", { window: "all", limit: "5", cursor, company: "CO-A" }, A, ALL_OPTS), "VALIDATION_ERROR", REFUSED);
    await rejects(s.service.listRecords("receivingReport", { window: "all", limit: "5", cursor, q: "SYN" }, A, ALL_OPTS), "VALIDATION_ERROR", REFUSED);
    await rejects(s.service.listRecords("receivingReport", { window: "all", limit: "5", cursor, filter: filterOf({ field: "Company", op: "eq", value: "CO-A" }) }, A, ALL_OPTS), "VALIDATION_ERROR", REFUSED);
    await rejects(s.service.listRecords("receivingReport", { window: "all", limit: "5", cursor }, B, ALL_OPTS), "VALIDATION_ERROR", REFUSED);
    await rejects(s.service.listRecords("receivingReport", { window: "all", limit: "5", cursor }, access("user-a", { receivingReportSensitive: true }), ALL_OPTS), "VALIDATION_ERROR", REFUSED);
    // An all-records cursor is not a windowed cursor, and the other way round.
    await rejects(s.service.listRecords("receivingReport", { limit: "5", cursor }, A, ALL_OPTS), "VALIDATION_ERROR", REFUSED);
    await rejects(s.service.listRecords("receivingReport", { dateFrom: "2026-03-01", dateTo: "2026-03-31", limit: "5", cursor }, A, ALL_OPTS), "VALIDATION_ERROR", REFUSED);
    const windowed = await s.service.listRecords("receivingReport", { dateFrom: "2026-03-01", dateTo: "2026-03-31", limit: "2" }, A, ALL_OPTS);
    assert.ok(windowed.pagination.nextCursor);
    await rejects(s.service.listRecords("receivingReport", { window: "all", limit: "2", cursor: windowed.pagination.nextCursor }, A, ALL_OPTS), "VALIDATION_ERROR", REFUSED);
    // Not a token cursor either, and garbage is refused as before.
    await rejects(s.service.listRecords("receivingReport", { limit: "5", cursor }, TOKEN), "VALIDATION_ERROR");
    await rejects(s.service.listRecords("receivingReport", { window: "all", cursor: "not*a*cursor" }, A, ALL_OPTS), "VALIDATION_ERROR", /cursor is not valid/);
    await rejects(s.service.listRecords("receivingReport", { window: "all", cursor: "bm90LWpzb24" }, A, ALL_OPTS), "VALIDATION_ERROR", /cursor is not valid/);
  });

  test("the phase is part of what the cursor signs: a position can't be moved into another phase", async () => {
    const name = "purchaseOrders";
    const expected = expectedOrder(name, s.sets[name].served, "desc");
    const datedEnd = expected.findLastIndex((doc) => phaseOf(name, doc) === "dated") + 1;
    const dated = await s.service.listRecords(name, { window: "all", limit: "3" }, A, ALL_OPTS);
    const placeholder = await s.service.listRecords(name, { window: "all", limit: String(datedEnd + 1) }, A, ALL_OPTS);
    assert.deepEqual([dated.pagination.phase, placeholder.pagination.phase], ["dated", "placeholder"]);
    const parts = (cursor) => JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    const a = parts(dated.pagination.nextCursor), b = parts(placeholder.pagination.nextCursor);
    assert.deepEqual(Object.keys(a), ["b", "v", "t"], "a session cursor: signature, position, time; nothing else");
    // The dated position under the placeholder cursor's signature (and the reverse): refused.
    for (const forged of [{ ...b, v: a.v }, { ...a, v: b.v }, { ...a, t: a.t + 1 }]) {
      await rejects(s.service.listRecords(name, { window: "all", limit: "3", cursor: Buffer.from(JSON.stringify(forged)).toString("base64url") }, A, ALL_OPTS), "VALIDATION_ERROR", /cursor belongs to a different list/);
    }
  });

  test("without window=all nothing changes: the session list still opens on its default window and carries no phase", async () => {
    for (const name of NAMES) {
      const page = await s.service.listRecords(name, {}, A, ALL_OPTS);
      const plain = await s.service.listRecords(name, {}, A, { advanced: true });
      assert.deepEqual(page, plain, `${name}: allRecords alone changes nothing`);
      assert.equal(page.window.defaulted, true);
      assert.equal(page.pagination.windowIsDefault, true);
      assert.equal("phase" in page.pagination, false);
      assert.equal(typeof page.pagination.window.dateFrom, "string");
    }
  });
});

describe("window=all: permissions, row rules and sensitive fields", () => {
  let s;
  before(() => { s = make(); });
  after(() => s.close());

  test("issuance: every query carries the row rule, and the rows that carry nothing never appear", async () => {
    const rule = DATASETS.issuance.baseFilter;
    const sent = s.client.calls.length;
    const { items } = await walk(s, "issuance", { window: "all", limit: "7" });
    await walk(s, "issuance", { window: "all", limit: "7", dir: "asc", q: "SYN-TAG" });
    await s.service.countRecords("issuance", { window: "all" }, A);
    await s.service.countRecords("issuance", { window: "all", q: "SYN-TAG-0001" }, A);
    await s.service.countRecords("issuance", { dateFrom: "2026-03-01", dateTo: "2026-03-31" }, A);
    const queries = s.client.calls.slice(sent).filter((c) => ["aggregate", "countDocuments", "find"].includes(c.op));
    assert.ok(queries.length > 10);
    for (const q of queries) {
      assert.equal(q.collection, "FactIssuance");
      assert.ok(carriesText(q.filter, rule), `a ${q.op} without the row rule`);
      assert.equal(q.options.hint, "fabric_issuance_date");
    }
    const excluded = new Set(s.sets.issuance.excluded.map(hex));
    assert.ok(excluded.size === 8 && items.every((i) => !excluded.has(i.id)));
    assert.equal(items.length, s.sets.issuance.served.length);
  });

  test("customer ledger: employee rows never appear, in any phase, direction, search or count", async () => {
    const excluded = new Set(s.sets.customerLedger.excluded.map(hex));
    assert.equal(excluded.size, 6);
    for (const params of [{ window: "all" }, { window: "all", dir: "asc" }, { window: "all", q: "SYN-EMP" }, { window: "all", company: "CO-A" }, { window: "all", postingGroup: "EMPLOYEE" }]) {
      const { items } = await walk(s, "customerLedger", { ...params, limit: "7", fields: "Posting_Date,Posting_Group,Customer_No" });
      assert.ok(items.every((i) => !excluded.has(i.id) && !/employee/i.test(String(i.values.Posting_Group))), JSON.stringify(params));
      if (params.q || params.postingGroup) assert.equal(items.length, 0);
    }
    const base = DATASETS.customerLedger.baseFilter;
    for (const q of s.client.queries("FactDetailedCustLedgerEntry")) assert.ok(carriesText(q.filter, base), "a ledger query without its exclusion");
    assert.equal((await s.service.countRecords("customerLedger", { window: "all", q: "SYN-EMP" }, A)).total, 0);
    assert.equal((await s.service.countRecords("customerLedger", { window: "all", company: "CO-A" }, A)).total, s.sets.customerLedger.served.filter((doc) => doc.Company === "CO-A").length);
  });

  test("sensitive fields: refused as unknown for a reader without the permission, never in a default page, and returned only to their own permission", async () => {
    const cases = [
      ["sales", "landed_cost", "sensitive", "987.65"], ["customerLedger", "User_ID", "customerLedgerSensitive", "ZZLEDSENS"],
      ["purchaseOrders", "Buy_from_Contact", "purchaseOrdersSensitive", fake.PO_SENSITIVE_MARKER], ["receivingReport", "Assigned_User_ID", "receivingReportSensitive", fake.RR_SENSITIVE_MARKER],
      ["issuance", "REMARKS", "issuanceSensitive", fake.ISS_SENSITIVE_MARKER]
    ];
    for (const [name, field, flag, marker] of cases) {
      await rejects(s.service.listRecords(name, { window: "all", fields: field }, A, ALL_OPTS), "VALIDATION_ERROR", /Unknown field/);
      await rejects(s.service.countRecords(name, { window: "all", fields: field }, A), "VALIDATION_ERROR", /Unknown field/);
      const { pages } = await walk(s, name, { window: "all", limit: "20" });
      assert.equal(JSON.stringify(pages).includes(marker), false, `${name}: nothing sensitive in a reader's pages or cursors`);
      assert.ok(pages.every((p) => p.access.sensitive === false));
      // Another dataset's permission unlocks nothing.
      const otherFlag = flag === "sensitive" ? "issuanceSensitive" : "sensitive";
      await rejects(s.service.listRecords(name, { window: "all", fields: field }, access("user-a", { [otherFlag]: true }), ALL_OPTS), "VALIDATION_ERROR", /Unknown field/);
      const own = await s.service.listRecords(name, { window: "all", fields: field, limit: "5" }, access("user-a", { [flag]: true }), ALL_OPTS);
      assert.equal(own.access.sensitive, true);
      assert.ok(own.items.every((i) => String(i.values[field]).includes(marker)), name);
    }
  });
});

describe("window=all: search and filter safeguards", () => {
  // Sales orders over the cap (1,100 rows; FABRIC_MAX_WINDOW_ROWS = 1000, the lowest setting); the receiving report under it.
  let s, big;
  before(() => {
    big = fake.salesOrderRows(1100, { days: 400 });
    s = make({ overrides: { salesOrders: { docs: big } } });
  });
  after(() => s.close());

  test("a search or filter across a dataset over the cap is refused in words, with the existing codes; nothing falls back to a date window", async () => {
    const before_ = s.client.queries("FactSalesOrders").length;
    const search = await rejects(s.service.listRecords("salesOrders", { window: "all", q: "Synthetic" }, A, ALL_OPTS), "FABRIC_RANGE_TOO_LARGE");
    assert.equal(search.status, 422);
    assert.match(search.message, /^Search and filters can't run across all about 1,100 records of Sales Orders\. Choose a date range of up to 92 days, or an exact company, and try again\.$/);
    assert.deepEqual(search.details, { rows: 1001, max: 1000, all: true });
    const equality = await rejects(s.service.listRecords("salesOrders", { window: "all", status: "Released" }, A, ALL_OPTS), "FABRIC_RANGE_TOO_LARGE", /can't run across all/);
    assert.equal(equality.status, 422);
    const sent = s.client.queries("FactSalesOrders").slice(before_);
    assert.ok(sent.length >= 1 && sent.every((q) => q.op === "countDocuments" && q.options.limit === 1001), "only the bounded range count ran: no rows were read");
    const model = await rejects(s.service.listRecords("salesOrders", { window: "all", filter: filterOf({ field: "customer_name", op: "contains", value: "Customer 3" }) }, A, ALL_OPTS), "VALIDATION_ERROR");
    assert.equal(model.status, 400);
    assert.equal(model.message, "This filter can't run across all records of Sales Orders. Choose a date range of up to 92 days, or add an exact company, and try again.");
    assert.deepEqual(model.details, { path: "$", reason: "bounded", all: true });
  });

  test("a date window over the cap keeps its earlier refusal, word for word (no all-records wording without window=all)", async () => {
    const sameDay = make({ overrides: { salesOrders: { docs: big.map((doc) => ({ ...doc, so_posting_date: new Date("2026-03-10T00:00:00Z") })) } } });
    try {
      const refused = await rejects(sameDay.service.listRecords("salesOrders", { dateFrom: "2026-03-10", dateTo: "2026-03-10", q: "Synthetic" }, A, ALL_OPTS), "FABRIC_RANGE_TOO_LARGE");
      assert.equal(refused.message, "This date range has too many rows. Narrow the date range or add a company filter.");
      assert.deepEqual(refused.details, { rows: 1001, max: 1000 });
    } finally { await sameDay.close(); }
  });

  test("with a company the count is the company's: under the cap the search runs across every phase, over it the refusal says so", async () => {
    const mine = big.filter((doc) => doc.company === "testco1");
    assert.ok(mine.length < 1000);
    const { items, pages } = await walk(s, "salesOrders", { window: "all", company: "testco1", q: "Synthetic item", limit: "50", fields: "so_posting_date,so_order_item_name" });
    const wanted = mine.filter((doc) => /Synthetic item/i.test(doc.so_order_item_name));
    assert.ok(wanted.length > 20);
    assert.deepEqual(items.map((i) => i.id).sort(), wanted.map(hex).sort());
    assert.ok(pages.every((p) => p.window.all === true && p.pagination.window === null));
    // An exact company alone (either form) is never counted and reads every row of the company.
    for (const params of [{ company: "testco2" }, { filter: filterOf({ field: "company", op: "eq", value: "testco2" }) }]) {
      const counts = s.client.queries("FactSalesOrders").filter((q) => q.op === "countDocuments").length;
      const all = await walk(s, "salesOrders", { window: "all", ...params, limit: "200" });
      assert.equal(all.items.length, big.filter((doc) => doc.company === "testco2").length);
      assert.equal(s.client.queries("FactSalesOrders").filter((q) => q.op === "countDocuments").length, counts);
    }
    const one = make({ overrides: { salesOrders: { docs: big.map((doc) => ({ ...doc, company: "testco1" })) } } });
    try {
      const refused = await rejects(one.service.listRecords("salesOrders", { window: "all", company: "testco1", q: "Synthetic" }, A, ALL_OPTS), "FABRIC_RANGE_TOO_LARGE");
      assert.equal(refused.message, "Search and filters can't run across all records of this company in Sales Orders (more than 1,000). Choose a date range of up to 92 days and try again.");
    } finally { await one.close(); }
  });

  test("a dataset under the cap is searched and filtered across all its records, every phase included", async () => {
    const served = s.sets.receivingReport.served;
    const tag = SETS.receivingReport.tag;
    const one = await walk(s, "receivingReport", { window: "all", q: tagOf(7), limit: "5" });
    assert.deepEqual(one.items.map((i) => i.id), [hex(served[7])]);
    const some = await walk(s, "receivingReport", { window: "all", q: "SYN-TAG-003", limit: "3", fields: `Posting_Date,${tag}` });
    const wanted = expectedOrder("receivingReport", served.filter((doc) => doc[tag].startsWith("SYN-TAG-003")), "desc");
    assert.equal(wanted.length, 10);
    assert.deepEqual(some.items.map((i) => i.id), wanted.map(hex));
    assert.ok(new Set(wanted.map((doc) => phaseOf("receivingReport", doc))).size >= 2, "the matches span phases");
    // A blank-date filter finds the placeholder AND the undated rows (it has no bound of its own, so it needs the count: under the cap).
    // A filter model with a bound of its own (an exact company) plus a text condition: counted (under the cap), then run.
    const model = await walk(s, "receivingReport", { window: "all", filter: filterOf({ field: "Company", op: "eq", value: "CO-A" }, { field: tag, op: "contains", value: "TAG-00" }), limit: "3" });
    const modelWanted = expectedOrder("receivingReport", served.filter((doc) => doc.Company === "CO-A" && doc[tag].includes("TAG-00")), "desc");
    assert.ok(modelWanted.length >= 3);
    assert.deepEqual(model.items.map((i) => i.id), modelWanted.map(hex));
    assert.ok(model.pages.every((p) => p.appliedFilter && p.window.all === true));
    // A filter with no bound of its own stays refused in indexed mode, whatever the dataset's size, in the all-records words.
    const unbounded = await rejects(s.service.listRecords("receivingReport", { window: "all", filter: filterOf({ field: tag, op: "contains", value: "TAG" }) }, A, ALL_OPTS), "VALIDATION_ERROR", /can't run across all records of Receiving Report\. Choose a date range of up to 92 days, or add an exact company/);
    assert.deepEqual(unbounded.details, { path: "$", reason: "bounded", all: true });
    // The legacy equality filter on the fixture's key field.
    const eq = await walk(s, "receivingReport", { window: "all", no: "K-2", limit: "4" });
    assert.deepEqual(eq.items.map((i) => i.id), expectedOrder("receivingReport", served.filter((doc) => doc.No === "K-2"), "desc").map(hex));
  });

  test("every data query is bounded: an aggregate has a $limit, a count has a limit, all carry maxTimeMS", async () => {
    for (const call of s.client.calls.filter((c) => ["aggregate", "countDocuments", "find"].includes(c.op))) {
      assert.ok(Number.isInteger(call.options.maxTimeMS) && call.options.maxTimeMS > 0, call.op);
      if (call.op === "countDocuments") assert.ok(Number.isInteger(call.options.limit) && call.options.limit >= 1 && call.options.limit <= 5000001);
    }
    for (const pipeline of s.client.pipelines) assert.ok(pipeline.some((stage) => stage.$limit !== undefined));
  });
});

describe("GET /:dataset/count (service.countRecords)", () => {
  let s, big;
  before(() => {
    big = fake.salesOrderRows(1100, { days: 400 });
    s = make({ overrides: { salesOrders: { docs: big } } });
  });
  after(() => s.close());

  test("the whole dataset: an estimate from collection metadata, with no count query at all", async () => {
    for (const name of ["sales", "inventory", "purchaseOrders", "salesOrders", "receivingReport"]) {
      const sent = s.client.queries(DATASETS[name].collection).length;
      const out = await s.service.countRecords(name, { window: "all" }, A);
      assert.deepEqual(out, { dataset: name, total: s.sets[name].all.length, kind: "estimate", cap: null }, name);
      assert.equal(s.client.queries(DATASETS[name].collection).length, sent, "metadata only");
    }
  });

  test("issuance: exact, from the count of its own partial index (the rows the rule leaves out are not counted)", async () => {
    const out = await s.service.countRecords("issuance", { window: "all" }, A);
    assert.deepEqual(out, { dataset: "issuance", total: s.sets.issuance.served.length, kind: "exact", cap: null });
    assert.ok(s.sets.issuance.all.length > s.sets.issuance.served.length);
  });

  test("customer ledger: exact while the collection is under the cap (employee rows not counted); unavailable over it, never an estimate", async () => {
    const small = await s.service.countRecords("customerLedger", { window: "all" }, A);
    assert.deepEqual(small, { dataset: "customerLedger", total: s.sets.customerLedger.served.length, kind: "exact", cap: 1000 });
    const rows = fake.ledgerRows(1200);
    const large = make({ overrides: { customerLedger: { docs: rows } } });
    try {
      const sent = large.client.queries("FactDetailedCustLedgerEntry").length;
      const out = await large.service.countRecords("customerLedger", { window: "all" }, A);
      assert.deepEqual([out.total, out.kind, out.cap, out.reasonCode], [null, "unavailable", null, "EXCLUDED_ROWS"]);
      assert.match(out.reason, /leaves some source rows out/);
      assert.equal(JSON.stringify(out).includes("1200"), false, "the collection's size is never stated");
      assert.equal(large.client.queries("FactDetailedCustLedgerEntry").length, sent, "and nothing was counted");
    } finally { await large.close(); }
  });

  test("a date window: exact under the cap, \"at least\" the cap over it; a search or filter in it: exact", async () => {
    const day = (doc) => doc.so_posting_date.toISOString().slice(0, 10);
    const inRange = big.filter((doc) => day(doc) >= "2026-01-01" && day(doc) <= "2026-02-28");
    assert.ok(inRange.length > 0 && inRange.length < 1000);
    assert.deepEqual(await s.service.countRecords("salesOrders", { dateFrom: "2026-01-01", dateTo: "2026-02-28" }, A), { dataset: "salesOrders", total: inRange.length, kind: "exact", cap: 1000 });
    const released = inRange.filter((doc) => doc.so_order_status === "Released");
    assert.deepEqual(await s.service.countRecords("salesOrders", { dateFrom: "2026-01-01", dateTo: "2026-02-28", status: "Released" }, A), { dataset: "salesOrders", total: released.length, kind: "exact", cap: 1000 });
    const named = inRange.filter((doc) => /Customer 3/i.test(doc.customer_name));
    assert.deepEqual(await s.service.countRecords("salesOrders", { dateFrom: "2026-01-01", dateTo: "2026-02-28", q: "Customer 3", searchField: "customer_name" }, A), { dataset: "salesOrders", total: named.length, kind: "exact", cap: 1000 });
    // All 1,100 rows on one day: the window itself is over the cap.
    const sameDay = make({ overrides: { salesOrders: { docs: big.map((doc) => ({ ...doc, so_posting_date: new Date("2026-03-10T00:00:00Z") })) } } });
    try {
      assert.deepEqual(await sameDay.service.countRecords("salesOrders", { dateFrom: "2026-03-10", dateTo: "2026-03-10" }, A), { dataset: "salesOrders", total: 1000, kind: "atLeast", cap: 1000 });
      const refused = await sameDay.service.countRecords("salesOrders", { dateFrom: "2026-03-10", dateTo: "2026-03-10", q: "Synthetic" }, A);
      assert.deepEqual([refused.total, refused.kind, refused.cap, refused.reasonCode], [null, "unavailable", 1000, "RANGE_TOO_LARGE"]);
      const company = await sameDay.service.countRecords("salesOrders", { window: "all", company: "testco1" }, A);
      assert.deepEqual(company, { dataset: "salesOrders", total: big.filter((doc) => doc.company === "testco1").length, kind: "exact", cap: 1000 });
    } finally { await sameDay.close(); }
  });

  test("what /records would refuse is \"unavailable\" here with the same words, and is never run", async () => {
    const sent = s.client.queries("FactSalesOrders").length;
    const search = await s.service.countRecords("salesOrders", { window: "all", q: "Synthetic" }, A);
    assert.deepEqual([search.total, search.kind, search.cap, search.reasonCode], [null, "unavailable", 1000, "RANGE_TOO_LARGE"]);
    assert.match(search.reason, /^Search and filters can't run across all about 1,100 records of Sales Orders\./);
    const model = await s.service.countRecords("salesOrders", { window: "all", filter: filterOf({ field: "customer_name", op: "contains", value: "x" }) }, A);
    assert.deepEqual([model.total, model.kind, model.reasonCode], [null, "unavailable", "FILTER_NEEDS_RANGE"]);
    assert.match(model.reason, /can't run across all records of Sales Orders/);
    const calls = s.client.queries("FactSalesOrders").slice(sent);
    assert.ok(calls.every((q) => q.op === "countDocuments" && q.options.limit === 1001), "only bounded range counts");
    assert.ok(calls.length <= 1, "and the range count is shared");
  });

  test("a count that runs out of time is \"unavailable\" (the list is not affected); other failures stay errors", async () => {
    await s.service.countRecords("receivingReport", { window: "all" }, A); // the index list is cached
    s.client.failNext(fake.serverError(50, "MaxTimeMSExpired", "operation exceeded time limit"));
    const out = await s.service.countRecords("receivingReport", { dateFrom: "2026-03-01", dateTo: "2026-03-31" }, A);
    assert.deepEqual([out.total, out.kind, out.cap, out.reasonCode], [null, "unavailable", 1000, "TIMEOUT"]);
    s.client.failNext(fake.serverError(26, "NamespaceNotFound", "ns does not exist"));
    assert.equal(await codeOf(s.service.countRecords("receivingReport", { dateFrom: "2026-02-01", dateTo: "2026-02-28" }, A)), "FABRIC_SOURCE_MISSING");
  });

  test("every count query has a limit and a time limit; no call is an unbounded count", async () => {
    for (const call of s.client.calls.filter((c) => c.op === "countDocuments")) {
      assert.ok(Number.isInteger(call.options.limit) && call.options.limit >= 1);
      assert.ok(Number.isInteger(call.options.maxTimeMS) && call.options.maxTimeMS > 0);
    }
  });
});

describe("The routes: the session API has window=all and /count; the Fabric API tokens' routes are unchanged", () => {
  let s, server, url;
  const get = async (path) => { const res = await fetch(url + path); const text = await res.text(); let body = null; try { body = text ? JSON.parse(text) : null; } catch { body = null; } return { status: res.status, text, body }; };
  before(async () => {
    s = make();
    const app = express();
    const limiter = () => fabricLimiter({ perWindow: 100000 });
    const as = (who) => (req, res, next) => { req.fabricAccess = who; next(); };
    app.use("/session", as(A), fabricDataRouter({ service: s.service, advanced: true, values: s.values, logger: { error() {} }, limiter: limiter(), exportSlots: new ExportSlots(FABRIC_EXPORT_CAPS) }));
    app.use("/limited", as({ ...A, datasets: new Set(["sales"]) }), fabricDataRouter({ service: s.service, advanced: true, values: s.values, logger: { error() {} }, limiter: limiter() }));
    app.use("/token", as(TOKEN), fabricDataRouter({ service: s.service, logger: { error() {} }, limiter: limiter(), exportSlots: new ExportSlots(FABRIC_EXPORT_CAPS) }));
    server = await new Promise((resolve) => { const srv = app.listen(0, "127.0.0.1", () => resolve(srv)); });
    url = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => { await new Promise((resolve) => server.close(resolve)); await s.close(); });

  test("session: /records?window=all and /count answer for every dataset", async () => {
    for (const name of NAMES) {
      const page = await get(`/session/${name}/records?window=all&limit=200`);
      assert.equal(page.status, 200, page.text);
      assert.deepEqual(page.body.items.map((i) => i.id), expectedOrder(name, s.sets[name].served, "desc").map(hex));
      assert.deepEqual(Object.keys(page.body), ["dataset", "mode", "fields", "items", "pagination", "window", "sort", "access", "appliedFilter", "orderBy", "searchField"]);
      assert.deepEqual(Object.keys(page.body.pagination), ["limit", "hasMore", "nextCursor", "complete", "window", "windowIsDefault", "phase"]);
      assert.deepEqual(page.body.window, { field: DATASETS[name].dateField, dateFrom: null, dateTo: null, defaulted: false, all: true });
      const count = await get(`/session/${name}/count?window=all`);
      assert.equal(count.status, 200, count.text);
      assert.equal(count.body.dataset, name);
      assert.ok(["exact", "estimate"].includes(count.body.kind));
      assert.ok(count.body.total >= s.sets[name].served.length);
    }
    const bad = await get("/session/sales/records?window=all&dateFrom=2026-01-01");
    assert.deepEqual([bad.status, bad.body.error.code], [400, "VALIDATION_ERROR"]);
    const limit = await get("/session/sales/records?window=all&limit=201");
    assert.deepEqual([limit.status, limit.body.error.message], [400, "limit must be a whole number from 1 to 200."], "the request limit is unchanged");
  });

  test("session: /count has the permission rules of /records (unknown dataset 404, a dataset not granted 403, the ledger not revealed 404)", async () => {
    assert.equal((await get("/session/nothing/count?window=all")).status, 404);
    for (const path of ["/records?window=all", "/count?window=all"]) {
      const denied = await get(`/limited/inventory${path}`);
      assert.deepEqual([denied.status, denied.body.error.code], [403, "INSUFFICIENT_SCOPE"], path);
      const hidden = await get(`/limited/customerLedger${path}`);
      assert.deepEqual([hidden.status, hidden.body.error.code], [404, "NOT_FOUND"], path);
      assert.equal((await get(`/limited/sales${path}`)).status, 200);
    }
    const unknown = await get("/session/sales/count?window=all&nope=1");
    assert.deepEqual([unknown.status, unknown.body.error.code], [400, "VALIDATION_ERROR"]);
  });

  test("session: the export and the value lists don't take window (unchanged)", async () => {
    for (const path of ["/sales/export?window=all", "/sales/values?field=Company&window=all", "/salesOrders/export?window=all"]) {
      const res = await get(`/session${path}`);
      assert.equal(res.status, 400, path);
      assert.equal(res.body.error.code, "VALIDATION_ERROR");
      assert.match(res.text, /Unknown parameter/);
      assert.match(res.text, /window/);
    }
    // And both still answer without it.
    assert.equal((await fetch(`${url}/session/receivingReport/export`)).status, 200);
    assert.equal((await get("/session/sales/values?field=Company")).status, 200);
  });

  test("token API: window is an unknown parameter, /count does not exist, and the default list is exactly as before", async () => {
    for (const name of NAMES) {
      const refused = await get(`/token/${name}/records?window=all`);
      assert.deepEqual([refused.status, refused.body.error.code, refused.body.error.message], [400, "VALIDATION_ERROR", "Unknown parameter \"window\"."], name);
      const count = await get(`/token/${name}/count`);
      assert.equal(count.status, 404, "no such path under the token routes");
      assert.equal((await get(`/token/${name}/count?window=all`)).status, 404);
      // The no-parameter list: the default 100-row page of the default window, with exactly the earlier keys, in their order.
      const first = await get(`/token/${name}/records`);
      const again = await get(`/token/${name}/records`);
      assert.equal(first.status, 200, first.text);
      assert.equal(first.text, again.text, "byte for byte the same answer");
      assert.deepEqual(Object.keys(first.body), ["dataset", "mode", "fields", "items", "pagination", "window", "sort", "access"]);
      assert.deepEqual(Object.keys(first.body.pagination), ["limit", "hasMore", "nextCursor", "complete", "window", "windowIsDefault"]);
      assert.equal(first.body.pagination.limit, 100);
      assert.equal(first.body.pagination.windowIsDefault, true);
      assert.deepEqual(Object.keys(first.body.window), ["field", "dateFrom", "dateTo", "defaulted"]);
      assert.equal(first.body.window.defaulted, true);
      // It is what the service answers without any of the new options, and the same rows as the session's default list.
      assert.deepEqual(first.body, JSON.parse(JSON.stringify(await s.service.listRecords(name, {}, { ...TOKEN, cost: false, customerLedgerSensitive: false, purchaseOrdersSensitive: false, receivingReportSensitive: false, issuanceSensitive: false, actorId: undefined }))));
      const session = await get(`/session/${name}/records`);
      assert.deepEqual(first.body.items, session.body.items);
      assert.deepEqual(first.body.window, session.body.window);
      // A token cursor keeps its form: { b, v } (no time, no phase), at most 512 characters.
      const paged = await get(`/token/${name}/records?dateFrom=2026-03-01&dateTo=2026-03-31&limit=2`);
      assert.equal(paged.status, 200);
      const cursor = paged.body.pagination.nextCursor;
      assert.ok(cursor && cursor.length <= 512);
      assert.deepEqual(Object.keys(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))), ["b", "v"]);
      assert.equal((await get(`/token/${name}/records?dateFrom=2026-03-01&dateTo=2026-03-31&limit=2&cursor=${cursor}`)).status, 200);
    }
  });
});
