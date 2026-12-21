// Fabric Data "all records" (session API: /records?window=all and /count): the cases the independent review asked to pin, next
// to tests/fabric-all-records.test.js.
//   - an ARRAY in the date field: no crash, and never "complete" with a row missing (the stand-in follows MongoDB's array rules);
//   - a position that can't be carried in a cursor: the page says so (cursorTooLong) and never claims to be complete;
//   - /count is inside the router's rate limit, sharing ONE budget per person with /records, and its refusal carries Retry-After;
//   - /count refuses a filter, an order or a search on a sensitive field exactly as /records does, before any database call.
// Service and router tests on the Fabric fake (tests/support/fabric-fake.js): never a database connection, synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { ObjectId } = require("mongodb");
const { createFabricData, fabricDataRouter, fabricLimiter } = require("../src/fabric");
const { DATASETS } = require("../src/fabric/datasets");
const { loadConfig } = require("../src/config");
const { entraEnv } = require("./helpers");
const { NAMES, SETS, rowsFor, buildClient, expectedOrder } = require("./support/fabric-all-records-fixture");

const NOW = new Date("2026-06-15T03:00:00Z");
const ALL_OPTS = { advanced: true, allRecords: true };
const access = (actorId, extra = {}) => ({ datasets: new Set(NAMES), sensitive: false, via: "session", actorId, ...extra });
const A = access("user-a"), B = access("user-b");
const hex = (doc) => doc._id.toHexString();
const filterOf = (...items) => Buffer.from(JSON.stringify({ v: 1, op: "and", items })).toString("base64url");
const refusalOf = async (promise) => { try { await promise; return null; } catch (error) { return { status: error.status, code: error.code, message: error.message, details: error.details ?? null }; } };

function make({ overrides = {}, env = {} } = {}) {
  const { client, sets } = buildClient(overrides);
  const config = loadConfig(entraEnv({ JARC_FEATURE_FABRIC_DATA: "true", FABRIC_MONGODB_URI: "mongodb://fabric.invalid", FABRIC_MONGODB_DB_NAME: "FabricTestDb", FABRIC_UNINDEXED_SCAN_MAX: "0", FABRIC_MAX_WINDOW_ROWS: "1000", ...env })).fabricData;
  return { ...createFabricData({ config, logger: { warn() {}, error() {} }, createClient: () => client, now: () => NOW }), client, sets };
}
// The fixture of one dataset plus extra rows that copy a served row and put `values` in the date field.
function withDateValues(name, values) {
  const base = rowsFor(name), f = DATASETS[name].dateField;
  const extra = values.map((value, i) => { const doc = { ...base.served[i], _id: new ObjectId() }; doc[f] = value; return doc; });
  return { docs: [...base.all, ...extra], served: [...base.served, ...extra], extra };
}
async function walk(s, name, params, who = A) {
  const pages = [];
  let cursor;
  for (let guard = 0; guard < 500; guard += 1) {
    const page = await s.service.listRecords(name, { ...params, ...(cursor ? { cursor } : {}) }, who, ALL_OPTS);
    pages.push(page);
    cursor = page.pagination.nextCursor;
    if (!cursor) return pages;
  }
  throw new Error("the list never ended");
}

