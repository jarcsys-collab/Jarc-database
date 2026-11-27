// Write-path monitoring (G4 D7, src/monitoring/write-metrics.js): aggregated counters and timings only, low cardinality, no
// values or identifiers anywhere (snapshot, System Health, the summary log line), bounded memory, and a summary line at most
// every 15 minutes and only when something changed. Unit tests plus the real app on the in-memory FakeMongoClient (synthetic
// data, local Entra test keys).
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { WriteMetrics, writeMetrics, BUCKETS_MS, SUMMARY_INTERVAL_MS, TX_CLASSES } = require("../src/monitoring/write-metrics");
const { writesView } = require("../src/routes/system-health");
const { SessionClient, startApp } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FakeMongoClient } = require("./support/fake-mongo");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase } = require("../src/db/bootstrap");
const { createDataLayer } = require("../src/data-layer");
const { MemoryFileStore } = require("../src/files/file-store");
const { createEntraVerifier } = require("../src/auth/entra-token");
const { onBoardQueue } = require("../src/conversion/write-guard");

const OBJECTID_RE = /(^|[^0-9a-f])[0-9a-f]{24}([^0-9a-f]|$)/i;
const GUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const assertClean = (text, extra = []) => {
  assert.ok(!OBJECTID_RE.test(text), "an ObjectId");
  assert.ok(!GUID_RE.test(text), "a GUID");
  assert.ok(!EMAIL_RE.test(text), "an email");
  for (const x of extra) assert.ok(!text.includes(x), `leaked: ${x}`);
};
const fresh = (now) => new WriteMetrics({ now }).declare("tx.calls", "counter", TX_CLASSES).declare("guard.refusals", "counter", ["COLUMN_CONVERTING", "BOARD_BUSY"]).declare("write.record", "timing", ["create", "update"]).declare("queue.wait", "timing");

