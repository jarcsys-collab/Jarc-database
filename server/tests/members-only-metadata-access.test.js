// The ONE workspace-metadata rule (owner decision 2026-12-01, EM plan 53 §12.6): Access.metadataAdmin / hiddenWorkspaceIds /
// canSeeWorkspaceMetadata, every actor class × listed / unlisted / nothing listed, with stub repositories (reads counted).
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { Access } = require("../src/auth/access");

const TENANT = "00000000-0000-4000-8000-0000000000aa", OWNER_OID = "00000000-0000-4000-8000-0000000000b1";
const LISTED = new ObjectId(), OTHER_LISTED = new ObjectId(), OPEN = new ObjectId();
const user = (name) => ({ userId: new ObjectId(), kind: "entra", isSystemAdmin: false, tenantId: TENANT, entraObjectId: `00000000-0000-4000-8000-${String(name).padStart(12, "0")}`, account: null });

function world({ listed = [LISTED, OTHER_LISTED], accountMode = "off", superAdmin = { tenantId: TENANT, objectId: OWNER_OID }, memberships = [] } = {}) {
  const reads = { memberships: 0 };
  const repos = { memberships: { listForUser: async (userId) => { reads.memberships += 1; return memberships.filter((m) => m.userId.equals(userId)); }, findActive: async () => null }, workspaces: { list: async () => [] } };
  const access = new Access(repos, { policy: "development_shared", accountMode, membersOnly: listed.map((id) => id.toHexString()), superAdmin });
  return { access, reads };
}
const ids = async (access, actor) => [...await access.hiddenWorkspaceIds(actor)].sort();

describe("workspace metadata privacy: Access.hiddenWorkspaceIds", () => {
  test("nothing listed: nothing hidden for anyone, and nothing is read", async () => {
    const { access, reads } = world({ listed: [] });
    for (const actor of [user(1), { ...user(2), kind: "api_token_owner" }, null]) {
      assert.equal((await access.hiddenWorkspaceIds(actor)).size, 0);
      assert.equal(await access.canSeeWorkspaceMetadata(actor, LISTED), true);
    }
    assert.equal(reads.memberships, 0);
  });

  test("an unlisted workspace is always visible, without a read", async () => {
    const { access, reads } = world();
    assert.equal(await access.canSeeWorkspaceMetadata(user(1), OPEN), true);
    assert.equal(reads.memberships, 0);
  });

  test("JARC administrator (isSystemAdmin from adminFlags) and the designated Super Admin see every listed workspace", async () => {
    const { access, reads } = world();
    assert.deepEqual(await ids(access, { ...user(1), isSystemAdmin: true }), []);
    assert.deepEqual(await ids(access, { ...user(2), entraObjectId: OWNER_OID.toUpperCase() }), [], "configured identity, any case");
    assert.equal(reads.memberships, 0);
    // An active Super Admin account counts while Account Management is on (staged / enforced), never while it is off.
    const superAccount = { legacy: false, status: "active", role: "SUPER_ADMIN", version: 1 };
    assert.deepEqual(await ids(world({ accountMode: "staged", superAdmin: null }).access, { ...user(3), account: superAccount }), []);
    assert.equal((await world({ accountMode: "off", superAdmin: null }).access.hiddenWorkspaceIds({ ...user(3), account: superAccount })).size, 2);
    // The configured identity only in its own tenant.
    assert.equal((await access.hiddenWorkspaceIds({ ...user(4), tenantId: "00000000-0000-4000-8000-0000000000ff", entraObjectId: OWNER_OID })).size, 2);
  });

  test("a real active member sees that workspace only; invited, capped-away and other workspaces stay hidden", async () => {
    const m = user(5), inv = user(6), capped = { ...user(7), account: { legacy: false, status: "pending", role: null, version: 1 } };
    const memberships = [{ userId: m.userId, workspaceId: LISTED, role: "VIEWER", status: "active" }, { userId: inv.userId, workspaceId: LISTED, role: "MEMBER", status: "invited" }, { userId: capped.userId, workspaceId: LISTED, role: "MEMBER", status: "active" }];
    const { access } = world({ memberships });
    assert.deepEqual(await ids(access, m), [OTHER_LISTED.toHexString()]);
    assert.equal(await access.canSeeWorkspaceMetadata(m, LISTED), true);
    assert.equal(await access.canSeeWorkspaceMetadata(m, OTHER_LISTED), false);
    assert.equal((await access.hiddenWorkspaceIds(inv)).size, 2, "an invitation grants nothing");
    const enforced = world({ accountMode: "enforced", memberships }).access;
    assert.equal((await enforced.hiddenWorkspaceIds(capped)).size, 2, "a pending account's membership is capped to nothing");
  });

  test("EM administrators, API administrators, ordinary employees, API keys and missing actors see no listed workspace", async () => {
    const { access } = world();
    assert.equal((await access.hiddenWorkspaceIds(user(8))).size, 2, "no claim, not a member, not the Super Admin");
    // An API key: never an administrator, whoever its owner is (even the Super Admin's identity or a member).
    const owner = { ...user(9), kind: "api_token_owner", isSystemAdmin: false, entraObjectId: OWNER_OID };
    assert.equal((await access.hiddenWorkspaceIds(owner)).size, 2);
    assert.equal(access.metadataAdmin({ ...owner, isSystemAdmin: true }), false);
    assert.equal((await access.hiddenWorkspaceIds(null)).size, 2, "fail closed");
  });

  test("metadata never grants records: roleIn for a listed workspace is unchanged for the Super Admin identity", async () => {
    const { access } = world();
    assert.equal(await access.roleIn({ ...user(10), entraObjectId: OWNER_OID }, LISTED), null);
  });
});
