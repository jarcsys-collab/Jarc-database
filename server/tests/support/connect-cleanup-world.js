// Shared harness for the Connect deletion-cleanup tests (doc 25 §19, C3.1-4). Test support only: nothing here is used by the app.
//
// Real MongoDB: the isolated local test instance on 127.0.0.1:27027 (single-node replica set, URI from the git-ignored
// .env.migration-test), throwaway jarc_migration_test_* databases dropped afterwards; openWorld() returns null when the instance
// isn't running (callers then skip). Never server/.env (that points at production).
//
// The INTENDED API of the implementation (doc 25 §19.3, written by stream B; nothing below exists at 4743bcf unless noted):
//   server/src/relations/link-cleanup.js
//     CLEANUP_COLLECTION = "recordLinkCleanups"
//     CLEANUP_LIMITS = frozen { immediate: 2000, batch: 500, pauseMS: 200, leaseMS: 60000, maxAttempts: 5, maxRecordIds: 5000 }
//     CLEANUP_INDEXES  [{ name: "uniq_key", key: { key: 1 }, unique: true }, { name: "pending", key: { phase: 1, leaseUntil: 1 } }]
//     ensureRecordLinkCleanups(db) / checkRecordLinkCleanups(db)   (explicit script / startup check-only, like recordLinks)
//     cleanupHealth(db) → counters for System Health (doc 25 §21)
//   RecordLinkService (server/src/relations/record-links.js), new options { limits, workerId, status }:
//     deleteRecord(boardId, id, { expectedVersion, actor, session? }) → { own, pulled, job }      (exists; actor/job are new)
//     deleteRecords(boardId, ids, { actor, session?, guard? })          → { deleted, pulled, job }
//     onBoardDeleted(boardId, { session, actor })                       → job (inserted in the caller's transaction)
//     onColumnDeleted(boardId, key, { session, actor })                 → { rows } | job
//     runCleanups({ until: "idle" })                                    → { jobs, batches, waiting }
//     reconcile(board) report gains `pending` (rows covered by a pending job: reported, never repaired)
//     test seams (the existing `pause` hook, RecordLinkService.step): "before-batch", "before-batch-commit", "after-batch"
//   scripts/record-links-reconcile.js: --verify exit 0 clean / 1 drift / 2 pending jobs only; --resume (re-lease held jobs)
const crypto = require("crypto"), fs = require("fs"), net = require("net"), path = require("path");
const { MongoClient, ObjectId } = require("mongodb");
const { MongoConnection } = require("../../src/db/connection");
const RL = require("../../src/relations/record-links");

const ROOT = path.resolve(__dirname, "..", "..", "..");
const ENV_FILE = path.join(ROOT, ".env.migration-test");
const CLEANUPS = "recordLinkCleanups";
const ACTOR = Object.freeze({ userId: new ObjectId("65a000000000000000000001"), displayName: "Cleanup Tester" });

