// Employee Management P4-1, S0 inventory (src/employees/role-based-inventory.js; EM plan 24-P4-A4 §2): "what if role_based",
// read-only, from the P2 JARC access index. In memory only: counting stand-ins for the five bounded reads and the read-only
// directory fake. Synthetic people only ("Synthetic Person N", @example.com), invented IDs.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { Access } = require("../src/auth/access");
const { createEmployees, JarcAccessIndex, profileId } = require("../src/employees");
const { changeCode } = require("../src/employees/role-based-inventory");
const { EmployeeFakeClient, syntheticPeople, COLLECTION, DB_NAME, TEST_ID_KEY } = require("./support/employee-fake");
const { FakeMongoClient } = require("./support/fake-mongo");

const TENANT = "00000000-0000-4000-8000-00000000a001";
const HOUR = 3600 * 1000;
const silent = { info() {}, warn() {}, error() {} };
const ADMIN = { view: true, admin: true, datasets: ["active", "all", "disabled", "guests"], who: "u-admin", jarcAccess: true };
const ADMIN_P1 = { view: true, admin: true, datasets: ["active", "all", "disabled", "guests"], who: "u-admin" };

// p1 A: Alpha admin + Beta member, live session. p2 B: JARC.Admin in a live session. p3 C: no memberships, live session.
// p4 D: Gamma viewer, no live session (administrator role unknown). p5 E: disabled in JARC (with an Alpha membership).
// Orphan: a JARC account with no directory record, usable, no session, no membership.
async function world({ policy = "development_shared", betaOpenEditing = false, accountMode = "off", listNames = [], ownerIndex = null, evidence = null } = {}) {
  const t = Date.UTC(2026, 11, 9, 9, 0, 0);
  const people = syntheticPeople(6, { seed: "s0" });
  people.forEach((d) => { d.account_enabled = true; d.user_type = "Member"; });
  const oid = (i) => people[i].user_id.toLowerCase();
  const W1 = new ObjectId(), W2 = new ObjectId(), W3 = new ObjectId(), B1 = new ObjectId(), B2 = new ObjectId();
  const u = Object.fromEntries(["A", "B", "C", "D", "E", "Orphan"].map((k) => [k, new ObjectId()]));
  const user = (id, entraObjectId, extra = {}) => ({ _id: id, source: "entra", tenantId: TENANT, entraObjectId, status: "active", createdAt: new Date(t - 30 * 24 * HOUR), lastLoginAt: new Date(t - 2 * HOUR), ...extra });
  const data = {
    users: [user(u.A, oid(0)), user(u.B, oid(1)), user(u.C, oid(2)), user(u.D, oid(3)), user(u.E, oid(4), { status: "disabled" }), user(u.Orphan, "11111111-2222-4333-8444-555555555555")],
    memberships: [["A", W1, "WORKSPACE_ADMIN"], ["A", W2, "MEMBER"], ["D", W3, "VIEWER"], ["E", W1, "WORKSPACE_ADMIN"]].map(([who, w, role]) => ({ workspaceId: w, userId: u[who], role, status: "active", createdAt: new Date(t - 10 * 24 * HOUR) })),
    workspaces: [{ _id: W1, name: "Alpha WS" }, { _id: W2, name: "Beta WS" }, { _id: W3, name: "Gamma WS", archived: true }],
    boards: [{ _id: B1, workspaceId: W1, name: "Alpha board", publicId: 100001, archived: false }, { _id: B2, workspaceId: W2, name: "Beta board", publicId: 100002, archived: false }],
    sessions: [["A", false], ["B", true], ["C", false]].map(([who, isSystemAdmin]) => ({ userId: u[who], tenantId: TENANT, objectId: oid(["A", "B", "C"].indexOf(who)), isSystemAdmin, expiresAt: new Date(t + 4 * HOUR), idleExpiresAt: new Date(t + HOUR), lastSeenAt: new Date(t - 60 * 1000) }))
  };
  const calls = { other: 0 };
  const deny = new Proxy({}, { get: () => () => { calls.other += 1; throw new Error("unexpected repository call"); } });
  const repo = (method, fn, extra = {}) => new Proxy({ [method]: async (...a) => fn(...a), ...extra }, { get: (o, p) => (p in o ? o[p] : deny[p]) });
  // evidence(ctx) → { activities, boards, workspaces, tokens } documents for the S0 evidence reads (fake-mongo collections).
  const ev = evidence ? evidence({ W1, W2, W3, B1, B2, u, t }) : null;
  const fakeDb = ev ? new FakeMongoClient().db("synthetic_evidence") : null;
  const coll = async (name, docs) => { const c = fakeDb.collection(name); if (docs.length) await c.insertMany(docs); return c; };
  const evColl = ev ? { activities: await coll("activities", ev.activities || []), boards: await coll("boards", ev.boards || []), workspaces: await coll("workspaces", ev.workspaces || []), tokens: await coll("apiTokens", ev.tokens || []) } : null;
  const repos = {
    users: repo("listEntraForAccessIndex", () => data.users), memberships: repo("listForAccessIndex", () => data.memberships),
    workspaces: repo("listForAccessIndex", () => data.workspaces, evColl ? { collection: evColl.workspaces } : {}), boards: repo("listForAccessIndex", () => data.boards, evColl ? { collection: evColl.boards } : {}),
    sessions: repo("listLiveForAccessIndex", (now) => data.sessions.filter((s) => s.expiresAt > now)),
    ...(evColl ? { activities: { collection: evColl.activities }, apiTokens: { tokens: evColl.tokens } } : {})
  };
  const config = Object.defineProperty({ enabled: true, collection: COLLECTION, dbName: DB_NAME, tenantId: TENANT, viewerObjectIds: [], adminObjectIds: [] }, "uri", { value: "mongodb://directory.invalid", enumerable: false });
  const employees = createEmployees({ config, createClient: () => new EmployeeFakeClient({ docs: people }), idKey: TEST_ID_KEY, now: () => t, logger: silent });
  const membersOnly = data.workspaces.filter((w) => listNames.includes(w.name)).map((w) => w._id.toHexString());
  const superAdmin = ownerIndex === null ? null : { tenantId: TENANT, objectId: oid(ownerIndex) };
  const access = new Access(repos, { policy, betaOpenEditing, accountMode, membersOnly, superAdmin });
  const index = new JarcAccessIndex({ repos, access, tenantId: TENANT, employeesConfig: config, now: () => t, logger: silent });
  const idOf = (i) => profileId(TEST_ID_KEY, people[i].user_id);
  const secrets = [...data.users.map((x) => String(x._id)), ...data.users.map((x) => x.entraObjectId), String(W1), String(W2), String(W3), TENANT];
  // inv(): the owner's view (person rows) unless names: false.
  const inv = (index2 = index, { owner = true } = {}) => employees.service.roleBasedInventory({}, ADMIN, index2, { owner });
  return { people, data, calls, index, service: employees.service, idOf, secrets, W2, inv };
}
const personBy = (inv, id) => inv.people.items.find((p) => p.id === id);
const cellsOf = (inv, p) => Object.fromEntries(p.cells.map((c) => [inv.workspaces[c.workspace].name, [c.today, c.after, c.code]]));

