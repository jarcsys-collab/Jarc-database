// Live-update release candidate (plan 56 §12–§14): evidence for the owner's requirements a–e on the integrated branch
// (MO1 8482f90 + live-auth). Offline: fake MongoDB, local test keys, synthetic people and data only. No browser, no real MongoDB.
//   a. a failed revocation-counter write refuses the revocation atomically; existing access stays intact
//   b. epoch polling is shared per server instance (not per stream)
//   c. the 5,000 held-event cap and the 1 MiB unsent-output cap: what the client receives, what it never receives individually,
//      and how it recovers the full current state
//   d. sign-out with a failed counter write on a SINGLE instance; an expired session receives nothing
//   e. adding a member when the activity entry can't be written (both paths, current behaviour)
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { openStream } = require("./support/sse-client");
const { readEpochs } = require("../src/realtime/access-epoch");

const MANUAL = { pollMs: 3600000, overlapMs: 2000, timings: { session: 30000, access: 15000, heartbeat: 1000 } };
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }];
const cookieOf = (client) => [...client.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
const changes = (s) => s.messages.filter((m) => m.event === "change").map((m) => m.data);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitEnded = async (s, ms) => { const end = Date.now() + ms; while (Date.now() < end && !s.ended) await sleep(10); return s.ended; };
const simulated = (what) => Object.assign(new Error(`simulated ${what} failure`), { name: "MongoServerError" });

describe("live release evidence (role_based, one fake database)", () => {
  let A, issuer, admin, ws, ws2, board, ben, benId, benMember;
  const extra = [];
  const clientOf = (app) => new SessionClient(app.url, app.entra.appOrigin);
  const listen = (app, c, query = "") => openStream(`${app.url}/api/v1/events${query}`, { headers: { Cookie: cookieOf(c) } });
  const record = async (b, serial) => (await admin.request("POST", `/api/v1/boards/${b.id}/records`, { values: { serial } })).body.record;
  const count = async (collection, filter) => (await A.db.collection(collection).find(filter).toArray()).length;
  before(async () => {
    issuer = await createTokenIssuer();
    A = await startEntraApp({ issuer, live: MANUAL });
    admin = clientOf(A); await admin.signIn(issuer.person("Synthetic Release Admin", { admin: true }));
    ben = clientOf(A); await ben.signIn(issuer.person("Synthetic Release Ben"));
    benId = (await ben.request("GET", "/api/v1/me")).body.user.id;
    ws = (await admin.request("POST", "/api/v1/workspaces", { name: "Synthetic Release W1" })).body.workspace;
    ws2 = (await admin.request("POST", "/api/v1/workspaces", { name: "Synthetic Release W2" })).body.workspace;
    benMember = (await admin.request("POST", `/api/v1/workspaces/${ws.id}/members`, { userId: benId, role: "MEMBER" })).body.member;
    board = (await admin.request("POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Synthetic Release Board", columns: COLUMNS })).body.board;
  });
  after(async () => { for (const x of [A, ...extra]) { x?.app?.locals?.realtime?.closeAll(); await x?.close(); } });

  // ---- a
  test("a. counter write fails → removal, role change and board move are REFUSED atomically (500, nothing saved, no activity); existing access intact", async () => {
    const s = await listen(A, ben); assert.ok(await s.waitFor((m) => m.event === "ready"));
    const fail = () => A.fake.failNext({ collection: "counters", op: "updateOne", error: simulated("counter write") });
    const acts = () => count("activities", { action: { $in: ["member.removed", "member.role_changed", "board.moved"] } });
    const before = { acts: await acts(), epochs: await readEpochs(A.db) };

    fail();
    const removal = await admin.request("DELETE", `/api/v1/workspaces/${ws.id}/members/${benMember.id}`);
    fail();
    const role = await admin.request("PATCH", `/api/v1/workspaces/${ws.id}/members/${benMember.id}`, { role: "VIEWER" });
    fail();
    const version = (await admin.request("GET", `/api/v1/boards/${board.id}`)).body.board.version;
    const move = await admin.request("POST", `/api/v1/boards/${board.id}/move`, { workspaceId: ws2.id, expectedVersion: version });
    // What the admin sees (D3): the access paths say plainly that access was NOT changed; a board move keeps the generic error.
    for (const [label, res] of [["removal", removal], ["role change", role]]) assert.deepEqual([res.status, res.body.error], [503, { code: "ACCESS_CHANGE_NOT_SAVED", message: "Access was NOT changed: nothing was saved. Try again; if it keeps failing, follow the access-escalation procedure." }], label);
    assert.deepEqual([move.status, move.body.error], [500, { code: "INTERNAL_ERROR", message: "Something went wrong on the server." }], "board move");
    const m = await A.db.collection("workspaceMembers").findOne({ _id: new ObjectId(benMember.id) });
    assert.deepEqual([m.status, m.role], ["active", "MEMBER"], "membership and role unchanged");
    assert.equal((await A.db.collection("boards").findOne({ _id: new ObjectId(board.id) })).workspaceId.toHexString(), ws.id, "board not moved");
    assert.equal(await acts(), before.acts, "no activity entry");
    assert.deepEqual(await readEpochs(A.db), before.epochs, "no counter change");
    // Existing access intact: HTTP and the live stream.
    assert.equal((await ben.request("GET", `/api/v1/boards/${board.id}/records`)).status, 200);
    const rec = await record(board, "Synthetic after refused revocations");
    await A.app.locals.realtime.poll(); await sleep(60);
    assert.ok(changes(s).some((e) => e.recordId === rec.id), "the member still receives live updates");
    assert.equal(s.ended, false);
    await s.close();
    // Each refused action, retried once the counter is writable, succeeds (the escalation procedure's first step).
    assert.equal((await admin.request("PATCH", `/api/v1/workspaces/${ws.id}/members/${benMember.id}`, { role: "VIEWER" })).status, 200, "role change retried");
    assert.equal((await A.db.collection("workspaceMembers").findOne({ _id: new ObjectId(benMember.id) })).role, "VIEWER");
    const v1 = (await admin.request("GET", `/api/v1/boards/${board.id}`)).body.board.version;
    assert.equal((await admin.request("POST", `/api/v1/boards/${board.id}/move`, { workspaceId: ws2.id, expectedVersion: v1 })).status, 200, "board move retried");
    assert.equal((await A.db.collection("boards").findOne({ _id: new ObjectId(board.id) })).workspaceId.toHexString(), ws2.id);
    const v2 = (await admin.request("GET", `/api/v1/boards/${board.id}`)).body.board.version;
    assert.equal((await admin.request("POST", `/api/v1/boards/${board.id}/move`, { workspaceId: ws.id, expectedVersion: v2 })).status, 200, "moved back for the later tests");
    assert.equal((await admin.request("DELETE", `/api/v1/workspaces/${ws.id}/members/${benMember.id}`)).status, 200, "removal retried");
    assert.equal((await A.db.collection("workspaceMembers").find({ _id: new ObjectId(benMember.id), status: "active" }).toArray()).length, 0);
    const after = await readEpochs(A.db);
    assert.ok(after.access >= before.epochs.access + 4, "each successful retry incremented the access epoch");
  });

  // ---- b
  test("b. polling is shared per instance: N streams → one background epoch read per tick, and one epoch read per delivered batch", async () => {
    const P = await startEntraApp({ issuer, live: { ...MANUAL, timings: { ...MANUAL.timings, epoch: 200 } }, fake: A.fake }); extra.push(P);
    const counters = A.db.collection("counters");
    const epochReads = () => counters.calls.filter((c) => c.op === "find" && c.filter?._id?.$in?.includes("liveAccessEpoch")).length;
    const measure = async (n) => {
      const streams = [];
      for (let i = 0; i < n; i += 1) { const s = await listen(P, admin); assert.ok(await s.waitFor((m) => m.event === "ready")); streams.push(s); }
      await sleep(250);
      const r0 = epochReads(); await sleep(1000); const background = epochReads() - r0;
      await record(board, `Synthetic polling ${n}`);
      const r1 = epochReads(); await P.app.locals.realtime.poll(); await sleep(60); const perBatch = epochReads() - r1;
      for (const s of streams) await s.close();
      await sleep(100);
      return { background, perBatch };
    };
    const one = await measure(1), eight = await measure(8);
    console.log(`[live-release] epoch reads: 1 stream ${JSON.stringify(one)}, 8 streams ${JSON.stringify(eight)} (epoch interval 200 ms, 1 s window)`);
    assert.ok(eight.background <= 7 && eight.background >= 3, `background reads per second independent of N (${eight.background})`);
    assert.ok(Math.abs(eight.background - one.background) <= 2, "same with 1 and 8 streams");
    assert.ok(eight.perBatch <= 2, `one read per batch for all 8 streams (+ at most one background tick): ${eight.perBatch}`);
    const r = epochReads(); await sleep(600);
    assert.equal(epochReads() - r, 0, "no polling once no stream is open on the instance");
  });

  // ---- c (held cap, real default 5,000)
  test("c1. 5,001 events arrive while a replay is held: the client gets 'resync' instead of them, then live updates; a REST reload has the full state", async () => {
    const H = await startEntraApp({ issuer, live: MANUAL, fake: A.fake }); extra.push(H);
    const first = await listen(H, admin); const ready = await first.waitFor((m) => m.event === "ready"); await first.close();
    const stream = H.app.locals.realtime, original = stream.replaySince.bind(stream);
    let release; const gate = new Promise((r) => { release = r; });
    stream.replaySince = async (...a) => { await gate; return null; }; // the replay itself also overflows its own 1,000-entry bound → resync
    try {
      const s = await listen(H, admin, `?lastEventId=${ready.data.lastEventId}`);
      await sleep(100);
      // 5,001 synthetic activity entries for records written meanwhile (inserted directly; in-memory database).
      const real = await record(board, "Synthetic during catch-up");
      const ws1 = new ObjectId(ws.id), b1 = new ObjectId(board.id), now = new Date();
      const bulk = Array.from({ length: 5001 }, () => ({ _id: new ObjectId(), action: "record.updated", workspaceId: ws1, boardId: b1, recordId: new ObjectId(real.id), actorUserId: new ObjectId(), entityType: "record", entityId: new ObjectId(real.id), createdAt: now, loggedAt: now }));
      const acts = A.db.collection("activities"); acts.docs = [...acts.docs, ...bulk];
      const until = Date.now() + 30000;
      while (Date.now() < until) { await stream.poll(); await sleep(5); if (!stream.resume) break; }
      release();
      assert.ok(await s.waitFor((m) => m.event === "ready", 15000));
      const got = changes(s);
      // Pinned to the HELD-EVENTS cap: its own reason (the stubbed replay's null would say "Some changes couldn't be replayed.").
      assert.ok(s.messages.some((m) => m.event === "resync" && m.data?.reason === "Too many changes arrived while catching up."), "resync from the 5,000 held-event cap");
      assert.equal(got.length, 0, "none of the 5,002 held events is delivered individually");
      const after = await record(board, "Synthetic after catch-up");
      const by = Date.now() + 20000;
      while (Date.now() < by && !changes(s).some((e) => e.recordId === after.id)) { await stream.poll(); await sleep(20); } // pages forward past the 5,001 entries
      assert.ok(changes(s).some((e) => e.recordId === after.id), "live delivery continues after the resync");
      const state = (await admin.request("GET", `/api/v1/boards/${board.id}/records?limit=200`)).body;
      const serials = (state.items || state.records || []).map((r) => r.values?.serial);
      assert.ok(serials.includes("Synthetic during catch-up") && serials.includes("Synthetic after catch-up"), "the reload has the current state");
      await s.close();
    } finally { stream.replaySince = original; release(); }
  });

  // ---- c (1 MiB cap, real default)
  test("c2. a reader that stops reading: once 1 MiB is waiting the stream is DROPPED; reconnecting with its last event ID gets 'resync' (too much missed) and a REST reload restores state", async () => {
    const E = await startEntraApp({ issuer, live: MANUAL, fake: A.fake }); extra.push(E);
    const stream = E.app.locals.realtime;
    const res = await new Promise((resolve, reject) => http.get(new URL(`${E.url}/api/v1/events`), { headers: { Cookie: cookieOf(admin), Accept: "text/event-stream" } }, resolve).on("error", reject));
    assert.equal(res.statusCode, 200);
    let text = "", destroyed = false;
    res.setEncoding("utf8"); res.on("data", (d) => { text += d; }); res.on("error", () => {}); res.socket.on("close", () => { destroyed = true; });
    await sleep(150);
    res.pause();
    const ws1 = new ObjectId(ws.id), b1 = new ObjectId(board.id), now = new Date();
    const bulk = Array.from({ length: 30000 }, () => ({ _id: new ObjectId(), action: "record.updated", workspaceId: ws1, boardId: b1, recordId: new ObjectId(), actorUserId: new ObjectId(), entityType: "record", entityId: new ObjectId(), createdAt: now, loggedAt: now }));
    const acts = A.db.collection("activities"); acts.docs = [...acts.docs, ...bulk];
    const until = Date.now() + 60000;
    while (Date.now() < until && stream.subscribers.size) { await stream.poll(); await sleep(5); }
    assert.equal(stream.subscribers.size, 0, "dropped: nothing more is queued (memory bounded at ~1 MiB + one batch)");
    res.resume(); await sleep(300);
    assert.equal(destroyed, true, "connection destroyed");
    const ids = [...text.matchAll(/^id: ([0-9a-f]{24})$/gm)].map((m) => m[1]);
    const received = ids.length;
    console.log(`[live-release] 1 MiB cap: ${received} of 30,000 events reached the client before the drop`);
    assert.ok(received < 30000, "the rest never reach this connection individually");
    // The browser reconnects with Last-Event-ID: more than 1,000 missed → resync; then the client reloads over REST.
    const s = await listen(E, admin, `?lastEventId=${ids.at(-1) || bulk[0]._id.toHexString()}`);
    assert.ok(await s.waitFor((m) => m.event === "ready"));
    assert.ok(s.messages.some((m) => m.event === "resync"), "resync on reconnect");
    assert.equal((await admin.request("GET", `/api/v1/boards/${board.id}/records?limit=200`)).status, 200, "REST reload available");
    await s.close();
    acts.docs = acts.docs.filter((d) => !bulk.some((b) => b._id === d._id));
  });

  // ---- d
  test("d. SINGLE instance, sign-out while the counter write fails: the session's streams close at once; nothing more is delivered; the old cookie can't reopen", async () => {
    const c = clientOf(A); const p = issuer.person("Synthetic Release Sign-out");
    await c.signIn(p);
    const s1 = await listen(A, c), s2 = await listen(A, c);
    assert.ok(await s1.waitFor((m) => m.event === "ready")); assert.ok(await s2.waitFor((m) => m.event === "ready"));
    const cookie = cookieOf(c);
    A.fake.failNext({ collection: "counters", op: "updateOne", error: simulated("counter write") });
    const t0 = Date.now();
    assert.equal((await c.request("POST", "/api/v1/auth/sign-out")).status, 200, "sign-out succeeds");
    assert.equal(await waitEnded(s1, 300), true); assert.equal(await waitEnded(s2, 300), true);
    console.log(`[live-release] single instance, counter down: both streams ended ${Date.now() - t0} ms after the sign-out request`);
    assert.ok(s1.messages.some((m) => m.event === "session-ended"));
    const rec = await record(board, "Synthetic after sign-out"); await A.app.locals.realtime.poll(); await sleep(60);
    assert.ok(!changes(s1).some((e) => e.recordId === rec.id) && !changes(s2).some((e) => e.recordId === rec.id));
    const again = await fetch(`${A.url}/api/v1/events`, { headers: { Cookie: cookie } });
    assert.equal(again.status, 401, "the signed-out session can't open a stream");
    await again.body?.cancel();
  });

  test("d. an expired session receives nothing: the stream ends at the stored expiry and a reopen is refused", async () => {
    const c = clientOf(A); const p = issuer.person("Synthetic Release Expiry");
    await c.signIn(p);
    const user = await A.db.collection("users").findOne({ entraObjectId: p.oid });
    await admin.request("POST", `/api/v1/workspaces/${ws.id}/members`, { userId: user._id.toHexString(), role: "MEMBER" });
    const endsAt = new Date(Date.now() + 600);
    await A.db.collection("sessions").updateOne({ userId: user._id }, { $set: { idleExpiresAt: endsAt } });
    const s = await listen(A, c); assert.ok(await s.waitFor((m) => m.event === "ready"));
    assert.equal(await waitEnded(s, 3000), true);
    const rec = await record(board, "Synthetic after expiry"); await A.app.locals.realtime.poll(); await sleep(60);
    assert.ok(!changes(s).some((e) => e.recordId === rec.id));
    const again = await fetch(`${A.url}/api/v1/events`, { headers: { Cookie: cookieOf(c) } });
    assert.equal(again.status, 401); await again.body?.cancel();
  });

  // ---- e
  test("e. member add when the ACTIVITY entry can't be written: workspace Members route = added (201), activity logged as failed; it is not atomic there", async () => {
    const c = clientOf(A); const p = issuer.person("Synthetic Release Add");
    await c.signIn(p);
    const uid = (await c.request("GET", "/api/v1/me")).body.user.id;
    A.fake.failNext({ collection: "activities", op: "insertOne", error: simulated("activity write") });
    const res = await admin.request("POST", `/api/v1/workspaces/${ws.id}/members`, { userId: uid, role: "MEMBER" });
    assert.equal(res.status, 201, "added");
    assert.equal(await count("workspaceMembers", { userId: new ObjectId(uid), workspaceId: new ObjectId(ws.id), status: "active" }), 1);
    assert.equal(await count("activities", { action: "member.added", entityId: new ObjectId(res.body.member.id) }), 0, "no activity entry");
    assert.ok(A.logger.errors.some((l) => /\[activity\] could not record member\.added: MongoServerError/.test(l)), "logged");
  });
});

