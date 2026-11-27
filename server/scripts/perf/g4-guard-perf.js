// COMPARATIVE LOAD HARNESS for the G4 write guard (spec 19-G4-GUARD-PERFORMANCE.md, staging plan 20). Not part of the test
// suite (no *.test.js name), never run against production.
//
// LOCAL mode: every server it starts is scripts/perf/g4-perf-server.js on the isolated local test MongoDB (127.0.0.1:27027,
// .env.migration-test), in throwaway jarc_perf_* databases dropped at the end.
//   node scripts/perf/g4-guard-perf.js --variant base=<server dir> --variant guard=<server dir> [--variant engine=<server dir>]
//        [--reps 3] [--conc 1,5,10,25,50] [--scenarios a,b,c,d,e@1/5/10,e2,f,g,h@1/10/50] [--duration 5000] [--warmup 1000] [--out file.json]
//        [--keep-db] [--quiet 0] [--variant-gap 0] [--rep-gap 0] [--h-records 2000] [--timeout 30000]
//
// REMOTE mode (staging, plan 20 §1): the app under test is scripts/perf/g4-bench-supervisor.js on another host; this process
// only sends HTTP(S) requests and never touches a database. The data must have been written by g4-bench-seed.js.
//   node scripts/perf/g4-guard-perf.js --remote https://<bench host> --variant base --variant guard [--variant eng-off ...]
//        [--control-token-env BENCH_CONTROL_TOKEN] [--datasets S2k,S18k,S50k] [same options as above]
//   (or scripts/perf/g4-bench-load.js, which builds these options from BENCH_* variables)
// --remote must be https://, except http:// to loopback or a Railway private host (*.railway.internal). Every /__perf call
// carries "Authorization: Bearer $BENCH_CONTROL_TOKEN". Switching variant = POST /__perf/switch (a fresh process).
// Scenario ids may name a size board: a:S18k, d:S50k, f:S2k (the seeded "Perf S..." boards; f's token covers them).
//
// Same synthetic data for every variant, a fresh server process per variant and repetition, warm-up excluded. Variant order
// per repetition (plan 20 §4): R1 as given, R2 reversed, R3 pairs swapped (base,guard,eng-off,eng-on / eng-on,eng-off,guard,
// base / guard,base,eng-on,eng-off), then repeating.
// Scenarios (writers = concurrency):
//   a  different records, same board, same column        (PATCH /records/:id, column "note")
//   a0 as a, on the Item (name) column "serial"           (never convertible)
//   b  different columns, same board                      (PATCH /records/:id, writer w → column c<w>)
//   c  different boards                                    (PATCH /records/:id, writer w → board w)
//   d  batch updates, 50 records per request, one board    (PATCH /boards/:id/records)
//   e  spreadsheet import jobs (new board, worker path)    (upload → review → start → poll until done; fixed count = writers)
//   e2 batch create, 50 records per request, one board     (POST /boards/:id/records/batch — the browser's paste/CSV path)
//   f  token API reads during scenario-a writes            (5 readers GET /external/boards/:id/records; the token API is read-only)
//   f0 token API reads alone, no writers                  (writers = readers; the read-path baseline for f: a slower f with an
//                                                           equal f0 means the writers, not the read path, take the time)
//   g  concurrent conversion starts (engine only)          (writers distinct boards: preview, then all start at once; plus
//                                                           writers columns of ONE board: one start wins, the rest BOARD_BUSY)
//   h  writes DURING a running conversion (engine only)    (a fresh board of --h-records records; its dropdown column is being
//                                                           converted while writers patch another column of the same board;
//                                                           also reported: unrelated edits saved, conversion-induced 409s,
//                                                           retries, and a two-writer probe of genuine conflicts)
// Measured per cell: requests/s (2xx), median/p95/p99 latency, errors by status/code, timeouts, server process CPU and RSS,
// transaction calls/retries, driver-observed command failures (WriteConflict, TransientTransactionError label), the D7
// write-path registry of the server (board-queue wait p50/p95/max, queue timeouts, transaction retries by route class, guard
// refusals; null for a checkout without it), and, locally only, mongod serverStatus deltas (with the local instance's setup
// administrator, read-only command; skipped when not available) and mongod CPU.
const fs = require("fs"), os = require("os"), path = require("path"), crypto = require("crypto");
const { spawn, execFileSync } = require("child_process");

