// Viewing an API key again (JARC_API_TOKEN_REVEAL_KEY): the encrypted copy kept for a key's OWNER, who may see it, and every way
// it is unavailable. The real app with Entra sign-in on the fake MongoDB, with synthetic data and keys made here only
// (crypto.randomBytes): it never connects to a real database and never prints a key.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { isDeepStrictEqual } = require("node:util");
const express = require("express");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FakeMongoClient } = require("./support/fake-mongo");
const { loadConfig, ConfigError } = require("../src/config");
const { generateToken, digestOf, publicIdOf } = require("../src/auth/api-token");
const { sealToken, openToken, sealKeyIdOf, SEALED_FIELD } = require("../src/auth/api-token-seal");
const { COLLECTIONS } = require("../src/db/bootstrap");
const { sessionAuthentication } = require("../src/auth/session");
const { errorHandler } = require("../src/middleware/errors");
const { fabricApiTokenRoutes } = require("../src/routes/fabric-api-tokens");
const { externalFabricRoutes } = require("../src/routes/external-fabric");
const { ApiTokenService } = require("../src/services/api-token-service");
const { Access } = require("../src/auth/access");

const KEY = crypto.randomBytes(32), REVEAL = crypto.randomBytes(32), OTHER_REVEAL = crypto.randomBytes(32);
const b64 = (key) => key.toString("base64");
const SECRET_PART = /^jarc_[0-9a-f]{24}_(.{43})$/;
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
const code = (res) => res.body?.error?.code;
// Comparisons whose values may hold a key, a part of one or a sealed copy: exactly as strict as assert.deepStrictEqual /
// notDeepStrictEqual (every field, no extra ones), but a failure reports only the message, never the values, so a synthetic
// key is never written to the test log.
const quietEqual = (actual, expected, message = "the values are equal (not printed: they may hold a key)") => assert.equal(isDeepStrictEqual(actual, expected), true, message);
const quietNotEqual = (actual, expected, message = "the values differ (not printed: they may hold a key)") => assert.equal(isDeepStrictEqual(actual, expected), false, message);
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }];
const SECRET_URL = (id) => `/api/v1/me/api-tokens/${id}/secret`;
// Everyone may create keys here (as "May create API keys" granted in Account Management), so an ORDINARY employee can own one.
const tokenOptions = (extra = {}) => ({ key: KEY, issuePerHour: 1000, maxActive: 1000, viewPerMinute: 1000, accountPermissions: { mayCreateApiKeys: () => true }, ...extra });

let issuer, people;
// A browser-like session per app and person.
function world(target) {
  const clients = new Map();
  const browserOf = async (person) => {
    if (!clients.has(person.name)) { const c = new SessionClient(target.url, target.entra.appOrigin); assert.equal((await c.signIn(person)).status, 201); clients.set(person.name, c); }
    return clients.get(person.name);
  };
  const as = async (person, method, url, body) => (await browserOf(person)).request(method, url, body);
  const userId = async (person) => (await as(person, "GET", "/api/v1/me")).body.user.id;
  // Requests from an integration: no cookie, no CSRF token, no Origin.
  const call = async (token, url) => { const res = await fetch(`${target.url}/api/v1/external${url}`, { headers: { Authorization: `Bearer ${token}` } }); const text = await res.text(); return { status: res.status, body: text ? JSON.parse(text) : null, text }; };
  const tokens = () => target.db.collection(COLLECTIONS.apiTokens);
  const stored = (id) => tokens().findOne({ _id: new ObjectId(id) });
  const audits = (id) => target.db.collection(COLLECTIONS.apiTokenAudit).find({ tokenId: new ObjectId(id) }).toArray();
  const views = async (id) => (await audits(id)).filter((e) => e.action === "token.secret_viewed");
  // A workspace with one board; `members` join it with a real membership.
  const workspace = async (name, members = []) => {
    const ws = (await as(people.sysadmin, "POST", "/api/v1/workspaces", { name })).body.workspace;
    for (const person of members) assert.equal((await as(people.sysadmin, "POST", `/api/v1/workspaces/${ws.id}/members`, { userId: await userId(person), role: "MEMBER" })).status, 201);
    const board = (await as(people.sysadmin, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: `${name} board`, columns: COLUMNS })).body.board;
    return { ws, board };
  };
  const issue = async (person, f, name = "Synthetic integration") => {
    const res = await as(person, "POST", "/api/v1/me/api-tokens", { name, workspaceId: f.ws.id, boardIds: [f.board.id], scopes: ["read"], expiresAt: inDays(30) });
    assert.equal(res.status, 201, `${person.name} creates a key`);
    return res.body;
  };
  const view = (person, id) => as(person, "POST", SECRET_URL(id), {});
  const service = () => target.dataLayer.services.apiTokens;
  return { target, as, browserOf, userId, call, tokens, stored, audits, views, workspace, issue, view, service };
}
const grantApiAdmin = (target, ...persons) => {
  const service = target.dataLayer.services.apiTokens;
  service.adminObjectIds = Object.freeze([...new Set([...(service.adminObjectIds || []), ...persons.map((p) => p.oid.toLowerCase())])]);
};
// No part of the key is in this text: the whole key, its 43-character secret part, and 16-character windows of it.
function assertNoSecret(text, secret, label) {
  const part = SECRET_PART.exec(secret)[1];
  assert.ok(!text.includes(secret), `${label}: not the key`);
  assert.ok(!text.includes(part), `${label}: not its secret part`);
  for (let i = 0; i + 16 <= part.length; i += 8) assert.ok(!text.includes(part.slice(i, i + 16)), `${label}: no piece of the secret`);
}
const unavailable = (res, reason, label) => {
  assert.equal(res.status, 200, label);
  quietEqual(res.body, { available: false, reason }, `${label}: unavailable (${reason}), and nothing else in the answer`);
};

let app, w, f;
before(async () => {
  issuer = await createTokenIssuer();
  people = {
    sysadmin: issuer.person("Sys Admin", { admin: true }), owner: issuer.person("Olga Owner"), other: issuer.person("Ned Neighbour"),
    keyAdmin: issuer.person("Kay Keyadmin"), appRoleOnly: issuer.person("Ella Entra", { admin: true }), stranger: issuer.person("Sam Stranger"),
    leaver: issuer.person("Lee Leaver"), mover: issuer.person("Mo Mover")
  };
  app = await startEntraApp({ issuer, apiTokens: tokenOptions({ revealKey: REVEAL }) });
  w = world(app);
  // keyAdmin is a JARC API administrator (JARC_API_ADMIN_OIDS). sysadmin and appRoleOnly hold JARC.Admin only; the others nothing.
  grantApiAdmin(app, people.keyAdmin);
  for (const p of Object.values(people)) await w.browserOf(p);
  f = await w.workspace("Reveal", [people.owner, people.other, people.keyAdmin, people.leaver, people.mover]);
});
after(async () => { await app.close(); });

