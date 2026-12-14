// Ordinary-request latency (monitoring/request-latency.js): classification and exclusions, the rolling window, percentile
// maths, failure and abort accounting, nothing identifying stored, the System Health exposure (administrators only) and a
// micro-benchmark of the per-request cost. Offline: fake MongoDB, local Entra test keys, synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("events");
const express = require("express");
const { RequestLatency, classify, bucketOf, percentileOf, CLASSES, BOUNDS, LIMITS } = require("../src/monitoring/request-latency");
const { requestContext } = require("../src/monitoring/request-context");
const { Monitor } = require("../src/monitoring/monitor");
const { viewerView } = require("../src/routes/system-health");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");

const SYN_ID = "0123456789abcdef01234567"; // synthetic 24-hex id
const clock = (t = Date.UTC(2026, 0, 1, 0, 0, 0)) => { const c = { t, now: () => c.t }; return c; };

describe("classification and exclusions", () => {
  const cases = [
    ["GET", "/boards/x/records", "read"], ["HEAD", "/workspaces", "read"], ["GET", "/", "read"], ["GET", "/nowhere", "read"],
    ["POST", "/boards/x/records", "write"], ["PATCH", "/records/x", "write"], ["PUT", "/me/preferences", "write"], ["DELETE", "/records/x", "write"],
    ["PATCH", "/boards/x/records", "write"], ["POST", "/boards/x/records/batch", "write"],
    ["GET", "/external/boards/x/records", "external"], ["POST", "/external/boards/x/records", "external"], ["GET", "/external", "external"], ["GET", "/external/fabric/x", "external"],
    ["GET", "/attachments/x/content", "transfer"], ["HEAD", "/attachments/x/content", "transfer"], ["POST", "/records/x/attachments", "transfer"], ["POST", "/workspaces/x/imports", "transfer"],
    ["GET", "/records/x/attachments", "read"], ["DELETE", "/attachments/x", "write"], ["GET", "/workspaces/x/imports", "read"],
    // exclusions
    ["GET", "/events", "x:events"], ["GET", "/EVENTS/", "x:events"], ["HEAD", "/events", "x:events"],
    ["GET", "/health", "x:health"], ["GET", "/health/ready", "x:health"], ["GET", "/Health/Ready/", "x:health"],
    ["GET", "/version", "x:version"], ["GET", "/admin/system-health", "x:systemHealth"], ["GET", "/admin/system-health/", "x:systemHealth"],
    ["POST", "/csp-report", "x:cspReport"], ["OPTIONS", "/boards/x", "x:options"], ["TRACE", "/boards", "x:otherMethod"], ["PROPFIND", "/x", "x:otherMethod"]
  ];
  for (const [method, path, want] of cases) test(`${method} ${path} → ${want}`, () => assert.equal(classify(method, path), want));
  test("near misses of an excluded path are ordinary (only the exact paths are excluded)", () => {
    assert.equal(classify("GET", "/events/x"), "read");
    assert.equal(classify("GET", "/healthy"), "read");
    assert.equal(classify("GET", "/admin/activity"), "read");
    assert.equal(classify("GET", "/externals"), "read");
  });
  test("excluded requests are only counted, by reason; never timed", () => {
    const l = new RequestLatency();
    for (const [method, path] of [["GET", "/events"], ["GET", "/health/ready"], ["GET", "/health"], ["GET", "/version"], ["GET", "/admin/system-health"], ["POST", "/csp-report"], ["OPTIONS", "/x"]]) {
      const res = new EventEmitter(); res.writableFinished = true; res.statusCode = 200;
      l.track({ method, path }, res);
      assert.equal(res.listenerCount("finish") + res.listenerCount("close"), 0, "no listener for an excluded request");
    }
    const s = l.snapshot();
    assert.deepEqual(s.excludedSinceStart, { events: 1, health: 2, version: 1, systemHealth: 1, cspReport: 1, options: 1, otherMethod: 0, export: 0 });
    assert.equal(s.minutes.length, 0);
    for (const k of CLASSES) assert.equal(s.window[k].count, 0);
  });
});