describe("changeCode", () => {
  test("every transition", () => {
    assert.equal(changeCode("WORKSPACE_ADMIN", "WORKSPACE_ADMIN"), "SAME");
    assert.equal(changeCode(null, null), "SAME");
    assert.equal(changeCode("WORKSPACE_ADMIN", null), "ADMIN_TO_NONE");
    assert.equal(changeCode("WORKSPACE_ADMIN", "MEMBER"), "ADMIN_TO_MEMBER");
    assert.equal(changeCode("WORKSPACE_ADMIN", "VIEWER"), "ADMIN_TO_VIEWER");
    assert.equal(changeCode("MEMBER", null), "MEMBER_TO_NONE");
    assert.equal(changeCode("VIEWER", null), "VIEWER_TO_NONE");
    assert.equal(changeCode("MEMBER", "VIEWER"), "LOWER");
    assert.equal(changeCode("VIEWER", "MEMBER"), "HIGHER");
  });
});

describe("S0 inventory under shared access", () => {
  test("section A: today vs after, per person and workspace", async () => {
    const w = await world();
    const inv = await w.inv();
    assert.deepEqual(inv.sections, ["A", "C", "D"], "no evidence repositories in this world: B and E unavailable");
    assert.deepEqual([inv.usage.available, inv.tokens.available], [false, false]);
    assert.deepEqual(inv.projectedPolicy, { accessPolicy: "role_based", betaOpenEditing: false });
    assert.equal(inv.policy.shared, true);
    assert.deepEqual(inv.workspaces.map((x) => x.name), ["Alpha WS", "Beta WS", "Gamma WS"]);
    const a = personBy(inv, w.idOf(0));
    assert.deepEqual([a.code, a.jarcAdmin, a.workspacesToday, a.workspacesAfter, a.losesWorkspaceCreateDelete], ["LOSES_SOME", "no", 3, 2, true]);
    assert.deepEqual(cellsOf(inv, a), { "Beta WS": ["WORKSPACE_ADMIN", "MEMBER", "ADMIN_TO_MEMBER"], "Gamma WS": ["WORKSPACE_ADMIN", null, "ADMIN_TO_NONE"] });
    const b = personBy(inv, w.idOf(1));
    assert.deepEqual([b.code, b.jarcAdmin, b.losesWorkspaceCreateDelete], ["SAME", "yes", false]);
    assert.deepEqual(b.cells, [], "SAME cells are never listed (counted in totals.cellCodes.SAME)");
    const c = personBy(inv, w.idOf(2));
    assert.deepEqual([c.code, c.workspacesAfter], ["LOST_ALL", 0]);
    const d = personBy(inv, w.idOf(3));
    assert.deepEqual([d.code, d.jarcAdmin, d.adminRoleUnknown], ["LOSES_SOME", "unknown", true]);
    assert.deepEqual(cellsOf(inv, d)["Gamma WS"], ["WORKSPACE_ADMIN", "VIEWER", "ADMIN_TO_VIEWER"]);
    assert.equal(personBy(inv, w.idOf(4)), undefined, "disabled in JARC: no access today or after, not listed");
    const orphan = personBy(inv, null);
    assert.deepEqual([orphan.name, orphan.code], [null, "LOST_ALL"]);
    assert.deepEqual(inv.people.items.map((p) => p.code), ["LOST_ALL", "LOST_ALL", "LOSES_SOME", "LOSES_SOME", "SAME"], "most severe first");
    assert.equal(a.name, w.people[0].display_name);
  });

  test("sections C and D and the totals", async () => {
    const w = await world();
    const inv = await w.inv();
    const ws = Object.fromEntries(inv.workspaces.map((x) => [x.name, x]));
    assert.deepEqual(ws["Alpha WS"], { name: "Alpha WS", archived: false, accessToday: 5, accessAfter: 2, losingAccess: 3, losingUsedAccess: 0, adminsToday: 5, adminMembershipsToday: 1, adminMembershipsAfter: 1, systemAdminsAfter: 1, creator: null, noAdminAfter: false });
    assert.deepEqual([ws["Beta WS"].accessAfter, ws["Beta WS"].adminMembershipsAfter, ws["Beta WS"].noAdminAfter], [2, 0, true]);
    assert.deepEqual([ws["Gamma WS"].archived, ws["Gamma WS"].noAdminAfter], [true, true]);
    assert.deepEqual(inv.global, { loseCreateWorkspaces: 4, loseDeleteWorkspaces: 4, jarcAdmin: { yes: 1, no: 2, unknown: 2 }, owner: null });
    assert.deepEqual([inv.totals.people, inv.totals.usable, inv.totals.lostAll, inv.totals.losesSome, inv.totals.same, inv.totals.adminRoleUnknownWithLoss, inv.totals.withoutDirectoryRecord], [6, 5, 2, 2, 1, 2, 1]);
    assert.equal(inv.totals.cellCodes.SAME + inv.totals.cellsChanged, 15);
    assert.equal(inv.people.items.reduce((n, p) => n + p.cells.length, 0), inv.totals.cellsChanged, "only changed cells are listed");
    assert.ok(inv.notes.some((n) => /unknown/.test(n)));
    assert.equal(inv.stale, false);
  });

  test("beta open editing alone counts as shared access", async () => {
    const w = await world({ policy: "role_based", betaOpenEditing: true });
    const inv = await w.inv();
    assert.equal(personBy(inv, w.idOf(2)).code, "LOST_ALL");
  });
});

