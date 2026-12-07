#!/usr/bin/env node
// Column conversion backups: storage measurement on the LOCAL test MongoDB only (.env.migration-test, loopback), with
// SYNTHETIC values (no real data). Never reads server/.env. Each run uses fresh databases named jarc_convsize_<random>_<n>.
//
//   node scripts/conversion-backup-sizing.js [--sizes 500,2000,18248,50000] [--per-type 10000]
//
// Part 1 (engine, end to end): for each board size, a synthetic board with typical columns (labels, numbers stored as text,
//   dates, emails, links, notes) gets two real conversions through the engine — Dropdown → Dropdown (several values) and
//   Text → Number — so every non-empty cell of those columns is backed up exactly as in production. Then collStats on
//   columnConversionBackups: count, size, avgObjSize, storageSize (compressed, on disk), totalIndexSize.
// Part 2 (per value type): N backup documents per value type (text, number, date, label, email, link), inserted with the
//   real validator, to give bytes per backed-up cell by type.
// Output: JSON on stdout (sizes and timings only).
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { MongoClient, ObjectId } = require("mongodb");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase, COLLECTIONS } = require("../src/db/bootstrap");
const { ensureConversionCollections, CONVERSION_COLLECTIONS: CC } = require("../src/conversion/collections");
const { ConversionEngine } = require("../src/conversion/engine");

const ROOT = path.resolve(__dirname, "../..");
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const SIZES = String(arg("--sizes", "500,2000,18248,50000")).split(",").map(Number).filter((n) => n > 0);
const PER_TYPE = Number(arg("--per-type", "10000"));
const ACTOR = { userId: new ObjectId("64b000000000000000000001"), displayName: "Synthetic Admin" };

// Deterministic synthetic values with typical lengths.
let seed = 7;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const pick = (list) => list[Math.floor(rnd() * list.length)];
const WORDS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima", "mike", "november", "oscar", "papa"];
const LABELS = ["Not started", "In progress", "Waiting on supplier", "Done", "On hold", "Cancelled", "Review"];
const text = (min, max) => { const n = min + Math.floor(rnd() * (max - min + 1)); let s = ""; while (s.length < n) s += `${pick(WORDS)} `; return s.slice(0, n).trim(); };
const number = () => String(Math.round(rnd() * 1e6) / 100);
const date = () => `2026-${String(1 + Math.floor(rnd() * 12)).padStart(2, "0")}-${String(1 + Math.floor(rnd() * 28)).padStart(2, "0")}`;
const email = () => `${pick(WORDS)}.${pick(WORDS)}${Math.floor(rnd() * 100)}@example.com`;
const link = () => `https://example.com/${pick(WORDS)}/${pick(WORDS)}/${Math.floor(rnd() * 1e6)}`;

