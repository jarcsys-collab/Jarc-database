// Removing a column's options is for workspace admins (CAP column.destructive), on PUT …/columns/:key/options AND on
// PATCH /boards/:id with the full column list (which used to bypass it). Same definition of "removed" (domain/board-schema.js
// optionsPlan / optionsRemovedByUpdate). Real app (Entra sign-in, fake MongoDB); synthetic people and data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { optionsRemovedByUpdate } = require("../src/domain/board-schema");

const world = (accessPolicy) => {
  const w = { sessions: new Map() };
  w.as = async (p, method, url, body) => {
    if (!w.sessions.has(p.oid)) { const c = new SessionClient(w.app.url, w.app.entra.appOrigin); assert.equal((await c.signIn(p)).status, 201); w.sessions.set(p.oid, c); }
    return w.sessions.get(p.oid).request(method, url, body);
  };
  w.board = async (id) => (await w.as(w.P.owner, "GET", `/api/v1/boards/${id}`)).body.board;
  w.records = async (id) => (await w.as(w.P.owner, "GET", `/api/v1/boards/${id}/records`)).body.items;
  w.setup = async () => {
    const issuer = await createTokenIssuer();
    w.P = { owner: issuer.person("Owner Person", { admin: true }), admin: issuer.person("Space Admin"), member: issuer.person("Space Member"), outsider: issuer.person("Not A Member") };
    w.app = await startEntraApp({ issuer, ...(accessPolicy ? { accessPolicy } : {}) });
    w.ws = (await w.as(w.P.owner, "POST", "/api/v1/workspaces", { name: "Space" })).body.workspace;
    const id = async (p) => (await w.as(p, "GET", "/api/v1/me")).body.user.id;
    if (!accessPolicy) for (const [p, role] of [[w.P.admin, "WORKSPACE_ADMIN"], [w.P.member, "MEMBER"]]) assert.equal((await w.as(w.P.owner, "POST", `/api/v1/workspaces/${w.ws.id}/members`, { userId: await id(p), role })).status, 201);
  };
  // A fresh board: status with its own options, a multi-value dropdown, priority on its built-in list; one record using them.
  w.fresh = async (name = "Tasks") => {
    const b = (await w.as(w.P.owner, "POST", `/api/v1/workspaces/${w.ws.id}/boards`, { name, columns: [
      { key: "serial", label: "Task", type: "text", required: true },
      { key: "state", label: "State", type: "status", options: ["Open", "Doing", "Done"] },
      { key: "tags", label: "Tags", type: "dropdown", multiple: true, options: ["Red", "Green", "Blue"] },
      { key: "prio", label: "Priority", type: "priority" }] })).body.board;
    const r = (await w.as(w.P.owner, "POST", `/api/v1/boards/${b.id}/records`, { values: { serial: "One", state: "Done", tags: ["Red", "Blue"], prio: "High" } })).body.record;
    return { board: b, record: r };
  };
  w.patchColumns = async (p, id, change) => { const b = await w.board(id); return w.as(p, "PATCH", `/api/v1/boards/${id}`, { expectedVersion: b.version, columns: b.columns.map((c) => change(c) ?? c) }); };
  w.snapshot = async (id) => ({ version: (await w.board(id)).version, columns: (await w.board(id)).columns, records: (await w.records(id)).map((r) => r.values) });
  return w;
};
const with_ = (key, fn) => (c) => (c.key === key ? fn(c) : null);

describe("removal definition (optionsRemovedByUpdate = PUT …/options's optionsPlan)", () => {
  test("left out = removed; reorder, colours, new options = not; a changed text counts as removed; other types / shapes ignored", () => {
    const s = { key: "s", type: "status", options: ["A", "B", "C"], colors: ["", "", ""] };
    const removed = (next) => [...optionsRemovedByUpdate(s, { ...s, ...next })];
    assert.deepEqual(removed({}), []);
    assert.deepEqual(removed({ options: ["C", "A", "B"] }), [], "reorder");
    assert.deepEqual(removed({ options: ["A", "B", "C", "D"], colors: ["#111", "", "", ""] }), [], "added + colours");
    assert.deepEqual(removed({ options: ["A", "C"] }), ["B"]);
    assert.deepEqual(removed({ options: ["A", "B", "C2"] }), ["C"], "a text change can't be told from a removal here");
    assert.deepEqual(removed({ options: [] }), ["A", "B", "C"], "emptied: the built-in list replaces them");
    assert.deepEqual(removed({ options: undefined }), ["A", "B", "C"]);
    assert.deepEqual(removed({ type: "dropdown" }), [], "a type change is refused by validation instead");
    assert.deepEqual(removed({ options: "A" }), [], "malformed: refused by validation instead");
    const p = { key: "p", type: "priority", options: [] };
    assert.deepEqual([...optionsRemovedByUpdate(p, { ...p, options: [] })], [], "built-in list kept");
    assert.deepEqual([...optionsRemovedByUpdate(p, { ...p, options: ["Low", "High"] })].sort(), ["Critical", "Medium"]);
    assert.deepEqual([...optionsRemovedByUpdate({ key: "t", type: "text", options: [] }, { key: "t", type: "text", options: ["x"] })], []);
    // Blank / whitespace-only stored names aren't options (optionsPlan drops them): never "removed".
    const blank = { key: "b", type: "status", options: ["A", "", "  ", "B"] };
    assert.deepEqual([...optionsRemovedByUpdate(blank, { ...blank })], []);
    assert.deepEqual([...optionsRemovedByUpdate(blank, { ...blank, options: ["A", "B"] })], []);
    assert.deepEqual([...optionsRemovedByUpdate(blank, { ...blank, options: ["A", ""] })], ["B"]);
  });
});

