// live-auth-fix (plan 56, security finding from plan 35 §9): the live-update stream authorizes every event at DELIVERY time with
// current access. A revocation stops the delivery of later events, buffered (held-back / replayed) events included, without
// waiting for the periodic re-read. Two app instances share one fake MongoDB to simulate several Railway replicas: a change made
// on instance A must re-scope or end a stream held on instance B. The stream is polled by hand (pollMs one hour) where a test
// needs an exact batch, or at the production rate (1 s) where it measures the residual window.
// Offline: fake MongoDB, local test keys, synthetic people only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { openStream } = require("./support/sse-client");

// Production refresh intervals (15 s access, 30 s session): anything that ends a stream sooner is the event-driven path, not the backstop.
const MANUAL = { pollMs: 3600000, overlapMs: 2000, timings: { session: 30000, access: 15000, heartbeat: 1000 } };
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }];
const cookieOf = (client) => [...client.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
const changes = (s) => s.messages.filter((m) => m.event === "change").map((m) => m.data);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitEnded = async (s, ms) => { const end = Date.now() + ms; while (Date.now() < end && !s.ended) await sleep(10); return s.ended; };

describe("live-auth-fix: delivery-time authorization of live updates", () => {
  let A, B, issuer, admin, ben, ana, w1, w2, b1, b2, benId;
  const clientOf = (app) => new SessionClient(app.url, app.entra.appOrigin);
  const listen = (app, c, query = "") => openStream(`${app.url}/api/v1/events${query}`, { headers: { Cookie: cookieOf(c) } });
  const poll = async (app) => { await app.app.locals.realtime.poll(); await sleep(60); };
  const memberIdOf = async (ws, userId) => (await admin.request("GET", `/api/v1/workspaces/${ws.id}/members`)).body.items.find((m) => m.userId === userId).id;
  const record = async (board, serial) => (await admin.request("POST", `/api/v1/boards/${board.id}/records`, { values: { serial } })).body.record;

  before(async () => {
    issuer = await createTokenIssuer();
    A = await startEntraApp({ issuer, live: MANUAL }); // role_based
    B = await startEntraApp({ issuer, live: MANUAL, fake: A.fake }); // a second instance on the same database
    admin = clientOf(A); ben = clientOf(A); ana = clientOf(A);
    await admin.signIn(issuer.person("Synthetic Revocation Admin", { admin: true }));
    await ben.signIn(issuer.person("Synthetic Revocation Ben"));
    await ana.signIn(issuer.person("Synthetic Revocation Ana"));
    benId = (await ben.request("GET", "/api/v1/me")).body.user.id;
    const anaId = (await ana.request("GET", "/api/v1/me")).body.user.id;
    w1 = (await admin.request("POST", "/api/v1/workspaces", { name: "Synthetic W1" })).body.workspace;
    w2 = (await admin.request("POST", "/api/v1/workspaces", { name: "Synthetic W2" })).body.workspace;
    for (const ws of [w1, w2]) await admin.request("POST", `/api/v1/workspaces/${ws.id}/members`, { userId: anaId, role: "MEMBER" });
    await admin.request("POST", `/api/v1/workspaces/${w1.id}/members`, { userId: benId, role: "MEMBER" });
    b1 = (await admin.request("POST", `/api/v1/workspaces/${w1.id}/boards`, { name: "Synthetic Stays", columns: COLUMNS })).body.board;
    b2 = (await admin.request("POST", `/api/v1/workspaces/${w1.id}/boards`, { name: "Synthetic Moves", columns: COLUMNS })).body.board;
  });
  after(async () => { for (const x of [A, B]) { x?.app?.locals?.realtime?.closeAll(); await x?.close(); } });

  test("MEMBERSHIP REMOVAL on another instance: the notice is sent, nothing else from that batch or later", async () => {
    const s = await listen(B, ben); assert.ok(await s.waitFor((m) => m.event === "ready"));
    const before = await record(b1, "Synthetic before removal");
    await poll(B);
    assert.ok(changes(s).some((e) => e.recordId === before.id), "authorized delivery unchanged");
    // Removal on A, then a change in the same workspace before B's next read: both reach B in ONE batch.
    await admin.request("DELETE", `/api/v1/workspaces/${w1.id}/members/${await memberIdOf(w1, benId)}`);
    try {
      const sameBatch = await record(b1, "Synthetic same batch");
      await poll(B);
      const later = await record(b1, "Synthetic next batch");
      await poll(B);
      const got = changes(s);
      assert.ok(got.some((e) => e.action === "member.removed" && e.workspaceId === w1.id), "the removal itself is announced (IDs only)");
      assert.ok(!got.some((e) => e.recordId === sameBatch.id), "an event in the removal's own batch is not sent on the old scope");
      assert.ok(!got.some((e) => e.recordId === later.id), "later events are not sent");
      assert.equal(s.ended, false, "the stream stays open for what Ben can still see");
    } finally {
      await s.close();
      await admin.request("POST", `/api/v1/workspaces/${w1.id}/members`, { userId: benId, role: "MEMBER" });
    }
  });

  test("BOARD MOVE: events and REPLAYED history of a board moved out of reach are not sent; other boards still are", async () => {
    const s = await listen(A, ben); assert.ok(await s.waitFor((m) => m.event === "ready"));
    const first = await record(b2, "Synthetic before move");
    await poll(A);
    const seen = changes(s).find((e) => e.recordId === first.id);
    assert.ok(seen, "delivered while the board was in W1");
    await s.close();
    const missedB2 = await record(b2, "Synthetic missed, moved board");
    const missedB1 = await record(b1, "Synthetic missed, staying board");
    const board = (await admin.request("GET", `/api/v1/boards/${b2.id}`)).body.board;
    assert.equal((await admin.request("POST", `/api/v1/boards/${b2.id}/move`, { workspaceId: w2.id, expectedVersion: board.version })).status, 200);
    // Reconnect with the last event ID: the replay holds W1-stamped entries of the board that is now in W2.
    const again = await listen(A, ben, `?lastEventId=${seen.id}`);
    assert.ok(await again.waitFor((m) => m.event === "ready"));
    const got = changes(again);
    assert.ok(got.some((e) => e.recordId === missedB1.id), "replay of the board Ben still sees is unchanged");
    assert.ok(!got.some((e) => e.recordId === missedB2.id), "replayed entries of the moved board are not sent");
    assert.ok(!got.some((e) => e.boardId === b2.id), "no ID of the moved board at all");
    // In-pipeline: a change saved just before the move, read in the same batch as the move, is judged by where the board is now.
    const anaStream = await listen(A, ana); assert.ok(await anaStream.waitFor((m) => m.event === "ready"));
    const v = (await admin.request("GET", `/api/v1/boards/${b2.id}`)).body.board.version;
    await admin.request("POST", `/api/v1/boards/${b2.id}/move`, { workspaceId: w1.id, expectedVersion: v });
    await poll(A);
    const preMove = await record(b2, "Synthetic just before the second move");
    const v2 = (await admin.request("GET", `/api/v1/boards/${b2.id}`)).body.board.version;
    assert.equal((await admin.request("POST", `/api/v1/boards/${b2.id}/move`, { workspaceId: w2.id, expectedVersion: v2 })).status, 200);
    await poll(A); // the record entry (stamped W1) and board.moved arrive in ONE batch
    assert.ok(!changes(again).some((e) => e.recordId === preMove.id), "Ben (W1 only): not sent");
    assert.ok(changes(anaStream).some((e) => e.recordId === preMove.id), "Ana (W1 and W2): still sent");
    await again.close(); await anaStream.close();
  });

  test("EVENTS WITHOUT A WORKSPACE go only to people who see every workspace", async () => {
    const bens = await listen(A, ben), admins = await listen(A, admin);
    assert.ok(await bens.waitFor((m) => m.event === "ready")); assert.ok(await admins.waitFor((m) => m.event === "ready"));
    const id = new ObjectId(), now = new Date();
    const inW1 = new ObjectId(), inW2 = new ObjectId();
    await A.db.collection("activities").insertMany([
      { _id: id, action: "synthetic.global", workspaceId: null, boardId: null, createdAt: now, loggedAt: now },
      { _id: inW1, action: "record.updated", workspaceId: null, boardId: new ObjectId(b1.id), createdAt: now, loggedAt: now }, // b1 is in W1
      { _id: inW2, action: "record.updated", workspaceId: null, boardId: new ObjectId(b2.id), createdAt: now, loggedAt: now } // b2 is now in W2
    ]);
    await poll(A);
    for (const x of [id, inW1, inW2]) assert.ok(changes(admins).some((e) => e.id === x.toHexString()), "SYSTEM_ADMIN: sent");
    assert.ok(!changes(bens).some((e) => e.id === id.toHexString()), "a member: no workspace, no board → not sent");
    assert.ok(changes(bens).some((e) => e.id === inW1.toHexString()), "no workspace, names a board Ben can read → sent (judged by the board)");
    assert.ok(!changes(bens).some((e) => e.id === inW2.toHexString()), "no workspace, names a board Ben can't read → not sent");
    await bens.close(); await admins.close();
  });

  test("ACCOUNT SUSPENDED / SESSIONS ENDED on another instance end the stream within about a second (measured), not at the 30 s check", async () => {
    const measured = {};
    for (const kind of ["suspend", "end-sessions"]) {
      const c = clientOf(A); const person = issuer.person(`Synthetic Leaver ${kind}`);
      await c.signIn(person);
      const s = await listen(B, c); assert.ok(await s.waitFor((m) => m.event === "ready"));
      await sleep(1100); // the account feed has started and read once
      const user = await A.db.collection("users").findOne({ entraObjectId: person.oid });
      // What Employee Management does in its transaction on instance A (status / sessions + the audit entry); B is never told directly.
      if (kind === "suspend") await A.db.collection("users").updateOne({ _id: user._id }, { $set: { status: "suspended" } });
      else await A.db.collection("sessions").deleteMany({ userId: user._id });
      await A.dataLayer.repos.accountAudit.append({ action: kind === "suspend" ? "employee.access.suspended" : "employee.sessions.ended", targetUserId: user._id, actorUserId: null, changes: [] });
      const t0 = Date.now();
      assert.equal(await waitEnded(s, 5000), true, `${kind}: the stream ended`);
      measured[kind] = Date.now() - t0;
      assert.ok(s.messages.some((m) => m.event === "session-ended"), `${kind}: session-ended`);
      assert.ok(measured[kind] < 2500, `${kind}: ended after ${measured[kind]} ms`);
    }
    console.log(`[live-auth-fix] account revocation on another instance → stream ended after: ${JSON.stringify(measured)} ms (audit poll 1000 ms)`);
  });

  test("COST: one board read per batch for all connections, no access re-read for ordinary batches, one per connection for access batches", async () => {
    const repos = A.dataLayer.repos;
    const counts = { boards: 0, memberships: 0 };
    const wrap = (obj, name, key) => { const orig = obj[name]; obj[name] = function (...a) { counts[key] += 1; return orig.apply(this, a); }; return () => { obj[name] = orig; }; };
    const streams = [];
    for (let i = 0; i < 3; i += 1) { streams.push(await listen(A, ben)); streams.push(await listen(A, ana)); }
    streams.push(await listen(A, admin)); // SYSTEM_ADMIN: sees everything, never needs a board read
    for (const s of streams) assert.ok(await s.waitFor((m) => m.event === "ready"));
    await poll(A); // settle
    const restore = [wrap(repos.boards, "findManyByIds", "boards"), wrap(repos.memberships, "listForUser", "memberships")];
    try {
      // A board nobody has asked about yet, so the batch needs a read.
      const fresh = (await admin.request("POST", `/api/v1/workspaces/${w1.id}/boards`, { name: "Synthetic Cost", columns: COLUMNS })).body.board;
      await poll(A);
      counts.boards = 0; counts.memberships = 0;
      const ids = [];
      for (let i = 0; i < 20; i += 1) ids.push((await record(i % 2 ? fresh : b1, `Synthetic cost ${i}`)).id);
      await poll(A);
      const ordinary = { ...counts };
      for (const s of streams) { const got = new Set(changes(s).map((e) => e.recordId)); assert.ok(ids.every((id) => got.has(id)), "all 20 delivered to every authorized connection"); }
      assert.ok(ordinary.boards <= 1, `board reads for 20 events × 7 connections: ${ordinary.boards}`);
      assert.equal(ordinary.memberships, 0, "no membership read for an ordinary batch");
      const extra = clientOf(A); await extra.signIn(issuer.person("Synthetic Cost Extra"));
      await admin.request("POST", `/api/v1/workspaces/${w2.id}/members`, { userId: (await extra.request("GET", "/api/v1/me")).body.user.id, role: "VIEWER" });
      counts.boards = 0; counts.memberships = 0; // only what the delivery itself reads
      await poll(A);
      // Two per member connection: Access.visibleRoles, plus the person's own membership IDs (clock-free grace); none for SYSTEM_ADMIN.
      assert.equal(counts.memberships, 12, "an access batch: two membership reads per member connection (none for SYSTEM_ADMIN)");
      console.log(`[live-auth-fix] cost: ordinary batch of 20 events × 7 connections → ${ordinary.boards} board read(s), ${ordinary.memberships} membership reads; access batch → ${counts.memberships} membership reads`);
    } finally { restore.forEach((r) => r()); await Promise.all(streams.map((s) => s.close())); }
  });

  test("FAIL CLOSED: a failed board read ends the stream (the browser reconnects and is authorized again)", async () => {
    const s = await listen(A, ben); assert.ok(await s.waitFor((m) => m.event === "ready"));
    const fresh = (await admin.request("POST", `/api/v1/workspaces/${w1.id}/boards`, { name: "Synthetic Fail", columns: COLUMNS })).body.board;
    const boards = A.dataLayer.repos.boards, orig = boards.findManyByIds;
    boards.findManyByIds = async () => { throw Object.assign(new Error("synthetic"), { name: "MongoNetworkError" }); };
    try {
      await record(fresh, "Synthetic fail");
      await poll(A);
      assert.equal(await waitEnded(s, 2000), true);
      assert.ok(!changes(s).some((e) => e.boardId === fresh.id), "nothing sent for the board that couldn't be checked");
      assert.ok(A.logger.errors.some((l) => /board access read failed.*MongoNetworkError/.test(l)));
    } finally { boards.findManyByIds = orig; }
  });
});

describe("live-auth-fix: residual window at the production poll rate (1 s), measured", () => {
  let app, issuer, admin, ben, ws, board, benId;
  const LIVE = { pollMs: 1000, overlapMs: 5000, timings: { session: 30000, access: 15000, heartbeat: 20000 } };
  before(async () => {
    issuer = await createTokenIssuer();
    app = await startEntraApp({ issuer, live: LIVE });
    admin = new SessionClient(app.url, app.entra.appOrigin); ben = new SessionClient(app.url, app.entra.appOrigin);
    await admin.signIn(issuer.person("Synthetic Window Admin", { admin: true }));
    await ben.signIn(issuer.person("Synthetic Window Ben"));
    benId = (await ben.request("GET", "/api/v1/me")).body.user.id;
    ws = (await admin.request("POST", "/api/v1/workspaces", { name: "Synthetic Window WS" })).body.workspace;
    await admin.request("POST", `/api/v1/workspaces/${ws.id}/members`, { userId: benId, role: "MEMBER" });
    board = (await admin.request("POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Synthetic Window", columns: COLUMNS })).body.board;
  });
  after(async () => { app.app?.locals?.realtime?.closeAll(); await app.close(); });

  test("continuous writes around a membership removal: no event saved after the removal is delivered", async () => {
    const s = await openStream(`${app.url}/api/v1/events`, { headers: { Cookie: cookieOf(ben) } });
    assert.ok(await s.waitFor((m) => m.event === "ready"));
    const writes = []; let removedAt = null, stop = false;
    const writer = (async () => { while (!stop) { const r = (await admin.request("POST", `/api/v1/boards/${board.id}/records`, { values: { serial: "Synthetic tick" } })).body.record; writes.push({ id: r.id, at: Date.now() }); await sleep(40); } })();
    await sleep(1500);
    const memberId = (await admin.request("GET", `/api/v1/workspaces/${ws.id}/members`)).body.items.find((m) => m.userId === benId).id;
    await admin.request("DELETE", `/api/v1/workspaces/${ws.id}/members/${memberId}`);
    removedAt = Date.now();
    await sleep(2500); stop = true; await writer;
    await sleep(1200);
    const got = new Set(changes(s).map((e) => e.recordId));
    const after = writes.filter((w) => w.at > removedAt);
    const leaked = after.filter((w) => got.has(w.id));
    const notice = s.messages.find((m) => m.event === "change" && m.data.action === "member.removed");
    console.log(`[live-auth-fix] 1 s poll: ${writes.length} writes, ${after.length} after the removal, leaked after removal: ${leaked.length}; delivered before: ${writes.filter((w) => w.at <= removedAt && got.has(w.id)).length}`);
    assert.ok(notice, "the removal notice is delivered");
    assert.ok(after.length >= 10, "the writer kept going after the removal");
    assert.equal(leaked.length, 0, "no event saved after the removal reached the removed person");
    await s.close();
  });
});

