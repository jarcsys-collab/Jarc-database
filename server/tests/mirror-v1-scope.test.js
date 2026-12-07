// D-35-2 (doc 35 §9.3): JARC_MIRROR_COLUMNS = unset (read) | off | workspaces:<id,…> | on. Config parsing; the code gate
// (MIRROR_CONFIG_ENABLED) always wins; Mirror configuration per mode, from STORED host / linked board workspaces (board moves and
// Connect retargeting included); /related per mode with restricted first (no oracle about scope); off as the emergency stop
// (values gone on the next request, stored columns untouched, deletes allowed); unset byte-identical to 4c9dfe0.
// Real app (Entra sign-in, fake MongoDB, role_based) plus service-level runs; synthetic people and data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { ObjectId } = require("mongodb");
const { startApp, SessionClient } = require("./helpers");
const { FakeMongoClient } = require("./support/fake-mongo");
const { createTokenIssuer } = require("./support/entra-tokens");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase } = require("../src/db/bootstrap");
const { createDataLayer } = require("../src/data-layer");
const { MemoryFileStore } = require("../src/files/file-store");
const { parseMirrorColumns, normalizeMirrorColumns, loadConfig } = require("../src/config");
const { createApp } = require("../src/app");
const NEW = require("../src/services/related-service");
const W = require("./support/connect-cleanup-world");

const SRC = path.join(__dirname, "..", "src");
const hexOf = (n) => n.toString(16).padStart(24, "0");
const REFUSED = (res) => res.status === 400 && res.body?.error?.details?.reason === "mirror-not-available";

describe("JARC_MIRROR_COLUMNS parsing (config/index.js)", () => {
  test("valid values", () => {
    assert.deepEqual(parseMirrorColumns(undefined), { mode: "read", workspaceIds: [] });
    assert.deepEqual(parseMirrorColumns(""), { mode: "read", workspaceIds: [] }, "empty = unset, like every other switch");
    assert.deepEqual(parseMirrorColumns("read"), parseMirrorColumns(undefined), "the literal default (doc 35 §9.3 rollback) = unset");
    assert.deepEqual(loadConfig({ JARC_MIRROR_COLUMNS: "read" }).mirrorColumns, loadConfig({}).mirrorColumns);
    assert.deepEqual(parseMirrorColumns("off"), { mode: "off", workspaceIds: [] });
    assert.deepEqual(parseMirrorColumns("on"), { mode: "on", workspaceIds: [] });
    const ten = Array.from({ length: 10 }, (_, i) => hexOf(i + 1));
    assert.deepEqual(parseMirrorColumns(`workspaces:${ten.join(",")}`), { mode: "workspaces", workspaceIds: ten });
    assert.deepEqual(loadConfig({ JARC_MIRROR_COLUMNS: `workspaces:${hexOf(7)}` }).mirrorColumns, { mode: "workspaces", workspaceIds: [hexOf(7)] });
    assert.deepEqual(loadConfig({}).mirrorColumns.mode, "read");
  });

  test("everything else stops startup: upper case, spaces, empty / malformed / duplicate / more than 10 IDs", () => {
    const eleven = Array.from({ length: 11 }, (_, i) => hexOf(i + 1)).join(",");
    for (const v of ["READ", "Read", " read", "read ", "OFF", "On", "ON", " off", "off ", "o ff", "true", "false", "1", "workspaces", "workspaces:", "Workspaces:" + hexOf(1), "workspaces: " + hexOf(1),
      `workspaces:${hexOf(1)},`, `workspaces:,${hexOf(1)}`, `workspaces:${hexOf(1)}, ${hexOf(2)}`, `workspaces:${hexOf(1)},${hexOf(1)}`, `workspaces:${hexOf(1).toUpperCase().replace(/0/g, "A")}`,
      `workspaces:${"A".repeat(24)}`, `workspaces:${"g".repeat(24)}`, `workspaces:${"a".repeat(23)}`, `workspaces:${"a".repeat(25)}`, `workspaces:${eleven}`, `workspaces:${hexOf(1)};${hexOf(2)}`, `workspaces:${hexOf(1)}\n`, "on\t"]) {
      assert.throws(() => parseMirrorColumns(v), /JARC_MIRROR_COLUMNS/, JSON.stringify(v));
      assert.throws(() => loadConfig({ JARC_MIRROR_COLUMNS: v }), /JARC_MIRROR_COLUMNS/, JSON.stringify(v));
    }
    for (const o of [{ mode: "ON" }, { mode: "workspaces", workspaceIds: [] }, { mode: "workspaces", workspaceIds: [hexOf(1), hexOf(1)] }, { mode: "on", workspaceIds: [hexOf(1)] }, { mode: "on", extra: 1 }, "on", []]) {
      assert.throws(() => normalizeMirrorColumns(o), Error, JSON.stringify(o));
      assert.throws(() => createApp({ environment: "test", mirrorColumns: o }), Error, JSON.stringify(o));
    }
    // Startup log: the mode only, never IDs.
    const server = fs.readFileSync(path.join(SRC, "server.js"), "utf8");
    assert.match(server, /Mirror columns: \$\{config\.mirrorColumns\.mode\}/);
    assert.doesNotMatch(server, /mirrorColumns\.workspaceIds/);
  });

  test("the code gate wins: with MIRROR_CONFIG_ENABLED false no value enables configuration", () => {
    assert.equal(NEW.MIRROR_CONFIG_ENABLED, false);
    for (const v of [undefined, "off", "on", `workspaces:${hexOf(1)}`]) {
      assert.equal(new NEW.RelatedService({ repos: {}, access: {}, mirrorColumns: parseMirrorColumns(v) }).configurable, false, String(v));
      assert.equal(new NEW.RelatedService({ repos: {}, access: {}, mirrorConfig: true, mirrorColumns: parseMirrorColumns(v) }).configurable, v === "on" || String(v).startsWith("workspaces"), `${v} with the gate on (tests only)`);
    }
  });
});

