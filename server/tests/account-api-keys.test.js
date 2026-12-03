// External API (doc 03 §9): the per-account "May create API keys" permission in Account Management (users.account.apiKeys).
// Pure eligibility (mayCreateApiKeys), the Super Admin's grant / removal route (same rules as every account change: active
// Super Admin re-checked in the transaction, expectedVersion, audit in the same transaction), refusals for pending, blocked,
// legacy and disabled accounts, the Super Admin's own account, ACCOUNT_MANAGEMENT=off, and the Account Management dialog
// markup (rendered in a VM with a fake view; no browser). Offline: local test keys, fake MongoDB, fictional people only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { mayCreateApiKeys } = require("../src/auth/accounts");

const ok = (res, label) => assert.ok(res.status < 400, `${label}: expected success, got ${res.status} ${res.text?.slice(0, 200)}`);

describe("mayCreateApiKeys (pure truth table)", () => {
  const user = (account, status = "active") => ({ _id: new ObjectId(), status, ...(account === undefined ? {} : { account }) });
  const granted = { status: "active", role: "EDITOR", version: 3, apiKeys: true };
  test("true only for staged / enforced + active account + active user + apiKeys === true", () => {
    assert.equal(mayCreateApiKeys(user(granted), "staged"), true);
    assert.equal(mayCreateApiKeys(user(granted), "enforced"), true);
    assert.equal(mayCreateApiKeys(user({ ...granted, role: "VIEWER" }), "staged"), true, "any role: keys never exceed the owner's own access");
  });
  test("false: mode off or anything unknown", () => {
    for (const mode of ["off", undefined, null, "", "Staged", "on", true]) assert.equal(mayCreateApiKeys(user(granted), mode), false, String(mode));
  });
  test("false: legacy (no account), pending, blocked, unknown status, disabled user, missing user", () => {
    assert.equal(mayCreateApiKeys(user(undefined), "staged"), false, "legacy");
    assert.equal(mayCreateApiKeys(user(null), "staged"), false, "null account");
    assert.equal(mayCreateApiKeys(user({ ...granted, status: "pending", role: null }), "staged"), false, "pending");
    assert.equal(mayCreateApiKeys(user({ ...granted, status: "blocked" }), "enforced"), false, "blocked");
    assert.equal(mayCreateApiKeys(user({ ...granted, status: "weird" }), "staged"), false, "unknown status");
    for (const s of ["disabled", "suspended", "revoked"]) assert.equal(mayCreateApiKeys(user(granted, s), "staged"), false, `users.status ${s}`);
    assert.equal(mayCreateApiKeys({ account: granted }, "staged"), false, "users.status missing");
    assert.equal(mayCreateApiKeys(null, "staged"), false);
    assert.equal(mayCreateApiKeys(undefined, "enforced"), false);
  });
  test("false unless the grant is exactly true", () => {
    for (const v of [undefined, false, "true", 1, null, {}]) assert.equal(mayCreateApiKeys(user({ ...granted, apiKeys: v }), "staged"), false, String(v));
  });
});