// Owner decision on 3fe0eb4 (no clock fallback): revocations are noticed through the ACCESS EPOCHS (realtime/access-epoch.js),
// incremented inside the revocation's own write, never through timestamps. Writers with skewed clocks (± minutes) and an entry that
// commits late (its timestamp far older than the poll position) are simulated by rewriting the stored timestamps of the entries the
// change wrote, before the stream reads them. Instance B holds the stream; the change is made through instance A.
describe("live-auth-fix: clock-free revocation (skewed writer clocks, late commits, any volume)", () => {
  let A, B, issuer, admin, ben, carl, ws, board, benId, carlId;
  const clientOf = (app) => new SessionClient(app.url, app.entra.appOrigin);
  const listen = (app, c) => openStream(`${app.url}/api/v1/events`, { headers: { Cookie: cookieOf(c) } });
  const poll = async (app) => { await app.app.locals.realtime.poll(); await sleep(60); };
  const record = async (serial) => (await admin.request("POST", `/api/v1/boards/${board.id}/records`, { values: { serial } })).body.record;
  const memberId = async (userId) => (await admin.request("GET", `/api/v1/workspaces/${ws.id}/members`)).body.items.find((m) => m.userId === userId)?.id;
  const shiftLast = async (app, collection, filter, ms) => { const [doc] = await app.db.collection(collection).find(filter, { sort: { _id: -1 }, limit: 1 }).toArray(); const set = {}; for (const k of ["loggedAt", "createdAt", "at"]) if (doc[k] instanceof Date) set[k] = new Date(doc[k].getTime() + ms); await app.db.collection(collection).updateOne({ _id: doc._id }, { $set: set }); };
  const addMember = (userId) => admin.request("POST", `/api/v1/workspaces/${ws.id}/members`, { userId, role: "MEMBER" });

  before(async () => {
    issuer = await createTokenIssuer();
    A = await startEntraApp({ issuer, live: MANUAL });
    B = await startEntraApp({ issuer, live: MANUAL, fake: A.fake });
    admin = clientOf(A); ben = clientOf(A); carl = clientOf(A);
    await admin.signIn(issuer.person("Synthetic Skew Admin", { admin: true }));
    await ben.signIn(issuer.person("Synthetic Skew Ben")); await carl.signIn(issuer.person("Synthetic Skew Carl"));
    benId = (await ben.request("GET", "/api/v1/me")).body.user.id; carlId = (await carl.request("GET", "/api/v1/me")).body.user.id;
    ws = (await admin.request("POST", "/api/v1/workspaces", { name: "Synthetic Skew WS" })).body.workspace;
    board = (await admin.request("POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Synthetic Skew", columns: COLUMNS })).body.board;
  });
  after(async () => { for (const x of [A, B]) { x?.app?.locals?.realtime?.closeAll(); await x?.close(); } });

  for (const [label, shift] of [["writer clock 5 min BEHIND (or a commit 5 min late)", -5 * 60000], ["writer clock 5 min AHEAD", 5 * 60000], ["a commit 10 min late", -10 * 60000]]) {
    test(`membership removal, ${label}: nothing after the removal reaches the removed person`, async () => {
      await addMember(benId);
      const s = await listen(B, ben); assert.ok(await s.waitFor((m) => m.event === "ready"));
      const before = await record("Synthetic skew before"); await poll(B);
      assert.ok(changes(s).some((e) => e.recordId === before.id), "authorized delivery unchanged");
      await admin.request("DELETE", `/api/v1/workspaces/${ws.id}/members/${await memberId(benId)}`);
      await shiftLast(A, "activities", { action: "member.removed" }, shift); // the removal entry's timestamps as the skewed writer wrote them
      const afterRemoval = await record("Synthetic skew after"); // a correct-clock writer, after the removal committed
      await poll(B); await poll(B);
      assert.ok(!changes(s).some((e) => e.recordId === afterRemoval.id), `${label}: not delivered`);
      assert.equal(s.ended, false);
      await s.close();
    });
  }

  test("someone ELSE's removal later, stamped 5 min in the past, is not sent to a person who just lost the workspace (clock-free grace)", async () => {
    await addMember(benId); await addMember(carlId);
    const s = await listen(B, ben); assert.ok(await s.waitFor((m) => m.event === "ready"));
    await admin.request("DELETE", `/api/v1/workspaces/${ws.id}/members/${await memberId(benId)}`);
    await poll(B);
    assert.ok(changes(s).some((e) => e.action === "member.removed"), "Ben's own removal notice is delivered");
    const count = changes(s).filter((e) => e.action === "member.removed").length;
    await admin.request("DELETE", `/api/v1/workspaces/${ws.id}/members/${await memberId(carlId)}`);
    await shiftLast(A, "activities", { action: "member.removed" }, -5 * 60000);
    await poll(B);
    assert.equal(changes(s).filter((e) => e.action === "member.removed").length, count, "Carl's removal is not sent to Ben");
    await s.close();
  });

  for (const [label, shift] of [["audit entry stamped 5 min behind", -5 * 60000], ["audit entry stamped 5 min ahead", 5 * 60000], ["after 2,500 other account changes", 0]]) {
    test(`account suspended on another instance, ${label}: the stream on B ends without waiting for the 30 s check`, async () => {
      const c = clientOf(A); const person = issuer.person(`Synthetic Skew Leaver ${shift} ${label.length}`);
      await c.signIn(person);
      const s = await listen(B, c); assert.ok(await s.waitFor((m) => m.event === "ready"));
      await sleep(1100);
      if (!shift) for (let i = 0; i < 2500; i += 1) await A.dataLayer.repos.accountAudit.append({ action: "account.role_changed", targetUserId: new ObjectId(), changes: [] });
      const user = await A.db.collection("users").findOne({ entraObjectId: person.oid });
      await A.db.collection("users").updateOne({ _id: user._id }, { $set: { status: "suspended" } });
      await A.dataLayer.repos.accountAudit.append({ action: "employee.access.suspended", targetUserId: user._id, changes: [], at: new Date(Date.now() + shift) });
      const t0 = Date.now();
      assert.equal(await waitEnded(s, 5000), true, `${label}: ended`);
      assert.ok(s.messages.some((m) => m.event === "session-ended"));
      console.log(`[live-auth-fix] epoch: suspend (${label}) → stream on B ended after ${Date.now() - t0} ms`);
    });
  }

  test("an event batch is never delivered on the old account state: suspend, then a change, read in one batch → the stream ends first", async () => {
    await addMember(benId);
    const c = ben;
    const s = await listen(B, c); assert.ok(await s.waitFor((m) => m.event === "ready"));
    const user = await A.db.collection("users").findOne({ _id: new ObjectId(benId) });
    await A.db.collection("users").updateOne({ _id: user._id }, { $set: { status: "suspended" } });
    await A.dataLayer.repos.accountAudit.append({ action: "employee.access.suspended", targetUserId: user._id, changes: [], at: new Date(Date.now() - 10 * 60000) });
    const after = await record("Synthetic after suspend");
    await B.app.locals.realtime.poll(); // the epoch read for this batch happens before anything is judged
    await sleep(100);
    assert.ok(!changes(s).some((e) => e.recordId === after.id), "not delivered");
    assert.equal(s.ended, true, "ended by the session check the epoch change triggered");
    await A.db.collection("users").updateOne({ _id: user._id }, { $set: { status: "active" } });
  });
});