// Review of bdfdc9e: a service built as a future release would be (code gate on, an explicit on / workspaces scope from the
// configuration, NO testOnly.mirrorChecks) runs the Mirror v1 checks: never the prototype rules. Service level, in-memory fakes.
describe("future-release configuration always runs the Mirror v1 checks", () => {
  const HOST = hexOf(901), T = hexOf(902), WSH = hexOf(903), WST = hexOf(904);
  const boards = new Map([
    [HOST, { _id: HOST, workspaceId: WSH, columns: [] }],
    [T, { _id: T, workspaceId: WST, columns: [{ key: "serial", type: "text" }, { key: "value", type: "number" }, { key: "docs", type: "files" }, { key: "copy", type: "mirror" }, { key: "link", type: "connect" }] }]]);
  const context = ({ configure = true } = {}) => ({ mode: "session", async visibility() {},
    async boards(list) { return new Map(list.filter((id) => boards.has(id)).map((id) => [id, boards.get(id)])); },
    can: (cap, b) => [require("../src/auth/capabilities").CAP.BOARD_VIEW, require("../src/auth/capabilities").CAP.RECORD_VIEW].includes(cap) && Boolean(b),
    async canBoard(cap, id) { return configure && cap === require("../src/auth/capabilities").CAP.MIRROR_CONFIGURE && String(id) === HOST; } });
  const stored = [{ key: "serial", type: "text" }, { key: "client", type: "connect", link: { boardId: T }, multiple: true }];
  const tryAdd = async (svc, column, show, ctx = context()) => {
    const final = [...stored, { key: "m", label: "M", type: "mirror", mirror: { via: "client", column, show } }];
    try { await svc.checkColumns(ctx, final, stored, { host: { boardId: HOST }, final }); return null; } catch (e) { return { status: e.status ?? e.statusCode, reason: e.details?.reason }; }
  };
  for (const scope of [{ mode: "on", workspaceIds: [] }, { mode: "workspaces", workspaceIds: [WSH, WST] }]) {
    test(`mirrorConfig true + ${scope.mode} (no mirrorChecks): Files source, Mirror of a Mirror, Connect source, missing source and a host without mirror.configure are refused`, async () => {
      const svc = new NEW.RelatedService({ repos: {}, access: {}, mirrorConfig: true, mirrorColumns: scope });
      assert.equal(svc.mirrorChecks, true, "the checks are on");
      assert.equal(await tryAdd(svc, "value", "sum"), null, "a valid Mirror is accepted");
      assert.deepEqual(await tryAdd(svc, "docs", "list"), { status: 400, reason: "source-type" });
      assert.deepEqual(await tryAdd(svc, "copy", "list"), { status: 400, reason: "source-type" });
      assert.deepEqual(await tryAdd(svc, "link", "count"), { status: 400, reason: "source-type" });
      assert.deepEqual(await tryAdd(svc, "gone", "list"), { status: 400, reason: "source-missing" });
      assert.equal((await tryAdd(svc, "value", "sum", context({ configure: false })))?.status, 403);
      assert.equal(svc.strictSources, false, "strict stays off");
    });
  }
  test("only the legacy fixture fallback (mirrorConfig true, NO scope given) keeps the prototype rules", async () => {
    const legacy = new NEW.RelatedService({ repos: {}, access: {}, mirrorConfig: true });
    assert.equal(legacy.mirrorChecks, false);
    assert.equal(await tryAdd(legacy, "docs", "list"), null);
    assert.equal(new NEW.RelatedService({ repos: {}, access: {}, mirrorColumns: { mode: "on" } }).mirrorChecks, false, "code gate off: no configuration at all");
  });
});

