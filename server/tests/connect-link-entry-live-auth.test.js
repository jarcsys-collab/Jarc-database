// EM plan 56 §6 follow-up (after the Connect merge): Connect's link entries (relations/record-links.js linkEntry, written by the
// relation cleanup / link writes) may carry workspaceId: null. Under the live-auth fix such an entry is judged by the board it names,
// at its CURRENT workspace (routes/events.js attributed), never broadcast; with a members-only list (MO1) an entry without a
// workspace that names a board is withheld from everyone but system admins (unattributed) — both rules apply.
// The entry is built by the real linkEntry and stored as the cleanup stores it. Fake MongoDB, local test keys, synthetic people only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { openStream } = require("./support/sse-client");
const { linkEntry } = require("../src/relations/record-links");

const MANUAL = { pollMs: 3600000, overlapMs: 2000, timings: { session: 30000, access: 15000, heartbeat: 1000 } };
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }];
const cookieOf = (client) => [...client.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
const changes = (s) => s.messages.filter((m) => m.event === "change").map((m) => m.data);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const got = (s, entry) => changes(s).some((e) => e.id === entry._id.toHexString());

describe("EM 56 §6: Connect linkEntry with workspaceId null under the live-auth fix", () => {
  let A, issuer, admin, ben, cara, w1, w2, b1, actor;
  const clientOf = (app) => new SessionClient(app.url, app.entra.appOrigin);
  const listen = (app, c) => openStream(`${app.url}/api/v1/events`, { headers: { Cookie: cookieOf(c) } });
  const poll = async (app) => { await app.app.locals.realtime.poll(); await sleep(60); };
  // A cleanup entry exactly as RecordLinkService writes it when the board carries no workspace (board.workspaceId ?? null).
  const cleanupEntry = async (app, board) => {
    const now = new Date();
    const entry = linkEntry({ workspaceId: undefined, boardId: board.id, recordId: new ObjectId(), actor, changes: [{ field: "values.client", from: [new ObjectId().toHexString()], to: [] }], summary: "Linked record deleted", now });
    assert.equal(entry.workspaceId, null, "linkEntry writes workspaceId: null");
    assert.equal(entry.action, "record.updated");
    await app.db.collection("activities").insertOne(entry);
    return entry;
  };
  const streams = async (app, ...clients) => {
    const out = await Promise.all(clients.map((c) => listen(app, c)));
    for (const s of out) assert.ok(await s.waitFor((m) => m.event === "ready"));
    return out;
  };

  before(async () => {
    issuer = await createTokenIssuer();
    A = await startEntraApp({ issuer, live: MANUAL }); // role_based
    admin = clientOf(A); ben = clientOf(A); cara = clientOf(A);
    await admin.signIn(issuer.person("Synthetic Link Admin", { admin: true }));
    await ben.signIn(issuer.person("Synthetic Link Ben"));
    await cara.signIn(issuer.person("Synthetic Link Cara"));
    const benId = (await ben.request("GET", "/api/v1/me")).body.user.id;
    const caraId = (await cara.request("GET", "/api/v1/me")).body.user.id;
    actor = { userId: new ObjectId(), displayName: "Synthetic Cleanup" };
    w1 = (await admin.request("POST", "/api/v1/workspaces", { name: "Synthetic Link W1" })).body.workspace;
    w2 = (await admin.request("POST", "/api/v1/workspaces", { name: "Synthetic Link W2" })).body.workspace;
    await admin.request("POST", `/api/v1/workspaces/${w1.id}/members`, { userId: benId, role: "MEMBER" });
    await admin.request("POST", `/api/v1/workspaces/${w2.id}/members`, { userId: caraId, role: "MEMBER" });
    b1 = (await admin.request("POST", `/api/v1/workspaces/${w1.id}/boards`, { name: "Synthetic Linked Host", columns: COLUMNS })).body.board;
  });
  after(async () => { A?.app?.locals?.realtime?.closeAll(); await A?.close(); });

  test("judged by the named board's current workspace: its readers get it, others don't, a system admin does", async () => {
    const [bens, caras, admins] = await streams(A, ben, cara, admin);
    const entry = await cleanupEntry(A, b1);
    await poll(A);
    assert.ok(got(bens, entry), "Ben reads W1, where the board is: sent");
    assert.ok(!got(caras, entry), "Cara (W2 only): never sent — no broadcast of a workspace-less entry");
    assert.ok(got(admins, entry), "system admin: sent");
    for (const s of [bens, caras, admins]) await s.close();
  });

  test("after the board moves to W2, a new workspace-less entry follows the board, not the old workspace", async () => {
    const board = (await admin.request("GET", `/api/v1/boards/${b1.id}`)).body.board;
    assert.equal((await admin.request("POST", `/api/v1/boards/${b1.id}/move`, { workspaceId: w2.id, expectedVersion: board.version })).status, 200);
    try {
      const [bens, caras] = await streams(A, ben, cara);
      const entry = await cleanupEntry(A, b1);
      await poll(A);
      assert.ok(!got(bens, entry), "Ben no longer reads the board's workspace: not sent");
      assert.ok(got(caras, entry), "Cara reads W2, where the board is now: sent");
      for (const s of [bens, caras]) await s.close();
    } finally {
      const now = (await admin.request("GET", `/api/v1/boards/${b1.id}`)).body.board;
      await admin.request("POST", `/api/v1/boards/${b1.id}/move`, { workspaceId: w1.id, expectedVersion: now.version });
    }
  });

  test("a board that no longer exists: the workspace-less entry is withheld from members (fail closed)", async () => {
    const gone = { id: new ObjectId().toHexString() };
    const [bens, admins] = await streams(A, ben, admin);
    const entry = await cleanupEntry(A, gone);
    await poll(A);
    assert.ok(!got(bens, entry), "no board, no workspace: not sent to a member");
    assert.ok(got(admins, entry), "system admin: sent");
    for (const s of [bens, admins]) await s.close();
  });

  test("MO1 members-only list: a workspace-less entry naming a board is withheld from everyone but system admins (both rules)", async () => {
    const B = await startEntraApp({ issuer, live: MANUAL, fake: A.fake, accessPolicy: "development_shared", app: { membersOnly: { workspaceIds: [w1.id] } } });
    try {
      const benB = clientOf(B), adminB = clientOf(B);
      await benB.signIn(issuer.person("Synthetic Link Ben"));
      await adminB.signIn(issuer.person("Synthetic Link Admin", { admin: true }));
      const [bens, admins] = await streams(B, benB, adminB);
      const entry = await cleanupEntry(B, b1);
      await poll(B);
      assert.ok(!got(bens, entry), "Ben is a W1 member, but MO1 withholds an unattributed board entry");
      assert.ok(got(admins, entry), "system admin: sent");
      for (const s of [bens, admins]) await s.close();
    } finally { B.app.locals.realtime.closeAll(); await B.close(); }
  });
});