describe("window=all: an array in the date field", () => {
  // The phases are ranges of ONE value a row (service.js allRecordsPhases); an array is the one value they can't partition, and
  // the source (typed Fabric columns) is not known to write one. The stand-in follows MongoDB here (tests/support/fabric-fake.js):
  // a query matches an array when ANY element satisfies each operator, a sort takes its lowest (up) or highest (down) element,
  // and $expr compares it as ONE value. So a row whose array holds a date is in the dated range (with dates on both sides of
  // 1900, in the placeholder range too), it can be served MORE THAN ONCE, and its place in the order is not a position a cursor
  // can continue from. What is pinned, at every page size and in both directions:
  //   - nothing crashes and the list ends;
  //   - a list that ends "complete" returned EVERY row at least once (array rows included) and no other row twice;
  //   - a list that can't go on says so: the page that ENDS on an array row has hasMore true, nextCursor null, cursorTooLong
  //     true, complete false (the rows after it can't be reached at that page size; a larger page can);
  //   - whatever was returned before that is right: no other row twice, and the other rows in the list's order with none skipped.
  // (Before this was fixed, a page ending on an array row made a cursor that carried the array; the next page's comparison
  // then skipped the rest of the phase, and the list still ended "complete". And going up, an array row was never matched after
  // the first page of its phase.)
  // The real-database test (fabric-all-records-real-mongo.test.js, "an array in the date field") asserts the same on a server.
  const ARRAYS = () => [[new Date("2020-01-01T00:00:00Z"), new Date("1800-01-01T00:00:00Z")], [new Date("2026-03-10T00:00:00Z")], [new Date("1800-01-01T00:00:00Z")], ["a"], [], [null]];
  const STOPPED = (limit, phase) => ({ limit, hasMore: true, nextCursor: null, cursorTooLong: true, complete: false, window: null, windowIsDefault: false, phase });

  for (const name of ["sales", "purchaseOrders", "receivingReport", "issuance"]) {
    for (const dir of ["desc", "asc"]) {
      for (const limit of [1, 2, 3, 10, 50, 200]) {
        test(`${name} ${dir}, ${limit} a page: no crash; never "complete" with a row missing; a page that ends on an array row says the list can't go on`, async () => {
          const set = withDateValues(name, ARRAYS());
          const s = make({ overrides: { [name]: { docs: set.docs, served: set.served } } });
          try {
            const f = DATASETS[name].dateField;
            const pages = await walk(s, name, { window: "all", dir, limit: String(limit), fields: f });
            const ids = pages.flatMap((p) => p.items.map((i) => i.id));
            const arrayIds = new Set(set.extra.map(hex));
            const others = ids.filter((id) => !arrayIds.has(id));
            const expectedOthers = expectedOrder(name, set.served.filter((doc) => !arrayIds.has(hex(doc))), dir).map(hex);
            assert.equal(new Set(others).size, others.length, "no other row twice");
            assert.deepEqual(others, expectedOthers.slice(0, others.length), "the other rows in order, none skipped up to where the list stopped");
            assert.ok(ids.every((id) => arrayIds.has(id) || expectedOthers.includes(id)), "no row added");
            const last = pages.at(-1);
            if (last.pagination.complete) {
              assert.deepEqual(last.pagination, { limit, hasMore: false, nextCursor: null, complete: true, window: null, windowIsDefault: false, phase: "undated" });
              assert.deepEqual(set.served.map(hex).filter((id) => !ids.includes(id)), [], "complete: no row missing, array rows included");
            } else {
              assert.deepEqual(last.pagination, STOPPED(limit, last.pagination.phase));
              assert.ok(arrayIds.has(last.items.at(-1).id), "it stopped on an array row, and only there");
            }
            for (const page of pages) {
              // Every page that ends on an array row with more to come stops there; no cursor ever carries an array.
              if (page.pagination.hasMore && arrayIds.has(page.items.at(-1).id)) assert.deepEqual(page.pagination, STOPPED(limit, page.pagination.phase));
              if (page.pagination.nextCursor) assert.equal(JSON.parse(Buffer.from(page.pagination.nextCursor, "base64url").toString("utf8")).v.some((v) => typeof v?.x === "string" && v.x.startsWith("[")), false);
              for (const item of page.items) if (arrayIds.has(item.id)) assert.ok(Array.isArray(item.values[f]), "the value as stored, as JSON carries it");
            }
            // One page holds the whole list (no cursor involved): complete, everything there.
            if (limit === 200) assert.equal(last.pagination.complete, true);
            // The count still answers (it never reads the date field without a window).
            assert.ok(["exact", "estimate"].includes((await s.service.countRecords(name, { window: "all" }, A)).kind));
          } finally { await s.close(); }
        });
      }
    }
  }

  // Any other value a cursor has not been shown to carry exactly (a regular expression, binary data, a BSON timestamp) is
  // treated the same way: the page that ends on it stops the list honestly; a page that holds the whole list is complete.
  const { Binary, Timestamp, BSONRegExp } = require("mongodb");
  for (const [label, value] of [["a regular expression", () => new BSONRegExp("^a", "i")], ["binary data", () => new Binary(Buffer.from("synthetic"))], ["a timestamp", () => new Timestamp({ t: 5, i: 1 })]]) {
    for (const dir of ["desc", "asc"]) {
      test(`sales ${dir}: ${label} in the date field: one row a page never ends "complete" with a row missing`, async () => {
        const set = withDateValues("sales", [value()]);
        const odd = hex(set.extra[0]);
        const s = make({ overrides: { sales: { docs: set.docs, served: set.served } } });
        try {
          const pages = await walk(s, "sales", { window: "all", dir, limit: "1", fields: "invoice_date" });
          const ids = pages.flatMap((p) => p.items.map((i) => i.id)), last = pages.at(-1);
          assert.equal(new Set(ids).size, ids.length, "no row twice");
          if (last.pagination.complete) assert.deepEqual([...ids].sort(), set.served.map(hex).sort());
          else { assert.deepEqual(last.pagination, STOPPED(1, "undated")); assert.equal(last.items[0].id, odd); }
          const at = pages.findIndex((p) => p.items[0]?.id === odd);
          assert.ok(at >= 0, "the row is reached");
          if (pages[at].pagination.hasMore) assert.deepEqual(pages[at].pagination, STOPPED(1, "undated"));
          const whole = await walk(s, "sales", { window: "all", dir, limit: "200", fields: "invoice_date" });
          assert.equal(whole.at(-1).pagination.complete, true);
          assert.deepEqual(whole.flatMap((p) => p.items.map((i) => i.id)).sort(), set.served.map(hex).sort());
        } finally { await s.close(); }
      });
    }
  }
});