describe("routes: Mirror scope per mode", () => {
  let issuer, fake, apps, P, ids, ws, b, record, host2, rec2;
  const sessions = new Map();
  const as = async (app, p, method, url, body) => {
    const k = `${app.url}|${p.oid}`;
    if (!sessions.has(k)) { const c = new SessionClient(app.url, app.entra.appOrigin); assert.equal((await c.signIn(p)).status, 201); sessions.set(k, c); }
    return sessions.get(k).request(method, url, body);
  };
  // startEntraApp (tests/helpers.js) plus the mirrorColumns option.
  const start = async (options) => {
    const { createEntraVerifier } = require("../src/auth/entra-token");
    const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
    await connection.connect();
    await ensureDatabase(connection.db);
    const logger = { errors: [], error(...args) { this.errors.push(args.map(String).join(" ")); } };
    const dataLayer = createDataLayer({ connection, logger, fileStore: new MemoryFileStore(), environment: "test" });
    const entra = issuer.config, verify = createEntraVerifier({ ...entra, keySet: issuer.keySet });
    const started = await startApp({ dataLayer, auth: { mode: "entra", entra, verify }, logger, features: { connectBoards: true }, ...options });
    return { ...started, db: connection.db, entra };
  };
  const doc = async (id) => prodDb().collection("boards").findOne({ _id: new ObjectId(id) });
  const prodDb = () => apps.on.db;
  const version = async (id) => (await doc(id)).version;
  const addColumn = async (app, p, id, column) => as(app, p, "POST", `/api/v1/boards/${id}/columns`, { expectedVersion: await version(id), column });
  const related = async (app, p, boardId, recId) => (await as(app, p, "GET", `/api/v1/boards/${boardId}/related?ids=${recId}`)).body;
  const connect = (key, boardId) => ({ key, label: key, type: "connect", link: { boardId }, multiple: true });
  const mirror = (key, via) => ({ key, label: "M", type: "mirror", mirror: { via, column: "value", show: "sum" } });

  before(async () => {
    issuer = await createTokenIssuer();
    fake = new FakeMongoClient();
    P = { owner: issuer.person("Owner Person", { admin: true }), editor: issuer.person("Editor Person"), reader: issuer.person("Reader Person") };
    // on: the fixture path (testOnly mirrorConfig, no scope given → on). The others name the scope.
    apps = { on: await start({}) };
    const mkws = async (name) => (await as(apps.on, P.owner, "POST", "/api/v1/workspaces", { name })).body.workspace;
    ws = {};
    for (const k of ["A", "B", "C", "D", "E", "F"]) ws[k] = await mkws(`Space ${k}`);
    // Listed: A (hosts), B (targets), E (a private listed workspace). Not listed: C (targets), D (private), F (hosts).
    const listed = { mode: "workspaces", workspaceIds: [ws.A.id, ws.B.id, ws.E.id] };
    apps.read = await start({ mirrorColumns: { mode: "read" } });
    apps.off = await start({ mirrorColumns: { mode: "off" } });
    apps.ws = await start({ mirrorColumns: listed });
    apps.wsChecks = await start({ mirrorColumns: listed, testOnly: { mirrorConfig: true, mirrorChecks: true } });
    apps.prodOn = await start({ mirrorColumns: { mode: "on" }, testOnly: null }); // the code gate as in production
    apps.prodWs = await start({ mirrorColumns: listed, testOnly: null });
    // As a future release would run (code gate on via the existing testOnly fixture, explicit scope, no mirrorChecks key).
    apps.onExplicit = await start({ mirrorColumns: { mode: "on" } });
    apps.readLiteral = await start({ mirrorColumns: parseMirrorColumns("read") });
    ids = new Map();
    for (const p of Object.values(P)) ids.set(p.oid, (await as(apps.on, p, "GET", "/api/v1/me")).body.user.id);
    const member = async (w, p, role) => assert.equal((await as(apps.on, P.owner, "POST", `/api/v1/workspaces/${w.id}/members`, { userId: ids.get(p.oid), role })).status, 201);
    await member(ws.A, P.editor, "MEMBER"); await member(ws.F, P.editor, "MEMBER"); await member(ws.B, P.editor, "VIEWER"); await member(ws.C, P.editor, "VIEWER");
    await member(ws.A, P.reader, "VIEWER");
    const mk = async (w, name) => (await as(apps.on, P.owner, "POST", `/api/v1/workspaces/${w.id}/boards`, { name, columns: [{ key: "serial", label: "Item", type: "text", required: true }, { key: "value", label: "Value", type: "number" }] })).body.board;
    b = { clientsB: await mk(ws.B, "Clients B"), clientsC: await mk(ws.C, "Clients C"), secretD: await mk(ws.D, "Secret D"), secretE: await mk(ws.E, "Secret E") };
    const made = (await as(apps.on, P.owner, "POST", `/api/v1/boards/${b.clientsB.id}/records/batch`, { records: [{ values: { serial: "Acme", value: 10 } }, { values: { serial: "Globex", value: 20 } }] })).body.items;
    const madeC = (await as(apps.on, P.owner, "POST", `/api/v1/boards/${b.clientsC.id}/records/batch`, { records: [{ values: { serial: "Initech", value: 5 } }] })).body.items;
    b.projects = await mk(ws.A, "Projects");
    assert.equal((await addColumn(apps.on, P.owner, b.projects.id, connect("client", b.clientsB.id))).status, 201);
    assert.equal((await addColumn(apps.on, P.owner, b.projects.id, mirror("total", "client"))).status, 201);
    assert.equal((await addColumn(apps.on, P.owner, b.projects.id, connect("cc", b.clientsC.id))).status, 201);
    assert.equal((await addColumn(apps.on, P.owner, b.projects.id, mirror("outside", "cc"))).status, 201);
    record = (await as(apps.on, P.owner, "POST", `/api/v1/boards/${b.projects.id}/records`, { values: { serial: "Alpha", client: made.map((r) => r.id), cc: madeC.map((r) => r.id) } })).body.record;
    host2 = await mk(ws.A, "Movable");
    assert.equal((await addColumn(apps.on, P.owner, host2.id, connect("client", b.clientsB.id))).status, 201);
    assert.equal((await addColumn(apps.on, P.owner, host2.id, mirror("total", "client"))).status, 201);
    rec2 = (await as(apps.on, P.owner, "POST", `/api/v1/boards/${host2.id}/records`, { values: { serial: "Beta", client: [made[0].id] } })).body.record;
  });
  after(async () => { for (const a of Object.values(apps || {})) await a?.close(); });

  test("the code gate wins on the real routes: testOnly null + on / workspaces (in scope) → refused mirror-not-available", async () => {
    for (const app of [apps.prodOn, apps.prodWs]) {
      const was = await doc(b.projects.id);
      const res = await addColumn(app, P.editor, b.projects.id, mirror("n1", "client"));
      assert.ok(REFUSED(res), `${res.status} ${JSON.stringify(res.body)}`);
      assert.equal((await doc(b.projects.id)).version, was.version);
    }
  });

  test("configuration per mode: read / off refused, on allowed, workspaces only when host AND linked board are listed", async () => {
    for (const app of [apps.read, apps.off]) assert.ok(REFUSED(await addColumn(app, P.editor, b.projects.id, mirror("n2", "client"))));
    assert.equal((await addColumn(apps.on, P.editor, b.projects.id, mirror("n3", "client"))).status, 201);
    for (const app of [apps.ws, apps.wsChecks]) {
      const key = app === apps.ws ? "w1" : "w2";
      assert.equal((await addColumn(app, P.editor, b.projects.id, mirror(key, "client"))).status, 201, "host A + linked B: both listed");
      const outside = await addColumn(app, P.editor, b.projects.id, mirror(`${key}x`, "cc"));
      assert.ok(REFUSED(outside), "host listed, linked board in C (not listed)");
      const read = await addColumn(apps.read, P.editor, b.projects.id, mirror(`${key}x`, "cc"));
      assert.deepEqual(outside.body, read.body, "the same refusal as read mode");
    }
    // Host out of scope (F), linked board in scope.
    const hostF = (await as(apps.on, P.editor, "POST", `/api/v1/workspaces/${ws.F.id}/boards`, { name: "Host F", columns: [{ key: "serial", label: "Item", type: "text", required: true }, connect("client", b.clientsB.id)] })).body.board;
    assert.ok(REFUSED(await addColumn(apps.ws, P.editor, hostF.id, mirror("m", "client"))));
    // Board create: in A allowed, in F refused.
    const cols = [{ key: "serial", label: "Item", type: "text", required: true }, connect("client", b.clientsB.id), mirror("m", "client")];
    assert.equal((await as(apps.ws, P.editor, "POST", `/api/v1/workspaces/${ws.A.id}/boards`, { name: "New A", columns: cols })).status, 201);
    assert.ok(REFUSED(await as(apps.ws, P.editor, "POST", `/api/v1/workspaces/${ws.F.id}/boards`, { name: "New F", columns: cols })));
  });

  test("workspaces: a linked board the author can't open → the same 403 whether its workspace is listed (E) or not (D): no oracle", async () => {
    assert.equal((await addColumn(apps.on, P.owner, b.projects.id, connect("sd", b.secretD.id))).status, 201);
    assert.equal((await addColumn(apps.on, P.owner, b.projects.id, connect("se", b.secretE.id))).status, 201);
    for (const app of [apps.ws, apps.wsChecks]) {
      const d = await addColumn(app, P.editor, b.projects.id, mirror("md", "sd"));
      const e = await addColumn(app, P.editor, b.projects.id, mirror("md", "se"));
      assert.equal(d.status, 403);
      assert.deepEqual(d.body, e.body);
      assert.doesNotMatch(JSON.stringify(d.body), new RegExp(`${b.secretD.id}|${b.secretE.id}|${ws.D.id}|${ws.E.id}|Secret`));
    }
  });

  test("workspaces: a stored link-less Connect retargeted to an unlisted board under its stored Mirror → refused; to a listed one → accepted", async () => {
    for (const [target, ok] of [[b.clientsC.id, false], [b.clientsB.id, true]]) {
      const h = (await as(apps.on, P.owner, "POST", `/api/v1/workspaces/${ws.A.id}/boards`, { name: "Relink", columns: [{ key: "serial", label: "Item", type: "text", required: true }, connect("client", b.clientsB.id), mirror("total", "client")] })).body.board;
      const stored = await doc(h.id);
      await prodDb().collection("boards").updateOne({ _id: stored._id }, { $set: { columns: stored.columns.map((c) => { if (c.key !== "client") return c; const { link, ...rest } = c; return rest; }) } });
      const columns = (await as(apps.ws, P.editor, "GET", `/api/v1/boards/${h.id}`)).body.board.columns.map((c) => (c.key === "client" ? { ...c, link: { boardId: target } } : c));
      const res = await as(apps.ws, P.editor, "PATCH", `/api/v1/boards/${h.id}`, { expectedVersion: await version(h.id), columns });
      if (ok) assert.equal(res.status, 200, JSON.stringify(res.body)); else assert.ok(REFUSED(res), `${res.status} ${JSON.stringify(res.body)}`);
    }
  });

  test("reads per mode: read / on as before; off → mirror-off; workspaces → out-of-scope Mirrors unavailable; Connect unaffected", async () => {
    const base = await related(apps.on, P.owner, b.projects.id, record.id);
    assert.ok(base.values[record.id].total !== undefined && base.values[record.id].outside !== undefined, "computed under on");
    assert.deepEqual(await related(apps.read, P.owner, b.projects.id, record.id), base, "read = on");
    const off = await related(apps.off, P.owner, b.projects.id, record.id);
    for (const k of ["total", "outside"]) { assert.equal(off.unavailableReasons[k], "mirror-off"); assert.equal(off.values[record.id][k], undefined); }
    assert.deepEqual(off.linked, base.linked, "Connect links still resolve");
    const scoped = await related(apps.ws, P.owner, b.projects.id, record.id);
    assert.deepEqual(scoped.values[record.id].total, base.values[record.id].total, "host A + linked B: computed");
    assert.equal(scoped.unavailableReasons.outside, "mirror-out-of-scope");
    assert.equal(scoped.values[record.id].outside, undefined);
    assert.equal(scoped.unavailableReasons.total, undefined);
  });

  test("restricted comes first: a reader without access to the linked boards gets the same answer in every mode", async () => {
    const answers = [];
    for (const app of [apps.on, apps.read, apps.off, apps.ws]) answers.push(JSON.stringify(await related(app, P.reader, b.projects.id, record.id)));
    assert.equal(new Set(answers).size, 1, answers.join("\n"));
    const one = JSON.parse(answers[0]);
    for (const k of ["client", "total", "cc", "outside"]) assert.ok(one.restricted.includes(k), k);
    assert.doesNotMatch(answers[0], /mirror-off|mirror-out-of-scope/);
  });

  test("a board moved out of scope: reads become mirror-out-of-scope on the next request, changes refused; back in: computed", async () => {
    const before = await related(apps.ws, P.owner, host2.id, rec2.id);
    assert.equal(before.unavailableReasons.total, undefined);
    const move = async (to) => assert.equal((await as(apps.on, P.owner, "POST", `/api/v1/boards/${host2.id}/move`, { expectedVersion: await version(host2.id), workspaceId: to })).status, 200);
    await move(ws.F.id);
    assert.equal((await related(apps.ws, P.owner, host2.id, rec2.id)).unavailableReasons.total, "mirror-out-of-scope");
    assert.ok(REFUSED(await addColumn(apps.ws, P.owner, host2.id, mirror("again", "client"))));
    await move(ws.A.id);
    assert.deepEqual(await related(apps.ws, P.owner, host2.id, rec2.id), before, "back in scope: as before");
  });

  test("off is the emergency stop: stored columns untouched, session records unchanged, Mirror delete allowed", async () => {
    const stored = (await doc(b.projects.id)).columns;
    await related(apps.off, P.owner, b.projects.id, record.id);
    assert.deepEqual((await doc(b.projects.id)).columns, stored, "no value of the variable modifies stored columns");
    const rows = (await as(apps.off, P.owner, "GET", `/api/v1/boards/${b.projects.id}/records`)).body.items;
    const onRows = (await as(apps.on, P.owner, "GET", `/api/v1/boards/${b.projects.id}/records`)).body.items;
    assert.deepEqual(rows, onRows, "session record API unchanged (Mirror keys omitted as before)");
    assert.equal("total" in rows.find((r) => r.id === record.id).values, false);
    const del = await as(apps.off, P.owner, "DELETE", `/api/v1/boards/${host2.id}/columns/total?expectedVersion=${await version(host2.id)}`);
    assert.equal(del.status, 200, JSON.stringify(del.body));
  });

  test("/features: the mode, never the IDs; left out when unset (read)", async () => {
    const f = async (app) => (await as(app, P.editor, "GET", "/api/v1/features")).body.features;
    assert.equal((await f(apps.ws)).mirrorColumns, "workspaces");
    assert.doesNotMatch(JSON.stringify(await f(apps.ws)), new RegExp(`${ws.A.id}|${ws.B.id}|${ws.E.id}`));
    assert.equal((await f(apps.off)).mirrorColumns, "off");
    assert.equal("mirrorColumns" in (await f(apps.read)), false);
    assert.equal("mirrorColumns" in (await f(apps.on)), false, "no variable given");
    assert.deepEqual(await f(apps.readLiteral), await f(apps.read), "read given literally = unset");
    // Without record link storage attached (no relations): Connect's server move isn't offered, whatever the Mirror mode.
    assert.equal("recordMove" in (await f(apps.off)), false);
  });

  test("/features carries Connect's recordMove AND Mirror's mode together (Connect on, link storage attached, Mirror off)", async () => {
    const { RecordLinkStatus } = require("../src/relations/record-links");
    const both = await start({ relations: new RecordLinkStatus({ ok: true }), mirrorColumns: { mode: "off" } });
    try {
      const f = (await as(both, P.editor, "GET", "/api/v1/features")).body.features;
      assert.equal(f.connectBoards, true);
      assert.equal(f.recordMove, true, "storage attached: the server move is offered");
      assert.equal(f.mirrorColumns, "off");
      assert.equal("connectStatus" in f, false, "storage ready: no unavailable status");
    } finally { await both.close?.(); }
  });

  test("routes with an explicit on scope (no testOnly.mirrorChecks): Mirror v1 checks run — Files source and Mirror of a Mirror refused", async () => {
    // Source columns on the linked board, written through the legacy fixture path (prototype rules).
    assert.equal((await addColumn(apps.on, P.owner, b.clientsB.id, { key: "docs", label: "Docs", type: "files" })).status, 201);
    assert.equal((await addColumn(apps.on, P.owner, b.clientsB.id, connect("bc", b.clientsC.id))).status, 201);
    assert.equal((await addColumn(apps.on, P.owner, b.clientsB.id, mirror("bm", "bc"))).status, 201);
    for (const [column, show] of [["docs", "list"], ["bm", "list"], ["gone", "list"]]) {
      const was = await version(b.projects.id);
      const res = await addColumn(apps.onExplicit, P.editor, b.projects.id, { key: `x_${column}`, label: "X", type: "mirror", mirror: { via: "client", column, show } });
      assert.deepEqual([res.status, res.body?.error?.details?.reason], [400, column === "gone" ? "source-missing" : "source-type"], JSON.stringify(res.body));
      assert.equal(await version(b.projects.id), was, "nothing written");
    }
    assert.equal((await addColumn(apps.onExplicit, P.editor, b.projects.id, mirror("x_ok", "client"))).status, 201, "a valid Mirror is accepted");
    assert.ok(REFUSED(await addColumn(apps.readLiteral, P.editor, b.projects.id, mirror("x_r", "client"))), "read given literally refuses like unset");
  });
});

