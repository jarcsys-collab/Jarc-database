#!/usr/bin/env node
// READ-ONLY release check for T2's Blank change (domain/blank-semantics-audit.js): every shared and personal saved view whose
// conditions use Blank, with the records the current rule shows, the earlier rule showed, and the difference. It only READS and
// prints board IDs, view IDs, column keys, comparison names, column types and counts: never a condition's values, a view or board
// name, a person's ID (personal views are labelled "personal" only), or the connection string.
//
// Check 3 of doc 13-PRODUCTION-READ-ONLY-CHECKS.md (exact commands, bounds and stop conditions there). Guard rails:
// scripts/lib/read-only-check.js (loopback only, or --production-read-only with JARC_READ_ONLY_CHECK_URI; every command watched).
//
//   node scripts/blank-semantics-audit.js --uri mongodb://127.0.0.1:27017 --db jarc_migration_test_x [--pause-ms 0]
//   node scripts/blank-semantics-audit.js --production-read-only --db <name> [--pause-ms 250]     (approved runs only)
//
// Commands, one at a time:
//   boards.find({}, maxTimeMS 10000), personalViews.find({}, maxTimeMS 10000)                                       once each
//   records.countDocuments({ boardId, archived: false }, maxTimeMS 10000)                     per board with a view using Blank
//   records.countDocuments({ boardId, archived: false, $and: [<view filter, current rule>] }, maxTimeMS 10000)       per view
//   records.countDocuments({ boardId, archived: false, $and: [<view filter, earlier rule>] }, maxTimeMS 10000)       per view
"use strict";

const { runCheck, bounded, pause } = require("./lib/read-only-check");
const { auditBlankSemantics } = require("../src/domain/blank-semantics-audit");

const BOUNDS = Object.freeze({ find: 10000, count: 10000 });

// Only what doc 13 allows out: counts and structural keys.
function summarise(report) {
  return {
    check: "blank-semantics-audit",
    summary: report.summary,
    views: report.views.map((v) => ({ boardId: v.boardId, viewId: v.viewId, scope: v.scope, rules: v.rules.map((r) => ({ key: r.key, cmp: r.cmp, type: r.type })), records: v.records, serverFiltered: v.serverFiltered, usesMe: v.usesMe, now: v.now, before: v.before, difference: v.difference }))
  };
}

async function audit(db, { pauseMs = 0, bounds = BOUNDS } = {}) {
  return summarise(await auditBlankSemantics(db, { maxTimeMS: bounds.count, findMaxTimeMS: bounds.find, guard: bounded, between: () => pause(pauseMs) }));
}

async function main(argv) { return runCheck(argv, (db, { pauseMs }) => audit(db, { pauseMs })); }

if (require.main === module) main(process.argv.slice(2));

module.exports = { audit, summarise, BOUNDS, main };