describe("window=all: an array in a sort key that is NOT the date (the company, a document number, a line number)", () => {
  // The same hazard one key further on: among rows of ONE date, the keyset's $expr compares the next key as one value while
  // the sort places an array by one of its elements, so a row whose company is ["AA"], [] or [null] was dropped from every
  // later page of its date without having been returned, and the list still ended "complete". Now such a row stays matched
  // (repository.js afterInOrder / filter-compile.js keysetExpr { arrayKeys }: every sort key but _id), a page that ends on it
  // stops the list honestly (allRecordsPosition), and every list ends: each cursor is the position of a row placed by plain
  // values, strictly after the cursor before it.
  const STOPPED = (limit, phase) => ({ limit, hasMore: true, nextCursor: null, cursorTooLong: true, complete: false, window: null, windowIsDefault: false, phase });
  const VALUES = () => [["AA"], [], [null], [["AA"]], ["CO-A", "ZZ"]];
  const DAY = "2026-03-10T00:00:00.000Z";
  // The fixture plus, on one date and among the undated rows: four rows that differ only in _id (a tie group larger than the
  // small pages) and one row per array value in `key`.
  function withKeyArrays(name, key) {
    const base = rowsFor(name), f = DATASETS[name].dateField;
    const dated = base.served.find((doc) => doc[f] instanceof Date && doc[f].toISOString() === DAY), undatedRow = base.served.find((doc) => doc[f] === null);
    const fill = [], odd = [];
    for (const tpl of [dated, undatedRow]) {
      for (let i = 0; i < 4; i += 1) fill.push({ ...tpl, _id: new ObjectId() });
      for (const value of VALUES()) odd.push({ ...tpl, _id: new ObjectId(), [key]: value });
    }
    return { docs: [...base.all, ...fill, ...odd], served: [...base.served, ...fill, ...odd], odd };
  }
  function check(name, set, dir, limit, pages, lastPhase = "undated") {
    const ids = pages.flatMap((p) => p.items.map((i) => i.id)), oddIds = new Set(set.odd.map(hex)), last = pages.at(-1);
    const others = ids.filter((id) => !oddIds.has(id));
    assert.equal(new Set(others).size, others.length, "no other row twice");
    if (lastPhase) {
      const expectedOthers = expectedOrder(name, set.served.filter((doc) => !oddIds.has(hex(doc))), dir).map(hex);
      assert.deepEqual(others, expectedOthers.slice(0, others.length), "the other rows in order, none skipped up to where the list stopped");
    }
    if (last.pagination.complete) {
      assert.equal(last.pagination.hasMore, false); assert.equal(last.pagination.nextCursor, null);
      assert.deepEqual(set.served.map(hex).filter((id) => !ids.includes(id)), [], "complete: no row missing, array rows included");
    } else {
      assert.deepEqual([last.pagination.hasMore, last.pagination.nextCursor, last.pagination.cursorTooLong, last.pagination.complete], [true, null, true, false]);
      assert.ok(oddIds.has(last.items.at(-1).id), "it stopped on an array row, and only there");
    }
    for (const page of pages) if (page.pagination.hasMore && oddIds.has(page.items.at(-1).id)) assert.equal(page.pagination.cursorTooLong, true, "no cursor is made from an array position");
    // Termination: every page with a cursor moved on to at least one row not seen before (so no page is served forever).
    const seen = new Set();
    for (const page of pages) { const fresh = page.items.filter((i) => !seen.has(i.id)).length; if (page.pagination.nextCursor) assert.ok(fresh >= 1, "a page with a cursor brought a new row"); for (const i of page.items) seen.add(i.id); }
    assert.ok(pages.length <= set.served.length + 1, `the list ends (${pages.length} pages for ${set.served.length} rows)`);
    return { ids, last, STOPPED };
  }

  for (const name of ["sales", "purchaseOrders", "issuance"]) {
    const ds = DATASETS[name], nonLead = ds.sorts[ds.defaultSort].keys.map(([k]) => k).filter((k) => k !== ds.dateField && k !== "_id");
    for (const key of nonLead) {
      for (const dir of ["desc", "asc"]) {
        test(`${name} ${dir}, arrays in ${key}: at 1, 2, 3, 5, 10, 50 and 200 a page the list ends, never "complete" with a row missing`, async () => {
          const set = withKeyArrays(name, key);
          const s = make({ overrides: { [name]: { docs: set.docs, served: set.served } } });
          try {
            for (const limit of [1, 2, 3, 5, 10, 50, 200]) {
              const pages = await walk(s, name, { window: "all", dir, limit: String(limit), fields: `${ds.dateField},${key}` });
              const { last } = check(name, set, dir, limit, pages);
              if (limit === 200) assert.equal(last.pagination.complete, true, "one page holds the whole list");
            }
          } finally { await s.close(); }
        });
      }
    }
  }

  // window=all in an order that is NOT led by the date (no phases): an arbitrary orderBy sorted in memory (small mode) and a
  // company-bound sort. The same rule: an array in a sort key is never a cursor position and never silently dropped.
  for (const name of ["sales", "issuance"]) {
    for (const dir of ["asc", "desc"]) {
      test(`${name}, window=all&orderBy=<text field>:${dir} (sorted in memory), arrays in that field: the list ends, never "complete" with a row missing`, async () => {
        const tag = SETS[name].tag, base = rowsFor(name);
        const odd = [["SYN-TAG-0003", "SYN-TAG-0030"], ["A"], [], [null]].map((value) => ({ ...base.served[5], _id: new ObjectId(), [tag]: value }));
        const set = { docs: [...base.all, ...odd], served: [...base.served, ...odd], odd };
        const s = make({ overrides: { [name]: { docs: set.docs, served: set.served, indexes: [{ v: 2, key: { _id: 1 }, name: "_id_" }] } }, env: { FABRIC_UNINDEXED_SCAN_MAX: "20000" } });
        try {
          for (const limit of [1, 2, 3, 5, 10, 50, 200]) {
            const pages = await walk(s, name, { window: "all", orderBy: `${tag}:${dir}`, limit: String(limit), fields: tag });
            const { last } = check(name, set, dir, limit, pages, null);
            if (limit === 200) assert.equal(last.pagination.complete, true);
          }
        } finally { await s.close(); }
      });
    }
  }
  for (const key of ["Document_No", "Line_No"]) {
    for (const dir of ["asc", "desc"]) {
      test(`purchaseOrders, window=all&sort=docNo&company= (${dir}), arrays in ${key}: the list ends, never "complete" with a row missing`, async () => {
        const base = rowsFor("purchaseOrders"), tpl = base.served.find((doc) => doc.Company === "CO-A");
        const fill = Array.from({ length: 4 }, () => ({ ...tpl, _id: new ObjectId() }));
        const odd = [["AA"], [], [null], [["AA"]], ["K-1", "ZZ"]].map((value) => ({ ...tpl, _id: new ObjectId(), [key]: value }));
        const docs = [...base.all, ...fill, ...odd], mine = [...base.served, ...fill, ...odd].filter((doc) => doc.Company === "CO-A");
        const s = make({ overrides: { purchaseOrders: { docs, served: [...base.served, ...fill, ...odd] } } });
        try {
          for (const limit of [1, 2, 3, 5, 10, 50, 200]) {
            const pages = await walk(s, "purchaseOrders", { window: "all", sort: "docNo", company: "CO-A", dir, limit: String(limit), fields: "Document_No,Line_No" });
            const { last } = check("purchaseOrders", { served: mine, odd }, dir, limit, pages, null);
            if (limit === 200) assert.equal(last.pagination.complete, true);
          }
        } finally { await s.close(); }
      });
    }
  }
});

