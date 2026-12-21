// Fabric Data "all records": everything OUTSIDE the new feature answers exactly as before it, and asks the database exactly
// what it asked before. The Fabric API tokens' routes, and every session request without window=all (and without the new
// /count), are compared with a golden recorded from the accepted production commit 3f8c0a4, the commit before the change.
//
// The golden (tests/support/fabric-all-records-equivalence-golden.json):
//   - recorded on 2026-12-21 by tests/support/fabric-all-records-equivalence-record.js, which ran the cases of
//     tests/support/fabric-all-records-equivalence.js against an export of 3f8c0a4's server/src (`git archive 3f8c0a4 server/src`,
//     checked identical to the commit file by file) on the in-memory Fabric stand-in; recorded twice in separate processes with
//     the same result;
//   - holds, per case and in case order, two hashes (12 hex characters of SHA-256 each): what was answered (every page of the
//     list or the refusal with its status, code, words and details; for a route case the status, headers and body as sent) and
//     what was asked of the database (operation, collection, pipeline or filter, options, hint and limit of every call);
//   - holds no request, row or value: only those hashes, the number of cases and one hash of the case labels.
// The cases are the reviewer's differential probe of the change (2,130 service cases over the seven datasets, indexed and small
// mode, token and session, sensitive and not, the export's undated read) plus 427 cases through the routers over HTTP.
// Signed cursors are replaced before hashing (their key is made per process); every page they lead to is hashed.
// This test needs no .git folder, no database and no network. Synthetic data only.
//
// When it fails: a request outside the new feature changed its answer or its database calls. That is a regression unless the
// change is intended and approved; never re-record to make it pass (the recorder needs the 3f8c0a4 code, not today's).
// When the case list or the fixture changes on purpose, record again from 3f8c0a4 as the recorder's header says.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const eq = require("./support/fabric-all-records-equivalence");
const golden = require("./support/fabric-all-records-equivalence-golden.json");
const fabric = require("../src/fabric");
const { ExportSlots } = require("../src/routes/board-export");

const cases = eq.allCases();
const HASH = /^[0-9a-f]{12}\.[0-9a-f]{12}$/;

describe("Outside window=all nothing changed since 3f8c0a4 (golden of answers and database calls)", () => {
  let routes;
  before(async () => { routes = await eq.startRoutes(fabric, { exportSlots: () => new ExportSlots({ perCaller: 1000, global: 1000 }) }); });
  after(() => routes.close());

  test("the golden belongs to this case list: same cases, same order, from 3f8c0a4, and it tells answers apart", () => {
    assert.equal(golden.baseline, "3f8c0a4");
    assert.equal(golden.labels, eq.labelsHash(cases), "the case list (or the fixture it is built from) changed: record again from 3f8c0a4");
    const count = Object.values(cases).reduce((n, c) => n + c.service.length + c.routes.length, 0);
    assert.equal(golden.cases, count);
    assert.equal(count, 2557);
    assert.equal(Object.values(cases).reduce((n, c) => n + c.service.length, 0), 2130, "the reviewer's probe, case for case");
    assert.deepEqual(Object.keys(golden.hashes), eq.NAMES);
    const flat = [];
    for (const name of eq.NAMES) {
      assert.equal(golden.hashes[name].service.length, cases[name].service.length, name);
      assert.equal(golden.hashes[name].routes.length, cases[name].routes.length, name);
      flat.push(...golden.hashes[name].service, ...golden.hashes[name].routes);
    }
    assert.ok(flat.every((h) => HASH.test(h)), "only hashes");
    // Not one constant: hundreds of different answers and call shapes are told apart.
    assert.ok(new Set(flat.map((h) => h.split(".")[0])).size >= 500);
    assert.ok(new Set(flat.map((h) => h.split(".")[1])).size >= 200);
    // Nothing of the new feature is in the list for the session: no window parameter, no /count.
    for (const name of eq.NAMES) {
      for (const c of cases[name].service) if (c.optsNew?.allRecords) assert.equal("window" in c.params, false, c.label);
      // (The export and the value lists keep refusing `window`, as before: those two stay in the list.)
      for (const c of cases[name].routes) if (c.mount === "session") assert.equal(/\/count/.test(c.path) || /\/records\?.*window=/.test(c.path), false, c.label);
    }
  });

  for (const name of eq.NAMES) {
    test(`${name}: the service answers and queries exactly as 3f8c0a4 did (token, session without window=all, the export's undated read)`, async () => {
      const different = [];
      for (const [i, c] of cases[name].service.entries()) {
        const got = await eq.runServiceCase(fabric, c, "new"), want = golden.hashes[name].service[i];
        if (got !== want) different.push(`${c.label}: ${got.split(".")[0] !== want.split(".")[0] ? "ANSWER" : ""}${got.split(".")[1] !== want.split(".")[1] ? " DATABASE CALLS" : ""}`);
      }
      assert.deepEqual(different, [], `${different.length} of ${cases[name].service.length} cases differ from 3f8c0a4`);
    });

    test(`${name}: the routes answer byte for byte as 3f8c0a4 did (the Fabric API tokens' mount; the session mount without window=all and /count)`, async () => {
      const different = [];
      for (const [i, c] of cases[name].routes.entries()) {
        const got = await eq.runRouteCase(routes, c), want = golden.hashes[name].routes[i];
        if (got !== want) different.push(`${c.label}: ${got.split(".")[0] !== want.split(".")[0] ? "ANSWER" : ""}${got.split(".")[1] !== want.split(".")[1] ? " DATABASE CALLS" : ""}`);
      }
      assert.deepEqual(different, [], `${different.length} of ${cases[name].routes.length} cases differ from 3f8c0a4`);
    });
  }

  test("the comparison can fail: the same request with the new feature on (window=all) does not reproduce the golden", async () => {
    const i = cases.sales.service.findIndex((c) => c.access === "session" && c.optsNew?.allRecords && Object.keys(c.params).length === 0 && c.scan === 0);
    assert.ok(i >= 0);
    const c = cases.sales.service[i];
    assert.equal(await eq.runServiceCase(fabric, c, "new"), golden.hashes.sales.service[i]);
    assert.notEqual(await eq.runServiceCase(fabric, { ...c, params: { window: "all" } }, "new"), golden.hashes.sales.service[i]);
    assert.notEqual(await eq.runServiceCase(fabric, { ...c, params: { limit: "99" } }, "new"), golden.hashes.sales.service[i]);
  });
});
