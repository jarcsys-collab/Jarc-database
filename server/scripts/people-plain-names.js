#!/usr/bin/env node
// READ-ONLY check for review 12 minor 3 ("My records" now matches People cells by user ID only): per board, how many records hold
// at least one People entry that is NOT a user reference ("user:<24 hex>"), for instance a plain name, initials or an email kept from
// before People cells named users. Those entries never match "Me". It only READS and prints board IDs, column keys and counts:
// never a cell value, a name, or a connection string.
//
// SPEC FOR LATER APPROVAL: written for review 12, NOT run against production. A production run needs the owner's explicit
// approval (use the mongosh query below under that approval; the script itself only connects to a loopback MongoDB).
//
//   node scripts/people-plain-names.js --uri mongodb://127.0.0.1:27017 --db jarc_migration_test_x     loopback only
//
// The same check as a mongosh query (read-only), for an approved production check:
//   db.boards.find({}, { _id: 1, publicId: 1, columns: 1 }).forEach((b) => {
//     (b.columns || []).filter((c) => c.type === "owner").forEach((c) => {
//       const p = "values." + c.key, ref = /^user:[0-9a-f]{24}$/;
//       const plain = db.records.countDocuments({ boardId: b._id, [p]: { $exists: true, $nin: ["", null, []], $not: ref } }, { maxTimeMS: 30000 });
//       const mixed = db.records.countDocuments({ boardId: b._id, $and: [{ [p]: ref }, { [p]: { $elemMatch: { $not: ref, $nin: ["", null] } } }] }, { maxTimeMS: 30000 });
//       if (plain || mixed) printjson({ board: b._id, publicId: b.publicId, column: c.key, onlyPlain: plain, mixed });
//     });
//   });
// Cost: one projected boards read, two countDocuments per People column (each reads that board's records; bounded by maxTimeMS).
"use strict";

const REF = /^user:[0-9a-f]{24}$/;

// db: a connected database. Returns [{ boardId, publicId, column, onlyPlain, mixed }] for People columns with plain entries.
//   onlyPlain: records whose People cell has entries and none of them is a user reference
//   mixed:     records with both a user reference and another, non-empty entry (a list cell)
async function plainPeople(db, { maxTimeMS = 30000 } = {}) {
  const boards = await db.collection("boards").find({}, { projection: { _id: 1, publicId: 1, columns: 1 } }).toArray();
  const rows = [];
  for (const b of boards) {
    for (const c of (b.columns || []).filter((x) => x.type === "owner" && typeof x.key === "string")) {
      const p = `values.${c.key}`, records = db.collection("records");
      const onlyPlain = await records.countDocuments({ boardId: b._id, [p]: { $exists: true, $nin: ["", null, []], $not: REF } }, { maxTimeMS });
      const mixed = await records.countDocuments({ boardId: b._id, $and: [{ [p]: REF }, { [p]: { $elemMatch: { $not: REF, $nin: ["", null] } } }] }, { maxTimeMS });
      if (onlyPlain || mixed) rows.push({ boardId: b._id.toHexString(), publicId: b.publicId ?? null, column: c.key, onlyPlain, mixed });
    }
  }
  return rows;
}

async function main(argv) {
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const uri = arg("--uri"), dbName = arg("--db");
  if (!uri || !dbName) throw new Error("Usage: --uri mongodb://127.0.0.1:<port> --db <name>");
  if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?(\?.*)?$/.test(uri)) throw new Error("Refused: this script only connects to a loopback MongoDB.");
  const { MongoClient } = require("mongodb");
  const client = new MongoClient(uri, { readPreference: "secondaryPreferred" });
  try {
    await client.connect();
    const rows = await plainPeople(client.db(dbName));
    console.log(JSON.stringify({ boardsWithPlainEntries: new Set(rows.map((r) => r.boardId)).size, records: rows.reduce((n, r) => n + r.onlyPlain + r.mixed, 0), rows }, null, 2));
  } finally { await client.close(); }
}

if (require.main === module) main(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exitCode = 1; });

module.exports = { plainPeople };
