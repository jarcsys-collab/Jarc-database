#!/usr/bin/env node
// READ-ONLY check for review 12 I2 (Quick filter counts and long migrated text): per board with more than MIN_RECORDS records
// (the boards whose Quick counts come from the server), the longest value of each text-like column, in characters, and how many
// records hold a value longer than the 500 characters a Quick count returns whole. It only READS and prints board IDs, column keys,
// column types, counts and lengths: never a value, a board or column name, or a connection string.
//
// Check 1 of doc 13-PRODUCTION-READ-ONLY-CHECKS.md (exact commands, bounds and stop conditions there). Guard rails:
// scripts/lib/read-only-check.js (loopback only, or --production-read-only with JARC_READ_ONLY_CHECK_URI; every command watched).
//
//   node scripts/facet-text-lengths.js --uri mongodb://127.0.0.1:27017 --db jarc_migration_test_x [--min 2000] [--pause-ms 0]
//   node scripts/facet-text-lengths.js --production-read-only --db <name> [--min 2000] [--pause-ms 250]     (approved runs only)
//
// Commands, one at a time:
//   boards.find({}, projection { _id, publicId, columns.key, columns.type }, maxTimeMS 10000)                        once
//   records.countDocuments({ boardId }, maxTimeMS 5000)                                                              per board
//   records.aggregate([$match { boardId }, $project { l: length }, $group { max, over500, over10000 }], maxTimeMS 15000)
//                                                                                     per text-like column of a board over --min
"use strict";

const { runCheck, bounded, pause, argOf } = require("./lib/read-only-check");

const TEXT_TYPES = Object.freeze(["text", "email", "phone", "link", "number"]);
const WHOLE = 500; // the longest value a Quick count returns whole (domain/record-facets.js VALUE_MAX)
const BOUNDS = Object.freeze({ boards: 10000, count: 5000, lengths: 15000 });

const asString = (expr) => ({ $convert: { input: expr, to: "string", onError: "", onNull: "" } });
// A cell's length in characters; a list cell: its longest entry.
const lengthOf = (path) => ({ $cond: [{ $isArray: path }, { $max: { $map: { input: path, in: { $strLenCP: asString("$$this") } } } }, { $strLenCP: asString(path) }] });
const lengthPipeline = (boardId, key) => [
  { $match: { boardId } },
  { $project: { l: lengthOf(`$values.${key}`) } },
  { $group: { _id: null, max: { $max: "$l" }, over500: { $sum: { $cond: [{ $gt: ["$l", WHOLE] }, 1, 0] } }, over10000: { $sum: { $cond: [{ $gt: ["$l", 10000] }, 1, 0] } } } }
];

// db: a connected database. Returns [{ boardId, publicId, records, column, type, maxLength, over500, over10000 }].
async function textLengths(db, { minRecords = 2000, pauseMs = 0, bounds = BOUNDS } = {}) {
  const boards = await bounded("boards", bounds.boards, (maxTimeMS) => db.collection("boards").find({}, { projection: { _id: 1, publicId: 1, "columns.key": 1, "columns.type": 1 }, maxTimeMS }).toArray());
  const rows = [];
  for (const [i, b] of boards.entries()) {
    if (i) await pause(pauseMs);
    const records = await bounded(`count board ${i + 1}/${boards.length}`, bounds.count, (maxTimeMS) => db.collection("records").countDocuments({ boardId: b._id }, { maxTimeMS }));
    if (records <= minRecords) continue;
    for (const c of (b.columns || []).filter((x) => TEXT_TYPES.includes(x.type) && typeof x.key === "string")) {
      await pause(pauseMs);
      const [r] = await bounded(`lengths board ${i + 1}/${boards.length}`, bounds.lengths, (maxTimeMS) => db.collection("records").aggregate(lengthPipeline(b._id, c.key), { maxTimeMS }).toArray());
      rows.push({ boardId: b._id.toHexString(), publicId: b.publicId ?? null, records, column: c.key, type: c.type, maxLength: r?.max || 0, over500: r?.over500 || 0, over10000: r?.over10000 || 0 });
    }
  }
  return rows;
}

async function main(argv) {
  const min = argOf(argv, "--min") === undefined ? 2000 : Number(argOf(argv, "--min"));
  if (!Number.isInteger(min) || min < 0) { console.error("--min must be a whole number."); process.exitCode = 1; return null; }
  return runCheck(argv, async (db, { pauseMs }) => {
    const rows = await textLengths(db, { minRecords: min, pauseMs });
    return { check: "facet-text-lengths", boards: new Set(rows.map((r) => r.boardId)).size, columns: rows.length, longest: rows.reduce((m, r) => Math.max(m, r.maxLength), 0), columnsOver500: rows.filter((r) => r.over500 > 0).length, rows };
  });
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { textLengths, lengthPipeline, TEXT_TYPES, BOUNDS, main };
