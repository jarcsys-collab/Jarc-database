#!/usr/bin/env node
// READ-ONLY check 5 of doc 13-PRODUCTION-READ-ONLY-CHECKS.md (PENDING OWNER APPROVAL; not run against production): how many saved
// views hold a condition value longer than the 500 characters a saved filter keeps, and the longest. It prints COUNTS AND LENGTHS
// ONLY: never a view, board or person ID, a name, a value, or the connection string. Guard rails: scripts/lib/read-only-check.js
// (loopback only, or --production-read-only with JARC_READ_ONLY_CHECK_URI; every command watched; bounded; sequential).
//
//   node scripts/long-value-views.js --uri mongodb://127.0.0.1:27017 --db <name>
//   node scripts/long-value-views.js --production-read-only --db <name>          (only after the owner approves check 5)
//
// Commands, one after the other:
//   boards.find({}, { projection: { _id: 0, "savedViews.state": 1 }, maxTimeMS: 10000, limit: 301 })          (stop if > 300)
//   personalViews.find({}, { projection: { _id: 0, "views.state": 1 }, maxTimeMS: 10000, limit: 501 })   (stop if > 500; never userId / boardId)
// The whole run: at most 60 s (each read gets the smaller of 10 s and what is left).
// Lengths are worked out here, in memory: every string in a saved filter's rule values (nested groups too), the older status and
// personFilter settings, and the T0 columnFilter (its text, and its value).
"use strict";

const { runCheck, bounded, CheckAborted } = require("./lib/read-only-check");

// Approval bounds (owner): at most 300 board documents and 500 personal-view documents are read (one more is asked for, only to
// know there are more: then the check stops and reads nothing else), each read within 10 s, the whole run within 60 s.
const BOUNDS = Object.freeze({ find: 10000, totalMs: 60000, maxDocs: Object.freeze({ boards: 300, personalViews: 500 }) });
const SAVED_MAX = 500; // a saved filter's value limit (domain/record-filter.js MAX.value)

// One view state → [{ setting, length }] for every value the check measures.
function lengthsOf(state) {
  const out = [];
  if (!state || typeof state !== "object") return out;
  const walk = (node, depth) => {
    if (!node || typeof node !== "object" || depth > 5) return;
    for (const r of Array.isArray(node.rules) ? node.rules : []) for (const v of Array.isArray(r?.values) ? r.values : []) if (typeof v === "string") out.push({ setting: "filter", length: v.length });
    for (const g of Array.isArray(node.groups) ? node.groups : []) walk(g, depth + 1);
  };
  walk(state.filter, 0);
  for (const key of ["status", "personFilter"]) if (typeof state[key] === "string") out.push({ setting: key, length: state[key].length });
  const cf = state.columnFilter;
  if (typeof cf === "string") {
    out.push({ setting: "columnFilter", length: cf.length });
    try { const parsed = JSON.parse(cf); for (const v of [].concat(parsed?.value ?? [])) if (typeof v === "string") out.push({ setting: "columnFilter", length: v.length }); } catch { /* not JSON: its text length is counted */ }
  } else if (cf && typeof cf === "object") for (const v of [].concat(cf.value ?? [])) if (typeof v === "string") out.push({ setting: "columnFilter", length: v.length });
  return out;
}

// db → { views, viewsOver500, bySetting, maxLength, over1000, over6000 } (counts and lengths only).
async function longValueViews(db, { bounds = BOUNDS, now = () => Date.now() } = {}) {
  const started = now();
  // One bounded read: never longer than 10 s, nor than what is left of the run's 60 s; never more than the document limit.
  const read = async (step, collection, projection) => {
    const left = bounds.totalMs - (now() - started), limit = bounds.maxDocs[collection];
    if (left <= 0) throw new CheckAborted(step, { reason: "over the run's time budget", budgetMs: bounds.totalMs });
    const docs = await bounded(step, Math.min(bounds.find, left), (maxTimeMS) => db.collection(collection).find({}, { projection, maxTimeMS, limit: limit + 1, batchSize: limit + 1 }).toArray());
    if (docs.length > limit) throw new CheckAborted(step, { reason: "over its document limit", limit });
    if (now() - started > bounds.totalMs) throw new CheckAborted(step, { reason: "over the run's time budget", budgetMs: bounds.totalMs });
    return docs;
  };
  const boards = await read("boards", "boards", { _id: 0, "savedViews.state": 1 });
  const personal = await read("personal views", "personalViews", { _id: 0, "views.state": 1 });
  const result = { views: { shared: 0, personal: 0 }, viewsOver500: { shared: 0, personal: 0 }, bySetting: { filter: 0, status: 0, personFilter: 0, columnFilter: 0 }, maxLength: 0, over1000: 0, over6000: 0 };
  const count = (scope, state) => {
    result.views[scope] += 1;
    const lengths = lengthsOf(state), long = lengths.filter((l) => l.length > SAVED_MAX);
    for (const l of lengths) result.maxLength = Math.max(result.maxLength, l.length);
    if (!long.length) return;
    result.viewsOver500[scope] += 1;
    for (const setting of new Set(long.map((l) => l.setting))) result.bySetting[setting] += 1;
    if (long.some((l) => l.length > 1000)) result.over1000 += 1;
    if (long.some((l) => l.length > 6000)) result.over6000 += 1;
  };
  for (const b of boards) for (const v of Array.isArray(b.savedViews) ? b.savedViews : []) count("shared", v?.state);
  for (const p of personal) for (const v of Array.isArray(p.views) ? p.views : []) count("personal", v?.state);
  return result;
}

async function main(argv) { return runCheck(argv, async (db) => ({ check: "long-value-views", ...(await longValueViews(db)) })); }

if (require.main === module) main(process.argv.slice(2));

module.exports = { longValueViews, lengthsOf, BOUNDS, main };
