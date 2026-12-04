// Mirror v1 configuration (doc 35 F2 / F3), behind RelatedService mirrorChecks (createApp testOnly only; production keeps
// MIRROR_CONFIG_ENABLED false and mirrorChecks off): host mirror.configure before any source validation, checks on the PROPOSED FINAL
// column list (removed / retargeted Connect columns), atomic refusals, the default-off strictSources preparation (D-35-3 undecided),
// and unchanged stored Mirrors never re-validated. Real app on the fake MongoDB (role_based) plus service-level in-memory fakes.
// Synthetic people and data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { startEntraApp, SessionClient } = require("./helpers");
const { FakeMongoClient } = require("./support/fake-mongo");
const { createTokenIssuer } = require("./support/entra-tokens");
const { RelatedService, mirrorChanges } = require("../src/services/related-service");
const { CAP } = require("../src/auth/capabilities");
const { createApp } = require("../src/app");

const SRC = path.join(__dirname, "..", "src");
const read = (...p) => fs.readFileSync(path.join(...p), "utf8");

// ---- Service level (in-memory fakes)
const hex = (n) => String(n).padStart(24, "0");
const T = hex(1), OTHER = hex(2), HIDDEN = hex(3), HOST = hex(9), WS = hex(8);
const boardsById = new Map([
  [T, { _id: T, name: "Target Board", columns: [{ key: "serial", type: "text" }, { key: "value", type: "number" }, { key: "note", type: "text" }, { key: "who", type: "owner" }] }],
  [OTHER, { _id: OTHER, name: "Other Board", columns: [{ key: "serial", type: "text" }, { key: "value", type: "status" }] }],
  [HIDDEN, { _id: HIDDEN, name: "Hidden Board", columns: [{ key: "value", type: "number" }] }],
]);
// configure: whether the actor holds mirror.configure on HOST; role: the workspace role for a board being created in WS.
function context({ configure = true, role = "MEMBER" } = {}) {
  const ctx = { reads: [], hostChecks: 0, mode: "session", async visibility() {},
    async boards(ids, projection) { ctx.reads.push({ ids: [...ids], projection }); return new Map(ids.filter((id) => boardsById.has(id)).map((id) => [id, boardsById.get(id)])); },
    can: (cap, b) => [CAP.BOARD_VIEW, CAP.RECORD_VIEW].includes(cap) && b?._id !== HIDDEN, // the target is readable either way
    async canBoard(cap, id) { ctx.hostChecks += 1; return cap === CAP.MIRROR_CONFIGURE && String(id) === HOST && configure; },
    workspaceRole: (ws) => (String(ws) === WS ? role : null), realRole: (ws) => (String(ws) === WS ? role : null) };
  return ctx;
}
const service = (opts = {}) => new RelatedService({ repos: {}, access: {}, mirrorConfig: true, mirrorChecks: true, ...opts });
const connect = (key, boardId) => ({ key, label: key, type: "connect", link: { boardId }, multiple: true });
const mirror = (key, via, column, show, extra = {}) => ({ key, label: key, type: "mirror", mirror: { via, column, show }, ...extra });
const text = (key, label = key) => ({ key, label, type: "text" });
const refusal = async (p) => { try { await p; } catch (e) { return { status: e.status ?? e.statusCode, code: e.code, reason: e.details?.reason, message: e.message }; } return null; };
const check = (s, ctx, final, stored, host = { boardId: HOST }) => s.checkColumns(ctx, final, stored, { host, final });

