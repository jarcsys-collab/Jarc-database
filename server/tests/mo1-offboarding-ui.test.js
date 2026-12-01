// MO1 final review (EM doc 55) R-1 to R-3: the offboarding screens never signal a false end or a definite "nothing left" to an
// administrator who can't see everything. Pure rendering units (no browser): EmployeeManage.js and EmployeesPanel.js are loaded
// as the page loads them; answers are synthetic.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");

const read = (f) => fs.readFileSync(path.join(__dirname, "..", "..", "site", "assets", f), "utf8");
const M = require("../../site/assets/EmployeeManage.js");
function panel() {
  const context = vm.createContext({ window: undefined, FabricExplorer: { emptyQuery: () => ({ q: "", filter: null, filters: {}, orderBy: [] }) } });
  return vm.runInContext(`${read("EmployeesPanel.js")}\n;EmployeesPanel`, context, { filename: "EmployeesPanel.js" });
}
const manageData = (tokens) => ({ account: { state: "active" }, actions: [], workspaces: [], tokens, sharedAccess: { on: false }, warnings: [] });
const P = (tokens) => ({ manage: { data: manageData(tokens) }, explorer: { record: { data: { values: { displayName: "Synthetic Person" } } } } });

describe("MO1 offboarding UI (review 55 R-1, R-2, R-3)", () => {
  test("R-1: an empty history page with a cursor offers Load more with neutral wording; only the real end says 'none'", () => {
    const html = M.historyHtml({}, { items: [], next: "opaque-cursor", loaded: true, loading: false }, false);
    assert.match(html, /data-action="emp-m-history-more"/);
    assert.match(html, /Older entries may follow/);
    assert.doesNotMatch(html, /No access changes recorded yet/);
    assert.doesNotMatch(html, /\d/, "no count of anything");
    const end = M.historyHtml({}, { items: [], next: null, loaded: true, loading: false }, false);
    assert.match(end, /No access changes recorded yet/);
    assert.doesNotMatch(end, /emp-m-history-more/);
    const short = M.historyHtml({}, { items: [{ at: "2026-11-30T00:00:00.000Z", action: "employee.access.granted", result: "ok", actor: "Synthetic", changes: [] }], next: "c", loaded: true }, false);
    assert.match(short, /emp-m-history-more/, "a short page with a cursor keeps Load more");
  });

  test("R-2: when /status marks a lower bound or unknowns, the worklist is 'true OR unknown'; otherwise unchanged", () => {
    const EP = panel();
    const q = (jarcAccess) => { const t = Object.create(EP.prototype); t.status = { jarcAccess }; return JSON.parse(JSON.stringify(t.jarcDisabledQuery())); };
    assert.deepEqual(q({ disabledWithAccess: 3 }).filter, JSON.parse(JSON.stringify(EP.JARC_DISABLED_FILTER)), "complete summary: as before");
    const restricted = q({ disabledWithAccess: 0, disabledWithAccessAtLeast: true, disabledWithAccessUnknown: 2 }).filter;
    assert.equal(restricted.op, "or");
    assert.deepEqual(restricted.items.map((c) => c.op), ["isTrue", "isNull"]);
    // The same query whether the unknown count is 0 or not, for every restricted viewer (decided by the lower-bound flag).
    assert.deepEqual(q({ disabledWithAccess: 0, disabledWithAccessAtLeast: true, disabledWithAccessUnknown: 0 }).filter, restricted);
  });

  test("R-3: a lower-bound key count reads 'at least'; Suspend / Revoke / Restore and the result say ALL keys, with no counts", () => {
    const html = M.accountHtml({}, M.model(manageData({ jarcActive: 0, fabricActive: 1, jarcActiveAtLeast: true })), false);
    assert.match(html, /JARC API: at least 0 active tokens \(others may not be visible to you\)/);
    for (const act of ["revoke", "suspend", "restore"]) {
      const lead = M.dialogBase(P({ jarcActive: 0, fabricActive: 1, jarcActiveAtLeast: true }), { kind: "account", act }).lead.join(" ");
      assert.match(lead, /including any not visible to you/, act);
      assert.doesNotMatch(lead, /\(\d+ active tokens?\)/, `${act}: no counts`);
    }
    assert.match(M.dialogBase(P({ jarcActive: 0, fabricActive: 1, jarcActiveAtLeast: true }), { kind: "account", act: "revoke" }).lead.join(" "), /All of their JARC sessions end now/);
    assert.match(M.dialogBase(P({ jarcActive: 2, fabricActive: 1 }), { kind: "account", act: "revoke" }).lead.join(" "), /JARC API \(2 active tokens\)/, "unrestricted: counts as before");
    assert.equal(M.revokedTokens({ result: { tokensRevoked: { jarc: 0, fabric: 1, jarcAtLeast: true } } }), "All of their JARC API and Fabric API tokens were revoked, including any not visible to you.");
    assert.equal(M.revokedTokens({ result: { tokensRevoked: { jarc: 2, fabric: 0 } } }), "JARC API: 2 tokens revoked; Fabric API: 0 tokens revoked.");
  });
});
