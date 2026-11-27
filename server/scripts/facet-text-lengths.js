#!/usr/bin/env node
// READ-ONLY check for review 12 I2 (Quick filter counts and long migrated text): per board with more than MIN_RECORDS records
// (the boards whose Quick counts come from the server), the longest value of each text-like column, in characters, and how many
// records hold a value longer than the 500 characters a Quick count returns whole. It only READS and prints board IDs, column keys,
// column types, counts and lengths: never a value, a board or column name, or a connection string.
//
// SPEC FOR LATER APPROVAL: written for review 12, NOT run against production. A production run needs the owner's explicit
// approval (use the mongosh query below under that approval; the script itself only connects to a loopback MongoDB).
//
//   node scripts/facet-text-lengths.js --uri mongodb://127.0.0.1:27017 --db jarc_migration_test_x [--min 2000]     loopback only
//
// The same check as a mongosh query (read-only), for an approved production check:
//   const TYPES = ["text", "email", "phone", "link", "number"];
//   db.boards.find({}, { _id: 1, publicId: 1, columns: 1 }).forEach((b) => {
//     const n = db.records.countDocuments({ boardId: b._id }); if (n <= 2000) return;
//     const cols = (b.columns || []).filter((c) => TYPES.includes(c.type));
//     cols.forEach((c) => {
//       const p = "$values." + c.key, s = { $convert: { input: p, to: "string", onError: "", onNull: "" } };
//       const [r] = db.records.aggregate([{ $match: { boardId: b._id } }, { $project: { l: { $cond: [{ $isArray: p }, { $max: { $map: { input: p, in: { $strLenCP: { $convert: { input: "$$this", to: "string", onError: "", onNull: "" } } } } } }, { $strLenCP: s }] } } },
//         { $group: { _id: null, max: { $max: "$l" }, over500: { $sum: { $cond: [{ $gt: ["$l", 500] }, 1, 0] } }, over10000: { $sum: { $cond: [{ $gt: ["$l", 10000] }, 1, 0] } } } }], { maxTimeMS: 30000 }).toArray();
//       printjson({ board: b._id, publicId: b.publicId, records: n, column: c.key, type: c.type, maxLength: r ? r.max : 0, over500: r ? r.over500 : 0, over10000: r ? r.over10000 : 0 });
//     });
//   });
// Cost: one projected boards read, one countDocuments per board (index board_position), and one aggregation per text-like column of
// each large board (reads that board's records once per column; bounded by maxTimeMS). Run it off-peak.
"use strict";

const TEXT_TYPES = Object.freeze(["text", "email", "phone", "link", "number"]);
const WHOLE = 500; // the longest value a Quick count returns whole (domain/record-facets.js VALUE_MAX)

const asString = (expr) => ({ $convert: { input: expr, to: "string", onError: "", onNull: "" } });
// A cell's length in characters; a list cell: its longest entry.
const lengthOf = (path) => ({ $cond: [{ $isArray: path }, { $max: { $map: { input: path, in: { $strLenCP: asString("$$this") } } } }, { $strLenCP: asString(path) }] });

// db: a connected database. Returns [{ boardId, publicId, records, column, type, maxLength, over500, over10000 }].
async function textLengths(db, { minRecords = 2000, maxTimeMS = 30000 } = {}) {
  const boards = await db.collection("boards").find({}, { projection: { _id: 1, publicId: 1, columns: 1 } }).toArray();
  const rows = [];
  for (const b of boards) {
    const records = await db.collection("records").countDocuments({ boardId: b._id }, { maxTimeMS });
    if (records <= minRecords) continue;
    for (const c of (b.columns || []).filter((x) => TEXT_TYPES.includes(x.type) && typeof x.key === "string")) {
      const [r] = await db.collection("records").aggregate([
        { $match: { boardId: b._id } },
        { $project: { l: lengthOf(`$values.${c.key}`) } },
        { $group: { _id: null, max: { $max: "$l" }, over500: { $sum: { $cond: [{ $gt: ["$l", WHOLE] }, 1, 0] } }, over10000: { $sum: { $cond: [{ $gt: ["$l", 10000] }, 1, 0] } } } }
      ], { maxTimeMS }).toArray();
      rows.push({ boardId: b._id.toHexString(), publicId: b.publicId ?? null, records, column: c.key, type: c.type, maxLength: r?.max || 0, over500: r?.over500 || 0, over10000: r?.over10000 || 0 });
    }
  }
  return rows;
}

async function main(argv) {
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const uri = arg("--uri"), dbName = arg("--db"), min = arg("--min") === undefined ? 2000 : Number(arg("--min"));
  if (!uri || !dbName || !Number.isInteger(min) || min < 0) throw new Error("Usage: --uri mongodb://127.0.0.1:<port> --db <name> [--min 2000]");
  // Loopback only: production needs the owner's approval (use the mongosh query above under that approval).
  if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?(\?.*)?$/.test(uri)) throw new Error("Refused: this script only connects to a loopback MongoDB.");
  const { MongoClient } = require("mongodb");
  const client = new MongoClient(uri, { readPreference: "secondaryPreferred" });
  try {
    await client.connect();
    const rows = await textLengths(client.db(dbName), { minRecords: min });
    console.log(JSON.stringify({ boards: new Set(rows.map((r) => r.boardId)).size, columns: rows.length, longest: rows.reduce((m, r) => Math.max(m, r.maxLength), 0), rows }, null, 2));
  } finally { await client.close(); }
}

if (require.main === module) main(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });

module.exports = { textLengths, TEXT_TYPES };
