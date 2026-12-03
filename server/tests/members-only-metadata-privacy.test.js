// Members-only workspace METADATA privacy (owner decision 2026-12-01, EM plan 53 §12.6; auth/access.js hiddenWorkspaceIds), through
// the REAL app (createApp with Employee Management P2 + P3, API keys, Entra sign-in) on the fake MongoDB. Synthetic data only.
// Policy: development_shared + beta open editing (production-like). One listed workspace carries the ZZ-SYNTH- marker; a second
// ZZ-SYNTH- workspace is NOT listed (the marker alone never hides anything).
//
// Actor classes (every one an Employee Management administrator unless said otherwise):
//   emA     EM administrator only: not a member, no JARC.Admin                         -> may NOT see the listed workspace
//   emM     EM administrator and a real VIEWER member of the listed workspace          -> may see it
//   emSys   EM administrator with JARC.Admin (isSystemAdmin through adminFlags)        -> may see it
//   emSam   EM administrator and the designated Super Admin (JARC_SUPER_ADMIN_*)      -> may see it (names only, no records)
//   viewer  EM viewer (no JARC access fields at all)                                   -> may NOT see it
// Targets: tina (sole usable WORKSPACE_ADMIN of the listed workspace, MEMBER of the open one), zed (MEMBER of the listed one and of
// the unlisted ZZ-SYNTH- one).
// Surfaces: EM status, records (JARC fields), filters, value lists (dropdowns), profile, access page, Manage access, access history,
// the sole-admin refusal, membership writes by reference, and the same with the variable unset (today: everything named).
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { SessionClient, startApp } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FakeMongoClient } = require("./support/fake-mongo");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase } = require("../src/db/bootstrap");
const { createDataLayer } = require("../src/data-layer");
const { MemoryFileStore } = require("../src/files/file-store");
const { createEntraVerifier } = require("../src/auth/entra-token");
const { createEmployees, profileId } = require("../src/employees");
const fm = require("../src/fabric/filter-model");
const { EmployeeFakeClient, syntheticPeople, COLLECTION, DB_NAME, TEST_ID_KEY } = require("./support/employee-fake");

const BASE = "/api/v1/admin/employees";
const KEYS = ["emA", "emM", "emSys", "emSam", "viewer", "tina", "zed", "uma", "vic"];
const SECRET = "ZZ-SYNTH-MOP Secret", OPEN = "MOP Open", MARKED = "ZZ-SYNTH-MOP Unlisted";
const and = (...items) => ({ v: 1, op: "and", items });
const enc = (model) => fm.encodeFilterParam(model);
const silent = () => ({ lines: [], errors: [], error() {}, warn() {}, info() {} });