describe("The encrypted copy", () => {
  test("pure: sealed with a fresh IV, bound to its document, opened only by the right key", () => {
    const { publicId, token } = generateToken(KEY), id = new ObjectId(), ownerUserId = new ObjectId();
    const of = { tokenId: id, publicId, ownerUserId };
    const sealed = sealToken(REVEAL, { ...of, token });
    assert.deepEqual(Object.keys(sealed).sort(), ["data", "iv", "keyId", "tag", "v"]);
    assert.equal(sealed.v, 1);
    quietEqual(sealed.keyId,sealKeyIdOf(REVEAL));
    assertNoSecret(JSON.stringify(sealed), token, "the sealed copy");
    quietNotEqual(sealToken(REVEAL, { ...of, token }).iv, sealed.iv, "a new IV every time");
    quietEqual(openToken([REVEAL], { ...of, sealed }), token);
    quietEqual(openToken([REVEAL], { ...of, ownerUserId: ownerUserId.toHexString(), sealed }), token, "the owner as text is the same owner");
    quietEqual(openToken([OTHER_REVEAL, REVEAL], { ...of, sealed }), token, "the previous key still opens it");
    quietEqual(openToken([OTHER_REVEAL], { ...of, sealed }), null, "another key");
    quietEqual(openToken([], { ...of, sealed }), null, "no key");
    quietEqual(openToken([REVEAL], { ...of, tokenId: new ObjectId(), sealed }), null, "another document");
    quietEqual(openToken([REVEAL], { ...of, publicId: "0".repeat(24), sealed }), null, "another public ID");
    quietEqual(openToken([REVEAL], { ...of, ownerUserId: new ObjectId(), sealed }), null, "another owner");
    quietEqual(openToken([REVEAL], { tokenId: id, publicId, sealed }), null, "no owner");
    const flip = (text) => { const bytes = Buffer.from(text, "base64"); bytes[0] ^= 1; return bytes.toString("base64"); };
    for (const field of ["data", "tag", "iv"]) quietEqual(openToken([REVEAL], { ...of, sealed: { ...sealed, [field]: flip(sealed[field]) } }), null, `a changed ${field}`);
    for (const bad of [null, undefined, 5, "text", {}, { ...sealed, v: 2 }, { ...sealed, iv: 7 }, { ...sealed, tag: Buffer.from(sealed.tag, "base64").subarray(0, 4).toString("base64") }]) quietEqual(openToken([REVEAL], { ...of, sealed: bad }), null);
    assert.throws(() => sealToken(Buffer.alloc(16), { ...of, token }), /32-byte key/);
    assert.throws(() => sealToken(REVEAL, { tokenId: id, publicId, token }), /owner/);
  });

  test("a new key is stored encrypted, never in clear, and no response but the owner's view carries it", async () => {
    const { secret, token } = await w.issue(people.owner, f);
    const doc = await w.stored(token.id);
    quietEqual(doc.digest, digestOf(KEY, secret), "the digest is stored exactly as before");
    const sealed = doc[SEALED_FIELD];
    assert.deepEqual(Object.keys(sealed).sort(), ["data", "iv", "keyId", "tag", "v"]);
    quietEqual(sealed.keyId,sealKeyIdOf(REVEAL));
    assertNoSecret(JSON.stringify(doc), secret, "the stored document");
    quietEqual(token.digest, undefined, "the answer carries no digest");
    quietEqual(token[SEALED_FIELD], undefined, "the answer carries no sealed copy");

    const list = await w.as(people.owner, "GET", "/api/v1/me/api-tokens");
    assert.equal(list.body.keysViewable, true);
    const adminList = await w.as(people.keyAdmin, "GET", "/api/v1/me/api-tokens");
    assert.ok(adminList.body.items.some((t) => t.id === token.id && t.mine === false), "the administrator still lists it");
    const options = await w.as(people.owner, "GET", "/api/v1/me/api-tokens/options");
    for (const [label, res] of [["list", list], ["administrator's list", adminList], ["options", options]]) {
      assertNoSecret(res.text, secret, label);
      assert.ok(!res.text.includes(sealed.data) && !res.text.includes(SEALED_FIELD) && !res.text.includes(doc.digest), `${label}: no sealed copy and no digest`);
    }
    // The repository drops the copy on every read except the owner's own view.
    const repo = app.dataLayer.repos.apiTokens, ownerId = doc.ownerUserId;
    for (const read of [await repo.findById(doc._id), await repo.findByPublicId(doc.publicId), await repo.findOwned(doc._id, ownerId), ...(await repo.listAll()), ...(await repo.listForOwner(ownerId)), ...(await repo.findManyByIds([doc._id]))]) assert.ok(read && !(SEALED_FIELD in read));
    assert.ok((await repo.findSealedForOwner(doc._id, ownerId))[SEALED_FIELD]);
    quietEqual(await repo.findSealedForOwner(doc._id, new ObjectId()), null, "never loaded for anyone but its owner");
    quietEqual(await repo.findSealedForOwner(doc._id, null), null);
    assert.ok(!(SEALED_FIELD in await w.service().verify(secret)), "using a key never carries the copy");
  });

  test("the owner sees the exact key every time: twice, and after a fresh sign-in; each view is audited without the value", async () => {
    const { secret, token } = await w.issue(people.owner, f);
    const first = await w.view(people.owner, token.id), second = await w.view(people.owner, token.id);
    for (const res of [first, second]) {
      assert.equal(res.status, 200);
      quietEqual(res.body, { available: true, secret }, "the exact key is returned, and nothing else");
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.headers.get("etag"), null, "no ETag of a body that holds a key");
      assert.match(res.headers.get("content-type"), /^application\/json/);
    }
    const fresh = new SessionClient(app.url, app.entra.appOrigin);
    assert.equal((await fresh.signIn(people.owner)).status, 201);
    quietEqual((await fresh.request("POST", SECRET_URL(token.id), {})).body, { available: true, secret });

    const views = await w.views(token.id), ownerId = await w.userId(people.owner);
    assert.equal(views.length, 3, "one audit entry per view");
    for (const e of views) { assert.equal(String(e.ownerUserId), ownerId); assert.equal(String(e.actorUserId), ownerId); assert.equal(e.expiresAt, undefined, "kept (a lifecycle entry)"); }
    const doc = await w.stored(token.id);
    assertNoSecret(JSON.stringify(await w.audits(token.id)), secret, "the audit");
    assert.ok(!JSON.stringify(await w.audits(token.id)).includes(doc[SEALED_FIELD].data));
    const activity = await w.as(people.owner, "GET", "/api/v1/me/api-tokens/activity");
    assert.ok(activity.body.items.some((e) => e.action === "token.secret_viewed" && e.token?.id === token.id && e.actor?.name === "Olga Owner"));
    assertNoSecret(activity.text, secret, "API Activity");
    assertNoSecret(app.logger.errors.join(" "), secret, "the log");
    // Viewing changes nothing about the key: it still authenticates, and its document is as it was.
    assert.equal((await w.call(secret, "/me")).status, 200);
    quietEqual((await w.stored(token.id))[SEALED_FIELD], doc[SEALED_FIELD]);
  });

  test("a POST checked like its neighbours: a session, the Origin and the CSRF token, no query parameters, a valid ID; GET and HEAD reach nothing", async () => {
    const { secret, token } = await w.issue(people.owner, f);
    const url = `${app.url}${SECRET_URL(token.id)}`;
    const anonymous = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Origin: app.entra.appOrigin }, body: "{}" });
    assert.equal(anonymous.status, 401);
    assertNoSecret(await anonymous.text(), secret, "without a session");
    const withKey = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }, body: "{}" });
    assert.notEqual(withKey.status, 200, "a key is never a session");
    assertNoSecret(await withKey.text(), secret, "with the key as a bearer");
    // The owner's own session, without the CSRF token, with a wrong one, and from another origin: refused before anything is read.
    const browser = await w.browserOf(people.owner);
    for (const [label, options] of [["no CSRF token", { csrf: "" }], ["a wrong CSRF token", { csrf: "x".repeat(43) }], ["another origin", { origin: "https://elsewhere.invalid" }]]) {
      const res = await browser.request("POST", SECRET_URL(token.id), {}, options);
      assert.equal(res.status, 403, label);
      assert.deepEqual(Object.keys(res.body), ["error"], label);
      assertNoSecret(res.text, secret, label);
    }
    assert.equal(code(await browser.request("POST", SECRET_URL(token.id), {}, { csrf: "" })), "CSRF_INVALID");
    // GET and HEAD of the path, with the owner's session: no value, and nothing is audited.
    const got = await w.as(people.owner, "GET", SECRET_URL(token.id));
    assert.notEqual(got.status, 200);
    assertNoSecret(got.text, secret, "GET");
    const head = await fetch(url, { method: "HEAD", headers: { Cookie: [...browser.cookies].map(([name, value]) => `${name}=${value}`).join("; "), Origin: app.entra.appOrigin } });
    assert.notEqual(head.status, 200);
    quietEqual(await head.text(), "", "a HEAD answer has no body");
    assert.equal((await w.as(people.owner, "POST", `${SECRET_URL(token.id)}?reveal=1`, {})).status, 400);
    assert.equal((await w.as(people.owner, "POST", SECRET_URL("not-an-id"), {})).status, 400);
    assert.deepEqual([(await w.view(people.owner, new ObjectId().toHexString())).status], [404]);
    assert.equal((await w.views(token.id)).length, 0, "none of these was a view");
    quietEqual((await w.view(people.owner,token.id)).body, { available: true, secret }, "the owner's real request still works");
    assert.equal((await w.views(token.id)).length, 1);
  });
});

describe("Who may view a key: its owner only", () => {
  test("another employee: 404; an API administrator: 403 API_KEY_OWNER_ONLY; JARC.Admin: 404; nothing carries the value", async () => {
    const { secret, token } = await w.issue(people.owner, f);
    for (const [person, status, errorCode] of [[people.other, 404, "NOT_FOUND"], [people.stranger, 404, "NOT_FOUND"], [people.appRoleOnly, 404, "NOT_FOUND"], [people.sysadmin, 404, "NOT_FOUND"], [people.keyAdmin, 403, "API_KEY_OWNER_ONLY"]]) {
      const res = await w.view(person, token.id);
      assert.deepEqual([res.status, code(res)], [status, errorCode], person.name);
      assert.deepEqual(Object.keys(res.body), ["error"], person.name);
      assertNoSecret(res.text, secret, person.name);
      assert.equal(res.headers.get("cache-control"), "no-store");
    }
    // The same answer as for a key that doesn't exist, for everyone who doesn't already list it.
    const unknown = await w.view(people.other, new ObjectId().toHexString()), refused = await w.view(people.other, token.id);
    quietEqual(refused.body, unknown.body, "the two refusals are the same answer");
    assert.equal((await w.views(token.id)).length, 0, "a refused view isn't a view");
    assertNoSecret(JSON.stringify(await w.audits(token.id)), secret, "the audit");
    assertNoSecret(app.logger.errors.join(" "), secret, "the log");
    // The administrator's existing rights are exactly as they were: list, activity, revoke.
    assert.ok((await w.as(people.keyAdmin, "GET", "/api/v1/me/api-tokens")).body.items.some((t) => t.id === token.id));
    assert.equal((await w.as(people.keyAdmin, "GET", "/api/v1/me/api-tokens/activity")).status, 200);
    const revoked = await w.as(people.keyAdmin, "POST", `/api/v1/me/api-tokens/${token.id}/revoke`, {});
    assert.deepEqual([revoked.status, revoked.body.token.status], [200, "revoked"]);
    quietEqual((await w.stored(token.id))[SEALED_FIELD], undefined, "an administrator's revoke deletes the copy too");
    unavailable(await w.view(people.owner, token.id), "revoked", "the owner, afterwards");
    assert.deepEqual([(await w.view(people.keyAdmin, token.id)).status], [403], "still not the administrator's to view");
  });

  test("an API administrator views their own key like anyone's own", async () => {
    const { secret, token } = await w.issue(people.keyAdmin, f, "Administrator's own");
    quietEqual((await w.view(people.keyAdmin, token.id)).body, { available: true, secret }, "an administrator's own key is returned to them, and nothing else");
    assert.deepEqual([(await w.view(people.owner, token.id)).status], [404]);
    assert.equal((await w.views(token.id)).length, 1);
  });

  test("under open access (development_shared, beta open editing) another employee still gets 404", async () => {
    const shared = await startEntraApp({ issuer, accessPolicy: "development_shared", betaOpenEditing: true, apiTokens: tokenOptions({ revealKey: REVEAL }) });
    try {
      const s = world(shared);
      grantApiAdmin(shared, people.keyAdmin);
      for (const p of Object.values(people)) await s.browserOf(p);
      const open = await s.workspace("Open");
      const { secret, token } = await s.issue(people.owner, open);
      quietEqual((await s.view(people.owner,token.id)).body, { available: true, secret });
      for (const person of [people.other, people.stranger, people.appRoleOnly, people.sysadmin]) {
        const res = await s.view(person, token.id);
        assert.deepEqual([res.status, code(res)], [404, "NOT_FOUND"], person.name);
        assertNoSecret(res.text, secret, person.name);
      }
      assert.deepEqual([(await s.view(people.keyAdmin, token.id)).status, code(await s.view(people.keyAdmin, token.id))], [403, "API_KEY_OWNER_ONLY"]);
      assert.equal((await s.views(token.id)).length, 1);
    } finally { await shared.close(); }
  });

  test("an owner who can no longer use JARC can't view; the decision is one function", async () => {
    // Their own person: a disabled account's session is ended, so nobody else's session is involved.
    const { secret, token } = await w.issue(people.leaver, f, "Soon suspended");
    const users = app.db.collection("users"), id = new ObjectId(await w.userId(people.leaver));
    await users.updateOne({ _id: id }, { $set: { status: "disabled" } });
    try {
      const res = await w.view(people.leaver, token.id);
      assert.notEqual(res.status, 200);
      assertNoSecret(res.text, secret, "a disabled owner");
    } finally { await users.updateOne({ _id: id }, { $set: { status: "active" } }); }
    assert.equal((await w.views(token.id)).length, 0);
    const service = w.service(), doc = await w.stored(token.id);
    assert.equal(service.mayViewSecret({ actor: { userId: doc.ownerUserId } }, doc), true);
    assert.equal(service.mayViewSecret({ actor: { userId: new ObjectId() } }, doc), false);
    assert.equal(service.mayViewSecret(null, doc), false);
    assert.equal(service.mayViewSecret({ actor: { userId: doc.ownerUserId } }, null), false);
  });

  test("the view is rate limited per person, and a refused request carries nothing", async () => {
    const limited = await startEntraApp({ issuer, apiTokens: tokenOptions({ revealKey: REVEAL, viewPerMinute: 2 }) });
    try {
      const s = world(limited);
      for (const p of [people.sysadmin, people.owner]) await s.browserOf(p);
      const { secret, token } = await s.issue(people.owner, await s.workspace("Limited", [people.owner]));
      assert.equal((await s.view(people.owner, token.id)).status, 200);
      assert.equal((await s.view(people.owner, token.id)).status, 200);
      const over = await s.view(people.owner, token.id);
      assert.deepEqual([over.status, code(over)], [429, "RATE_LIMITED"]);
      assertNoSecret(over.text, secret, "429");
      assert.equal((await s.views(token.id)).length, 2);
    } finally { await limited.close(); }
    // The limit as it runs in production (no test option): 10 views a minute per person.
    const standard = await startEntraApp({ issuer, apiTokens: tokenOptions({ revealKey: REVEAL, viewPerMinute: undefined }) });
    try {
      const s = world(standard);
      for (const p of [people.sysadmin, people.owner]) await s.browserOf(p);
      const { secret, token } = await s.issue(people.owner, await s.workspace("Standard limit", [people.owner]));
      for (let i = 0; i < 10; i += 1) assert.equal((await s.view(people.owner, token.id)).status, 200, `view ${i + 1}`);
      const over = await s.view(people.owner, token.id);
      assert.deepEqual([over.status, code(over)], [429, "RATE_LIMITED"]);
      assertNoSecret(over.text, secret, "429");
      assert.equal((await s.views(token.id)).length, 10);
    } finally { await standard.close(); }
  });
});