describe("live-auth-fix: access epochs (unit)", () => {
  const { FakeMongoClient } = require("./support/fake-mongo");
  const { AccountAuditRepository } = require("../src/repositories/mongo/account-audit-repository");
  const { ActivityRepository } = require("../src/repositories/mongo/activity-repository");
  const { readEpochs } = require("../src/realtime/access-epoch");
  const { EpochWatch } = require("../src/realtime/live-authz");
  test("revoking activities and account changes increment their epoch; sign-ins, creations, refusals and ordinary activity don't", async () => {
    const db = new FakeMongoClient().db("jarc_database");
    const acts = new ActivityRepository(db), audit = new AccountAuditRepository(db);
    assert.deepEqual(await readEpochs(db), { access: 0, account: 0 });
    for (const action of ["record.created", "member.added", "board.updated"]) await acts.append({ action, createdAt: new Date() });
    for (const action of ["account.signed_in", "account.created", "employee.access.rejected"]) await audit.append({ action, targetUserId: new ObjectId() });
    assert.deepEqual(await readEpochs(db), { access: 0, account: 0 });
    for (const action of ["member.removed", "member.role_changed", "workspace.deleted", "board.moved"]) await acts.append({ action, createdAt: new Date() });
    await acts.appendMany([{ action: "record.created", createdAt: new Date() }, { action: "member.removed", createdAt: new Date() }]);
    for (const action of ["account.blocked", "employee.access.suspended", "employee.sessions.ended", "account.role_changed"]) await audit.append({ action, targetUserId: new ObjectId() });
    assert.deepEqual(await readEpochs(db), { access: 5, account: 4 });
  });
  test("EpochWatch: one read per batch whatever the number of connections; increases reported once; an older read finishing late changes nothing", async () => {
    const db = new FakeMongoClient().db("jarc_database");
    const changesSeen = [];
    const w = new EpochWatch({ db, onChange: async (c) => { changesSeen.push(c); }, logger: { error() {} } });
    const batch = [];
    await Promise.all([w.forBatch(batch), w.forBatch(batch), w.forBatch(batch)]);
    assert.equal(w.reads, 1);
    await new ActivityRepository(db).append({ action: "member.removed", createdAt: new Date() });
    await w.read(); await w.read();
    assert.deepEqual(changesSeen, [{ access: true, account: false }]);
  });
});


