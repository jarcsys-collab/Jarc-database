#!/usr/bin/env node
// READ-ONLY check: does the cluster accept the allowDiskUse option on an aggregation (Quick filter counts send it; Atlas shared
// tiers have refused it)? ONE tiny Quick-count-shaped aggregation on ONE small board, bounded by maxTimeMS 2000. It prints only
// whether the option was accepted, the error code / code name when it wasn't, whether the app would then ask again without it
// (repositories/mongo/record-repository.js refusesDiskUse), how long it took, and two counts. Never a value or the connection string.
//
// Check 4 of doc 13-PRODUCTION-READ-ONLY-CHECKS.md. Guard rails: scripts/lib/read-only-check.js.
//
//   node scripts/flex-allow-disk-use-check.js --uri mongodb://127.0.0.1:27017 --db <name> --board <public ID>
//   node scripts/flex-allow-disk-use-check.js --production-read-only --db <name> --board <public ID>     (approved runs only)
//
// Commands, one at a time:
//   boards.findOne({ publicId }, projection { _id }, maxTimeMS 2000)
//   records.countDocuments({ boardId }, maxTimeMS 2000)                     refused (nothing more is read) over MAX_RECORDS records
//   records.aggregate(PIPELINE, { allowDiskUse: true, maxTimeMS: 2000 })                                                 once
"use strict";

const { runCheck, bounded, argOf, CheckAborted } = require("./lib/read-only-check");
const { refusesDiskUse } = require("../src/repositories/mongo/record-repository");

const MAX_TIME_MS = 2000;
const MAX_RECORDS = 500; // "one small board"
// The shape of a Quick count (domain/record-facets.js): the board's active records, a $facet with the total and one column's
// distinct values (here the group, present on every record), at most 21.
const pipeline = (boardId) => [
  { $match: { boardId, archived: false } },
  { $project: { groupId: 1 } },
  { $facet: { __total: [{ $group: { _id: null, n: { $sum: 1 } } }], groups: [{ $group: { _id: "$groupId", n: { $sum: 1 } } }, { $sort: { n: -1, _id: 1 } }, { $limit: 21 }] } }
];

// db, publicId → { accepted, records, code, codeName, appFallsBack, ms, total, distinctGroups }: whether the option was accepted,
// and non-sensitive totals. The board is found by its public ID only (one findOne; no scan or listing to discover one), and
// nothing is done to make the aggregation spill to disk (at most 500 records, one small $group of at most 21 groups).
async function allowDiskUseCheck(db, publicId) {
  const board = await bounded("board", MAX_TIME_MS, (maxTimeMS) => db.collection("boards").findOne({ publicId }, { projection: { _id: 1 }, maxTimeMS }));
  if (!board) throw new CheckAborted("board", { reason: "no board with that public ID" });
  const records = await bounded("count", MAX_TIME_MS, (maxTimeMS) => db.collection("records").countDocuments({ boardId: board._id }, { maxTimeMS }));
  if (records > MAX_RECORDS) throw new CheckAborted("count", { reason: `the board has more than ${MAX_RECORDS} records: choose a smaller one`, records });
  const started = Date.now();
  try {
    const [doc] = await db.collection("records").aggregate(pipeline(board._id), { allowDiskUse: true, maxTimeMS: MAX_TIME_MS }).toArray();
    return { accepted: true, records, code: null, codeName: null, appFallsBack: false, ms: Date.now() - started, total: doc?.__total?.[0]?.n || 0, distinctGroups: (doc?.groups || []).length };
  } catch (error) {
    const ms = Date.now() - started;
    if (error?.code === 50 || error?.codeName === "MaxTimeMSExpired") throw new CheckAborted("aggregate", { reason: "over its bound", code: 50, ms });
    // Refused: reported (code and code name only), not retried here. appFallsBack: the app would ask once more without the option.
    return { accepted: false, records, code: error?.code ?? null, codeName: error?.codeName ?? null, appFallsBack: refusesDiskUse(error), ms, total: null, distinctGroups: null };
  }
}

async function main(argv) {
  const publicId = Number(argOf(argv, "--board"));
  if (!Number.isInteger(publicId) || publicId < 1) { console.error("--board <public ID> (the number in the board's link) is required."); process.exitCode = 1; return null; }
  return runCheck(argv, async (db) => ({ check: "flex-allow-disk-use", ...(await allowDiskUseCheck(db, publicId)) }));
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { allowDiskUseCheck, pipeline, MAX_TIME_MS, MAX_RECORDS, main };
