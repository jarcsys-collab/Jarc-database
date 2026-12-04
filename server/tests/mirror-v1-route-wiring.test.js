// ROUTE-LEVEL evidence that the real request paths hand Connect / Mirror validation the right inputs (doc 35 F2 / F3, R7 retarget
// check): RelatedService.prototype.checkColumns is wrapped (prototype spy, no test hook in the app) and every call is recorded
// with its authorization context (whose actor must be the signed-in caller), stored columns, host and final column list.
//   board create            host { workspaceId }, before [],           final = the submitted columns
//   PATCH /boards/:id        host { boardId },     before = stored,     final = the submitted columns (full replacement), or the
//                                                                      stored ones when columns is absent
//   POST /boards/:id/columns host { boardId },     before = stored,     final = stored + body.column (copyFrom included)
// Two apps on one fake MongoDB: the production configuration (testOnly null: R7, mirrorChecks off) and the Mirror v1 test path.
// Also: the Mirror 403 for an inaccessible linked board uses one fixed message (no host column label). Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { FakeMongoClient } = require("./support/fake-mongo");
const { createTokenIssuer } = require("./support/entra-tokens");
const { RelatedService } = require("../src/services/related-service");

const plain = (x) => JSON.parse(JSON.stringify(x));

describe("route wiring: checkColumns inputs on every Mirror-changing path", () => {
  let issuer, prod, v1, P, ids, wsA, wsB, wsC, clients, secret, projects;
  const calls = [];
  const original = RelatedService.prototype.checkColumns;
  const sessions = new Map();
  const as = async (app, p, method, url, body) => {
    const k = `${app.url}|${p.oid}`;
    if (!sessions.has(k)) { const c = new SessionClient(app.url, app.entra.appOrigin); assert.equal((await c.signIn(p)).status, 201); sessions.set(k, c); }
    return sessions.get(k).request(method, url, body);
  };
  const stored = async (id) => plain((await prod.db.collection("boards").findOne({ _id: new ObjectId(id) })).columns);
  const version = async (id) => (await prod.db.collection("boards").findOne({ _id: new ObjectId(id) })).version;
  // The single checkColumns call a request made, with what the route passed.
  const only = async (fn) => {
    calls.length = 0;
    const res = await fn();
    assert.equal(calls.length, 1, `one checkColumns call (got ${calls.length})`);
    return { res, call: calls[0] };
  };
  const sameActor = (call, p) => { assert.equal(call.mode, "session"); assert.equal(String(call.actor.userId), ids.get(p.oid), "the context is the signed-in caller's"); };

  before(async () => {
    RelatedService.prototype.checkColumns = async function (ctx, columns, prior, opts) {
      calls.push({ actor: ctx.actor, mode: ctx.mode, columns: plain(columns), before: plain(prior), host: opts?.host ? { boardId: opts.host.boardId === undefined ? undefined : String(opts.host.boardId), workspaceId: opts.host.workspaceId === undefined ? undefined : String(opts.host.workspaceId) } : null, final: opts?.final === undefined || opts?.final === null ? opts?.final : plain(opts.final), allowNew: opts?.allowNew });
      return original.call(this, ctx, columns, prior, opts);
    };
    issuer = await createTokenIssuer();
    P = { owner: issuer.person("Owner Person", { admin: true }), a: issuer.person("Member A"), b: issuer.person("Member B") };
    const fake = new FakeMongoClient();
    prod = await startEntraApp({ issuer, fake, features: { connectBoards: true }, testOnly: null });
    v1 = await startEntraApp({ issuer, fake, features: { connectBoards: true }, testOnly: { mirrorConfig: true, mirrorChecks: true } });
    const ws = async (name) => (await as(prod, P.owner, "POST", "/api/v1/workspaces", { name })).body.workspace;
    wsA = await ws("Hosts"); wsB = await ws("Targets"); wsC = await ws("Private");
    ids = new Map();
    for (const p of [P.owner, P.a, P.b]) ids.set(p.oid, String((await as(prod, p, "GET", "/api/v1/me")).body.user.id));
    for (const p of [P.a, P.b]) {
      assert.equal((await as(prod, P.owner, "POST", `/api/v1/workspaces/${wsA.id}/members`, { userId: ids.get(p.oid), role: "MEMBER" })).status, 201);
      assert.equal((await as(prod, P.owner, "POST", `/api/v1/workspaces/${wsB.id}/members`, { userId: ids.get(p.oid), role: "VIEWER" })).status, 201);
    }
    const mk = async (w, name) => (await as(prod, P.owner, "POST", `/api/v1/workspaces/${w.id}/boards`, { name, columns: [{ key: "serial", label: "Item", type: "text", required: true }, { key: "value", label: "Value", type: "number" }] })).body.board;
    clients = await mk(wsB, "Clients"); secret = await mk(wsC, "Secret");
    projects = (await as(prod, P.owner, "POST", `/api/v1/workspaces/${wsA.id}/boards`, { name: "Projects", columns: [{ key: "serial", label: "Project", type: "text", required: true }, { key: "memo", label: "Memo", type: "text" }] })).body.board;
    assert.equal((await as(v1, P.owner, "POST", `/api/v1/boards/${projects.id}/columns`, { expectedVersion: await version(projects.id), column: { key: "client", label: "Client", type: "connect", link: { boardId: clients.id }, multiple: true } })).status, 201);
    assert.equal((await as(v1, P.owner, "POST", `/api/v1/boards/${projects.id}/columns`, { expectedVersion: await version(projects.id), column: { key: "total", label: "Total", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } } })).status, 201);
  });
  after(async () => { RelatedService.prototype.checkColumns = original; for (const a of [prod, v1]) await a?.close(); });

  test("board create: the caller's context, host = the workspace, before [], final = the submitted columns (both apps)", async () => {
    for (const [app, p] of [[prod, P.a], [v1, P.b]]) {
      const columns = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "c", label: "C", type: "connect", link: { boardId: clients.id }, multiple: true }, { key: "m", label: "M", type: "mirror", mirror: { via: "c", column: "value", show: "max" } }];
      const { res, call } = await only(() => as(app, p, "POST", `/api/v1/workspaces/${wsA.id}/boards`, { name: "Made", columns }));
      assert.equal(res.status, app === prod ? 400 : 201, JSON.stringify(res.body)); // production: R7 refuses the new Mirror
      sameActor(call, p);
      assert.deepEqual(call.host, { boardId: undefined, workspaceId: wsA.id });
      assert.deepEqual(call.before, []);
      assert.deepEqual(call.final, columns);
      assert.equal(call.allowNew, true);
    }
  });

  test("PATCH /boards/:id: host = the board, before = stored, final = the submitted list (full replacement) or the stored list", async () => {
    for (const [app, p] of [[prod, P.a], [v1, P.b]]) {
      const was = await stored(projects.id);
      const columns = was.map((c) => (c.key === "memo" ? { ...c, label: `Memo ${p === P.a ? "A" : "B"}` } : c));
      const { res, call } = await only(async () => as(app, p, "PATCH", `/api/v1/boards/${projects.id}`, { expectedVersion: await version(projects.id), columns }));
      assert.equal(res.status, 200, JSON.stringify(res.body));
      sameActor(call, p);
      assert.deepEqual(call.host, { boardId: projects.id, workspaceId: undefined });
      assert.deepEqual(call.before, was);
      assert.deepEqual(call.final, columns);
      const v = await version(projects.id), now = await stored(projects.id);
      const named = await only(() => as(app, p, "PATCH", `/api/v1/boards/${projects.id}`, { expectedVersion: v, name: `Projects ${p === P.a ? "A" : "B"}` }));
      assert.equal(named.res.status, 200, JSON.stringify(named.res.body));
      assert.deepEqual(named.call.final, now, "columns absent → the stored list");
      assert.deepEqual(named.call.columns, []);
    }
  });

  test("POST /boards/:id/columns: host = the board, before = stored, final = stored + body.column (new and copyFrom)", async () => {
    for (const [app, p] of [[prod, P.a], [v1, P.b]]) {
      const was = await stored(projects.id);
      const column = { key: `note_${p === P.a ? "a" : "b"}`, label: "Note", type: "text" };
      const { res, call } = await only(async () => as(app, p, "POST", `/api/v1/boards/${projects.id}/columns`, { expectedVersion: await version(projects.id), column }));
      assert.equal(res.status, 201, JSON.stringify(res.body));
      sameActor(call, p);
      assert.deepEqual(call.host, { boardId: projects.id, workspaceId: undefined });
      assert.deepEqual(call.before, was);
      assert.deepEqual(call.final, [...was, column]);
      const now = await stored(projects.id);
      const dup = { key: `total_${p === P.a ? "a" : "b"}`, label: "Total copy", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } };
      const copy = await only(async () => as(app, p, "POST", `/api/v1/boards/${projects.id}/columns`, { expectedVersion: await version(projects.id), column: dup, copyFrom: "total" }));
      assert.equal(copy.res.status, app === prod ? 400 : 201, JSON.stringify(copy.res.body)); // production: R7 refuses the duplicate
      sameActor(copy.call, p);
      assert.deepEqual(copy.call.before, now);
      assert.deepEqual(copy.call.final, [...now, dup]);
    }
  });

  test("the Mirror 403 for a linked board the caller can't open: one fixed message, no host column label, nothing written", async () => {
    const was = { version: await version(projects.id), columns: await stored(projects.id) };
    const columns = [...was.columns, { key: "hidden", label: "Very Specific Label", type: "connect", link: { boardId: secret.id }, multiple: true }, { key: "m_hidden", label: "M", type: "mirror", mirror: { via: "hidden", column: "value", show: "sum" } }];
    const res = await as(v1, P.a, "PATCH", `/api/v1/boards/${projects.id}`, { expectedVersion: was.version, columns });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.message, "A Mirror column can only follow a Connect column whose linked board you can open.");
    assert.doesNotMatch(JSON.stringify(res.body), new RegExp(`Very Specific Label|Client|${secret.id}|Secret`));
    assert.deepEqual({ version: await version(projects.id), columns: await stored(projects.id) }, was);
  });
});
