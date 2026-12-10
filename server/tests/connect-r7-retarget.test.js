// R7 (doc 35 F1 / D-35-1) retarget gap: with the Connect switch ON and Mirror configuration refused (MIRROR_CONFIG_ENABLED false),
// a request must not make a STORED, unchanged Mirror follow another board by changing the Connect column it follows (target
// changed, link added, Connect removed / retyped, or a Connect added under the key an orphan Mirror names). Refused 400
// mirror-not-available before any read or write. Unrelated changes, Connect changes without dependent Mirrors and Mirror deletes
// stay as before; the switch-off answer is unchanged.
// Reachability through the API (00548b6): validation refuses removing / retyping a column and changing an already-set link on
// PATCH, every Connect needs a link, and a Mirror must follow a Connect column. The gap is reachable only from STORED boards that
// predate those rules (or were written outside the API): a Connect column without a link, or a Mirror whose Connect column is
// missing. Those stored shapes are written straight into the fake database here, then changed through the real routes.
// Real app (Entra sign-in, fake MongoDB, role_based, testOnly null = the real R7). Synthetic people and data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { FakeMongoClient } = require("./support/fake-mongo");
const { createTokenIssuer } = require("./support/entra-tokens");

describe("R7: a Connect change can't redirect a stored Mirror (switch ON)", () => {
  let issuer, r7, fixtures, off, P, wsA, wsB, wsC, clients, others, secret;
  const sessions = new Map();
  const as = async (app, p, method, url, body) => {
    const k = `${app.url}|${p.oid}`;
    if (!sessions.has(k)) { const c = new SessionClient(app.url, app.entra.appOrigin); assert.equal((await c.signIn(p)).status, 201); sessions.set(k, c); }
    return sessions.get(k).request(method, url, body);
  };
  const board = async (id) => { const r = await as(r7, P.owner, "GET", `/api/v1/boards/${id}`); if (!r.body.board) throw new Error(`GET board ${r.status} ${r7.logger.errors.slice(-1)}`); return r.body.board; };
  const boards = () => r7.db.collection("boards");
  const store = async (id, columns) => boards().updateOne({ _id: new ObjectId(id) }, { $set: { columns } });
  const snapshot = async (id) => { const b = await board(id); return { version: b.version, columns: b.columns }; };
  const serial = { key: "serial", label: "Project", type: "text", required: true };
  const memo = { key: "memo", label: "Memo", type: "text" };
  const total = { key: "total", label: "Total", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } };
  const linked = (boardId) => ({ key: "client", label: "Client", type: "connect", link: { boardId }, multiple: true });
  // A host board in workspace A, made through the API (fixture path), then given a STORED shape the API no longer accepts:
  //   "linkless": its Connect column has no link; "orphan": its Connect column is gone (the Mirror names a missing key).
  //   mirror false: no Mirror at all.
  const host = async (name, shape, { mirror = true } = {}) => {
    const b = (await as(fixtures, P.owner, "POST", `/api/v1/workspaces/${wsA.id}/boards`, { name, columns: [serial, memo, linked(clients.id), ...(mirror ? [total] : [])] })).body.board;
    const doc = await boards().findOne({ _id: new ObjectId(b.id) });
    await store(b.id, shape === "orphan" ? doc.columns.filter((c) => c.key !== "client") : doc.columns.map((c) => { if (c.key !== "client") return c; const { link, ...rest } = c; return rest; }));
    return b;
  };
  // The board's current columns (as the API returns them) with the Connect column "client" linking to boardId.
  const relinked = async (id, boardId) => (await board(id)).columns.map((c) => (c.key === "client" ? { ...c, link: { boardId } } : c));
  const patch = async (app, p, id, columns) => as(app, p, "PATCH", `/api/v1/boards/${id}`, { expectedVersion: (await board(id)).version, columns });
  const addColumn = async (app, p, id, column) => as(app, p, "POST", `/api/v1/boards/${id}/columns`, { expectedVersion: (await board(id)).version, column });
  const refusedR7 = (res) => res.status === 400 && res.body?.error?.details?.reason === "mirror-not-available";

  before(async () => {
    issuer = await createTokenIssuer();
    P = { owner: issuer.person("Owner Person", { admin: true }), editor: issuer.person("Host Editor Person") };
    const fake = new FakeMongoClient();
    r7 = await startEntraApp({ issuer, fake, features: { connectBoards: true }, testOnly: null });
    fixtures = await startEntraApp({ issuer, fake, features: { connectBoards: true }, testOnly: { mirrorConfig: true } });
    off = await startEntraApp({ issuer, fake, features: { connectBoards: false }, testOnly: null });
    const ws = async (name) => (await as(r7, P.owner, "POST", "/api/v1/workspaces", { name })).body.workspace;
    wsA = await ws("Hosts"); wsB = await ws("Targets"); wsC = await ws("Private");
    const id = (await as(r7, P.editor, "GET", "/api/v1/me")).body.user.id;
    for (const [w, role] of [[wsA, "MEMBER"], [wsB, "VIEWER"]]) assert.equal((await as(r7, P.owner, "POST", `/api/v1/workspaces/${w.id}/members`, { userId: id, role })).status, 201);
    const mk = async (w, name) => (await as(r7, P.owner, "POST", `/api/v1/workspaces/${w.id}/boards`, { name, columns: [{ key: "serial", label: "Item", type: "text", required: true }, { key: "value", label: "Value", type: "number" }] })).body.board;
    clients = await mk(wsB, "Clients"); others = await mk(wsB, "Others"); secret = await mk(wsC, "Secret");
  });
  after(async () => { for (const a of [r7, fixtures, off]) await a?.close(); });

  test("PATCH: a stored link-less Connect column given a link while its stored Mirror stays unchanged → 400 mirror-not-available, nothing written", async () => {
    const b = await host("Linkless", "linkless");
    const was = await snapshot(b.id);
    const res = await patch(r7, P.editor, b.id, await relinked(b.id, clients.id));
    assert.ok(refusedR7(res), `${res.status} ${JSON.stringify(res.body)}`);
    assert.deepEqual(await snapshot(b.id), was, "board version and columns unchanged");
  });

  test("POST /columns: a Connect column added under the key an orphan stored Mirror names → 400 mirror-not-available, nothing written", async () => {
    const b = await host("Orphan", "orphan");
    const was = await snapshot(b.id);
    const res = await addColumn(r7, P.editor, b.id, linked(clients.id));
    assert.ok(refusedR7(res), `${res.status} ${JSON.stringify(res.body)}`);
    assert.deepEqual(await snapshot(b.id), was);
  });

  test("the refusal is the same whatever the target (accessible, inaccessible, missing): no read, no oracle", async () => {
    const b = await host("Oracle", "linkless");
    const answers = [], reads = [];
    // Board reads made while each PATCH is handled: through any request context (AuthzContext.boards) and the Connect / Mirror
    // linked-board loader (RelatedService.targets). The refusal comes before the linked board is read at all.
    const { AuthzContext } = require("../src/auth/authz-context");
    const { RelatedService } = require("../src/services/related-service");
    const spied = [[AuthzContext.prototype, "boards"], [RelatedService.prototype, "targets"]].map(([proto, name]) => ({ proto, name, original: proto[name] }));
    let count = { boards: 0, targets: 0 };
    for (const s of spied) s.proto[s.name] = function (...args) { count[s.name] += 1; return s.original.apply(this, args); };
    try {
      for (const target of [clients.id, secret.id, new ObjectId().toHexString()]) {
        const body = { expectedVersion: (await board(b.id)).version, columns: await relinked(b.id, target) };
        count = { boards: 0, targets: 0 };
        const res = await as(r7, P.editor, "PATCH", `/api/v1/boards/${b.id}`, body);
        reads.push(count);
        answers.push(JSON.stringify([res.status, res.body]));
      }
    } finally { for (const s of spied) s.proto[s.name] = s.original; }
    assert.equal(new Set(answers).size, 1, answers.join(" | "));
    for (const r of reads) assert.deepEqual(r, { boards: 0, targets: 0 }, "no board read through the context, no linked-board read");
    assert.doesNotMatch(answers[0], new RegExp(`${clients.id}|${secret.id}|Clients|Secret`));
  });

  test("unchanged: unrelated changes, Connect changes without dependent Mirrors, Mirror deletes, the generic 403 for an inaccessible target", async () => {
    // A normal board (API-created Connect + Mirror through the fixture path): unrelated changes are accepted.
    const b = (await as(r7, P.owner, "POST", `/api/v1/workspaces/${wsA.id}/boards`, { name: "Normal", columns: [serial, memo] })).body.board;
    assert.equal((await addColumn(fixtures, P.owner, b.id, linked(clients.id))).status, 201);
    assert.equal((await addColumn(fixtures, P.owner, b.id, total)).status, 201);
    const cols = (await board(b.id)).columns;
    assert.equal((await patch(r7, P.editor, b.id, cols.map((c) => (c.key === "memo" ? { ...c, label: "Memo 2" } : c.key === "total" ? { ...c, label: "Sum" } : c)))).status, 200);
    assert.equal((await addColumn(r7, P.editor, b.id, { key: "note", label: "Note", type: "text" })).status, 201);
    assert.equal((await addColumn(r7, P.editor, b.id, { key: "c2", label: "C2", type: "connect", link: { boardId: others.id }, multiple: true })).status, 201, "a new Connect column");
    // A link-less stored Connect column with no Mirror following it may still be given a link.
    const lone = await host("Lone", "linkless", { mirror: false });
    const loneRes = await patch(r7, P.editor, lone.id, await relinked(lone.id, clients.id));
    assert.equal(loneRes.status, 200, JSON.stringify(loneRes.body));
    // Connect to a board the person can't open: the generic 403, as before (no Mirror involved).
    const res = await addColumn(r7, P.editor, b.id, { key: "c3", label: "C3", type: "connect", link: { boardId: secret.id }, multiple: true });
    assert.equal(res.status, 403);
    assert.doesNotMatch(JSON.stringify(res.body), new RegExp(`${secret.id}|Secret`));
    // Deleting a stored Mirror (workspace admins) still works.
    const del = await as(r7, P.owner, "DELETE", `/api/v1/boards/${b.id}/columns/total?expectedVersion=${(await board(b.id)).version}`);
    assert.equal(del.status, 200, JSON.stringify(del.body));
  });

  test("switch OFF: the same requests answer as before (the switch-off refusal, not R7)", async () => {
    const b = await host("Off", "linkless");
    const res = await patch(off, P.editor, b.id, await relinked(b.id, clients.id));
    assert.equal(res.status, 400);
    assert.match(res.body.error.message, /switched off/);
    const orphan = await host("Off orphan", "orphan");
    const add = await addColumn(off, P.editor, orphan.id, linked(clients.id));
    assert.equal(add.status, 400); assert.match(add.body.error.message, /switched off/);
  });
});