// Session ends by itself or by sign-out (owner: the 30 s residual is not accepted). Production intervals (30 s session check).
describe("live-auth-fix: the stream ends when its session ends (expiry timer, sign-out signal)", () => {
  let A, B, issuer, admin, ws, board;
  const clientOf = (app) => new SessionClient(app.url, app.entra.appOrigin);
  const listen = (app, c) => openStream(`${app.url}/api/v1/events`, { headers: { Cookie: cookieOf(c) } });
  before(async () => {
    issuer = await createTokenIssuer();
    A = await startEntraApp({ issuer, live: MANUAL });
    B = await startEntraApp({ issuer, live: MANUAL, fake: A.fake });
    admin = clientOf(A); await admin.signIn(issuer.person("Synthetic End Admin", { admin: true }));
    ws = (await admin.request("POST", "/api/v1/workspaces", { name: "Synthetic End WS" })).body.workspace;
    board = (await admin.request("POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Synthetic End", columns: COLUMNS })).body.board;
  });
  after(async () => { for (const x of [A, B]) { x?.app?.locals?.realtime?.closeAll(); await x?.close(); } });
  const person = async (name) => { const c = clientOf(A); const p = issuer.person(name); await c.signIn(p); const user = await A.db.collection("users").findOne({ entraObjectId: p.oid }); await admin.request("POST", `/api/v1/workspaces/${ws.id}/members`, { userId: user._id.toHexString(), role: "MEMBER" }); return { c, user }; };

  for (const field of ["idleExpiresAt", "expiresAt"]) {
    test(`${field}: the stream ends AT the stored expiry (not up to 30 s later), with no query before it`, async () => {
      const { c, user } = await person(`Synthetic End ${field}`);
      const endsAt = new Date(Date.now() + 1200);
      await A.db.collection("sessions").updateOne({ userId: user._id }, { $set: { [field]: endsAt } });
      const s = await listen(B, c); assert.ok(await s.waitFor((m) => m.event === "ready"));
      assert.equal(await waitEnded(s, 4000), true, "ended");
      const lateBy = Date.now() - endsAt.getTime();
      assert.ok(s.messages.some((m) => m.event === "session-ended"));
      assert.ok(lateBy < 400, `ended ${lateBy} ms after the stored expiry`);
      console.log(`[live-auth-fix] ${field}: stream ended ${lateBy} ms after the stored expiry`);
    });
  }

  test("idle time extended by other requests meanwhile: the stream stays open and re-arms for the new moment", async () => {
    const { c, user } = await person("Synthetic End Extended");
    await A.db.collection("sessions").updateOne({ userId: user._id }, { $set: { idleExpiresAt: new Date(Date.now() + 800) } });
    const s = await listen(B, c); assert.ok(await s.waitFor((m) => m.event === "ready"));
    await A.db.collection("sessions").updateOne({ userId: user._id }, { $set: { idleExpiresAt: new Date(Date.now() + 60000) } });
    await sleep(1500);
    assert.equal(s.ended, false, "still open");
    await s.close();
  });

  test("sign-out in another tab, through another instance: the stream ends within about a second, and nothing after it is delivered", async () => {
    const { c } = await person("Synthetic End Sign-out");
    const s = await listen(B, c); assert.ok(await s.waitFor((m) => m.event === "ready"));
    await sleep(1100);
    const otherTab = new SessionClient(A.url, A.entra.appOrigin); otherTab.cookies = new Map(c.cookies); otherTab.csrf = c.csrf; // the same browser (cookie and CSRF token)
    assert.equal((await otherTab.request("POST", "/api/v1/auth/sign-out")).status, 200);
    const t0 = Date.now();
    const after = (await admin.request("POST", `/api/v1/boards/${board.id}/records`, { values: { serial: "Synthetic after sign-out" } })).body.record;
    await B.app.locals.realtime.poll(); // the batch reads the epochs first → the session check ends the stream before judging it
    assert.equal(await waitEnded(s, 3000), true, "ended");
    assert.ok(s.messages.some((m) => m.event === "session-ended"));
    assert.ok(!changes(s).some((e) => e.recordId === after.id), "not delivered");
    console.log(`[live-auth-fix] sign-out on another instance: stream ended after ${Date.now() - t0} ms`);
  });

  test("a sign-out does not end anyone else's stream", async () => {
    const { c: stay } = await person("Synthetic End Stays");
    const { c: leave } = await person("Synthetic End Leaves");
    const s = await listen(B, stay); assert.ok(await s.waitFor((m) => m.event === "ready"));
    await leave.request("POST", "/api/v1/auth/sign-out");
    await sleep(1500);
    assert.equal(s.ended, false);
    const rec = (await admin.request("POST", `/api/v1/boards/${board.id}/records`, { values: { serial: "Synthetic still delivered" } })).body.record;
    await B.app.locals.realtime.poll(); await sleep(60);
    assert.ok(changes(s).some((e) => e.recordId === rec.id));
    await s.close();
  });
});
