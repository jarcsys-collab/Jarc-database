"use strict";
// Automatic "first group" for spreadsheet imports = the board's first ACTIVE (non-archived) group, as forms do since 8bb4217
// (form-service.js). Drives ImportJobService.runBatch directly with in-memory stubs: no MongoDB, no network, no server/.env.
//
// Reproduction (FAILS on 8bb4217, where the fallback was board.groups[0] even when archived):
//   - "new board: a line without a group heading goes to the first active group"
//   - "new board: every group archived means no groupId"
//   - "existing board: without a chosen group the fallback is the first active group"
//   - "new board: a heading group missing from the board falls back to the first active group"
// Pinned (also PASSES on 8bb4217): "new board: lines before any heading go to "Imported records" as previewed, ..."
//   (on 8bb4217 only because "Imported records" is groups[0]; after the fix it is matched by name)
// Pinned, unchanged behaviour (PASSES on 8bb4217 and after the fix):
//   - "new board: a line under a heading keeps its named group, even if archived"
//   - "new board: a board without groups saves records without a group"
//   - "existing board: an explicitly chosen groupId is kept even if archived"
//   - "existing board: a group named in the groupFrom column is kept even if archived"
//   (the existing-board path is unreachable through the routes, which allow only new-board imports; tested for consistency)
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { ImportJobService } = require("../src/services/import-job-service");

const workspaceId = new ObjectId();

function makeService() {
  const inserted = [];
  const records = {
    collection: {
      find: () => ({ toArray: async () => [] }),
      insertMany: async (docs) => { inserted.push(...docs); return { insertedCount: docs.length }; }
    },
    alignWorkspace: async () => {}
  };
  const repos = {
    records,
    boards: { workspaceOf: async () => ({ workspaceId }), findById: async () => null },
    users: { listActive: async () => [] },
    memberships: { listByWorkspace: async () => [] }
  };
  const connection = { db: { collection: () => ({ updateOne: async () => ({ matchedCount: 1 }), findOne: async () => null }) } };
  const service = new ImportJobService({ repos, connection, logger: { log() {}, warn() {}, error() {} } });
  return { service, inserted };
}

const board = (groups) => ({
  _id: new ObjectId(), workspaceId,
  columns: [{ key: "serial", label: "Item", type: "text" }, { key: "where", label: "Where", type: "text" }],
  groups
});
const g = (id, name, archived = false) => ({ id, name, ...(archived ? { archived: true } : {}) });

const newBoardJob = (breaks = []) => ({
  _id: new ObjectId(), target: "new-board", mapping: { serial: 0 }, dateOrder: "mdy", uniqueKey: null,
  basePosition: 0, nextBatch: 0, createdBy: new ObjectId(),
  structure: { skipLines: breaks.map((b) => b.line), breaks, headerLine: 1 }
});
const existingJob = (extra = {}) => ({
  _id: new ObjectId(), target: "existing-board", mapping: { serial: 0 }, dateOrder: "mdy", uniqueKey: null, everyone: true,
  basePosition: 0, nextBatch: 0, createdBy: new ObjectId(), ...extra
});

async function run(job, b, rows) {
  const { service, inserted } = makeService();
  const out = await service.runBatch(job, b, { rows });
  assert.deepEqual(out.errors, [], "no row is rejected");
  return inserted;
}

describe("automatic first group = first active group (imports)", () => {
  test("new board: a line without a group heading goes to the first active group", async () => {
    const docs = await run(newBoardJob(), board([g("g-a", "Alpha", true), g("g-b", "Beta"), g("g-c", "Gamma")]), [[2, ["Row one"]]]);
    assert.equal(docs.length, 1);
    assert.equal(docs[0].groupId, "g-b");
  });

  test("new board: a line under a heading keeps its named group, even if archived", async () => {
    // Line 2 is the "Alpha" heading (skipped); line 3 belongs to Alpha. Line 4 is the "Gamma" heading; line 5 belongs to Gamma.
    const breaks = [{ line: 2, name: "Alpha" }, { line: 4, name: "Gamma" }];
    const b = board([g("g-b", "Beta"), g("g-a", "Alpha", true), g("g-c", "Gamma")]);
    const docs = await run(newBoardJob(breaks), b, [[2, ["Alpha"]], [3, ["Row one"]], [4, ["Gamma"]], [5, ["Row two"]]]);
    assert.deepEqual(docs.map((d) => [d.values.serial, d.groupId]), [["Row one", "g-a"], ["Row two", "g-c"]]);
  });

  test("new board: lines before any heading go to \"Imported records\" as previewed, even if it was archived meanwhile", async () => {
    // The preview and the new board put these lines in "Imported records" (workbook-structure DEFAULT_GROUP): a named destination.
    const breaks = [{ line: 3, name: "Alpha" }];
    const b = board([g("g-i", "Imported records", true), g("g-a", "Alpha")]);
    const docs = await run(newBoardJob(breaks), b, [[2, ["Row one"]], [3, ["Alpha"]], [4, ["Row two"]]]);
    assert.deepEqual(docs.map((d) => [d.values.serial, d.groupId]), [["Row one", "g-i"], ["Row two", "g-a"]]);
  });

  test("new board: a heading group missing from the board falls back to the first active group", async () => {
    const breaks = [{ line: 2, name: "Renamed meanwhile" }];
    const b = board([g("g-a", "Alpha", true), g("g-b", "Beta")]);
    const docs = await run(newBoardJob(breaks), b, [[2, ["Renamed meanwhile"]], [3, ["Row one"]]]);
    assert.deepEqual(docs.map((d) => [d.values.serial, d.groupId]), [["Row one", "g-b"]]);
  });

  test("new board: every group archived means no groupId", async () => {
    const docs = await run(newBoardJob(), board([g("g-a", "Alpha", true), g("g-b", "Beta", true)]), [[2, ["Row one"]]]);
    assert.equal(docs.length, 1);
    assert.equal(docs[0].groupId, null);
  });

  test("new board: a board without groups saves records without a group", async () => {
    const docs = await run(newBoardJob(), board([]), [[2, ["Row one"]]]);
    assert.equal(docs.length, 1);
    assert.equal(docs[0].groupId, null);
  });

  test("existing board: without a chosen group the fallback is the first active group", async () => {
    const docs = await run(existingJob(), board([g("g-a", "Alpha", true), g("g-b", "Beta")]), [[2, ["Row one"]]]);
    assert.equal(docs[0].groupId, "g-b");
  });

  test("existing board: an explicitly chosen groupId is kept even if archived", async () => {
    const docs = await run(existingJob({ groupId: "g-a" }), board([g("g-a", "Alpha", true), g("g-b", "Beta")]), [[2, ["Row one"]]]);
    assert.equal(docs[0].groupId, "g-a");
  });

  test("existing board: a group named in the groupFrom column is kept even if archived", async () => {
    const b = board([g("g-b", "Beta"), g("g-a", "Alpha", true)]);
    const docs = await run(existingJob({ groupFrom: 1 }), b, [[2, ["Row one", "alpha"]], [3, ["Row two", ""]]]);
    assert.deepEqual(docs.map((d) => [d.values.serial, d.groupId]), [["Row one", "g-a"], ["Row two", "g-b"]]);
  });
});