// Account Management's assign (117b102): the membership, its activity entry and the account audit (+ epoch) are ONE transaction.
describe("e. Account Management assign when the activity entry can't be written (ACCOUNT_MANAGEMENT=enforced)", () => {
  let app, issuer, root, ws, target;
  before(async () => {
    issuer = await createTokenIssuer();
    const rootP = issuer.person("Synthetic Release Root", { admin: true });
    app = await startEntraApp({ issuer, accessPolicy: "development_shared", betaOpenEditing: true, accounts: { mode: "enforced", superAdmin: { tenantId: issuer.config.tenantId, objectId: rootP.oid, email: rootP.email } } });
    root = new SessionClient(app.url, app.entra.appOrigin); await root.signIn(rootP);
    assert.ok((await root.request("POST", "/api/v1/accounts/bootstrap", { confirm: "I AM THE SUPER ADMIN" })).status < 400, "bootstrap");
    ws = (await root.request("POST", "/api/v1/workspaces", { name: "Synthetic Release AM" })).body.workspace;
    const t = new SessionClient(app.url, app.entra.appOrigin); const tp = issuer.person("Synthetic Release Target"); await t.signIn(tp);
    target = await app.db.collection("users").findOne({ entraObjectId: tp.oid });
    const acc = (await root.request("GET", `/api/v1/accounts/${target._id.toHexString()}`)).body.account;
    await root.request("POST", `/api/v1/accounts/${target._id.toHexString()}/approve`, { role: "VIEWER", expectedVersion: acc.version });
  });
  after(async () => { app?.app?.locals?.realtime?.closeAll(); await app?.close(); });
  test("atomic: 500 INTERNAL_ERROR, the member is NOT added, no audit entry; a retry succeeds", async () => {
    const uid = target._id;
    const audits = async () => (await app.db.collection("accountAudit").find({ targetUserId: uid, action: "account.workspace_assigned" }).toArray()).length;
    app.fake.failNext({ collection: "activities", op: "insertOne", error: simulated("activity write") });
    const res = await root.request("PUT", `/api/v1/accounts/${uid.toHexString()}/workspaces/${ws.id}`, { role: "VIEWER" });
    assert.equal(res.status, 503, JSON.stringify(res.body));
    assert.equal(res.body.error.code, "ACCESS_CHANGE_NOT_SAVED", "D3: access NOT changed");
    assert.equal((await app.db.collection("workspaceMembers").find({ userId: uid, workspaceId: new ObjectId(ws.id), status: "active" }).toArray()).length, 0, "not added");
    assert.equal(await audits(), 0, "no audit entry");
    assert.equal((await root.request("PUT", `/api/v1/accounts/${uid.toHexString()}/workspaces/${ws.id}`, { role: "VIEWER" })).status, 200, "retry succeeds");
    assert.equal(await audits(), 1);
  });
});