describe("role_based: PATCH /boards/:id and PUT …/options", () => {
  const w = world();
  before(() => w.setup());
  after(async () => { await w.app?.close(); });

  test("MEMBER removing an option via PATCH → 403, nothing written (version, options, record values)", async () => {
    const { board } = await w.fresh("Member removal");
    for (const change of [with_("state", (c) => ({ ...c, options: ["Open", "Doing"] })), with_("tags", (c) => ({ ...c, options: ["Red", "Green"] })), with_("prio", (c) => ({ ...c, options: ["Low", "High"] })),
      with_("state", (c) => ({ ...c, options: [] })), with_("state", (c) => ({ ...c, options: ["Open", "Doing", "Finished"] }))]) {
      const was = await w.snapshot(board.id);
      const res = await w.patchColumns(w.P.member, board.id, change);
      assert.equal(res.status, 403, JSON.stringify(res.body));
      assert.equal(res.body.error.message, "Only workspace admins can remove options.");
      assert.deepEqual(await w.snapshot(board.id), was);
    }
  });

  test("MEMBER: adding, reordering, colours, column labels and other board edits via PATCH still accepted", async () => {
    const { board } = await w.fresh("Member edits");
    for (const change of [with_("state", (c) => ({ ...c, options: [...c.options, "Blocked"] })), with_("state", (c) => ({ ...c, options: ["Done", "Open", "Doing", "Blocked"] })),
      with_("tags", (c) => ({ ...c, colors: ["#ff0000", "", ""] })), with_("state", (c) => ({ ...c, label: "Status" })), with_("prio", (c) => ({ ...c, label: "Urgency" }))]) {
      const res = await w.patchColumns(w.P.member, board.id, change);
      assert.equal(res.status, 200, JSON.stringify(res.body));
    }
    const b = await w.board(board.id);
    assert.deepEqual(b.columns.find((c) => c.key === "state").options, ["Done", "Open", "Doing", "Blocked"]);
    assert.equal((await w.as(w.P.member, "PATCH", `/api/v1/boards/${board.id}`, { expectedVersion: b.version, name: "Renamed board" })).status, 200);
    const rec = (await w.records(board.id))[0], edit = await w.as(w.P.member, "PATCH", `/api/v1/records/${rec.id}`, { expectedVersion: rec.version, values: { state: "Open" } });
    assert.equal(edit.status, 200, JSON.stringify(edit.body));
  });

  test("WORKSPACE_ADMIN removing via PATCH succeeds; record values are left as stored (PATCH never rewrote values; PUT …/options clears them)", async () => {
    const { board, record } = await w.fresh("Admin removal");
    const res = await w.patchColumns(w.P.admin, board.id, with_("state", (c) => ({ ...c, options: ["Open", "Doing"] })));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual((await w.board(board.id)).columns.find((c) => c.key === "state").options, ["Open", "Doing"]);
    assert.equal((await w.records(board.id)).find((r) => r.id === record.id).values.state, "Done", "unchanged, as before this fix");
  });

  test("PUT …/options unchanged: MEMBER rename / add accepted (values mapped), MEMBER removal 403, admin removal clears the values", async () => {
    const { board, record } = await w.fresh("Options route");
    const put = async (p, items) => w.as(p, "PUT", `/api/v1/boards/${board.id}/columns/state/options`, { expectedVersion: (await w.board(board.id)).version, items });
    assert.equal((await put(w.P.member, [{ from: "Open", to: "Open" }, { from: "Doing", to: "Doing" }, { from: "Done", to: "Finished" }, { from: null, to: "Blocked" }])).status, 200);
    assert.equal((await w.records(board.id)).find((r) => r.id === record.id).values.state, "Finished", "rename maps the value");
    const was = await w.snapshot(board.id);
    const refused = await put(w.P.member, [{ from: "Open", to: "Open" }, { from: "Finished", to: "Finished" }]);
    assert.equal(refused.status, 403); assert.equal(refused.body.error.message, "Only workspace admins can remove options.");
    assert.deepEqual(await w.snapshot(board.id), was);
    assert.equal((await put(w.P.admin, [{ from: "Open", to: "Open" }, { from: "Doing", to: "Doing" }])).status, 200);
    assert.equal((await w.records(board.id)).find((r) => r.id === record.id).values.state, "", "removal clears the value");
  });

  test("a stale tab gets the usual 409 (not 403) and nothing is written; after refreshing, the same removal is 403", async () => {
    const { board } = await w.fresh("Stale tab");
    const stale = await w.board(board.id); // the MEMBER's tab
    const added = await w.as(w.P.admin, "PUT", `/api/v1/boards/${board.id}/columns/state/options`, { expectedVersion: stale.version, items: [{ from: "Open", to: "Open" }, { from: "Doing", to: "Doing" }, { from: "Done", to: "Done" }, { from: null, to: "Extra" }] });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    const was = await w.snapshot(board.id);
    const old = await w.as(w.P.member, "PATCH", `/api/v1/boards/${board.id}`, { expectedVersion: stale.version, columns: stale.columns }); // its list lacks Extra
    assert.equal(old.status, 409, JSON.stringify(old.body));
    assert.deepEqual(await w.snapshot(board.id), was, "nothing written");
    const now = await w.board(board.id);
    const current = await w.as(w.P.member, "PATCH", `/api/v1/boards/${board.id}`, { expectedVersion: now.version, columns: now.columns.map((c) => (c.key === "state" ? { ...c, options: c.options.filter((o) => o !== "Extra") } : c)) });
    assert.equal(current.status, 403, JSON.stringify(current.body));
    assert.deepEqual(await w.snapshot(board.id), was);
  });

  test("race: the board changes between the route's authorization read and the service's read → the removal is still refused", async () => {
    const { board } = await w.fresh("Race");
    const v = (await w.board(board.id)).version;
    const columns = (await w.board(board.id)).columns.map((c) => (c.key === "state" ? { ...c, options: ["Open", "Doing"] } : c));
    // Another request (a harmless rename) commits AFTER the route loaded version v and BEFORE board-service reads the board.
    const service = w.app.dataLayer.services.boards, realGet = service.get;
    const { ObjectId } = require("mongodb");
    service.get = async function (id) {
      service.get = realGet;
      await w.app.db.collection("boards").updateOne({ _id: new ObjectId(board.id), version: v }, { $set: { name: "Renamed meanwhile" }, $inc: { version: 1 } });
      return realGet.call(this, id);
    };
    try {
      const res = await w.as(w.P.member, "PATCH", `/api/v1/boards/${board.id}`, { expectedVersion: v + 1, columns });
      assert.equal(res.status, 403, JSON.stringify(res.body));
    } finally { service.get = realGet; }
    const now = await w.board(board.id);
    assert.equal(now.version, v + 1, "only the concurrent rename was written");
    assert.deepEqual(now.columns.find((c) => c.key === "state").options, ["Open", "Doing", "Done"]);
  });

  test("a stored blank option name doesn't turn every MEMBER column-list PATCH into a 403", async () => {
    const { board } = await w.fresh("Blank option");
    const { ObjectId } = require("mongodb");
    const doc = await w.app.db.collection("boards").findOne({ _id: new ObjectId(board.id) });
    await w.app.db.collection("boards").updateOne({ _id: doc._id }, { $set: { columns: doc.columns.map((c) => (c.key === "state" ? { ...c, options: ["Open", "", "Doing", "Done"] } : c)) } });
    const res = await w.patchColumns(w.P.member, board.id, (c) => (c.key === "serial" ? { ...c, label: "Task name" } : null));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const removing = await w.patchColumns(w.P.member, board.id, with_("state", (c) => ({ ...c, options: c.options.filter((o) => o !== "Done") })));
    assert.equal(removing.status, 403, "a real removal is still refused");
  });
});