describe("window=all: a position that can't be carried in a cursor", () => {
  // A date field holding a text of 450 characters: its value doesn't fit a cursor value (400 characters, validation.js), so no
  // cursor can be made for a page that ENDS on that row. The page then says so and is never "complete": the reader is not told
  // it has everything. A larger page (the row not last) continues normally. Honest limit, pinned: with a page size at which the
  // row is last on its page, the rows after it can't be reached through this list.
  for (const name of ["sales", "issuance"]) {
    for (const dir of ["desc", "asc"]) {
      test(`${name} ${dir}: the page that ends on it has hasMore true, nextCursor null, cursorTooLong true, complete false`, async () => {
        const set = withDateValues(name, ["x".repeat(450)]);
        const long = hex(set.extra[0]);
        const s = make({ overrides: { [name]: { docs: set.docs, served: set.served } } });
        try {
          const f = DATASETS[name].dateField;
          const expected = expectedOrder(name, set.served, dir).map(hex);
          const at = expected.indexOf(long);
          assert.ok(at > 0 && at < expected.length - 1, "rows before and after it");
          const pages = await walk(s, name, { window: "all", dir, limit: "1", fields: f });
          const ids = pages.flatMap((p) => p.items.map((i) => i.id));
          assert.deepEqual(ids, expected.slice(0, at + 1), "everything up to and including that row, in order, once");
          const last = pages.at(-1);
          assert.equal(last.items.at(-1).id, long);
          assert.deepEqual(last.pagination, { limit: 1, hasMore: true, nextCursor: null, cursorTooLong: true, complete: false, window: null, windowIsDefault: false, phase: "undated" });
          assert.ok(pages.slice(0, -1).every((p) => p.pagination.complete === false && !("cursorTooLong" in p.pagination) && typeof p.pagination.nextCursor === "string"));
          // A page size at which the row is not the last of its page: the whole list, complete, no flag.
          const whole = await walk(s, name, { window: "all", dir, limit: "200", fields: f });
          assert.deepEqual(whole.flatMap((p) => p.items.map((i) => i.id)), expected);
          assert.deepEqual(whole.at(-1).pagination, { limit: 200, hasMore: false, nextCursor: null, complete: true, window: null, windowIsDefault: false, phase: "undated" });
          // The count is independent of the position: it still states the dataset's size.
          const count = await s.service.countRecords(name, { window: "all" }, A);
          assert.ok(["exact", "estimate"].includes(count.kind) && count.total >= expected.length);
        } finally { await s.close(); }
      });
    }
  }
});