describe("Keys that can't be shown", () => {
  test("a key created before encrypted copies (digest only): can't be shown, keeps working, and is left exactly as it is", async () => {
    // A document as code before this stored it: the scope of a real key, a new ID, public ID and digest, and no sealed copy.
    const { token } = await w.issue(people.owner, f, "Template");
    const template = await w.stored(token.id);
    const old = generateToken(KEY), { [SEALED_FIELD]: dropped, ...rest } = template;
    assert.ok(dropped);
    const legacy = { ...rest, _id: new ObjectId(), publicId: old.publicId, digest: old.digest, name: "Issued long ago" };
    await w.tokens().insertOne(legacy);
    const before = await w.stored(legacy._id.toHexString());
    assert.equal((await w.call(old.token, "/me")).status, 200, "it authenticates as before");

    unavailable(await w.view(people.owner, legacy._id.toHexString()), "created_before_storage", "the owner");
    assert.deepEqual([(await w.view(people.keyAdmin, legacy._id.toHexString())).status], [403]);
    assert.deepEqual([(await w.view(people.other, legacy._id.toHexString())).status], [404]);
    assert.equal((await w.views(legacy._id.toHexString())).length, 0, "nothing was shown, so nothing is audited as shown");
    const afterwards = await w.stored(legacy._id.toHexString());
    for (const field of ["digest", "publicId", "revokedAt", "expiresAt", "rotatedToId", "scopes", "boardIds"]) quietEqual(afterwards[field], before[field], `${field} untouched`);
    assert.ok(!(SEALED_FIELD in afterwards), "no copy appears later: it can't be recovered");
    assert.equal((await w.call(old.token, "/me")).status, 200, "and it still works");
    const list = await w.as(people.owner, "GET", "/api/v1/me/api-tokens");
    assert.equal(list.body.items.find((t) => t.id === legacy._id.toHexString()).status, "active");
  });

  test("revoking deletes the copy in the same update; rotation gives the replacement its own copy", async () => {
    const first = await w.issue(people.owner, f, "To revoke");
    assert.ok((await w.stored(first.token.id))[SEALED_FIELD]);
    assert.equal((await w.as(people.owner, "POST", `/api/v1/me/api-tokens/${first.token.id}/revoke`, {})).status, 200);
    const revoked = await w.stored(first.token.id);
    assert.ok(revoked.revokedAt && !(SEALED_FIELD in revoked));
    unavailable(await w.view(people.owner, first.token.id), "revoked", "a revoked key");
    assert.equal((await w.call(first.secret, "/me")).status, 401);

    // Rotation with an overlap: both keys are live and each shows its own value.
    const old = await w.issue(people.owner, f, "To rotate");
    const rotated = await w.as(people.owner, "POST", `/api/v1/me/api-tokens/${old.token.id}/rotate`, { graceHours: 24 });
    assert.equal(rotated.status, 201);
    quietNotEqual(rotated.body.secret, old.secret, "the replacement is another key");
    assertNoSecret(JSON.stringify(await w.stored(rotated.body.token.id)), rotated.body.secret, "the replacement's document");
    quietEqual((await w.view(people.owner,rotated.body.token.id)).body, { available: true, secret: rotated.body.secret });
    quietEqual((await w.view(people.owner,old.token.id)).body, { available: true, secret: old.secret }, "the old key, during its overlap");
    assert.equal(JSON.stringify(rotated.body).includes(SEALED_FIELD), false);

    // Rotation that ends the old key at once deletes its copy, as a revoke does.
    const ended = await w.issue(people.owner, f, "To rotate at once");
    const now = await w.as(people.owner, "POST", `/api/v1/me/api-tokens/${ended.token.id}/rotate`, { graceHours: 0 });
    assert.equal(now.status, 201);
    assert.ok(!(SEALED_FIELD in await w.stored(ended.token.id)));
    unavailable(await w.view(people.owner, ended.token.id), "revoked", "ended by rotation");
    quietEqual((await w.view(people.owner,now.body.token.id)).body, { available: true, secret: now.body.secret });
  });

  test("an expired key stays viewable by its owner; viewing changes nothing on it and never makes it usable", async () => {
    const { secret, token } = await w.issue(people.owner, f, "Expired");
    await w.tokens().updateOne({ _id: new ObjectId(token.id) }, { $set: { expiresAt: new Date(Date.now() - 60000) } });
    const statusOf = async () => (await w.as(people.owner, "GET", "/api/v1/me/api-tokens")).body.items.find((t) => t.id === token.id).status;
    const before = await w.stored(token.id), statusBefore = await statusOf();
    assert.equal(statusBefore, "expired");
    for (let i = 0; i < 2; i += 1) quietEqual((await w.view(people.owner,token.id)).body, { available: true, secret });
    const afterwards = await w.stored(token.id);
    for (const field of ["expiresAt", "lastUsedAt", "requestCount", "digest", "digestKeyId", "revokedAt", "rotatedToId", "scopes", "boardIds", SEALED_FIELD]) quietEqual(afterwards[field], before[field], `${field} is untouched by a view`);
    quietEqual(afterwards, before, "the whole document is as it was");
    assert.equal(await statusOf(), "expired");
    const used = await w.call(secret, "/me");
    assert.deepEqual([used.status, code(used)], [401, "TOKEN_EXPIRED"], "still refused after being viewed");
    quietEqual((await w.stored(token.id)).expiresAt, before.expiresAt);
    assert.equal((await w.views(token.id)).length, 2);
  });

  test("a key rotated with an overlap isn't revoked: after the overlap ends its copy is still its owner's to view, and it stays refused", async () => {
    const old = await w.issue(people.owner, f, "Rotated with overlap");
    const rotated = await w.as(people.owner, "POST", `/api/v1/me/api-tokens/${old.token.id}/rotate`, { graceHours: 1 });
    assert.equal(rotated.status, 201);
    await w.tokens().updateOne({ _id: new ObjectId(old.token.id) }, { $set: { expiresAt: new Date(Date.now() - 1000) } }); // the overlap has ended
    const doc = await w.stored(old.token.id);
    assert.equal(doc.revokedAt, null);
    assert.ok(doc[SEALED_FIELD], "an expiry never deletes the copy");
    quietEqual((await w.view(people.owner,old.token.id)).body, { available: true, secret: old.secret });
    assert.deepEqual([(await w.call(old.secret, "/me")).status], [401]);
    // Revoking it is what removes the copy.
    assert.equal((await w.as(people.owner, "POST", `/api/v1/me/api-tokens/${old.token.id}/revoke`, {})).status, 200);
    assert.ok(!(SEALED_FIELD in await w.stored(old.token.id)));
    unavailable(await w.view(people.owner, old.token.id), "revoked", "after the revoke");
  });

  test("a changed, moved or foreign copy is unreadable: never a wrong value, never an error with details; the key keeps working", async () => {
    const a = await w.issue(people.owner, f, "A"), b = await w.issue(people.owner, f, "B");
    const docA = await w.stored(a.token.id), docB = await w.stored(b.token.id);
    const ofB = { tokenId: docB._id, publicId: docB.publicId, ownerUserId: docB.ownerUserId };
    quietEqual(openToken([REVEAL], { ...ofB, sealed: docB[SEALED_FIELD] }), b.secret, "the stored copy is bound to this document and its owner");
    const set =(id, sealed) => w.tokens().updateOne({ _id: new ObjectId(id) }, { $set: { [SEALED_FIELD]: sealed } });
    const flip = (text) => { const bytes = Buffer.from(text, "base64"); bytes[bytes.length - 1] ^= 1; return bytes.toString("base64"); };
    const cases = [
      ["changed ciphertext", { ...docB[SEALED_FIELD], data: flip(docB[SEALED_FIELD].data) }],
      ["changed tag", { ...docB[SEALED_FIELD], tag: flip(docB[SEALED_FIELD].tag) }],
      ["another key's copy, moved here", docA[SEALED_FIELD]],
      // Sealed correctly for THIS document with the right key, but it isn't this document's key: the digest check refuses it.
      ["a different token sealed for this document", sealToken(REVEAL, { ...ofB, token: a.secret })],
      ["a made-up token with this public ID", sealToken(REVEAL, { ...ofB, token: `jarc_${docB.publicId}_${crypto.randomBytes(32).toString("base64url")}` })],
      ["sealed with a key that isn't configured", sealToken(OTHER_REVEAL, { ...ofB, token: b.secret })],
      ["this very key, sealed for another owner", sealToken(REVEAL, { ...ofB, ownerUserId: new ObjectId(), token: b.secret })],
      ["an unknown version", { ...docB[SEALED_FIELD], v: 2 }],
      ["not an object", "sealed"]
    ];
    for (const [label, sealed] of cases) {
      await set(b.token.id, sealed);
      const res = await w.view(people.owner, b.token.id);
      unavailable(res, "unreadable", label);
      assertNoSecret(res.text, a.secret, label);
      assertNoSecret(res.text, b.secret, label);
      assert.equal((await w.call(b.secret, "/me")).status, 200, `${label}: the key itself still works`);
    }
    assert.equal((await w.views(b.token.id)).length, 0, "nothing was shown");
    for (const secret of [a.secret, b.secret]) assertNoSecret(app.logger.errors.join(" "), secret, "the log");
    assert.ok(app.logger.errors.some((line) => line.includes("a stored key copy couldn't be read")), "logged, without values");
    // The untouched copy opens again.
    await set(b.token.id, docB[SEALED_FIELD]);
    quietEqual((await w.view(people.owner,b.token.id)).body, { available: true, secret: b.secret });
    quietEqual((await w.view(people.owner,a.token.id)).body, { available: true, secret: a.secret });
  });

  test("the reveal key changed, removed or replaced: unreadable / not configured, the previous key still opens, keys keep working", async () => {
    const service = w.service();
    const { secret, token } = await w.issue(people.owner, f, "Across reveal keys");
    const restore = () => { service.revealKey = REVEAL; service.previousRevealKey = null; };
    try {
      // Changed without _PREVIOUS: copies made under the old key can't be opened.
      service.revealKey = OTHER_REVEAL;
      unavailable(await w.view(people.owner, token.id), "unreadable", "a changed reveal key");
      assert.equal((await w.call(secret, "/me")).status, 200);
      // Replaced with _PREVIOUS: older copies open; new keys are sealed with the current key.
      service.previousRevealKey = REVEAL;
      quietEqual((await w.view(people.owner,token.id)).body, { available: true, secret });
      const newer = await w.issue(people.owner, f, "Under the new reveal key");
      quietEqual((await w.stored(newer.token.id))[SEALED_FIELD].keyId, sealKeyIdOf(OTHER_REVEAL));
      quietEqual((await w.stored(token.id))[SEALED_FIELD].keyId, sealKeyIdOf(REVEAL), "older copies aren't re-sealed");
      quietEqual((await w.view(people.owner,newer.token.id)).body, { available: true, secret: newer.secret });
      // Removed: nothing is shown or stored, the page is told so, and stored copies stay as they are.
      service.revealKey = null; service.previousRevealKey = null;
      unavailable(await w.view(people.owner, token.id), "not_configured", "the setting removed");
      assert.equal((await w.as(people.owner, "GET", "/api/v1/me/api-tokens")).body.keysViewable, undefined);
      const plain = await w.issue(people.owner, f, "While the setting is off");
      assert.ok(!(SEALED_FIELD in await w.stored(plain.token.id)));
      assert.ok((await w.stored(token.id))[SEALED_FIELD], "the stored copy isn't deleted");
      for (const s of [secret, newer.secret, plain.secret]) assert.equal((await w.call(s, "/me")).status, 200);
      // Back again: the copy is viewable again; the key made meanwhile has none.
      restore();
      quietEqual((await w.view(people.owner,token.id)).body, { available: true, secret });
      unavailable(await w.view(people.owner, plain.token.id), "created_before_storage", "created while the setting was off");
      unavailable(await w.view(people.owner, newer.token.id), "unreadable", "sealed with a key that is gone");
    } finally { restore(); }
  });
});