describe("S0 inventory: nothing to change", () => {
  for (const [label, opts] of [["role_based", { policy: "role_based" }], ["ACCOUNT_MANAGEMENT=enforced (overrides shared access)", { accountMode: "enforced" }]]) {
    test(label, async () => {
      const w = await world(opts);
      const inv = await w.inv();
      assert.equal(inv.policy.shared, false);
      assert.equal(inv.totals.cellsChanged, 0);
      assert.equal(inv.global.loseCreateWorkspaces, 0);
      assert.ok(inv.people.items.every((p) => p.code === "SAME" && p.cells.length === 0));
      assert.ok(inv.notes.some((n) => /already off/.test(n)));
    });
  }
});

describe("S0 inventory: members-only workspaces and metadata privacy", () => {
  test("a listed workspace ignores shared access today, so nothing changes there", async () => {
    const w = await world({ listNames: ["Beta WS"] });
    const inv = await w.inv();
    const beta = inv.workspaces.find((x) => x.name === "Beta WS");
    assert.deepEqual([beta.membersOnly, beta.accessToday, beta.accessAfter, beta.losingAccess], [true, 2, 2, 0]);
    assert.equal(cellsOf(inv, personBy(inv, w.idOf(0)))["Beta WS"], undefined, "unchanged: not listed");
  });

  test("a viewer who can't see the listed workspace gets it in no row, count or total", async () => {
    const w = await world({ listNames: ["Beta WS"] });
    const hidden = new Set([w.W2.toHexString()]);
    const inv = await w.inv(w.index.forViewer(hidden));
    const text = JSON.stringify(inv);
    assert.ok(!text.includes("Beta WS"));
    assert.deepEqual(inv.workspaces.map((x) => x.name), ["Alpha WS", "Gamma WS"]);
    assert.ok(inv.people.items.every((p) => p.cells.every((c) => c.workspace < 2)));
    assert.equal(personBy(inv, w.idOf(0)).workspacesToday, 2);
  });
});