describe("members-only workspace metadata privacy (Employee Management)", () => {
  let issuer, P, fake, unlisted, listed, roleBased, roleBasedUnset, W = {}, secretRef;
  const clients = new Map();
  const idOf = (k) => profileId(TEST_ID_KEY, P[k].oid);

  async function boot(membersOnly, { policy = "development_shared" } = {}) {
    const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
    await connection.connect();
    await ensureDatabase(connection.db);
    const logger = silent();
    const dataLayer = createDataLayer({ connection, logger, fileStore: new MemoryFileStore(), environment: "test" });
    const docs = syntheticPeople(KEYS.length, { seed: "mop" });
    KEYS.forEach((k, i) => { docs[i].user_id = P[k].oid; docs[i].user_type = "Member"; docs[i].account_enabled = !["uma", "vic"].includes(k); });
    const config = Object.defineProperty({ enabled: true, collection: COLLECTION, dbName: DB_NAME, tenantId: issuer.config.tenantId, viewerObjectIds: [P.viewer.oid], adminObjectIds: [P.emA.oid, P.emM.oid, P.emSys.oid, P.emSam.oid], accessAdmin: true }, "uri", { value: "mongodb://directory.invalid", enumerable: false });
    const employees = createEmployees({ config, createClient: () => new EmployeeFakeClient({ docs }), idKey: TEST_ID_KEY, logger });
    const started = await startApp({ dataLayer, logger, employees, auth: { mode: "entra", entra: issuer.config, verify: createEntraVerifier({ ...issuer.config, keySet: issuer.keySet }) }, accessPolicy: policy, betaOpenEditing: policy === "development_shared", accounts: { mode: "off", superAdmin: { tenantId: issuer.config.tenantId, objectId: P.emSam.oid } }, apiTokens: { key: Buffer.alloc(32, 9), adminObjectIds: [] }, employeeWriteLimiter: () => true, ...(membersOnly ? { membersOnly } : {}) });
    return { ...started, db: connection.db, repos: dataLayer.repos, dataLayer, close: async () => { await started.close(); await employees.close(); } };
  }
  const as = async (target, k, method, path, body) => {
    const key = `${target.url}|${k}`;
    if (!clients.has(key)) { const c = new SessionClient(target.url, issuer.config.appOrigin); assert.equal((await c.signIn(P[k])).status, 201, `sign-in ${k}`); clients.set(key, c); }
    return clients.get(key).request(method, path, body);
  };
  const userOf = (k) => listed.db.collection("users").findOne({ tenantId: issuer.config.tenantId, entraObjectId: P[k].oid });
  const RECORDS = `${BASE}/all/records?fields=displayName,jarcWorkspaces,jarcMemberships,jarcWorkspaceRole,jarcAccessSource&limit=200`;
  const rowOf = (body, k) => body.items.find((r) => r.id === idOf(k))?.values;
  // Every EM read an administrator can make about the targets (the JSON text of each).
  const reads = async (target, k) => {
    const paths = [`${BASE}/status`, RECORDS, `${BASE}/all/values?field=jarcWorkspaces`, `${BASE}/all/values?field=jarcWorkspaceRole`,
      `${BASE}/all/records?fields=displayName&filter=${enc(and({ field: "jarcWorkspaces", op: "eq", value: SECRET }))}`,
      ...["tina", "zed"].flatMap((t) => [`${BASE}/all/records/${idOf(t)}`, `${BASE}/all/records/${idOf(t)}/jarc-access`, `${BASE}/all/records/${idOf(t)}/manage-access`, `${BASE}/all/records/${idOf(t)}/access-history`])];
    const out = {};
    for (const p of paths) { const r = await as(target, k, "GET", p); out[p] = { status: r.status, body: r.body }; }
    return out;
  };
  const secrets = () => [SECRET, W.secret.toHexString(), secretRef, "ZZ-SYNTH-MOP Secret".toLowerCase()];
  const leaks = (value) => { const text = JSON.stringify(value); return secrets().filter((s) => s && text.includes(s)); };

  before(async () => {
    issuer = await createTokenIssuer();
    P = Object.fromEntries(KEYS.map((k) => [k, issuer.person(`Synthetic ${k}`, k === "emSys" ? { admin: true } : {})]));
    fake = new FakeMongoClient();
    unlisted = await boot(null);
    for (const k of KEYS) await as(unlisted, k, "GET", "/api/v1/me");
    const now = new Date();
    for (const [key, name, i] of [["secret", SECRET, 1], ["open", OPEN, 2], ["marked", MARKED, 3]]) { W[key] = new ObjectId(); await unlisted.db.collection("workspaces").insertOne({ _id: W[key], name, archived: false, position: i, createdAt: now, updatedAt: now, version: 1 }); }
    const uid = async (k) => (await unlisted.db.collection("users").findOne({ entraObjectId: P[k].oid }))._id;
    await unlisted.repos.memberships.add({ workspaceId: W.open, userId: await uid("tina"), role: "MEMBER", now });
    await unlisted.repos.memberships.add({ workspaceId: W.secret, userId: await uid("emM"), role: "VIEWER", now });
    await unlisted.repos.memberships.add({ workspaceId: W.secret, userId: await uid("zed"), role: "MEMBER", now });
    await unlisted.repos.memberships.add({ workspaceId: W.marked, userId: await uid("zed"), role: "MEMBER", now });
    await unlisted.repos.memberships.add({ workspaceId: W.secret, userId: await uid("uma"), role: "MEMBER", now });
    // tina becomes the listed workspace's only Workspace admin through Employee Management (an audit entry naming it).
    const rows = (await as(unlisted, "emSys", "GET", `${BASE}/all/records/${idOf("tina")}/manage-access`)).body.workspaces;
    secretRef = rows.find((w) => w.name === SECRET).workspaceRef;
    assert.equal((await as(unlisted, "emSys", "POST", `${BASE}/all/records/${idOf("tina")}/memberships`, { workspaceRef: secretRef, role: "WORKSPACE_ADMIN" })).status, 201);
    // A board with history in the listed workspace, then moved (before listing) to the open one.
    const mb = (await as(unlisted, "emSys", "POST", `/api/v1/workspaces/${W.secret}/boards`, { name: "MOP Moved Board", columns: [{ key: "serial", label: "Item", type: "text", required: true }] })).body.board;
    assert.equal((await as(unlisted, "emSys", "POST", `/api/v1/boards/${mb.id}/records`, { values: { serial: "Made while hidden" } })).status, 201);
    const mv = await as(unlisted, "emSys", "POST", `/api/v1/boards/${mb.id}/move`, { expectedVersion: (await as(unlisted, "emSys", "GET", `/api/v1/boards/${mb.id}`)).body.board.version, workspaceId: W.open.toHexString() });
    assert.equal(mv.status, 200, JSON.stringify(mv.body));
    W.movedBoard = mb.id;
    // zed's JARC API keys: one only in the listed workspace, one in the open one (stored directly; never used).
    const zedId = await uid("zed"), later = new Date(Date.now() + 30 * 86400000);
    for (const [name, ws] of [["MOP hidden key", W.secret], ["MOP open key", W.open]]) await unlisted.db.collection("apiTokens").insertOne({ _id: new ObjectId(), publicId: `mop${name.length}${ws.toHexString().slice(-6)}`, digest: "synthetic", name, ownerUserId: zedId, workspaceId: ws, boardIds: [], scopes: ["read"], createdAt: now, expiresAt: later, revokedAt: null, lastUsedAt: null, requestCount: 0, rotatedFromId: null, rotatedToId: null });
    // Fix 5 (records): a board with a record in the listed workspace, and API keys for it issued (before listing) by the Super
    // Admin identity (not a member) and by the member.
    const rb = (await as(unlisted, "emSys", "POST", `/api/v1/workspaces/${W.secret}/boards`, { name: "MOP Records Board", columns: [{ key: "serial", label: "Item", type: "text", required: true }] })).body.board;
    assert.equal((await as(unlisted, "emSys", "POST", `/api/v1/boards/${rb.id}/records`, { values: { serial: "Hidden record" } })).status, 201);
    W.recordsBoard = rb.id;
    unlisted.dataLayer.services.apiTokens.adminObjectIds = Object.freeze([P.emSam.oid.toLowerCase(), P.emM.oid.toLowerCase()]);
    W.keys = {};
    for (const k of ["emSam", "emM"]) {
      const made = await as(unlisted, k, "POST", "/api/v1/me/api-tokens", { name: `MOP records key ${k}`, scopes: ["read"], expiresAt: new Date(Date.now() + 86400000).toISOString(), boardIds: [rb.id] });
      assert.equal(made.status, 201, JSON.stringify(made.body));
      W.keys[k] = made.body.secret;
    }
    listed = await boot({ workspaceIds: [W.secret.toHexString()], tokenIssuance: "off" });
    roleBased = await boot({ workspaceIds: [W.secret.toHexString()], tokenIssuance: "off" }, { policy: "role_based" });
    roleBasedUnset = await boot(null, { policy: "role_based" });
  });
  after(async () => { await roleBasedUnset?.close(); await roleBased?.close(); await listed?.close(); await unlisted?.close(); });

  test("variables unset: every administrator sees the workspace everywhere, as today", async () => {
    for (const k of ["emA", "emM", "emSys", "emSam"]) {
      const r = await reads(unlisted, k);
      const tina = rowOf(r[RECORDS].body, "tina");
      assert.equal(tina.jarcWorkspaces, [OPEN, SECRET].sort().join(", "), k);
      assert.equal(tina.jarcMemberships, 2, k);
      assert.ok(leaks(r).includes(SECRET), `${k} sees the name`);
    }
  });

  test("listed: an EM administrator who is not authorized sees no name, ID, reference, placeholder or count of it", async () => {
    const r = await reads(listed, "emA");
    for (const [p, x] of Object.entries(r)) assert.equal(x.status, 200, p);
    // (The filter request echoes the caller's own text as appliedFilter: it is checked by its result below, not for the name.)
    assert.deepEqual(Object.entries(r).filter(([p, x]) => !p.includes("filter=") && leaks(x).length).map(([p]) => p), []);
    assert.ok(!JSON.stringify(r).includes("Restricted workspace"));
    const tina = rowOf(r[RECORDS].body, "tina"), zed = rowOf(r[RECORDS].body, "zed");
    assert.deepEqual([tina.jarcWorkspaces, tina.jarcMemberships, tina.jarcWorkspaceRole, tina.jarcAccessSource], [OPEN, 1, "Member", "Membership and shared access"]);
    // The unlisted ZZ-SYNTH- workspace is not hidden: the marker counts only when listed.
    assert.deepEqual([zed.jarcWorkspaces, zed.jarcMemberships], [MARKED, 1]);
    assert.deepEqual(r[`${BASE}/all/values?field=jarcWorkspaces`].body.values.map((v) => v.value).filter(Boolean).sort(), [MARKED, OPEN].sort());
    assert.deepEqual(r[`${BASE}/all/records?fields=displayName&filter=${enc(and({ field: "jarcWorkspaces", op: "eq", value: SECRET }))}`].body.items, [], "filtering by the hidden name finds nobody");
    const access = r[`${BASE}/all/records/${idOf("tina")}/jarc-access`].body;
    assert.deepEqual(access.workspaces.filter((w) => w.membership).map((w) => w.name), [OPEN]);
    const manage = r[`${BASE}/all/records/${idOf("tina")}/manage-access`].body;
    assert.ok(!manage.workspaces.some((w) => w.workspaceRef === secretRef));
    // tina is still protected as the only usable admin there: the warning has no name and no count.
    const warn = manage.warnings.find((w) => w.code === "LAST_WORKSPACE_ADMIN_OF");
    assert.deepEqual(warn.workspaces, []);
    assert.doesNotMatch(warn.message, /:/);
    assert.equal(manage.actions.find((a) => a.action === "suspend").code, "LAST_USABLE_WORKSPACE_ADMIN");
    // History: the entry about the hidden workspace is left out (not "Deleted workspace").
    const history = r[`${BASE}/all/records/${idOf("tina")}/access-history`].body.items;
    assert.equal(history.filter((h) => h.action === "employee.membership.added").length, 0);
    assert.ok(!history.some((h) => h.workspace === "Deleted workspace"));
  });

  test("listed: the sole-admin refusal and membership writes by reference give the hidden workspace away nowhere", async () => {
    const loaded = (await as(listed, "emA", "GET", `${BASE}/all/records/${idOf("tina")}/manage-access`)).body;
    const res = await as(listed, "emA", "POST", `${BASE}/all/records/${idOf("tina")}/access`, { action: "suspend", reason: "Synthetic check", expectedState: loaded.account.state, expectedVersion: loaded.version });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, "LAST_USABLE_WORKSPACE_ADMIN");
    assert.deepEqual(leaks(res.body), []);
    assert.equal((await userOf("tina")).status, "active", "still refused (safety), whatever the viewer may see");
    const unknown = await as(listed, "emA", "POST", `${BASE}/all/records/${idOf("zed")}/memberships`, { workspaceRef: "A".repeat(22), role: "VIEWER" });
    const hidden = await as(listed, "emA", "POST", `${BASE}/all/records/${idOf("zed")}/memberships`, { workspaceRef: secretRef, role: "VIEWER" });
    assert.deepEqual([hidden.status, hidden.body], [unknown.status, unknown.body], "a hidden reference answers like an unknown one");
    assert.equal(hidden.body.error.code, "WORKSPACE_NOT_FOUND");
  });

  test("listed: a member, a JARC administrator and the designated Super Admin still see it (the Super Admin: names only)", async () => {
    for (const k of ["emM", "emSys", "emSam"]) {
      const r = await reads(listed, k);
      const tina = rowOf(r[RECORDS].body, "tina");
      assert.equal(tina.jarcWorkspaces, [OPEN, SECRET].sort().join(", "), k);
      assert.equal(tina.jarcMemberships, 2, k);
      assert.ok(r[`${BASE}/all/records/${idOf("tina")}/manage-access`].body.workspaces.some((w) => w.name === SECRET), k);
      assert.ok(r[`${BASE}/all/records/${idOf("tina")}/access-history`].body.items.some((h) => h.workspace === SECRET), k);
    }
    assert.equal((await as(listed, "emSam", "GET", `/api/v1/workspaces/${W.secret}`)).status, 404, "metadata never grants the workspace itself");
    assert.ok(!(await as(listed, "emSam", "GET", "/api/v1/workspaces")).body.items.some((w) => w.id === W.secret.toHexString()));
  });

  test("listed: an EM viewer has no JARC fields and sees nothing of it", async () => {
    for (const p of [`${BASE}/status`, `${BASE}/active/records?limit=200`, `${BASE}/active/records/${idOf("tina")}`]) {
      const r = await as(listed, "viewer", "GET", p);
      assert.equal(r.status, 200, p);
      assert.deepEqual(leaks(r.body), [], p);
    }
    assert.equal((await as(listed, "viewer", "GET", `${BASE}/all/values?field=jarcWorkspaces`)).status, 403);
  });

  // Owner MO1 fix 5: seeing workspace METADATA never grants RECORDS. Record access per actor class, configuration active (listed)
  // and inactive (unset), under shared access and role_based. The Super Admin identity (no JARC.Admin claim, not a member) sees
  // names but gets records only where everyone does (shared, unset); EM roles never matter; API keys follow their own scope
  // (the listed workspace here is a ZZ-SYNTH- validation workspace: closed to every key once listed).
  test("fix 5: metadata visibility never grants record access (every actor class, configuration active and inactive)", async () => {
    const records = async (app, k) => (await as(app, k, "GET", `/api/v1/boards/${W.recordsBoard}/records`)).status;
    const expected = {
      "unset shared": [unlisted, { emSam: 200, emSys: 200, emM: 200, emA: 200, viewer: 200 }],
      "unset role_based": [roleBasedUnset, { emSam: 404, emSys: 200, emM: 200, emA: 404, viewer: 404 }],
      "listed shared": [listed, { emSam: 404, emSys: 200, emM: 200, emA: 404, viewer: 404 }],
      "listed role_based": [roleBased, { emSam: 404, emSys: 200, emM: 200, emA: 404, viewer: 404 }]
    };
    for (const [label, [app, want]] of Object.entries(expected)) {
      const got = {};
      for (const k of Object.keys(want)) got[k] = await records(app, k);
      assert.deepEqual(got, want, label);
    }
    // The Super Admin sees the name in administration but never the workspace's records in the app.
    assert.ok(JSON.stringify((await as(listed, "emSam", "GET", `${BASE}/all/records/${idOf("tina")}/jarc-access`)).body).includes(SECRET));
    const key = async (app, k) => (await fetch(`${app.url}/api/v1/external/boards/${W.recordsBoard}/records`, { headers: { Authorization: `Bearer ${W.keys[k]}` } })).status;
    assert.deepEqual([await key(unlisted, "emSam"), await key(unlisted, "emM")], [200, 200], "unset: keys read as before");
    assert.deepEqual([await key(listed, "emSam"), await key(listed, "emM")], [403, 403], "listed validation workspace: closed to every key");
  });

  test("listed: app surfaces (workspaces, search, activity) follow access for the unauthorized administrator", async () => {
    for (const p of ["/api/v1/workspaces", "/api/v1/activity", `/api/v1/search?q=${encodeURIComponent("ZZ-SYNTH")}`, `/api/v1/search/global?q=${encodeURIComponent("ZZ-SYNTH")}`]) {
      const r = await as(listed, "emA", "GET", p);
      assert.equal(r.status, 200, p);
      assert.deepEqual(leaks(r.body), [], p);
    }
    assert.equal((await as(listed, "emA", "GET", `/api/v1/workspaces/${W.secret}/members`)).status, 404);
  });

  // Release blocker (owner 2026-12-01): "Disabled in Entra, still has JARC access" is never "No" for a viewer who can't see every
  // workspace. role_based (no shared access), both people disabled in Entra and active in JARC: uma's only access is the hidden
  // workspace, vic has none at all. The restricted viewer gets the SAME unknown answer for both (no oracle); an unrestricted viewer
  // gets the truth.
  test("offboarding: a viewer who can't see everything gets 'unknown', identical with and without hidden access", async () => {
    const F = `${BASE}/all/records?fields=displayName,jarcDisabledWithAccess,jarcAccessSource,jarcMemberships&limit=200`;
    for (const k of ["uma", "vic"]) await as(roleBased, k, "GET", "/api/v1/me");
    const restricted = (await as(roleBased, "emA", "GET", F)).body, full = (await as(roleBased, "emSys", "GET", F)).body;
    const pick = (body, k) => { const v = rowOf(body, k); return [v.jarcDisabledWithAccess, v.jarcAccessSource, v.jarcMemberships]; };
    assert.deepEqual(pick(restricted, "uma"), pick(restricted, "vic"), "indistinguishable");
    assert.deepEqual(pick(restricted, "uma"), [null, "Unknown (not all workspaces are visible to you)", 0]);
    // Review 55 R-4 (owner rule): vic is still usable (a session or Fabric keys may work), so even the unrestricted viewer gets
    // Unknown, never "No"; uma's workspace access is visible to them: true.
    assert.deepEqual([pick(full, "uma")[0], pick(full, "vic")[0]], [true, null], "the unrestricted viewer: true where seen, else Unknown");
    assert.match((await as(roleBased, "emSys", "GET", `${BASE}/all/records/${idOf("vic")}/jarc-access`)).body.notes.join(" "), /open JARC session, Fabric Data API keys or Fabric Data reader access may still work/);
    const filtered = (await as(roleBased, "emA", "GET", `${BASE}/all/records?fields=displayName&filter=${enc(and({ field: "jarcDisabledWithAccess", op: "isFalse" }))}`)).body.items.map((r) => r.id);
    assert.ok(!filtered.includes(idOf("uma")) && !filtered.includes(idOf("vic")), "never listed as 'No'");
    const status = (await as(roleBased, "emA", "GET", `${BASE}/status`)).body.jarcAccess;
    assert.deepEqual([status.disabledWithAccess, status.disabledWithAccessAtLeast, status.disabledWithAccessUnknown], [0, true, 2], "a lower bound plus the unknown count, both from visible data only");
    const fullStatus = (await as(roleBased, "emSys", "GET", `${BASE}/status`)).body.jarcAccess;
    assert.deepEqual([fullStatus.disabledWithAccess, fullStatus.disabledWithAccessAtLeast, fullStatus.disabledWithAccessUnknown], [1, true, 1], "R-4: vic is unknown for everyone");
    const a = (await as(roleBased, "emA", "GET", `${BASE}/all/records/${idOf("uma")}/jarc-access`)).body, b = (await as(roleBased, "emA", "GET", `${BASE}/all/records/${idOf("vic")}/jarc-access`)).body;
    assert.equal(a.account.entraDisabledWithAccess, null);
    assert.deepEqual([a.account.entraDisabledWithAccess, a.notes, a.workspaces, a.boards], [b.account.entraDisabledWithAccess, b.notes, b.workspaces, b.boards]);
    assert.ok(a.notes.some((n) => /can't confirm that the person has no JARC access left/.test(n)));
    assert.deepEqual(leaks([restricted, a, b]), []);
    // Suspend (person-wide) ends all access, hidden included: a definite answer for everyone afterwards.
    const loaded = (await as(roleBased, "emA", "GET", `${BASE}/all/records/${idOf("uma")}/manage-access`)).body;
    assert.equal((await as(roleBased, "emA", "POST", `${BASE}/all/records/${idOf("uma")}/access`, { action: "suspend", reason: "Synthetic offboarding", expectedState: loaded.account.state, expectedVersion: loaded.version })).status, 200);
    assert.equal(rowOf((await as(roleBased, "emA", "GET", F)).body, "uma").jarcDisabledWithAccess, false);
  });

  test("fix 3: the last-admin refusal names nothing for a restricted administrator, and names for an unrestricted one", async () => {
    const restricted = (await as(listed, "emA", "GET", `${BASE}/all/records/${idOf("tina")}/manage-access`)).body;
    const full = (await as(listed, "emSys", "GET", `${BASE}/all/records/${idOf("tina")}/manage-access`)).body;
    const GENERIC = "This person is the only usable Workspace admin of a workspace, so Suspend and Revoke are refused here. Ask a JARC administrator to complete it.";
    assert.equal(restricted.actions.find((a) => a.action === "suspend").reason, GENERIC);
    assert.deepEqual(restricted.warnings.find((w) => w.code === "LAST_WORKSPACE_ADMIN_OF"), { code: "LAST_WORKSPACE_ADMIN_OF", message: GENERIC, workspaces: [] });
    assert.deepEqual(full.warnings.find((w) => w.code === "LAST_WORKSPACE_ADMIN_OF").workspaces, [SECRET]);
  });

  test("fix 4: moved-board history: entries made while hidden are left out; every move's origin is blank for a restricted viewer", async () => {
    const board = (await as(listed, "emA", "GET", `/api/v1/boards/${W.movedBoard}/activity`)).body.items;
    assert.ok(board.length > 0);
    assert.ok(!board.some((a) => a.workspaceId === W.secret.toHexString()), "no entry recorded in the hidden workspace");
    const move = board.find((a) => a.action === "board.moved");
    assert.deepEqual(move.changes.find((c) => c.field === "workspaceId"), { field: "workspaceId", from: null, to: W.open.toHexString() });
    assert.deepEqual(leaks(board), []);
    const feed = (await as(listed, "emA", "GET", "/api/v1/activity")).body.items.find((a) => a.action === "board.moved" && a.boardId === W.movedBoard);
    assert.equal(feed.changes.find((c) => c.field === "workspaceId").from, null);
    // The JARC administrator (unrestricted) sees the whole history and the origin.
    const full = (await as(listed, "emSys", "GET", `/api/v1/boards/${W.movedBoard}/activity`)).body.items;
    assert.ok(full.some((a) => a.workspaceId === W.secret.toHexString()));
    assert.equal(full.find((a) => a.action === "board.moved").changes.find((c) => c.field === "workspaceId").from, W.secret.toHexString());
    // Nothing listed: unchanged.
    assert.equal((await as(unlisted, "emA", "GET", `/api/v1/boards/${W.movedBoard}/activity`)).body.items.find((a) => a.action === "board.moved").changes.find((c) => c.field === "workspaceId").from, W.secret.toHexString());
  });

  test("fix 2/4: key counts leave hidden keys out; person-wide Revoke still revokes every key, hidden ones included, without counting them", async () => {
    const zedKeys = () => listed.db.collection("apiTokens").find({ name: /^MOP .* key$/ }).toArray();
    assert.equal((await as(listed, "emA", "GET", `${BASE}/all/records/${idOf("zed")}/manage-access`)).body.tokens.jarcActive, 1);
    assert.equal((await as(listed, "emSys", "GET", `${BASE}/all/records/${idOf("zed")}/manage-access`)).body.tokens.jarcActive, 2);
    const loaded = (await as(listed, "emA", "GET", `${BASE}/all/records/${idOf("zed")}/manage-access`)).body;
    const res = await as(listed, "emA", "POST", `${BASE}/all/records/${idOf("zed")}/access`, { action: "revoke", reason: "Synthetic offboarding", confirm: "REVOKE", expectedState: loaded.account.state, expectedVersion: loaded.version });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.result.tokensRevoked.jarc, 1, "the hidden key isn't counted for this administrator");
    assert.equal(res.body.result.tokensRevoked.jarcAtLeast, true, "R-3: the count is marked as a lower bound");
    assert.deepEqual(leaks(res.body), []);
    assert.ok((await zedKeys()).every((k) => k.revokedAt instanceof Date), "both keys, the hidden one included, are revoked");
  });

  // Review 55 R-3: the lower-bound flag is set for EVERY restricted administrator, whether or not hidden keys exist (vic has none).
  test("R-3: jarcActiveAtLeast for every restricted administrator, never for an unrestricted one", async () => {
    assert.equal((await as(listed, "emA", "GET", `${BASE}/all/records/${idOf("vic")}/manage-access`)).body.tokens.jarcActiveAtLeast, true);
    assert.equal((await as(listed, "emA", "GET", `${BASE}/all/records/${idOf("tina")}/manage-access`)).body.tokens.jarcActiveAtLeast, true);
    assert.equal((await as(listed, "emSys", "GET", `${BASE}/all/records/${idOf("vic")}/manage-access`)).body.tokens.jarcActiveAtLeast, undefined);
    assert.equal((await as(unlisted, "emA", "GET", `${BASE}/all/records/${idOf("vic")}/manage-access`)).body.tokens.jarcActiveAtLeast, undefined, "nothing listed: as before");
  });

  // Review 55 R-1: past the server's fill bound (2,020 entries) a page may be empty WITH a cursor; following it reaches every
  // later visible entry (the UI then shows Load more: tests/mo1-offboarding-ui.test.js).
  // Owner decision (review 55 F-2): hidden entries are excluded in the query, so pages have exactly the unrestricted shape: full
  // pages, a short page only at the proven end (nextBefore null), never an empty page with a cursor, one read per request.
  test("F-2: behind 2,200 hidden entries every page is full until the proven end, with one read per request", async () => {
    const umaId = (await listed.db.collection("users").findOne({ entraObjectId: P.uma.oid }))._id, base = Date.now() - 2 * 86400000;
    const entry = (i, ws, name) => ({ _id: new ObjectId(), action: "employee.membership.added", targetUserId: umaId, actorUserId: null, actorName: name, changes: [], workspaceId: ws, result: "ok", source: "employee_management", at: new Date(base + i * 1000) });
    await listed.db.collection("accountAudit").insertMany([...[0, 1, 2, 3, 4, 5, 6].map((i) => entry(i, W.open, "Synthetic old")), ...Array.from({ length: 2200 }, (_, i) => entry(10 + i, W.secret, "Synthetic hidden"))]);
    const repo = listed.repos.accountAudit, original = repo.listForTarget.bind(repo);
    let reads = 0;
    repo.listForTarget = (args) => { reads += 1; return original(args); };
    try {
      let before = null, pages = [];
      do {
        const r0 = reads;
        const page = (await as(listed, "emA", "GET", `${BASE}/all/records/${idOf("uma")}/access-history?limit=3${before ? `&before=${before}` : ""}`)).body;
        assert.equal(reads - r0, 1, "exactly one read per page");
        pages.push(page); before = page.nextBefore;
      } while (before && pages.length < 20);
      const sizes = pages.map((p) => p.items.length);
      assert.ok(sizes.slice(0, -1).every((n) => n === 3), `full pages until the end: ${sizes}`);
      assert.equal(pages.at(-1).nextBefore, null, "the end is proven");
      assert.ok(pages.every((p) => p.items.length > 0 || p.nextBefore === null), "never an empty page with a cursor");
      const seen = pages.flatMap((p) => p.items);
      assert.equal(seen.filter((h) => h.actor === "Synthetic old").length, 7, "every visible entry is reachable");
      assert.ok(!seen.some((h) => h.actor === "Synthetic hidden"));
      assert.deepEqual(leaks(pages), []);
    } finally { repo.listForTarget = original; }
  });

  // External API write access (03-OFFBOARDING-DESIGN.md §9) made "My keys" self-service: every signed-in employee gets 200 with
  // their OWN keys only (before: 403 API_ADMIN_REQUIRED for non-administrators). Membership still grants no administration.
  test("workspace membership alone never grants API key management", async () => {
    const list = await as(listed, "emM", "GET", "/api/v1/me/api-tokens");
    assert.equal(list.status, 200);
    assert.equal(list.body.isKeyAdmin, false, "not an API administrator");
    assert.ok(list.body.items.every((t) => t.mine), "only their own keys");
    const activity = await as(listed, "emM", "GET", "/api/v1/me/api-tokens/activity");
    assert.equal(activity.status, 200);
    const me = (await as(listed, "emM", "GET", "/api/v1/me")).body.user.id;
    assert.ok(activity.body.items.every((e) => !e.owner || e.owner.id === me), "only their own keys' activity");
  });

  test("M-4: access history pages are full until the real end, even behind 150 hidden entries", async () => {
    const vicId = (await listed.db.collection("users").findOne({ entraObjectId: P.vic.oid }))._id, base = Date.now() - 86400000;
    const entry = (i, ws) => ({ _id: new ObjectId(), action: "employee.membership.added", targetUserId: vicId, actorUserId: null, actorName: "Synthetic", changes: [], workspaceId: ws, result: "ok", source: "employee_management", at: new Date(base + i * 1000) });
    await listed.db.collection("accountAudit").insertMany([...[0, 1, 2].map((i) => entry(i, W.open)), ...Array.from({ length: 150 }, (_, i) => entry(100 + i, W.secret))]);
    const p1 = (await as(listed, "emA", "GET", `${BASE}/all/records/${idOf("vic")}/access-history?limit=2`)).body;
    const mine = (items) => items.filter((h) => h.actor === "Synthetic");
    assert.equal(mine(p1.items).length, 2);
    assert.ok(p1.nextBefore);
    const p2 = (await as(listed, "emA", "GET", `${BASE}/all/records/${idOf("vic")}/access-history?limit=2&before=${p1.nextBefore}`)).body;
    assert.equal(mine([...p1.items, ...p2.items]).length, 3);
    assert.deepEqual(leaks([p1, p2]), []);
  });

  // Review I-1: the restricted administrator is pointed to a JARC administrator (never to a screen they can't use), and the JARC
  // administrator can complete the offboarding: make someone else an admin of the hidden workspace, then Suspend.
  test("I-1: restricted wording points to a JARC administrator; the JARC administrator completes the offboarding", async () => {
    const vic = (await as(roleBased, "emA", "GET", `${BASE}/all/records/${idOf("vic")}/manage-access`)).body;
    const warn = vic.warnings.find((w) => w.code === "ENTRA_DISABLED_WITH_ACCESS").message;
    assert.match(warn, /ask a JARC administrator/);
    assert.doesNotMatch(warn, /Developer → API Keys/);
    assert.doesNotMatch((await as(roleBased, "emSys", "GET", `${BASE}/all/records/${idOf("vic")}/manage-access`)).body.warnings.find((w) => w.code === "ENTRA_DISABLED_WITH_ACCESS").message, /ask a JARC administrator/);
    const tina = (await as(listed, "emA", "GET", `${BASE}/all/records/${idOf("tina")}/manage-access`)).body;
    const refused = await as(listed, "emA", "POST", `${BASE}/all/records/${idOf("tina")}/access`, { action: "suspend", reason: "Synthetic offboarding", expectedState: tina.account.state, expectedVersion: tina.version });
    assert.deepEqual([refused.status, refused.body.error.code, refused.body.error.message], [409, "LAST_USABLE_WORKSPACE_ADMIN", "This person is the only usable Workspace admin of a workspace, so Suspend and Revoke are refused here. Ask a JARC administrator to complete it."]);
    const ref = (await as(listed, "emSys", "GET", `${BASE}/all/records/${idOf("emM")}/manage-access`)).body.workspaces.find((w) => w.name === SECRET).workspaceRef;
    assert.equal((await as(listed, "emSys", "PATCH", `${BASE}/all/records/${idOf("emM")}/memberships/${ref}`, { role: "WORKSPACE_ADMIN" })).status, 200);
    const again = (await as(listed, "emSys", "GET", `${BASE}/all/records/${idOf("tina")}/manage-access`)).body;
    assert.equal((await as(listed, "emSys", "POST", `${BASE}/all/records/${idOf("tina")}/access`, { action: "suspend", reason: "Synthetic offboarding", expectedState: again.account.state, expectedVersion: again.version })).status, 200);
    assert.equal((await userOf("tina")).status, "suspended");
  });

  // Doc 55 F-3: the history query's server time limit answers 503 HISTORY_TIMEOUT, no partial data, the same for every viewer class.
  test("F-3: a history query that hits maxTimeMS is 503 HISTORY_TIMEOUT, identical for restricted and unrestricted viewers", async () => {
    const repo = listed.repos.accountAudit, original = repo.listForTarget;
    repo.listForTarget = async () => { throw Object.assign(new Error("operation exceeded time limit"), { name: "MongoServerError", code: 50, codeName: "MaxTimeMSExpired" }); };
    try {
      const answers = [];
      for (const k of ["emA", "emSys", "emSam"]) {
        const r = await as(listed, k, "GET", `${BASE}/all/records/${idOf("vic")}/access-history`);
        answers.push({ status: r.status, body: r.body });
      }
      assert.equal(answers[0].status, 503);
      assert.equal(answers[0].body.error.code, "HISTORY_TIMEOUT");
      assert.match(answers[0].body.error.message, /taking too long.*Try again/);
      assert.ok(!("items" in answers[0].body), "no partial data");
      assert.deepEqual(answers[1], answers[0]); assert.deepEqual(answers[2], answers[0]);
    } finally { repo.listForTarget = original; }
  });
});
