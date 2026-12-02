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