describe("Account Management: May create API keys (ACCOUNT_MANAGEMENT=staged)", () => {
  let app, issuer, P, root, emp, newbie;
  const accounts = new Map();
  const client = async (person, opts) => { const c = new SessionClient(app.url, app.entra.appOrigin); ok(await c.signIn(person, opts), `sign-in ${person.name}`); return c; };
  const row = async (name) => (await root.request("GET", `/api/v1/accounts?q=${encodeURIComponent(name)}`)).body.items[0];
  const stored = (id) => app.db.collection("users").findOne({ _id: new ObjectId(id) });
  const audit = (id) => app.db.collection("accountAudit").docs.filter((d) => d.action === "account.api_keys_changed" && d.targetUserId.equals(new ObjectId(id)));

  before(async () => {
    issuer = await createTokenIssuer();
    P = { root: issuer.person("Kit Root", { admin: true }), emp: issuer.person("Ana Example"), newbie: issuer.person("Pat Pending"), other: issuer.person("Bo Blocked"), dis: issuer.person("Dee Disabled") };
    app = await startEntraApp({ issuer, accessPolicy: "development_shared", betaOpenEditing: true, accounts: { mode: "staged", superAdmin: { tenantId: issuer.config.tenantId, objectId: P.root.oid } } });
    root = await client(P.root);
    ok(await root.request("POST", "/api/v1/accounts/bootstrap", { confirm: "I AM THE SUPER ADMIN" }), "bootstrap");
    emp = await client(P.emp); newbie = await client(P.newbie); await client(P.other); await client(P.dis);
    for (const name of ["Ana Example", "Bo Blocked", "Dee Disabled"]) {
      const r = await row(name);
      ok(await root.request("POST", `/api/v1/accounts/${r.id}/approve`, { role: "EDITOR", expectedVersion: r.version }), `approve ${name}`);
      accounts.set(name, await row(name));
    }
  });
  after(async () => { await app?.close(); });

  test("rows report apiKeys false by default; the Super Admin grants it (audited in the same change, version bumped)", async () => {
    const a = accounts.get("Ana Example");
    assert.equal(a.apiKeys, false);
    assert.equal(mayCreateApiKeys(await stored(a.id), "staged"), false);
    const res = await root.request("POST", `/api/v1/accounts/${a.id}/api-keys`, { apiKeys: true, expectedVersion: a.version });
    ok(res, "grant");
    assert.deepEqual([res.body.account.apiKeys, res.body.account.version, res.body.account.status, res.body.account.role], [true, a.version + 1, "active", "EDITOR"]);
    const doc = await stored(a.id);
    assert.equal(doc.account.apiKeys, true);
    assert.equal(mayCreateApiKeys(doc, "staged"), true);
    assert.equal(mayCreateApiKeys(doc, "off"), false, "off ignores the stored grant");
    const entries = audit(a.id);
    assert.equal(entries.length, 1);
    const rootId = (await root.request("GET", "/api/v1/me")).body.user.id;
    assert.deepEqual(entries[0].changes, [{ field: "apiKeys", from: false, to: true }]);
    assert.ok(entries[0].actorUserId.equals(new ObjectId(rootId)));
    assert.equal(entries[0].actorName, "Kit Root");
    assert.ok(entries[0].at instanceof Date);
    // The account history shows it.
    const history = (await root.request("GET", `/api/v1/accounts/${a.id}`)).body.history;
    assert.deepEqual(history.find((h) => h.action === "account.api_keys_changed").changes, [{ field: "apiKeys", from: false, to: true }]);
    accounts.set("Ana Example", res.body.account);
  });

  test("stale version → 409 CONFLICT; same value → 400; malformed bodies → 400 (nothing changes)", async () => {
    const a = accounts.get("Ana Example");
    const stale = await root.request("POST", `/api/v1/accounts/${a.id}/api-keys`, { apiKeys: false, expectedVersion: a.version - 1 });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, "CONFLICT");
    assert.equal((await root.request("POST", `/api/v1/accounts/${a.id}/api-keys`, { apiKeys: true, expectedVersion: a.version })).status, 400, "already allowed");
    for (const body of [{ apiKeys: "true", expectedVersion: a.version }, { expectedVersion: a.version }, { apiKeys: false }, { apiKeys: false, expectedVersion: a.version, role: "SUPER_ADMIN" }, { apiKeys: false, expectedVersion: a.version, apiAdmin: true }]) {
      assert.equal((await root.request("POST", `/api/v1/accounts/${a.id}/api-keys`, body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await stored(a.id)).account.apiKeys, true);
    assert.equal(audit(a.id).length, 1);
  });

  test("only the Super Admin: an employee (even one holding the permission) gets 403, also for themselves", async () => {
    const a = accounts.get("Ana Example"), b = accounts.get("Bo Blocked");
    for (const [target, v] of [[a, a.version], [b, b.version]]) {
      const res = await emp.request("POST", `/api/v1/accounts/${target.id}/api-keys`, { apiKeys: true, expectedVersion: v });
      assert.equal(res.status, 403);
    }
    assert.equal((await newbie.request("POST", `/api/v1/accounts/${b.id}/api-keys`, { apiKeys: true, expectedVersion: b.version })).status, 403, "pending person");
    assert.equal((await stored(b.id)).account.apiKeys, undefined);
  });

  test("pending, legacy, blocked and disabled accounts can't be granted it (409 ACCOUNT_NOT_ACTIVE)", async () => {
    const p = await row("Pat Pending");
    const pending = await root.request("POST", `/api/v1/accounts/${p.id}/api-keys`, { apiKeys: true, expectedVersion: p.version });
    assert.deepEqual([pending.status, pending.body.error.code], [409, "ACCOUNT_NOT_ACTIVE"]);
    assert.match(pending.body.error.message, /Approve this account/);
    // A legacy user (no account): created directly, as before Account Management.
    const legacyId = new ObjectId();
    await app.db.collection("users").insertOne({ _id: legacyId, source: "entra", tenantId: issuer.config.tenantId, entraObjectId: "0e0e0e0e-0000-4000-8000-0000000000a1", displayName: "Lee Legacy", email: "lee@example.invalid", status: "active", createdAt: new Date() });
    const legacy = await root.request("POST", `/api/v1/accounts/${legacyId.toHexString()}/api-keys`, { apiKeys: true, expectedVersion: 0 });
    assert.deepEqual([legacy.status, legacy.body.error.code], [409, "ACCOUNT_NOT_ACTIVE"]);
    // Blocked.
    const b = accounts.get("Bo Blocked");
    const blocked = await root.request("POST", `/api/v1/accounts/${b.id}/block`, { expectedVersion: b.version, confirm: "BLOCK" });
    ok(blocked, "block");
    const refused = await root.request("POST", `/api/v1/accounts/${b.id}/api-keys`, { apiKeys: true, expectedVersion: blocked.body.account.version });
    assert.deepEqual([refused.status, refused.body.error.code], [409, "ACCOUNT_NOT_ACTIVE"]);
    assert.match(refused.body.error.message, /blocked/);
    // Disabled user (users.status), account still active.
    const d = accounts.get("Dee Disabled");
    await app.db.collection("users").updateOne({ _id: new ObjectId(d.id) }, { $set: { status: "disabled" } });
    const disabled = await root.request("POST", `/api/v1/accounts/${d.id}/api-keys`, { apiKeys: true, expectedVersion: d.version });
    assert.deepEqual([disabled.status, disabled.body.error.code], [409, "ACCOUNT_NOT_ACTIVE"]);
    for (const id of [p.id, legacyId.toHexString(), b.id, d.id]) { assert.equal((await stored(id)).account?.apiKeys, undefined); assert.equal(audit(id).length, 0); }
  });

  test("removal: allowed even after a block (it only reduces); the stored grant stops counting while blocked", async () => {
    const a = accounts.get("Ana Example");
    const blocked = await root.request("POST", `/api/v1/accounts/${a.id}/block`, { expectedVersion: a.version, confirm: "BLOCK" });
    ok(blocked, "block Ana");
    assert.equal(blocked.body.account.apiKeys, true, "blocking doesn't change the grant");
    assert.equal(mayCreateApiKeys(await stored(a.id), "staged"), false, "blocked ⇒ false");
    const removed = await root.request("POST", `/api/v1/accounts/${a.id}/api-keys`, { apiKeys: false, expectedVersion: blocked.body.account.version });
    ok(removed, "remove");
    assert.equal(removed.body.account.apiKeys, false);
    assert.equal(removed.body.account.status, "blocked", "status untouched");
    assert.deepEqual(audit(a.id).map((e) => e.changes), [[{ field: "apiKeys", from: false, to: true }], [{ field: "apiKeys", from: true, to: false }]]);
    // Reactivated: still without the permission.
    const back = await root.request("POST", `/api/v1/accounts/${a.id}/reactivate`, { expectedVersion: removed.body.account.version });
    ok(back, "reactivate");
    assert.equal(back.body.account.apiKeys, false);
    assert.equal(mayCreateApiKeys(await stored(a.id), "staged"), false);
  });

  test("the Super Admin may set it on their own account (audited); their role and status stay self-protected", async () => {
    const me = await row("Kit Root");
    const res = await root.request("POST", `/api/v1/accounts/${me.id}/api-keys`, { apiKeys: true, expectedVersion: me.version });
    ok(res, "self grant");
    assert.deepEqual([res.body.account.apiKeys, res.body.account.role, res.body.account.status], [true, "SUPER_ADMIN", "active"]);
    const [entry] = audit(me.id);
    assert.ok(entry.actorUserId.equals(entry.targetUserId), "actor = target, recorded");
    assert.deepEqual(entry.changes, [{ field: "apiKeys", from: false, to: true }]);
    assert.equal(mayCreateApiKeys(await stored(me.id), "staged"), true);
    // Unchanged: no self role change or self block.
    assert.equal((await root.request("POST", `/api/v1/accounts/${me.id}/role`, { role: "ADMIN", expectedVersion: res.body.account.version })).status, 403);
    assert.equal((await root.request("POST", `/api/v1/accounts/${me.id}/block`, { expectedVersion: res.body.account.version, confirm: "BLOCK" })).status, 403);
    const off = await root.request("POST", `/api/v1/accounts/${me.id}/api-keys`, { apiKeys: false, expectedVersion: res.body.account.version });
    ok(off, "self removal");
    assert.equal(off.body.account.apiKeys, false);
  });

  test("a Super Admin demoted by another Super Admin is refused on their still-open session (403), nothing changes", async () => {
    // Make Ana a second Super Admin, then have Ana demote Kit; Kit's still-open session is refused.
    const a = await row("Ana Example");
    const sa = await root.request("POST", `/api/v1/accounts/${a.id}/role`, { role: "SUPER_ADMIN", expectedVersion: a.version, confirm: "GRANT SUPER ADMIN" });
    ok(sa, "second Super Admin");
    const ana = await client(P.emp);
    const kit = await row("Kit Root");
    ok(await ana.request("POST", `/api/v1/accounts/${kit.id}/role`, { role: "ADMIN", expectedVersion: kit.version }), "demote Kit");
    const target = (await ana.request("GET", `/api/v1/accounts/${a.id}`)).body.account;
    assert.equal((await root.request("GET", "/api/v1/accounts")).status, 403, "Kit can no longer list accounts");
    const refused = await root.request("POST", `/api/v1/accounts/${target.id}/api-keys`, { apiKeys: true, expectedVersion: target.version });
    assert.equal(refused.status, 403);
    // The service re-checks the stored account inside the transaction: an actor object that still claims Super Admin (as a
    // request that passed the route check just before the demotion would) is refused too.
    const staleActor = { kind: "entra", userId: new ObjectId(kit.id), displayName: "Kit Root", account: Object.freeze({ legacy: false, status: "active", role: "SUPER_ADMIN", version: kit.version }) };
    await assert.rejects(app.dataLayer.services.accounts.setApiKeys(staleActor, target.id, { apiKeys: true, expectedVersion: target.version }), (e) => e.status === 403);
    assert.equal((await stored(target.id)).account.apiKeys, false);
    assert.equal(audit(target.id).length, 2, "only the earlier grant and removal");
  });
});

describe("ACCOUNT_MANAGEMENT=off: no route, never eligible", () => {
  test("POST /accounts/:id/api-keys is 404 (as every account route today) and mayCreateApiKeys is false", async () => {
    const issuer = await createTokenIssuer();
    const app = await startEntraApp({ issuer, betaOpenEditing: true });
    try {
      const c = new SessionClient(app.url, app.entra.appOrigin);
      ok(await c.signIn(issuer.person("Olive Off", { admin: true })), "sign-in");
      const me = (await c.request("GET", "/api/v1/me")).body.user;
      assert.equal((await c.request("POST", `/api/v1/accounts/${me.id}/api-keys`, { apiKeys: true, expectedVersion: 0 })).status, 404);
      const doc = await app.db.collection("users").findOne({ _id: new ObjectId(me.id) });
      assert.equal(doc.account, undefined);
      assert.equal(mayCreateApiKeys(doc, "off"), false);
      assert.equal(mayCreateApiKeys({ ...doc, account: { status: "active", role: "EDITOR", version: 2, apiKeys: true } }, "off"), false);
      assert.equal(app.db.collection("accountAudit").docs.length, 0);
    } finally { await app.close(); }
  });
});

describe("Account Management dialog: the API keys switch (VM, fake view)", () => {
  const load = () => {
    const sandbox = { window: {}, console, setTimeout, clearTimeout };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, "..", "..", "site", "assets", "AccountsPanel.js"), "utf8"), sandbox);
    return sandbox.window.AccountsPanel;
  };
  const escape = (v) => String(v).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
  const make = (account, { self = false } = {}) => {
    const AccountsPanel = load();
    const view = { html: "", escape, overlay(html) { this.html = html; }, closeButton: () => "<button>Close</button>", toast() {}, showMessage() {} };
    const calls = [];
    const panel = new AccountsPanel({ view, model: { workspaces: [], storage: { adapter: { request: async (m, p, b) => { calls.push([m, p, b]); return { account: { ...account, apiKeys: b.apiKeys, version: account.version + 1 }, history: [] }; } } } }, auth: { userId: self ? account.id : "f".repeat(24) } });
    panel.load = () => {};
    panel.detail = { account, history: [] };
    panel.showDetail();
    return { panel, view, calls };
  };
  const base = { id: "a".repeat(24), displayName: "Ana Example", email: "ana@example.invalid", status: "active", role: "EDITOR", disabled: false, version: 4, apiKeys: false, workspaces: [] };
  const HELP = "Lets this person create and manage their own JARC API keys (read-only or read/write records, never more than their own access). It doesn't make them an API administrator.";

  test("active account: a keyboard-reachable switch (button role=switch) with the explanation, no hover text", () => {
    const { view } = make(base);
    const sw = view.html.match(/<button[^>]*data-action="acct-apikeys"[^>]*>/)?.[0];
    assert.ok(sw, "switch rendered");
    assert.match(sw, /type="button"/);
    assert.match(sw, /role="switch"/);
    assert.match(sw, /aria-checked="false"/);
    assert.match(sw, /aria-describedby="account-apikeys-help"/);
    assert.ok(!/tabindex="-1"|disabled/.test(sw));
    assert.match(view.html, /May create API keys/);
    assert.ok(view.html.includes(escape(HELP)), "explanation shown");
    assert.ok(!/\stitle="/.test(view.html), "no title attributes");
    assert.match(make({ ...base, apiKeys: true }).view.html, /aria-checked="true"/);
  });
  test("shown for the Super Admin's own account; hidden for pending / blocked / disabled accounts without the grant; removable when one still has it", () => {
    assert.match(make({ ...base, role: "SUPER_ADMIN" }, { self: true }).view.html, /data-action="acct-apikeys"/);
    for (const a of [{ status: "pending", role: null }, { status: "blocked" }, { status: "legacy", role: null }, { disabled: true }]) assert.doesNotMatch(make({ ...base, ...a }).view.html, /acct-apikeys/, JSON.stringify(a));
    const blocked = make({ ...base, status: "blocked", apiKeys: true }).view.html;
    assert.match(blocked, /aria-checked="true"/);
    assert.match(blocked, /You can still remove it/);
  });
  test("toggling asks for confirmation, then posts { apiKeys, expectedVersion } to /accounts/:id/api-keys; removal says existing keys keep working", async () => {
    const { panel, view, calls } = make(base);
    panel.onAction("acct-apikeys", {});
    assert.match(view.html, /Allow Ana Example to create API keys\?/);
    await panel.pending();
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [["POST", `/accounts/${base.id}/api-keys`, { apiKeys: true, expectedVersion: 4 }]]);
    const r = make({ ...base, apiKeys: true });
    r.panel.onAction("acct-apikeys", {});
    assert.match(r.view.html, /Existing keys keep working until they or an API administrator revoke them/);
    await r.panel.pending();
    assert.deepEqual(JSON.parse(JSON.stringify(r.calls)), [["POST", `/accounts/${base.id}/api-keys`, { apiKeys: false, expectedVersion: 4 }]]);
  });
  test("history describes the change in words", () => {
    const { panel } = make(base);
    const li = panel.describe({ action: "account.api_keys_changed", at: "2026-01-02T03:04:05.000Z", actorName: "Kit Root", changes: [{ field: "apiKeys", from: false, to: true }] });
    assert.match(li, /API key permission changed/);
    assert.match(li, /May create API keys: No → Yes/);
  });
});