describe("S0 inventory: names for the owner only (A4 §2)", () => {
  test("another Employee Management administrator gets counts only: no rows, no names, no profile IDs", async () => {
    const w = await world();
    const inv = await w.inv(w.index, { owner: false });
    assert.deepEqual(inv.people, { total: 5, countsOnly: true });
    const text = JSON.stringify(inv);
    for (let i = 0; i < 6; i += 1) { assert.ok(!text.includes(w.idOf(i)), `profile ID p${i + 1}`); assert.ok(!text.includes(w.people[i].display_name), `name p${i + 1}`); }
    assert.equal(inv.totals.lostAll, 2, "the counts are the same as the owner's");
    assert.ok(inv.notes.some((n) => /owner only/.test(n)));
    const ownerView = await w.inv();
    assert.equal(ownerView.people.items.length, 5);
  });

  test("the default is counts only (names must be asked for)", async () => {
    const w = await world();
    assert.equal((await w.service.roleBasedInventory({}, ADMIN, w.index)).people.countsOnly, true);
  });

  test("D: whether the configured owner keeps administration everywhere", async () => {
    const keeps = await world({ ownerIndex: 1 }); // p2: JARC.Admin in a live session
    assert.deepEqual((await keeps.inv()).global.owner, { found: true, jarcAdmin: "yes", keepsAdminEverywhere: true, workspacesWithoutAdmin: 0 });
    const loses = await world({ ownerIndex: 0 }); // p1: Workspace admin of Alpha only
    assert.deepEqual((await loses.inv()).global.owner, { found: true, jarcAdmin: "no", keepsAdminEverywhere: false, workspacesWithoutAdmin: 2 });
    const absent = await world({ ownerIndex: 5 }); // p6: no JARC account
    assert.deepEqual((await absent.inv(absent.index, { owner: false })).global.owner, { found: false });
  });
});

