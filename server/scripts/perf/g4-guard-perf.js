// LOCAL COMPARATIVE LOAD HARNESS for the G4 write guard (spec 19-G4-GUARD-PERFORMANCE.md). Not part of the test suite (no
// *.test.js name), never run against production: every server it starts is scripts/perf/g4-perf-server.js on the isolated
// local test MongoDB (127.0.0.1:27027, .env.migration-test), in throwaway jarc_perf_* databases dropped at the end.
//
//   node scripts/perf/g4-guard-perf.js --variant base=<server dir> --variant guard=<server dir> [--variant engine=<server dir>]
//        [--reps 3] [--conc 1,5,10,25,50] [--scenarios a,b,c,d,e,e2,f,g] [--duration 5000] [--warmup 1000] [--out file.json]
//        [--keep-db]
//
// Same machine, same synthetic data (seeded identically through each variant's own API), alternating variant order per
// repetition (base,guard / guard,base / ...), a fresh server process per variant and repetition, warm-up excluded.
// Scenarios (writers = concurrency):
//   a  different records, same board, same column        (PATCH /records/:id, column "note")
//   a0 as a, on the Item (name) column "serial"           (never convertible)
//   b  different columns, same board                      (PATCH /records/:id, writer w → column c<w>)
//   c  different boards                                    (PATCH /records/:id, writer w → board w)
//   d  batch updates, 50 records per request, one board    (PATCH /boards/:id/records)
//   e  spreadsheet import jobs (new board, worker path)    (upload → review → start → poll until done; fixed count = writers)
//   e2 batch create, 50 records per request, one board     (POST /boards/:id/records/batch — the browser's paste/CSV path)
//   f  token API reads during scenario-a writes            (5 readers GET /external/boards/:id/records; the token API is read-only)
//   g  concurrent conversion starts (engine only)          (writers distinct boards: preview, then all start at once; plus
//                                                           writers columns of ONE board: one start wins, the rest BOARD_BUSY)
// Measured per cell: requests/s (2xx), median/p95/p99 latency, errors by status/code, timeouts, server process CPU and RSS,
// transaction calls/retries, driver-observed command failures (WriteConflict, TransientTransactionError label), and mongod
// serverStatus deltas (with the local instance's setup administrator, read-only command; skipped when not available).
const fs = require("fs"), os = require("os"), path = require("path"), crypto = require("crypto");
const { spawn, execFileSync } = require("child_process");

const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt; };
const flag = (name) => argv.includes(`--${name}`);
const variants = argv.flatMap((a, i) => (a === "--variant" ? [argv[i + 1]] : [])).map((v) => { const [name, dir] = v.split("="); return { name, dir: path.resolve(dir) }; });
if (variants.length < 1) throw new Error("--variant name=<server dir> is required (at least one).");
const REPS = Number(opt("reps", 3)), DURATION = Number(opt("duration", 5000)), WARMUP = Number(opt("warmup", 1000));
const CONC = String(opt("conc", "1,5,10,25,50")).split(",").map(Number);
const SCENARIOS = String(opt("scenarios", "a,b,c,d,e,e2,f,g")).split(",");
const OUT = opt("out", path.join(os.tmpdir(), `g4-guard-perf-${Date.now()}.json`));
const MAXW = Math.max(...CONC);
const RUN = crypto.randomBytes(3).toString("hex");
const TIMEOUT_MS = 30000;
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
  if (process.platform !== "win32") return Promise.resolve(null);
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

