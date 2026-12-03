// "My keys": the owner's OWN key whose every workspace and board they can't see now (members-only, MO1). The server lists it with
// reach: "none_visible" and no workspace or board at all (services/api-token-service.js hiddenOwnKey; tests/api-write-auth-privacy).
// The card (site/assets/ApiTokensPanel.js) shows only the key's own name, prefix, status, dates and access, and Revoke while the key
// is live: no workspace or board name, ID or count, and no hidden-scope placeholder text at all (owner decision 2026-12-03). Loaded in
// a VM with a minimal view (no browser); the real app is in tests/api-tokens-ui.test.js.
// (The status badge, e.g. "Access not visible to you" for access_unknown, is the key's status as for every key; it is allowed.)
const PLACEHOLDER = /reaches no boards|can't see|cannot see|hidden|no boards|no workspaces/i;
const visibleText = (html) => html.replace(/<[^>]*>/g, " ");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "..", "site", "assets", "ApiTokensPanel.js"), "utf8");
function panel({ admin = false } = {}) {
  const context = { window: {}, document: {}, console };
  vm.createContext(context);
  vm.runInContext(SOURCE, context);
  const P = context.window.ApiTokensPanel;
  const p = Object.create(P.prototype);
  const escape = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]);
  // The controller the panel reads its view and features from (view and adapter are getters over it).
  Object.assign(p, { isKeyAdmin: admin, canCreateKeys: true, c: { view: { escape }, model: { features: { apiTokens: true }, storage: { adapter: { request() {} } } } } });
  return p;
}
const key = (over = {}) => ({ id: "6b10cbe44be14a9da03ab77f", name: "Olive <sync> key", description: "", prefix: "jarc_0a1b2c3d", status: "access_unknown", canRotate: false, mine: true, scopes: ["read", "records.write"], access: "read_write", reach: "none_visible", owner: { id: "6b10cbe44be14a9da03ab700", name: "Olive Owner" }, workspace: { id: null, name: null }, workspaces: [], boards: [], createdAt: "2026-12-01T00:00:00.000Z", expiresAt: "2027-01-01T00:00:00.000Z", lastUsedAt: null, revokedAt: null, requestCount: 3, revokedBy: null, rotatedFromId: null, rotatedToId: null, ...over });

test("a reach-less own key: its own name, prefix, status, expiry and access, Revoke only; no placeholder, workspace, board, count or other action", () => {
  const html = panel().card(key());
  assert.doesNotMatch(visibleText(html), PLACEHOLDER, "no hidden-scope placeholder text");
  assert.match(html, /data-reach="none_visible"/);
  assert.match(html, /Olive &lt;sync&gt; key/, "the key's own name, escaped");
  assert.match(html, /jarc_0a1b2c3d…/, "its prefix");
  assert.match(html, /data-meta="Expires"/);
  assert.match(html, /Access not visible to you/, "its status");
  assert.doesNotMatch(html, /6b10cbe44be14a9da03ab700|Olive Owner/, "no owner block (it's the viewer's own key)");
  assert.match(html, /data-action="apitok-revoke"/);
  for (const action of ["apitok-details", "apitok-key-activity", "apitok-key-explorer", "apitok-rotate"]) assert.ok(!html.includes(`data-action="${action}"`), action);
  for (const term of ["Boards", "Workspace", "Workspaces", "Requests", "Owner"]) assert.ok(!html.includes(`data-meta="${term}"`), term);
  assert.match(html, /data-access="read_write"/);
});

test("revoked or expired: still listed, no placeholder, no Revoke; an administrator viewing it gets no Revoke for someone else's", () => {
  for (const status of ["revoked", "expired"]) {
    const html = panel().card(key({ status }));
    assert.doesNotMatch(visibleText(html), PLACEHOLDER, status);
    assert.ok(!html.includes('data-action="apitok-revoke"'), status);
  }
  assert.ok(!panel({ admin: true }).card(key({ mine: false })).includes('data-action="apitok-revoke"'), "never shown for another person's key (the server doesn't list one)");
});

test("messages use the server's own code (cause.serverCode), as the app's HTTP client reports a 403 as FORBIDDEN", () => {
  const p = panel(), P = Object.getPrototypeOf(p).constructor;
  const refused = (serverCode) => Object.assign(new Error("x"), { code: "FORBIDDEN", cause: { status: 403, serverCode } });
  for (const code of ["WRITE_NOT_PERMITTED", "WRITE_DISABLED", "API_KEY_CREATION_NOT_PERMITTED", "INSUFFICIENT_SCOPE", "API_ADMIN_REQUIRED"]) {
    assert.equal(p.message(refused(code)), P.CODES[code], code);
    assert.notEqual(p.message(refused(code)), P.CODES.FORBIDDEN, code);
  }
  assert.equal(p.message(refused("FORBIDDEN")), P.CODES.FORBIDDEN, "a plain FORBIDDEN keeps its text");
  assert.equal(p.message({ code: "WRITE_DISABLED" }), P.CODES.WRITE_DISABLED, "a bare code still works");
  assert.equal(P.serverCode(null), null);
});

test("an ordinary key is unchanged: no reach-less message, its boards counted", () => {
  const html = panel().card(key({ reach: undefined, status: "active", workspaces: [{ id: "a".repeat(24), name: "Open WS", available: true, boardCount: 1 }], boards: [{ id: "b".repeat(24), name: "Open Board", workspaceId: "a".repeat(24), available: true }] }));
  assert.ok(!html.includes("reaches no boards"));
  assert.match(html, /data-meta="Boards"/);
  assert.match(html, /data-action="apitok-details"/);
});