describe("S0 inventory: audience, parameters, reads, privacy", () => {
  test("only jarcAccess callers; no query parameters", async () => {
    const w = await world();
    await assert.rejects(w.service.roleBasedInventory({}, ADMIN_P1, w.index), { code: "EMPLOYEES_FORBIDDEN" });
    await assert.rejects(w.service.roleBasedInventory({}, ADMIN, null), { code: "EMPLOYEES_FORBIDDEN" });
    await assert.rejects(w.service.roleBasedInventory({ x: "1" }, ADMIN, w.index), { code: "VALIDATION_ERROR" });
  });

  test("no object ID, JARC user ID, workspace ID or tenant in the answer; no other repository call", async () => {
    const w = await world();
    const text = JSON.stringify(await w.inv()).toLowerCase();
    for (const s of w.secrets) assert.ok(!text.includes(String(s).toLowerCase()), s);
    assert.equal(w.calls.other, 0);
  });
});

describe("owner.js", () => {
  const { isOwner, ownerObjectId } = require("../src/employees/owner");
  const OWNER = "00000000-0000-4000-8000-0000000000c3";
  const access = (accountMode = "off") => new Access({}, { accountMode, superAdmin: { tenantId: TENANT, objectId: OWNER.toUpperCase() } });
  const entra = (oid, extra = {}) => ({ kind: "entra", tenantId: TENANT, entraObjectId: oid, ...extra });
  test("the configured Super Admin identity, or an active Super Admin account; never JARC.Admin or an API key", () => {
    assert.equal(isOwner(entra(OWNER), access()), true);
    assert.equal(isOwner(entra("00000000-0000-4000-8000-0000000000d4", { isSystemAdmin: true }), access()), false, "JARC.Admin is not the owner");
    assert.equal(isOwner({ ...entra(OWNER), kind: "api_token_owner" }, access()), false);
    assert.equal(isOwner({ ...entra(OWNER), tenantId: "00000000-0000-4000-8000-00000000b002" }, access()), false, "another tenant");
    assert.equal(isOwner(entra(OWNER), new Access({}, {})), false, "no owner configured");
    assert.equal(ownerObjectId(access(), TENANT), OWNER);
    assert.equal(ownerObjectId(access(), "00000000-0000-4000-8000-00000000b002"), null);
  });
});

