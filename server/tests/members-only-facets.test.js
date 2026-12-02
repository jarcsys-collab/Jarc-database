// MO1 x T2/T3 integration (owner decision 2026-12-01: MO1's authorization tests must cover the value-count endpoint).
// GET /boards/:id/records/facets (Quick filter counts, per-process FacetCache), GET /boards/:id/records/count and the record list
// under JARC_MEMBERS_ONLY_WORKSPACE_IDS. Real app, Entra sign-in, fake MongoDB, synthetic data only. Actors, under
// ACCESS_POLICY=development_shared:
//   nora  employee with shared access only (no membership in the listed workspace)
//   mia   real MEMBER of the listed workspace
//   wade  real WORKSPACE_ADMIN of the listed workspace (token issuer under tokenIssuance=workspace_admins)
//   sys   JARC.Admin
// Covered: 404 (same body as a missing board) for non-members on facets / count / list; members and JARC.Admin get counts; API
// keys: no facets or count route on the token API (404) and a bearer key on the session route is 401, issuance off refuses the
// listed workspace and a legacy key loses it, issuance workspace_admins reads only its own records; the facets cache scope carries
// members-only visibility and never serves a member's answer to a non-member; with the variable unset everything is bcffd41's
// behaviour (same answers for everyone with shared access, the same cache scope string, one shared entry).
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FakeMongoClient } = require("./support/fake-mongo");

const KEY = crypto.randomBytes(32);
const SECRET = "ZZSYNTHFACETSECRET"; // stored only in the listed workspace
const COLUMNS = [
  { key: "serial", label: "Item", type: "text", required: true },
  { key: "state", label: "State", type: "status", options: ["Open", "Done"] },
  { key: "notes", label: "Notes", type: "text" }
];
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
const code = (res) => res.body?.error?.code;
const enc = (params) => new URLSearchParams(Object.entries(params).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)])).toString();