describe("development_shared: everyone is a workspace admin → removal via PATCH allowed (unchanged)", () => {
  const w = world("development_shared");
  before(() => w.setup());
  after(async () => { await w.app?.close(); });
  test("a signed-in employee without a membership removes an option via PATCH", async () => {
    const { board } = await w.fresh("Shared");
    const res = await w.patchColumns(w.P.outsider, board.id, with_("state", (c) => ({ ...c, options: ["Open"] })));
    assert.equal(res.status, 200, JSON.stringify(res.body));
  });
});

describe("default deny: a caller that doesn't pass canRemoveOptions can't remove options", () => {
  const w = world();
  before(async () => { await w.setup(); });
  after(async () => { await w.app?.close(); });
  test("BoardService.update without the flag refuses a removal (403, nothing written); with the trusted flag it succeeds", async () => {
    const { board } = await w.fresh("Default");
    const service = w.app.dataLayer.services.boards, actor = { userId: null }, id = new (require("mongodb").ObjectId)(board.id);
    const stored = await service.get(id);
    const columns = stored.columns.map((c) => (c.key === "state" ? { ...c, options: ["Open"] } : c));
    await assert.rejects(service.update(id, { expectedVersion: stored.version, columns }, actor), (e) => (e.status ?? e.statusCode) === 403);
    const same = await w.board(board.id);
    assert.equal(same.version, stored.version);
    assert.deepEqual(same.columns.find((c) => c.key === "state").options, ["Open", "Doing", "Done"]);
    const ok = await service.update(id, { expectedVersion: stored.version, columns }, actor, { canRemoveOptions: true });
    assert.deepEqual(ok.columns.find((c) => c.key === "state").options, ["Open"]);
  });
});