// Unset (and read / on) answer /related byte for byte as 4c9dfe0, the commit before D-35-2 (its related-service.js and the modules
// it requires are read from git into server/tmp/, ignored, as connect-switchoff-related-parity does). Skipped without git.
describe("unset = 4c9dfe0, byte for byte", () => {
  const BASE = "4c9dfe0";
  const ROOT = path.join(__dirname, "..", "..");
  const OUT = path.join(__dirname, "..", "tmp", `scope-parity-${BASE}-${process.pid}`);
  let OLD = null;
  before(() => {
    try {
      const show = (rel) => execFileSync("git", ["show", `${BASE}:${rel}`], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      const todo = ["server/src/services/related-service.js"], seen = new Set();
      while (todo.length) {
        const rel = todo.pop();
        if (seen.has(rel)) continue;
        seen.add(rel);
        let file = rel, text;
        try { text = show(rel); } catch { file = rel.replace(/\.js$/, "/index.js"); try { text = show(file); } catch { continue; } seen.add(file); } // optional modules (e.g. write-metrics) may not exist
        const out = path.join(OUT, ...file.split("/"));
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, text);
        for (const m of text.matchAll(/require\("(\.{1,2}\/[^"]+)"\)/g)) { let dep = path.posix.normalize(path.posix.join(path.posix.dirname(file), m[1])); if (!dep.endsWith(".js")) dep += ".js"; todo.push(dep); }
      }
      OLD = require(path.join(OUT, "server", "src", "services", "related-service.js"));
    } catch (e) { if (process.env.PARITY_DEBUG) console.error(e); OLD = null; }
  });
  after(() => { fs.rmSync(OUT, { recursive: true, force: true }); });

  const id = () => new ObjectId();
  function world() {
    const target = { _id: id(), workspaceId: id(), name: "Clients", columns: [{ key: "serial", type: "text" }, { key: "amount", type: "number" }, { key: "tag", type: "text" }, { key: "who", type: "owner" }], groups: [] };
    const hidden = { _id: id(), workspaceId: id(), name: "Hidden", columns: [{ key: "amount", type: "number" }], groups: [] };
    const host = { _id: id(), workspaceId: id(), name: "Orders", columns: [
      { key: "serial", type: "text" }, { key: "client", type: "connect", multiple: true, link: { boardId: target._id.toHexString() } },
      { key: "h", type: "connect", multiple: true, link: { boardId: hidden._id.toHexString() } },
      { key: "total", type: "mirror", mirror: { via: "client", column: "amount", show: "sum" } }, { key: "tags", type: "mirror", mirror: { via: "client", column: "tag", show: "list" } },
      { key: "ts", type: "mirror", mirror: { via: "client", column: "tag", show: "sum" } }, { key: "gone", type: "mirror", mirror: { via: "client", column: "nope", show: "list" } },
      { key: "hm", type: "mirror", mirror: { via: "h", column: "amount", show: "sum" } }, { key: "orphan", type: "mirror", mirror: { via: "missing", column: "amount", show: "list" } }], groups: [] };
    const linked = Array.from({ length: 5 }, (_, j) => ({ _id: id(), boardId: target._id, groupId: "g", values: { serial: `c${j}`, amount: j, tag: `t${j}`, who: "" } }));
    const hosts = [0, 1].map((i) => ({ _id: id(), boardId: host._id, values: { serial: `H${i}`, client: linked.slice(i).map((d) => d._id.toHexString()), h: [id().toHexString()] } }));
    return { boards: [host, target, hidden], host, hidden, hosts, docs: [...linked, ...hosts] };
  }
  for (const connectOn of [true, false]) {
    test(`Connect ${connectOn ? "on" : "off"}: unset, read and on equal ${BASE}`, async (t) => {
      if (!OLD) return t.skip(`git or ${BASE} not available`);
      const w = world();
      const run = (M, extra = {}) => new M.RelatedService({ repos: { records: W.fakeRecordsRepo(w.docs) }, access: null, relations: null, broken: connectOn, archived: false, ...extra })
        .resolve(W.fakeCtx(w.boards, { visible: (bd) => bd !== w.hidden }), w.host, w.hosts.map((h) => h._id.toHexString()));
      const base = JSON.stringify(await run(OLD));
      for (const extra of [{}, { mirrorColumns: null }, { mirrorColumns: { mode: "read", workspaceIds: [] } }, { mirrorColumns: { mode: "on", workspaceIds: [] } }]) assert.equal(JSON.stringify(await run(NEW, extra)), base, JSON.stringify(extra));
      // ...and the modes really change something (the comparison is not vacuous).
      assert.notEqual(JSON.stringify(await run(NEW, { mirrorColumns: { mode: "off", workspaceIds: [] } })), base);
    });
  }
});
