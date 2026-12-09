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

const TENANT = "00000000-0000-4000-8000-00000000a001";
const HOUR = 3600 * 1000;
const silent = { info() {}, warn() {}, error() {} };
const ADMIN = { view: true, admin: true, datasets: ["active", "all", "disabled", "guests"], who: "u-admin", jarcAccess: true };
const ADMIN_P1 = { view: true, admin: true, datasets: ["active", "all", "disabled", "guests"], who: "u-admin" };

// p1 A: Alpha admin + Beta member, live session. p2 B: JARC.Admin in a live session. p3 C: no memberships, live session.
// p4 D: Gamma viewer, no live session (administrator role unknown). p5 E: disabled in JARC (with an Alpha membership).
// Orphan: a JARC account with no directory record, usable, no session, no membership.
async function world({ policy = "development_shared", betaOpenEditing = false, accountMode = "off", listNames = [], ownerIndex = null } = {}) {
  const t = Date.UTC(2026, 11, 9, 9, 0, 0);
  const people = syntheticPeople(6, { seed: "s0" });
  people.forEach((d) => { d.account_enabled = true; d.user_type = "Member"; });
  const oid = (i) => people[i].user_id.toLowerCase();
  const W1 = new ObjectId(), W2 = new ObjectId(), W3 = new ObjectId();
  const u = Object.fromEntries(["A", "B", "C", "D", "E", "Orphan"].map((k) => [k, new ObjectId()]));
  const user = (id, entraObjectId, extra = {}) => ({ _id: id, source: "entra", tenantId: TENANT, entraObjectId, status: "active", createdAt: new Date(t - 30 * 24 * HOUR), lastLoginAt: new Date(t - 2 * HOUR), ...extra });
  const data = {
    users: [user(u.A, oid(0)), user(u.B, oid(1)), user(u.C, oid(2)), user(u.D, oid(3)), user(u.E, oid(4), { status: "disabled" }), user(u.Orphan, "11111111-2222-4333-8444-555555555555")],
    memberships: [["A", W1, "WORKSPACE_ADMIN"], ["A", W2, "MEMBER"], ["D", W3, "VIEWER"], ["E", W1, "WORKSPACE_ADMIN"]].map(([who, w, role]) => ({ workspaceId: w, userId: u[who], role, status: "active", createdAt: new Date(t - 10 * 24 * HOUR) })),
    workspaces: [{ _id: W1, name: "Alpha WS" }, { _id: W2, name: "Beta WS" }, { _id: W3, name: "Gamma WS", archived: true }],
    boards: [{ _id: new ObjectId(), workspaceId: W1, name: "Alpha board", publicId: 100001, archived: false }],
    sessions: [["A", false], ["B", true], ["C", false]].map(([who, isSystemAdmin]) => ({ userId: u[who], tenantId: TENANT, objectId: oid(["A", "B", "C"].indexOf(who)), isSystemAdmin, expiresAt: new Date(t + 4 * HOUR), idleExpiresAt: new Date(t + HOUR), lastSeenAt: new Date(t - 60 * 1000) }))
  };
  const calls = { other: 0 };
  const deny = new Proxy({}, { get: () => () => { calls.other += 1; throw new Error("unexpected repository call"); } });
  const repo = (method, fn) => new Proxy({ [method]: async (...a) => fn(...a) }, { get: (o, p) => (p in o ? o[p] : deny[p]) });
  const repos = {
    users: repo("listEntraForAccessIndex", () => data.users), memberships: repo("listForAccessIndex", () => data.memberships),
    workspaces: repo("listForAccessIndex", () => data.workspaces), boards: repo("listForAccessIndex", () => data.boards),
    sessions: repo("listLiveForAccessIndex", (now) => data.sessions.filter((s) => s.expiresAt > now))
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
    assert.deepEqual(inv.sections, ["A", "C", "D"]);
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
    assert.deepEqual(ws["Alpha WS"], { name: "Alpha WS", archived: false, accessToday: 5, accessAfter: 2, losingAccess: 3, adminsToday: 5, adminMembershipsToday: 1, adminMembershipsAfter: 1, systemAdminsAfter: 1, noAdminAfter: false });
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