const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt; };
const flag = (name) => argv.includes(`--${name}`);
const REMOTE = opt("remote", null);
const variants = argv.flatMap((a, i) => (a === "--variant" ? [argv[i + 1]] : [])).map((v) => { const [name, dir] = v.split("="); return { name, dir: dir ? path.resolve(dir) : null }; });
if (variants.length < 1) throw new Error(REMOTE ? "--variant <name> is required (at least one)." : "--variant name=<server dir> is required (at least one).");
if (!REMOTE && variants.some((v) => !v.dir)) throw new Error("Local mode: --variant name=<server dir>.");
const CONTROL = REMOTE ? process.env[opt("control-token-env", "BENCH_CONTROL_TOKEN")] || "" : "";
if (REMOTE) {
  let u; try { u = new URL(REMOTE); } catch { throw new Error("--remote must be a URL."); }
  const privateHttp = u.protocol === "http:" && (["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) || u.hostname.endsWith(".railway.internal"));
  if (u.protocol !== "https:" && !privateHttp) throw new Error("--remote must be https:// (http:// only to loopback or *.railway.internal).");
  if (u.pathname !== "/" || u.search || u.username) throw new Error("--remote is a base URL (scheme, host, port) only.");
  if (CONTROL.length < 32) throw new Error("The control token variable (BENCH_CONTROL_TOKEN) must hold 32+ characters in remote mode.");
}
const BASE_URL = REMOTE ? REMOTE.replace(/\/$/, "") : null;
const REPS = Number(opt("reps", 3)), DURATION = Number(opt("duration", 5000)), WARMUP = Number(opt("warmup", 1000));
const QUIET = Number(opt("quiet", 0)), VARIANT_GAP = Number(opt("variant-gap", 0)), REP_GAP = Number(opt("rep-gap", 0));
const H_RECORDS = Number(opt("h-records", 2000));
const CONC = String(opt("conc", "1,5,10,25,50")).split(",").map(Number);
// A scenario may carry its own writer counts: e@1/5/10 (otherwise --conc).
const SCENARIO_SPECS = String(opt("scenarios", "a,b,c,d,e,e2,f,g")).split(",").filter(Boolean).map((x) => { const [id, w] = x.split("@"); return { id, writers: w ? w.split("/").map(Number) : null }; });
const SCENARIOS = SCENARIO_SPECS.map((x) => x.id);
const DATASETS = String(opt("datasets", "")).split(",").filter(Boolean);
for (const sc of SCENARIOS) { const [b, ds] = sc.split(":"); if (ds && (!["a", "d", "f"].includes(b) || !DATASETS.includes(ds))) throw new Error(`Scenario ${sc}: only a/d/f take a size board, and ${ds} must be listed in --datasets.`); }
if (!REMOTE && DATASETS.length) throw new Error("--datasets (seeded size boards) needs --remote (g4-bench-seed.js writes them).");
const OUT = opt("out", path.join(os.tmpdir(), `g4-guard-perf-${Date.now()}.json`));
const MAXW = Math.max(...CONC, ...SCENARIO_SPECS.flatMap((x) => x.writers || []));
const RUN = crypto.randomBytes(3).toString("hex");
const TIMEOUT_MS = Number(opt("timeout", 30000));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const perfHeaders = () => (REMOTE ? { Authorization: `Bearer ${CONTROL}` } : {});
const SERVER_SCRIPT = path.join(__dirname, "g4-perf-server.js");

// ---- mongod serverStatus (read-only) with the local instance's setup administrator (outside the repository); optional.
const { MongoClient } = require(path.join(__dirname, "..", "..", "node_modules", "mongodb"));
function adminUri() {
  try {
    const file = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), ".local", "share"), "jarc-migration-test", "admin.json");
    const a = JSON.parse(fs.readFileSync(file, "utf8"));
    return `mongodb://${encodeURIComponent(a.user)}:${encodeURIComponent(a.password)}@127.0.0.1:27027/?authSource=admin&directConnection=true`;
  } catch { return null; }
}
let adminClient = null;
const STATUS_PATHS = [
  "opcounters.insert", "opcounters.query", "opcounters.update", "opcounters.delete", "opcounters.getmore", "opcounters.command",
  "transactions.totalStarted", "transactions.totalCommitted", "transactions.totalAborted",
  "metrics.operation.writeConflicts", "metrics.operation.temporarilyUnavailableErrors",
  "queues.execution.write.totalTimeQueuedMicros", "queues.execution.read.totalTimeQueuedMicros",
  "wiredTiger.concurrentTransactions.write.totalTimeQueuedMicros"
];
const pick = (o, p) => p.split(".").reduce((x, k) => (x == null ? undefined : x[k]), o);
async function serverStatus() {
  if (!adminClient) return null;
  try {
    const s = await adminClient.db("admin").command({ serverStatus: 1, repl: 0, metrics: 1, locks: 1 });
    const out = {};
    for (const p of STATUS_PATHS) { const v = pick(s, p); if (typeof v === "number" || typeof v?.toNumber === "function") out[p] = Number(v); }
    let waits = 0, waitMicros = 0;
    for (const l of Object.values(s.locks || {})) { for (const v of Object.values(l.acquireWaitCount || {})) waits += Number(v); for (const v of Object.values(l.timeAcquiringMicros || {})) waitMicros += Number(v); }
    out["locks.acquireWaitCount"] = waits; out["locks.timeAcquiringMicros"] = waitMicros;
    out._writeTicketsOut = Number(pick(s, "queues.execution.write.out") ?? pick(s, "wiredTiger.concurrentTransactions.write.out") ?? NaN);
    return out;
  } catch { return null; }
}
// mongod's CPU time (Windows): one long-lived PowerShell answering on stdin (a fresh powershell per sample costs seconds).
let ps = null, psBuf = "";
const psWaits = [];
function mongodCpuMs() {
  if (process.platform !== "win32" || REMOTE) return Promise.resolve(null);
  if (!ps) {
    ps = spawn("powershell", ["-NoProfile", "-NoLogo", "-Command", "-"], { stdio: ["pipe", "pipe", "ignore"] });
    ps.stdout.on("data", (d) => { psBuf += d; let i; while ((i = psBuf.indexOf("\n")) >= 0) { const line = psBuf.slice(0, i).trim(); psBuf = psBuf.slice(i + 1); if (line && psWaits.length) psWaits.shift()(line); } });
    ps.on("error", () => { ps = null; });
  }
  return new Promise((resolve) => {
    const done = (line) => resolve(Number.isFinite(Number(line)) ? Number(line) : null);
    psWaits.push(done);
    ps.stdin.write("[Console]::Out.WriteLine((Get-Process mongod | Select-Object -First 1).TotalProcessorTime.TotalMilliseconds)\n");
    setTimeout(() => { const i = psWaits.indexOf(done); if (i >= 0) { psWaits.splice(i, 1); resolve(null); } }, 5000);
  });
}

// ---- HTTP
function client(session) {
  const headers = (method, json) => ({ Cookie: session.cookie, Origin: session.origin, ...(method !== "GET" ? { "X-CSRF-Token": session.csrf } : {}), ...(json ? { "Content-Type": "application/json" } : {}) });
  return async function call(method, url, body, { raw = null, bearer = null, contentType = null } = {}) {
    const init = { method, headers: bearer ? { Authorization: `Bearer ${bearer}` } : headers(method, body !== undefined && !raw), signal: AbortSignal.timeout(TIMEOUT_MS) };
    if (raw) { init.body = raw; init.headers["Content-Type"] = contentType || "application/octet-stream"; } else if (body !== undefined) init.body = JSON.stringify(body);
    const t0 = performance.now();
    try {
      const res = await fetch(session.url + url, init);
      const text = await res.text();
      let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = null; }
      return { status: res.status, body: json, ms: performance.now() - t0 };
    } catch (error) { return { status: error?.name === "TimeoutError" ? "timeout" : "neterr", body: null, ms: performance.now() - t0 }; }
  };
}

