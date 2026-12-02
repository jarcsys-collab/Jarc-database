// G4 STAGING BENCHMARK (plan 20 §3): writes the SYNTHETIC dataset of one variant's database through that variant's own API
// (the real app built in this process by bench-app.js, listening on 127.0.0.1 only for the duration, TEST-mode sign-in), so
// every document has exactly the shape that variant writes. Only generated values ("Synthetic n", "n<i>", cycled options,
// user<i>@example.invalid, https://example.invalid/...): no names, emails or text from JARC. Refuses a non-empty database.
//
//   node scripts/perf/g4-bench-seed.js --server-dir <dir> --variant <name>
//        (--local | --uri-env BENCH_MONGODB_URI) --db <jarc_bench_<run>> [--remote-confirm <same>]
//        [--sizes 2000,18248,50000] [--max-writers 50] [--no-concurrency]
//   node scripts/perf/g4-bench-seed.js --drop --variant <name> (same connection options)     drops that variant's database
//   node scripts/perf/g4-bench-seed.js --check --variant <name> (same connection options)    counts only (read-only)
//
// The database is <db>_<variant> (bench-target.js: never jarc_database, never a production host, --remote-confirm <db> for any
// non-loopback host). The connection string is never printed. Output: board names and record counts only.
//
// Dataset ("Perf (synthetic)" workspace):
//   concurrency boards (g4-guard-perf.js scenarios a/a0/b/c/d/e2/f): "Perf A same board" (max-writers × 10 records),
//     "Perf C0".."Perf C<max-writers-1>" (10 each), "Perf D batch" (max-writers × 50), "Perf E batch create" (empty)
//   size boards (scenarios a:S…, d:S…, f:S…): "Perf S2k", "Perf S18k", "Perf S50k" (one per --sizes entry; name S<n/1000>k,
//     18248 → S18k) with 14 columns: Item (text, required), note + 3 more text, number, dropdown (3), status (5), date,
//     checkbox, owner (the synthetic admin by name), link, long text (200 chars), email-format text.
"use strict";
const path = require("path");
const { resolveTarget, variantDb, targetArgs, redact, datasetName: sizeName } = require("./bench-target");
const { buildApp, tokenSeedFor } = require("./bench-app");
const { MongoClient } = require(path.join(__dirname, "..", "..", "node_modules", "mongodb"));

const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt; };
const flag = (name) => argv.includes(`--${name}`);
const variant = opt("variant");
if (!/^[a-z0-9-]{1,20}$/.test(variant || "")) throw new Error("--variant <name> is required (lower-case letters, digits, -).");
const tArgs = targetArgs((k) => (k === "local" ? flag("local") : opt(k)));
resolveTarget(tArgs); // the base name and connection first
const dbName = variantDb(tArgs.db, variant);
const target = resolveTarget({ ...tArgs, db: dbName, remoteConfirm: tArgs.remoteConfirm ? dbName : null });
const SIZES = String(opt("sizes", "2000,18248,50000")).split(",").filter(Boolean).map(Number);
const MAXW = Number(opt("max-writers", 50));
const PER_WRITER = 10;

const BASE_COLS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "note", label: "Note", type: "text" }, { key: "kind", label: "Kind", type: "dropdown", options: ["a", "b", "c"] }, { key: "qty", label: "Qty", type: "text" }];
const TEXT_COLS = (n) => Array.from({ length: n }, (_, i) => ({ key: `c${i}`, label: `Col ${i}`, type: "text" }));
const STATUS = ["Open", "Working", "Review", "Done", "Stuck"];
const SIZE_COLS = [
  { key: "serial", label: "Item", type: "text", required: true }, { key: "note", label: "Note", type: "text" }, { key: "t2", label: "Text 2", type: "text" },
  { key: "t3", label: "Text 3", type: "text" }, { key: "t4", label: "Text 4", type: "text" }, { key: "amount", label: "Amount", type: "number" },
  { key: "kind", label: "Kind", type: "dropdown", options: ["a", "b", "c"] }, { key: "state", label: "State", type: "status", options: STATUS },
  { key: "due", label: "Due", type: "date" }, { key: "done", label: "Done", type: "checkbox" }, { key: "owner", label: "Owner", type: "owner" },
  { key: "site", label: "Site", type: "link" }, { key: "longText", label: "Long text", type: "text" }, { key: "contact", label: "Contact", type: "text" }
];
const LONG = "Synthetic long text ".repeat(10).slice(0, 200);
const sizeValues = (i) => ({
  serial: `Synthetic ${i}`, note: `n${i}`, t2: `t2-${i % 97}`, t3: `t3-${i % 89}`, t4: `t4-${i % 83}`, amount: String(i % 10000),
  kind: ["a", "b", "c"][i % 3], state: STATUS[i % 5], due: new Date(Date.UTC(2026, 0, 1) + (i % 365) * 86400000).toISOString().slice(0, 10),
  done: i % 2 === 0, owner: ["Perf Admin"], site: `https://example.invalid/item/${i}`, longText: LONG, contact: `user${i}@example.invalid`
});