describe("write metrics (unit)", () => {
  test("labels outside the declared set become 'other'; undeclared names are ignored: no ID, value, token or name can become a key", () => {
    const m = fresh(() => 0);
    const id = new ObjectId().toHexString(), secrets = [id, "person@example.invalid", "jarc_live_synthetic_token", "Synthetic cell value", "00000000-0000-4000-8000-00000000c0de"];
    for (const s of secrets) { m.count("tx.calls", s); m.count("guard.refusals", s); m.time("write.record", 5, s); m.count(`tx.${s}`, "record"); m.count(s, "record"); m.time(s, 5); }
    m.count("tx.calls", "record"); m.count("guard.refusals", "COLUMN_CONVERTING");
    const snap = m.snapshot();
    assert.deepEqual(Object.keys(snap.counters).sort(), ["guard.refusals", "tx.calls"]);
    assert.deepEqual(snap.counters["tx.calls"].by, { other: secrets.length, record: 1 });
    assert.deepEqual(Object.keys(snap.timings["write.record"]), ["other"]);
    const text = JSON.stringify(snap) + (m.summaryLine(0) || "");
    assertClean(text, secrets);
    assert.throws(() => m.declare("Bad Name", "counter"), /invalid metric/);
    assert.throws(() => m.declare("a.b", "counter", ["has space"]), /invalid label/);
  });

  test("histogram: fixed buckets, p50 / p95 / max, failures not timed (timed() records successes only)", async () => {
    const m = fresh(() => 0);
    for (let i = 1; i <= 100; i += 1) m.time("queue.wait", i); // 1..100 ms
    const s = m.snapshot().timings["queue.wait"].all;
    assert.equal(s.count, 100); assert.equal(s.maxMs, 100); assert.equal(s.avgMs, 50.5);
    assert.equal(s.p50Ms, 50); assert.equal(s.p95Ms, 100);
    assert.equal(s.buckets.length, BUCKETS_MS.length + 1);
    m.time("queue.wait", 60000);
    assert.equal(m.snapshot().timings["queue.wait"].all.buckets.at(-1), 1, "overflow bucket");
    await assert.rejects(m.timed("write.record", "update", async () => { throw new Error("refused"); }));
    assert.equal(Object.keys(m.snapshot().timings["write.record"]).length, 0, "a failed write isn't timed");
    m.time("queue.wait", -1); m.time("queue.wait", NaN); m.count("tx.calls", "record", -5); m.count("tx.calls", "record", Infinity);
    assert.equal(m.snapshot().timings["queue.wait"].all.count, 101); assert.equal(m.snapshot().counters["tx.calls"].total, 0, "invalid numbers ignored");
  });

  test("bounded memory: 300,000 operations with random labels keep the same fixed shape and size", () => {
    const m = fresh(() => 0);
    const size = () => JSON.stringify(m.snapshot()).length;
    for (let i = 0; i < 1000; i += 1) { m.count("tx.calls", "record"); m.time("write.record", 3, "update"); }
    const small = size();
    for (let i = 0; i < 100000; i += 1) {
      const junk = `${Math.random().toString(36)}${i}`;
      m.count("tx.calls", i % 2 ? junk : TX_CLASSES[i % TX_CLASSES.length]); m.count("guard.refusals", junk); m.time("write.record", Math.random() * 20000, i % 3 ? junk : "create"); m.count(`x.${junk}`.replace(/[^a-z.]/g, "a"), "a");
    }
    assert.ok(m.counters.get("tx.calls").size <= TX_CLASSES.length + 1);
    assert.ok(m.counters.get("guard.refusals").size <= 3);
    assert.ok(m.timings.get("write.record").size <= 3);
    assert.equal(m.defs.size, 4, "no metric created on the fly");
    assert.ok(size() < small + 600, `snapshot stays small (${small} → ${size()} bytes)`);
    assert.ok(size() < 4000);
  });

  test("summary log cadence: at most one line per 15 minutes, only when something changed; no values in it", () => {
    let now = 1_000_000;
    const m = fresh(() => now);
    assert.equal(m.summaryLine(), null, "nothing recorded: no line");
    m.count("tx.calls", "record"); m.time("write.record", 12, "update");
    const first = m.summaryLine();
    assert.match(first, /^\[metrics\] since \S+: /);
    assert.match(first, /tx\.calls=1\(record:1\)/); assert.match(first, /write\.record\.update=n1\/p50 12ms/);
    m.count("tx.calls", "record");
    now += 60 * 1000; assert.equal(m.summaryLine(), null, "1 min later: too soon, even though it changed");
    now += SUMMARY_INTERVAL_MS - 60 * 1000 - 1; assert.equal(m.summaryLine(), null, "15 min − 1 ms: still too soon");
    now += 1; const second = m.summaryLine(); assert.match(second, /tx\.calls=2/);
    now += SUMMARY_INTERVAL_MS; assert.equal(m.summaryLine(), null, "15 min later, nothing changed: no line");
    now += 5 * 60 * 1000; m.count("guard.refusals", "BOARD_BUSY"); assert.match(m.summaryLine(), /guard\.refusals=1\(BOARD_BUSY:1\)/, "changed and > 15 min since the last line");
    assert.match(second, /^[[\]A-Za-z0-9 .:=(),/_-]+$/, "only metric names, fixed labels and numbers");
  });

  test("startSummaryLog: the timer logs through logger.info at the cadence and is unref'd; stopSummaryLog stops it", async () => {
    let now = 0;
    const m = fresh(() => now), lines = [];
    m.startSummaryLog({ info: (l) => lines.push(l) }, { checkMs: 5 });
    assert.equal(m.summaryTimer.hasRef(), false, "never keeps the process alive");
    m.count("tx.calls", "batch");
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(lines.length, 1, "one line, then nothing within the same 15 minutes");
    m.count("tx.calls", "batch"); now += SUMMARY_INTERVAL_MS;
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(lines.length, 2);
    m.stopSummaryLog(); m.count("tx.calls", "batch"); now += SUMMARY_INTERVAL_MS;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(lines.length, 2, "stopped");
  });

  test("writesView (System Health allow-list): ID-like labels, odd names and non-numbers are dropped", () => {
    const id = new ObjectId().toHexString();
    const v = writesView({ since: "2026-11-27T00:00:00.000Z", bucketsMs: [1, 2], counters: { "tx.calls": { total: 2, by: { record: 1, [id]: 1, "a b": 3 } }, [`x.${id}`]: { total: 1, by: {} }, "Bad Name": { total: 1 } }, timings: { "write.record": { update: { count: 1, avgMs: "7", p50Ms: 5, p95Ms: 5, maxMs: 5, buckets: [1, "x"] } } } });
    assert.deepEqual(Object.keys(v.counters), ["tx.calls"]);
    assert.deepEqual(v.counters["tx.calls"].by, { record: 1 });
    assert.equal(v.timings["write.record"].update.avgMs, null); assert.deepEqual(v.timings["write.record"].update.buckets, [1, 0]);
    assertClean(JSON.stringify(v), [id]);
  });
});

