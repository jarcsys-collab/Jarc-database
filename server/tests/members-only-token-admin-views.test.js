// Members-only workspaces in the API administrator views (review EM 54 I-1; owner decision 2026-12-01, EM plan 53 §12.6). The
// real app with Entra sign-in on the fake MongoDB, synthetic names only, ACCESS_POLICY=development_shared:
//   nora  API administrator, NOT a member of the listed workspace (404 everywhere in the app)
//   wade  API administrator and WORKSPACE_ADMIN of the listed workspace; holds a key for it (issued before it was listed), a key
//         for the open workspace, and a MIXED key (boards in both)
//   sys   JARC.Admin (System Admin) and API administrator
//   sam   the designated Super Admin (JARC_SUPER_ADMIN_* identity; no JARC.Admin claim, not a member) and API administrator
// GET /me/api-tokens, GET /me/api-tokens/activity and revoke show the listed workspace, its ID and its boards only to a viewer
// who may see it (Access.hiddenWorkspaceIds). For anyone else they are LEFT OUT: no placeholder, not counted; a key entirely in
// hidden workspaces is not listed, its activity is not shown and revoking it answers 404 like an unknown key. Unlisted workspaces
// are unchanged.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FakeMongoClient } = require("./support/fake-mongo");

const KEY = crypto.randomBytes(32);
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }];
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
const SECRET_WS = "MOTA Secret Workspace", SECRET_BOARD = "MOTA Secret Board", OPEN_WS = "MOTA Open Workspace", OPEN_BOARD = "MOTA Open Board";