describe("Members-only workspaces: Quick filter counts (facets), counts and the record list", () => {
  let issuer, fake, seed, app, people, listed, open, gBoard, uBoard, legacyToken;
  const clients = new Map();
  const browser = async (target, person) => {
    const key = `${target.url}|${person.name}`;
    if (!clients.has(key)) { const c = new SessionClient(target.url, target.entra.appOrigin); assert.equal((await c.signIn(person)).status, 201); clients.set(key, c); }
    return clients.get(key);
  };
  const as = async (person, method, url, body, target = app) => (await browser(target, person)).request(method, url, body);
  const userId = async (person, target) => (await as(person, "GET", "/api/v1/me", undefined, target)).body.user.id;
  const facets = (person, board, params = { keys: "state,notes" }, target = app) => as(person, "GET", `/api/v1/boards/${board.id}/records/facets?${enc(params)}`, undefined, target);
  const count = (person, board, target = app) => as(person, "GET", `/api/v1/boards/${board.id}/records/count`, undefined, target);
  const list = (person, board, target = app) => as(person, "GET", `/api/v1/boards/${board.id}/records`, undefined, target);
  const bearer = async (token, path, target = app) => { const res = await fetch(`${target.url}/api/v1${path}`, { headers: { Authorization: `Bearer ${token}` } }); const text = await res.text(); return { status: res.status, body: text ? JSON.parse(text) : null }; };
  const grantApiAdmin = (target, ...persons) => { const s = target.dataLayer.services.apiTokens; s.adminObjectIds = Object.freeze([...new Set([...(s.adminObjectIds || []), ...persons.map((p) => p.oid.toLowerCase())])]); };
  const start = (membersOnly) => startEntraApp({ issuer, fake, accessPolicy: "development_shared", apiTokens: { key: KEY, issuePerHour: 1000, maxActive: 1000 }, app: membersOnly ? { membersOnly } : {} });
  // Records the cache scope each facets request computed (routes/resources.js → RecordService.facets reading.scope).
  const spyScopes = (target) => {
    const svc = target.dataLayer.services.records, seen = [], original = svc.facets.bind(svc);
    svc.facets = async (boardId, query, reading) => { seen.push(reading.scope); return original(boardId, query, reading); };
    return seen;
  };
  const cacheOf = (target) => target.dataLayer.services.records.facetCache;

  before(async () => {
    issuer = await createTokenIssuer();
    fake = new FakeMongoClient();
    people = { nora: issuer.person("Nora Nonmember"), mia: issuer.person("Mia Member"), wade: issuer.person("Wade Wsadmin"), sys: issuer.person("Sys Admin", { admin: true }) };
    seed = await start(null);
    for (const p of Object.values(people)) await browser(seed, p);
    listed = (await as(people.sys, "POST", "/api/v1/workspaces", { name: "MOX Facet Space" }, seed)).body.workspace;
    open = (await as(people.sys, "POST", "/api/v1/workspaces", { name: "Open Facet Space" }, seed)).body.workspace;
    gBoard = (await as(people.sys, "POST", `/api/v1/workspaces/${listed.id}/boards`, { name: "Synthetic listed board", columns: COLUMNS }, seed)).body.board;
    uBoard = (await as(people.sys, "POST", `/api/v1/workspaces/${open.id}/boards`, { name: "Synthetic open board", columns: COLUMNS }, seed)).body.board;
    const rows = (prefix, n) => Array.from({ length: n }, (_, i) => ({ values: { serial: `${prefix} ${i}`, state: ["Open", "Done"][i % 2], notes: prefix } }));
    assert.equal((await as(people.sys, "POST", `/api/v1/boards/${gBoard.id}/records/batch`, { records: rows(SECRET, 5) }, seed)).status, 201);
    assert.equal((await as(people.sys, "POST", `/api/v1/boards/${uBoard.id}/records/batch`, { records: rows("Open", 3) }, seed)).status, 201);
    assert.equal((await as(people.sys, "POST", `/api/v1/workspaces/${listed.id}/members`, { userId: await userId(people.mia, seed), role: "MEMBER" }, seed)).status, 201);
    assert.equal((await as(people.sys, "POST", `/api/v1/workspaces/${listed.id}/members`, { userId: await userId(people.wade, seed), role: "WORKSPACE_ADMIN" }, seed)).status, 201);
    grantApiAdmin(seed, people.nora, people.wade);
    const issued = await as(people.nora, "POST", "/api/v1/me/api-tokens", { name: "Old key", scopes: ["read"], expiresAt: inDays(30), boardIds: [gBoard.id, uBoard.id] }, seed);
    assert.equal(issued.status, 201, JSON.stringify(issued.body));
    legacyToken = issued.body.secret;
    app = await start({ workspaceIds: [listed.id], tokenIssuance: "off" });
    grantApiAdmin(app, people.nora, people.wade);
  });
  after(async () => { await app?.close(); await seed?.close(); });

  test("non-members (shared access included) get the missing-board 404 on facets, count and list of a listed board", async () => {
    const missing = { id: new ObjectId().toHexString() };
    const pairs = [[facets(people.nora, gBoard), facets(people.nora, missing)], [count(people.nora, gBoard), count(people.nora, missing)], [list(people.nora, gBoard), list(people.nora, missing)]];
    for (const [real, none] of pairs) {
      const [a, b] = [await real, await none];
      assert.equal(a.status, 404); assert.deepEqual(a.body, b.body, "the same answer as a board that doesn't exist");
      assert.ok(!JSON.stringify(a.body).includes(SECRET));
    }
    // Unlisted boards keep shared access for the same person.
    assert.equal((await facets(people.nora, uBoard)).status, 200);
    assert.equal((await count(people.nora, uBoard)).body.total, 3);
  });

  test("members and JARC.Admin get the listed board's counts", async () => {
    for (const p of [people.mia, people.wade, people.sys]) {
      const f = await facets(p, gBoard);
      assert.equal(f.status, 200, `${p.name}: ${JSON.stringify(f.body).slice(0, 200)}`);
      assert.equal(f.body.total, 5);
      assert.ok(JSON.stringify(f.body.facets.notes).includes(SECRET), `${p.name} sees the listed board's values`);
      assert.equal((await count(p, gBoard)).body.total, 5);
      assert.equal((await list(p, gBoard)).body.items.length, 5);
    }
  });

  test("facets cache: the scope carries members-only visibility; a member's answer is never served to a non-member", async () => {
    const cache = cacheOf(app), scopes = spyScopes(app);
    cache.clear();
    // Listed board: mia's answer is cached; nora is refused BEFORE the cache is read (no hit, no extra entry).
    assert.equal((await facets(people.mia, gBoard)).status, 200);
    const entries = cache.entries.size, hits = cache.stats.hits;
    const refused = await facets(people.nora, gBoard);
    assert.equal(refused.status, 404); assert.ok(!JSON.stringify(refused.body).includes(SECRET));
    assert.equal(cache.stats.hits, hits, "no cache read for a refused reader"); assert.equal(cache.entries.size, entries);
    // Unlisted board, same role (shared WORKSPACE_ADMIN) and no restricted columns for both: the scope still differs, because the
    // listed workspace is hidden from nora and not from mia. Each is computed for its reader; a repeat is a hit for the same reader.
    scopes.length = 0;
    const h0 = cache.stats.hits;
    assert.equal((await facets(people.mia, uBoard)).status, 200);
    assert.equal((await facets(people.nora, uBoard)).status, 200);
    assert.equal(cache.stats.hits, h0, "nora's request is not served mia's entry");
    assert.equal((await facets(people.nora, uBoard)).status, 200);
    assert.equal(cache.stats.hits, h0 + 1, "the same reader's repeat is served from the cache");
    assert.deepEqual(scopes.slice(0, 2), ["WORKSPACE_ADMIN|", `WORKSPACE_ADMIN||mo:${listed.id}`]);
    // JARC.Admin sees every workspace: nothing hidden, so no members-only part.
    scopes.length = 0;
    await facets(people.sys, uBoard);
    assert.deepEqual(scopes, ["SYSTEM_ADMIN|"]);
  });

  test("facets cache, service level: the same request with another members-only scope is another entry", async () => {
    const svc = app.dataLayer.services.records, cache = cacheOf(app);
    cache.clear();
    const id = new ObjectId(gBoard.id), q = { keys: "notes" };
    const member = await svc.facets(id, q, { me: null, scope: "MEMBER|" });
    const h = cache.stats.hits;
    const other = await svc.facets(id, q, { me: null, scope: `WORKSPACE_ADMIN||mo:${listed.id}` });
    assert.equal(cache.stats.hits, h, "another scope never reads the member's entry");
    assert.equal(cache.entries.size, 2);
    assert.deepEqual(other.facets, member.facets); // computed fresh (service level has no authorization; the route refuses first)
  });

  test("API keys: no facets or count route on the token API; a key on the session route is 401; issuance off refuses the listed workspace", async () => {
    // nora's key was issued before the listing for both boards: the listed board is now out of reach everywhere.
    for (const path of [`/external/boards/${gBoard.id}/records/facets?keys=state`, `/external/boards/${gBoard.id}/records/count`, `/external/boards/${gBoard.id}/records`, `/external/boards/${gBoard.id}/columns/notes/values`]) {
      const r = await bearer(legacyToken, path);
      assert.equal(r.status, 404, path); assert.ok(!JSON.stringify(r.body).includes(SECRET), path);
    }
    assert.equal((await bearer(legacyToken, `/external/boards/${uBoard.id}/records`)).status, 200, "unlisted board: unchanged");
    assert.equal((await bearer(legacyToken, `/external/boards/${uBoard.id}/records/facets?keys=state`)).status, 404, "no facets route for keys at all");
    for (const path of [`/boards/${gBoard.id}/records/facets?keys=state`, `/boards/${gBoard.id}/records/count`, `/boards/${uBoard.id}/records/facets?keys=state`]) {
      assert.equal((await bearer(legacyToken, path)).status, 401, `session route with a key: ${path}`);
    }
    const body = { name: "Probe", scopes: ["read"], expiresAt: inDays(30), workspaceId: listed.id, boardIds: [gBoard.id] };
    assert.equal((await as(people.nora, "POST", "/api/v1/me/api-tokens", body)).status, 404);
    assert.equal(code(await as(people.wade, "POST", "/api/v1/me/api-tokens", body)), "MEMBERS_ONLY_TOKENS", "issuance off: even its Workspace admin");
  });

  test("issuance workspace_admins: the Workspace admin's key reads its records, still has no facets route; non-members' keys don't", async () => {
    const strict = await start({ workspaceIds: [listed.id], tokenIssuance: "workspace_admins" });
    try {
      grantApiAdmin(strict, people.nora, people.wade);
      const made = await as(people.wade, "POST", "/api/v1/me/api-tokens", { name: "Listed reader", scopes: ["read"], expiresAt: inDays(30), workspaceId: listed.id, boardIds: [gBoard.id] }, strict);
      assert.equal(made.status, 201, JSON.stringify(made.body));
      assert.equal((await bearer(made.body.secret, `/external/boards/${gBoard.id}/records`, strict)).status, 200);
      assert.equal((await bearer(made.body.secret, `/external/boards/${gBoard.id}/records/facets?keys=state`, strict)).status, 404);
      assert.equal((await bearer(made.body.secret, `/boards/${gBoard.id}/records/facets?keys=state`, strict)).status, 401);
      assert.equal((await bearer(legacyToken, `/external/boards/${gBoard.id}/columns/notes/values`, strict)).status, 404);
    } finally { await strict.close(); }
  });

  test("a board that becomes hidden (membership removed): every Quick panel request, per column or batched, gets the same bare 404; the member's cached answer is never served", async () => {
    const hana = issuer.person("Hana Hidden");
    const hanaId = await userId(hana, app);
    assert.equal((await as(people.sys, "POST", `/api/v1/workspaces/${listed.id}/members`, { userId: hanaId, role: "MEMBER" })).status, 201);
    const cache = cacheOf(app);
    cache.clear();
    const asked = [{ keys: "state,notes" }, { keys: "state" }, { keys: "notes", search: "ZZ" }];
    for (const q of asked) assert.equal((await facets(hana, gBoard, q)).status, 200, "a member: counts (and cache entries)");
    assert.ok(cache.entries.size >= 3);
    const row = (await as(people.sys, "GET", `/api/v1/workspaces/${listed.id}/members`)).body.items.find((m) => (m.user?.id || m.userId) === hanaId);
    assert.ok(row, "hana's membership row");
    assert.ok((await as(people.sys, "DELETE", `/api/v1/workspaces/${listed.id}/members/${row.id}`)).status < 300);
    const missing = await facets(hana, { id: new ObjectId().toHexString() }, { keys: "state" });
    const hits = cache.stats.hits;
    // The Quick panel's per-column retry (each key alone), batches, value search, an unknown key: one answer, the missing-board 404.
    for (const q of [...asked, { keys: "nokey" }, { keys: "state", limit: "999" }]) {
      const r = await facets(hana, gBoard, q);
      assert.equal(r.status, 404, JSON.stringify(q)); assert.deepEqual(r.body, missing.body, JSON.stringify(q));
      assert.equal("total" in (r.body || {}) || "facets" in (r.body || {}), false); assert.ok(!JSON.stringify(r.body).includes(SECRET));
    }
    for (const r of [await count(hana, gBoard), await list(hana, gBoard)]) { assert.equal(r.status, 404); assert.equal(r.body?.total, undefined); assert.equal(r.body?.items, undefined); }
    assert.equal(cache.stats.hits, hits, "no cache read after access was lost");
  });

  test("unset (bcffd41 behaviour): shared access reads the board, every reader gets the same answer and shares ONE cache entry", async () => {
    const scopes = spyScopes(seed), cache = cacheOf(seed);
    cache.clear();
    const answers = [];
    for (const p of [people.nora, people.mia, people.sys]) {
      const f = await facets(p, gBoard, { keys: "state,notes" }, seed);
      assert.equal(f.status, 200, p.name); answers.push(f.body);
      assert.equal((await count(p, gBoard, seed)).body.total, 5);
    }
    assert.deepEqual(answers[1], answers[0]); assert.deepEqual(answers[2], answers[0]);
    // bcffd41's scope is `${role}|${restricted}`: unchanged while nothing is listed (no members-only part, no extra read).
    assert.deepEqual(scopes, ["WORKSPACE_ADMIN|", "WORKSPACE_ADMIN|", "SYSTEM_ADMIN|"]);
    assert.equal(cache.entries.size, 2, "nora and mia (same scope) share one entry; JARC.Admin has its own, as on bcffd41");
    assert.equal((await bearer(legacyToken, `/external/boards/${gBoard.id}/records`, seed)).status, 200, "the old key reads it while unlisted");
  });
});