describe("rolling window: bounds and eviction", () => {
  test("per-minute buckets; minutes older than the window drop out; the current minute is partial", () => {
    const c = clock(), l = new RequestLatency({ now: c.now });
    l.record("read", 10, 200);
    c.t += 60000; l.record("read", 20, 200); l.record("write", 30, 200);
    let s = l.snapshot();
    assert.equal(s.minutes.length, 2);
    assert.equal(s.minutes[0].at, "2026-01-01T00:00:00.000Z"); assert.equal(s.minutes[0].read.count, 1); assert.equal(s.minutes[0].partial, undefined);
    assert.equal(s.minutes[1].partial, true); assert.equal(s.minutes[1].write.count, 1);
    assert.equal(s.window.read.count, 2); assert.equal(s.window.write.count, 1);
    c.t += 59 * 60000; // minute 0 is now 60 minutes old: out of the window, minute 1 still in it
    s = l.snapshot();
    assert.equal(s.minutes.length, 1); assert.equal(s.window.read.count, 1); assert.equal(s.window.read.maxMs, 20);
    c.t += 60000;
    assert.equal(l.snapshot().minutes.length, 0);
  });
  test("last30Minutes merges only the 30 most recent minutes (this one included)", () => {
    const c = clock(), l = new RequestLatency({ now: c.now });
    l.record("read", 900, 200); // minute 0
    c.t += 29 * 60000; // minute 29: minute 0 is the oldest of the last 30
    l.record("read", 10, 200);
    let s = l.snapshot();
    assert.equal(s.last30Minutes.read.count, 2); assert.equal(s.last30Minutes.read.maxMs, 900);
    c.t += 60000; // minute 30: minute 0 has left the last 30, still inside the 60-minute window
    s = l.snapshot();
    assert.equal(s.window.read.count, 2); assert.equal(s.window.read.maxMs, 900);
    assert.equal(s.last30Minutes.read.count, 1); assert.equal(s.last30Minutes.read.maxMs, 10);
  });
  test("a slot is cleared when its minute comes round again (no carry-over)", () => {
    const c = clock(), l = new RequestLatency({ now: c.now });
    for (let i = 0; i < 50; i += 1) l.record("read", 500, 500);
    c.t += LIMITS.WINDOW_MINUTES * 60000; // same slot index, a new minute
    l.record("read", 5, 200);
    const s = l.snapshot();
    assert.equal(s.window.read.count, 1); assert.equal(s.window.read.status5xx, 0); assert.equal(s.window.read.maxMs, 5);
  });
  test("memory is allocated once and never grows, whatever arrives", () => {
    const c = clock(), l = new RequestLatency({ now: c.now });
    const bytes = () => l.slots.reduce((n, s) => n + s.cells.reduce((m, cell) => m + cell.hist.byteLength, 0), 0);
    const before = bytes();
    assert.equal(l.slots.length, LIMITS.WINDOW_MINUTES);
    for (let i = 0; i < 200000; i += 1) { if (i % 1000 === 0) c.t += 7000; l.record(CLASSES[i % 4], (i % 3000) * 7.3, i % 7 ? 200 : 503); }
    assert.equal(bytes(), before);
    assert.equal(l.slots.length, LIMITS.WINDOW_MINUTES);
    assert.equal(before, LIMITS.WINDOW_MINUTES * CLASSES.length * LIMITS.BUCKETS * 4);
    assert.ok(RequestLatency.bytesFor() < 300 * 1024, `bound ${RequestLatency.bytesFor()} bytes`);
  });
});