// MO1 (JARC_MEMBERS_ONLY_WORKSPACE_IDS): in a listed workspace shared access doesn't apply, so the option rule follows the REAL
// membership role: a MEMBER can't remove options via PATCH, a WORKSPACE_ADMIN member can; outside the list (development_shared)
// every signed-in employee is a workspace admin, as before.
describe("members-only workspace (MO1): the real membership role decides option removal", () => {
  const { FakeMongoClient } = require("./support/fake-mongo");
  let issuer, fake, seed, app, P, listed, open;
  const sessions = new Map();
  const as = async (a, p, method, url, body) => {
    const k = `${a.url}|${p.oid}`;
    if (!sessions.has(k)) { const c = new SessionClient(a.url, a.entra.appOrigin); assert.equal((await c.signIn(p)).status, 201); sessions.set(k, c); }
    return sessions.get(k).request(method, url, body);
  };
  const board = async (id) => (await as(app, P.owner, "GET", `/api/v1/boards/${id}`)).body.board;
  const fresh = async (ws, name) => (await as(seed, P.owner, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name, columns: [{ key: "serial", label: "Task", type: "text", required: true }, { key: "state", label: "State", type: "status", options: ["Open", "Doing", "Done"] }] })).body.board;
  const removeDone = async (p, id) => { const b = await board(id); return as(app, p, "PATCH", `/api/v1/boards/${id}`, { expectedVersion: b.version, columns: b.columns.map((c) => (c.key === "state" ? { ...c, options: ["Open", "Doing"] } : c)) }); };
  before(async () => {
    issuer = await createTokenIssuer(); fake = new FakeMongoClient();
    P = { owner: issuer.person("Owner Person", { admin: true }), admin: issuer.person("Listed Admin"), member: issuer.person("Listed Member"), outsider: issuer.person("No Membership") };
    seed = await startEntraApp({ issuer, fake });
    listed = (await as(seed, P.owner, "POST", "/api/v1/workspaces", { name: "Members only" })).body.workspace;
    open = (await as(seed, P.owner, "POST", "/api/v1/workspaces", { name: "Shared" })).body.workspace;
    const id = async (p) => (await as(seed, p, "GET", "/api/v1/me")).body.user.id;
    for (const [p, role] of [[P.admin, "WORKSPACE_ADMIN"], [P.member, "MEMBER"]]) assert.equal((await as(seed, P.owner, "POST", `/api/v1/workspaces/${listed.id}/members`, { userId: await id(p), role })).status, 201);
    app = await startEntraApp({ issuer, fake, accessPolicy: "development_shared", app: { membersOnly: { workspaceIds: [listed.id], tokenIssuance: "off" } } });
  });
  after(async () => { for (const a of [seed, app]) await a?.close(); });

  test("listed workspace: MEMBER → 403 (nothing written); WORKSPACE_ADMIN member → 200; non-member → 404", async () => {
    const b = await fresh(listed, "Listed board");
    const was = await board(b.id);
    const refused = await removeDone(P.member, b.id);
    assert.equal(refused.status, 403, JSON.stringify(refused.body)); assert.equal(refused.body.error.message, "Only workspace admins can remove options.");
    assert.deepEqual(await board(b.id), was, "nothing written");
    assert.equal((await removeDone(P.outsider, b.id)).status, 404, "a non-member doesn't see the board at all");
    const ok = await removeDone(P.admin, b.id);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual((await board(b.id)).columns.find((c) => c.key === "state").options, ["Open", "Doing"]);
  });

  test("an unlisted workspace under development_shared: everyone is a workspace admin, removal allowed (unchanged)", async () => {
    const b = await fresh(open, "Shared board");
    assert.equal((await removeDone(P.outsider, b.id)).status, 200);
  });
});
