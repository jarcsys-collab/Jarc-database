// R7 (one-way Connect) ships without Mirror configuration (doc 35 F1 / D-35-1, doc 25 §20.7 gate G-13): with the Connect switch ON,
// new or changed Mirror columns are refused on every creation path; stored Mirror columns are never modified and keep reading;
// switch OFF answers exactly as in 197f2d9. And the /related byte budget (doc 35 F4 / D-35-7). Real app on the fake MongoDB
// (role_based), synthetic people and data only; F4 at service level with in-memory fakes.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { FakeMongoClient } = require("./support/fake-mongo");
const { createTokenIssuer } = require("./support/entra-tokens");
const { RelatedService, LIMITS, MIRROR_CONFIG_ENABLED } = require("../src/services/related-service");
const { createApp } = require("../src/app");
const W = require("./support/connect-cleanup-world");

const SRC = path.join(__dirname, "..", "src"), SITE = path.join(__dirname, "..", "..", "site", "assets");
const read = (...p) => fs.readFileSync(path.join(...p), "utf8");

describe("R7: Mirror configuration refused while Connect is on (D-35-1)", () => {
  let fixtures, r7, off, issuer, owner, clients, projects;
  const sessions = new Map();
  const as = async (app, method, url, body) => { const k = app.url; if (!sessions.has(k)) { const c = new SessionClient(app.url, app.entra.appOrigin); assert.equal((await c.signIn(owner)).status, 201); sessions.set(k, c); } return sessions.get(k).request(method, url, body); };
  const board = async (app, id) => (await as(app, "GET", `/api/v1/boards/${id}`)).body.board;
  const addColumn = async (app, b, column, extra = {}) => as(app, "POST", `/api/v1/boards/${b.id}/columns`, { expectedVersion: (await board(app, b.id)).version, column, ...extra });
  const refusedR7 = (res) => res.status === 400 && res.body?.error?.details?.reason === "mirror-not-available";

  before(async () => {
    issuer = await createTokenIssuer();
    owner = issuer.person("Owner Person", { admin: true });
    const fake = new FakeMongoClient();
    // Same database: `fixtures` may create Mirror columns (as data written before R7 or by a later release would be), `r7` is the
    // real R7 behaviour (testOnly: null), `off` has the Connect switch off.
    fixtures = await startEntraApp({ issuer, fake, features: { connectBoards: true }, testOnly: { mirrorConfig: true } });
    r7 = await startEntraApp({ issuer, fake, features: { connectBoards: true }, testOnly: null });
    off = await startEntraApp({ issuer, fake, features: { connectBoards: false }, testOnly: null });
    const ws = (await as(fixtures, "POST", "/api/v1/workspaces", { name: "Space" })).body.workspace;
    clients = (await as(fixtures, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Clients", columns: [{ key: "serial", label: "Client", type: "text", required: true }, { key: "value", label: "Value", type: "number" }] })).body.board;
    projects = (await as(fixtures, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Projects", columns: [{ key: "serial", label: "Project", type: "text", required: true }] })).body.board;
    assert.equal((await addColumn(fixtures, projects, { key: "client", label: "Client", type: "connect", link: { boardId: clients.id }, multiple: true })).status, 201);
    assert.equal((await addColumn(fixtures, projects, { key: "total", label: "Total", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } })).status, 201, "fixture: a stored Mirror column");
  });
  after(async () => { for (const a of [fixtures, r7, off]) await a?.close(); });

  test("the code constant is false (no environment variable); createApp refuses test-only options in production", () => {
    assert.equal(MIRROR_CONFIG_ENABLED, false);
    assert.doesNotMatch(read(SRC, "config", "index.js"), /[A-Z_]*MIRROR[A-Z_]*/, "no Mirror environment variable in the configuration");
    assert.doesNotMatch(read(SRC, "server.js"), /testOnly/, "server.js never passes test-only options");
    assert.throws(() => createApp({ environment: "production", testOnly: { mirrorConfig: true } }), /Test-only options/);
  });

  test("session API, switch ON: add column, board create, board PATCH (new / changed / converted to Mirror) and duplicate are refused 400 mirror-not-available", async () => {
    assert.ok(refusedR7(await addColumn(r7, projects, { key: "n", label: "N", type: "mirror", mirror: { via: "client", column: "serial", show: "count" } })), "add column");
    const ws = (await board(r7, projects.id)).workspaceId;
    const create = await as(r7, "POST", `/api/v1/workspaces/${ws}/boards`, { name: "Sales", columns: [{ key: "serial", label: "Deal", type: "text", required: true }, { key: "c", label: "C", type: "connect", link: { boardId: clients.id } }, { key: "m", label: "M", type: "mirror", mirror: { via: "c", column: "value", show: "sum" } }] });
    assert.ok(refusedR7(create), "board create with a Mirror column");
    const b = await board(r7, projects.id);
    const changed = b.columns.map((c) => (c.key === "total" ? { ...c, mirror: { ...c.mirror, show: "count" } } : c));
    assert.ok(refusedR7(await as(r7, "PATCH", `/api/v1/boards/${projects.id}`, { expectedVersion: b.version, columns: changed })), "changing a Mirror's settings");
    const added = [...b.columns, { key: "m2", label: "M2", type: "mirror", mirror: { via: "client", column: "serial", show: "list" } }];
    assert.ok(refusedR7(await as(r7, "PATCH", `/api/v1/boards/${projects.id}`, { expectedVersion: b.version, columns: added })), "a new Mirror through the board PATCH");
    const dup = b.columns.find((c) => c.key === "total");
    assert.ok(refusedR7(await addColumn(r7, projects, { ...dup, key: "total_copy", label: "Total copy" }, { copyFrom: "total" })), "duplicate of a Mirror column");
    const typeChange = await as(r7, "POST", `/api/v1/boards/${projects.id}/columns/serial/type`, { expectedVersion: b.version, type: "mirror" });
    assert.equal(typeChange.status, 400, "the column-type change route never converts to or from Mirror");
    assert.deepEqual((await board(r7, projects.id)).columns, b.columns, "nothing was written");
  });

  test("STORED Mirror columns stay exactly as they are: unrelated edits and a columns list that keeps them unchanged pass; they still read; they can be deleted", async () => {
    const b = await board(r7, projects.id);
    const stored = b.columns.find((c) => c.key === "total");
    const renamed = await as(r7, "PATCH", `/api/v1/boards/${projects.id}`, { expectedVersion: b.version, name: "Projects (renamed)", columns: b.columns });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body).slice(0, 200));
    assert.deepEqual(renamed.body.board.columns.find((c) => c.key === "total"), stored, "the stored Mirror column is untouched");
    const rec = (await as(r7, "POST", `/api/v1/boards/${clients.id}/records`, { values: { serial: "Acme", value: 7 } })).body.record;
    const p = (await as(r7, "POST", `/api/v1/boards/${projects.id}/records`, { values: { serial: "Alpha", client: [rec.id] } })).body.record;
    const rel = (await as(r7, "GET", `/api/v1/boards/${projects.id}/related?ids=${p.id}`)).body;
    assert.equal(rel.values[p.id].total, 7, "the stored Mirror keeps reading");
    const now = await board(r7, projects.id);
    const del = await as(r7, "DELETE", `/api/v1/boards/${projects.id}/columns/total?expectedVersion=${now.version}`);
    assert.equal(del.status, 200, "a stored Mirror can be deleted");
  });

  test("switch OFF: the 197f2d9 answer (Connect and Mirror switched off), not the R7 reason", async () => {
    const res = await addColumn(off, projects, { key: "n2", label: "N", type: "mirror", mirror: { via: "client", column: "serial", show: "count" } });
    assert.equal(res.status, 400);
    assert.match(res.body.error.message, /Connect and Mirror columns are switched off/);
    assert.equal(res.body.error.details?.reason, undefined);
  });

  test("other creation paths never make Mirror columns: token API is GET-only, imports take text / number / date, legacy import and the monday migration refuse or snapshot Mirror", () => {
    const ext = read(SRC, "routes", "external-api.js");
    assert.doesNotMatch(ext, /router\.(post|put|patch|delete)\(/, "token API: no write route");
    assert.match(read(SRC, "services", "import-job-service.js"), /COLUMN_TYPES = new Set\(\["text", "number", "date"\]\)/);
    assert.match(read(SRC, "migration", "legacy-import.js"), /c\.type === "connect" \|\| c\.type === "mirror"\)\) fail\(/);
    assert.match(read(SRC, "migration", "monday", "columns.js"), /c\.type === "mirror" \|\| c\.type === "lookup"\) \{[\s\S]{0,200}type: "text"/);
    assert.match(read(SRC, "integrations", "monday", "mapping.js"), /"mirror", "lookup"/, "monday sync maps Mirror as text");
    assert.match(read(SRC, "services", "board-schema-service.js"), /\["connect", "mirror"\]\.includes\(type\) \|\| \["connect", "mirror"\]\.includes\(column\.type\)\) throw invalid/);
  });

  test("UI: Add Column (registry, picker, chooser) never offers Mirror in R7; the column menu has no Duplicate for a Mirror while Connect is on", () => {
    const CT = require("../../site/assets/ColumnTypes.js");
    const ids = (ctx) => CT.list(ctx).map((d) => d.id);
    assert.ok(!ids({ relationsAvailable: true, hasConnectColumn: true }).includes("mirror"), "no mirrorConfig → no Mirror");
    assert.ok(ids({ relationsAvailable: true, hasConnectColumn: true }).includes("connect"));
    assert.ok(ids({ relationsAvailable: true, hasConnectColumn: true, mirrorConfig: true }).includes("mirror"), "Mirror v1 would set it");
    assert.match(read(SITE, "BoardModel.js"), /get mirrorConfigAvailable\(\)\{return false;\}/);
    assert.match(read(SITE, "ColumnPicker.js"), /type === "mirror" && \(model\.mirrorConfigAvailable !== true/);
    assert.match(read(SITE, "AppView.js"), /model\.mirrorConfigAvailable===true&&model\.board\.columns\.some/);
    assert.match(read(SITE, "ColumnMenu.js"), /c\.type === "mirror" && model\.connectOn === true && model\.mirrorConfigAvailable !== true/);
  });
});

describe("/related byte budget (doc 35 F4, D-35-7)", () => {
  const hex = (id) => id.toHexString();
  function world(rows = 40, nameLength = 400) {
    const target = { _id: new ObjectId(), workspaceId: new ObjectId(), name: "Clients", columns: [{ key: "serial", type: "text" }, { key: "note", type: "text" }], groups: [] };
    const host = { _id: new ObjectId(), workspaceId: new ObjectId(), name: "Orders", columns: [{ key: "serial", type: "text" }, { key: "client", type: "connect", multiple: true, link: { boardId: hex(target._id) } }, { key: "notes", type: "mirror", mirror: { via: "client", column: "note", show: "list" } }] };
    const linked = Array.from({ length: rows }, (_, i) => ({ _id: new ObjectId(), boardId: target._id, values: { serial: `C${i}-${"n".repeat(nameLength)}`, note: "x".repeat(nameLength) }, archived: false }));
    const hosts = linked.map((l, i) => ({ _id: new ObjectId(), boardId: host._id, values: { serial: `H${i}`, client: [hex(l._id)] } }));
    return { target, host, linked, hosts, docs: [...linked, ...hosts] };
  }
  const svc = (docs, budget) => { const s = new RelatedService({ repos: { records: W.fakeRecordsRepo(docs) }, access: null, relations: null }); if (budget) s.byteBudget = budget; return s; };
  const bytes = (x) => Buffer.byteLength(JSON.stringify(x));

  test("the default budget is 1 MB; under it nothing changes (no partial)", async () => {
    assert.equal(LIMITS.bytes, 1000000);
    const w = world(5, 20);
    const out = await svc(w.docs).resolve(W.fakeCtx([w.host, w.target]), w.host, w.hosts.map((h) => hex(h._id)));
    assert.deepEqual(out.partial, {});
    assert.equal(Object.keys(out.values).length, 5);
  });

  test("over the budget: whole rows in request order, each with its names, the rest left out with partial._rows = payload-limit; the response fits", async () => {
    const w = world(40, 400);
    const ids = w.hosts.map((h) => hex(h._id));
    const full = await svc(w.docs).resolve(W.fakeCtx([w.host, w.target]), w.host, ids);
    const budget = Math.floor(bytes(full) / 3);
    const out = await svc(w.docs, budget).resolve(W.fakeCtx([w.host, w.target]), w.host, ids);
    assert.ok(bytes(out) <= budget, `${bytes(out)} ≤ ${budget}`);
    assert.equal(out.partial._rows, "payload-limit");
    const kept = Object.keys(out.values);
    assert.ok(kept.length > 0 && kept.length < 40);
    assert.deepEqual(kept, ids.slice(0, kept.length), "a prefix of the requested rows");
    for (const id of kept) { assert.deepEqual(out.values[id], full.values[id]); const h = w.hosts.find((x) => hex(x._id) === id); for (const l of h.values.client) assert.deepEqual(out.linked.client[l], full.linked.client[l]); }
    assert.equal(Object.keys(out.linked.client).length, kept.length, "only the kept rows' names");
  });

  test("no restricted count leaks: a reader who can't open the linked board gets no payload-limit mark and the same restricted answer, whatever the hidden data's size", async () => {
    const small = world(40, 1), big = world(40, 4000);
    const hidden = (w) => svc(w.docs, 5000).resolve(W.fakeCtx([w.host, w.target], { visible: (b) => b.name === "Orders" }), w.host, w.hosts.map((h) => hex(h._id)));
    const [a, b] = [await hidden(small), await hidden(big)];
    assert.equal(a.partial._rows, undefined);
    assert.equal(b.partial._rows, undefined);
    assert.deepEqual(a.restricted, b.restricted);
    assert.equal(JSON.stringify(a.linked), JSON.stringify(b.linked));
  });
});