describe("percentile maths", () => {
  test("buckets: every value lies in its bucket, ≤ 5 % below the bound", () => {
    for (const ms of [0, 0.2, 1, 1.0001, 1.05, 2, 3.7, 10, 84.9, 99.99, 100, 385, 1000, 30000, 119999]) {
      const i = bucketOf(ms);
      assert.ok(ms <= BOUNDS[i], `${ms} ≤ ${BOUNDS[i]}`);
      if (i > 0) assert.ok(ms > BOUNDS[i - 1], `${ms} > ${BOUNDS[i - 1]}`);
      assert.ok(BOUNDS[i] <= Math.max(1, ms * LIMITS.GROWTH) + 1e-9);
    }
    assert.equal(bucketOf(500000), BOUNDS.length, "beyond 2 min: the overflow bucket");
  });
  test("nearest rank; never below the true value, at most ~5 % above; capped at the max", () => {
    const c = clock(), l = new RequestLatency({ now: c.now });
    for (let v = 1; v <= 100; v += 1) l.record("read", v, 200);
    const r = l.snapshot().window.read;
    for (const [p, exact] of [[50, 50], [95, 95], [99, 99]]) {
      const got = r[`p${p}Ms`];
      assert.ok(got >= exact && got <= exact * LIMITS.GROWTH + 0.1, `p${p}: ${got} vs ${exact}`);
    }
    assert.equal(r.maxMs, 100); assert.equal(r.avgMs, 50.5); assert.equal(r.count, 100);
    const one = new RequestLatency({ now: c.now }); one.record("write", 84.9, 200);
    const w = one.snapshot().window.write;
    assert.deepEqual([w.p50Ms, w.p95Ms, w.p99Ms, w.maxMs], [84.9, 84.9, 84.9, 84.9], "a single sample: every percentile is that sample (capped at the max)");
    const slow = new RequestLatency({ now: c.now }); slow.record("read", 250000, 200);
    assert.equal(slow.snapshot().window.read.p95Ms, 250000, "the overflow bucket reports the max");
    assert.equal(percentileOf({ count: 0, hist: new Uint32Array(LIMITS.BUCKETS), maxMs: 0 }, 95), 0);
  });
  test("the window figure merges the minutes (not an average of per-minute percentiles)", () => {
    const c = clock(), l = new RequestLatency({ now: c.now });
    for (let i = 0; i < 95; i += 1) l.record("read", 10, 200);
    c.t += 60000;
    for (let i = 0; i < 5; i += 1) l.record("read", 1000, 200);
    const s = l.snapshot();
    assert.ok(s.window.read.p95Ms >= 10 && s.window.read.p95Ms <= 10.5, `${s.window.read.p95Ms}`);
    assert.ok(s.window.read.p99Ms >= 1000 && s.window.read.p99Ms <= 1000, "p99 capped at the max of 1000");
    assert.equal(s.minutes[1].read.p50Ms, 1000);
  });
});