async function startServer(v, db, conversion) {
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
const perfStats = async (s) => (await fetch(`${s.url}/__perf/stats`)).json();
const perfReset = async (s) => fetch(`${s.url}/__perf/reset`, { method: "POST" });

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
// Record versions move during a run: re-read them at the start of every server process (cheap, outside the timings).
async function refreshVersions(s, data) {
  const load = async (boardId) => { const map = new Map(); let after = null; for (;;) { const r = await must(await s.call("GET", `/api/v1/boards/${boardId}/records?limit=500${after ? `&cursor=${encodeURIComponent(after)}` : ""}`), "list"); for (const x of r.items) map.set(x.id, x.version); if (!r.nextCursor) break; after = r.nextCursor; if (!r.items.length) break; } return map; };
  const apply = (recs, map) => recs.forEach((r) => { if (map.has(r.id)) r.version = map.get(r.id); });
  apply(data.A.recs, await load(data.A.id)); apply(data.D.recs, await load(data.D.id));
  for (const c of data.C) apply(c.recs, await load(c.id));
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
function patchStep(s, recsOf, keyOf) {
  return async (w, i) => {
    const recs = recsOf(w), rec = recs[i % recs.length];
    const r = await s.call("PATCH", `/api/v1/records/${rec.id}`, { expectedVersion: rec.version, values: { [keyOf(w)]: `v${w}-${i}-${RUN}` } });
    if (r.status === 200) rec.version = r.body.record.version;
    else if (r.status === 409 && r.body?.error?.code === "CONFLICT") { const g = await s.call("GET", `/api/v1/records/${rec.id}`); if (g.status === 200) rec.version = g.body.record.version; }
    return r;
  };
}

async function cell(s, scenario, writers, data) {
  await perfReset(s);
  const before = { stats: await perfStats(s), ss: await serverStatus(), mongod: await mongodCpuMs(), wall: performance.now() };
  let rssMax = before.stats.memory.rss;
  const sampler = setInterval(async () => { try { rssMax = Math.max(rssMax, (await perfStats(s)).memory.rss); } catch {} }, 1000);
  let result, extra = {};
  const own = (recs) => (w) => recs.slice(w * PER_WRITER, (w + 1) * PER_WRITER);
  try {
    if (scenario === "a") result = summarize(await loop(writers, patchStep(s, own(data.A.recs), () => "note")));
    else if (scenario === "a0") result = summarize(await loop(writers, patchStep(s, own(data.A.recs), () => "serial"))); // the Item (name) column
    else if (scenario === "b") result = summarize(await loop(writers, patchStep(s, own(data.A.recs), (w) => `c${w}`)));
    else if (scenario === "c") result = summarize(await loop(writers, patchStep(s, (w) => data.C[w].recs, () => "note")));
    else if (scenario === "d") {
      result = summarize(await loop(writers, async (w, i) => {
        const recs = data.D.recs.slice(w * 50, (w + 1) * 50);
        const r = await s.call("PATCH", `/api/v1/boards/${data.D.id}/records`, { items: recs.map((x) => ({ id: x.id, expectedVersion: x.version, values: { note: `b${w}-${i}-${RUN}` } })) });
        if (r.status === 200) { const m = new Map(r.body.items.map((x) => [x.id, x.version])); recs.forEach((x) => { if (m.has(x.id)) x.version = m.get(x.id); }); }
        else if (r.status === 409) { for (const x of recs) { const g = await s.call("GET", `/api/v1/records/${x.id}`); if (g.status === 200) x.version = g.body.record.version; } }
        return r;
      }));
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
    } else if (scenario === "f") {
      // Writers on board A (scenario a) + 5 token-API readers of board A's records, concurrently.
      const stopAt = { v: false }, rlat = []; let rok = 0, rtotal = 0; const rerr = {};
      const readers = Promise.all(Array.from({ length: 5 }, async () => {
        const t0 = performance.now();
        while (!stopAt.v) {
          const st = performance.now();
          const r = await s.call("GET", `/api/v1/external/boards/${data.A.id}/records?limit=50`, undefined, { bearer: data.token });
          if (st - t0 < WARMUP) continue;
          rtotal += 1; if (r.status === 200) { rok += 1; rlat.push(r.ms); } else rerr[r.status] = (rerr[r.status] || 0) + 1;
        }
      }));
      result = summarize(await loop(writers, patchStep(s, own(data.A.recs), () => "note")));
      stopAt.v = true; await readers;
      extra.tokenReads = { rps: +(rok / (DURATION / 1000)).toFixed(1), ok: rok, total: rtotal, p50: +(pct(rlat, 50) ?? NaN).toFixed(1), p95: +(pct(rlat, 95) ?? NaN).toFixed(1), p99: +(pct(rlat, 99) ?? NaN).toFixed(1), errors: rerr };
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
    commands: c.commands, mongodCpuPercentOfCore: before.mongod != null && after.mongod != null ? +(((after.mongod - before.mongod) / wallMs) * 100).toFixed(1) : null, serverStatus: ssDelta
  };
}

async function main() {
  const au = adminUri();
  if (au) { adminClient = new MongoClient(au, { serverSelectionTimeoutMS: 3000 }); try { await adminClient.connect(); await adminClient.db("admin").command({ ping: 1 }); } catch { adminClient = null; } }
  const dbs = Object.fromEntries(variants.map((v) => [v.name, `jarc_perf_${RUN}_${v.name.replace(/[^a-z0-9]/gi, "").toLowerCase()}`]));
  const data = {}, results = [];
  const meta = { started: new Date().toISOString(), host: { cpus: os.cpus().length, cpu: os.cpus()[0]?.model, memGB: +(os.totalmem() / 1073741824).toFixed(1), node: process.version, platform: process.platform }, reps: REPS, durationMs: DURATION, warmupMs: WARMUP, conc: CONC, scenarios: SCENARIOS, variants, serverStatus: Boolean(adminClient) };
  const save = () => fs.writeFileSync(OUT, JSON.stringify({ meta, results }, null, 1));
  try {
    for (let rep = 0; rep < REPS; rep += 1) {
      const order = rep % 2 === 0 ? variants : [...variants].reverse();
      for (const v of order) {
        const conversion = v.name === "engine";
        const s = await startServer(v, dbs[v.name], conversion);
        try {
          if (!data[v.name]) { process.stdout.write(`[${v.name}] seeding…\n`); data[v.name] = await seed(s); } else await refreshVersions(s, data[v.name]);
          // Server warm-up (excluded): a few writes of every kind.
          await loop(5, patchStep(s, (w) => data[v.name].A.recs.slice(w * PER_WRITER, (w + 1) * PER_WRITER), () => "note"), { warmup: 0, duration: 1500 });
          for (const scenario of SCENARIOS) {
            if (scenario === "g" && !conversion) continue;
            for (const writers of CONC) {
              const r = await cell(s, scenario, writers, data[v.name]);
              if (!r) continue;
              results.push({ rep, variant: v.name, scenario, writers, ...r });
              process.stdout.write(`rep ${rep} ${v.name.padEnd(6)} ${scenario.padEnd(2)} w=${String(writers).padStart(2)} rps=${r.rps} p50=${r.p50} p95=${r.p95} p99=${r.p99} err=${r.errorRate} retries=${r.tx.retries} wc=${r.writeConflicts} cpu=${r.node.cpuPercentOfCore}%\n`);
              save();
            }
          }
        } finally { await s.stop(); }
      }
    }
  } finally {
    meta.finished = new Date().toISOString(); save();
    if (!flag("keep-db")) {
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
