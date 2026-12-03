// Members-only metadata privacy (MO1) on the self-service and administrator key-management paths (03-OFFBOARDING-DESIGN.md §9):
// with JARC_MEMBERS_ONLY_WORKSPACE_IDS listing a workspace, neither an API administrator without a real membership ("All keys")
// nor an ordinary key owner without one ("My keys") sees, through list, details (list items, revoke answers), options, activity
// or revoke, any name, ID, placeholder or count of the listed workspace or its boards; read-write and mixed keys included. The
// real app with Entra sign-in on the fake MongoDB, synthetic names only; the "May create API keys" permission is a stub.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FakeMongoClient } = require("./support/fake-mongo");

const KEY = crypto.randomBytes(32);
const WRITE_ON = Object.freeze({ enabled: true, ratePerMinute: 30, maxBodyBytes: 32768 });
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }];
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
const SECRET_WS = "APWP Hidden Workspace", SECRET_BOARD = "APWP Hidden Board", OPEN_WS = "APWP Open Workspace", OPEN_BOARD = "APWP Open Board";

describe("members-only metadata privacy on key management (self-service and administrator paths)", () => {
  let issuer, fake, people, seed, app, restricted, rBoard, open, oBoard, keys = {};
  const clients = new Map();
  const granted = new Set();
  const accountPermissions = { mayCreateApiKeys: (user) => granted.has(String(user?.entraObjectId || "").toLowerCase()) };
  const browser = async (target, p) => { const k = `${target.url}|${p.name}`; if (!clients.has(k)) { const c = new SessionClient(target.url, target.entra.appOrigin); assert.equal((await c.signIn(p)).status, 201); clients.set(k, c); } return clients.get(k); };
  const as = async (p, m, u, b, target = app) => (await browser(target, p)).request(m, u, b);
  const start = async (membersOnly) => {
    const a = await startEntraApp({ issuer, fake, accessPolicy: "development_shared", apiTokens: { key: KEY, issuePerHour: 1000, maxActive: 1000, write: WRITE_ON, accountPermissions }, app: membersOnly ? { membersOnly } : {} });
    a.dataLayer.services.apiTokens.adminObjectIds = Object.freeze([people.nora.oid.toLowerCase(), people.wade.oid.toLowerCase()]);
    return a;
  };
  // Every way the listed workspace could show up in a serialized answer: names, IDs, the board's ID and name.
  const leaks = (body) => { const text = JSON.stringify(body); return [SECRET_WS, SECRET_BOARD, restricted.id, rBoard.id].filter((s) => text.includes(s)); };
  const issue = (p, boardIds, name, scopes) => as(p, "POST", "/api/v1/me/api-tokens", { name, scopes, expiresAt: inDays(30), boardIds }, seed);

  before(async () => {
    issuer = await createTokenIssuer();
    fake = new FakeMongoClient();
    people = { nora: issuer.person("Nora Keyadmin Nonmember"), wade: issuer.person("Wade Keyadmin Member"), olive: issuer.person("Olive Owner"), sys: issuer.person("Sys Admin", { admin: true }) };
    granted.add(people.olive.oid.toLowerCase());
    seed = await start(null);
    for (const p of Object.values(people)) await browser(seed, p);
    restricted = (await as(people.sys, "POST", "/api/v1/workspaces", { name: SECRET_WS }, seed)).body.workspace;
    rBoard = (await as(people.sys, "POST", `/api/v1/workspaces/${restricted.id}/boards`, { name: SECRET_BOARD, columns: COLUMNS }, seed)).body.board;
    open = (await as(people.sys, "POST", "/api/v1/workspaces", { name: OPEN_WS }, seed)).body.workspace;
    oBoard = (await as(people.sys, "POST", `/api/v1/workspaces/${open.id}/boards`, { name: OPEN_BOARD, columns: COLUMNS }, seed)).body.board;
    const wadeId = (await as(people.wade, "GET", "/api/v1/me", undefined, seed)).body.user.id;
    assert.equal((await as(people.sys, "POST", `/api/v1/workspaces/${restricted.id}/members`, { userId: wadeId, role: "WORKSPACE_ADMIN" }, seed)).status, 201);
    // Keys issued before the workspace was listed (open access then): Olive (ordinary, granted) and Wade (a member), read-write.
    const made = async (p, boardIds, name, scopes = ["read", "records.write"]) => { const r = await issue(p, boardIds, name, scopes); assert.equal(r.status, 201, r.text); return r.body.token.id; };
    keys.oliveHidden = await made(people.olive, [rBoard.id], "Olive hidden key");
    keys.oliveMixed = await made(people.olive, [rBoard.id, oBoard.id], "Olive mixed key");
    keys.oliveOpen = await made(people.olive, [oBoard.id], "Olive open key", ["read"]);
    keys.wadeHidden = await made(people.wade, [rBoard.id], "Wade hidden key");
    keys.wadeMixed = await made(people.wade, [rBoard.id, oBoard.id], "Wade mixed key");
    app = await start({ workspaceIds: [restricted.id], tokenIssuance: "workspace_admins" });
  });
  after(async () => { await app?.close(); await seed?.close(); });

  test("All keys (an API administrator without a membership): no hidden key, no hidden workspace or board, no hidden counts", async () => {
    const res = await as(people.nora, "GET", "/api/v1/me/api-tokens");
    assert.equal(res.status, 200);
    assert.deepEqual(leaks(res.body), []);
    assert.equal(res.body.isKeyAdmin, true);
    const ids = res.body.items.map((t) => t.id).sort();
    assert.deepEqual(ids, [keys.oliveMixed, keys.oliveOpen, keys.wadeMixed].sort(), "keys entirely in the hidden workspace: no row at all");
    for (const id of [keys.oliveMixed, keys.wadeMixed]) {
      const t = res.body.items.find((x) => x.id === id);
      assert.deepEqual(t.workspace, { id: open.id, name: OPEN_WS });
      assert.deepEqual(t.workspaces.map((w) => [w.id, w.name, w.boardCount]), [[open.id, OPEN_WS, 1]], "the hidden side isn't counted");
      assert.deepEqual(t.boards.map((b) => b.id), [oBoard.id]);
      assert.deepEqual([t.scopes, t.access], [["read", "records.write"], "read_write"]);
    }
  });

  test("My keys (an ordinary owner without a membership): their own hidden key is listed with no reach at all; the mixed key shows only the open side", async () => {
    const res = await as(people.olive, "GET", "/api/v1/me/api-tokens");
    assert.equal(res.status, 200);
    assert.deepEqual(leaks(res.body), []);
    assert.deepEqual([res.body.isKeyAdmin, res.body.canCreateKeys], [false, true]);
    assert.deepEqual(res.body.items.map((t) => t.id).sort(), [keys.oliveHidden, keys.oliveMixed, keys.oliveOpen].sort());
    assert.ok(res.body.items.every((t) => t.mine));
    // Owner requirement: the key's own name, status and dates; no workspace or board name, ID, placeholder or count.
    const hidden = res.body.items.find((t) => t.id === keys.oliveHidden);
    assert.deepEqual([hidden.name, hidden.status, hidden.reach, hidden.canRotate, hidden.access], ["Olive hidden key", "access_unknown", "none_visible", false, "read_write"]);
    assert.deepEqual([hidden.workspace, hidden.workspaces, hidden.boards, hidden.rotatedFromId, hidden.rotatedToId], [{ id: null, name: null }, [], [], null, null]);
    assert.ok(res.body.items.filter((t) => t.id !== keys.oliveHidden).every((t) => t.reach === undefined), "reach only on reach-less keys");
    const mixed = res.body.items.find((t) => t.id === keys.oliveMixed);
    assert.deepEqual(mixed.workspaces.map((w) => [w.id, w.boardCount]), [[open.id, 1]]);
    assert.deepEqual(mixed.boards.map((b) => b.id), [oBoard.id]);
  });

  test("options: the listed workspace is absent for the administrator and the ordinary owner", async () => {
    for (const p of [people.nora, people.olive]) {
      const res = await as(p, "GET", "/api/v1/me/api-tokens/options");
      assert.equal(res.status, 200, p.name);
      assert.deepEqual(leaks(res.body), [], p.name);
      assert.ok(res.body.workspaces.some((w) => w.id === open.id));
    }
    // A member who is its Workspace admin sees it (MO1 workspace_admins issuance).
    assert.ok((await as(people.wade, "GET", "/api/v1/me/api-tokens/options")).body.workspaces.some((w) => w.id === restricted.id));
  });

  test("activity: no entry of a hidden key, and the mixed keys' entries name only the open workspace", async () => {
    for (const p of [people.nora, people.olive]) {
      const res = await as(p, "GET", "/api/v1/me/api-tokens/activity");
      assert.equal(res.status, 200, p.name);
      assert.deepEqual(leaks(res.body), [], p.name);
      assert.equal(res.body.items.find((e) => [keys.oliveHidden, keys.wadeHidden].includes(e.token?.id)), undefined, p.name);
      const mixed = res.body.items.find((e) => e.action === "token.created" && e.token?.id === keys.oliveMixed);
      assert.deepEqual(mixed.workspaces, [{ id: open.id, name: OPEN_WS }], p.name);
    }
    const own = (await as(people.olive, "GET", "/api/v1/me/api-tokens/activity")).body.items;
    assert.ok(own.every((e) => !e.token || [keys.oliveMixed, keys.oliveOpen].includes(e.token.id)), "an owner sees only their own keys' entries");
  });

  test("revoke: another person's hidden key answers 404 like an unknown key (administrators too); the owner revokes their own hidden key; a mixed key's answer names only the open side", async () => {
    const unknown = (await as(people.nora, "POST", `/api/v1/me/api-tokens/${"0".repeat(24)}/revoke`)).body;
    for (const [p, id] of [[people.nora, keys.wadeHidden], [people.nora, keys.oliveHidden], [people.olive, keys.wadeMixed]]) {
      const res = await as(p, "POST", `/api/v1/me/api-tokens/${id}/revoke`);
      assert.equal(res.status, 404, `${p.name} ${id}`);
      assert.deepEqual(res.body, unknown, "same answer as an unknown key");
    }
    const { ObjectId } = require("mongodb");
    for (const id of [keys.wadeHidden, keys.oliveHidden, keys.wadeMixed]) assert.equal((await app.db.collection("apiTokens").findOne({ _id: new ObjectId(id) })).revokedAt, null, "not revoked");
    // Owner requirement: Olive always revokes her OWN key, even though every workspace and board of it is hidden from her.
    const own = await as(people.olive, "POST", `/api/v1/me/api-tokens/${keys.oliveHidden}/revoke`);
    assert.equal(own.status, 200, own.text);
    assert.deepEqual(leaks(own.body), []);
    assert.deepEqual([own.body.token.status, own.body.token.reach, own.body.token.workspaces, own.body.token.boards, own.body.token.workspace], ["revoked", "none_visible", [], [], { id: null, name: null }]);
    assert.ok((await app.db.collection("apiTokens").findOne({ _id: new ObjectId(keys.oliveHidden) })).revokedAt, "revoked");
    const listed = (await as(people.olive, "GET", "/api/v1/me/api-tokens")).body.items.find((t) => t.id === keys.oliveHidden);
    assert.deepEqual([listed.status, listed.reach], ["revoked", "none_visible"]);
    assert.equal((await as(people.nora, "GET", "/api/v1/me/api-tokens")).body.items.find((t) => t.id === keys.oliveHidden), undefined, "still not shown to an administrator who can't see it");
    for (const [p, id] of [[people.olive, keys.oliveMixed], [people.nora, keys.wadeMixed]]) {
      const res = await as(p, "POST", `/api/v1/me/api-tokens/${id}/revoke`);
      assert.equal(res.status, 200, res.text);
      assert.deepEqual(leaks(res.body), []);
      assert.equal(res.body.token.status, "revoked");
      assert.deepEqual(res.body.token.workspaces.map((w) => [w.id, w.boardCount]), [[open.id, 1]]);
    }
  });
});