// Remote: ask the supervisor for a fresh process of variant v and wait until it serves a new session.
async function switchRemote(v) {
  const get = async () => { try { const r = await fetch(`${BASE_URL}/__perf/session`, { headers: perfHeaders(), signal: AbortSignal.timeout(10000) }); return r.status === 200 ? await r.json() : null; } catch { return null; } };
  const before = await get();
  const sw = await fetch(`${BASE_URL}/__perf/switch`, { method: "POST", headers: { ...perfHeaders(), "Content-Type": "application/json" }, body: JSON.stringify({ variant: v.name }) }).catch(() => null);
  if (!sw || sw.status !== 202) throw new Error(`switch to ${v.name} refused: ${sw?.status}`);
  for (let k = 0; k < 360; k += 1) {
    await sleep(1000);
    const s = await get();
    if (s && s.variant === v.name && (!before || s.pid !== before.pid || s.startedAt !== before.startedAt)) {
      const session = { ...s, url: BASE_URL };
      return { url: BASE_URL, session, call: client(session), stop: async () => {} };
    }
  }
  throw new Error(`variant ${v.name} did not come up`);
}
async function startServer(v, db, conversion) {
  if (REMOTE) return switchRemote(v);
  const child = spawn(process.execPath, [SERVER_SCRIPT, "--server-dir", v.dir, "--db", db, "--port", "0", ...(conversion ? ["--conversion", "true"] : [])], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  let err = "";
  child.stderr.on("data", (d) => { err += d; });
  const url = await new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (d) => { out += d; const m = /READY (\S+)/.exec(out); if (m) resolve(m[1]); });
    child.once("exit", (code) => reject(new Error(`perf server exited ${code}: ${err.slice(0, 2000)}`)));
    setTimeout(() => reject(new Error("perf server did not start")), 60000);
  });
  const session = await (await fetch(`${url}/__perf/session`)).json();
  return { child, url, session, call: client(session), stop: () => new Promise((r) => { child.once("exit", r); child.send("stop"); setTimeout(() => { try { child.kill(); } catch {} }, 5000); }) };
}
const perfStats = async (s) => (await fetch(`${s.url}/__perf/stats`, { headers: perfHeaders() })).json();
const perfReset = async (s) => fetch(`${s.url}/__perf/reset`, { method: "POST", headers: perfHeaders() });

