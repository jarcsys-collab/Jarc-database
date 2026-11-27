// Heavy employee edits of the SAME records the conversion is rewriting, on a REAL MongoDB (the isolated local test instance,
// loopback only; a throwaway database dropped at the end; synthetic data). Ten employees keep saving other columns of the
// records inside the engine's current batch window (they follow the job's cursor), so nearly every engine batch transaction
// meets a WriteConflict. Before the fix the driver re-ran one batch up to ~120 times (its 120 s limit); now:
//   - each batch transaction runs at most batchAttempts times per step (halving the batch, backoff with jitter, in the board
//     queue), then is re-queued: attempts per committed batch are bounded (max / p95 reported) and the job completes;
//   - no employee edit is lost or refused because of the conversion (0 conversion-induced 409s, no other errors), versions
//     exact (first + successful edits + the conversion's write); genuine conflicts (two people, same record, same version)
//     are still refused;
//   - D7: conversion.batchRetries / batchShrinks / batchRequeues / batchAttempts are counted (no IDs, no values).
// Skipped when the local instance isn't running. Never reads server/.env.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto"), fs = require("fs"), net = require("net"), path = require("path");
const { MongoClient, ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { ensureConversionCollections, CONVERSION_COLLECTIONS: CC } = require("../src/conversion/collections");
const { writeMetrics } = require("../src/monitoring/write-metrics");

const ENV_FILE = path.resolve(__dirname, "..", "..", ".env.migration-test");
function localUri() {
  if (!fs.existsSync(ENV_FILE)) return null;
  const match = /^\s*JARC_MIGRATION_TEST_MONGODB_URI\s*=\s*(\S+)/m.exec(fs.readFileSync(ENV_FILE, "utf8"));
  return match ? match[1] : null;
}
const portOpen = () => new Promise((resolve) => { const s = net.connect({ host: "127.0.0.1", port: 27027 }); s.once("connect", () => { s.end(); resolve(true); }); s.once("error", () => resolve(false)); setTimeout(() => { s.destroy(); resolve(false); }, 1000); });
const dropAll = async (client, name) => { if (!client) return; const d = client.db(name); for (const x of await d.listCollections({}, { nameOnly: true }).toArray().catch(() => [])) await d.collection(x.name).drop().catch(() => {}); };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const LETTERS = ["a", "b", "c"];
const MULTI = { type: "dropdown", multiple: true };
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "kind", label: "Kind", type: "dropdown", options: [...LETTERS] }, { key: "qty", label: "Qty", type: "text" }, { key: "note", label: "Note", type: "text" }];
const OBJECTID_RE = /(^|[^0-9a-f])[0-9a-f]{24}([^0-9a-f]|$)/i;
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };

