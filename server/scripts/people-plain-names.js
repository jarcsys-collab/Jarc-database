#!/usr/bin/env node
// READ-ONLY check for review 12 minor 3 ("My records" now matches People cells by user ID only): per board, how many records hold
// at least one People entry that is NOT a user reference ("user:<24 hex>"), for instance a plain name, initials or an email kept from
// before People cells named users. Those entries never match "Me". It only READS and prints board IDs, column keys and counts:
// never a cell value, a name, a person's ID, or a connection string.
//
// Check 2 of doc 13-PRODUCTION-READ-ONLY-CHECKS.md (exact commands, bounds and stop conditions there). Guard rails:
// scripts/lib/read-only-check.js (loopback only, or --production-read-only with JARC_READ_ONLY_CHECK_URI; every command watched).
//
//   node scripts/people-plain-names.js --uri mongodb://127.0.0.1:27017 --db jarc_migration_test_x [--pause-ms 0]
//   node scripts/people-plain-names.js --production-read-only --db <name> [--pause-ms 250]     (approved runs only)
//
// Commands, one at a time:
//   boards.find({}, projection { _id, publicId, columns.key, columns.type }, maxTimeMS 10000)                        once
//   records.countDocuments({ boardId, values.<k>: { $exists, $nin: ["", null, []], $not: /^user:[0-9a-f]{24}$/ } }, maxTimeMS 10000)
//   records.countDocuments({ boardId, $and: [{ values.<k>: REF }, { values.<k>: { $elemMatch: { $not: REF, $nin: ["", null] } } }] },
//                          maxTimeMS 10000)                                                         both per People column
"use strict";

const { runCheck, bounded, pause } = require("./lib/read-only-check");

const REF = /^user:[0-9a-f]{24}$/;
const BOUNDS = Object.freeze({ boards: 10000, count: 10000 });
const plainQuery = (boardId, p) => ({ boardId, [p]: { $exists: true, $nin: ["", null, []], $not: REF } });
const mixedQuery = (boardId, p) => ({ boardId, $and: [{ [p]: REF }, { [p]: { $elemMatch: { $not: REF, $nin: ["", null] } } }] });

// db: a connected database. Returns [{ boardId, publicId, column, onlyPlain, mixed }] for People columns with plain entries.
//   onlyPlain: records whose People cell has entries and none of them is a user reference
//   mixed:     records with both a user reference and another, non-empty entry (a list cell)
async function plainPeople(db, { pauseMs = 0, bounds = BOUNDS } = {}) {
  const boards = await bounded("boards", bounds.boards, (maxTimeMS) => db.collection("boards").find({}, { projection: { _id: 1, publicId: 1, "columns.key": 1, "columns.type": 1 }, maxTimeMS }).toArray());
  const rows = [], records = db.collection("records");
  let columns = 0;
  for (const [i, b] of boards.entries()) {
    const people = (b.columns || []).filter((x) => x.type === "owner" && typeof x.key === "string");
    if (!people.length) continue;
    if (i) await pause(pauseMs);
    for (const c of people) {
      const p = `values.${c.key}`, step = `board ${i + 1}/${boards.length}`;
      columns += 1;
      const onlyPlain = await bounded(`plain ${step}`, bounds.count, (maxTimeMS) => records.countDocuments(plainQuery(b._id, p), { maxTimeMS }));
      const mixed = await bounded(`mixed ${step}`, bounds.count, (maxTimeMS) => records.countDocuments(mixedQuery(b._id, p), { maxTimeMS }));
      if (onlyPlain || mixed) rows.push({ boardId: b._id.toHexString(), publicId: b.publicId ?? null, column: c.key, onlyPlain, mixed });
    }
  }
  rows.peopleColumns = columns;
  return rows;
}

async function main(argv) {
  return runCheck(argv, async (db, { pauseMs }) => {
    const rows = await plainPeople(db, { pauseMs });
    return { check: "people-plain-names", peopleColumns: rows.peopleColumns, boardsWithPlainEntries: new Set(rows.map((r) => r.boardId)).size, records: rows.reduce((n, r) => n + r.onlyPlain + r.mixed, 0), rows: [...rows] };
  });
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { plainPeople, plainQuery, mixedQuery, BOUNDS, main };