describe("failure and abort accounting (real HTTP through requestContext)", () => {
  let server, base, latency;
  const hanging = [];
  before(async () => {
    latency = new RequestLatency();
    const app = express(), api = express.Router();
    api.use(requestContext({ monitor: new Monitor(), latency }));
    api.get("/ok/:id", (req, res) => res.json({ ok: true }));
    api.get("/boom", (req, res) => res.status(500).json({ error: "x" }));
    api.get("/missing", (req, res) => res.status(404).json({ error: "x" }));
    api.post("/save", (req, res) => setTimeout(() => res.status(409).json({ error: "x" }), 20));
    api.get("/hang", (req, res) => { hanging.push(res); });
    api.get("/events", (req, res) => { res.status(200).set("Content-Type", "text/event-stream"); res.write(":\n\n"); hanging.push(res); });
    api.get("/health/ready", (req, res) => res.json({ status: "ready" }));
    app.use("/api/v1", api);
    server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
  });
  after(async () => { for (const r of hanging) r.destroy?.(); server.closeAllConnections?.(); await new Promise((r) => server.close(r)); });

  test("5xx and 4xx are counted separately and still timed; aborted requests are counted, not timed; exclusions untouched", async () => {
    await fetch(`${base}/ok/${SYN_ID}?q=secret-search-text`);
    await fetch(`${base}/boom`);
    await fetch(`${base}/missing`);
    await fetch(`${base}/save`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    await fetch(`${base}/health/ready`);
    const ctl = new AbortController();
    const stream = new AbortController();
    const pending = fetch(`${base}/hang`, { signal: ctl.signal }).catch(() => null);
    const events = fetch(`${base}/events`, { signal: stream.signal }).catch(() => null);
    await new Promise((r) => setTimeout(r, 100));
    ctl.abort(); stream.abort();
    await pending; await events;
    for (let i = 0; i < 50 && latency.snapshot().window.read.aborted === 0; i += 1) await new Promise((r) => setTimeout(r, 20));
    const s = latency.snapshot();
    assert.equal(s.window.read.count, 3, "ok + 500 + 404 timed");
    assert.equal(s.window.read.status5xx, 1); assert.equal(s.window.read.status4xx, 1);
    assert.equal(s.window.read.aborted, 1, "the abandoned request is aborted, not timed");
    assert.equal(s.window.write.count, 1); assert.equal(s.window.write.status4xx, 1);
    assert.ok(s.window.write.maxMs >= 15, `server-side time includes the handler: ${s.window.write.maxMs}`);
    assert.equal(s.excludedSinceStart.events, 1); assert.equal(s.excludedSinceStart.health, 1);
    // Nothing from the URL got in.
    const text = JSON.stringify(s);
    for (const bad of [SYN_ID, "secret", "/ok", "boom", "hang", "save", "?"]) assert.ok(!text.includes(bad), `found ${bad}`);
  });
});

describe("nothing identifying is stored", () => {
  test("the stored structure holds numbers only: no strings, paths, IDs or query text", () => {
    const c = clock(), l = new RequestLatency({ now: c.now });
    for (const [method, path] of [["GET", `/boards/${SYN_ID}/records`], ["PATCH", `/records/${SYN_ID}`], ["GET", `/external/boards/${SYN_ID}`], ["GET", `/attachments/${SYN_ID}/content`]]) {
      const res = new EventEmitter(); res.writableFinished = true; res.statusCode = 200;
      l.track({ method, path, query: { q: "person@example.invalid" }, headers: { authorization: "Bearer jarc_secret" } }, res);
      res.emit("finish"); res.emit("close");
    }
    assert.deepEqual(Object.keys(l).sort(), ["excluded", "now", "recordErrors", "slots", "startedAt", "windowMinutes"]);
    const seen = [];
    const walk = (v, where) => {
      if (typeof v === "number") return;
      if (v instanceof Uint32Array) return;
      if (typeof v === "string") seen.push(`${where}=${v}`);
      else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${where}[${i}]`));
      else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { assert.match(k, /^(start|cells|hist|count|sumMs|maxMs|status4xx|status5xx|aborted|events|health|version|systemHealth|cspReport|options|otherMethod|export)$/, `key ${k}`); walk(x, `${where}.${k}`); }
    };
    walk(l.slots, "slots"); walk(l.excluded, "excluded");
    assert.deepEqual(seen, [], "no strings stored");
    const s = l.snapshot();
    for (const k of CLASSES) assert.equal(s.window[k].count, 1);
    const text = JSON.stringify(s);
    assert.ok(!text.includes(SYN_ID) && !text.includes("example.invalid") && !text.includes("jarc_secret") && !/boards|records|attachments/.test(text), text);
  });
});

describe("System Health exposure (JARC administrators only)", () => {
  let app, issuer, adminClient, employeeClient, board;
  before(async () => {
    issuer = await createTokenIssuer();
    app = await startEntraApp({ issuer, accessPolicy: "development_shared" });
    adminClient = new SessionClient(app.url, app.entra.appOrigin);
    employeeClient = new SessionClient(app.url, app.entra.appOrigin);
    assert.equal((await adminClient.signIn(issuer.person("Latency Admin", { admin: true }))).status, 201);
    assert.equal((await employeeClient.signIn(issuer.person("Latency Employee"))).status, 201);
    const ws = (await adminClient.request("POST", "/api/v1/workspaces", { name: "SYN latency" })).body.workspace;
    board = (await adminClient.request("POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "SYN board", columns: [{ key: "serial", label: "Item", type: "text", required: true }], groups: [{ id: "grp_aaaaaa", name: "One" }] })).body.board;
  });
  after(async () => { await app?.close(); });

  test("an administrator sees requestLatency by class; health, version and System Health itself are excluded", async () => {
    for (let i = 0; i < 3; i += 1) await adminClient.request("GET", `/api/v1/boards/${board.id}/records`);
    await adminClient.request("POST", `/api/v1/boards/${board.id}/records`, { values: { serial: "SYN-1" }, groupId: "grp_aaaaaa" });
    await adminClient.request("GET", "/api/v1/health/ready");
    await adminClient.request("GET", "/api/v1/version");
    await adminClient.request("GET", "/api/v1/admin/system-health");
    const res = await adminClient.request("GET", "/api/v1/admin/system-health");
    assert.equal(res.status, 200);
    const r = res.body.requestLatency;
    assert.ok(r, "requestLatency present for an administrator");
    assert.deepEqual(Object.keys(r.window), CLASSES);
    assert.ok(r.window.read.count >= 3, JSON.stringify(r.window.read));
    assert.ok(r.window.write.count >= 1);
    for (const k of ["count", "p50Ms", "p95Ms", "p99Ms", "maxMs", "avgMs", "status4xx", "status5xx", "aborted"]) assert.equal(typeof r.window.read[k], "number", k);
    assert.ok(r.excludedSinceStart.health >= 1 && r.excludedSinceStart.systemHealth >= 1);
    assert.ok(r.minutes.length >= 1 && r.minutes.at(-1).partial === true);
    assert.ok(!JSON.stringify(r).includes(board.id), "no IDs");
  });
  test("an employee without JARC.Admin gets 403; signed out gets 401 (authorization unchanged)", async () => {
    assert.equal((await employeeClient.request("GET", "/api/v1/admin/system-health")).status, 403);
    assert.equal((await new SessionClient(app.url).request("GET", "/api/v1/admin/system-health")).status, 401);
  });
  test("the System Health viewer view (allow-list) leaves requestLatency out", () => {
    const l = new RequestLatency(); l.record("read", 5, 200);
    const full = { scope: "admin", generatedAt: "2026-01-01T00:00:00.000Z", server: {}, database: {}, api: {}, integrations: { monday: {}, googleDrive: {} }, jobs: { integration: null, imports: null, searchIndex: null, recentFailures: [] }, writes: null, requestLatency: l.snapshot() };
    const v = viewerView(full);
    assert.equal("requestLatency" in v, false);
  });
});

describe("recording errors never reach the request path", () => {
  test("record() throwing: the response is unaffected and the error is only counted", async () => {
    const latency = new RequestLatency();
    latency.record = () => { throw new Error("forced"); };
    const app = express(), api = express.Router();
    api.use(requestContext({ monitor: new Monitor(), latency }));
    api.get("/ok", (req, res) => res.json({ ok: true }));
    app.use("/api/v1", api);
    const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
    const uncaught = [];
    const onUncaught = (e) => uncaught.push(e);
    process.on("uncaughtException", onUncaught);
    try {
      const base = `http://127.0.0.1:${server.address().port}/api/v1`;
      for (let i = 0; i < 2; i += 1) {
        const res = await fetch(`${base}/ok`);
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { ok: true });
      }
      for (let i = 0; i < 50 && latency.recordErrors < 2; i += 1) await new Promise((r) => setTimeout(r, 10));
      assert.equal(latency.recordErrors, 2, "one swallowed error per request (finish; close is then a no-op)");
      assert.equal(latency.snapshot().recordErrors, 2);
      assert.deepEqual(uncaught, []);
    } finally {
      process.off("uncaughtException", onUncaught);
      server.closeAllConnections?.(); await new Promise((r) => server.close(r));
    }
  });
});

