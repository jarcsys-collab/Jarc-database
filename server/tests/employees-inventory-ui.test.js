// People directory P4-1 frontend: the "Access switch check" page (EmployeesPanel.inventoryHtml, /admin/employees/inventory) and
// its navigation item (EmployeesObjects). The unchanged browser files run in a vm with a stubbed adapter: no server, no network.
// Synthetic data only ("Synthetic …").
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");

const ASSETS = path.resolve(__dirname, "..", "..", "site", "assets");
const read = (f) => fs.readFileSync(path.join(ASSETS, f), "utf8");
const BASE = "/admin/employees";
const API = `${BASE}/role-based-inventory`;
const ID1 = "SyntheticProfileId0001";
const HOSTILE = `<script>alert(1)</script>"><img src=x onerror="alert(2)">`;

function load() {
  const store = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), clear: () => m.clear() }; };
  const location = { pathname: "/", search: "", origin: "https://jarc.example.test", href: "https://jarc.example.test/" };
  const window = { location, history: { state: null, pushState() {}, replaceState() {} }, localStorage: store(), sessionStorage: store(), addEventListener() {}, dispatchEvent() {} };
  const document = { documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false } } };
  const context = vm.createContext({ window, document, console, Intl, Date, URL, URLSearchParams, encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout, CSS: { escape: (v) => v } });
  const files = ["AppView.js", "AppModules.js", "FabricFieldMeta.js", "FabricRecordView.js", "FabricFilterModel.js", "FabricValuePicker.js", "FabricFilterBuilder.js", "FabricColumnMenu.js", "FabricSavedFilters.js", "FabricExplorer.js", "FabricObjects.js", "FabricDataPanel.js", "EmployeeProfile.js", "EmployeeAccess.js", "EmployeesObjects.js", "EmployeesPanel.js"].filter((f) => fs.existsSync(path.join(ASSETS, f)));
  for (const f of files) vm.runInContext(read(f), context, { filename: f });
  const get = (name) => vm.runInContext(name, context);
  return { P: get("EmployeesPanel"), O: get("EmployeesObjects"), AppView: get("AppView") };
}

const SNAP = { ingestedAt: "2026-12-08T06:00:00.000Z", checkedAt: "2026-12-09T08:00:00.000Z", stale: false };
const ADMIN = { view: true, admin: true, datasets: ["active", "all", "disabled", "guests"], jarcAccess: true, roleInventory: true };
const OWNER_VIEW = {
  generatedAt: "2026-12-09T01:00:00.000Z", policy: { shared: true }, sections: ["A", "B", "C", "D", "E"],
  totals: { usable: 5, lostAll: 2, losesSome: 2, same: 1 },
  global: { loseCreateWorkspaces: 4, owner: { found: true, jarcAdmin: "no", keepsAdminEverywhere: false, workspacesWithoutAdmin: 2 } },
  usage: { available: true, days: 90, peopleLosingUsedAccess: 3 },
  workspaces: [
    { name: "Synthetic Workspace A", archived: false, accessToday: 5, accessAfter: 2, losingAccess: 3, losingUsedAccess: 1, adminMembershipsAfter: 1, noAdminAfter: false, creator: "active" },
    { name: HOSTILE, archived: true, membersOnly: true, accessToday: 5, accessAfter: 0, losingAccess: 5, losingUsedAccess: 0, adminMembershipsAfter: 0, noAdminAfter: true, creator: null }
  ],
  people: { total: 1, shown: 1, truncated: false, items: [{ id: ID1, name: "Synthetic Person 1", code: "LOSES_SOME", workspacesToday: 2, workspacesAfter: 1, losesWorkspaceCreateDelete: true, adminRoleUnknown: true, signedInWithin30Days: false, cells: [{ workspace: 1, today: "WORKSPACE_ADMIN", after: null, code: "ADMIN_TO_NONE", usage: { activity: 3, boardsCreated: 1 } }] }] },
  tokens: { available: true, total: 1, codes: { TOKEN_STOPS: 1 }, fabricUnaffected: 2, items: [{ name: "Synthetic key", owner: { id: ID1, name: "Synthetic Person 1" }, workspaces: ["Synthetic Workspace A"], boardsToday: 2, boardsAfter: 0, code: "TOKEN_STOPS" }] },
  notes: ["Projection only: nothing is changed."]
};
const COUNTS_VIEW = { ...OWNER_VIEW, people: { total: 5, countsOnly: true }, tokens: { available: true, total: 1, codes: { TOKEN_STOPS: 1 }, fabricUnaffected: 0, countsOnly: true } };

