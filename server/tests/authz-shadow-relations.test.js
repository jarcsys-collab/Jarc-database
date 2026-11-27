// Shadow authorization preparation on the R6 relationship path (EM plan 49 §5, plan 53 §12): relation-guard.js relatedAccess()
// compares each linked-board visibility decision with the role_based candidate when (and only when) a ShadowEvaluator is
// attached to the Access instance. Nothing in the app attaches one. Proven here: identical results with and without it, under
// every policy; the expected differences are counted (shared access → WOULD_404 for a non-member); a broken evaluator never
// changes a result; off mode does nothing; no IDs in the snapshot.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { Access } = require("../src/auth/access");
const { ShadowEvaluator } = require("../src/auth/authz-shadow");
const { authzFor, attachShadow, relatedAccess, restrictedFor } = require("../src/services/relation-guard");

const hex = (id) => (typeof id === "string" ? id : id.toHexString());
function world() {
  const wsHome = new ObjectId(), wsOther = new ObjectId(), wsListed = new ObjectId();
  const other = { _id: new ObjectId(), workspaceId: wsOther, name: "Other board", columns: [] };
  const listed = { _id: new ObjectId(), workspaceId: wsListed, name: "Listed board", columns: [] };
  const home = { _id: new ObjectId(), workspaceId: wsHome, name: "Home", columns: [
    { key: "toOther", type: "connect", link: { boardId: hex(other._id) } },
    { key: "toListed", type: "connect", link: { boardId: hex(listed._id) } },
    { key: "toGone", type: "connect", link: { boardId: hex(new ObjectId()) } },
    { key: "mirrorOther", type: "mirror", mirror: { via: "toOther", column: "x" } },
  ] };
  const user = new ObjectId();
  const rows = [{ workspaceId: wsHome, userId: user, role: "MEMBER", status: "active" }];
  const boards = [home, other, listed];
  const repos = {
    memberships: { findActive: async (ws, u) => rows.find((r) => hex(r.workspaceId) === hex(ws) && hex(r.userId) === hex(u)) || null, listForUser: async (u) => rows.filter((r) => hex(r.userId) === hex(u)) },
    workspaces: { list: async () => [wsHome, wsOther, wsListed].map((_id) => ({ _id, name: "W" })), findById: async (id) => ({ _id: id, name: "W" }) },
    boards: { findById: async (id) => boards.find((b) => hex(b._id) === hex(id)) || null, findManyByIds: async (ids) => boards.filter((b) => ids.some((i) => hex(i) === hex(b._id))) },
  };
  return { repos, home, user, wsListed };
}
const plain = (m) => JSON.stringify([...m].map(([k, v]) => [k, [...v].sort()]));

describe("Shadow authorization on linked boards (relation-guard)", () => {
  for (const policy of ["role_based", "development_shared"]) {
    for (const listedOn of [false, true]) {
      test(`${policy}${listedOn ? " + members-only list" : ""}: results identical with and without the shadow; differences counted`, async () => {
        const w = world();
        const access = new Access(w.repos, { policy, membersOnly: listedOn ? [hex(w.wsListed)] : [] });
        const actor = { userId: w.user, isSystemAdmin: false, kind: "entra" };
        const without = await relatedAccess(authzFor({ actor }, access), [w.home]);
        const evaluator = new ShadowEvaluator({ mode: "log", logger: { log() {} } });
        attachShadow(access, evaluator);
        const req = { actor };
        const withShadow = await relatedAccess(authzFor(req, access), [w.home]);
        assert.equal(plain(withShadow), plain(without), "never changes what is returned");
        assert.deepEqual([...await restrictedFor(authzFor(req, access), w.home)].sort(), [...without.get(hex(w.home._id))].sort());
        const snap = evaluator.snapshot();
        const byCode = Object.fromEntries(snap.buckets.filter((b) => b.surface === "relation").map((b) => [b.code, b.n]));
        if (policy === "development_shared") {
          // Shared access shows "Other" (and "Listed" when not listed); role_based (membership only) would not: WOULD_404.
          assert.equal(byCode.WOULD_404, listedOn ? 2 : 4, JSON.stringify(snap.buckets));
          assert.equal(byCode.WOULD_ALLOW, undefined, "never a widening");
        } else {
          assert.equal(byCode.WOULD_404, undefined, "role_based actual = role_based candidate");
          assert.equal(snap.totals.mismatches, 0);
        }
        assert.equal(snap.totals.compared, 6, "3 Connect columns, compared on each of the 2 calls");
        assert.equal(snap.totals.errors, 0);
        assert.equal(JSON.stringify(snap).includes(hex(w.home._id)) || JSON.stringify(snap).includes(hex(w.user)), false, "no IDs");
        attachShadow(access, null);
      });
    }
  }

  test("a broken or throwing evaluator never changes a result; off mode never runs the candidate", async () => {
    const w = world();
    const access = new Access(w.repos, { policy: "development_shared" });
    const actor = { userId: w.user, isSystemAdmin: false, kind: "entra" };
    const expected = plain(await relatedAccess(authzFor({ actor }, access), [w.home]));
    attachShadow(access, { shadow() { throw new Error("broken"); } });
    assert.equal(plain(await relatedAccess(authzFor({ actor }, access), [w.home])), expected);
    let ran = 0;
    const off = new ShadowEvaluator({ mode: "off" });
    const originalShadow = off.shadow.bind(off);
    off.shadow = (info, candidate) => originalShadow(info, () => { ran += 1; return candidate(); });
    attachShadow(access, off);
    assert.equal(plain(await relatedAccess(authzFor({ actor }, access), [w.home])), expected);
    assert.equal(ran, 0, "off: the candidate is never computed");
    attachShadow(access, null);
  });

  test("nothing in the app attaches an evaluator (preparation only)", () => {
    const fs = require("fs"), path = require("path");
    const src = path.join(__dirname, "../src");
    const hits = [];
    const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith(".js") && /attachShadow\(/.test(fs.readFileSync(p, "utf8"))) hits.push(path.relative(src, p).split(path.sep).join("/")); } };
    walk(src);
    assert.deepEqual(hits, ["services/relation-guard.js"]);
    assert.equal(/JARC_ACCESS_SHADOW/.test(fs.readFileSync(path.join(src, "config/index.js"), "utf8")), false, "no variable is read");
  });
});