describe("S0 inventory: section B (usage evidence)", () => {
  const recent = (t) => new Date(t - 5 * 24 * HOUR), old = (t) => new Date(t - 120 * 24 * HOUR);
  const evidence = ({ W1, W2, W3, u, t }) => ({
    activities: [
      ...Array.from({ length: 3 }, () => ({ workspaceId: W3, actorUserId: u.A, createdAt: recent(t) })), // A used Gamma (loses it)
      { workspaceId: W1, actorUserId: u.C, createdAt: old(t) }, // C: only older than 90 days → not counted
      { workspaceId: W2, actorUserId: u.D, createdAt: recent(t) }
    ],
    boards: [{ workspaceId: W1, createdBy: u.C }], // C created a board in Alpha (loses it)
    workspaces: [{ _id: W1, createdBy: u.A }, { _id: W2, createdBy: u.E }, { _id: W3 }]
  });
  test("per cell and person; totals tell used from unused access", async () => {
    const w = await world({ evidence });
    const inv = await w.inv();
    assert.deepEqual(inv.sections, ["A", "B", "C", "D", "E"]);
    assert.deepEqual([inv.usage.available, inv.usage.days, inv.usage.signedInDays, inv.usage.truncated], [true, 90, 30, false]);
    const a = personBy(inv, w.idOf(0));
    assert.deepEqual(a.cells.find((c) => inv.workspaces[c.workspace].name === "Gamma WS").usage, { activity: 3, boardsCreated: 0 });
    assert.deepEqual(a.usage, { activity: 3, boardsCreated: 0, losesUsedWorkspaces: 1 });
    assert.equal(a.signedInWithin30Days, true);
    const c = personBy(inv, w.idOf(2));
    assert.deepEqual(c.usage, { activity: 0, boardsCreated: 1, losesUsedWorkspaces: 1 }, "activity older than 90 days isn't counted");
    const d = personBy(inv, w.idOf(3));
    assert.deepEqual(d.usage, { activity: 1, boardsCreated: 0, losesUsedWorkspaces: 1 });
    // A (Gamma), C (Alpha), D (Beta) lose a used workspace; the orphan loses only unused access.
    assert.deepEqual([inv.usage.cellsLosingUsedAccess, inv.usage.peopleLosingUsedAccess, inv.usage.peopleLosingUnusedAccessOnly], [3, 3, 1]);
    assert.equal(inv.usage.signedInRecently, 5, "every usable account last signed in 2 hours ago");
  });
  test("C: the workspace creator is active, inactive or unknown", async () => {
    const w = await world({ evidence });
    const ws = Object.fromEntries((await w.inv()).workspaces.map((x) => [x.name, x.creator]));
    assert.deepEqual(ws, { "Alpha WS": "active", "Beta WS": "inactive", "Gamma WS": "unknown" });
  });
  test("counts only for a non-owner: no per-person usage", async () => {
    const w = await world({ evidence });
    const inv = await w.inv(w.index, { owner: false });
    assert.equal(inv.usage.peopleLosingUsedAccess, 3);
    assert.ok(!("items" in inv.people));
  });
  test("a failed evidence read leaves B out and the rest answers", async () => {
    const w = await world({ evidence });
    w.index.repos.activities.collection.aggregate = () => { throw Object.assign(new Error("synthetic outage"), { name: "MongoNetworkError" }); };
    w.index.repos.boards.collection.aggregate = w.index.repos.activities.collection.aggregate;
    const inv = await w.inv();
    assert.deepEqual([inv.usage.available, inv.sections.includes("B"), inv.totals.lostAll], [false, false, 2]);
    assert.ok(inv.notes.some((n) => /Usage evidence couldn't be read/.test(n)));
  });
  test("the evidence is read once per index state", async () => {
    const w = await world({ evidence });
    let n = 0;
    const real = w.index.repos.activities.collection.aggregate.bind(w.index.repos.activities.collection);
    w.index.repos.activities.collection.aggregate = (...a) => { n += 1; return real(...a); };
    await w.inv(); await w.inv(); await w.inv(w.index, { owner: false });
    assert.equal(n, 1);
  });
});

describe("S0 inventory: section E (API-key impact)", () => {
  const future = (t) => new Date(t + 365 * 24 * HOUR);
  const key = (extra) => ({ revokedAt: null, scopes: ["read"], name: "Synthetic key", requestCount: 7, createdAt: new Date(0), ...extra });
  const evidence = ({ W1, W2, W3, B1, B2, u, t }) => ({
    tokens: [
      key({ name: "A both", ownerUserId: u.A, workspaceId: W1, workspaceIds: [W1, W2], boardIds: [B1, B2], expiresAt: future(t) }), // OK (admin W1, member W2)
      key({ name: "C alpha", ownerUserId: u.C, workspaceId: W1, boardIds: [B1], expiresAt: future(t) }), // STOPS (shared only)
      key({ name: "D two", ownerUserId: u.D, workspaceId: W1, workspaceIds: [W1, W3], boardIds: [B1], expiresAt: future(t) }), // STOPS: D has Gamma, but no board there
      key({ name: "B admin", ownerUserId: u.B, workspaceId: W2, boardIds: [B2], expiresAt: future(t) }), // STOPS: JARC.Admin never rescues a key
      key({ name: "E disabled", ownerUserId: u.E, workspaceId: W1, boardIds: [B1], expiresAt: future(t) }), // already stopped
      key({ name: "Ghost", ownerUserId: new ObjectId(), workspaceId: W1, boardIds: [B1], expiresAt: future(t) }), // owner not matched
      key({ name: "Revoked", ownerUserId: u.A, workspaceId: W1, boardIds: [B1], expiresAt: future(t), revokedAt: new Date(t) }),
      key({ name: "Expired", ownerUserId: u.A, workspaceId: W1, boardIds: [B1], expiresAt: new Date(t - 1000) }),
      key({ name: "Fabric", ownerUserId: u.C, product: "fabric", scopes: ["sales.read"], expiresAt: future(t) })
    ]
  });
  test("codes per key, Fabric unaffected, revoked and expired keys not read", async () => {
    const w = await world({ evidence });
    const inv = await w.inv();
    assert.equal(inv.tokens.available, true);
    assert.deepEqual(inv.tokens.codes, { TOKEN_STOPS: 3, TOKEN_NARROWED: 0, OWNER_NOT_MATCHED: 1, TOKEN_ALREADY_STOPPED: 1, TOKEN_OK: 1 });
    assert.equal(inv.tokens.fabricUnaffected, 1);
    const byName = Object.fromEntries(inv.tokens.items.map((x) => [x.name, x]));
    assert.deepEqual(Object.keys(byName).sort(), ["A both", "B admin", "C alpha", "D two", "E disabled", "Ghost"]);
    assert.deepEqual([byName["A both"].boardsToday, byName["A both"].boardsAfter, byName["A both"].workspaces], [2, 2, ["Alpha WS", "Beta WS"]]);
    assert.deepEqual([byName["C alpha"].code, byName["C alpha"].owner.id], ["TOKEN_STOPS", w.idOf(2)]);
    assert.equal(byName["B admin"].code, "TOKEN_STOPS");
    assert.deepEqual(byName.Ghost.owner, { id: null, name: null });
    assert.equal(inv.tokens.items[0].code, "TOKEN_STOPS", "most severe first");
  });
  test("narrowed: some boards stay readable", async () => {
    const w = await world({ evidence: ({ W1, W2, B1, B2, u, t }) => ({ tokens: [key({ ownerUserId: u.A, workspaceId: W1, workspaceIds: [W1, W2], boardIds: [B1, B2], expiresAt: future(t) })] }) });
    assert.equal((await w.inv()).tokens.codes.TOKEN_OK, 1, "A is a member of both workspaces");
    const n = await world({ evidence: ({ W1, W2, B1, B2, u, t }) => ({ tokens: [key({ ownerUserId: u.A, workspaceId: W1, workspaceIds: [W1, W2], boardIds: [B1, B2], expiresAt: future(t) })] }) });
    n.data.memberships.splice(1, 1); // A no longer a Beta member: Beta readable today (shared), not after
    assert.equal((await n.inv()).tokens.codes.TOKEN_NARROWED, 1);
  });
  test("non-owner: counts only; a hidden workspace is never named", async () => {
    const w = await world({ evidence, listNames: ["Beta WS"] });
    const other = await w.inv(w.index, { owner: false });
    assert.deepEqual([other.tokens.countsOnly, "items" in other.tokens], [true, false]);
    const hidden = new Set([w.W2.toHexString()]);
    const inv = await w.inv(w.index.forViewer(hidden));
    const text = JSON.stringify(inv);
    assert.ok(!text.includes("Beta WS"));
    assert.ok(!inv.tokens.items.some((x) => x.name === "B admin"), "a key only on the hidden workspace is left out");
    for (const s of w.secrets) assert.ok(!text.toLowerCase().includes(String(s).toLowerCase()), s);
  });
});
