// live-auth-on-bcffd41 (plan 56 §12): hardening of the live-update authorization after review.
//   - reads that authorization depends on are pinned to the primary (epochs, session check, access re-read, board scope);
//   - nothing is written after the session's stored end, even if the expiry timer has not fired yet (delivery gate);
//   - sign-out with a failed epoch increment still ends this instance's streams at once; the other instances' residual is pinned;
//   - a sign-in with a stale cookie signals nothing (no fan-out);
//   - bounded memory: live batches held back during a replay, and a browser that stops reading.
// Offline: fake MongoDB, local test keys, synthetic people only. No browser, no real MongoDB.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { openStream } = require("./support/sse-client");
const { FakeMongoClient } = require("./support/fake-mongo");
const { readEpochs, QUIET_AUDIT } = require("../src/realtime/access-epoch");
const { BoardScope } = require("../src/realtime/live-authz");
const { entraSessionCheck } = require("../src/routes/events");

const MANUAL = { pollMs: 3600000, overlapMs: 2000, timings: { session: 30000, access: 15000, heartbeat: 1000 } };
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }];
const cookieOf = (client) => [...client.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
const changes = (s) => s.messages.filter((m) => m.event === "change").map((m) => m.data);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitEnded = async (s, ms) => { const end = Date.now() + ms; while (Date.now() < end && !s.ended) await sleep(10); return s.ended; };
const simulated = () => Object.assign(new Error("simulated counter write failure"), { name: "MongoServerError" });

describe("primary reads (unit): every read that authorization depends on pins readPreference primary", () => {
  test("epochs, session check (session + user) and BoardScope", async () => {
    const db = new FakeMongoClient().db("jarc_database");
    await readEpochs(db);
    assert.equal(db.collection("counters").calls.at(-1).options.readPreference, "primary");

    const seen = [];
    const session = { userId: new ObjectId(), expiresAt: new Date(Date.now() + 60000), idleExpiresAt: new Date(Date.now() + 60000) };
    const check = entraSessionCheck({
      sessions: { findBySecret: async (secret, options) => { seen.push(["session", options?.readPreference]); return session; } },
      users: { findById: async (id, options) => { seen.push(["user", options?.readPreference]); return { _id: id, status: "active" }; } }
    });
    assert.equal(await check({ sessionSecret: "synthetic" }), true);
    assert.deepEqual(seen, [["session", "primary"], ["user", "primary"]]);

    const boardReads = [];
    const scope = new BoardScope({ boards: { findManyByIds: async (ids, projection, options) => { boardReads.push(options?.readPreference); return []; } } });
    await scope.workspacesOf([new ObjectId().toHexString()]);
    assert.deepEqual(boardReads, ["primary"]);
  });

  test("MO1 coupling prepared: its sign-in readiness evidence never bumps the account epoch", () => {
    assert.ok(QUIET_AUDIT.includes("admin_policy.readiness_verified"));
  });
});

describe("bounded change processing (unit): the activity feed pages forward through a burst", () => {
  const { ActivityRepository } = require("../src/repositories/mongo/activity-repository");
  const { ActivityStream } = require("../src/realtime/activity-stream");
  test("1,300 entries sharing ONE loggedAt (appendMany: import / bulk edit) are each delivered once, with bounded reads and no re-read loop", async () => {
    const db = new FakeMongoClient().db("jarc_database");
    const repo = new ActivityRepository(db);
    let reads = 0;
    const activities = { listSince: (...a) => { reads += 1; return repo.listSince(...a); }, findById: (id) => repo.findById(id), listRecent: (o) => repo.listRecent(o) };
    const stream = new ActivityStream({ activities, logger: { error() {} }, pollMs: 3600000, overlapMs: 5000 });
    const got = new Map();
    const unsubscribe = stream.subscribe({ deliver: async (events) => { for (const e of events) got.set(e.id, (got.get(e.id) || 0) + 1); }, close() {} });
    try {
      await sleep(5);
      const workspaceId = new ObjectId();
      const burst = Array.from({ length: 1300 }, (_, i) => ({ _id: new ObjectId(), action: "record.created", workspaceId, recordId: new ObjectId(), createdAt: new Date(), summary: `Synthetic ${i}` }));
      for (let i = 0; i < burst.length; i += 650) await repo.appendMany(burst.slice(i, i + 650)); // two calls: two loggedAt values, 650 each
      await stream.poll(); await sleep(50); // the first tick reads 4 pages; the rest follows (100 ms gap), forward only
      assert.equal(got.size, 1300, `all delivered (${got.size})`);
      assert.ok([...got.values()].every((n) => n === 1), "each exactly once");
      const settled = reads;
      await sleep(100);
      assert.equal(reads, settled, "no re-read loop after catching up");
      for (let i = 0; i < 3; i += 1) await stream.poll();
      await sleep(50);
      assert.ok(reads - settled <= 3 * 4, `bounded reads per tick (${reads - settled} for 3 ticks)`);
      const one = { _id: new ObjectId(), action: "record.created", workspaceId, recordId: new ObjectId(), createdAt: new Date() };
      await repo.append(one); await stream.poll(); await sleep(20);
      assert.equal(got.get(one._id.toHexString()), 1, "a later entry is still delivered");
      assert.equal(got.size, 1301);
    } finally { unsubscribe(); }
  });

  test("D2: a backlog larger than one tick continues at most every 100 ms (bounded batches, hence bounded epoch reads), never in a tight loop", async () => {
    const db = new FakeMongoClient().db("jarc_database");
    const repo = new ActivityRepository(db);
    // No sweep during the test (a sweep tick reads one page and leaves the rest to the next timer tick, 1 s in production).
    const stream = new ActivityStream({ activities: repo, logger: { error() {} }, pollMs: 3600000, overlapMs: 5000, sweepEveryMs: 3600000 });
    const batches = []; let total = 0;
    const unsubscribe = stream.subscribe({ deliver: async (events) => { batches.push(Date.now()); total += events.length; }, close() {} });
    try {
      await sleep(5);
      const workspaceId = new ObjectId();
      const at = new Date(); // one loggedAt for all, as appendMany writes them; inserted directly (in-memory database)
      const coll = db.collection("activities"); coll.docs = [...coll.docs, ...Array.from({ length: 9000 }, () => ({ _id: new ObjectId(), action: "record.created", workspaceId, recordId: new ObjectId(), createdAt: at, loggedAt: at }))];
      await stream.poll(); // 2,000 per tick; the rest continues by itself
      const until = Date.now() + 15000;
      while (Date.now() < until && total < 9000) await sleep(20);
      assert.equal(total, 9000, "the whole backlog is delivered");
      const gaps = batches.slice(1).map((t, i) => t - batches[i]);
      console.log(`[D2] backlog of 9,000: ${batches.length} batches, gaps ${JSON.stringify(gaps)} ms`);
      assert.equal(batches.length, 5, "9,000 / 2,000 per tick = 5 batches");
      assert.ok(gaps.every((g) => g >= 90), "continuations spaced by the 100 ms gap");
    } finally { unsubscribe(); }
  });

  test("D2 review: an interval poll overlapping a pending follow-on never starts a second chain; the follow-on is cleared on unsubscribe and closeAll", async () => {
    const db = new FakeMongoClient().db("jarc_database");
    const repo = new ActivityRepository(db);
    const stream = new ActivityStream({ activities: repo, logger: { error() {} }, pollMs: 3600000, overlapMs: 5000, sweepEveryMs: 3600000 });
    const batches = []; let total = 0;
    let unsubscribe = stream.subscribe({ deliver: async (events) => { batches.push(Date.now()); total += events.length; }, close() {} });
    const realSetTimeout = global.setTimeout; let scheduled = 0;
    try {
      await sleep(5);
      const workspaceId = new ObjectId(), at = new Date();
      const coll = db.collection("activities"); coll.docs = [...coll.docs, ...Array.from({ length: 11000 }, () => ({ _id: new ObjectId(), action: "record.created", workspaceId, recordId: new ObjectId(), createdAt: at, loggedAt: at }))];
      global.setTimeout = (fn, ms, ...rest) => { if (ms === 100) scheduled += 1; return realSetTimeout(fn, ms, ...rest); };
      await stream.poll(); // full: schedules the follow-on
      const pending = stream.continueTimer;
      assert.ok(pending, "a follow-on is pending");
      await stream.poll(); // the interval tick lands meanwhile: reads its own pages, schedules nothing new
      assert.equal(stream.continueTimer, pending, "still the same single follow-on");
      const until = Date.now() + 20000;
      while (Date.now() < until && total < 11000) await sleep(20);
      assert.equal(total, 11000, "everything delivered once");
      const gaps = batches.slice(2).map((t, i) => t - batches[i + 1]);
      console.log(`[D2] overlap: ${batches.length} batches, ${scheduled} follow-ons scheduled, gaps after the overlap ${JSON.stringify(gaps)} ms`);
      assert.equal(batches.length, 6, "11,000 / 2,000 = 6 batches");
      assert.equal(scheduled, 4, "one follow-on after each full batch except the overlapping tick's");
      assert.ok(gaps.every((g) => g >= 90), "one chain only: every later batch is a single follow-on apart");
      assert.equal(stream.continueTimer, null, "nothing pending once caught up");
      // Cleared when the last subscriber leaves, and by closeAll.
      coll.docs = [...coll.docs, ...Array.from({ length: 2500 }, () => ({ _id: new ObjectId(), action: "record.created", workspaceId, recordId: new ObjectId(), createdAt: at, loggedAt: at }))];
      await stream.poll(); assert.ok(stream.continueTimer, "pending again");
      unsubscribe(); unsubscribe = () => {};
      assert.equal(stream.continueTimer, null, "cleared on unsubscribe-last");
      const again = stream.subscribe({ deliver: async () => {}, close() {} });
      stream.continueTimer = realSetTimeout(() => {}, 100000); stream.closeAll();
      assert.equal(stream.continueTimer, null, "cleared by closeAll"); again();
    } finally { global.setTimeout = realSetTimeout; unsubscribe(); }
  });
});

describe("live-auth hardening (two instances, one fake database)", () => {
  let A, B, issuer, admin, ws, board;
  const clientOf = (app) => new SessionClient(app.url, app.entra.appOrigin);
  const listen = (app, c, query = "") => openStream(`${app.url}/api/v1/events${query}`, { headers: { Cookie: cookieOf(c) } });
  const record = async (serial) => (await admin.request("POST", `/api/v1/boards/${board.id}/records`, { values: { serial } })).body.record;
  const person = async (name) => {
    const c = clientOf(A); const p = issuer.person(name); await c.signIn(p);
    const user = await A.db.collection("users").findOne({ entraObjectId: p.oid });
    await admin.request("POST", `/api/v1/workspaces/${ws.id}/members`, { userId: user._id.toHexString(), role: "MEMBER" });
    return { c, user };
  };
  const extra = [];
  before(async () => {
    issuer = await createTokenIssuer();
    A = await startEntraApp({ issuer, live: MANUAL }); // role_based: members are not global subscribers
    B = await startEntraApp({ issuer, live: MANUAL, fake: A.fake });
    admin = clientOf(A); await admin.signIn(issuer.person("Synthetic Hardening Admin", { admin: true }));
    ws = (await admin.request("POST", "/api/v1/workspaces", { name: "Synthetic Hardening WS" })).body.workspace;
    board = (await admin.request("POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Synthetic Hardening", columns: COLUMNS })).body.board;
  });
  after(async () => { for (const x of [A, B, ...extra]) { x?.app?.locals?.realtime?.closeAll(); await x?.close(); } });

  test("PRIMARY (integration): the stream's own membership reads for a member are all pinned to the primary", async () => {
    const { c, user } = await person("Synthetic Hardening Primary");
    const memberships = A.db.collection("workspaceMembers");
    const mark = memberships.calls.length;
    const s = await listen(B, c); assert.ok(await s.waitFor((m) => m.event === "ready"));
    const rec = await record("Synthetic primary");
    await B.app.locals.realtime.poll(); await sleep(60);
    assert.ok(changes(s).some((e) => e.recordId === rec.id), "authorized delivery unchanged");
    const mine = memberships.calls.slice(mark).filter((x) => x.op === "find" && x.filter?.userId && String(x.filter.userId) === String(user._id));
    assert.ok(mine.length >= 2, `the stream read this person's memberships (${mine.length})`);
    assert.deepEqual([...new Set(mine.map((x) => x.options?.readPreference))], ["primary"]);
    await s.close();
  });

  test("EXPIRY AT DELIVERY (expiry timer disabled): a batch judged after the stored end is not written; the stream ends first", async () => {
    const C = await startEntraApp({ issuer, live: { ...MANUAL, timings: { ...MANUAL.timings, expiryTimer: false } }, fake: A.fake }); extra.push(C);
    const { c, user } = await person("Synthetic Hardening Expiry");
    const endsAt = new Date(Date.now() + 700);
    await A.db.collection("sessions").updateOne({ userId: user._id }, { $set: { idleExpiresAt: endsAt } });
    const s = await listen(C, c); assert.ok(await s.waitFor((m) => m.event === "ready"));
    const early = await record("Synthetic before expiry");
    await C.app.locals.realtime.poll(); await sleep(60);
    assert.ok(changes(s).some((e) => e.recordId === early.id), "delivered before the stored end");
    while (Date.now() <= endsAt.getTime() + 20) await sleep(20);
    assert.equal(s.ended, false, "no timer and no 30 s check yet: only the delivery gate can stop it");
    const late = await record("Synthetic after expiry");
    await C.app.locals.realtime.poll();
    assert.equal(await waitEnded(s, 2000), true, "ended");
    assert.ok(s.messages.some((m) => m.event === "session-ended"));
    assert.ok(!changes(s).some((e) => e.recordId === late.id), "nothing written after the stored end");
  });

  test("SIGN-OUT, epoch increment FAILS: sign-out succeeds, this instance's stream ends at once; another instance's stays until its session check (residual)", async () => {
    const { c } = await person("Synthetic Hardening Counter Down");
    const sA = await listen(A, c); assert.ok(await sA.waitFor((m) => m.event === "ready"));
    const sB = await listen(B, c); assert.ok(await sB.waitFor((m) => m.event === "ready"));
    const before = await readEpochs(A.db);
    A.fake.failNext({ collection: "counters", op: "updateOne", error: simulated() });
    const t0 = Date.now();
    const out = await c.request("POST", "/api/v1/auth/sign-out");
    assert.equal(out.status, 200);
    assert.deepEqual(await readEpochs(A.db), before, "the increment really failed");
    assert.ok(A.logger.errors.some((l) => /session end not signalled to live streams: MongoServerError/.test(l)));
    assert.equal(await waitEnded(sA, 500), true, "same instance: ended without the counter");
    assert.ok(sA.messages.some((m) => m.event === "session-ended"));
    console.log(`[live-hardening] counter down, same instance: ended ${Date.now() - t0} ms after the sign-out request`);
    // Other instance: no signal reaches it; its batches and background reads see no epoch change. It ends at its next 30 s check.
    await B.app.locals.realtime.poll(); await sleep(1200);
    assert.equal(sB.ended, false, "documented residual: up to the 30 s session check on other instances");
    await sB.close();
  });

  test("SIGN-IN with a stale cookie (its session already gone) signals nothing; replacing a live session signals once", async () => {
    const c = clientOf(A); const p = issuer.person("Synthetic Hardening Stale Cookie");
    await c.signIn(p);
    const user = await A.db.collection("users").findOne({ entraObjectId: p.oid });
    await A.db.collection("sessions").deleteMany({ userId: user._id });
    const e0 = await readEpochs(A.db);
    assert.equal((await c.signIn(p)).status, 201);
    assert.equal((await readEpochs(A.db)).account, e0.account, "no fan-out for a cookie whose session is gone");
    assert.equal((await c.signIn(p)).status, 201);
    assert.equal((await readEpochs(A.db)).account, e0.account + 1, "a live session replaced: one signal");
  });

  test("HELD BACK during a replay: beyond the bound they are dropped and the browser is told to resync; the stream continues", async () => {
    const D = await startEntraApp({ issuer, live: { ...MANUAL, timings: { ...MANUAL.timings, maxHeld: 3 } }, fake: A.fake }); extra.push(D);
    const first = await listen(D, admin); const ready = await first.waitFor((m) => m.event === "ready"); await first.close();
    const lastEventId = ready.data.lastEventId;
    const stream = D.app.locals.realtime, original = stream.replaySince.bind(stream);
    let release; const gate = new Promise((r) => { release = r; });
    stream.replaySince = async (...args) => { await gate; return original(...args); };
    try {
      const s = await listen(D, admin, `?lastEventId=${lastEventId}`);
      await sleep(100);
      for (let i = 0; i < 3; i += 1) { await record(`Synthetic held ${i}`); await stream.poll(); } // 3 batches → 3 events held, then a 4th overflows
      await record("Synthetic held overflow"); await stream.poll();
      release();
      assert.ok(await s.waitFor((m) => m.event === "ready"));
      assert.ok(s.messages.some((m) => m.event === "resync"), "told to resync");
      const after = await record("Synthetic after catch-up"); await stream.poll(); await sleep(60);
      assert.ok(changes(s).some((e) => e.recordId === after.id), "live delivery continues");
      await s.close();
    } finally { stream.replaySince = original; release(); }
  });

  test("BACKPRESSURE: a reader that stops reading is dropped once its buffer passes the bound (memory bounded); it can resume", async () => {
    const E = await startEntraApp({ issuer, live: { ...MANUAL, timings: { ...MANUAL.timings, maxBuffered: 8 * 1024 } } }); extra.push(E); // own database
    const boss = clientOf(E); await boss.signIn(issuer.person("Synthetic Backpressure Admin", { admin: true }));
    const stream = E.app.locals.realtime;
    const url = new URL(`${E.url}/api/v1/events`);
    const res = await new Promise((resolve, reject) => http.get(url, { headers: { Cookie: cookieOf(boss), Accept: "text/event-stream" } }, resolve).on("error", reject));
    assert.equal(res.statusCode, 200);
    let closedByServer = false; res.on("error", () => {}); res.socket.on("close", () => { closedByServer = true; });
    await sleep(100);
    res.pause(); // stop reading: the kernel buffers fill, then the response's own buffer grows
    const workspaceId = new ObjectId(), boardId = new ObjectId();
    const docs = Array.from({ length: 6000 }, (_, i) => ({ _id: new ObjectId(), action: "record.updated", workspaceId, boardId, recordId: new ObjectId(), actorUserId: new ObjectId(), entityType: "record", entityId: new ObjectId(), summary: `Synthetic ${i}`, createdAt: new Date(), loggedAt: new Date() }));
    await E.db.collection("activities").insertMany(docs);
    const until = Date.now() + 20000;
    while (Date.now() < until && stream.subscribers.size) { await stream.poll(); await sleep(5); }
    assert.equal(stream.subscribers.size, 0, "the server dropped the stream (nothing more is queued for it)");
    await sleep(100);
    assert.equal(closedByServer, true, "the connection was destroyed, not left draining");
    res.destroy();
  });
});
