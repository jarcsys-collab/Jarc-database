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
      assert.equal(counts.memberships, 6, "an access batch: one membership read per member connection (none for SYSTEM_ADMIN)");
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

// V-1 / V-2 (review of f70c00b): the account change feed pages through every entry (no loss above 500 per window) and its
// cursor doesn't depend on this instance's clock. Unit level: the real AccountAuditRepository on the fake database.
describe("live-auth-fix: AccountWatch reads every account change (V-1) and tolerates this instance's clock skew (V-2)", () => {
  const { FakeMongoClient } = require("./support/fake-mongo");
  const { AccountAuditRepository } = require("../src/repositories/mongo/account-audit-repository");
  const { AccountWatch } = require("../src/realtime/live-authz");
  const fresh = () => new AccountAuditRepository(new FakeMongoClient().db("jarc_database"));
  const bulk = async (repo, n, at) => { const users = []; for (let i = 0; i < n; i += 1) { const u = new ObjectId(); users.push(u.toHexString()); await repo.append({ action: "employee.access.suspended", targetUserId: u, changes: [], at }); } return users; };
  const watcher = (repo, opts = {}) => { const got = []; const w = new AccountWatch({ audit: repo, onUsers: async (ids) => { got.push(...ids); }, logger: { error() {} }, ...opts }); w.cursor = Date.now() - 60000; return { w, got }; };

  test("V-1: 1,300 changes with the SAME timestamp, 500 per page, 1 page per tick → all 1,300 people re-checked over 3 ticks, each once", async () => {
    const repo = fresh(); const at = new Date();
    const users = await bulk(repo, 1300, at);
    const { w, got } = watcher(repo, { pageSize: 500, maxPages: 1 });
    await w.poll(); assert.equal(got.length, 500); assert.ok(w.resume, "the backlog continues on the next tick");
    await w.poll(); await w.poll();
    assert.equal(w.resume, null, "complete");
    assert.equal(got.length, 1300); assert.equal(new Set(got).size, 1300);
    assert.ok(users.every((u) => got.includes(u)), "no change skipped (the last revocation included)");
    await w.poll(); assert.equal(got.length, 1300, "nothing is re-checked twice");
  });

  test("V-1: default bounds (500 × 4 per tick): 2,600 changes within 10 s → all re-checked; a change during the backlog too", async () => {
    const repo = fresh();
    const users = await bulk(repo, 2600, new Date());
    const { w, got } = watcher(repo);
    await w.poll(); assert.equal(got.length, 2000);
    const late = await bulk(repo, 1, new Date());
    await w.poll(); await w.poll();
    assert.ok([...users, ...late].every((u) => got.includes(u)));
    assert.equal(got.length, 2601);
  });

  // Not covered (documented in doc 56, V-2): this instance ahead AND another writer far ahead at the same time, or a writer behind
  // the others by more than the 10 s overlap; those fall back to the 30 s session check.
  test("V-2: this instance's clock 5 minutes ahead or behind still sees new changes; with a correct clock, a writer 1 h ahead can't push the cursor past later entries", async () => {
    for (const skew of [5 * 60000, -5 * 60000, 0]) {
      const repo = fresh();
      const got = []; const w = new AccountWatch({ audit: repo, onUsers: async (ids) => { got.push(...ids); }, logger: { error() {} }, now: () => Date.now() + skew });
      w.retain(); clearInterval(w.timer); // start as in production (initial look-back), poll by hand
      await w.poll();
      const [a] = await bulk(repo, 1, new Date()); // written with the writer's (true) clock
      await w.poll();
      assert.ok(got.includes(a), `skew ${skew}: seen`);
      if (skew > 0) continue; // the combination case (see above)
      const [ahead] = await bulk(repo, 1, new Date(Date.now() + 3600000));
      await w.poll();
      const [b] = await bulk(repo, 1, new Date());
      await w.poll();
      assert.ok(got.includes(ahead) && got.includes(b), `skew ${skew}: an entry after a far-ahead writer is still seen`);
    }
  });
});