// ---- Synthetic data (identical content for every variant; generated, never real)
const TEXT_COLS = Array.from({ length: MAXW }, (_, i) => ({ key: `c${i}`, label: `Col ${i}`, type: "text" }));
const BASE_COLS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "note", label: "Note", type: "text" }, { key: "kind", label: "Kind", type: "dropdown", options: ["a", "b", "c"] }, { key: "qty", label: "Qty", type: "text" }];
const PER_WRITER = 10;
async function must(r, what) { if (typeof r.status !== "number" || r.status >= 300) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.body)?.slice(0, 300)}`); return r.body; }
async function addRecords(call, boardId, n, valuesOf) {
  const ids = [];
  for (let i = 0; i < n; i += 100) {
    const body = await must(await call("POST", `/api/v1/boards/${boardId}/records/batch`, { records: Array.from({ length: Math.min(100, n - i) }, (_, j) => ({ values: valuesOf(i + j) })) }), "seed records");
    ids.push(...body.items.map((r) => ({ id: r.id, version: r.version })));
  }
  return ids;
}
async function seed(s) {
  const { call } = s;
  const ws = (await must(await call("POST", "/api/v1/workspaces", { name: "Perf (synthetic)" }), "workspace")).workspace;
  const board = async (name, columns) => (await must(await call("POST", `/api/v1/workspaces/${ws.id}/boards`, { name, columns }), "board")).board;
  const A = await board("Perf A same board", [...BASE_COLS, ...TEXT_COLS]);
  const aRecs = await addRecords(call, A.id, MAXW * PER_WRITER, (i) => ({ serial: `Synthetic ${i}`, note: `n${i}`, kind: ["a", "b", "c"][i % 3], qty: String(i) }));
  const C = [];
  for (let w = 0; w < MAXW; w += 1) { const b = await board(`Perf C${w}`, BASE_COLS); C.push({ id: b.id, recs: await addRecords(call, b.id, PER_WRITER, (i) => ({ serial: `C${w} ${i}`, note: "", kind: "a", qty: String(i) })) }); }
  const D = await board("Perf D batch", BASE_COLS);
  const dRecs = await addRecords(call, D.id, MAXW * 50, (i) => ({ serial: `D ${i}`, note: "", kind: "b", qty: String(i) }));
  const E = await board("Perf E batch create", BASE_COLS);
  const token = (await must(await call("POST", "/api/v1/me/api-tokens", { name: "Perf reader (synthetic)", workspaceId: ws.id, boardIds: [A.id], scopes: ["read"], expiresAt: new Date(Date.now() + 2 * 86400000).toISOString() }), "token")).secret;
  return { ws: ws.id, A: { id: A.id, recs: aRecs }, C, D: { id: D.id, recs: dRecs }, E: { id: E.id }, token };
}
// Remote: the data written by g4-bench-seed.js, found by board name; record IDs and versions read through the API (the first
// records of each board only: writers own fixed slices). One read-only token per variant, issued here (the token key is the
// same in every process of that variant's database).
async function listRecords(call, boardId, max = Infinity) {
  const out = []; let after = null;
  for (;;) { const r = await must(await call("GET", `/api/v1/boards/${boardId}/records?limit=500${after ? `&cursor=${encodeURIComponent(after)}` : ""}`), "list"); for (const x of r.items) { if (out.length >= max) break; out.push({ id: x.id, version: x.version }); } if (!r.nextCursor || !r.items.length || out.length >= max) break; after = r.nextCursor; }
  return out;
}
async function discover(s) {
  const { call } = s;
  const wss = (await must(await call("GET", "/api/v1/workspaces"), "workspaces")).items.filter((w) => w.name === "Perf (synthetic)");
  if (wss.length !== 1) throw new Error(`expected one "Perf (synthetic)" workspace, found ${wss.length} (run g4-bench-seed.js first)`);
  const ws = wss[0];
  const boards = new Map((await must(await call("GET", `/api/v1/workspaces/${ws.id}/boards`), "boards")).items.map((b) => [b.name, b]));
  const byName = (n) => { const b = boards.get(n); if (!b) throw new Error(`board "${n}" missing (seed with --max-writers ${MAXW}${DATASETS.length ? ` and --sizes for ${DATASETS.join(",")}` : ""})`); return b; };
  const A = byName("Perf A same board"), D = byName("Perf D batch"), E = byName("Perf E batch create");
  const aRecs = await listRecords(call, A.id, MAXW * PER_WRITER), dRecs = await listRecords(call, D.id, MAXW * 50);
  if (aRecs.length < MAXW * PER_WRITER || dRecs.length < MAXW * 50) throw new Error(`the seeded boards are too small for ${MAXW} writers (seed with --max-writers ${MAXW})`);
  const C = [];
  for (let w = 0; w < MAXW; w += 1) { const b = byName(`Perf C${w}`); C.push({ id: b.id, recs: await listRecords(call, b.id, PER_WRITER) }); }
  const sizes = {};
  for (const ds of DATASETS) { const b = byName(`Perf ${ds}`); sizes[ds] = { id: b.id, recs: await listRecords(call, b.id, MAXW * 50) }; }
  const token = (await must(await call("POST", "/api/v1/me/api-tokens", { name: `Perf reader ${RUN} (synthetic)`, workspaceId: ws.id, boardIds: [A.id, ...Object.values(sizes).map((x) => x.id)], scopes: ["read"], expiresAt: new Date(Date.now() + 2 * 86400000).toISOString() }), "token")).secret;
  return { ws: ws.id, A: { id: A.id, recs: aRecs }, C, D: { id: D.id, recs: dRecs }, E: { id: E.id }, sizes, token };
}
// Record versions move during a run: re-read them at the start of every server process (cheap, outside the timings).
async function refreshVersions(s, data) {
  const load = async (boardId) => { const map = new Map(); let after = null; for (;;) { const r = await must(await s.call("GET", `/api/v1/boards/${boardId}/records?limit=500${after ? `&cursor=${encodeURIComponent(after)}` : ""}`), "list"); for (const x of r.items) map.set(x.id, x.version); if (!r.nextCursor) break; after = r.nextCursor; if (!r.items.length) break; } return map; };
  const apply = (recs, map) => recs.forEach((r) => { if (map.has(r.id)) r.version = map.get(r.id); });
  apply(data.A.recs, await load(data.A.id)); apply(data.D.recs, await load(data.D.id));
  for (const c of data.C) apply(c.recs, await load(c.id));
  for (const x of Object.values(data.sizes || {})) apply(x.recs, new Map((await listRecords(s.call, x.id, x.recs.length)).map((r) => [r.id, r.version])));
}

// ---- Load loop: `writers` async workers for warmup + duration; only requests that START in the measured window count.
async function loop(writers, step, { warmup = WARMUP, duration = DURATION } = {}) {
  const t0 = performance.now(), measureFrom = t0 + warmup, end = measureFrom + duration;
  const lat = [], errors = {}; let ok = 0, timeouts = 0, total = 0;
  await Promise.all(Array.from({ length: writers }, async (_, w) => {
    let i = 0;
    while (performance.now() < end) {
      const started = performance.now();
      const r = await step(w, i++);
      if (started < measureFrom) continue;
      total += 1;
      if (r.status === "timeout") timeouts += 1;
      if (typeof r.status === "number" && r.status < 300) { ok += 1; lat.push(r.ms); } else { const k = `${r.status} ${r.body?.error?.code || ""}`.trim(); errors[k] = (errors[k] || 0) + 1; }
    }
  }));
  return { ok, total, timeouts, errors, lat, seconds: duration / 1000 };
}
const pct = (arr, p) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
const summarize = (r) => ({ rps: +(r.ok / r.seconds).toFixed(1), ok: r.ok, total: r.total, p50: +(pct(r.lat, 50) ?? NaN).toFixed(1), p95: +(pct(r.lat, 95) ?? NaN).toFixed(1), p99: +(pct(r.lat, 99) ?? NaN).toFixed(1), errorRate: r.total ? +((r.total - r.ok) / r.total).toFixed(4) : 0, timeouts: r.timeouts, errors: r.errors });

// Versioned PATCH of one owned record; a 409 CONFLICT on the version re-reads it (should not happen: writers own their records).
// tally (optional): counts the re-reads after a CONFLICT (the client's retry path).
function patchStep(s, recsOf, keyOf, tally = null) {
  return async (w, i) => {
    const recs = recsOf(w), rec = recs[i % recs.length];
    const r = await s.call("PATCH", `/api/v1/records/${rec.id}`, { expectedVersion: rec.version, values: { [keyOf(w)]: `v${w}-${i}-${RUN}` } });
    if (r.status === 200) rec.version = r.body.record.version;
    else if (r.status === 409 && r.body?.error?.code === "CONFLICT") { if (tally) tally.retries += 1; const g = await s.call("GET", `/api/v1/records/${rec.id}`); if (g.status === 200) rec.version = g.body.record.version; }
    return r;
  };
}
// Scenario h's genuine-conflict probe: every 250 ms two writers save the SAME record from the same read version (as two people
// would); exactly one must be refused with 409 CONFLICT. Runs beside the measured writers on a record none of them owns.
async function contestedPairs(s, rec, until) {
  const out = { rounds: 0, bothSaved: 0, genuineConflicts: 0, other: 0 };
  while (performance.now() < until) {
    const g = await s.call("GET", `/api/v1/records/${rec.id}`);
    if (g.status === 200) {
      const v = g.body.record.version, n = out.rounds;
      const rs = await Promise.all([0, 1].map((k) => s.call("PATCH", `/api/v1/records/${rec.id}`, { expectedVersion: v, values: { qty: `pair-${n}-${k}` } })));
      out.rounds += 1;
      const ok = rs.filter((r) => r.status === 200).length, conflicts = rs.filter((r) => r.status === 409 && r.body?.error?.code === "CONFLICT").length;
      if (ok === 2) out.bothSaved += 1; out.genuineConflicts += conflicts; out.other += 2 - ok - conflicts;
    }
    await sleep(250);
  }
  return out;
}

// The D7 registry since the last reset (null for a checkout without it): board-queue wait, queue timeouts, transaction
// calls/retries/failures by route class, guard refusals, server-side write latency.
function writesOf(w) {
  if (!w) return null;
  const t = (name) => { const by = w.timings?.[name] || {}; const out = {}; for (const [l, h] of Object.entries(by)) out[l] = { count: h.count, avgMs: h.avgMs, p50Ms: h.p50Ms, p95Ms: h.p95Ms, maxMs: h.maxMs }; return out; };
  const c = (name) => w.counters?.[name] || { total: 0, by: {} };
  const q = w.timings?.["queue.wait"]?.all || { count: 0, avgMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  return { queueWait: { count: q.count, avgMs: q.avgMs, p50Ms: q.p50Ms, p95Ms: q.p95Ms, maxMs: q.maxMs }, queueWaitBy: w.timings?.["queue.waitBy"] ? t("queue.waitBy") : null, queueTimeouts: c("queue.timeouts").total, txCalls: c("tx.calls").by, txRetries: c("tx.retries").by, txFailures: c("tx.failures").by, guardRefusals: c("guard.refusals").by, writeRecord: t("write.record"), writeBatch: t("write.batch"), engine: engineOf(w) };
}
// The conversion engine's batch figures (null for a checkout without them): transaction re-runs as the driver counted them
// (tx.retries conversion — the only figure a checkout before the contention fix has), and with the fix the batch retries,
// halvings, re-queues and the committed batches by attempts needed (max / p95 from those buckets).
const ATTEMPT_BUCKETS = [["a1", 1], ["a2", 2], ["a3", 3], ["a4", 4], ["a5_8", 8], ["a9_16", 16], ["a17plus", Infinity]];
function engineOf(w) {
  const by = w.counters?.["conversion.batchAttempts"]?.by;
  const c = (name) => w.counters?.[name]?.total ?? null;
  const out = { txCalls: w.counters?.["tx.calls"]?.by?.conversion ?? 0, txRetries: w.counters?.["tx.retries"]?.by?.conversion ?? 0, batch: w.timings?.["conversion.batch"]?.apply ? { count: w.timings["conversion.batch"].apply.count, p50Ms: w.timings["conversion.batch"].apply.p50Ms, p95Ms: w.timings["conversion.batch"].apply.p95Ms, maxMs: w.timings["conversion.batch"].apply.maxMs } : null };
  if (!w.counters || !("conversion.batchRetries" in w.counters) && !by) return { ...out, batchRetries: null };
  const n = by ? Object.values(by).reduce((a, b) => a + b, 0) : 0;
  const upTo = (q) => { let seen = 0; for (const [k, v] of ATTEMPT_BUCKETS) { seen += by?.[k] || 0; if (n && seen >= Math.ceil(q * n)) return v; } return n ? Infinity : null; };
  return { ...out, batchRetries: c("conversion.batchRetries") ?? 0, batchShrinks: c("conversion.batchShrinks") ?? 0, batchRequeues: c("conversion.batchRequeues") ?? 0, batches: n, attemptsBuckets: by || {}, attemptsP95: upTo(0.95), attemptsMax: upTo(1) };
}

// Scenario h's board (outside the timings): a fresh board of H_RECORDS records whose dropdown "kind" will be converted.
async function prepareH(s, data, writers) {
  const b = (await must(await s.call("POST", `/api/v1/workspaces/${data.ws}/boards`, { name: `Perf H ${RUN} ${writers} ${Date.now() % 100000}`, columns: BASE_COLS }), "board")).board;
  const recs = await addRecords(s.call, b.id, Math.max(H_RECORDS, writers * PER_WRITER), (i) => ({ serial: `H ${i}`, note: "", kind: ["a", "b", "c"][i % 3], qty: String(i) }));
  const p = await must(await s.call("POST", `/api/v1/boards/${b.id}/columns/kind/conversions/preview`, { type: "dropdown", multiple: true }), "preview");
  return { id: b.id, recs, previewToken: p.preview.previewToken };
}

async function cell(s, scenario, writers, data) {
  const [kind, dataset] = scenario.split(":");
  const sized = dataset ? data.sizes[dataset] : null;
  const hBoard = kind === "h" && s.session.conversion ? await prepareH(s, data, writers) : null;
  if (kind === "h" && !hBoard) return null;
  await perfReset(s);
  const before = { stats: await perfStats(s), ss: await serverStatus(), mongod: await mongodCpuMs(), wall: performance.now() };
  let rssMax = before.stats.memory.rss;
  const sampler = setInterval(async () => { try { rssMax = Math.max(rssMax, (await perfStats(s)).memory.rss); } catch {} }, 1000);
  let result, extra = {};
  const own = (recs) => (w) => recs.slice(w * PER_WRITER, (w + 1) * PER_WRITER);
  try {
    if (kind === "a" && sized) result = summarize(await loop(writers, patchStep(s, own(sized.recs), () => "note")));
    else if (kind === "d" && sized) {
      result = summarize(await loop(writers, batchStep(s, sized)));
      result.recordsPerSecond = +(result.rps * 50).toFixed(1);
    } else if (kind === "f" && sized) {
      result = await withReaders(s, data, sized.id, () => loop(writers, patchStep(s, own(sized.recs), () => "note")), extra);
    } else if (kind === "h") {
      // Start the conversion, then writers on another column of the same board for warm-up + duration.
      const started = await s.call("POST", `/api/v1/boards/${hBoard.id}/columns/kind/conversions`, { type: "dropdown", multiple: true, previewToken: hBoard.previewToken, confirmApiImpact: true });
      if (started.status !== 202) throw new Error(`h: conversion start ${started.status} ${started.body?.error?.code || ""}`);
      const conv = started.body.conversion, t0 = performance.now();
      let doneAt = null, state = null;
      const watch = (async () => { for (let k = 0; k < 4800 && doneAt === null; k += 1) { const g = await s.call("GET", `/api/v1/boards/${hBoard.id}/conversions/${conv.id}`); state = g.body?.conversion?.state || state; if (["done", "blocked", "cancelled", "failed"].includes(state)) { doneAt = performance.now() - t0; break; } await sleep(500); } })();
      // Writers own disjoint records, so every 409 CONFLICT they get is caused by the conversion alone; the pair probe (a record
      // outside their slices) measures genuine conflicts, which must still be refused.
      const tally = { retries: 0 }, spare = hBoard.recs.length > writers * PER_WRITER ? hBoard.recs.at(-1) : null;
      const pairs = spare ? contestedPairs(s, spare, performance.now() + WARMUP + DURATION) : Promise.resolve(null);
      result = summarize(await loop(writers, patchStep(s, (w) => hBoard.recs.slice(w * PER_WRITER, (w + 1) * PER_WRITER), () => "note", tally)));
      const measuredEndS = (WARMUP + DURATION) / 1000;
      await watch;
      result.conversion = { records: hBoard.recs.length, finalState: state, doneSeconds: doneAt === null ? null : +(doneAt / 1000).toFixed(1), overlapSeconds: +Math.max(0, Math.min(measuredEndS, doneAt === null ? measuredEndS : doneAt / 1000) - WARMUP / 1000).toFixed(1) };
      result.edits = { unrelatedOk: result.ok, conversionConflicts: result.errors["409 CONFLICT"] || 0, conversionConflictRate: result.total ? +((result.errors["409 CONFLICT"] || 0) / result.total).toFixed(4) : 0, retries: tally.retries, pairs: await pairs };
    } else if (scenario === "a") result = summarize(await loop(writers, patchStep(s, own(data.A.recs), () => "note")));
    else if (scenario === "a0") result = summarize(await loop(writers, patchStep(s, own(data.A.recs), () => "serial"))); // the Item (name) column
    else if (scenario === "b") result = summarize(await loop(writers, patchStep(s, own(data.A.recs), (w) => `c${w}`)));
    else if (scenario === "c") result = summarize(await loop(writers, patchStep(s, (w) => data.C[w].recs, () => "note")));
    else if (scenario === "d") {
      result = summarize(await loop(writers, batchStep(s, data.D)));
      result.recordsPerSecond = +(result.rps * 50).toFixed(1);
    } else if (scenario === "e2") {
      result = summarize(await loop(writers, async (w, i) => s.call("POST", `/api/v1/boards/${data.E.id}/records/batch`, { records: Array.from({ length: 50 }, (_, j) => ({ values: { serial: `E ${w}-${i}-${j}`, note: "x", kind: "c", qty: String(j) } })) })));
      result.recordsPerSecond = +(result.rps * 50).toFixed(1);
    } else if (scenario === "e") {
      // `writers` imports at once, 200 rows each (2 batches): end-to-end time per import (upload → done) and total rows/s.
      const csv = Buffer.from(["Item,Note,Qty", ...Array.from({ length: 200 }, (_, i) => `Imported ${i},note ${i},${i}`)].join("\n"));
      const t0 = performance.now();
      const per = await Promise.all(Array.from({ length: writers }, async (_, w) => {
        const st = performance.now();
        // 429 IMPORT_BUSY (a few files read at once, by design): retry like the browser does.
        let up, busy = 0;
        for (;;) { up = await s.call("POST", `/api/v1/workspaces/${data.ws}/imports?name=perf-${w}-${RUN}-${writers}.csv`, undefined, { raw: Buffer.concat([csv, Buffer.from(`\nUnique ${w} ${RUN} ${writers},x,0`)]), contentType: "text/csv" }); if (up.status !== 429 || busy > 2400) break; busy += 1; await new Promise((r) => setTimeout(r, 50)); }
        if (up.status !== 201) return { ok: false, status: up.status, code: up.body?.error?.code };
        const id = up.body.import.id;
        const rv = await s.call("PATCH", `/api/v1/imports/${id}`, { boardName: `Imported ${w} ${RUN}` });
        if (rv.status !== 200) return { ok: false, status: rv.status, code: rv.body?.error?.code };
        const go = await s.call("POST", `/api/v1/imports/${id}/start`, { confirmNewBoard: true, repeat: true });
        if (go.status !== 200) return { ok: false, status: go.status, code: go.body?.error?.code };
        for (let k = 0; k < 6000; k += 1) {
          const g = await s.call("GET", `/api/v1/imports/${id}`);
          const status = g.body?.import?.status;
          if (status && !["queued", "running"].includes(status)) return { ok: status === "done", status, ms: performance.now() - st, imported: g.body.import.imported };
          await new Promise((r) => setTimeout(r, 50));
        }
        return { ok: false, status: "timeout" };
      }));
      const wall = (performance.now() - t0) / 1000, okd = per.filter((p) => p.ok), lat = okd.map((p) => p.ms);
      const errors = {}; for (const p of per.filter((x) => !x.ok)) errors[`${p.status} ${p.code || ""}`.trim()] = (errors[`${p.status} ${p.code || ""}`.trim()] || 0) + 1;
      result = { rps: +(okd.length / wall).toFixed(2), ok: okd.length, total: per.length, p50: +(pct(lat, 50) ?? NaN).toFixed(0), p95: +(pct(lat, 95) ?? NaN).toFixed(0), p99: +(pct(lat, 99) ?? NaN).toFixed(0), errorRate: +((per.length - okd.length) / per.length).toFixed(4), timeouts: per.filter((p) => p.status === "timeout").length, errors, rowsPerSecond: +(okd.reduce((n, p) => n + (p.imported || 0), 0) / wall).toFixed(1), wallSeconds: +wall.toFixed(2) };
    } else if (scenario === "f0") {
      result = summarize(await loop(writers, async () => s.call("GET", `/api/v1/external/boards/${data.A.id}/records?limit=50`, undefined, { bearer: data.token })));
    } else if (scenario === "f") {
      // Writers on board A (scenario a) + 5 token-API readers of board A's records, concurrently.
      result = await withReaders(s, data, data.A.id, () => loop(writers, patchStep(s, own(data.A.recs), () => "note")), extra);
    } else if (scenario === "g") {
      if (!s.session.conversion) return null;
      // writers distinct boards (200 records each, dropdown → dropdown with several values): preview each, then start all at once.
      const boards = [];
      for (let w = 0; w < writers; w += 1) {
        const b = (await must(await s.call("POST", `/api/v1/workspaces/${data.ws}/boards`, { name: `Perf G${w} ${RUN}`, columns: BASE_COLS }), "board")).board;
        await addRecords(s.call, b.id, 200, (i) => ({ serial: `G ${i}`, note: "", kind: ["a", "b", "c"][i % 3], qty: String(i) }));
        const p = await must(await s.call("POST", `/api/v1/boards/${b.id}/columns/kind/conversions/preview`, { type: "dropdown", multiple: true }), "preview");
        boards.push({ id: b.id, token: p.preview.previewToken });
      }
      await perfReset(s);
      const t0 = performance.now();
      const starts = await Promise.all(boards.map((b) => s.call("POST", `/api/v1/boards/${b.id}/columns/kind/conversions`, { type: "dropdown", multiple: true, previewToken: b.token, confirmApiImpact: true })));
      const startWall = performance.now() - t0;
      const ok = starts.filter((r) => r.status === 202), lat = starts.map((r) => r.ms);
      // until every job is done
      let doneAt = null;
      for (let k = 0; k < 2400 && ok.length; k += 1) {
        const states = await Promise.all(ok.map((r) => s.call("GET", `/api/v1/boards/${r.body.conversion.boardId || boards[starts.indexOf(r)].id}/conversions/${r.body.conversion.id}`)));
        if (states.every((x) => ["done", "blocked", "cancelled"].includes(x.body?.conversion?.state))) { doneAt = performance.now() - t0; break; }
        await new Promise((r) => setTimeout(r, 250));
      }
      // Same board, `writers` columns, all at once: exactly one start must win (uniq_active_board).
      const cols = Array.from({ length: Math.max(2, writers) }, (_, i) => ({ key: `k${i}`, label: `K${i}`, type: "dropdown", options: ["a", "b", "c"] }));
      const one = (await must(await s.call("POST", `/api/v1/workspaces/${data.ws}/boards`, { name: `Perf G1 ${RUN} ${writers}`, columns: [BASE_COLS[0], ...cols] }), "board")).board;
      await addRecords(s.call, one.id, 50, (i) => Object.fromEntries([["serial", `S ${i}`], ...cols.map((c) => [c.key, "a"])]));
      const toks = [];
      for (const c of cols) toks.push((await must(await s.call("POST", `/api/v1/boards/${one.id}/columns/${c.key}/conversions/preview`, { type: "dropdown", multiple: true }), "preview")).preview.previewToken);
      const same = await Promise.all(cols.map((c, i) => s.call("POST", `/api/v1/boards/${one.id}/columns/${c.key}/conversions`, { type: "dropdown", multiple: true, previewToken: toks[i], confirmApiImpact: true })));
      const codes = {}; for (const r of same) { const k = r.status === 202 ? "202" : `${r.status} ${r.body?.error?.code || ""}`; codes[k] = (codes[k] || 0) + 1; }
      result = { rps: +(ok.length / (startWall / 1000)).toFixed(1), ok: ok.length, total: starts.length, p50: +pct(lat, 50).toFixed(1), p95: +pct(lat, 95).toFixed(1), p99: +pct(lat, 99).toFixed(1), errorRate: +((starts.length - ok.length) / starts.length).toFixed(4), timeouts: starts.filter((r) => r.status === "timeout").length, errors: Object.fromEntries(starts.filter((r) => r.status !== 202).map((r) => [`${r.status} ${r.body?.error?.code || ""}`, 1])), allDoneSeconds: doneAt ? +(doneAt / 1000).toFixed(1) : null, sameBoardStarts: codes };
    }
  } finally { clearInterval(sampler); }
  if (!result) return null;
  const after = { stats: await perfStats(s), ss: await serverStatus(), mongod: await mongodCpuMs(), wall: performance.now() };
  const wallMs = after.wall - before.wall;
  const cpuMs = (after.stats.cpu.user + after.stats.cpu.system - before.stats.cpu.user - before.stats.cpu.system) / 1000;
  const ssDelta = before.ss && after.ss ? Object.fromEntries(Object.keys(after.ss).filter((k) => !k.startsWith("_")).map((k) => [k, after.ss[k] - (before.ss[k] ?? 0)])) : null;
  const c = after.stats.counters;
  return {
    ...result, ...extra,
    node: { cpuPercentOfCore: +((cpuMs / wallMs) * 100).toFixed(1), cpuMs: +cpuMs.toFixed(0), rssMB: +(after.stats.memory.rss / 1048576).toFixed(1), rssMaxMB: +(Math.max(rssMax, after.stats.memory.rss) / 1048576).toFixed(1) },
    tx: c.tx, writeConflicts: c.failures.WriteConflict || 0, transientLabels: c.labels.TransientTransactionError || 0, failures: c.failures,
    commands: c.commands, mongodCpuPercentOfCore: before.mongod != null && after.mongod != null ? +(((after.mongod - before.mongod) / wallMs) * 100).toFixed(1) : null, serverStatus: ssDelta,
    writes: writesOf(after.stats.writes)
  };
}

// 50-record batch update of writer w's own 50 records of a board ({ id, recs }).
function batchStep(s, board) {
  return async (w, i) => {
    const recs = board.recs.slice(w * 50, (w + 1) * 50);
    const r = await s.call("PATCH", `/api/v1/boards/${board.id}/records`, { items: recs.map((x) => ({ id: x.id, expectedVersion: x.version, values: { note: `b${w}-${i}-${RUN}` } })) });
    if (r.status === 200) { const m = new Map(r.body.items.map((x) => [x.id, x.version])); recs.forEach((x) => { if (m.has(x.id)) x.version = m.get(x.id); }); }
    else if (r.status === 409) { for (const x of recs) { const g = await s.call("GET", `/api/v1/records/${x.id}`); if (g.status === 200) x.version = g.body.record.version; } }
    return r;
  };
}
// Writers (run()) + 5 token-API readers of boardId's records, concurrently; the readers' figures go to extra.tokenReads.
async function withReaders(s, data, boardId, run, extra) {
  const stopAt = { v: false }, rlat = []; let rok = 0, rtotal = 0; const rerr = {};
  const readers = Promise.all(Array.from({ length: 5 }, async () => {
    const t0 = performance.now();
    while (!stopAt.v) {
      const st = performance.now();
      const r = await s.call("GET", `/api/v1/external/boards/${boardId}/records?limit=50`, undefined, { bearer: data.token });
      if (st - t0 < WARMUP) continue;
      rtotal += 1; if (r.status === 200) { rok += 1; rlat.push(r.ms); } else rerr[r.status] = (rerr[r.status] || 0) + 1;
    }
  }));
  const result = summarize(await run());
  stopAt.v = true; await readers;
  extra.tokenReads = { rps: +(rok / (DURATION / 1000)).toFixed(1), ok: rok, total: rtotal, p50: +(pct(rlat, 50) ?? NaN).toFixed(1), p95: +(pct(rlat, 95) ?? NaN).toFixed(1), p99: +(pct(rlat, 99) ?? NaN).toFixed(1), errors: rerr };
  return result;
}

async function main() {
  const au = REMOTE ? null : adminUri();
  if (au) { adminClient = new MongoClient(au, { serverSelectionTimeoutMS: 3000 }); try { await adminClient.connect(); await adminClient.db("admin").command({ ping: 1 }); } catch { adminClient = null; } }
  const dbs = REMOTE ? {} : Object.fromEntries(variants.map((v) => [v.name, `jarc_perf_${RUN}_${v.name.replace(/[^a-z0-9]/gi, "").toLowerCase()}`]));
  const data = {}, results = [];
  const meta = { started: new Date().toISOString(), run: RUN, target: REMOTE ? { remote: true, host: new URL(REMOTE).host } : { remote: false }, host: { cpus: os.cpus().length, cpu: os.cpus()[0]?.model, memGB: +(os.totalmem() / 1073741824).toFixed(1), node: process.version, platform: process.platform }, reps: REPS, durationMs: DURATION, warmupMs: WARMUP, quietMs: QUIET, variantGapMs: VARIANT_GAP, repGapMs: REP_GAP, conc: CONC, scenarios: SCENARIO_SPECS, datasets: DATASETS, hRecords: H_RECORDS, variants: variants.map((v) => ({ name: v.name, ...(REMOTE ? {} : { dir: v.dir }) })), order: [], serverStatus: Boolean(adminClient) };
  const save = () => fs.writeFileSync(OUT, JSON.stringify({ meta, results }, null, 1));
  try {
    for (let rep = 0; rep < REPS; rep += 1) {
      const order = rep % 3 === 0 ? variants : rep % 3 === 1 ? [...variants].reverse() : variants.flatMap((v, i, all) => (i % 2 ? [] : all[i + 1] ? [all[i + 1], v] : [v]));
      meta.order.push(order.map((v) => v.name));
      if (rep > 0 && REP_GAP) await sleep(REP_GAP);
      for (const [vi, v] of order.entries()) {
        if (vi > 0 && VARIANT_GAP) await sleep(VARIANT_GAP);
        const conversion = /^(engine|eng-on)/.test(v.name); // e.g. engine, eng-on, eng-on-prefix (switch on); eng-off = switch off
        const s = await startServer(v, dbs[v.name], conversion);
        try {
          if (!data[v.name]) { process.stdout.write(`[${v.name}] ${REMOTE ? "discovering the seeded data" : "seeding"}…\n`); data[v.name] = REMOTE ? await discover(s) : await seed(s); } else await refreshVersions(s, data[v.name]);
          // Server warm-up (excluded): a few writes of every kind.
          await loop(5, patchStep(s, (w) => data[v.name].A.recs.slice(w * PER_WRITER, (w + 1) * PER_WRITER), () => "note"), { warmup: 0, duration: 1500 });
          for (const { id: scenario, writers: own } of SCENARIO_SPECS) {
            if ((scenario === "g" || scenario === "h") && !conversion) continue;
            for (const writers of own || CONC) {
              const r = await cell(s, scenario, writers, data[v.name]);
              if (!r) continue;
              results.push({ rep, variant: v.name, scenario, writers, ...r });
              process.stdout.write(`rep ${rep} ${v.name.padEnd(7)} ${scenario.padEnd(6)} w=${String(writers).padStart(2)} ${r.tokenReads ? `tokenReads rps=${r.tokenReads.rps} p95=${r.tokenReads.p95} | writers ` : ""}rps=${r.rps} p50=${r.p50} p95=${r.p95} p99=${r.p99} err=${r.errorRate} retries=${r.tx.retries} wc=${r.writeConflicts} qwait95=${r.writes ? r.writes.queueWait.p95Ms : "n/a"} cpu=${r.node.cpuPercentOfCore}%\n`);
              save();
              if (QUIET) await sleep(QUIET);
            }
          }
        } finally { await s.stop(); }
      }
    }
  } finally {
    meta.finished = new Date().toISOString(); save();
    if (!flag("keep-db") && !REMOTE) {
      const uri = (/JARC_MIGRATION_TEST_MONGODB_URI\s*=\s*(\S+)/.exec(fs.readFileSync(path.resolve(__dirname, "..", "..", "..", ".env.migration-test"), "utf8")) || [])[1];
      const c = new MongoClient(uri); await c.connect();
      // The test user (readWriteAnyDatabase) may not dropDatabase: drop every collection (an empty database disappears).
      for (const name of Object.values(dbs)) { const d = c.db(name); for (const x of await d.listCollections({}, { nameOnly: true }).toArray()) await d.collection(x.name).drop().catch(() => {}); }
      await c.close();
    }
    await adminClient?.close();
    ps?.kill();
  }
  process.stdout.write(`results: ${OUT}\n`);
}
main().catch((e) => { console.error(e); process.exit(1); });