describe("window=all: NaN, Infinity and an invalid Date in the date field", () => {
  // A number is never a date: these rows are undated rows (MongoDB's { $gte: <date> } matches dates only). MongoDB orders NaN
  // below every other number and equal to itself, in an index and in the keyset's $expr alike, so the real walk places such a
  // row once. What the review saw (a NaN row missing from a list that said "complete") came from the in-memory stand-in, which
  // compared numbers by subtraction (NaN "equal" to every number); the stand-in now orders them as MongoDB does.
  // What the real code did do: a page ENDING on NaN or ±Infinity could make no cursor (cursorTooLong, never "complete"), which
  // left the rows after it unreachable at that page size. An all-records position now carries those numbers exactly
  // (service.js allRecordsPosition), so the list continues: every row once, at every page size, in both directions.
  for (const name of ["sales", "purchaseOrders", "issuance"]) {
    for (const dir of ["desc", "asc"]) {
      for (const limit of [1, 2, 3, 200]) {
        test(`${name} ${dir}, ${limit} a page: NaN, Infinity and -Infinity rows are served once, in MongoDB's order, and the list goes on after them`, async () => {
          const set = withDateValues(name, [NaN, Infinity, -Infinity, NaN, 0, -1, Infinity]);
          const s = make({ overrides: { [name]: { docs: set.docs, served: set.served } } });
          try {
            const f = DATASETS[name].dateField;
            const expected = expectedOrder(name, set.served, dir).map(hex);
            const pages = await walk(s, name, { window: "all", dir, limit: String(limit), fields: f });
            assert.deepEqual(pages.flatMap((p) => p.items.map((i) => i.id)), expected, "no row skipped, repeated or out of order");
            assert.ok(pages.every((p) => !("cursorTooLong" in p.pagination)), "every position is carried");
            assert.deepEqual(pages.at(-1).pagination, { limit, hasMore: false, nextCursor: null, complete: true, window: null, windowIsDefault: false, phase: "undated" });
            assert.ok(pages.slice(0, -1).every((p) => p.pagination.complete === false && p.items.length === limit));
            // As JSON carries them: a number that is not finite is null in the answer (never "NaN" text, never a crash).
            const shown = new Map(pages.flatMap((p) => p.items.map((i) => [i.id, i.values[f]])));
            assert.deepEqual(set.extra.map((doc) => shown.get(hex(doc))), [null, null, null, null, 0, -1, null]);
          } finally { await s.close(); }
        });
      }
    }
  }

  test("the cursor of a page that ends on NaN holds that very value and is still signed: it can't be moved or reused", async () => {
    const set = withDateValues("sales", [NaN]);
    const s = make({ overrides: { sales: { docs: set.docs, served: set.served } } });
    try {
      const expected = expectedOrder("sales", set.served, "asc").map(hex), at = expected.indexOf(hex(set.extra[0]));
      const page = await s.service.listRecords("sales", { window: "all", dir: "asc", limit: String(at + 1), fields: "invoice_date" }, A, ALL_OPTS);
      assert.equal(page.items.at(-1).id, hex(set.extra[0]));
      const parts = JSON.parse(Buffer.from(page.pagination.nextCursor, "base64url").toString("utf8"));
      assert.deepEqual(parts.v[0], { x: "{\"$numberDouble\":\"NaN\"}" });
      const next = await s.service.listRecords("sales", { window: "all", dir: "asc", limit: "5", fields: "invoice_date", cursor: page.pagination.nextCursor }, A, ALL_OPTS);
      assert.deepEqual(next.items.map((i) => i.id), expected.slice(at + 1, at + 6));
      const forged = Buffer.from(JSON.stringify({ ...parts, v: [{ x: "{\"$numberDouble\":\"Infinity\"}" }, ...parts.v.slice(1)] })).toString("base64url");
      assert.match((await refusalOf(s.service.listRecords("sales", { window: "all", dir: "asc", limit: "5", fields: "invoice_date", cursor: forged }, A, ALL_OPTS))).message, /cursor belongs to a different list/);
      assert.match((await refusalOf(s.service.listRecords("sales", { window: "all", dir: "asc", limit: "5", fields: "invoice_date", cursor: page.pagination.nextCursor }, B, ALL_OPTS))).message, /cursor belongs to a different list/);
    } finally { await s.close(); }
  });

  // An invalid Date is what the driver hands over for a stored date outside what JavaScript can hold (it can't be written
  // through the driver: that stores 1970-01-01). Its value is lost on reading, so no cursor can carry its position. The
  // stand-in places it below every date (an undated row, the first of the dates there). Pinned: its value is null in the answer,
  // nothing throws, a page that doesn't end on it is complete and exact, and a page that ends on it says so and is not "complete".
  for (const name of ["sales", "issuance"]) {
    test(`${name}: an invalid Date row never crashes the list; a page ending on it has cursorTooLong and is not complete`, async () => {
      const set = withDateValues(name, [new Date(NaN)]);
      const bad = hex(set.extra[0]);
      const s = make({ overrides: { [name]: { docs: set.docs, served: set.served } } });
      try {
        const f = DATASETS[name].dateField;
        for (const dir of ["desc", "asc"]) {
          const expected = expectedOrder(name, set.served, dir).map(hex), at = expected.indexOf(bad);
          const whole = await walk(s, name, { window: "all", dir, limit: "200", fields: f });
          assert.deepEqual(whole.flatMap((p) => p.items.map((i) => i.id)), expected);
          assert.equal(whole.at(-1).pagination.complete, true);
          assert.equal(whole[0].items.find((i) => i.id === bad).values[f], null);
          const small = await walk(s, name, { window: "all", dir, limit: "1", fields: f });
          const ids = small.flatMap((p) => p.items.map((i) => i.id));
          assert.deepEqual(ids, expected.slice(0, at + 1), "everything up to and including that row, once, in order");
          const last = small.at(-1).pagination;
          if (at === expected.length - 1) assert.deepEqual([last.hasMore, last.complete, "cursorTooLong" in last], [false, true, false], "the last row of the list: nothing follows it");
          else assert.deepEqual(last, { limit: 1, hasMore: true, nextCursor: null, cursorTooLong: true, complete: false, window: null, windowIsDefault: false, phase: "undated" });
        }
      } finally { await s.close(); }
    });
  }
});

