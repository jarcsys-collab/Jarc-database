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
    // D-35-2 (doc 35 §9.3): exactly ONE Mirror environment variable, JARC_MIRROR_COLUMNS (scope only); the code gate is never read
    // from the environment, and no value of the variable can enable configuration while the constant is false (mirror-v1-scope).
    const config = read(SRC, "config", "index.js");
    assert.deepEqual([...new Set([...config.matchAll(/env(?:\.|\[["'])([A-Z0-9_]*MIRROR[A-Z0-9_]*)/g)].map((m) => m[1]))], ["JARC_MIRROR_COLUMNS"], "the only Mirror environment variable");
    assert.doesNotMatch(config, /MIRROR_CONFIG_ENABLED["'\]]*\s*[=:)]|env(?:\.|\[["'])MIRROR_CONFIG/, "the code gate is never an environment variable");
    for (const f of [read(SRC, "app.js"), read(SRC, "server.js"), read(SRC, "routes", "resources.js"), read(SRC, "services", "related-service.js")]) assert.doesNotMatch(f, /process\.env\.[A-Z_]*MIRROR|env\.JARC_MIRROR/, "no other file reads a Mirror variable");
    assert.doesNotMatch(read(SRC, "server.js"), /testOnly/, "server.js never passes test-only options");
  });

  test("testOnly guard: accepted ONLY with environment exactly \"test\" and NODE_ENV not production; no production code path passes it", () => {
    const opt = { mirrorConfig: true };
    // Every non-"test" environment, including mis-spellings and coercions (config.nodeEnv maps unknown NODE_ENV to "development").
    for (const environment of ["production", "development", undefined, null, "", "Test", "TEST", " test", "test ", "testing", "prod", "Production", 0, true, ["test"], { toString: () => "test" }]) {
      assert.throws(() => createApp({ environment, testOnly: opt }), /Test-only options/, String(environment));
    }
    // Wrong shapes, even in tests.
    for (const testOnly of [true, "yes", 1, [], { mirrorConfig: "true" }, { mirrorConfig: 1 }, { other: true }, { mirrorConfig: true, x: 1 }]) {
      assert.throws(() => createApp({ environment: "test", testOnly }), /Test-only options/, JSON.stringify(testOnly));
    }
    // NODE_ENV production (any case / spaces) refuses it even when a caller says "test".
    const saved = process.env.NODE_ENV;
    try {
      for (const v of ["production", "Production", " PRODUCTION ", "prod"]) { process.env.NODE_ENV = v; assert.throws(() => createApp({ environment: "test", testOnly: opt }), /Test-only options/, v); }
    } finally { if (saved === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved; }
    // config: a mis-spelled NODE_ENV never becomes "test".
    const { loadConfig } = (() => { try { return require("../src/config"); } catch { return {}; } })();
    if (typeof loadConfig === "function") for (const v of ["Test", "test ", "testing"]) { try { assert.notEqual(loadConfig({ NODE_ENV: v }).nodeEnv, "test", v); } catch (e) { if (e.code === "ERR_ASSERTION") throw e; } }
    // Scan: only app.js (the guard), routes/resources.js and services/related-service.js mention testOnly; no createApp call in
    // server code or scripts passes it.
    const files = [];
    const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith(".js")) files.push(p); } };
    walk(SRC); walk(path.join(__dirname, "..", "scripts"));
    const mentions = files.filter((f) => /testOnly/.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(SRC, f).split(path.sep).join("/")).sort();
    assert.deepEqual(mentions, ["app.js", "routes/resources.js", "services/related-service.js"]);
    for (const f of files) { const text = fs.readFileSync(f, "utf8"); for (const m of text.matchAll(/(?<!function )createApp\(\{([^)]*)/g)) assert.doesNotMatch(m[1], /testOnly/, f); }
    assert.match(read(SRC, "app.js"), /resourceRoutes\(\{[^)]*testOnly \}\)/, "app.js forwards it only to the resource routes");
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
    // Production 629315f added the external API's three RECORD write routes (records.write keys): they write cell values only,
    // never columns or boards, and never a Mirror cell (not in WRITABLE_TYPES). No other write route exists on the token API.
    const writeRoutes = [...ext.matchAll(/router\.(post|put|patch|delete)\("([^"]+)"/g)].map((m) => `${m[1].toUpperCase()} ${m[2]}`).sort();
    assert.deepEqual(writeRoutes, ["PATCH /records/:recordId", "POST /boards/:boardId/records", "POST /records/:recordId/archive"], "token API: record writes only");
    const writable = ext.match(/const WRITABLE_TYPES = new Set\(\[([^\]]*)\]\)/);
    assert.ok(writable && !/"mirror"/.test(writable[1]), "token API: never writes a Mirror cell");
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
  const svc = (docs, budget) => { const s = new RelatedService({ repos: { records: W.fakeRecordsRepo(docs) }, access: null, relations: null, broken: true }); if (budget) s.byteBudget = budget; return s; };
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

  // F6 (doc 35 §8): one oversized row never cuts the rows after it.
  function bigFirst({ normal = 20 } = {}) {
    const target = { _id: new ObjectId(), workspaceId: new ObjectId(), name: "Clients", columns: [{ key: "serial", type: "text" }, { key: "note", type: "text" }], groups: [] };
    const host = { _id: new ObjectId(), workspaceId: new ObjectId(), name: "Orders", columns: [{ key: "serial", type: "text" }, { key: "client", type: "connect", multiple: true, link: { boardId: hex(target._id) } }, { key: "notes", type: "mirror", mirror: { via: "client", column: "note", show: "list" } }] };
    const huge = Array.from({ length: 100 }, (_, i) => ({ _id: new ObjectId(), boardId: target._id, values: { serial: `${i}`.padEnd(10000, "s"), note: `${i}`.padEnd(10000, "n") }, archived: false }));
    const small = Array.from({ length: normal }, (_, i) => ({ _id: new ObjectId(), boardId: target._id, values: { serial: `Client ${i}`, note: `note ${i}` }, archived: false }));
    const hosts = [{ _id: new ObjectId(), boardId: host._id, values: { serial: "BIG", client: huge.map((d) => hex(d._id)) } }, ...small.map((d, i) => ({ _id: new ObjectId(), boardId: host._id, values: { serial: `H${i}`, client: [hex(d._id)] } }))];
    return { target, host, hosts, docs: [...huge, ...small, ...hosts] };
  }

  test("F6: a row of 100 links × 10,000-character values now FITS thanks to the display caps (marked), and every following row is returned", async () => {
    const w = bigFirst();
    const ids = w.hosts.map((h) => hex(h._id));
    const out = await svc(w.docs).resolve(W.fakeCtx([w.host, w.target]), w.host, ids);
    assert.ok(bytes(out) <= LIMITS.bytes, `${bytes(out)} bytes`);
    assert.equal(out.rowsUnavailable, undefined);
    assert.equal(out.partial._rows, undefined, "nothing was cut");
    assert.deepEqual(Object.keys(out.values), ids, "the big row and every following row");
    assert.equal(out.listTruncated[ids[0]].notes.total, 100, "its list is capped for display and says so");
    for (const id of ids.slice(1)) assert.equal(out.values[id].notes.length, 1);
  });

  test("F6: a row that can't fit even alone is unavailable (no data); every following row is returned, no rows cut", async () => {
    const w = bigFirst();
    const ids = w.hosts.map((h) => hex(h._id));
    const budget = 20000; // smaller than the big row even after the caps (100 names × ~200 chars), larger than all the others together
    const out = await svc(w.docs, budget).resolve(W.fakeCtx([w.host, w.target]), w.host, ids);
    assert.ok(bytes(out) <= budget, `${bytes(out)} bytes`);
    assert.deepEqual(out.rowsUnavailable, [ids[0]], "only the oversized row");
    assert.equal(out.values[ids[0]], undefined, "no data for it");
    assert.equal(out.partial._rows, undefined, "nothing else was cut");
    assert.deepEqual(Object.keys(out.values), ids.slice(1), "all following rows");
    assert.deepEqual(await svc(w.docs, budget).resolve(W.fakeCtx([w.host, w.target]), w.host, ids), out, "a retry answers the same");
  });

  test("F6: a row that fits alone but not in what is left is skipped (cut, asked again) and later rows still go in", async () => {
    const w = world(20, 50);
    const ids = w.hosts.map((h) => hex(h._id));
    // Row 15 gets 30 more links (≈ 14 KB, far under the budget alone).
    const extra = Array.from({ length: 30 }, () => ({ _id: new ObjectId(), boardId: w.target._id, values: { serial: "e".repeat(200), note: "f".repeat(200) }, archived: false }));
    w.hosts[15].values.client.push(...extra.map((d) => hex(d._id)));
    const docs = [...w.docs, ...extra];
    const unbounded = await svc(docs, Infinity).resolve(W.fakeCtx([w.host, w.target]), w.host, ids);
    // 2,000 B short of everything: rows 0–14 (≈ 3.4 KB) fit, row 15 no longer fits in what is left, rows 16–19 (< 1 KB) do.
    const budget = Buffer.byteLength(JSON.stringify(unbounded)) - 2000;
    const out = await svc(docs, budget).resolve(W.fakeCtx([w.host, w.target]), w.host, ids);
    assert.ok(bytes(out) <= budget);
    assert.equal(out.partial._rows, "payload-limit");
    assert.equal(out.rowsUnavailable, undefined, "it fits alone: cut, not unavailable");
    assert.equal(out.values[ids[15]], undefined, "row 15 skipped");
    assert.deepEqual(Object.keys(out.values), ids.filter((_, i) => i !== 15), "rows after it are still returned");
    for (const d of extra) assert.equal(out.linked.client[hex(d._id)], undefined, "none of the skipped row's names");
    assert.deepEqual(out.omitted, [ids[15]], "continuation: the cut row's ID, so the browser asks for it again");
  });

  test("F6 switch off (broken: false): no budget at all — the response is exactly as before", async () => {
    const w = bigFirst({ normal: 2 });
    const s = new RelatedService({ repos: { records: W.fakeRecordsRepo(w.docs) }, access: null, relations: null, broken: false });
    const out = await s.resolve(W.fakeCtx([w.host, w.target]), w.host, w.hosts.map((h) => hex(h._id)));
    assert.ok(bytes(out) > LIMITS.bytes);
    assert.equal(out.rowsUnavailable, undefined);
    assert.equal(out.partial._rows, undefined);
  });

  test("F6: restricted data is never measured — an oversized hidden row gives the same answer as a small one (no rowsUnavailable, no cut)", async () => {
    const big = bigFirst({ normal: 3 }), small = world(4, 1);
    const hidden = async (w) => svc(w.docs).resolve(W.fakeCtx([w.host, w.target], { visible: (b) => b.name === "Orders" }), w.host, w.hosts.map((h) => hex(h._id)));
    const [a, b] = [await hidden(big), await hidden(small)];
    for (const o of [a, b]) { assert.equal(o.rowsUnavailable, undefined); assert.equal(o.partial._rows, undefined); assert.deepEqual(o.restricted.sort(), ["client", "notes"]); assert.deepEqual(o.linked, {}); }
  });

  test("F6 UI: rowsUnavailable rows show as partial ('payload-limit') and are not asked again as cut", () => {
    const model = read(SITE, "BoardModel.js"), view = read(SITE, "AppView.js");
    assert.match(model, /tooLarge\.has\(String\(id\)\)\?\{tooLarge:true\}/);
    assert.match(model, /if\(hit\.tooLarge\)return "payload-limit";/);
    assert.match(model, /!hit\.cut&&!hit\.tooLarge&&/);
    assert.match(view, /"payload-limit":"Too much linked data in this row to show here"/);
  });

  // Owner requirement (aggregates, 2026-12-01): each record resolved completely or not at all; two distinct counts.
  function aggWorld(perRecord) {
    const target = { _id: new ObjectId(), workspaceId: new ObjectId(), name: "Clients", columns: [{ key: "serial", type: "text" }, { key: "amount", type: "number" }], groups: [] };
    const host = { _id: new ObjectId(), workspaceId: new ObjectId(), name: "Orders", columns: [{ key: "serial", type: "text" }, { key: "client", type: "connect", multiple: true, link: { boardId: hex(target._id) } }, { key: "total", type: "mirror", mirror: { via: "client", column: "amount", show: "sum" } }, { key: "n", type: "mirror", mirror: { via: "client", column: "amount", show: "count" } }] };
    const linked = [], hosts = [];
    perRecord.forEach((count, i) => {
      const mine = Array.from({ length: count }, () => ({ _id: new ObjectId(), boardId: target._id, values: { serial: "c", amount: 1 }, archived: false }));
      linked.push(...mine);
      hosts.push({ _id: new ObjectId(), boardId: host._id, values: { serial: `H${i}`, client: mine.map((d) => hex(d._id)) } });
    });
    return { target, host, linked, hosts, docs: [...linked, ...hosts] };
  }

  test("aggregates: a cell over 100 links is INCOMPLETE for that record (no sum / count shown), other records complete", async () => {
    const w = aggWorld([101, 2, 3]);
    const ids = w.hosts.map((h) => hex(h._id));
    const out = await svc(w.docs).resolve(W.fakeCtx([w.host, w.target]), w.host, ids);
    assert.deepEqual(out.incomplete, { [ids[0]]: { client: "cell-limit", total: "cell-limit", n: "cell-limit" } });
    assert.deepEqual(out.values[ids[0]], {}, "no partial sum / count presented");
    assert.equal(out.values[ids[1]].total, 2);
    assert.equal(out.values[ids[2]].total, 3);
    assert.equal(out.partial.total, "cell-limit", "column-level mark kept");
  });

  test("aggregates: the 10,000-ID bound never splits a record — the record that doesn't fit is incomplete whole, later records still resolve", async () => {
    const counts = [...Array(100).fill(100), 50, 1]; // 10,000 IDs for the first 100 records; record 100 (50 more) doesn't fit; record 101 (1) doesn't either
    const w = aggWorld(counts);
    const ids = w.hosts.map((h) => hex(h._id));
    const out = await svc(w.docs).resolve(W.fakeCtx([w.host, w.target]), w.host, ids);
    for (let i = 0; i < 100; i += 1) { assert.equal(out.values[ids[i]].total, 100, `record ${i} complete`); assert.equal(out.incomplete?.[ids[i]], undefined); }
    for (const i of [100, 101]) { assert.deepEqual(out.values[ids[i]], {}, `record ${i}: no partial aggregate`); assert.equal(out.incomplete[ids[i]].total, "linked-limit"); }
    // A record whose links are all already requested by earlier records costs nothing and resolves.
    const shared = aggWorld([...Array(100).fill(100)]);
    shared.hosts.push({ _id: new ObjectId(), boardId: shared.host._id, values: { serial: "dup", client: shared.hosts[0].values.client } });
    const sh = await svc([...shared.docs, shared.hosts.at(-1)]).resolve(W.fakeCtx([shared.host, shared.target]), shared.host, shared.hosts.map((h) => hex(h._id)));
    assert.equal(sh.values[hex(shared.hosts.at(-1)._id)].total, 100);
  });

  test("aggregates: count Mirrors carry linkedRecords and nonEmptyValues separately (resolving, authorized links only)", async () => {
    const w = aggWorld([4]);
    w.linked[0].values.amount = ""; // empty value
    w.linked[1].archived = true;    // not a resolving link for aggregates
    w.hosts[0].values.client.push(hex(new ObjectId())); // a deleted record: not a linked record
    const id = hex(w.hosts[0]._id);
    const out = await svc(w.docs).resolve(W.fakeCtx([w.host, w.target]), w.host, [id]);
    assert.deepEqual(out.counts[id], { n: { linkedRecords: 3, nonEmptyValues: 2 } });
    assert.equal(out.values[id].n, 2, "the stored show: count keeps its meaning (non-empty values)");
    const hidden = await svc(w.docs).resolve(W.fakeCtx([w.host, w.target], { visible: (b) => b.name === "Orders" }), w.host, [id]);
    assert.equal(hidden.counts, undefined, "no counts for a reader who can't open the linked board");
    assert.equal(hidden.incomplete, undefined);
  });

  test("aggregates: restricted data never sets incomplete marks — a hidden cell over 100 links looks like any hidden cell", async () => {
    const big = aggWorld([150]), small = aggWorld([1]);
    const run = (w) => svc(w.docs).resolve(W.fakeCtx([w.host, w.target], { visible: (b) => b.name === "Orders" }), w.host, [hex(w.hosts[0]._id)]);
    const [a, b] = [await run(big), await run(small)];
    for (const o of [a, b]) { assert.equal(o.incomplete, undefined); assert.deepEqual(o.partial, {}); assert.deepEqual(o.restricted.sort(), ["client", "n", "total"]); }
  });

  test("aggregates UI: incomplete keys show the partial mark (never a value as complete); a count names both counts", () => {
    const model = read(SITE, "BoardModel.js"), view = read(SITE, "AppView.js");
    assert.match(model, /if\(hit\.incomplete&&Object\.hasOwn\(hit\.incomplete,key\)\)return String\(hit\.incomplete\[key\]\);/);
    assert.match(model, /!\(hit\.incomplete&&Object\.hasOwn\(hit\.incomplete,key\)\)/);
    assert.match(model, /relatedCounts\(row,key\)/);
    assert.match(view, /Non-empty values: \$\{Number\(counts\.nonEmptyValues\)\|\|0\} · Linked records: \$\{Number\(counts\.linkedRecords\)\|\|0\}/);
    assert.match(model, /Array\.isArray\(r\.omitted\)/, "omitted rows are asked for again");
  });

  // Owner requirement (display truncation, 2026-12-01): presentation only, never feeding an aggregate.
  function listWorld({ links = 100, noteChars = 300, nameChars = 20 } = {}) {
    const target = { _id: new ObjectId(), workspaceId: new ObjectId(), name: "Clients", columns: [{ key: "serial", type: "text" }, { key: "note", type: "text" }, { key: "amount", type: "number" }], groups: [] };
    const host = { _id: new ObjectId(), workspaceId: new ObjectId(), name: "Orders", columns: [{ key: "serial", type: "text" }, { key: "client", type: "connect", multiple: true, link: { boardId: hex(target._id) } },
      { key: "notes", type: "mirror", mirror: { via: "client", column: "note", show: "list" } }, { key: "total", type: "mirror", mirror: { via: "client", column: "amount", show: "sum" } }, { key: "n", type: "mirror", mirror: { via: "client", column: "note", show: "count" } }] };
    const linked = Array.from({ length: links }, (_, i) => ({ _id: new ObjectId(), boardId: target._id, values: { serial: `${i}`.padEnd(nameChars, "x"), note: `${i}`.padEnd(noteChars, "n"), amount: 1 }, archived: false }));
    const h = { _id: new ObjectId(), boardId: host._id, values: { serial: "H", client: linked.map((d) => hex(d._id)) } };
    return { target, host, linked, h, docs: [...linked, h] };
  }

  test("display truncation: a long Mirror list is capped per cell with { shown, total } (authorized items only); sum and count use the COMPLETE resolution", async () => {
    const w = listWorld();
    const id = hex(w.h._id);
    const out = await svc(w.docs).resolve(W.fakeCtx([w.host, w.target]), w.host, [id]);
    const shown = out.values[id].notes;
    assert.ok(Buffer.byteLength(JSON.stringify(shown)) <= LIMITS.listCellBytes);
    assert.deepEqual(out.listTruncated[id].notes, { shown: shown.length, total: 100, shortened: false });
    assert.ok(shown.length < 100);
    assert.equal(out.values[id].total, 100, "the sum covers all 100 linked records, not the displayed ones");
    assert.equal(out.values[id].n, 100, "the count too");
    assert.deepEqual(out.counts[id].n, { linkedRecords: 100, nonEmptyValues: 100 });
    assert.equal(out.incomplete, undefined, "a display cap is not incompleteness");
  });

  test("display truncation: an over-long item or name is shortened and marked (neutral 'more…' when nothing is left out); restricted readers get no marks", async () => {
    const w = listWorld({ links: 2, noteChars: 5000, nameChars: 1000 });
    const id = hex(w.h._id);
    const out = await svc(w.docs).resolve(W.fakeCtx([w.host, w.target]), w.host, [id]);
    assert.ok(out.values[id].notes.every((t) => t.length <= LIMITS.listItemChars + 1 && t.endsWith("…")));
    assert.deepEqual(out.listTruncated[id].notes, { shown: 2, total: 2, shortened: true });
    for (const d of w.linked) { const n = out.linked.client[hex(d._id)]; assert.equal(n.truncated, true); assert.equal(n.name.length, LIMITS.nameChars + 1); }
    const hidden = await svc(w.docs).resolve(W.fakeCtx([w.host, w.target], { visible: (b) => b.name === "Orders" }), w.host, [id]);
    assert.equal(hidden.listTruncated, undefined);
    assert.deepEqual(hidden.linked, {});
  });

  test("display truncation UI: '+N more' from authorized counts, neutral 'more…' otherwise, CSV marks it; never an aggregate input", () => {
    const view = read(SITE, "AppView.js"), model = read(SITE, "BoardModel.js"), ctl = read(SITE, "AppController.js");
    assert.match(view, /\$\{more\?`\+\$\{more\} more`:"more…"\}/);
    assert.match(model, /relatedListTruncated\(row,key\)/);
    assert.match(ctl, /\[\+\$\{cut\.total-cut\.shown\} more\]/);
    const src = read(SRC, "services", "related-service.js");
    assert.match(src, /const value = RelatedService\.summarise\([^;]*;\s*out\.values\[rid\]\[key\] = Array\.isArray\(value\) && this\.brokenState \? RelatedService\.capList/, "the cap is applied after summarise");
  });

  test("Mirror columns can't be filtered, sorted, faceted or searched (server and, with Connect on, the browser)", () => {
    const RF = require("../src/domain/record-filter");
    const board = { columns: [{ key: "serial", type: "text" }, { key: "client", type: "connect", link: { boardId: "a".repeat(24) } }, { key: "m", type: "mirror", mirror: { via: "client", column: "x", show: "list" } }] };
    assert.throws(() => RF.filterForBoard({ op: "and", rules: [{ key: "m", cmp: "contains", values: ["a"] }] }, board), /can't be filtered/);
    assert.ok(!RF.orderByForBoard([{ key: "m", dir: "asc" }], board).some((o) => o.key === "m"), "the server never sorts by a Mirror");
    assert.ok(!require("../src/services/search-service").SEARCHABLE_TYPES.has("mirror"));
    assert.ok(!require("../src/services/record-search-index").SEARCHABLE_TYPES.has("mirror"));
    const model = read(SITE, "BoardModel.js"), menu = read(SITE, "ColumnMenu.js"), view = read(SITE, "AppView.js"), ctl = read(SITE, "AppController.js");
    assert.match(model, /mirrorQueryOff\(column\)\{return this\.connectOn===true&&column\?\.type==="mirror";\}/);
    assert.match(menu, /this\.can\(c, "sort"\) && !model\.mirrorQueryOff\?\.\(c\)/);
    assert.match(menu, /!this\.can\(c, "filter"\) \|\| model\.mirrorQueryOff\?\.\(c\)/);
    // Sort dialog (T3, multi-level since 629315f): it lists model.sortableColumns, which never contains a Mirror (stricter than R7's
    // "while Connect is on").
    assert.match(view, /const cols=model\.sortableColumns,/, "Sort dialog");
    assert.match(model, /get sortableColumns\(\)\{return \(this\.board\?\.columns\|\|\[\]\)\.filter\(\(c\)=>c\.type!=="group"&&c\.type!=="mirror"\);\}/, "Sort dialog: no Mirror");
    assert.match(view, /const cols=model\.board\.columns\.filter\(\(c\)=>c\.type!=="mirror"\)/, "view filter builder (no Mirror)");
    assert.match(ctl, /Mirror columns can't be sorted/);
    assert.match(ctl, /Mirror columns can't be filtered/);
    assert.match(model, /get groupByColumns\(\)\{return this\.board\.columns\.filter\(\(c\)=>\["status","priority","owner","checkbox"\]/, "no group by / facets on Mirror");
    // m-3 (review 32b): saved views and filter rules on a Mirror get the same safe refusal (no records under the view's name), and a
    // saved sort on a Mirror isn't applied, while Connect is on.
    assert.match(model, /if\(this\.connectOn===true\)\{const mirror=\(keys,scope\)=>\{const key=keys\.find\(\(k\)=>rel\.get\(k\)\?\.type==="mirror"\);return key\?\{state:"refused",scope,key,label:String\(rel\.get\(key\)\.label\|\|key\),reason:"mirror"\}:null;\}/);
    assert.match(model, /this\.sortKey=view\.sortKey&&!this\.mirrorQueryOff\?\.\(/);
    assert.match(view, /access\.reason==="mirror"\?"a Mirror column, which can't be filtered"/);
    assert.match(view, /You can't filter by “\$\{label\}”: it's a Mirror column\./);
    // m-2: shortened linked names are marked in CSV (search / sort use the shortened text, which ends with "…"; doc 25 G-15).
    assert.match(ctl, /field\.type==="connect"&&m\.connectOn&&\(m\.valueList\?\.\(row\[field\.key\]\)\|\|\[\]\)\.some\(\(id\)=>m\.linkedName\?\.\(id\)\?\.truncated\)\)text=`\$\{text\}\$\{text\?" ":""\}\[shortened\]`/);
  });

  // I-1 (review 32b, probe P3): rows that each fit alone but not with the omitted list must never cycle.
  test("I-1: every follow-up returns at least one row (kept or unavailable); the loop ends within N rounds; the budget is strict", () => {
    const s = new RelatedService({ repos: null, access: null, broken: true });
    const build = (order, pads) => ({ linked: { c1: {} }, values: Object.fromEntries(order.map((id) => [id, { m: "y".repeat(pads.get(id)) }])), restricted: [], unavailable: [], unavailableReasons: {}, partial: {} });
    let seed = 7; const rnd = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
    const cases = [];
    for (const N of [3, 4, 6, 10, 30]) for (let pad = 1500; pad < 2000; pad += 37) cases.push({ N, budget: 2000, pad: () => pad });
    for (let i = 0; i < 400; i += 1) { const budget = 600 + Math.floor(rnd() * 3000); cases.push({ N: 2 + Math.floor(rnd() * 20), budget, pad: () => Math.floor(rnd() * budget * 1.2) }); }
    for (const { N, budget, pad } of cases) {
      s.byteBudget = budget;
      const rows = Array.from({ length: N }, () => ({ _id: new ObjectId(), values: { c1: [] } }));
      const pads = new Map(rows.map((r) => [hex(r._id), pad()]));
      let wanted = rows.map((r) => hex(r._id)), rounds = 0;
      while (wanted.length) {
        rounds += 1;
        const out = s.fitBudget(build(wanted, pads), wanted, rows.filter((r) => wanted.includes(hex(r._id))));
        assert.ok(bytes(out) <= budget, `strict budget: ${bytes(out)} > ${budget}`);
        const done = Object.keys(out.values).length + (out.rowsUnavailable || []).length;
        if (budget >= 300 + wanted.length * 27) assert.ok(done >= 1, `round ${rounds} returned a row (N ${N}, budget ${budget})`);
        const next = (out.omitted || []).filter((id) => wanted.includes(id));
        assert.ok(next.length < wanted.length);
        wanted = next;
      }
      assert.ok(rounds <= N, `${rounds} rounds for ${N} rows`);
    }
  });

  test("I-1: the browser re-requests an omitted row at most RELATED_RETRIES times, then marks it unavailable", () => {
    const model = read(SITE, "BoardModel.js");
    assert.match(model, /static RELATED_RETRIES=3;/);
    assert.match(model, /const n=\(retries\.get\(id\)\|\|0\)\+1;retries\.set\(id,n\);if\(n>BoardModel\.RELATED_RETRIES\)\{const hit=s\.values\.get\(id\);if\(hit\)\{hit\.cut=false;hit\.tooLarge=true;\}/);
    assert.match(model, /if\(Object\.hasOwn\(r\.values\|\|\{\},id\)\)retries\.delete\(id\)/, "a returned row resets its count");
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