describe("service: F3 authorization, final configuration, strict preparation", () => {
  const stored = [text("serial"), connect("client", T), mirror("total", "client", "value", "sum"), mirror("legacy", "client", "note", "sum")];

  test("F3: no mirror.configure on the host → 403 before any linked-board read; generic message (reading the target doesn't grant it)", async () => {
    const answers = [];
    for (const m of [mirror("m", "client", "value", "sum"), mirror("m", "client", "gone", "list"), mirror("m", "client", "who", "avg"), mirror("m", "nowhere", "x", "list")]) {
      const ctx = context({ configure: false });
      const r = await refusal(check(service(), ctx, [...stored, m], stored));
      assert.equal(r?.status, 403);
      assert.equal(ctx.reads.length, 0, "no linked board read");
      answers.push(JSON.stringify(r));
    }
    assert.equal(new Set(answers).size, 1, answers.join(" | "));
    assert.doesNotMatch(answers[0], new RegExp(`${T}|Target|value|number|note|source|\\d+ `, "i"));
  });

  test("F3: a board being created: the workspace role decides (VIEWER refused, MEMBER allowed); no host → refused (fails closed)", async () => {
    const final = [text("serial"), connect("client", T), mirror("m", "client", "value", "sum")];
    assert.equal((await refusal(check(service(), context({ role: "VIEWER" }), final, [], { workspaceId: WS })))?.status, 403);
    assert.equal((await refusal(check(service(), context({ role: null }), final, [], { workspaceId: WS })))?.status, 403);
    assert.equal(await refusal(check(service(), context({ role: "MEMBER" }), final, [], { workspaceId: WS })), null);
    assert.equal((await refusal(service().checkColumns(context(), final, [], { final })))?.status, 403, "no host");
  });

  test("deleting a Mirror, unrelated changes and unchanged stored Mirrors: no host check, no read, accepted", async () => {
    for (const final of [stored.filter((c) => c.key !== "total"), [...stored.map((c) => (c.key === "serial" ? { ...c, label: "Renamed" } : c)), text("extra")], stored.map((c) => (c.type === "mirror" ? { ...c, label: "New label", width: 120 } : c))]) {
      const ctx = context({ configure: false });
      assert.equal(await refusal(check(service({ strictSources: true }), ctx, final, stored)), null);
      assert.deepEqual([ctx.reads.length, ctx.hostChecks], [0, 0]);
    }
  });

  test("final configuration: removing the Connect column while keeping its Mirror → 400 connect-missing", async () => {
    const r = await refusal(check(service(), context(), stored.filter((c) => c.key !== "client"), stored));
    assert.deepEqual([r?.status, r?.reason], [400, "connect-missing"]);
    // Removing both together is a plain delete: accepted.
    assert.equal(await refusal(check(service(), context(), stored.filter((c) => !["client", "total", "legacy"].includes(c.key)), stored)), null);
  });

  test("final configuration: retargeting a Connect column re-validates every Mirror that follows it (unchanged ones too)", async () => {
    const retarget = (to) => stored.map((c) => (c.key === "client" ? connect("client", to) : c));
    let r = await refusal(check(service(), context(), retarget(OTHER), stored));
    assert.deepEqual([r?.status, r?.reason], [400, "source-type"], "`value` is a status column on the new target");
    const hidden = await refusal(check(service(), context(), retarget(HIDDEN), stored));
    const missing = await refusal(check(service(), context(), retarget(hex(77)), stored));
    assert.equal(hidden.status, 403);
    assert.deepEqual(hidden, missing, "an inaccessible board and a missing one answer the same");
    assert.doesNotMatch(JSON.stringify(hidden), /Hidden|value|number/);
    assert.deepEqual(mirrorChanges(retarget(OTHER), stored).map((c) => c.key), ["total", "legacy"]);
    r = await refusal(check(service(), context(), retarget(T), stored));
    assert.equal(r, null, "same target: nothing to re-validate");
  });

  test("revalidation triggers (mirrorChanges)", () => {
    const keys = (final) => mirrorChanges(final, stored).map((c) => c.key);
    assert.deepEqual(keys(stored), []);
    assert.deepEqual(keys(stored.map((c) => (c.key === "total" ? mirror("total", "client", "value", "avg") : c))), ["total"], "show");
    assert.deepEqual(keys(stored.map((c) => (c.key === "total" ? mirror("total", "client", "note", "sum") : c))), ["total"], "column");
    assert.deepEqual(keys([...stored, connect("c2", T)].map((c) => (c.key === "total" ? mirror("total", "c2", "value", "sum") : c))), ["total"], "via");
    assert.deepEqual(keys(stored.map((c) => (c.key === "serial" ? mirror("serial", "client", "value", "sum") : c))), ["serial"], "converted to Mirror");
    assert.deepEqual(keys([...stored, mirror("n", "client", "value", "count")]), ["n"], "new");
    assert.deepEqual(keys(stored.map((c) => (c.key === "total" ? mirror("total", "client", "value", undefined) : c)).map((c) => (c.key === "legacy" ? mirror("legacy", "client", "note", "sum", { description: "d" }) : c))), ["total"], "missing show = list, display fields ignored");
  });

  test("strictSources (D-35-3 preparation, default off): text as a number and People are refused only for new / changed Mirrors", async () => {
    const cases = [["note", "sum"], ["note", "latest"], ["who", "list"], ["who", "count"]];
    for (const [column, show] of cases) {
      const final = [...stored, mirror("m", "client", column, show)];
      assert.equal(await refusal(check(service(), context(), final, stored)), null, `strict off: ${column} ${show} accepted (CURRENT)`);
      const r = await refusal(check(service({ strictSources: true }), context(), final, stored));
      assert.deepEqual([r?.status, r?.reason], [400, "source-type"], `strict on: ${column} ${show}`);
    }
    for (const [column, show] of [["value", "sum"], ["serial", "list"], ["note", "count"]]) assert.equal(await refusal(check(service({ strictSources: true }), context(), [...stored, mirror("m", "client", column, show)], stored)), null);
    // The stored legacy text-sum Mirror: not re-validated while unchanged, even under strict; refused once materially changed.
    const ctx = context();
    assert.equal(await refusal(check(service({ strictSources: true }), ctx, stored, stored)), null);
    assert.equal(ctx.reads.length, 0);
    const changed = stored.map((c) => (c.key === "legacy" ? mirror("legacy", "client", "note", "avg") : c));
    assert.equal((await refusal(check(service({ strictSources: true }), context(), changed, stored)))?.reason, "source-type");
    assert.equal(service().strictSources, false, "off by default");
  });
});