describe("Bound to its owner, cleaned up when revoked, audited without flooding", () => {
  // Refused views are written without waiting (as other refusals): give the write a moment.
  const eventually = async (read, done) => { let value; for (let i = 0; i < 40; i += 1) { value = await read(); if (done(value)) break; await new Promise((resolve) => setTimeout(resolve, 25)); } return value; };
  const refusals = async (id) => (await w.audits(id)).filter((e) => e.action === "token.secret_view_refused");

  test("a document whose owner field is changed to another person never yields the key to that person", async () => {
    const { secret, token } = await w.issue(people.owner, f, "Owner field changed");
    const original = await w.stored(token.id), otherId = new ObjectId(await w.userId(people.other));
    await w.tokens().updateOne({ _id: original._id }, { $set: { ownerUserId: otherId } });
    try {
      const res = await w.view(people.other, token.id);
      unavailable(res, "unreadable", "the person now named as owner");
      assertNoSecret(res.text, secret, "the person now named as owner");
      assert.deepEqual([(await w.view(people.owner, token.id)).status], [404], "and it is no longer the first owner's document");
      assert.equal((await w.views(token.id)).length, 0, "nothing was shown");
      assert.equal((await w.call(secret, "/me")).status, 200, "the key itself still authenticates (with that person's access)");
      quietEqual((await w.stored(token.id))[SEALED_FIELD], original[SEALED_FIELD], "the copy is left as it is");
    } finally { await w.tokens().updateOne({ _id: original._id }, { $set: { ownerUserId: original.ownerUserId } }); }
    quietEqual((await w.view(people.owner,token.id)).body, { available: true, secret }, "back with its owner, it opens again");
    assertNoSecret(app.logger.errors.join(" "), secret, "the log");
  });

  test("a revoked document that still carries a copy (revoked by a build that didn't know the field): no value, and the copy is deleted", async () => {
    // As 8206ee8 revokes: revokedAt is set and nothing else changes.
    const revokedByOldCode = async (name) => {
      const made = await w.issue(people.owner, f, name);
      await w.tokens().updateOne({ _id: new ObjectId(made.token.id) }, { $set: { revokedAt: new Date() } });
      assert.ok((await w.stored(made.token.id))[SEALED_FIELD], "the copy is still there");
      return made;
    };
    // Its owner opens it: "revoked", nothing shown, the copy gone.
    const opened = await revokedByOldCode("Revoked during a rollback, then opened");
    const res = await w.view(people.owner, opened.token.id);
    unavailable(res, "revoked", "its owner");
    assertNoSecret(res.text, opened.secret, "its owner");
    assert.ok(!(SEALED_FIELD in await w.stored(opened.token.id)), "deleted by the view");
    assert.equal((await w.views(opened.token.id)).length, 0);
    assert.equal((await w.call(opened.secret, "/me")).status, 401);
    // Anyone who may revoke it revokes it again: the copy goes, and nothing else changes.
    const again = await revokedByOldCode("Revoked during a rollback, then revoked again");
    const before = await w.stored(again.token.id);
    const repeated = await w.as(people.keyAdmin, "POST", `/api/v1/me/api-tokens/${again.token.id}/revoke`, {});
    assert.deepEqual([repeated.status, repeated.body.token.status], [200, "revoked"]);
    const afterwards = await w.stored(again.token.id);
    assert.ok(!(SEALED_FIELD in afterwards));
    assert.deepEqual(afterwards.revokedAt, before.revokedAt, "repeating a revoke changes nothing else");
    assert.equal((await w.audits(again.token.id)).filter((e) => e.action === "token.revoked").length, 0, "and adds no second revoke entry");
    // Someone who may not view it can't use the view to learn anything, and a refused view deletes nothing.
    const refused = await revokedByOldCode("Revoked during a rollback, asked for by an administrator");
    assert.deepEqual([(await w.view(people.keyAdmin, refused.token.id)).status, (await w.view(people.other, refused.token.id)).status], [403, 404]);
    assert.ok((await w.stored(refused.token.id))[SEALED_FIELD], "left for its owner's next list or view, a repeated revoke, or the approved cleanup");
    // A live key's copy is never touched by the cleanup.
    const live = await w.issue(people.owner, f, "Live");
    assert.equal(await app.dataLayer.repos.apiTokens.dropSealedOfRevoked(new ObjectId(live.token.id)), false);
    assert.ok((await w.stored(live.token.id))[SEALED_FIELD]);
    quietEqual((await w.view(people.owner,live.token.id)).body, { available: true, secret: live.secret });
  });

  test("the revoke that removing a person's access performs deletes the copy (the repository calls of employees/access-admin.js)", async () => {
    const { secret, token } = await w.issue(people.owner, f, "Offboarded");
    const repo = app.dataLayer.repos.apiTokens, ownerId = new ObjectId(await w.userId(people.owner)), byId = new ObjectId(await w.userId(people.sysadmin));
    const active = await repo.listActiveForOwner(ownerId, new Date(), { limit: 5000 });
    const listed = active.find((d) => d._id.equals(new ObjectId(token.id)));
    assert.ok(listed && !(SEALED_FIELD in listed), "the list it revokes from never carries the copy");
    const revoked = await repo.revokeAny(listed._id, byId, new Date(), {});
    assert.ok(revoked && revoked.revokedAt && !(SEALED_FIELD in revoked));
    assert.ok(!(SEALED_FIELD in await w.stored(token.id)));
    unavailable(await w.view(people.owner, token.id), "revoked", "after offboarding");
    assert.equal((await w.call(secret, "/me")).status, 401);
  });

  test("a refused view by an administrator is audited once, without a value; a 404 never is", async () => {
    const { secret, token } = await w.issue(people.owner, f, "Asked for by an administrator");
    for (let i = 0; i < 3; i += 1) assert.deepEqual([(await w.view(people.keyAdmin, token.id)).status], [403]);
    const entries = await eventually(() => refusals(token.id), (list) => list.length >= 1);
    assert.equal(entries.length, 1, "at most one per person and key in 10 minutes");
    const [entry] = entries, adminId = await w.userId(people.keyAdmin), ownerId = await w.userId(people.owner);
    assert.deepEqual([String(entry.actorUserId), String(entry.ownerUserId), entry.reason], [adminId, ownerId, "owner_only"]);
    assert.ok(entry.expiresAt instanceof Date, "kept 90 days, like other refusals");
    assertNoSecret(JSON.stringify(entries), secret, "the refusal");
    for (const person of [people.other, people.stranger, people.sysadmin]) assert.deepEqual([(await w.view(person, token.id)).status], [404]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal((await refusals(token.id)).length, 1, "a 404 writes nothing");
    assert.equal((await w.views(token.id)).length, 0);
    const activity = await w.as(people.keyAdmin, "GET", "/api/v1/me/api-tokens/activity");
    assert.ok(activity.body.items.some((e) => e.action === "token.secret_view_refused" && e.token?.id === token.id && e.actor?.id === adminId));
    assertNoSecret(activity.text, secret, "API Activity");
  });

  test("if the audit entry can't be written, no key is returned", async () => {
    const { secret, token } = await w.issue(people.owner, f, "Audit unavailable");
    const repo = w.service().repos.apiTokens, real = repo.appendAudit;
    repo.appendAudit = async () => { throw new Error("audit unavailable"); };
    let res;
    try { res = await w.view(people.owner, token.id); } finally { delete repo.appendAudit; if (repo.appendAudit !== real) repo.appendAudit = real; }
    assert.equal(res.status, 500);
    assert.deepEqual(Object.keys(res.body), ["error"]);
    assertNoSecret(res.text, secret, "the error");
    assertNoSecret(app.logger.errors.join(" "), secret, "the log");
    assert.equal((await w.views(token.id)).length, 0);
    assert.equal((await w.call(secret, "/me")).status, 200, "the key itself is unaffected");
    quietEqual((await w.view(people.owner,token.id)).body, { available: true, secret }, "and it is viewable again once the audit works");
  });

  test("if sealing fails when a key is created, no key exists at all", async () => {
    const service = w.service();
    const count = () => w.tokens().countDocuments({}), created = async () => (await app.db.collection(COLLECTIONS.apiTokenAudit).find({ action: "token.created" }).toArray()).length;
    const [tokensBefore, auditsBefore] = [await count(), await created()];
    service.sealedCopy = () => { throw new Error("sealing failed"); };
    let res;
    try { res = await w.as(people.owner, "POST", "/api/v1/me/api-tokens", { name: "Never stored", workspaceId: f.ws.id, boardIds: [f.board.id], scopes: ["read"], expiresAt: inDays(30) }); }
    finally { delete service.sealedCopy; }
    assert.equal(res.status, 500);
    assert.deepEqual(Object.keys(res.body), ["error"]);
    assert.ok(!/jarc_[0-9a-f]{24}_/.test(res.text), "no key in the answer");
    assert.deepEqual([await count(), await created()], [tokensBefore, auditsBefore], "nothing was stored and nothing was audited as created");
    const { secret, token } = await w.issue(people.owner, f, "After the failure");
    quietEqual((await w.view(people.owner,token.id)).body, { available: true, secret });
  });

  test("a person whose stored account belongs to another tenant can't view their key", async () => {
    const { secret, token } = await w.issue(people.mover, f, "Other tenant");
    const users = app.db.collection("users"), id = new ObjectId(await w.userId(people.mover));
    const { tenantId } = await users.findOne({ _id: id });
    await users.updateOne({ _id: id }, { $set: { tenantId: "00000000-0000-4000-8000-00000000beef" } });
    try {
      const res = await w.view(people.mover, token.id);
      assert.notEqual(res.status, 200);
      assert.deepEqual(Object.keys(res.body), ["error"]);
      assertNoSecret(res.text, secret, "another tenant");
      const used = await w.call(secret, "/me");
      assert.notEqual(used.status, 200, "and the key stops too, as before");
    } finally { await users.updateOne({ _id: id }, { $set: { tenantId } }); }
    assert.equal((await w.views(token.id)).length, 0);
  });

  test("create and rotate never hand the copy on: not in the answer, not in what is described", async () => {
    const service = w.service(), seen = [], real = service.describe;
    service.describe = function (doc, ...rest) { seen.push(doc); return real.call(this, doc, ...rest); };
    let created, rotated;
    try {
      created = await w.as(people.owner, "POST", "/api/v1/me/api-tokens", { name: "Described", workspaceId: f.ws.id, boardIds: [f.board.id], scopes: ["read"], expiresAt: inDays(30) });
      rotated = await w.as(people.owner, "POST", `/api/v1/me/api-tokens/${created.body.token.id}/rotate`, { graceHours: 24 });
    } finally { delete service.describe; }
    assert.deepEqual([created.status, rotated.status], [201, 201]);
    assert.ok(seen.length >= 3 && seen.every((doc) => doc && !(SEALED_FIELD in doc)), "describe is never given a document with the copy");
    for (const res of [created, rotated]) assert.ok(!res.text.includes(SEALED_FIELD));
    for (const id of [created.body.token.id, rotated.body.token.id]) assert.ok((await w.stored(id))[SEALED_FIELD], "while the stored document has it");
    quietEqual((await w.view(people.owner,rotated.body.token.id)).body, { available: true, secret: rotated.body.secret });
  });

  test("API Activity: every view is stored, repeated views are one row with a count, and views never push other entries out", async () => {
    const { token } = await w.issue(people.owner, f, "Opened often");
    for (let i = 0; i < 12; i += 1) assert.equal((await w.view(people.owner, token.id)).status, 200);
    assert.equal((await w.views(token.id)).length, 12, "all twelve are in the audit");
    const mine = (await w.as(people.owner, "GET", "/api/v1/me/api-tokens/activity")).body.items.filter((e) => e.token?.id === token.id);
    const rows = mine.filter((e) => e.action === "token.secret_viewed");
    assert.equal(rows.length, 1, "one row");
    assert.equal(rows[0].count, 12);
    assert.ok(mine.some((e) => e.action === "token.created" && e.count === undefined));
    // 300 more views, each two hours apart (so none of them groups), all newer than every other entry: before, the newest 200
    // entries would have been views only. Now the created / rotated / revoked entries are all still listed.
    const ownerId = new ObjectId(await w.userId(people.owner)), tokenId = new ObjectId(token.id), start = Date.now() + 86400000;
    const lifecycle = (items) => items.filter((e) => e.action !== "token.secret_viewed").map((e) => `${e.action}:${e.token?.id}:${e.at}`);
    const lifecycleBefore = lifecycle((await w.as(people.keyAdmin, "GET", "/api/v1/me/api-tokens/activity")).body.items);
    await app.db.collection(COLLECTIONS.apiTokenAudit).insertMany(Array.from({ length: 300 }, (unused, i) => ({ action: "token.secret_viewed", tokenId, ownerUserId: ownerId, actorUserId: ownerId, actorName: "Olga Owner", workspaceId: new ObjectId(f.ws.id), at: new Date(start + i * 2 * 3600 * 1000) })));
    for (const person of [people.keyAdmin, people.owner]) {
      const { items } = (await w.as(person, "GET", "/api/v1/me/api-tokens/activity")).body;
      const shown = items.filter((e) => e.action === "token.secret_viewed");
      assert.ok(shown.length > 0 && shown.length <= 50, `${person.name}: at most 50 rows of views (${shown.length})`);
      assert.ok(items.some((e) => e.action === "token.created" && e.token?.id === token.id), `${person.name}: the key's creation is still listed`);
      assert.ok(items.every((e, i) => i === 0 || items[i - 1].at >= e.at), `${person.name}: newest first`);
    }
    assert.deepEqual(lifecycle((await w.as(people.keyAdmin, "GET", "/api/v1/me/api-tokens/activity")).body.items), lifecycleBefore, "the administrators' other entries are exactly as before the views");
    assert.equal((await w.views(token.id)).length, 312, "nothing was removed from the audit");
  });

  test("API Activity: refused views have a budget of their own and never push other entries out either", async () => {
    const { secret, token } = await w.issue(people.owner, f, "Asked for again and again");
    const ownerId = new ObjectId(await w.userId(people.owner)), adminId = new ObjectId(await w.userId(people.keyAdmin)), tokenId = new ObjectId(token.id);
    const others = (items) => items.filter((e) => !["token.secret_viewed", "token.secret_view_refused"].includes(e.action)).map((e) => `${e.action}:${e.token?.id}:${e.at}`);
    const read = async (person) => (await w.as(person, "GET", "/api/v1/me/api-tokens/activity")).body.items;
    const before = { admin: others(await read(people.keyAdmin)), owner: others(await read(people.owner)) };
    assert.ok(before.owner.some((line) => line.startsWith(`token.created:${token.id}:`)));
    // 300 refusals, all newer than every other entry (as an administrator's script asking every ten minutes for weeks would
    // leave): read with the other entries, the newest 200 would have been refusals only.
    const start = Date.now() + 90 * 86400000;
    await app.db.collection(COLLECTIONS.apiTokenAudit).insertMany(Array.from({ length: 300 }, (unused, i) => ({ action: "token.secret_view_refused", tokenId, ownerUserId: ownerId, actorUserId: adminId, actorName: "Kay Keyadmin", workspaceId: new ObjectId(f.ws.id), reason: "owner_only", at: new Date(start + i * 600000) })));
    for (const [who, person] of [["admin", people.keyAdmin], ["owner", people.owner]]) {
      const items = await read(person);
      const shown = items.filter((e) => e.action === "token.secret_view_refused");
      assert.equal(shown.length, 50, `${person.name}: the newest 50 refusals`);
      assert.equal(shown[0].at, new Date(start + 299 * 600000).toISOString(), `${person.name}: the newest one first`);
      assert.ok(shown.every((e) => e.count === undefined), "each refusal is its own row");
      assert.deepEqual(others(items), before[who], `${person.name}: every other entry is exactly as before the refusals`);
      assert.ok(items.every((e, i) => i === 0 || items[i - 1].at >= e.at), `${person.name}: newest first`);
      assertNoSecret(JSON.stringify(items), secret, "API Activity");
    }
    assert.equal((await w.audits(token.id)).filter((e) => e.action === "token.secret_view_refused").length, 300, "nothing was removed from the audit");
  });

  test("listing your own keys deletes the copies left on your own revoked keys: only yours, only revoked ones, and never at the list's expense", async () => {
    const repo = app.dataLayer.repos.apiTokens;
    // As 8206ee8 revokes during a rollback: revokedAt is set and nothing else changes, so the copy stays.
    const revokedByOldCode = async (person, name) => {
      const made = await w.issue(person, f, name);
      await w.tokens().updateOne({ _id: new ObjectId(made.token.id) }, { $set: { revokedAt: new Date() } });
      assert.ok((await w.stored(made.token.id))[SEALED_FIELD], "the copy is still there");
      return made;
    };
    const has = async (made) => SEALED_FIELD in await w.stored(made.token.id);
    const mine = [await revokedByOldCode(people.owner, "Mine, revoked by the old release"), await revokedByOldCode(people.owner, "Mine too")];
    const theirs = await revokedByOldCode(people.other, "A neighbour's, revoked by the old release");
    const admins = await revokedByOldCode(people.keyAdmin, "The administrator's own");
    const live = await w.issue(people.owner, f, "Live beside them"), expired = await w.issue(people.owner, f, "Expired beside them");
    await w.tokens().updateOne({ _id: new ObjectId(expired.token.id) }, { $set: { expiresAt: new Date(Date.now() - 60000) } });
    const untouched = await Promise.all([live, expired].map((made) => w.stored(made.token.id)));

    // An API administrator lists EVERYONE's keys: only the administrator's own revoked key is cleaned.
    const everyone = await w.as(people.keyAdmin, "GET", "/api/v1/me/api-tokens");
    assert.equal(everyone.status, 200);
    assert.ok([...mine, theirs, admins].every((made) => everyone.body.items.some((t) => t.id === made.token.id && t.status === "revoked")), "the administrator lists them all");
    assert.equal(await has(admins), false, "the administrator's own copy is gone");
    assert.deepEqual([await has(mine[0]), await has(mine[1]), await has(theirs)], [true, true, true], "nobody else's is touched by an administrator's list");

    // The cleanup failing never fails the list, and logs no value.
    repo.dropSealedOfRevokedOwnedBy = async () => { throw new Error("database unavailable"); };
    let failed;
    try { failed = await w.as(people.owner, "GET", "/api/v1/me/api-tokens"); } finally { delete repo.dropSealedOfRevokedOwnedBy; }
    assert.equal(typeof repo.dropSealedOfRevokedOwnedBy, "function", "the real one is back");
    assert.equal(failed.status, 200, "the list is answered all the same");
    assert.ok(mine.every((made) => failed.body.items.some((t) => t.id === made.token.id && t.status === "revoked")));
    assert.deepEqual([await has(mine[0]), await has(mine[1])], [true, true], "nothing was deleted by the failed attempt");
    assert.ok(app.logger.errors.some((line) => /couldn't delete the stored copies of a person's revoked keys/.test(line)), "the failure is logged");
    for (const made of [...mine, theirs, live, expired]) assertNoSecret(app.logger.errors.join(" "), made.secret, "the log");

    // The owner lists their own keys (what opening Developer → API Keys does): the copies on their revoked keys are gone.
    const beforeList = await w.stored(mine[0].token.id);
    const own = await w.as(people.owner, "GET", "/api/v1/me/api-tokens");
    assert.equal(own.status, 200);
    assert.ok(!own.text.includes(SEALED_FIELD));
    for (const made of [...mine, live, expired]) assertNoSecret(own.text, made.secret, "the list");
    assert.deepEqual([await has(mine[0]), await has(mine[1])], [false, false], "both of the owner's revoked keys lost their copy");
    const afterList = await w.stored(mine[0].token.id);
    for (const field of ["digest", "publicId", "revokedAt", "expiresAt", "ownerUserId", "scopes", "boardIds", "name"]) quietEqual(afterList[field], beforeList[field], `${field} is untouched`);
    assert.equal(await has(theirs), true, "another person's revoked key is not this person's to clean");
    quietEqual(await Promise.all([live, expired].map((made) => w.stored(made.token.id))), untouched,"live and expired keys are exactly as they were");
    quietEqual((await w.view(people.owner,live.token.id)).body, { available: true, secret: live.secret });
    quietEqual((await w.view(people.owner,expired.token.id)).body, { available: true, secret: expired.secret }, "an expired key is not a revoked one");
    assert.deepEqual((await w.audits(mine[0].token.id)).map((e) => e.action), ["token.created"], "the cleanup writes no audit entry and changes no history");
    for (const made of mine) { unavailable(await w.view(people.owner, made.token.id), "revoked", "a cleaned key"); assert.equal((await w.call(made.secret, "/me")).status, 401); }

    // The repository statement itself: one owner, revoked documents only.
    const again = await revokedByOldCode(people.other, "A neighbour's second");
    assert.equal(await repo.dropSealedOfRevokedOwnedBy(null), 0);
    assert.equal(await repo.dropSealedOfRevokedOwnedBy(new ObjectId()), 0, "an unknown owner matches nothing");
    const neighbourId = new ObjectId(await w.userId(people.other));
    const carrying = (await w.tokens().find({ ownerUserId: neighbourId }).toArray()).filter((d) => d.revokedAt && SEALED_FIELD in d).length;
    assert.ok(carrying >= 2, "the neighbour's two (at least)");
    assert.equal(await repo.dropSealedOfRevokedOwnedBy(neighbourId), carrying, "every one of the neighbour's revoked keys that carried a copy");
    assert.deepEqual([await has(theirs), await has(again)], [false, false]);
    assert.equal(await repo.dropSealedOfRevokedOwnedBy(new ObjectId(await w.userId(people.owner))), 0, "nothing left of the owner's, and no live key counted");
    assert.equal(await has(live), true);
  });
});

describe("JARC_API_TOKEN_REVEAL_KEY_PREVIOUS through the app's own start-up (createApp → configure)", () => {
  test("old copies stay viewable while it is set; new copies use the current key; without it they are unreadable and keys keep working", async () => {
    const OLD_REVEAL = crypto.randomBytes(32), NEW_REVEAL = crypto.randomBytes(32), fake = new FakeMongoClient();
    let older, newer;
    const first = await startEntraApp({ issuer, fake, apiTokens: tokenOptions({ revealKey: OLD_REVEAL }) });
    try {
      const s = world(first);
      for (const p of [people.sysadmin, people.owner]) await s.browserOf(p);
      older = await s.issue(people.owner, await s.workspace("Reveal key replaced", [people.owner]), "Sealed with the old reveal key");
      quietEqual((await s.stored(older.token.id))[SEALED_FIELD].keyId, sealKeyIdOf(OLD_REVEAL));
    } finally { await first.close(); }
    const replaced = await startEntraApp({ issuer, fake, apiTokens: tokenOptions({ revealKey: NEW_REVEAL, previousRevealKey: OLD_REVEAL }) });
    try {
      const s = world(replaced);
      assert.equal((await s.as(people.owner, "GET", "/api/v1/me/api-tokens")).body.keysViewable, true);
      quietEqual((await s.view(people.owner,older.token.id)).body, { available: true, secret: older.secret }, "opened with the previous reveal key");
      quietEqual((await s.stored(older.token.id))[SEALED_FIELD].keyId, sealKeyIdOf(OLD_REVEAL), "and not re-encrypted");
      const { ws, board } = await s.workspace("After the replacement", [people.owner]);
      newer = await s.issue(people.owner, { ws, board }, "Sealed with the new reveal key");
      quietEqual((await s.stored(newer.token.id))[SEALED_FIELD].keyId, sealKeyIdOf(NEW_REVEAL));
      quietEqual((await s.view(people.owner,newer.token.id)).body, { available: true, secret: newer.secret });
    } finally { await replaced.close(); }
    const withoutPrevious = await startEntraApp({ issuer, fake, apiTokens: tokenOptions({ revealKey: NEW_REVEAL }) });
    try {
      const s = world(withoutPrevious);
      const res = await s.view(people.owner, older.token.id);
      unavailable(res, "unreadable", "the previous reveal key removed");
      assertNoSecret(res.text, older.secret, "unreadable");
      quietEqual((await s.view(people.owner,newer.token.id)).body, { available: true, secret: newer.secret });
      for (const made of [older, newer]) assert.equal((await s.call(made.secret, "/me")).status, 200, "both keys keep authenticating");
      assert.ok((await s.stored(older.token.id))[SEALED_FIELD], "the unreadable copy is left in place");
      assertNoSecret(withoutPrevious.logger.errors.join(" "), older.secret, "the log");
    } finally { await withoutPrevious.close(); }
    const removed = await startEntraApp({ issuer, fake, apiTokens: tokenOptions() });
    try {
      const s = world(removed);
      assert.equal((await s.as(people.owner, "GET", "/api/v1/me/api-tokens")).body.keysViewable, undefined);
      for (const made of [older, newer]) {
        unavailable(await s.view(people.owner, made.token.id), "not_configured", "the setting removed");
        assert.equal((await s.call(made.secret, "/me")).status, 200);
        assert.ok((await s.stored(made.token.id))[SEALED_FIELD], "stored copies stay as they are");
      }
    } finally { await removed.close(); }
  });
});

describe("Without the setting: exactly as before", () => {
  test("nothing is stored, nothing is shown, and create, list and use are unchanged", async () => {
    const plain = await startEntraApp({ issuer, apiTokens: tokenOptions() });
    try {
      const s = world(plain);
      for (const p of [people.sysadmin, people.owner]) await s.browserOf(p);
      assert.equal(s.service().keysViewable, false);
      const g = await s.workspace("Plain", [people.owner]);
      const created = await s.as(people.owner, "POST", "/api/v1/me/api-tokens", { name: "As before", workspaceId: g.ws.id, boardIds: [g.board.id], scopes: ["read"], expiresAt: inDays(30) });
      assert.equal(created.status, 201);
      assert.deepEqual(Object.keys(created.body), ["token", "secret"]);
      const doc = await s.stored(created.body.token.id);
      assert.ok(!(SEALED_FIELD in doc));
      // Exactly the fields a key has with the setting on, less the sealed copy: the copy is the only difference in storage.
      const withCopy = await w.stored((await w.issue(people.owner, f, "For comparison")).token.id);
      assert.deepEqual(Object.keys(doc).sort(), Object.keys(withCopy).filter((k) => k !== SEALED_FIELD).sort(), "the stored document has the fields it always had");
      assert.equal(Object.keys(withCopy).length, Object.keys(doc).length + 1);
      assertNoSecret(JSON.stringify(doc), created.body.secret, "the stored document");
      const list = await s.as(people.owner, "GET", "/api/v1/me/api-tokens");
      assert.deepEqual(Object.keys(list.body), ["items", "isKeyAdmin", "canCreateKeys"]);
      unavailable(await s.view(people.owner, created.body.token.id), "not_configured", "no setting");
      assert.equal((await s.views(created.body.token.id)).length, 0);
      assert.equal((await s.call(created.body.secret, "/me")).status, 200);
      const revoked = await s.as(people.owner, "POST", `/api/v1/me/api-tokens/${created.body.token.id}/revoke`, {});
      assert.deepEqual([revoked.status, revoked.body.token.status], [200, "revoked"]);
      unavailable(await s.view(people.owner, created.body.token.id), "revoked", "revoked, no setting");
    } finally { await plain.close(); }
  });

  test("configuration: optional; malformed, or equal to another key, stops startup; never in JSON", () => {
    const off = loadConfig({});
    assert.equal(off.apiTokens.revealKey, null);
    assert.equal(off.apiTokens.previousRevealKey, null);
    const on = loadConfig({ JARC_API_TOKEN_KEY: b64(KEY), JARC_API_TOKEN_REVEAL_KEY: b64(REVEAL), JARC_API_TOKEN_REVEAL_KEY_PREVIOUS: b64(OTHER_REVEAL) });
    assert.ok(on.apiTokens.revealKey.equals(REVEAL) && on.apiTokens.previousRevealKey.equals(OTHER_REVEAL));
    assert.ok(!Object.keys(on.apiTokens).includes("revealKey") && !Object.keys(on.apiTokens).includes("previousRevealKey"));
    assert.ok(!JSON.stringify(on).includes(b64(REVEAL)) && !JSON.stringify(on).includes(b64(OTHER_REVEAL)));
    assert.equal(loadConfig({ JARC_API_TOKEN_KEY: b64(KEY), JARC_API_TOKEN_REVEAL_KEY: "" }).apiTokens.revealKey, null, "empty = unset");
    const refused = [
      [{ JARC_API_TOKEN_KEY: b64(KEY), JARC_API_TOKEN_REVEAL_KEY: "not-a-key" }, /JARC_API_TOKEN_REVEAL_KEY must be 32 random bytes/],
      [{ JARC_API_TOKEN_KEY: b64(KEY), JARC_API_TOKEN_REVEAL_KEY: b64(crypto.randomBytes(16)) }, /JARC_API_TOKEN_REVEAL_KEY must be 32 random bytes/],
      [{ JARC_API_TOKEN_KEY: b64(KEY), JARC_API_TOKEN_REVEAL_KEY: b64(KEY) }, /can't be the same as JARC_API_TOKEN_KEY/],
      [{ JARC_API_TOKEN_KEY: b64(KEY), JARC_API_TOKEN_KEY_PREVIOUS: b64(REVEAL), JARC_API_TOKEN_REVEAL_KEY: b64(REVEAL) }, /can't be the same as JARC_API_TOKEN_KEY_PREVIOUS/],
      [{ JARC_API_TOKEN_KEY: b64(KEY), JARC_API_TOKEN_REVEAL_KEY: b64(REVEAL), EMPLOYEE_ID_KEY: b64(REVEAL) }, /can't be the same as EMPLOYEE_ID_KEY/],
      // The other keys this server holds for encrypting something: the Google Drive token key, its previous one, and monday.com's.
      [{ JARC_API_TOKEN_KEY: b64(KEY), JARC_API_TOKEN_REVEAL_KEY: b64(REVEAL), GOOGLE_DRIVE_TOKEN_KEY: b64(REVEAL) }, /JARC_API_TOKEN_REVEAL_KEY must be a key of its own: it can't be the same as GOOGLE_DRIVE_TOKEN_KEY\./],
      [{ JARC_API_TOKEN_KEY: b64(KEY), JARC_API_TOKEN_REVEAL_KEY: b64(REVEAL), GOOGLE_DRIVE_TOKEN_KEY: b64(OTHER_REVEAL), GOOGLE_DRIVE_TOKEN_KEY_PREVIOUS: b64(REVEAL) }, /JARC_API_TOKEN_REVEAL_KEY must be a key of its own: it can't be the same as GOOGLE_DRIVE_TOKEN_KEY_PREVIOUS\./],
      [{ JARC_API_TOKEN_KEY: b64(KEY), JARC_API_TOKEN_REVEAL_KEY: b64(REVEAL), MONDAY_TOKEN_KEY: b64(REVEAL) }, /JARC_API_TOKEN_REVEAL_KEY must be a key of its own: it can't be the same as MONDAY_TOKEN_KEY\./],
      [{ JARC_API_TOKEN_REVEAL_KEY: b64(REVEAL) }, /JARC_API_TOKEN_REVEAL_KEY needs JARC_API_TOKEN_KEY/],
      [{ JARC_API_TOKEN_KEY: b64(KEY), JARC_API_TOKEN_REVEAL_KEY_PREVIOUS: b64(REVEAL) }, /JARC_API_TOKEN_REVEAL_KEY_PREVIOUS needs JARC_API_TOKEN_REVEAL_KEY/],
      [{ JARC_API_TOKEN_KEY: b64(KEY), JARC_API_TOKEN_REVEAL_KEY: b64(REVEAL), JARC_API_TOKEN_REVEAL_KEY_PREVIOUS: b64(REVEAL) }, /must differ from JARC_API_TOKEN_REVEAL_KEY/],
      [{ JARC_API_TOKEN_KEY: b64(KEY), JARC_API_TOKEN_REVEAL_KEY: b64(REVEAL), JARC_API_TOKEN_REVEAL_KEY_PREVIOUS: b64(KEY) }, /JARC_API_TOKEN_REVEAL_KEY_PREVIOUS must be a key of its own/]
    ];
    for (const [env, message] of refused) {
      assert.throws(() => loadConfig(env), (error) => error instanceof ConfigError && message.test(error.message) && !error.message.includes(b64(KEY)) && !error.message.includes(b64(REVEAL)), String(message));
    }
    // ...and the same settings with keys of their own start.
    const distinct = loadConfig({ JARC_API_TOKEN_KEY: b64(KEY), JARC_API_TOKEN_REVEAL_KEY: b64(REVEAL), GOOGLE_DRIVE_TOKEN_KEY: b64(OTHER_REVEAL), GOOGLE_DRIVE_TOKEN_KEY_PREVIOUS: b64(crypto.randomBytes(32)), MONDAY_TOKEN_KEY: b64(crypto.randomBytes(32)) });
    assert.ok(distinct.apiTokens.revealKey.equals(REVEAL));
    // The service refuses the same mistakes, whatever configured it.
    const access = w.service().access;
    assert.ok(access instanceof Access);
    const configure = (extra) => new ApiTokenService({ repos: app.dataLayer.repos, connection: app.connection, logger: app.logger }).configure({ key: KEY, access, tenantId: app.entra.tenantId, ...extra });
    assert.throws(() => configure({ revealKey: KEY }), /reveal key/);
    assert.throws(() => configure({ previousKey: OTHER_REVEAL, revealKey: OTHER_REVEAL }), /reveal key/);
    assert.throws(() => configure({ revealKey: Buffer.alloc(8) }), /reveal key/);
    assert.throws(() => configure({ previousRevealKey: OTHER_REVEAL }), /previous reveal key/);
    assert.throws(() => configure({ revealKey: REVEAL, previousRevealKey: REVEAL }), /previous reveal key/);
    assert.throws(() => configure({ revealKey: REVEAL, previousRevealKey: KEY }), /previous reveal key/);
    const ok = configure({ revealKey: REVEAL, previousRevealKey: OTHER_REVEAL });
    assert.equal(ok.keysViewable, true);
    assert.ok(!Object.keys(ok).includes("revealKey") && !Object.keys(ok).includes("previousRevealKey"));
  });
});

describe("Rotating the digest key (JARC_API_TOKEN_KEY_PREVIOUS) leaves the copy alone", () => {
  test("verification and re-hashing are unaffected, and the copy still opens before and after a re-hash", async () => {
    const OLD = crypto.randomBytes(32), NEW = crypto.randomBytes(32), fake = new FakeMongoClient();
    const oldApp = await startEntraApp({ issuer, fake, apiTokens: tokenOptions({ key: OLD, revealKey: REVEAL }) });
    let secret, id;
    try {
      const s = world(oldApp);
      for (const p of [people.sysadmin, people.owner]) await s.browserOf(p);
      ({ secret, token: { id } } = await s.issue(people.owner, await s.workspace("Digest rotation", [people.owner])));
      quietEqual((await s.stored(id)).digest, digestOf(OLD, secret));
    } finally { await oldApp.close(); }
    const rotated = await startEntraApp({ issuer, fake, apiTokens: tokenOptions({ key: NEW, previousKey: OLD, revealKey: REVEAL, rehashSettleMs: 0 }) });
    try {
      const s = world(rotated);
      const sealedBefore = (await s.stored(id))[SEALED_FIELD];
      quietEqual((await s.view(people.owner,id)).body, { available: true, secret }, "before the re-hash: checked against the previous digest key");
      assert.equal((await s.call(secret, "/me")).status, 200);
      const doc = await s.stored(id);
      quietEqual(doc.digest, digestOf(NEW, secret), "re-hashed under the current key, as before");
      quietEqual(doc[SEALED_FIELD], sealedBefore,"the copy is untouched by a re-hash");
      assert.ok((await s.audits(id)).some((e) => e.action === "token.rehashed"));
      quietEqual((await s.view(people.owner,id)).body, { available: true, secret }, "after the re-hash");
      quietEqual(publicIdOf(secret), doc.publicId, "the public ID is the key's own");
    } finally { await rotated.close(); }
  });
});

// ---- Fabric keys: the same documents and the same view, through the Fabric routes. Composed as tests/fabric-api-tokens.test.js does.
describe("Fabric API keys", () => {
  const SALES = "fabric.sales.read";
  let fab, lists, as, fabricPeople;
  const browsers = new Map();
  before(async () => {
    const started = await startEntraApp({ issuer, apiTokens: tokenOptions({ revealKey: REVEAL }) });
    const tokens = started.dataLayer.services.apiTokens;
    lists = { readers: new Set(), admins: new Set(), oversight: new Set() };
    const ok = (identity, ...sets) => Boolean(identity?.kind === "entra" && identity.tenantId === started.entra.tenantId && typeof identity.entraObjectId === "string" && sets.every((set) => set.has(identity.entraObjectId.toLowerCase())));
    const permissions = { isApiAdmin: (id) => ok(id, lists.readers, lists.admins), isApiOversight: (id) => ok(id, lists.readers, lists.admins, lists.oversight), isReader: (id) => ok(id, lists.readers), isSensitiveReader: () => false };
    const identify = sessionAuthentication({ sessions: started.dataLayer.repos.sessions, users: started.dataLayer.repos.users, entra: started.entra, accountMode: "off" });
    const data = express.Router();
    data.get("/status", (req, res) => (req.fabricAccess ? res.status(200).json({ available: true }) : res.status(401).json({ error: { code: "UNAUTHENTICATED" } })));
    const outer = express();
    outer.use("/api/v1/fabric/api-tokens", express.json(), identify, fabricApiTokenRoutes({ tokens, fabricPermissions: permissions, limiter: () => true, viewLimiter: () => true }));
    outer.use("/api/v1/external/fabric", externalFabricRoutes({ tokens, fabricPermissions: permissions, fabricDataRouter: data, rate: { perWindow: 1000, windowMs: 60 * 1000 } }));
    outer.use(started.app);
    outer.use(errorHandler(started.logger));
    const server = await new Promise((resolve) => { const s = outer.listen(0, "127.0.0.1", () => resolve(s)); });
    const url = `http://127.0.0.1:${server.address().port}`;
    fab = { ...started, url, close: async () => { await new Promise((resolve) => server.close(resolve)); await started.close(); } };
    as = async (person, method, path, body) => {
      if (!browsers.has(person.name)) { const c = new SessionClient(url, started.entra.appOrigin); assert.equal((await c.signIn(person)).status, 201); browsers.set(person.name, c); }
      return browsers.get(person.name).request(method, path, body);
    };
    fabricPeople = { owner: issuer.person("Fay Fabric"), oversight: issuer.person("Ove Oversight"), plain: issuer.person("Nico Plain"), reader: issuer.person("Rhea Reader"), blocked: issuer.person("Bo Blocked") };
    for (const p of Object.values(fabricPeople)) { await as(p, "GET", "/api/v1/me"); lists.readers.add(p.oid.toLowerCase()); }
    for (const p of [fabricPeople.owner, fabricPeople.oversight, fabricPeople.plain, fabricPeople.blocked]) lists.admins.add(p.oid.toLowerCase());
    lists.oversight.add(fabricPeople.oversight.oid.toLowerCase());
  });
  after(async () => { await fab?.close(); });
  const FABRIC = "/api/v1/fabric/api-tokens";
  const create = async (person, name = "Synthetic Fabric key") => { const res = await as(person, "POST", FABRIC, { name, scopes: [SALES], expiresAt: inDays(30) }); assert.equal(res.status, 201); return res.body; };
  const stored = (id) => fab.db.collection(COLLECTIONS.apiTokens).findOne({ _id: new ObjectId(id) });
  const views = async (id) => (await fab.db.collection(COLLECTIONS.apiTokenAudit).find({ tokenId: new ObjectId(id) }).toArray()).filter((e) => e.action === "token.secret_viewed");
  const use = async (secret) => (await fetch(`${fab.url}/api/v1/external/fabric/status`, { headers: { Authorization: `Bearer ${secret}` } })).status;

  test("stored encrypted, shown to its owner every time, audited as a Fabric entry", async () => {
    const { secret, token } = await create(fabricPeople.owner);
    const doc = await stored(token.id);
    assert.equal(doc.product, "fabric");
    quietEqual(doc.digest, digestOf(KEY, secret), "the Fabric key's digest is stored as before");
    quietEqual(doc[SEALED_FIELD].keyId, sealKeyIdOf(REVEAL));
    assertNoSecret(JSON.stringify(doc), secret, "the stored Fabric document");
    const list = await as(fabricPeople.owner, "GET", FABRIC);
    assert.equal(list.body.keysViewable, true);
    assertNoSecret(list.text, secret, "the Fabric list");
    assert.ok(!list.text.includes(SEALED_FIELD) && !list.text.includes(doc[SEALED_FIELD].data));
    for (let i = 0; i < 2; i += 1) {
      const res = await as(fabricPeople.owner, "POST", `${FABRIC}/${token.id}/secret`, {});
      quietEqual([res.status, res.body], [200, { available: true, secret }], "200 with the exact key, and nothing else");
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.headers.get("etag"), null);
    }
    const entries = await views(token.id);
    assert.equal(entries.length, 2);
    assert.ok(entries.every((e) => e.product === "fabric"));
    assertNoSecret(JSON.stringify(entries), secret, "the Fabric audit");
    const activity = await as(fabricPeople.owner, "GET", `${FABRIC}/activity`);
    assert.ok(activity.body.items.some((e) => e.action === "token.secret_viewed" && e.token?.id === token.id));
    assertNoSecret(activity.text, secret, "Fabric activity");
    assert.equal(await use(secret), 200);
  });

  test("oversight lists and revokes but can't view (403); another administrator: 404; a non-administrator: 403; board routes: 404", async () => {
    const { secret, token } = await create(fabricPeople.owner, "Overseen");
    const overseen = await as(fabricPeople.oversight, "POST", `${FABRIC}/${token.id}/secret`, {});
    assert.deepEqual([overseen.status, code(overseen)], [403, "API_KEY_OWNER_ONLY"]);
    const plain = await as(fabricPeople.plain, "POST", `${FABRIC}/${token.id}/secret`, {});
    assert.deepEqual([plain.status, code(plain)], [404, "NOT_FOUND"]);
    const reader = await as(fabricPeople.reader, "POST", `${FABRIC}/${token.id}/secret`, {});
    assert.deepEqual([reader.status, code(reader)], [403, "FABRIC_API_ADMIN_REQUIRED"]);
    const onBoardRoute = await as(fabricPeople.owner, "POST", SECRET_URL(token.id), {});
    assert.equal(onBoardRoute.status, 404, "a Fabric key's ID doesn't exist on the board routes");
    for (const res of [overseen, plain, reader, onBoardRoute]) assertNoSecret(res.text, secret, "a refused Fabric view");
    assert.equal((await views(token.id)).length, 0);
    assert.ok((await as(fabricPeople.oversight, "GET", FABRIC)).body.tokens.some((t) => t.id === token.id), "oversight still lists it");
    // An overseer's own key is theirs to view.
    const own = await create(fabricPeople.oversight, "Overseer's own");
    quietEqual((await as(fabricPeople.oversight, "POST", `${FABRIC}/${own.token.id}/secret`, {})).body, { available: true, secret: own.secret });
    // Revoked through oversight: the copy goes with it.
    assert.equal((await as(fabricPeople.oversight, "POST", `${FABRIC}/${token.id}/revoke`, {})).status, 200);
    assert.ok(!(SEALED_FIELD in await stored(token.id)));
    unavailable(await as(fabricPeople.owner, "POST", `${FABRIC}/${token.id}/secret`, {}), "revoked", "the owner, after the revoke");
    assert.equal(await use(secret), 401);
  });

  test("a Fabric key created before encrypted copies can't be shown and keeps working; a moved copy is unreadable", async () => {
    const { secret, token } = await create(fabricPeople.owner, "Older Fabric key");
    const other = await create(fabricPeople.owner, "Another");
    const collection = fab.db.collection(COLLECTIONS.apiTokens), sealed = (await stored(token.id))[SEALED_FIELD];
    await collection.updateOne({ _id: new ObjectId(token.id) }, { $set: { [SEALED_FIELD]: (await stored(other.token.id))[SEALED_FIELD] } });
    const moved = await as(fabricPeople.owner, "POST", `${FABRIC}/${token.id}/secret`, {});
    unavailable(moved, "unreadable", "another key's copy");
    assertNoSecret(moved.text, other.secret, "never the other key");
    await collection.updateOne({ _id: new ObjectId(token.id) }, { $unset: { [SEALED_FIELD]: "" } });
    unavailable(await as(fabricPeople.owner, "POST", `${FABRIC}/${token.id}/secret`, {}), "created_before_storage", "digest only");
    assert.equal(await use(secret), 200);
    await collection.updateOne({ _id: new ObjectId(token.id) }, { $set: { [SEALED_FIELD]: sealed } });
    quietEqual((await as(fabricPeople.owner, "POST", `${FABRIC}/${token.id}/secret`, {})).body, { available: true, secret });
    // A board key's ID doesn't exist on the Fabric routes: the same person's document without the Fabric product.
    const { product, ...asBoardKey } = await stored(other.token.id);
    assert.equal(product, "fabric");
    const boardKey = { ...asBoardKey, _id: new ObjectId(), publicId: generateToken(KEY).publicId };
    await collection.insertOne(boardKey);
    assert.equal((await as(fabricPeople.owner, "POST", `${FABRIC}/${boardKey._id.toHexString()}/secret`, {})).status, 404);
  });

  const fview = (person, id, options) => (options ? browsers.get(person.name).request("POST", `${FABRIC}/${id}/secret`, {}, options) : as(person, "POST", `${FABRIC}/${id}/secret`, {}));
  const userIdOf = async (person) => (await as(person, "GET", "/api/v1/me")).body.user.id;

  test("owning a Fabric key is not enough: the owner must still be an eligible JARC owner, and the request a real POST from JARC", async () => {
    const { secret, token } = await create(fabricPeople.owner, "Eligibility");
    // What a blocked account, another tenant or an inactive person gives the service: no eligible owner.
    const tokens = fab.dataLayer.services.apiTokens;
    tokens.eligibleOwner = async () => null;
    let res;
    try { res = await fview(fabricPeople.owner, token.id); } finally { delete tokens.eligibleOwner; }
    assert.deepEqual([res.status, code(res)], [403, "FORBIDDEN"]);
    assertNoSecret(res.text, secret, "an ineligible owner");
    assert.equal((await views(token.id)).length, 0);
    // The stored person disabled: refused, and their key shows nothing.
    const theirs = await create(fabricPeople.blocked, "Blocked owner's key");
    const users = fab.db.collection("users"), id = new ObjectId(await userIdOf(fabricPeople.blocked));
    await users.updateOne({ _id: id }, { $set: { status: "disabled" } });
    try {
      const refused = await fview(fabricPeople.blocked, theirs.token.id);
      assert.notEqual(refused.status, 200);
      assertNoSecret(refused.text, theirs.secret, "a disabled owner");
    } finally { await users.updateOne({ _id: id }, { $set: { status: "active" } }); }
    assert.equal((await views(theirs.token.id)).length, 0);
    // Without the CSRF token, and as GET or HEAD: nothing, and no audit entry.
    const noCsrf = await fview(fabricPeople.owner, token.id, { csrf: "" });
    assert.deepEqual([noCsrf.status, code(noCsrf)], [403, "CSRF_INVALID"]);
    const got = await as(fabricPeople.owner, "GET", `${FABRIC}/${token.id}/secret`);
    assert.equal(got.status, 404);
    for (const answer of [noCsrf, got]) assertNoSecret(answer.text, secret, "not a real POST");
    const client = browsers.get(fabricPeople.owner.name);
    const head = await fetch(`${fab.url}${FABRIC}/${token.id}/secret`, { method: "HEAD", headers: { Cookie: [...client.cookies].map(([name, value]) => `${name}=${value}`).join("; ") } });
    assert.notEqual(head.status, 200);
    assert.equal((await views(token.id)).length, 0);
    quietEqual((await fview(fabricPeople.owner,token.id)).body, { available: true, secret });
  });

  test("Fabric: oversight's refused view is audited once; the copy is bound to its owner; a revoked key that still carries a copy loses it", async () => {
    const audits = async (id, action) => (await fab.db.collection(COLLECTIONS.apiTokenAudit).find({ tokenId: new ObjectId(id) }).toArray()).filter((e) => e.action === action);
    const collection = fab.db.collection(COLLECTIONS.apiTokens);
    const { secret, token } = await create(fabricPeople.owner, "Fabric review fixes");
    const oversightId = await userIdOf(fabricPeople.oversight);
    for (let i = 0; i < 2; i += 1) assert.deepEqual([(await fview(fabricPeople.oversight, token.id)).status], [403]);
    assert.deepEqual([(await fview(fabricPeople.plain, token.id)).status], [404]);
    let refused = [];
    for (let i = 0; i < 40 && refused.length < 1; i += 1) { refused = await audits(token.id, "token.secret_view_refused"); if (!refused.length) await new Promise((resolve) => setTimeout(resolve, 25)); }
    assert.equal(refused.length, 1);
    assert.deepEqual([String(refused[0].actorUserId), refused[0].product, refused[0].reason], [oversightId, "fabric", "owner_only"]);
    assertNoSecret(JSON.stringify(refused), secret, "the refusal");
    // The owner field changed to the overseer: they are now "the owner" for every check, and still get nothing.
    const original = await stored(token.id);
    await collection.updateOne({ _id: original._id }, { $set: { ownerUserId: new ObjectId(oversightId) } });
    try {
      const res = await fview(fabricPeople.oversight, token.id);
      unavailable(res, "unreadable", "the person now named as owner");
      assertNoSecret(res.text, secret, "the person now named as owner");
    } finally { await collection.updateOne({ _id: original._id }, { $set: { ownerUserId: original.ownerUserId } }); }
    assert.equal(await use(secret), 200, "the key keeps working");
    quietEqual((await fview(fabricPeople.owner,token.id)).body, { available: true, secret });
    // Revoked by a build that didn't know the field: its owner's view answers "revoked" and deletes the copy.
    await collection.updateOne({ _id: original._id }, { $set: { revokedAt: new Date() } });
    assert.ok((await stored(token.id))[SEALED_FIELD]);
    const res = await fview(fabricPeople.owner, token.id);
    unavailable(res, "revoked", "revoked, with a copy left");
    assert.ok(!(SEALED_FIELD in await stored(token.id)));
    // ...and so does revoking it again (here through oversight).
    const second = await create(fabricPeople.owner, "Revoked twice");
    await collection.updateOne({ _id: new ObjectId(second.token.id) }, { $set: { revokedAt: new Date() } });
    assert.equal((await as(fabricPeople.oversight, "POST", `${FABRIC}/${second.token.id}/revoke`, {})).status, 200);
    assert.ok(!(SEALED_FIELD in await stored(second.token.id)));
    assert.equal(await use(second.secret), 401);
  });

  test("Fabric: the owner's own list deletes the copy left on their revoked key; an overseer's list of everyone's keys doesn't", async () => {
    const collection = fab.db.collection(COLLECTIONS.apiTokens);
    const made = await create(fabricPeople.owner, "Revoked during a rollback"), live = await create(fabricPeople.owner, "Live beside it");
    await collection.updateOne({ _id: new ObjectId(made.token.id) }, { $set: { revokedAt: new Date() } });
    assert.ok((await stored(made.token.id))[SEALED_FIELD], "revoked by a build that didn't know the field: the copy is still there");
    const everyone = await as(fabricPeople.oversight, "GET", FABRIC);
    assert.equal(everyone.status, 200);
    assert.ok(everyone.body.tokens.some((t) => t.id === made.token.id && t.mine === false), "the overseer lists it");
    assert.ok((await stored(made.token.id))[SEALED_FIELD], "another person's list is not the owner's");
    const own = await as(fabricPeople.owner, "GET", FABRIC);
    assert.equal(own.status, 200);
    assert.ok(own.body.tokens.some((t) => t.id === made.token.id && t.mine === true));
    assert.ok(!own.text.includes(SEALED_FIELD));
    for (const key of [made, live]) assertNoSecret(own.text, key.secret, "the Fabric list");
    assert.ok(!(SEALED_FIELD in await stored(made.token.id)), "deleted when its owner listed their keys");
    assert.ok((await stored(live.token.id))[SEALED_FIELD], "a live key keeps its copy");
    quietEqual((await fview(fabricPeople.owner,live.token.id)).body, { available: true, secret: live.secret });
    unavailable(await fview(fabricPeople.owner, made.token.id), "revoked", "the cleaned key");
  });
});