async function dropAll(uri, name) {
  const c = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
  await c.connect();
  try {
    const d = c.db(name);
    try { await d.dropDatabase(); return "dropDatabase"; } catch {
      // A user without dropDatabase (readWriteAnyDatabase): drop every collection (an empty database disappears).
      for (const x of await d.listCollections({}, { nameOnly: true }).toArray()) await d.collection(x.name).drop().catch(() => {});
      return "collections dropped";
    }
  } finally { await c.close(); }
}
async function counts(uri, name) {
  const c = new MongoClient(uri, { serverSelectionTimeoutMS: 15000 });
  await c.connect();
  try {
    const d = c.db(name);
    const cols = (await d.listCollections({}, { nameOnly: true }).toArray()).map((x) => x.name);
    const out = { collections: cols.length, boards: {} };
    if (cols.includes("boards") && cols.includes("records")) {
      for (const b of await d.collection("boards").find({}, { projection: { name: 1 } }).toArray()) out.boards[b.name] = await d.collection("records").countDocuments({ boardId: b._id });
    }
    try { const s = await d.command({ dbStats: 1 }); out.dataMB = +(s.dataSize / 1048576).toFixed(1); out.storageMB = +((s.storageSize + s.indexSize) / 1048576).toFixed(1); } catch { /* not permitted */ }
    return out;
  } finally { await c.close(); }
}

async function seed() {
  const serverDir = path.resolve(opt("server-dir") || path.join(__dirname, "..", ".."));
  const existing = await counts(target.uri, dbName);
  if (existing.collections) throw new Error(`Database ${dbName} is not empty (${existing.collections} collections). Drop it first (--drop) or use another --db.`);
  const built = await buildApp({ serverDir, uri: target.uri, dbName, conversion: false, tokenSeed: tokenSeedFor(target), workers: false });
  const express = require(path.join(serverDir, "node_modules/express"));
  const server = await new Promise((resolve) => { const s = express().use((req, res, next) => built.app(req, res, next)).listen(0, "127.0.0.1", () => resolve(s)); });
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const s = await built.signInAdmin(url);
    const call = async (method, p, body) => {
      for (let attempt = 0; ; attempt += 1) {
        const res = await fetch(url + p, { method, headers: { Cookie: s.cookie, Origin: s.origin, "X-CSRF-Token": s.csrf, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
        const json = await res.json().catch(() => null);
        if (res.status < 300) return json;
        // A refusal before anything was written (429 busy, 503 unavailable, e.g. Flex throttling): retry with backoff. Never
        // other errors (a 500 may have committed: retrying could create the batch twice).
        if (attempt < 4 && (res.status === 503 || res.status === 429)) { await new Promise((r) => setTimeout(r, 1000 * (attempt + 1))); continue; }
        throw new Error(`${method} ${p.replace(/[0-9a-f]{24}/g, ":id")}: ${res.status} ${JSON.stringify(json?.error || json)?.slice(0, 300)}`);
      }
    };
    const t0 = Date.now();
    const log = (m) => process.stdout.write(`[seed ${variant}] ${m} (${((Date.now() - t0) / 1000).toFixed(0)} s)\n`);
    const ws = (await call("POST", "/api/v1/workspaces", { name: "Perf (synthetic)" })).workspace;
    const board = async (name, columns) => (await call("POST", `/api/v1/workspaces/${ws.id}/boards`, { name, columns })).board;
    const add = async (boardId, n, valuesOf) => { for (let i = 0; i < n; i += 100) await call("POST", `/api/v1/boards/${boardId}/records/batch`, { records: Array.from({ length: Math.min(100, n - i) }, (_, j) => ({ values: valuesOf(i + j) })) }); };
    if (!flag("no-concurrency")) {
      const A = await board("Perf A same board", [...BASE_COLS, ...TEXT_COLS(MAXW)]);
      await add(A.id, MAXW * PER_WRITER, (i) => ({ serial: `Synthetic ${i}`, note: `n${i}`, kind: ["a", "b", "c"][i % 3], qty: String(i) }));
      for (let w = 0; w < MAXW; w += 1) { const b = await board(`Perf C${w}`, BASE_COLS); await add(b.id, PER_WRITER, (i) => ({ serial: `C${w} ${i}`, note: "", kind: "a", qty: String(i) })); }
      const D = await board("Perf D batch", BASE_COLS);
      await add(D.id, MAXW * 50, (i) => ({ serial: `D ${i}`, note: "", kind: "b", qty: String(i) }));
      await board("Perf E batch create", BASE_COLS);
      log(`concurrency boards A/C0..C${MAXW - 1}/D/E`);
    }
    for (const n of SIZES) {
      const b = await board(`Perf ${sizeName(n)}`, SIZE_COLS);
      for (let i = 0; i < n; i += 1000) { await add(b.id, Math.min(1000, n - i), (j) => sizeValues(i + j)); if ((i / 1000) % 10 === 9) log(`${sizeName(n)} ${i + 1000}/${n}`); }
      log(`size board ${sizeName(n)} = ${n}`);
    }
  } finally { server.close(); await built.close(); }
  return counts(target.uri, dbName);
}

(async () => {
  if (flag("drop")) { process.stdout.write(`${JSON.stringify({ database: dbName, dropped: await dropAll(target.uri, dbName) })}\n`); return; }
  if (flag("check")) { process.stdout.write(`${JSON.stringify({ database: dbName, ...(await counts(target.uri, dbName)) })}\n`); return; }
  process.stdout.write(`${JSON.stringify({ database: dbName, remote: target.remote, ...(await seed()) })}\n`);
})().catch((e) => { process.stderr.write(`g4-bench-seed: ${redact(e?.stack || e)}\n`); process.exitCode = 1; });