describe("GET /:dataset/count is inside the router's rate limit and shares one budget per person with /records", () => {
  let s, server, url, clock;
  const get = async (path) => { const res = await fetch(url + path); const text = await res.text(); let body = null; try { body = text ? JSON.parse(text) : null; } catch { body = null; } return { status: res.status, text, body, headers: res.headers }; };
  before(async () => {
    s = make();
    clock = { t: 1_000_000 };
    // ONE limiter for both people, as app.js gives the session mount one: 4 requests a minute a person, on a clock the test moves.
    const limiter = fabricLimiter({ perWindow: 4, windowMs: 60 * 1000, now: () => clock.t });
    const app = express();
    const as = (who) => (req, res, next) => { req.fabricAccess = who; next(); };
    app.use("/a", as(A), fabricDataRouter({ service: s.service, advanced: true, values: s.values, logger: { error() {} }, limiter }));
    app.use("/b", as(B), fabricDataRouter({ service: s.service, advanced: true, values: s.values, logger: { error() {} }, limiter }));
    server = await new Promise((resolve) => { const srv = app.listen(0, "127.0.0.1", () => resolve(srv)); });
    url = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => { await new Promise((resolve) => server.close(resolve)); await s.close(); });

  test("429 RATE_LIMITED with Retry-After on /count once the person's budget is used (records and counts counted together); nothing is queried; another person is not affected", async () => {
    for (const path of ["/a/sales/records?window=all&limit=5", "/a/sales/count?window=all", "/a/inventory/records?limit=5", "/a/inventory/count?window=all"]) {
      assert.equal((await get(path)).status, 200, path);
      clock.t += 1000;
    }
    const sent = s.client.calls.length;
    for (const path of ["/a/sales/count?window=all", "/a/issuance/count?window=all&company=CO-A", "/a/sales/records?window=all", "/a/sales/count?nope=1", "/a/nothing/count"]) {
      const refused = await get(path);
      assert.deepEqual([refused.status, refused.body.error.code, refused.body.error.message], [429, "RATE_LIMITED", "Too many Fabric Data requests. Wait a few seconds and try again."], path);
      // The first of the four requests was at t0; 4 s later it leaves the minute in 56 s. The header says exactly that.
      assert.equal(refused.headers.get("retry-after"), "56", path);
      assert.equal(refused.headers.get("cache-control"), "no-store");
      assert.equal("total" in refused.body, false);
    }
    assert.equal(s.client.calls.length, sent, "a refused request reaches no database call");
    // Another person, same limiter: not affected.
    assert.equal((await get("/b/sales/count?window=all")).status, 200);
    // Too early (one second before the header's time): still refused, and the header counts down; refused tries don't extend it.
    clock.t += 55 * 1000;
    const early = await get("/a/sales/count?window=all");
    assert.deepEqual([early.status, early.headers.get("retry-after")], [429, "1"]);
    // At the time the header named: accepted again.
    clock.t += 1000;
    const later = await get("/a/sales/count?window=all");
    assert.equal(later.status, 200, later.text);
    assert.equal(later.body.dataset, "sales");
  });
});

describe("GET /:dataset/count and sensitive fields: the refusals of /records, before any database call", () => {
  let s, server, url;
  const SENSITIVE = [["sales", "landed_cost", "sensitive"], ["customerLedger", "User_ID", "customerLedgerSensitive"], ["purchaseOrders", "Buy_from_Contact", "purchaseOrdersSensitive"], ["receivingReport", "Assigned_User_ID", "receivingReportSensitive"], ["issuance", "REMARKS", "issuanceSensitive"]];
  before(async () => {
    s = make();
    const app = express();
    app.use("/session", (req, res, next) => { req.fabricAccess = A; next(); }, fabricDataRouter({ service: s.service, advanced: true, values: s.values, logger: { error() {} }, limiter: fabricLimiter({ perWindow: 100000 }) }));
    server = await new Promise((resolve) => { const srv = app.listen(0, "127.0.0.1", () => resolve(srv)); });
    url = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => { await new Promise((resolve) => server.close(resolve)); await s.close(); });

  test("a filter, an order, a search field or a field list naming a sensitive field: /count answers what /records answers (400, the field is unknown), for a reader without the permission", async () => {
    for (const [name, field] of SENSITIVE) {
      const requests = [
        [{ window: "all", filter: filterOf({ field, op: "eq", value: "x" }) }, "Unknown field in the filter."], [{ window: "all", filter: filterOf({ field, op: "isBlank" }) }, "Unknown field in the filter."],
        [{ filter: filterOf({ field, op: "contains", value: "x" }) }, "Unknown field in the filter."], [{ dateFrom: "2026-03-01", dateTo: "2026-03-31", filter: filterOf({ field, op: "eq", value: "x" }) }, "Unknown field in the filter."],
        [{ window: "all", orderBy: `${field}:asc` }, "Unknown field in orderBy."], [{ window: "all", searchField: field, q: "x" }, "searchField must be one of the schema's searchFields."], [{ window: "all", fields: field }, null]
      ];
      for (const [params, message] of requests) {
        const sent = s.client.calls.length;
        const list = await refusalOf(s.service.listRecords(name, params, A, ALL_OPTS)), count = await refusalOf(s.service.countRecords(name, params, A));
        assert.ok(list && count, `${name} ${JSON.stringify(Object.keys(params))}: both refuse`);
        assert.deepEqual(count, list, `${name}: the same status, code, words and details`);
        assert.deepEqual([count.status, count.code], [400, "VALIDATION_ERROR"]);
        if (message) {
          assert.equal(count.message, message);
          assert.equal(JSON.stringify(count).includes(field), false, "the refusal never names the field");
        } else {
          // A field list echoes the name the client sent, in the very words an invented name gets: it doesn't tell them apart.
          const invented = await refusalOf(s.service.countRecords(name, { ...params, fields: "zz_no_such_field" }, A));
          assert.match(count.message, /Unknown field/);
          assert.deepEqual({ ...count, message: count.message.replace(field, "zz_no_such_field") }, invented);
        }
        assert.equal(s.client.calls.length, sent, "refused before any database call");
      }
    }
  });

  test("the count of a list never depends on a sensitive field: with the permission the filter model still refuses those fields, exactly as /records does", async () => {
    for (const [name, field, flag] of SENSITIVE) {
      const own = access("user-a", { [flag]: true });
      const params = { window: "all", filter: filterOf({ field, op: "eq", value: "x" }) };
      const list = await refusalOf(s.service.listRecords(name, params, own, ALL_OPTS)), count = await refusalOf(s.service.countRecords(name, params, own));
      assert.deepEqual(count, list, name);
      assert.deepEqual([count?.status, count?.message], [400, "Unknown field in the filter."], name);
      // And asking for the field itself is allowed for its own permission on both (the count ignores the field list).
      assert.equal((await s.service.listRecords(name, { window: "all", fields: field, limit: "1" }, own, ALL_OPTS)).access.sensitive, true);
      assert.ok(["exact", "estimate"].includes((await s.service.countRecords(name, { window: "all", fields: field }, own)).kind));
    }
  });

  test("over HTTP: the same body from /count and /records", async () => {
    for (const [name, field] of SENSITIVE) {
      const query = `window=all&filter=${filterOf({ field, op: "eq", value: "x" })}`;
      const [list, count] = await Promise.all([fetch(`${url}/session/${name}/records?${query}`), fetch(`${url}/session/${name}/count?${query}`)]);
      const [listText, countText] = [await list.text(), await count.text()];
      assert.deepEqual([list.status, count.status], [400, 400], name);
      assert.equal(countText, listText, name);
      assert.equal(JSON.parse(countText).error.code, "VALIDATION_ERROR");
      assert.equal(countText.includes(field), false);
    }
  });
});
