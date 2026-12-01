#!/usr/bin/env node
// READ-ONLY Connect / Mirror inventory (doc 25 §14 gate 7, §20.7 "production inventory"). COUNTS ONLY: never a board name, a
// record, a cell value, an ID list or a connection string. Written for the G5 gate; NOT RUN against production by its author —
// a production run needs the owner's explicit approval, recorded in doc 25 §20.7.
//
//   node scripts/connect-production-inventory.js --uri mongodb://127.0.0.1:27027 --db jarc_migration_test_x
//   JARC_INVENTORY_URI=<uri> node scripts/connect-production-inventory.js --db <name> --production-read-only
//
// Safety:
//   - Loopback only (127.0.0.1 / localhost / [::1]) UNLESS --production-read-only is given; with it, any URI is accepted and the
//     run stays read-only. The URI comes from --uri or JARC_INVENTORY_URI (never from server/.env); it is never printed.
//   - Only these commands are sent: listCollections (nameOnly), find on boards (projected: _id + column types/keys only),
//     countDocuments, estimatedDocumentCount. No write, no index build, no aggregation stage that writes. Every read has
//     maxTimeMS (--max-time-ms, default 10000) and the client uses readPreference secondaryPreferred.
//   - Bounded: at most --max-boards boards (default 2000) are inspected; more → "truncated": true.
// Cost: one boards read (projected) + one countDocuments per board WITH Connect columns (boardId-prefixed index board_position) +
// at most 2 estimatedDocumentCount; no collection scan.
//
// Output (JSON): { boards, boardsWithConnect, connectColumns, boardsWithMirror, mirrorColumns, recordsWithConnectValues,
//   recordLinks: { exists, estimatedCount }, recordLinkCleanups: { exists, estimatedCount }, truncated, readOnly: true }
"use strict";

const LOOPBACK = /^mongodb:\/\/(?:[^@/]+@)?(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/[^?]*)?(\?.*)?$/;
const LINKS = "recordLinks", CLEANUPS = "recordLinkCleanups";

function parseArgs(argv, env = process.env) {
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const known = new Set(["--uri", "--db", "--production-read-only", "--max-time-ms", "--max-boards"]);
  for (const a of argv) if (a.startsWith("--") && !known.has(a)) throw new Error(`Unknown option ${a}.`);
  const uri = arg("--uri") || env.JARC_INVENTORY_URI;
  const dbName = arg("--db");
  const production = argv.includes("--production-read-only");
  const maxTimeMS = arg("--max-time-ms") === undefined ? 10000 : Number(arg("--max-time-ms"));
  const maxBoards = arg("--max-boards") === undefined ? 2000 : Number(arg("--max-boards"));
  if (!uri || !dbName) throw new Error("Usage: --uri <mongodb uri> (or JARC_INVENTORY_URI) --db <name> [--production-read-only] [--max-time-ms n] [--max-boards n]");
  if (!/^mongodb(\+srv)?:\/\//.test(uri)) throw new Error("Refused: not a MongoDB URI.");
  if (!Number.isInteger(maxTimeMS) || maxTimeMS < 100 || maxTimeMS > 60000) throw new Error("--max-time-ms must be 100–60000.");
  if (!Number.isInteger(maxBoards) || maxBoards < 1 || maxBoards > 10000) throw new Error("--max-boards must be 1–10000.");
  if (!LOOPBACK.test(uri) && !production) throw new Error("Refused: not a loopback MongoDB. A production inventory needs --production-read-only (and the owner's approval).");
  return { uri, dbName, production, maxTimeMS, maxBoards };
}

// db: a connected database (or a test double with the same read methods). → the counts.
async function inventory(db, { maxTimeMS = 10000, maxBoards = 2000 } = {}) {
  const names = new Set((await db.listCollections({ name: { $in: [LINKS, CLEANUPS] } }, { nameOnly: true }).toArray()).map((c) => c.name));
  const boards = await db.collection("boards").find({}, { projection: { _id: 1, "columns.key": 1, "columns.type": 1 }, limit: maxBoards + 1, maxTimeMS }).toArray();
  const truncated = boards.length > maxBoards;
  const out = { boards: Math.min(boards.length, maxBoards), boardsWithConnect: 0, connectColumns: 0, boardsWithMirror: 0, mirrorColumns: 0, recordsWithConnectValues: 0, recordLinks: { exists: names.has(LINKS), estimatedCount: null }, recordLinkCleanups: { exists: names.has(CLEANUPS), estimatedCount: null }, truncated, readOnly: true };
  for (const b of boards.slice(0, maxBoards)) {
    const cols = Array.isArray(b.columns) ? b.columns : [];
    const connect = cols.filter((c) => c?.type === "connect" && typeof c.key === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(c.key));
    const mirrors = cols.filter((c) => c?.type === "mirror").length;
    if (mirrors) { out.boardsWithMirror += 1; out.mirrorColumns += mirrors; }
    if (!connect.length) continue;
    out.boardsWithConnect += 1; out.connectColumns += connect.length;
    // A record "holds a Connect value" when any Connect cell is a non-empty array (or any other non-null, non-empty value).
    const or = connect.map((c) => ({ [`values.${c.key}`]: { $exists: true, $nin: [null, [], ""] } }));
    out.recordsWithConnectValues += await db.collection("records").countDocuments({ boardId: b._id, $or: or }, { maxTimeMS });
  }
  if (out.recordLinks.exists) out.recordLinks.estimatedCount = await db.collection(LINKS).estimatedDocumentCount({ maxTimeMS });
  if (out.recordLinkCleanups.exists) out.recordLinkCleanups.estimatedCount = await db.collection(CLEANUPS).estimatedDocumentCount({ maxTimeMS });
  return out;
}

async function main(argv) {
  const opts = parseArgs(argv);
  const { MongoClient } = require("mongodb");
  const client = new MongoClient(opts.uri, { readPreference: "secondaryPreferred", serverSelectionTimeoutMS: 10000, appName: "jarc-connect-inventory-read-only" });
  try {
    await client.connect();
    const result = await inventory(client.db(opts.dbName), opts);
    console.log(JSON.stringify({ ...result, target: opts.production ? "production (read-only)" : "loopback" }, null, 2));
  } finally { await client.close(); }
}

if (require.main === module) main(process.argv.slice(2)).catch((error) => { console.error(String(error.message).replace(/mongodb(\+srv)?:\/\/\S+/g, "<uri>")); process.exitCode = 1; });

module.exports = { parseArgs, inventory, LOOPBACK };