describe("write metrics on System Health (real app, fake MongoDB)", () => {
  let issuer, app, admin, viewer, db, P;
  before(async () => {
    issuer = await createTokenIssuer();
    P = { owner: issuer.person("Synthetic Metrics Owner", { admin: true }), v: issuer.person("Synthetic Metrics Viewer") };
    const fake = new FakeMongoClient();
    const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
    await connection.connect();
    await ensureDatabase(connection.db);
    db = connection.db;
    const logger = { errors: [], error() {}, warn() {}, info() {} };
    const dataLayer = createDataLayer({ connection, logger, fileStore: new MemoryFileStore(), environment: "test" });
    app = await startApp({ dataLayer, logger, accessPolicy: "development_shared", betaOpenEditing: true, auth: { mode: "entra", entra: issuer.config, verify: createEntraVerifier({ ...issuer.config, keySet: issuer.keySet }) }, apiTokens: { key: Buffer.alloc(32, 5), adminObjectIds: [] }, systemHealth: { viewerObjectIds: [P.v.oid] } });
    admin = new SessionClient(app.url, issuer.config.appOrigin); assert.equal((await admin.signIn(P.owner)).status, 201);
    viewer = new SessionClient(app.url, issuer.config.appOrigin); assert.equal((await viewer.signIn(P.v)).status, 201);
  });
  after(async () => { await app?.close(); });

  test("record and batch writes, a guard refusal and a queue wait are counted; the admin and viewer views carry no IDs or values", async () => {
    writeMetrics.reset();
    const call = (method, p, body) => admin.request(method, `/api/v1${p}`, body);
    const ws = (await call("POST", "/workspaces", { name: "Metrics WS (synthetic)" })).body.workspace;
    const columns = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "kind", label: "Kind", type: "dropdown", options: ["a", "b"] }];
    const b = (await call("POST", `/workspaces/${ws.id}/boards`, { name: "Metrics board", columns })).body.board;
    const VALUE = "Synthetic secret cell";
    const made = await call("POST", `/boards/${b.id}/records/batch`, { records: [{ values: { serial: VALUE, kind: "a" } }, { values: { serial: "Two", kind: "b" } }] });
    assert.equal(made.status, 201, made.text);
    const one = await call("POST", `/boards/${b.id}/records`, { values: { serial: "Three", kind: "a" } });
    assert.equal(one.status, 201);
    const r = one.body.record;
    assert.equal((await call("PATCH", `/records/${r.id}`, { expectedVersion: r.version, values: { kind: "b" } })).status, 200);
    // A conversion lock (as the engine sets it) → the guard refuses a write to that column.
    await db.collection("boards").updateOne({ _id: new ObjectId(b.id) }, { $set: { "columnMeta.kind.lock": { jobId: new ObjectId(), kind: "convert", since: new Date(), to: "dropdown_multiple", writes: 0 } } });
    const refused = await call("PATCH", `/records/${r.id}`, { expectedVersion: r.version + 1, values: { kind: "a" } });
    assert.equal(refused.status, 409); assert.equal(refused.body.error.code, "COLUMN_CONVERTING");
    // Two counted writes of one board at once: the second waits for the in-process queue.
    let release; const gate = new Promise((res) => { release = res; });
    const first = onBoardQueue("metrics-test-board", () => gate, { source: "batch" }), second = onBoardQueue("metrics-test-board", async () => {}, { source: "engine" });
    setTimeout(release, 15); await Promise.all([first, second]);

    const h = await call("GET", "/admin/system-health");
    assert.equal(h.status, 200);
    const w = h.body.writes;
    assert.ok(w.counters["tx.calls"].by.batch >= 1 && w.counters["tx.calls"].by.record >= 2, JSON.stringify(w.counters["tx.calls"]));
    assert.equal(w.counters["guard.refusals"].by.COLUMN_CONVERTING, 1);
    assert.equal(w.timings["write.batch"].create.count, 1);
    assert.equal(w.timings["write.record"].create.count, 1);
    assert.equal(w.timings["write.record"].update.count, 1, "the refused update isn't timed (it is counted as a refusal)");
    assert.ok(w.timings["queue.wait"].all.count >= 2 && w.timings["queue.wait"].all.maxMs >= 10, JSON.stringify(w.timings["queue.wait"]));
    // The split by writer: the PATCH and the single create waited as "record", the batch create as "batch", the engine's turn as
    // "engine" (it waited behind the gated write); the totals equal the sum of the split.
    const by = w.timings["queue.waitBy"];
    assert.ok(by.record.count >= 2 && by.batch.count >= 2 && by.engine.count === 1 && by.engine.maxMs >= 10, JSON.stringify(by));
    assert.equal(Object.values(by).reduce((n, x) => n + x.count, 0), w.timings["queue.wait"].all.count);
    const leaks = [b.id, ws.id, r.id, VALUE, "Metrics board", P.owner.oid, P.v.oid, "metrics-test-board"];
    assertClean(JSON.stringify(w), leaks);
    const v = await viewer.request("GET", "/api/v1/admin/system-health");
    assert.equal(v.status, 200); assert.equal(v.body.scope, "viewer");
    assert.deepEqual(v.body.writes.counters, w.counters, "viewers see the same counts (they hold no identifiers)");
    assertClean(JSON.stringify(v.body.writes), leaks);
  });
});