describe("members-only: API administrator views leave listed workspaces out for viewers who may not see them", () => {
  let issuer, fake, people, seed, app, restricted, rBoard, open, oBoard, secretKey, openKey, mixedKey, mixedSecret;
  const clients = new Map();
  const browser = async (target, p) => { const k = `${target.url}|${p.name}`; if (!clients.has(k)) { const c = new SessionClient(target.url, target.entra.appOrigin); assert.equal((await c.signIn(p)).status, 201); clients.set(k, c); } return clients.get(k); };
  const as = async (p, m, u, b, target = app) => (await browser(target, p)).request(m, u, b);
  const grant = (a, ...ps) => { a.dataLayer.services.apiTokens.adminObjectIds = Object.freeze(ps.map((p) => p.oid.toLowerCase())); };
  const start = async (membersOnly) => {
    const a = await startEntraApp({ issuer, fake, accessPolicy: "development_shared", apiTokens: { key: KEY, issuePerHour: 1000, maxActive: 1000 }, accounts: { mode: "off", superAdmin: { tenantId: issuer.config.tenantId, objectId: people.sam.oid } }, app: membersOnly ? { membersOnly } : {} });
    grant(a, people.nora, people.wade, people.sys, people.sam);
    return a;
  };
  const leaks = (body) => { const text = JSON.stringify(body); return [SECRET_WS, SECRET_BOARD, restricted.id, rBoard.id, "Restricted workspace", "restricted"].filter((s) => text.includes(s)); };

  before(async () => {
    issuer = await createTokenIssuer();
    fake = new FakeMongoClient();
    people = { nora: issuer.person("Nora Nonmember"), wade: issuer.person("Wade Wsadmin"), sys: issuer.person("Sys Admin", { admin: true }), sam: issuer.person("Sam Superadmin") };
    seed = await start(null);
    for (const p of Object.values(people)) await browser(seed, p);
    restricted = (await as(people.sys, "POST", "/api/v1/workspaces", { name: SECRET_WS }, seed)).body.workspace;
    rBoard = (await as(people.sys, "POST", `/api/v1/workspaces/${restricted.id}/boards`, { name: SECRET_BOARD, columns: COLUMNS }, seed)).body.board;
    open = (await as(people.sys, "POST", "/api/v1/workspaces", { name: OPEN_WS }, seed)).body.workspace;
    oBoard = (await as(people.sys, "POST", `/api/v1/workspaces/${open.id}/boards`, { name: OPEN_BOARD, columns: COLUMNS }, seed)).body.board;
    const wadeId = (await as(people.wade, "GET", "/api/v1/me", undefined, seed)).body.user.id;
    assert.equal((await as(people.sys, "POST", `/api/v1/workspaces/${restricted.id}/members`, { userId: wadeId, role: "WORKSPACE_ADMIN" }, seed)).status, 201);
    const made = await as(people.wade, "POST", "/api/v1/me/api-tokens", { name: "MOTA secret key", scopes: ["read"], expiresAt: inDays(30), boardIds: [rBoard.id] }, seed);
    assert.equal(made.status, 201); secretKey = made.body.token.id;
    const both = await as(people.wade, "POST", "/api/v1/me/api-tokens", { name: "MOTA open key", scopes: ["read"], expiresAt: inDays(30), boardIds: [oBoard.id] }, seed);
    assert.equal(both.status, 201); openKey = both.body.token.id;
    const mixed = await as(people.wade, "POST", "/api/v1/me/api-tokens", { name: "MOTA mixed key", scopes: ["read"], expiresAt: inDays(30), boardIds: [rBoard.id, oBoard.id] }, seed);
    assert.equal(mixed.status, 201); mixedKey = mixed.body.token.id;
    const mixed2 = await as(people.wade, "POST", "/api/v1/me/api-tokens", { name: "MOTA mixed key 2", scopes: ["read"], expiresAt: inDays(30), boardIds: [rBoard.id, oBoard.id] }, seed);
    assert.equal(mixed2.status, 201); mixedSecret = mixed2.body.secret;
    app = await start({ workspaceIds: [restricted.id], tokenIssuance: "off" });
  });

  after(async () => { await app?.close(); await seed?.close(); });

  test("the non-member gets 404 for the listed workspace in the app", async () => {
    assert.equal((await as(people.nora, "GET", `/api/v1/workspaces/${restricted.id}`)).status, 404);
    assert.deepEqual(leaks((await as(people.nora, "GET", "/api/v1/workspaces")).body), []);
  });

  test("API keys: a key entirely in the hidden workspace isn't listed; a mixed key shows only its visible workspace and board", async () => {
    const res = await as(people.nora, "GET", "/api/v1/me/api-tokens");
    assert.equal(res.status, 200);
    assert.deepEqual(leaks(res.body), []);
    assert.equal(res.body.items.find((t) => t.id === secretKey), undefined, "no placeholder row for the hidden key");
    assert.equal(res.body.items.length, 3, "the total excludes it");
    const mixed = res.body.items.find((t) => t.id === mixedKey);
    assert.deepEqual(mixed.workspace, { id: open.id, name: OPEN_WS });
    assert.deepEqual(mixed.workspaces.map((w) => [w.id, w.name, w.boardCount]), [[open.id, OPEN_WS, 1]]);
    assert.deepEqual(mixed.boards.map((b) => [b.id, b.name]), [[oBoard.id, OPEN_BOARD]]);
    const other = res.body.items.find((t) => t.id === openKey);
    assert.equal(other.workspace.name, OPEN_WS);
    assert.equal(other.boards[0].name, OPEN_BOARD);
  });

  test("API keys: a member, the System Admin and the designated Super Admin see every name and ID", async () => {
    for (const p of [people.wade, people.sys, people.sam]) {
      const items = (await as(p, "GET", "/api/v1/me/api-tokens")).body.items;
      assert.equal(items.length, 4, p.name);
      const key = items.find((t) => t.id === secretKey);
      assert.equal(key.workspace.id, restricted.id, p.name);
      assert.equal(key.workspace.name, SECRET_WS, p.name);
      assert.equal(key.boards[0].name, SECRET_BOARD, p.name);
      const mixed = items.find((t) => t.id === mixedKey);
      assert.deepEqual(mixed.workspaces.map((w) => w.id).sort(), [restricted.id, open.id].sort(), p.name);
    }
    // The designated Super Admin sees names only: no records (the app still answers 404).
    assert.equal((await as(people.sam, "GET", `/api/v1/workspaces/${restricted.id}`)).status, 404);
    assert.equal((await as(people.sam, "GET", `/api/v1/boards/${rBoard.id}/records`)).status, 404);
  });

  test("API Activity: entries of the hidden key are left out; the mixed key's entry shows only the visible workspace", async () => {
    const res = await as(people.nora, "GET", "/api/v1/me/api-tokens/activity");
    assert.equal(res.status, 200);
    assert.deepEqual(leaks(res.body), []);
    assert.equal(res.body.items.find((e) => e.token?.id === secretKey), undefined);
    const mixed = res.body.items.find((e) => e.action === "token.created" && e.token?.id === mixedKey);
    assert.deepEqual(mixed.workspace, { id: open.id, name: OPEN_WS });
    assert.deepEqual(mixed.workspaces, [{ id: open.id, name: OPEN_WS }]);
    assert.deepEqual(mixed.token.boardIds, [oBoard.id]);
    const member = (await as(people.wade, "GET", "/api/v1/me/api-tokens/activity")).body.items.find((e) => e.action === "token.created" && e.token?.id === secretKey);
    assert.equal(member.workspace.name, SECRET_WS);
    assert.deepEqual(member.token.boardIds, [rBoard.id]);
  });

  test("token API /me: the listed workspace appears only while the key may reach it; outside its scope it and its boards are left out", async () => {
    const me = async () => { const r = await fetch(`${app.url}/api/v1/external/me`, { headers: { Authorization: `Bearer ${mixedSecret}` } }); return { status: r.status, body: await r.json() }; };
    const inScope = await me();
    assert.equal(inScope.status, 200);
    assert.deepEqual(inScope.body.token.workspaceIds.sort(), [restricted.id, open.id].sort(), "a member's key: authorized, so listed");
    const { ObjectId } = require("mongodb");
    const wadeId = (await as(people.wade, "GET", "/api/v1/me")).body.user.id;
    const row = await app.db.collection("workspaceMembers").findOne({ workspaceId: new ObjectId(restricted.id), userId: new ObjectId(wadeId) });
    await app.db.collection("workspaceMembers").deleteOne({ _id: row._id });
    try {
      const out = await me();
      assert.equal(out.status, 200);
      assert.deepEqual(out.body.token.workspaceIds, [open.id]);
      assert.equal(out.body.token.workspaceId, open.id);
      assert.deepEqual(out.body.token.boardIds, [oBoard.id]);
      assert.deepEqual(leaks(out.body), []);
      const ws = await fetch(`${app.url}/api/v1/external/workspaces`, { headers: { Authorization: `Bearer ${mixedSecret}` } });
      assert.deepEqual(leaks(await ws.json()), []);
    } finally { await app.db.collection("workspaceMembers").insertOne(row); }
  });

  test("revoke: the hidden key answers 404 like an unknown key and stays active; the mixed key can be revoked without naming the hidden side", async () => {
    const res = await as(people.nora, "POST", `/api/v1/me/api-tokens/${secretKey}/revoke`);
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, (await as(people.nora, "POST", `/api/v1/me/api-tokens/${"0".repeat(24)}/revoke`)).body, "same answer as an unknown key");
    assert.equal((await as(people.wade, "GET", "/api/v1/me/api-tokens")).body.items.find((t) => t.id === secretKey).status, "active");
    const mixed = await as(people.nora, "POST", `/api/v1/me/api-tokens/${mixedKey}/revoke`);
    assert.equal(mixed.status, 200);
    assert.equal(mixed.body.token.status, "revoked");
    assert.deepEqual(leaks(mixed.body), []);
    const act = await as(people.nora, "GET", "/api/v1/me/api-tokens/activity");
    assert.ok(act.body.items.find((e) => e.action === "token.revoked" && e.token?.id === mixedKey));
    assert.deepEqual(leaks(act.body), []);
    // The System Admin can still revoke the hidden key (oversight stays with authorized administrators).
    assert.equal((await as(people.sys, "POST", `/api/v1/me/api-tokens/${secretKey}/revoke`)).status, 200);
  });

  // Owner MO1 fix 4: a restricted viewer never gets "no_access" (the key may still read a hidden workspace) and never "active"
  // through a hidden workspace alone: "access_unknown", the same whether or not hidden access exists.
  test("key status: 'access_unknown' for a restricted viewer when no visible access works; unrestricted viewers get the truth", async () => {
    const users = app.db.collection("users"), wade = await users.findOne({ displayName: "Wade Wsadmin" });
    await users.updateOne({ _id: wade._id }, { $set: { status: "suspended" } });
    try {
      const statusOf = async (p) => (await as(p, "GET", "/api/v1/me/api-tokens")).body.items.find((t) => t.id === openKey)?.status;
      assert.equal(await statusOf(people.nora), "access_unknown");
      assert.equal(await statusOf(people.sys), "no_access");
    } finally { await users.updateOne({ _id: wade._id }, { $set: { status: "active" } }); }
  });
});