function panelWith(env, { employees = ADMIN, answer = OWNER_VIEW } = {}) {
  const calls = [];
  const all = { [`${BASE}/status`]: { snapshot: SNAP, access: { datasets: employees.datasets, admin: employees.admin, jarcAccess: employees.jarcAccess === true }, counts: { active: 2 } }, [API]: answer };
  const adapter = { mode: "resource", async request(method, p) { calls.push([method, p]); const hit = all[p]; if (hit === undefined) throw Object.assign(new Error("no answer"), { code: "NOT_FOUND", cause: { status: 404 } }); if (hit instanceof Error) throw hit; return hit; } };
  const view = new env.AppView({ innerHTML: "" });
  const controller = { model: { features: { employees }, storage: { adapter }, screen: "employees", me: "user:synthetic", openScreen(s) { this.screen = s; } }, view, updates: 0, update() { this.updates += 1; }, syncBoardUrl() {} };
  const panel = new env.P(controller);
  view.employeesPanel = panel; controller.employees = panel;
  return { panel, controller, calls };
}
const settle = (ms = 15) => new Promise((r) => setTimeout(r, ms));
async function open(panel, rounds = 4) { for (let i = 0; i < rounds; i += 1) { panel.html(); panel.ensure(); await settle(); } return panel.html(); }
const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ");

describe("address", () => {
  test("/admin/employees/inventory round-trips", () => {
    const { P } = load();
    assert.deepEqual(JSON.parse(JSON.stringify(P.parsePath("/admin/employees/inventory"))), { view: "inventory" });
    assert.equal(P.formatPath({ view: "inventory" }).path, "/admin/employees/inventory");
    assert.ok(P.samePath("/admin/employees/inventory", "/admin/employees/inventory/"));
    assert.ok(!P.samePath("/admin/employees/inventory", "/admin/employees/active"));
  });
});

describe("the page", () => {
  test("owner view: tiles, workspaces, people, keys; values escaped; one request", async () => {
    const env = load(), { panel, calls } = panelWith(env);
    panel.applyRoute(env.P.parsePath("/admin/employees/inventory"));
    const html = await open(panel);
    const t = text(html);
    assert.match(t, /If shared access were switched off/);
    assert.match(t, /Would lose all access/);
    assert.match(t, /The JARC owner would not be an administrator in 2 workspace/);
    assert.match(t, /No workspace admin/);
    assert.match(t, /Synthetic Person 1/);
    assert.match(t, /Workspace admin → No access/);
    assert.match(t, /Stops working/);
    assert.match(t, /Not signed in for 30 days/);
    assert.ok(!html.includes("<script>alert(1)") && !html.includes("<img src=x"), "server text is escaped");
    assert.ok(html.includes(`${BASE}/all/records/${ID1}/access`), "a person links to their JARC access tab");
    assert.equal(calls.filter(([, p]) => p === API).length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(panel.routeForUrl())), { view: "inventory" });
    assert.equal(panel.sectionLabel(), "Access switch check");
  });

  test("another administrator: counts only, no names", async () => {
    const env = load(), { panel } = panelWith(env, { answer: COUNTS_VIEW });
    panel.applyRoute({ view: "inventory" });
    const t = text(await open(panel));
    assert.match(t, /shown to the JARC owner only/);
    assert.ok(!t.includes("Synthetic Person 1"));
  });

  test("without employees.roleInventory: no nav item, the address shows Administrators only, nothing is requested", async () => {
    const env = load(), { panel, calls } = panelWith(env, { employees: { ...ADMIN, roleInventory: undefined } });
    assert.ok(!env.O.nodes(panel).some((n) => n.id === "inventory"));
    panel.applyRoute({ view: "inventory" });
    const t = text(await open(panel));
    assert.match(t, /Administrators only/);
    assert.ok(!calls.some(([, p]) => p === API));
  });

  test("with it: the nav item opens the page", async () => {
    const env = load(), { panel } = panelWith(env);
    const item = env.O.nodes(panel).find((n) => n.id === "inventory");
    assert.equal(item.href, "/admin/employees/inventory");
    env.O.onAction(panel, "emp-o-inventory", { dataset: {} }, null);
    assert.equal(panel.route.view, "inventory");
    assert.equal(env.O.currentId(panel), "inventory");
  });

  test("an error shows Try again, and retry requests again", async () => {
    const env = load(), failing = Object.assign(new Error("x"), { code: "SERVICE_UNAVAILABLE", cause: { status: 503, serverCode: "EMPLOYEES_UNAVAILABLE" } });
    const { panel, calls } = panelWith(env, { answer: failing });
    panel.applyRoute({ view: "inventory" });
    const html = await open(panel);
    assert.match(html, /emp-inv-retry/);
    panel.onAction("emp-inv-retry", { tagName: "BUTTON", dataset: {} }, null);
    await open(panel);
    assert.ok(calls.filter(([, p]) => p === API).length >= 2);
  });
});
