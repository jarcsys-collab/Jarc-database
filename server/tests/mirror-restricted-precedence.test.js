// Review of 58bec36 (follow-up, fixed in 467e765): in RelatedService.resolve a Mirror whose SOURCE column this reader can't see
// is "restricted" BEFORE mirror-off / mirror-out-of-scope / source-type. Precedence: restricted → broken → Mirror states →
// unavailable. Per-column visibility (P4-5) doesn't exist yet (relation-guard.columnVisible is always true), so this test swaps in
// a columnVisible that hides one marked column and loads a fresh RelatedService bound to it. Pure fakes: no MongoDB, no app.
// Synthetic values only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");

const GUARD = require.resolve("../src/services/relation-guard");
const SERVICE = require.resolve("../src/services/related-service");
const hex = (id) => id.toHexString();

let RelatedService, CAP, savedGuard, savedService;
before(() => {
  const guard = require(GUARD);
  savedGuard = require.cache[GUARD].exports;
  savedService = require.cache[SERVICE];
  // A column marked hiddenForTest is invisible to this reader; every other column is visible (today's behaviour).
  require.cache[GUARD].exports = { ...guard, columnVisible: (_board, column) => column?.hiddenForTest !== true };
  delete require.cache[SERVICE];
  ({ RelatedService } = require(SERVICE));
  ({ CAP } = require("../src/auth/capabilities"));
});
after(() => {
  require.cache[GUARD].exports = savedGuard;
  if (savedService) require.cache[SERVICE] = savedService; else delete require.cache[SERVICE];
});

// host board (workspace HW) with Connect "link" → target board (workspace TW) and Mirror "m" showing target column `source`.
function world({ hidden = true, sourceType = "text", show } = {}) {
  const HW = new ObjectId(), TW = new ObjectId();
  const target = { _id: new ObjectId(), workspaceId: TW, columns: [{ key: "secret", type: sourceType, label: "Secret", ...(hidden ? { hiddenForTest: true } : {}) }] };
  const host = { _id: new ObjectId(), workspaceId: HW, columns: [
    { key: "link", type: "connect", label: "Link", multiple: true, link: { boardId: hex(target._id) } },
    { key: "m", type: "mirror", label: "Mirror", mirror: { via: "link", column: "secret", ...(show ? { show } : {}) } }
  ] };
  const linked = { _id: new ObjectId(), boardId: target._id, values: { serial: "Linked one", secret: "synthetic" }, archived: false };
  const row = { _id: new ObjectId(), boardId: host._id, values: { link: [hex(linked._id)] }, archived: false };
  const docs = [row, linked];
  const repos = { records: { findByIds: async (boardId, ids) => { const want = new Set(ids.map(hex)); return docs.filter((d) => hex(d.boardId) === hex(boardId) && want.has(hex(d._id))); } } };
  const boards = new Map([[hex(target._id), target]]);
  const ctx = {
    visibility: async () => {},
    boards: async (ids) => new Map(ids.filter((id) => boards.has(id)).map((id) => [id, boards.get(id)])),
    can: (cap, b) => Boolean(b) && [CAP.BOARD_VIEW, CAP.RECORD_VIEW].includes(cap)
  };
  return { host, target, row, ctx, repos, HW, TW };
}
const resolveWith = async (w, mirrorColumns) => new RelatedService({ repos: w.repos, access: null, relations: null, mirrorColumns }).resolve(w.ctx, w.host, [hex(w.row._id)]);

describe("Mirror read precedence: restricted (hidden source column) before the Mirror scope states and source reasons", () => {
  const cases = [
    ["off", () => ({ mode: "off" })],
    ["workspaces, host and linked board out of scope", () => ({ mode: "workspaces", workspaceIds: [hex(new ObjectId())] })],
    ["read (unset)", () => null],
    ["on", () => ({ mode: "on" })]
  ];
  for (const [name, scope] of cases) {
    test(`${name}: a hidden source column → restricted, no reason, no value`, async () => {
      const w = world();
      const out = await resolveWith(w, scope());
      assert.ok(out.restricted.includes("m"), `restricted: ${JSON.stringify(out.restricted)}`);
      assert.equal(out.unavailable.includes("m"), false, "never also unavailable");
      assert.equal("m" in out.unavailableReasons, false, "no mirror-off / out-of-scope / source reason disclosed");
      assert.equal("m" in (out.partial || {}), false);
      assert.equal(out.values[hex(w.row._id)]?.m, undefined, "no Mirror value");
      assert.equal(out.restricted.includes("link"), false, "the Connect column itself stays readable");
    });
  }

  test("a hidden source of a type the Mirror can't show → restricted, not source-type", async () => {
    const w = world({ sourceType: "files" });
    const out = await resolveWith(w, null);
    assert.ok(out.restricted.includes("m"));
    assert.equal(out.unavailableReasons.m, undefined);
  });

  test("controls with the source visible: off → mirror-off; out of scope → mirror-out-of-scope; wrong type → source-type", async () => {
    const off = await resolveWith(world({ hidden: false }), { mode: "off" });
    assert.equal(off.unavailableReasons.m, "mirror-off");
    assert.equal(off.restricted.includes("m"), false);
    const out = await resolveWith(world({ hidden: false }), { mode: "workspaces", workspaceIds: [hex(new ObjectId())] });
    assert.equal(out.unavailableReasons.m, "mirror-out-of-scope");
    const type = await resolveWith(world({ hidden: false, sourceType: "files" }), null);
    assert.equal(type.unavailableReasons.m, "source-type");
  });
});