function localUri() {
  if (process.env.JARC_MIGRATION_TEST_MONGODB_URI) return process.env.JARC_MIGRATION_TEST_MONGODB_URI;
  if (!fs.existsSync(ENV_FILE)) return null;
  const match = /^\s*JARC_MIGRATION_TEST_MONGODB_URI\s*=\s*(\S+)/m.exec(fs.readFileSync(ENV_FILE, "utf8"));
  return match ? match[1] : null;
}
const portOpen = () => new Promise((resolve) => { const s = net.connect({ host: "127.0.0.1", port: 27027 }); s.once("connect", () => { s.end(); resolve(true); }); s.once("error", () => resolve(false)); setTimeout(() => { s.destroy(); resolve(false); }, 1000); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (id) => (typeof id === "string" ? id : id.toHexString());

// The future module, or null while it doesn't exist (a todo test then fails with a clear message, never a crash elsewhere).
function cleanupModule() {
  try { return require("../../src/relations/link-cleanup"); }
  catch (error) { if (error?.code === "MODULE_NOT_FOUND" && /link-cleanup/.test(String(error.message))) return null; throw error; }
}
function requireCleanup() { const m = cleanupModule(); if (!m) throw new Error("C3.1-4: server/src/relations/link-cleanup.js is not implemented yet"); return m; }
function requireMethod(obj, name, task = "C3.1-4") { if (typeof obj?.[name] !== "function") throw new Error(`${task}: ${name}() is not implemented yet`); return obj[name].bind(obj); }
// Provisional limits (doc 25 §19.1 / §19.7): the implementation's constants, or the prototype's BOUNDS until it exists.
function limits() {
  const m = cleanupModule();
  return m?.CLEANUP_LIMITS ?? { immediate: RL.BOUNDS.cascade, batch: RL.BOUNDS.batch, pauseMS: 200, leaseMS: 60000, maxAttempts: 5, maxRecordIds: 5000 };
}

// Boards: target T (text "serial") and host H whose Connect column "client" (multiple) links T. extraConnect adds more Connect
// columns on H that also link T (D4: one record linking the same ID from two columns).
function boards({ extraConnect = [] } = {}) {
  const target = { _id: new ObjectId(), workspaceId: new ObjectId(), name: "Target", version: 1, columns: [{ key: "serial", type: "text", label: "Item" }] };
  const host = { _id: new ObjectId(), workspaceId: new ObjectId(), name: "Host", version: 1, columns: [{ key: "serial", type: "text", label: "Item" }, { key: "client", type: "connect", label: "Client", multiple: true, link: { boardId: target._id.toHexString() } }, ...extraConnect.map((key) => ({ key, type: "connect", label: key, multiple: true, link: { boardId: target._id.toHexString() } }))] };
  return { host, target };
}
const rec = (board, values = {}) => ({ _id: new ObjectId(), boardId: board._id, workspaceId: board.workspaceId, values: { serial: "x", ...values }, archived: false, version: 1, createdAt: new Date(), updatedAt: new Date() });

// Real-Mongo world. Usage (inside an async describe):
//   const world = await openWorld(); if (!world) { test("...SKIPPED", { skip: true }, () => {}); return; }
//   before(() => world.connect()); after(() => world.close());
async function openWorld({ prefix = "cc" } = {}) {
  const uri = localUri();
  if (!uri || !(await portOpen())) return null;
  if (!/^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//.test(uri)) throw new Error("The cleanup tests only ever use the local test instance.");
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, maxPoolSize: 20 });
  const dbNames = [];
  const world = {
    uri, client, dbNames,
    async connect() { await client.connect(); },
    // The test user has readWriteAnyDatabase, which can't dropDatabase; dropping every collection (allowed) removes the database too.
    async close() {
      for (const n of dbNames) {
        const db = client.db(n);
        const names = await db.listCollections({}, { nameOnly: true }).toArray().catch(() => []);
        for (const c of names) await db.collection(c.name).drop().catch(() => {});
      }
      await client.close().catch(() => {});
    },
    // → { db, dbName, connection }. cleanups: also prepare recordLinkCleanups (the implementation's ensure, or a stand-in with
    // the two §19.3 indexes so a test can seed a job before the module exists).
    async fresh({ cleanups = false } = {}) {
      const dbName = `jarc_migration_test_${prefix}${crypto.randomBytes(6).toString("hex")}`;
      dbNames.push(dbName);
      const connection = new MongoConnection({ uri: "mongodb://127.0.0.1:27027", dbName: "jarc_database", monitor: null, createClient: () => ({ connect: async () => {}, close: async () => {}, db: () => client.db(dbName), startSession: (...a) => client.startSession(...a) }) });
      await connection.connect();
      const db = client.db(dbName);
      await RL.ensureRecordLinks(db);
      await db.createCollection("activities");
      await db.createCollection("records");
      await db.createCollection("boards");
      if (cleanups) {
        const m = cleanupModule();
        if (m?.ensureRecordLinkCleanups) await m.ensureRecordLinkCleanups(db);
        else { await db.createCollection(CLEANUPS); await db.collection(CLEANUPS).createIndex({ key: 1 }, { name: "uniq_key", unique: true }); await db.collection(CLEANUPS).createIndex({ phase: 1, leaseUntil: 1 }, { name: "pending" }); }
      }
      return { db, dbName, connection };
    }
  };
  return world;
}

// Query helpers.
const cellOf = async (db, id, key = "client") => (await db.collection("records").findOne({ _id: id }))?.values?.[key];
const versionOf = async (db, id) => (await db.collection("records").findOne({ _id: id }, { projection: { version: 1 } }))?.version;
const rowsTo = (db, id) => db.collection(RL.COLLECTION).countDocuments({ toRecordId: id });
const rowsToBoard = (db, boardId) => db.collection(RL.COLLECTION).countDocuments({ toBoardId: boardId });
const cellsPointingAt = (db, ids, key = "client") => db.collection("records").countDocuments({ [`values.${key}`]: { $in: ids.map(hex) } });
// Rows from cells directly (fast seeding of large fan-outs; the same rows RecordLinkService.desired derives).
async function seedRows(db, links, board, records) {
  const rows = records.flatMap((r) => links.desired(board, r));
  for (let i = 0; i < rows.length; i += 5000) await db.collection(RL.COLLECTION).insertMany(rows.slice(i, i + 5000), { ordered: false });
  return rows.length;
}
// N host records each linking the target record t through "client" (cells + rows).
async function seedInbound(db, links, host, t, n) {
  const hosts = Array.from({ length: n }, () => rec(host, { client: [hex(t._id)] }));
  for (let i = 0; i < hosts.length; i += 5000) await db.collection("records").insertMany(hosts.slice(i, i + 5000));
  await seedRows(db, links, host, hosts);
  return hosts;
}
// The record-links-reconcile CLI, called in-process (as record-links-readiness.test.js does) → { code, out }.
async function reconcileCli(dbName, argv) {
  const script = require("../../scripts/record-links-reconcile");
  const lines = [];
  const code = await script.main([...argv, "--local", "--db", dbName], (s) => lines.push(s));
  let out = null;
  try { out = JSON.parse(lines.join("\n")); } catch { out = { raw: lines.join("\n") }; }
  return { code, out };
}

// Read-side fakes (no database): an AuthzContext with the shape relation-guard / related-service use, and a records repository.
//   visible(board) → whether the reader has board.view on it (default: every board, i.e. development_shared).
// former(boardHex) → whether this reader is authorized for a DELETED board's former context (AuthzContext.formerBoardsViewable,
// owner decision 2026-12-01). Default: yes (shared access, today's production policy). tombstoneReads counts its calls.
function fakeCtx(boardList, { visible = () => true, former = () => true } = {}) {
  const byId = new Map(boardList.map((b) => [hex(b._id), b]));
  const ctx = {
    tombstoneReads: 0,
    visibility: async () => {},
    boards: async (ids) => new Map(ids.filter((id) => byId.has(id)).map((id) => [id, byId.get(id)])),
    can: (_cap, board) => Boolean(board) && visible(board) === true,
    formerBoardsViewable: async (ids) => { ctx.tombstoneReads += 1; return new Set(ids.filter((id) => former(id) === true)); }
  };
  return ctx;
}
function fakeRecordsRepo(docs) {
  return { findByIds: async (boardId, ids) => { const want = new Set(ids.map(hex)); return docs.filter((d) => hex(d.boardId) === hex(boardId) && want.has(hex(d._id))); } };
}

const SRC = path.join(ROOT, "server", "src");
const SITE = path.join(ROOT, "site", "assets");
const readSrc = (rel) => fs.readFileSync(path.join(SRC, rel), "utf8");
// Static source checks that never dump whole files into a failure message.
const assertHas = (text, re, msg = "") => { if (!re.test(text)) throw Object.assign(new Error(`expected source to match ${re}${msg ? ` (${msg})` : ""}`), { code: "ERR_ASSERTION" }); };
const assertLacks = (text, re, msg = "") => { if (re.test(text)) throw Object.assign(new Error(`expected source NOT to match ${re}${msg ? ` (${msg})` : ""}`), { code: "ERR_ASSERTION" }); };
const siteText = () => fs.readdirSync(SITE).filter((f) => f.endsWith(".js")).map((f) => fs.readFileSync(path.join(SITE, f), "utf8")).join("\n");

module.exports = {
  ROOT, SRC, SITE, CLEANUPS, ACTOR, localUri, portOpen, sleep, hex, cleanupModule, requireCleanup, requireMethod, limits,
  boards, rec, openWorld, cellOf, versionOf, rowsTo, rowsToBoard, cellsPointingAt, seedRows, seedInbound, reconcileCli,
  fakeCtx, fakeRecordsRepo, readSrc, siteText, assertHas, assertLacks
};
