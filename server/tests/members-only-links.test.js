// Linked records across a members-only workspace (owner decision C; EM plan 53 §3 [S0-B]). PENDING until R6: on a branch without
// S0-B (src/services/relation-guard.js) every test here is skipped; after R6 is integrated they run unchanged. Shapes follow R6's
// tests/s0b-relationship-security.test.js (Connect values = record ID arrays; restricted = column keys). Synthetic data only.
// Under shared access, a host board in an UNLISTED workspace links into a board of a LISTED workspace:
//   nora  employee, no membership in the listed workspace → Connect + its Mirrors restricted everywhere, no target IDs; can't link
//   bea   VIEWER of the listed workspace                    → values, as today
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FakeMongoClient } = require("./support/fake-mongo");

const S0B = fs.existsSync(path.join(__dirname, "..", "src", "services", "relation-guard.js"));
const SKIP = S0B ? false : "S0-B (R6) not on this branch: runs after R6 integration";
const KEY = crypto.randomBytes(32);
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();

describe("Linked records into a members-only workspace (S0-B)", { skip: SKIP }, () => {
  let issuer, fake, seed, app, P, hosts, targets, clients, projects, alpha, link, noraToken;
  const sessions = new Map();
  const as = async (target, p, method, url, body) => {
    const key = `${target.url}|${p.oid}`;
    if (!sessions.has(key)) { const c = new SessionClient(target.url, target.entra.appOrigin); assert.equal((await c.signIn(p)).status, 201); sessions.set(key, c); }
    return sessions.get(key).request(method, url, body);
  };
  const start = (membersOnly) => startEntraApp({ issuer, fake, accessPolicy: "development_shared", apiTokens: { key: KEY, issuePerHour: 1000, maxActive: 1000, adminObjectIds: [P.nora.oid.toLowerCase()] }, app: membersOnly ? { membersOnly } : {} });
  const noTargetIds = (body) => { const text = JSON.stringify(body); for (const id of Object.values(link)) assert.ok(!text.includes(id), `no linked record ID in ${text.slice(0, 200)}`); assert.ok(!text.includes(clients.id) && !text.includes(targets.id)); };

  before(async () => {
    issuer = await createTokenIssuer();
    fake = new FakeMongoClient();
    P = { owner: issuer.person("Owner Person", { admin: true }), nora: issuer.person("Nora Nonmember"), bea: issuer.person("Bea Viewer") };
    seed = await start(null);
    hosts = (await as(seed, P.owner, "POST", "/api/v1/workspaces", { name: "Hosts" })).body.workspace;
    targets = (await as(seed, P.owner, "POST", "/api/v1/workspaces", { name: "Listed Targets" })).body.workspace;
    const beaId = (await as(seed, P.bea, "GET", "/api/v1/me")).body.user.id;
    assert.equal((await as(seed, P.owner, "POST", `/api/v1/workspaces/${targets.id}/members`, { userId: beaId, role: "VIEWER" })).status, 201);
    clients = (await as(seed, P.owner, "POST", `/api/v1/workspaces/${targets.id}/boards`, { name: "Clients", columns: [{ key: "serial", label: "Client", type: "text", required: true }, { key: "value", label: "Value", type: "number" }] })).body.board;
    const made = (await as(seed, P.owner, "POST", `/api/v1/boards/${clients.id}/records/batch`, { records: ["Acme", "Globex"].map((serial, i) => ({ values: { serial, value: (i + 1) * 10 } })) })).body.items;
    link = Object.fromEntries(made.map((r) => [r.values.serial, r.id]));
    projects = (await as(seed, P.owner, "POST", `/api/v1/workspaces/${hosts.id}/boards`, { name: "Projects", columns: [{ key: "serial", label: "Project", type: "text", required: true }] })).body.board;
    const addColumn = async (column) => { const b = (await as(seed, P.owner, "GET", `/api/v1/boards/${projects.id}`)).body.board; return as(seed, P.owner, "POST", `/api/v1/boards/${projects.id}/columns`, { expectedVersion: b.version, column }); };
    assert.equal((await addColumn({ key: "client", label: "Client", type: "connect", link: { boardId: clients.id }, multiple: true })).status, 201);
    assert.equal((await addColumn({ key: "total", label: "Total", type: "mirror", mirror: { via: "client", column: "value", show: "sum" } })).status, 201);
    alpha = (await as(seed, P.owner, "POST", `/api/v1/boards/${projects.id}/records`, { values: { serial: "Alpha", client: [link.Acme] } })).body.record;
    const tok = await as(seed, P.nora, "POST", "/api/v1/me/api-tokens", { name: "Hosts reader", scopes: ["read"], expiresAt: inDays(30), boardIds: [projects.id] });
    assert.equal(tok.status, 201, JSON.stringify(tok.body));
    noraToken = tok.body.secret;
    app = await start({ workspaceIds: [targets.id], tokenIssuance: "off" });
  });
  after(async () => { await app?.close(); await seed?.close(); });

  test("record reads: the Connect cell and its Mirror are restricted for a non-member (keys only, no ids, no count); a member gets values", async () => {
    const row = (await as(app, P.nora, "GET", `/api/v1/records/${alpha.id}`)).body.record;
    assert.equal("client" in row.values, false);
    assert.deepEqual([...row.restricted].sort(), ["client", "total"]);
    noTargetIds(row);
    const list = (await as(app, P.nora, "GET", `/api/v1/boards/${projects.id}/records?limit=50`)).body;
    assert.ok(list.items.every((r) => r.restricted?.includes("client"))); noTargetIds(list);
    const bea = (await as(app, P.bea, "GET", `/api/v1/records/${alpha.id}`)).body.record;
    assert.deepEqual(bea.values.client, [link.Acme]); assert.equal(bea.restricted, undefined);
  });

  test("related lookups and activity: nothing of the listed workspace for a non-member", async () => {
    const rel = (await as(app, P.nora, "GET", `/api/v1/boards/${projects.id}/related?ids=${alpha.id}`)).body;
    assert.ok(rel.restricted.includes("client")); noTargetIds(rel);
    const activity = (await as(app, P.nora, "GET", `/api/v1/boards/${projects.id}/activity`)).body;
    for (const e of activity.items) for (const c of e.changes || []) if (c.field === "values.client") assert.deepEqual(c, { field: "values.client", from: null, to: null, restricted: true });
    noTargetIds(activity);
  });

  test("external API: an existing token whose owner isn't a member sees the cell as restricted", async () => {
    const res = await fetch(`${app.url}/api/v1/external/records/${alpha.id}`, { headers: { Authorization: `Bearer ${noraToken}` } });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.record.values.client, null); assert.ok(body.record.restricted.includes("client"));
    noTargetIds(body);
  });

  test("writes: linking a record of the listed workspace is refused exactly like a record that doesn't exist", async () => {
    const put = (ids) => as(app, P.nora, "PATCH", `/api/v1/records/${alpha.id}`, { expectedVersion: alpha.version, values: { client: ids } });
    const real = await put([link.Globex]), none = await put([new ObjectId().toHexString()]);
    assert.ok(real.status >= 400, JSON.stringify(real.body));
    assert.deepEqual([real.status, real.body?.error?.code], [none.status, none.body?.error?.code]);
    noTargetIds(real.body);
  });
});