// ---- Real app (fake MongoDB, role_based)
// Review (bce810e): through the routes, F3 is DEFENCE IN DEPTH. Today mirror.configure = EDITOR = the routes' existing MEMBER gate, so a
// host VIEWER is stopped by that gate first; F3 itself is proven by the service tests above. Likewise PATCH validation already refuses
// removing a column or retargeting a Connect: the route cases below show the Mirror check runs first (its reason), not that it is the
// only guard. The final list is decisive for board create and POST /columns.
describe("routes: Mirror v1 configuration (testOnly mirrorChecks)", () => {
  let issuer, v1, legacy, P, wsA, wsB, wsC, clients, other, secret, projects, record;
  const sessions = new Map();
  const as = async (app, p, method, url, body) => {
    const k = `${app.url}|${p.oid}`;
    if (!sessions.has(k)) { const c = new SessionClient(app.url, app.entra.appOrigin); assert.equal((await c.signIn(p)).status, 201); sessions.set(k, c); }
    return sessions.get(k).request(method, url, body);
  };
  const board = async (id) => (await as(v1, P.owner, "GET", `/api/v1/boards/${id}`)).body.board;
  const addColumn = async (app, p, b, column, extra = {}) => as(app, p, "POST", `/api/v1/boards/${b.id}/columns`, { expectedVersion: (await board(b.id)).version, column, ...extra });
  const patchColumns = async (p, b, columns, extra = {}) => as(v1, p, "PATCH", `/api/v1/boards/${b.id}`, { expectedVersion: (await board(b.id)).version, columns, ...extra });
  const noLeak = (body) => { const t = JSON.stringify(body); for (const s of [clients.id, secret.id, other.id, "Clients", "Secret", "Value", "number"]) assert.ok(!t.includes(s), `no ${s} in ${t}`); };
  const unchanged = async (b, fn) => { const was = await board(b.id); const res = await fn(); const now = await board(b.id); assert.equal(now.version, was.version, "version unchanged"); assert.deepEqual(now.columns, was.columns, "columns unchanged"); return res; };

  before(async () => {
    issuer = await createTokenIssuer();
    P = { owner: issuer.person("Owner Person", { admin: true }), both: issuer.person("Host Editor Target Reader"), editor: issuer.person("Host Editor Only"), viewer: issuer.person("Host Viewer Target Reader") };
    const fake = new FakeMongoClient();
    v1 = await startEntraApp({ issuer, fake, features: { connectBoards: true }, testOnly: { mirrorConfig: true, mirrorChecks: true } });
    legacy = await startEntraApp({ issuer, fake, features: { connectBoards: true }, testOnly: { mirrorConfig: true } }); // prototype rules, checks off
    const ws = async (name) => (await as(v1, P.owner, "POST", "/api/v1/workspaces", { name })).body.workspace;
    wsA = await ws("Hosts"); wsB = await ws("Targets"); wsC = await ws("Private");
    const id = async (p) => (await as(v1, p, "GET", "/api/v1/me")).body.user.id;
    const member = async (w, p, role) => assert.equal((await as(v1, P.owner, "POST", `/api/v1/workspaces/${w.id}/members`, { userId: await id(p), role })).status, 201);
    await member(wsA, P.both, "MEMBER"); await member(wsB, P.both, "VIEWER");
    await member(wsA, P.editor, "MEMBER");
    await member(wsA, P.viewer, "VIEWER"); await member(wsB, P.viewer, "VIEWER");
    const mk = async (w, name, columns) => (await as(v1, P.owner, "POST", `/api/v1/workspaces/${w.id}/boards`, { name, columns })).body.board;
    clients = await mk(wsB, "Clients", [{ key: "serial", label: "Client", type: "text", required: true }, { key: "value", label: "Value", type: "number" }, { key: "note", label: "Note", type: "text" }, { key: "docs", label: "Docs", type: "files" }]);
    other = await mk(wsB, "Others", [{ key: "serial", label: "Other", type: "text", required: true }, { key: "value", label: "Stage", type: "status", options: ["A", "B"] }]);
    secret = await mk(wsC, "Secret", [{ key: "serial", label: "Secret", type: "text", required: true }, { key: "value", label: "Value", type: "number" }]);
    projects = await mk(wsA, "Projects", [{ key: "serial", label: "Project", type: "text", required: true }, { key: "memo", label: "Memo", type: "text" }]);
    const made = (await as(v1, P.owner, "POST", `/api/v1/boards/${clients.id}/records/batch`, { records: [{ values: { serial: "Acme", value: 10, note: "5" } }, { values: { serial: "Globex", value: 20, note: "7" } }] })).body.items;
    assert.equal((await addColumn(v1, P.owner, projects, { key: "client", label: "Client", type: "connect", link: { boardId: clients.id }, multiple: true })).status, 201);
    assert.equal((await addColumn(v1, P.owner, projects, { key: "total", label: "Total", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } })).status, 201);
    // A stored legacy shape (text summed), written through the prototype path as an earlier release could have.
    assert.equal((await addColumn(legacy, P.owner, projects, { key: "legacy", label: "Legacy", type: "mirror", mirror: { via: "client", column: "note", show: "sum" } })).status, 201);
    record = (await as(v1, P.owner, "POST", `/api/v1/boards/${projects.id}/records`, { values: { serial: "Alpha", client: made.map((r) => r.id) } })).body.record;
  });
  after(async () => { for (const a of [v1, legacy]) await a?.close(); });

  test("authorized (host MEMBER, target VIEWER): add, board create and PATCH with Mirrors succeed", async () => {
    assert.equal((await addColumn(v1, P.both, projects, { key: "avg", label: "Avg", type: "mirror", mirror: { via: "client", column: "value", show: "avg" } })).status, 201);
    const made = await as(v1, P.both, "POST", `/api/v1/workspaces/${wsA.id}/boards`, { name: "Made", columns: [{ key: "serial", label: "Item", type: "text", required: true }, { key: "c", label: "C", type: "connect", link: { boardId: clients.id }, multiple: true }, { key: "m", label: "M", type: "mirror", mirror: { via: "c", column: "value", show: "max" } }] });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const b = await board(projects.id);
    const res = await patchColumns(P.both, projects, [...b.columns, { key: "cnt", label: "Cnt", type: "mirror", mirror: { via: "client", column: "serial", show: "count" } }]);
    assert.equal(res.status, 200, JSON.stringify(res.body));
  });

  test("refused, no write, no leak (defence in depth; the MEMBER gate also refuses a host VIEWER): a host VIEWER who can read the target; a host MEMBER who can't open the target", async () => {
    const m = { key: "v1", label: "V1", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } };
    const byViewer = await unchanged(projects, () => addColumn(v1, P.viewer, projects, m));
    assert.equal(byViewer.status, 403); noLeak(byViewer.body);
    const patched = await unchanged(projects, async () => patchColumns(P.viewer, projects, [...(await board(projects.id)).columns, m]));
    assert.equal(patched.status, 403); noLeak(patched.body);
    const created = await as(v1, P.viewer, "POST", `/api/v1/workspaces/${wsA.id}/boards`, { name: "No", columns: [{ key: "serial", label: "Item", type: "text", required: true }] });
    assert.equal(created.status, 403);
    // Host MEMBER without the target: the same answer whatever the source (exists and fits, missing, wrong type, Files, a Mirror).
    const answers = [];
    for (const [column, show] of [["value", "sum"], ["gone", "list"], ["serial", "avg"], ["docs", "list"], ["value", "earliest"]]) {
      const res = await unchanged(projects, () => addColumn(v1, P.editor, projects, { key: "x", label: "X", type: "mirror", mirror: { via: "client", column, show } }));
      noLeak(res.body); answers.push(JSON.stringify([res.status, res.body]));
    }
    assert.equal(new Set(answers).size, 1, answers.join(" | ")); assert.match(answers[0], /^\[403/);
    // Duplicating the stored Mirror is a new Mirror: checked too.
    const dup = await unchanged(projects, () => addColumn(v1, P.editor, projects, { key: "total2", label: "Total 2", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } }, { copyFrom: "total" }));
    assert.equal(dup.status, 403); noLeak(dup.body);
  });

  test("combined requests on the final list: remove Connect + keep Mirror, retarget Connect, unrelated changes", async () => {
    const cols = (await board(projects.id)).columns;
    const removed = await unchanged(projects, () => patchColumns(P.both, projects, cols.filter((c) => c.key !== "client")));
    assert.deepEqual([removed.status, removed.body.error?.details?.reason], [400, "connect-missing"]);
    const to = (id) => cols.map((c) => (c.key === "client" ? { ...c, link: { boardId: id } } : c));
    const retargeted = await unchanged(projects, () => patchColumns(P.both, projects, to(other.id)));
    assert.deepEqual([retargeted.status, retargeted.body.error?.details?.reason], [400, "source-type"], "unchanged Mirrors re-validated against the new target");
    const hidden = await unchanged(projects, () => patchColumns(P.both, projects, to(secret.id)));
    assert.equal(hidden.status, 403); noLeak(hidden.body);
    // Unrelated valid changes alongside unchanged Mirrors (the legacy text sum included): accepted, nothing re-validated.
    const ok = await patchColumns(P.both, projects, [...cols.map((c) => (c.key === "memo" ? { ...c, label: "Memo 2" } : c)), { key: "extra", label: "Extra", type: "text" }]);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal((await as(v1, P.both, "PATCH", `/api/v1/boards/${projects.id}`, { expectedVersion: (await board(projects.id)).version, name: "Projects 2" })).status, 200);
  });

  test("the legacy stored text-sum Mirror reads exactly as on the checks-off path", async () => {
    const url = `/api/v1/boards/${projects.id}/related?ids=${record.id}`;
    const a = await as(v1, P.owner, "GET", url), b = await as(legacy, P.owner, "GET", url);
    assert.equal(a.status, 200);
    assert.deepEqual(a.body, b.body);
    assert.ok(!a.body.unavailable.includes("legacy"), "still worked out under the read-time policy");
  });

  test("paths that can't create a Mirror stay refused: type conversion to / from Mirror", async () => {
    const res = await as(v1, P.owner, "POST", `/api/v1/boards/${projects.id}/columns/memo/type`, { expectedVersion: (await board(projects.id)).version, type: "mirror" });
    assert.equal(res.status, 400);
  });

  test("production guard: mirrorChecks only through testOnly (environment \"test\"); routes never pass strictSources", async () => {
    for (const environment of ["production", "development", undefined, "Test"]) assert.throws(() => createApp({ environment, testOnly: { mirrorChecks: true } }), /Test-only options/);
    for (const testOnly of [{ mirrorChecks: "true" }, { mirrorChecks: 1 }, { mirrorChecks: true, strictSources: true }, { strictSources: true }]) assert.throws(() => createApp({ environment: "test", testOnly }), /Test-only options/, JSON.stringify(testOnly));
    const saved = process.env.NODE_ENV;
    try { process.env.NODE_ENV = "production"; assert.throws(() => createApp({ environment: "test", testOnly: { mirrorChecks: true } }), /Test-only options/); }
    finally { if (saved === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved; }
    const routes = read(SRC, "routes", "resources.js");
    assert.match(routes, /testOnly\?\.mirrorChecks === true \? \{ mirrorChecks: true \}/);
    for (const f of [routes, read(SRC, "app.js"), read(SRC, "config", "index.js"), read(SRC, "server.js")]) assert.doesNotMatch(f, /strictSources/);
    assert.match(read(SRC, "services", "related-service.js"), /const MIRROR_CONFIG_ENABLED = false;/);
    // Checks off (no testOnly.mirrorChecks): the prototype rules are unchanged (a Mirror of Files is still accepted there).
    assert.equal((await addColumn(legacy, P.owner, projects, { key: "proto", label: "Proto", type: "mirror", mirror: { via: "client", column: "docs", show: "list" } })).status, 201);
  });
});
