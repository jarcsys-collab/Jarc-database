// Members-only workspaces in the API administrator views (review EM 54 I-1; started as the reviewer's probe). The real app with
// Entra sign-in on the fake MongoDB, synthetic names only, ACCESS_POLICY=development_shared:
//   nora  API administrator, NOT a member of the listed workspace (404 everywhere in the app)
//   wade  API administrator and WORKSPACE_ADMIN of the listed workspace; holds a key for it (issued before it was listed)
//   sys   JARC.Admin (System Admin) and API administrator
// GET /me/api-tokens, GET /me/api-tokens/activity and the revoke answer name the listed workspace, its ID and its boards' names and
// IDs only to a viewer who can see the workspace; anyone else gets "Restricted workspace" without an ID, and keeps oversight
// (the key, its owner and status, revoke). Unlisted workspaces are unchanged.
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

describe("members-only: API administrator views hide listed workspaces from non-members", () => {
  let issuer, fake, people, seed, app, restricted, rBoard, open, oBoard, secretKey, openKey;
  const clients = new Map();
  const browser = async (target, p) => { const k = `${target.url}|${p.name}`; if (!clients.has(k)) { const c = new SessionClient(target.url, target.entra.appOrigin); assert.equal((await c.signIn(p)).status, 201); clients.set(k, c); } return clients.get(k); };
  const as = async (p, m, u, b, target = app) => (await browser(target, p)).request(m, u, b);
  const grant = (a, ...ps) => { a.dataLayer.services.apiTokens.adminObjectIds = Object.freeze(ps.map((p) => p.oid.toLowerCase())); };
  const start = async (membersOnly) => { const a = await startEntraApp({ issuer, fake, accessPolicy: "development_shared", apiTokens: { key: KEY, issuePerHour: 1000, maxActive: 1000 }, app: membersOnly ? { membersOnly } : {} }); grant(a, people.nora, people.wade, people.sys); return a; };
  const leaks = (body) => { const text = JSON.stringify(body); return [SECRET_WS, SECRET_BOARD, restricted.id, rBoard.id].filter((s) => text.includes(s)); };

  before(async () => {
    issuer = await createTokenIssuer();
    fake = new FakeMongoClient();
    people = { nora: issuer.person("Nora Nonmember"), wade: issuer.person("Wade Wsadmin"), sys: issuer.person("Sys Admin", { admin: true }) };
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
    app = await start({ workspaceIds: [restricted.id], tokenIssuance: "off" });
  });

  after(async () => { await app?.close(); await seed?.close(); });

  test("the non-member gets 404 for the listed workspace in the app", async () => {
    assert.equal((await as(people.nora, "GET", `/api/v1/workspaces/${restricted.id}`)).status, 404);
    assert.deepEqual(leaks((await as(people.nora, "GET", "/api/v1/workspaces")).body), []);
  });

  test("API keys: a non-member administrator sees the key (owner, status) but 'Restricted workspace', with no name or ID", async () => {
    const res = await as(people.nora, "GET", "/api/v1/me/api-tokens");
    assert.equal(res.status, 200);
    assert.deepEqual(leaks(res.body), []);
    const key = res.body.items.find((t) => t.id === secretKey);
    assert.ok(key, "the key is still listed for oversight");
    assert.equal(key.status, "active");
    assert.equal(key.owner.name, "Wade Wsadmin");
    assert.deepEqual(key.workspace, { id: null, name: "Restricted workspace", restricted: true });
    assert.equal(key.workspaces.length, 1);
    assert.equal(key.workspaces[0].name, "Restricted workspace");
    assert.equal(key.workspaces[0].id, null);
    assert.equal(key.workspaces[0].boardCount, 1);
    assert.deepEqual(key.boards.map((b) => [b.id, b.name, b.workspaceId, b.restricted]), [[null, null, null, true]]);
    // Unlisted workspaces are unchanged.
    const other = res.body.items.find((t) => t.id === openKey);
    assert.equal(other.workspace.name, OPEN_WS);
    assert.equal(other.workspace.id, open.id);
    assert.equal(other.boards[0].name, OPEN_BOARD);
  });

  test("API keys: a member and the System Admin still see the names and IDs", async () => {
    for (const p of [people.wade, people.sys]) {
      const key = (await as(p, "GET", "/api/v1/me/api-tokens")).body.items.find((t) => t.id === secretKey);
      assert.equal(key.workspace.id, restricted.id, p.name);
      assert.equal(key.workspace.name, SECRET_WS, p.name);
      assert.equal(key.boards[0].name, SECRET_BOARD, p.name);
      assert.equal(key.boards[0].id, rBoard.id, p.name);
    }
  });

  test("API Activity: a non-member administrator sees 'Restricted workspace' and no hidden board ID", async () => {
    const res = await as(people.nora, "GET", "/api/v1/me/api-tokens/activity");
    assert.equal(res.status, 200);
    assert.deepEqual(leaks(res.body), []);
    const created = res.body.items.find((e) => e.action === "token.created" && e.token?.id === secretKey);
    assert.ok(created);
    assert.deepEqual(created.workspace, { id: null, name: "Restricted workspace", restricted: true });
    assert.deepEqual(created.token.boardIds, []);
    const openEntry = res.body.items.find((e) => e.action === "token.created" && e.token?.id === openKey);
    assert.equal(openEntry.workspace.name, OPEN_WS);
    assert.deepEqual(openEntry.token.boardIds, [oBoard.id]);
    const member = (await as(people.wade, "GET", "/api/v1/me/api-tokens/activity")).body.items.find((e) => e.action === "token.created" && e.token?.id === secretKey);
    assert.equal(member.workspace.name, SECRET_WS);
    assert.deepEqual(member.token.boardIds, [rBoard.id]);
  });

  test("revoke: a non-member administrator can still revoke the key; the answer and the audit stay restricted", async () => {
    const res = await as(people.nora, "POST", `/api/v1/me/api-tokens/${secretKey}/revoke`);
    assert.equal(res.status, 200);
    assert.equal(res.body.token.status, "revoked");
    assert.deepEqual(leaks(res.body), []);
    const act = await as(people.nora, "GET", "/api/v1/me/api-tokens/activity");
    const revoked = act.body.items.find((e) => e.action === "token.revoked" && e.token?.id === secretKey);
    assert.ok(revoked);
    assert.equal(revoked.actor.name, "Nora Nonmember");
    assert.deepEqual(leaks(act.body), []);
  });
});