function localUri() {
  const file = path.join(ROOT, ".env.migration-test");
  if (!fs.existsSync(file)) throw new Error("No .env.migration-test (node scripts/migration-test-db.js init).");
  const uri = (/^\s*JARC_MIGRATION_TEST_MONGODB_URI\s*=\s*(\S+)/m.exec(fs.readFileSync(file, "utf8")) || [])[1];
  if (!uri || !/^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//.test(uri)) throw new Error("The local test instance must be on 127.0.0.1:27027.");
  return uri;
}

async function stats(db, name) {
  // storageSize is only accurate after a WiredTiger checkpoint (otherwise it lags by up to a minute): force one first.
  await db.client.db("admin").command({ fsync: 1 }).catch(() => {});
  const [s] = await db.collection(name).aggregate([{ $collStats: { storageStats: {} } }]).toArray();
  const st = s.storageStats;
  return { count: st.count, size: st.size, avgObjSize: st.avgObjSize ?? 0, storageSize: st.storageSize, totalIndexSize: st.totalIndexSize, indexSizes: st.indexSizes };
}

async function scopedConnection(client, dbName) {
  const scoped = { connect: async () => {}, close: async () => {}, db: () => client.db(dbName), startSession: (...a) => client.startSession(...a) };
  const connection = new MongoConnection({ uri: "mongodb://127.0.0.1:27027", dbName: "jarc_database", createClient: () => scoped, monitor: null });
  await connection.connect();
  return connection;
}

async function engineRun(client, size, tag) {
  const dbName = `jarc_convsize_${tag}_${size}`;
  const connection = await scopedConnection(client, dbName), db = connection.db;
  await ensureDatabase(db, { features: { nativeForms: false, spreadsheetImports: false, apiTokens: true } });
  await ensureConversionCollections(db);
  const boardId = new ObjectId(), workspaceId = new ObjectId(), at = new Date();
  const columns = [
    { key: "serial", label: "Item", type: "text", required: true, visible: true, defaultValue: "", options: [], connection: "" },
    { key: "status_label", label: "Status", type: "dropdown", required: false, visible: true, defaultValue: "", options: [...LABELS], connection: "" },
    { key: "qty_text", label: "Quantity", type: "text", required: false, visible: true, defaultValue: "", options: [], connection: "" },
    { key: "due_date", label: "Due", type: "date", required: false, visible: true, defaultValue: "", options: [], connection: "" },
    { key: "contact_email", label: "Contact", type: "email", required: false, visible: true, defaultValue: "", options: [], connection: "" },
    { key: "doc_link", label: "Document", type: "link", required: false, visible: true, defaultValue: "", options: [], connection: "" },
    { key: "notes", label: "Notes", type: "text", required: false, visible: true, defaultValue: "", options: [], connection: "" }
  ];
  await db.collection(COLLECTIONS.boards).insertOne({ _id: boardId, workspaceId, name: "Synthetic sizing board", columns, groups: [{ id: "grp_synth01", name: "Group", position: 1000 }], savedViews: [], version: 1, createdAt: at, updatedAt: at });
  for (let i = 0; i < size; i += 2000) {
    const docs = [];
    for (let j = i; j < Math.min(size, i + 2000); j += 1) docs.push({ _id: new ObjectId(), workspaceId, boardId, values: { serial: `Synthetic item ${j}`, status_label: rnd() < 0.9 ? pick(LABELS) : "", qty_text: rnd() < 0.85 ? number() : "", due_date: date(), contact_email: email(), doc_link: link(), notes: text(20, 120) }, groupId: "grp_synth01", position: j * 1000, archived: false, pinned: false, createdBy: null, updatedBy: null, createdAt: at, updatedAt: at, version: 1 });
    await db.collection(COLLECTIONS.records).insertMany(docs);
  }
  const engine = new ConversionEngine({ connection, instanceId: `sizing-${size}`, options: { allowShortGrace: true, graceMs: 0, pauseMs: 0, idlePauseMs: 0 }, sleep: async () => {} });
  const runs = [];
  for (const [key, target] of [["status_label", { type: "dropdown", multiple: true }], ["qty_text", { type: "number", multiple: false }]]) {
    const t0 = Date.now();
    const preview = await engine.preview({ boardId, key, target });
    const previewMs = Date.now() - t0;
    const board = await db.collection(COLLECTIONS.boards).findOne({ _id: boardId });
    const job = await engine.start({ boardId, key, target, expectedVersion: board.version, previewToken: preview.previewToken, actor: ACTOR });
    const t1 = Date.now();
    const done = await engine.run(job._id);
    runs.push({ column: key, to: target.type + (target.multiple ? " (several)" : ""), state: done.state, changed: done.counts.changed, previewMs, runMs: Date.now() - t1, estimateSecondsOnFlex: preview.engine.seconds });
  }
  const backups = await stats(db, CC.backups), records = await stats(db, COLLECTIONS.records), jobs = await stats(db, CC.jobs);
  const cells = backups.count || 1;
  return { records: size, dbName, runs, backups, perCell: { logicalBytes: Math.round(backups.size / cells), onDiskBytes: Math.round(backups.storageSize / cells), indexBytes: Math.round(backups.totalIndexSize / cells), totalOnDiskBytes: Math.round((backups.storageSize + backups.totalIndexSize) / cells) }, recordsCollection: { size: records.size, storageSize: records.storageSize }, jobsCollection: { count: jobs.count, avgObjSize: jobs.avgObjSize } };
}

async function perType(client, n, tag) {
  const out = {};
  const TYPES = {
    text: () => { const v = text(20, 120); return [v, [v]]; },             // text → Dropdown (several): "…" → ["…"]
    number: () => { const v = number(); return [v, Number(v)]; },          // text → Number
    date: () => { const v = date(); return [v, `${v}T00:00:00.000Z`]; },   // date text → stored date text (worst case: longer)
    label: () => { const v = pick(LABELS); return [v, [v]]; },             // Dropdown → Dropdown (several)
    email: () => { const v = email(); return [v, v]; },                    // Email → Text (same value)
    link: () => { const v = link(); return [v, v]; }                       // Link → Text (same value)
  };
  for (const [type, make] of Object.entries(TYPES)) {
    const dbName = `jarc_convsize_${tag}_type_${type}`;
    const connection = await scopedConnection(client, dbName), db = connection.db;
    await ensureConversionCollections(db);
    const jobId = new ObjectId(), boardId = new ObjectId(), now = new Date();
    for (let i = 0; i < n; i += 2000) {
      const docs = [];
      for (let j = i; j < Math.min(n, i + 2000); j += 1) { const [original, convertedTo] = make(); docs.push({ _id: new ObjectId(), jobId, boardId, recordId: new ObjectId(), columnKey: `col_${type}`, original, absent: false, convertedTo, recordVersion: 1, createdAt: now, expiresAt: new Date(now.getTime() + 30 * 86400000) }); }
      await db.collection(CC.backups).insertMany(docs);
    }
    const s = await stats(db, CC.backups);
    out[type] = { count: s.count, avgObjSize: s.avgObjSize, onDiskPerCell: Math.round(s.storageSize / s.count), indexPerCell: Math.round(s.totalIndexSize / s.count), storageSize: s.storageSize, totalIndexSize: s.totalIndexSize };
  }
  return out;
}

async function main() {
  const client = new MongoClient(localUri(), { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const tag = crypto.randomBytes(4).toString("hex");
  try {
    const engine = [];
    for (const size of SIZES) engine.push(await engineRun(client, size, tag));
    const types = PER_TYPE > 0 ? await perType(client, PER_TYPE, tag) : null;
    const server = await client.db("admin").command({ buildInfo: 1 });
    process.stdout.write(`${JSON.stringify({ mongod: server.version, tag, engine, perType: types }, null, 2)}\n`);
  } finally { await client.close(); }
}

main().catch((error) => { process.stderr.write(`conversion-backup-sizing: ${String(error?.message || error).replace(/mongodb(\+srv)?:\/\/\S+/g, "<uri>")}\n`); process.exitCode = 1; });