describe("Conversion batches under heavy edits of the same records (real MongoDB)", { concurrency: false }, async () => {
  const uri = localUri();
  if (!uri || !(await portOpen())) { test("local test instance not running (scripts/migration-test-db.js start)", { skip: true }, () => {}); return; }
  assert.match(uri, /^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//);
  const dbName = `jarc_migration_test_cn${crypto.randomBytes(5).toString("hex")}`;
  let client, app, c, db, svc, ws;
  const call = (method, p, body) => c.request(method, `/api/v1${p}`, body);

  before(async () => {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    const scoped = { connect: async () => {}, close: async () => {}, db: () => client.db(dbName), startSession: (...a) => client.startSession(...a) };
    const issuer = await createTokenIssuer();
    app = await startEntraApp({ issuer, fake: scoped });
    db = app.db;
    assert.equal(db.databaseName, dbName);
    await ensureConversionCollections(db);
    svc = app.dataLayer.services.conversions;
    svc.switch = () => true; svc.ready = null;
    if (svc.timer) clearInterval(svc.timer); svc.timer = null; svc.wake = () => {}; // the test drives the job itself
    svc.engine.options = { ...svc.engine.options, allowShortGrace: true, graceMs: 50, pauseMs: 20, idlePauseMs: 0, opsPerSecond: 1e6, batchSize: 100, maxAttempts: 5 };
    svc.engine.batchSize = 100;
    svc.engine.sleep = pause; // real backoff
    c = new SessionClient(app.url, app.entra.appOrigin);
    assert.equal((await c.signIn(issuer.person("CN Admin", { admin: true }))).status, 201);
    ws = (await call("POST", "/workspaces", { name: "CN (synthetic)" })).body.workspace;
  });
  after(async () => { svc?.stopWorker(); app?.app?.locals?.realtime?.closeAll?.(); await app?.close(); await dropAll(client, dbName); await client?.close(); });

  test("10 employees editing the records of the current batch: attempts per batch bounded, job completes, no edit lost or refused by the conversion", async () => {
    const N = 2000, WRITERS = 10;
    const b = (await call("POST", `/workspaces/${ws.id}/boards`, { name: "CN board", columns: COLUMNS })).body.board;
    for (let i = 0; i < N; i += 500) assert.equal((await call("POST", `/boards/${b.id}/records/batch`, { records: Array.from({ length: 500 }, (_, j) => ({ values: { serial: `Synthetic ${i + j}`, kind: LETTERS[(i + j) % 3], qty: String(i + j) } })) })).status, 201);
    const initial = await db.collection("records").find({ boardId: new ObjectId(b.id) }).sort({ _id: 1 }).toArray();
    const ids = initial.map((r) => String(r._id)), index = new Map(ids.map((x, i) => [x, i])), v0 = new Map(initial.map((r) => [String(r._id), r.version]));

    // Every run of an engine batch transaction body (counted inside the callback, so the driver's own re-runs count too —
    // the same measurement works on the code before the fix). A batch = the runs until a commit.
    const base = svc.engine.connection, attempts = [], others = []; let open = 0;
    svc.engine.connection = Object.assign(Object.create(base), {
      withTransaction: async (fn, opts = {}) => {
        if (opts.metric !== "conversion") return base.withTransaction(fn, opts);
        let runs = 0;
        if (opts.maxAttempts !== 1) { // start / publish / release: not a batch (reported apart)
          try { return await base.withTransaction((...a) => { runs += 1; return fn(...a); }, opts); } finally { others.push(runs); }
        }
        const counted = (session, ...rest) => { runs += 1; const out = fn(session, ...rest); return out; };
        try { const out = await base.withTransaction(counted, opts); open += runs; attempts.push(open); open = 0; return out; }
        catch (e) { open += runs; if (e?.code !== "TX_CONTENDED") open = 0; throw e; }
      }
    });
    writeMetrics.reset();

    const p = await call("POST", `/boards/${b.id}/columns/kind/conversions/preview`, MULTI); assert.equal(p.status, 200, p.text);
    const s = await call("POST", `/boards/${b.id}/columns/kind/conversions`, { ...MULTI, previewToken: p.body.preview.previewToken, confirmApiImpact: true, previewTotal: p.body.preview.summary.total });
    assert.equal(s.status, 202, s.text);
    const jobId = new ObjectId(s.body.conversion.id);
    const job = () => db.collection(CC.jobs).findOne({ _id: jobId });

    let running = true, cursor = 0;
    const steps = { contended: 0 };
    const engine = (async () => {
      try {
        for (let i = 0; i < 20000; i += 1) {
          const j = await job();
          if (!j.active || ["failed", "paused"].includes(j.state)) return;
          const claimed = await svc.engine.claim(j._id);
          if (!claimed) { await pause(5); continue; }
          const r = await svc.engine.stepSafe(claimed);
          if (r.wait) await pause(Math.min(r.wait, 60)); else if (r.pause) { if (r.pause >= 100) steps.contended += 1; await pause(r.pause); }
        }
      } finally { running = false; }
    })();
    const follow = (async () => { while (running) { const j = await job(); cursor = j?.cursor?.lastId ? index.get(String(j.cursor.lastId)) + 1 : 0; await pause(20); } })();

    // Writers own the residue class w (mod WRITERS): one writer per record, so any 409 is caused by the conversion alone.
    const known = new Map(v0), written = new Map(), okWrites = new Map(), stats = { ok: 0, conflicts: 0, other: {} };
    const writer = async (w) => {
      for (let i = 0; running; i += 1) {
        const window = Math.max(0, Math.min(N - 100, cursor)), k = window + ((Math.floor(Math.random() * 10) * WRITERS + w) % 100);
        const rid = ids[k], value = `w${w}-${i}`;
        const r = await call("PATCH", `/records/${rid}`, { expectedVersion: known.get(rid), values: { qty: value } });
        if (r.status === 200) { stats.ok += 1; known.set(rid, r.body.record.version); written.set(rid, value); okWrites.set(rid, (okWrites.get(rid) || 0) + 1); }
        else if (r.status === 409 && r.body?.error?.code === "CONFLICT") { stats.conflicts += 1; known.set(rid, (await call("GET", `/records/${rid}`)).body.record.version); }
        else { const key = `${r.status} ${r.body?.error?.code || ""}`; stats.other[key] = (stats.other[key] || 0) + 1; }
      }
    };
    while (running && !["applying", "verifying", "publishing", "done"].includes((await job()).state)) await pause(5);
    const t0 = Date.now();
    await Promise.all([engine, follow, ...Array.from({ length: WRITERS }, (_, w) => writer(w))]);
    const seconds = (Date.now() - t0) / 1000;
    svc.engine.connection = base;

    const j = await job();
    const snap = writeMetrics.snapshot(), counter = (n) => snap.counters[n] || { total: 0, by: {} };
    const summary = { seconds: +seconds.toFixed(1), batches: attempts.length, maxAttempts: Math.max(...attempts), p95Attempts: pct(attempts, 95), p50Attempts: pct(attempts, 50), requeueSteps: steps.contended, otherTx: others, retries: counter("conversion.batchRetries").total, shrinks: counter("conversion.batchShrinks").total, requeues: counter("conversion.batchRequeues").total, buckets: counter("conversion.batchAttempts").by, edits: stats.ok, conflicts: stats.conflicts, other: stats.other };
    console.log(`[contention] ${JSON.stringify(summary)}`);
    assert.equal(j.state, "done", JSON.stringify(j.lastError));
    assert.ok(stats.ok > 200, `the writers overlapped the job (${stats.ok} edits)`);
    assert.ok(summary.retries > 0, "the scenario really contends (engine attempts aborted by WriteConflict)");
    assert.deepEqual(stats.other, {}, "no employee-facing error");
    assert.equal(stats.conflicts, 0, "no edit refused because of the conversion");
    assert.ok(summary.maxAttempts <= 24, `attempts per committed batch bounded (max ${summary.maxAttempts})`);
    assert.ok(summary.p95Attempts <= 8, `p95 attempts per batch (${summary.p95Attempts})`);
    assert.equal((j.attempts || 0), 0, "contention never counts as a failure attempt");
    // queue.waitBy: the engine's retried batches / publish waited in the board queue as "engine", employee saves as "record";
    // the split adds up to the queue.wait total.
    const qb = snap.timings["queue.waitBy"] || {};
    assert.ok(qb.engine?.count >= 1 && qb.record?.count >= 1, JSON.stringify(qb));
    assert.equal(Object.values(qb).reduce((n, x) => n + x.count, 0), snap.timings["queue.wait"].all.count);
    for (const r of await db.collection("records").find({ boardId: new ObjectId(b.id) }).toArray()) {
      const rid = String(r._id), i = Number(r.values.serial.split(" ")[1]);
      assert.deepEqual(r.values.kind, [LETTERS[i % 3]], "every cell converted");
      assert.equal(r.values.qty, written.has(rid) ? written.get(rid) : String(i), "the last successful edit is kept");
      assert.equal(r.version, v0.get(rid) + (okWrites.get(rid) || 0) + 1, "version = first + successful edits + the conversion's write");
    }
    // Genuine conflicts still refused: two people save the same record from the same version.
    const rid = ids[N - 1], v = (await call("GET", `/records/${rid}`)).body.record.version;
    const pair = await Promise.all([0, 1].map((k) => call("PATCH", `/records/${rid}`, { expectedVersion: v, values: { note: `pair-${k}` } })));
    assert.deepEqual(pair.map((r) => r.status).sort(), [200, 409]);
    // D7: counts only, no IDs or values.
    const text = JSON.stringify(snap) + writeMetrics.summaryLine();
    assert.ok(!OBJECTID_RE.test(text), "no IDs in the metrics");
    assert.ok(!/Synthetic|w\d-\d/.test(text), "no values in the metrics");
  });
});