describe("per-request overhead (micro-benchmark)", () => {
  test("track() + finish/close costs well under 5 µs per request (median of timed batches)", () => {
    const l = new RequestLatency();
    const BATCH = 20000, BATCHES = 15;
    const req = { method: "GET", path: `/boards/${SYN_ID}/records` };
    const batch = (withTrack) => {
      const t0 = process.hrtime.bigint();
      for (let i = 0; i < BATCH; i += 1) {
        const res = new EventEmitter(); res.writableFinished = true; res.statusCode = 200;
        if (withTrack) l.track(req, res);
        res.emit("finish"); res.emit("close");
      }
      return Number(process.hrtime.bigint() - t0) / BATCH;
    };
    const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
    for (let i = 0; i < 5; i += 1) { batch(true); batch(false); } // warm-up (JIT)
    // Interleaved, so a burst of load on the machine hits both sides alike; the median ignores the outlier batches.
    const base = [], tracked = [];
    for (let i = 0; i < BATCHES; i += 1) { base.push(batch(false)); tracked.push(batch(true)); }
    const baseNs = median(base), trackedNs = median(tracked);
    const overheadNs = Math.max(0, trackedNs - baseNs);
    const excludedReq = { method: "GET", path: "/events" };
    const excluded = [];
    for (let b = 0; b < BATCHES; b += 1) {
      const t0 = process.hrtime.bigint();
      for (let i = 0; i < BATCH; i += 1) l.track(excludedReq, null);
      excluded.push(Number(process.hrtime.bigint() - t0) / BATCH);
    }
    const excludedNs = median(excluded);
    console.log(`[bench] per request (median of ${BATCHES}×${BATCH}): baseline ${baseNs.toFixed(0)} ns, with track ${trackedNs.toFixed(0)} ns, overhead ${overheadNs.toFixed(0)} ns; excluded path ${excludedNs.toFixed(0)} ns; memory bound ${RequestLatency.bytesFor()} bytes`);
    assert.ok(overheadNs < 5000, `overhead ${overheadNs} ns`);
    assert.ok(excludedNs < 2000, `excluded ${excludedNs} ns`);
  });
});
