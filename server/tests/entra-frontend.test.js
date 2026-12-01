// Stage 12C: the browser's Microsoft Entra sign-in (EntraAuth.js + StorageService + ResourceApiAdapter + BoardModel,
// unchanged) with a SIMULATED MSAL (tests/support/fake-msal.js) against the real API: nonce → ID token → server session
// cookie → CSRF-protected requests. The page "lives" at the configured redirect origin; a fetch wrapper forwards that
// origin to the local test server and keeps cookies like a browser. No Microsoft or Atlas connection is made.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");
const { MongoServerError } = require("mongodb");
const { startEntraApp, startMongoApp } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { memoryStorage } = require("./support/browser-model");

const ASSETS = path.resolve(__dirname, "..", "..", "site", "assets");
const FAKE_MSAL = fs.readFileSync(path.join(__dirname, "support", "fake-msal.js"), "utf8");
const ORIGIN = "https://jarc.example.invalid"; // the test configuration's redirect URI origin
const same = (actual, expected, message) => assert.deepEqual(JSON.parse(JSON.stringify(actual)), JSON.parse(JSON.stringify(expected)), message);
let app, issuer, people;
const consoleLines = [];

before(async () => {
  issuer = await createTokenIssuer();
  app = await startEntraApp({ issuer });
  people = new Map();
  for (const [key, options] of [["admin", { admin: true }], ["ana", {}], ["ben", {}]]) people.set(key, issuer.person(key, options));
});
after(async () => { await app.close(); });

// One browser (cookie jar + storage) that can load several pages (redirects, refresh).
function browser() { return { cookies: new Map(), session: memoryStorage(), local: memoryStorage() }; }
// framed: the page is shown inside another page's frame (OneJarc): window.top isn't the page's own window.
function page(b, url = "/?storage=resource", { framed = false } = {}) {
  const at = new URL(url, ORIGIN);
  const events = [], navigations = [], requests = [];
  const location = { origin: ORIGIN, pathname: at.pathname, search: at.search, hash: at.hash, assign(target) { navigations.push(String(target)); }, reload() { navigations.push("reload"); } };
  const history = { replaceState(_s, _t, target) { const next = new URL(target, ORIGIN); Object.assign(location, { pathname: next.pathname, search: next.search, hash: next.hash }); } };
  const fetchImpl = async (target, init = {}) => {
    const u = new URL(target, ORIGIN);
    const headers = { ...(init.headers || {}) };
    requests.push({ origin: u.origin, method: init.method || "GET", path: u.pathname, csrf: Boolean(headers["X-CSRF-Token"]), authorization: Boolean(headers.Authorization), bodyHasToken: /eyJ/.test(String(init.body || "")) });
    if (u.origin !== ORIGIN) return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    if (b.cookies.size) headers.Cookie = [...b.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    headers.Origin = ORIGIN;
    const res = await fetch(app.url + u.pathname + u.search, { ...init, headers });
    for (const line of res.headers.getSetCookie()) { const [pair] = line.split(";"); const i = pair.indexOf("="); const k = pair.slice(0, i), v = pair.slice(i + 1); if (/Max-Age=0/.test(line) || !v) b.cookies.delete(k); else b.cookies.set(k, v); }
    return res;
  };
  const window = { location, history, sessionStorage: b.session, localStorage: b.local, dispatchEvent: (e) => events.push(e.type), addEventListener() {}, fetch: fetchImpl };
  window.self = window;
  window.top = framed ? { framedBy: "OneJarc" } : window;
  const quiet = { log: (...a) => consoleLines.push(a.join(" ")), warn: (...a) => consoleLines.push(a.join(" ")), error: (...a) => consoleLines.push(a.join(" ")), info() {}, debug() {} };
  const context = vm.createContext({ window, console: quiet, URL, URLSearchParams, AbortController, setTimeout, clearTimeout, structuredClone, crypto: globalThis.crypto, document: {}, CustomEvent: class { constructor(type) { this.type = type; } } });
  vm.runInContext(FAKE_MSAL, context, { filename: "fake-msal.js" });
  for (const file of ["ResourceApiAdapter.js", "EntraAuth.js", "StorageService.js", "BoardModel.js"]) vm.runInContext(fs.readFileSync(path.join(ASSETS, file), "utf8"), context, { filename: file });
  window.__fakeMsal.idTokenSource = ({ person, nonce }) => people.get(person.key).idToken(nonce);
  const adapter = new window.ResourceApiAdapter({ baseUrl: `${ORIGIN}/api/v1`, fetch: fetchImpl, timeoutMs: 5000 });
  return { window, adapter, events, navigations, requests, location, msal: window.__fakeMsal, selectedMode: window.jarcStorage.adapter.mode, prepare: () => window.EntraAuth.prepare(adapter), model: () => new window.BoardModel(new window.StorageService(adapter)) };
}
const loginAs = (p, key) => { const x = people.get(key); p.msal.setNextLogin({ key, oid: x.oid, name: x.name, email: x.email, admin: x.admin }); };
async function signedIn(key, b = browser()) {
  const first = page(b);
  const out = await first.prepare();
  loginAs(first, key);
  await out.entra.signIn();
  const back = page(b, first.navigations[0]);
  return { b, first, back, result: await back.prepare() };
}
const protectedCalls = (p) => p.requests.filter((r) => !["/api/v1/auth/config", "/api/v1/auth/sign-in/start"].includes(r.path) && !(r.path === "/api/v1/auth/session" && r.method === "POST"));

describe("Sign-in", () => {
  test("no session: the sign-in state; only the public config and the session check are requested; MSAL isn't loaded", async () => {
    const p = page(browser());
    const out = await p.prepare();
    same([out.mode, out.state], ["entra", "signed-out"]);
    same(p.requests.map((r) => `${r.method} ${r.path}`), ["GET /api/v1/auth/config", "GET /api/v1/auth/session"]);
    assert.ok(!p.msal.calls().some((c) => c.call === "construct"));
  });

  test("Sign in with Microsoft: a server nonce, then a redirect asking only for openid, profile and email", async () => {
    const p = page(browser());
    const out = await p.prepare();
    loginAs(p, "ana");
    await out.entra.signIn();
    same(p.requests.slice(-1).map((r) => `${r.method} ${r.path}`), ["POST /api/v1/auth/sign-in/start"]);
    const login = p.msal.calls().find((c) => c.call === "loginRedirect");
    same([login.scopes, login.prompt, login.hasNonce], [["openid", "profile", "email"], "select_account", true]);
    const construct = p.msal.calls().find((c) => c.call === "construct");
    same([construct.clientId, construct.authority, construct.redirectUri, construct.cacheLocation, construct.navigateToLoginRequestUrl], [issuer.config.clientId, `https://login.microsoftonline.com/${issuer.config.tenantId}`, issuer.config.redirectUri, "sessionStorage", false]);
    assert.ok(!construct.keys.some((k) => /secret|password/i.test(k)));
    assert.ok(!JSON.stringify(p.msal.calls()).includes("access_as_user"));
    assert.equal(p.window.sessionStorage.getItem("jarc-auth-return"), "/?storage=resource");
    assert.ok(p.navigations[0].startsWith(issuer.config.redirectUri));
  });

  test("REDIRECT CALLBACK: back at the redirect URI → resource mode kept, ID token sent once, session cookie set, URL restored", async () => {
    const { b, back, result } = await signedIn("ana");
    assert.equal(back.selectedMode, "resource", "the landing page (no ?storage) still starts in resource mode");
    assert.equal(result.state, "signed-in");
    same([result.me.user.displayName, result.me.user.email], ["ana", people.get("ana").email]);
    assert.equal(`${back.location.pathname}${back.location.search}${back.location.hash}`, "/?storage=resource");
    assert.ok(b.cookies.has("__Host-jarc_session"));
    assert.equal(back.requests.filter((r) => r.bodyHasToken).length, 1, "the ID token travels exactly once");
    assert.ok(back.msal.calls().some((c) => c.call === "clearCache"), "MSAL's cache is cleared after sign-in");
    assert.ok(![...b.session.store.values(), ...b.local.store.values()].some((v) => /eyJ/.test(v)), "no token is kept in browser storage");
  });

  test("a page without a pending sign-in doesn't switch modes", () => {
    assert.equal(page(browser(), "/").selectedMode, "local");
    assert.equal(page(browser(), "/#code=x").selectedMode, "local");
    assert.equal(page(browser(), "/?storage=api").selectedMode, "api");
  });

  test("Microsoft returned an error: the error state (try again), no session", async () => {
    const b = browser();
    const first = page(b);
    const out = await first.prepare();
    loginAs(first, "ana");
    first.msal.setFailure("error");
    await out.entra.signIn();
    const back = page(b, first.navigations[0]);
    assert.equal((await back.prepare()).state, "error");
    assert.ok(!b.cookies.has("__Host-jarc_session"));
    back.msal.setFailure("none");
  });

  test("STARTUP ORDER: data loads only after the session exists; every protected request carries the cookie, none a token", async () => {
    const { back } = await signedIn("admin");
    const model = back.model();
    await model.init();
    assert.ok((await model.applyAfterSave(() => model.createWorkspace({ name: "Order workspace" }))).ok);
    const calls = protectedCalls(back);
    assert.ok(calls.length >= 2);
    assert.ok(back.requests.findIndex((r) => r.path === "/api/v1/auth/session" && r.method === "POST") < back.requests.findIndex((r) => r.path === "/api/v1/workspaces"));
    assert.ok(back.requests.every((r) => !r.authorization), "no Authorization header is ever sent");
    assert.ok(calls.filter((r) => r.method !== "GET").every((r) => r.csrf), "changes carry the CSRF token");
    assert.ok(calls.filter((r) => r.method === "GET").every((r) => !r.csrf), "reads don't");
  });

  test("REFRESH: the session cookie signs the user straight back in (no Microsoft, no MSAL)", async () => {
    const { b } = await signedIn("ana");
    const refreshed = page(b);
    const out = await refreshed.prepare();
    assert.equal(out.state, "signed-in");
    assert.equal(refreshed.navigations.length, 0);
    assert.ok(!refreshed.msal.calls().slice(-3).some((c) => ["construct", "loginRedirect"].includes(c.call)));
  });
});

describe("Opened from OneJarc (?sso=1)", () => {
  const where = (p) => `${p.location.pathname}${p.location.search}${p.location.hash}`;
  const lastLogin = (p) => p.msal.calls().filter((c) => c.call === "loginRedirect").at(-1);

  test("no session: sign-in starts by itself, without the account picker; the parameters leave the address bar", async () => {
    const p = page(browser(), "/?storage=resource&sso=1&login_hint=ana%40jarc.example");
    const out = await p.prepare();
    same([out.state, out.autoSignIn], ["signed-out", { loginHint: "ana@jarc.example" }]);
    assert.equal(where(p), "/?storage=resource");
    loginAs(p, "ana");
    await out.entra.signIn({ auto: true, ...out.autoSignIn });
    const login = lastLogin(p);
    same([login.scopes, login.prompt, login.loginHint, login.hasNonce], [["openid", "profile", "email"], undefined, "ana@jarc.example", true]);
    assert.equal(p.window.sessionStorage.getItem("jarc-auth-return"), "/?storage=resource", "the return address never brings ?sso back");
  });

  test("the round trip ends signed in, and the next open from OneJarc in the same tab may start again", async () => {
    const b = browser();
    const first = page(b, "/?storage=resource&sso=1");
    const out = await first.prepare();
    same(out.autoSignIn, {}, "no hint: Microsoft uses the account it already knows");
    loginAs(first, "ana");
    await out.entra.signIn({ auto: true, ...out.autoSignIn });
    const back = page(b, first.navigations[0]);
    const result = await back.prepare();
    assert.equal(result.state, "signed-in");
    assert.equal(where(back), "/?storage=resource");
    assert.equal(b.session.getItem("jarc-auth-auto-tried"), null);
  });

  test("ONE attempt per tab: after a cancelled or failed Microsoft sign-in, ?sso=1 shows the normal sign-in page", async () => {
    const b = browser();
    const first = page(b, "/?storage=resource&sso=1");
    const out = await first.prepare();
    loginAs(first, "ana");
    first.msal.setFailure("error");
    await out.entra.signIn({ auto: true });
    const back = page(b, first.navigations[0]);
    assert.equal((await back.prepare()).state, "error");
    back.msal.setFailure("none");
    const again = page(b, "/?storage=resource&sso=1");
    const second = await again.prepare();
    same([second.state, second.autoSignIn], ["signed-out", undefined]);
    assert.equal(where(again), "/?storage=resource");
  });

  test("a valid session: no Microsoft at all, the parameters are still removed", async () => {
    const { b } = await signedIn("ana");
    const p = page(b, "/?storage=resource&sso=1&login_hint=ana%40jarc.example");
    const out = await p.prepare();
    same([out.state, out.autoSignIn], ["signed-in", undefined]);
    assert.equal(where(p), "/?storage=resource");
    assert.equal(p.navigations.length, 0);
  });

  test("only ?sso=1 starts sign-in; a bad login_hint is dropped, never passed to Microsoft", async () => {
    for (const url of ["/?storage=resource&sso=0", "/?storage=resource&sso=true", "/?storage=resource&login_hint=ana%40jarc.example"]) {
      const p = page(browser(), url);
      const out = await p.prepare();
      assert.equal(out.autoSignIn, undefined, url);
      assert.equal(where(p), "/?storage=resource", url);
    }
    const p = page(browser(), "/?storage=resource&sso=1&login_hint=not%20an%20email");
    same((await p.prepare()).autoSignIn, {});
  });

  test("SIGN-OUT: coming back from Microsoft sign-out never signs in again by itself", async () => {
    const { b, back } = await signedIn("ana");
    const out = await back.prepare();
    await out.entra.signOut();
    const returned = page(b, "/");
    const after = await returned.prepare();
    same([after.state, after.autoSignIn], ["signed-out", undefined]);
  });

  test("the \"Sign in with Microsoft\" button still offers the account picker", async () => {
    const p = page(browser(), "/?storage=resource&sso=1");
    const out = await p.prepare();
    loginAs(p, "ana");
    await out.entra.signIn();
    same([lastLogin(p).prompt, lastLogin(p).loginHint], ["select_account", undefined]);
  });
});

describe("Requests, errors and sessions", () => {
  test("the CSRF token is never sent to another origin", async () => {
    const { back } = await signedIn("ana");
    const foreign = new back.window.ResourceApiAdapter({ baseUrl: "https://evil.example.invalid/api/v1", fetch: back.window.fetch });
    foreign.useCsrfToken("should-never-leave-jarc");
    await foreign.http.request("POST", "/workspaces", "{}");
    const sent = back.requests.find((r) => r.origin === "https://evil.example.invalid");
    assert.equal(sent.csrf, false);
  });

  test("SESSION EXPIRED while working: the change is rolled back, the app is told, nothing is retried", async () => {
    const { back } = await signedIn("admin");
    const model = back.model();
    await model.init();
    await app.db.collection("sessions").updateMany({ _id: { $exists: true } }, { $set: { idleExpiresAt: new Date(0) } });
    const before = protectedCalls(back).length;
    const res = await model.applyAfterSave(() => model.createWorkspace({ name: "Expired" }));
    same([res.ok, res.code], [false, "UNAUTHENTICATED"]);
    assert.ok(back.events.includes("jarc-session-expired"));
    assert.equal(protectedCalls(back).slice(before).filter((r) => r.method === "POST").length, 1, "sent once, not replayed");
    assert.ok(!model.workspaces.some((w) => w.name === "Expired"));
  });

  test("a failed write (server error) is never replayed", async () => {
    const { back } = await signedIn("admin");
    const model = back.model();
    await model.init();
    const before = protectedCalls(back).length;
    app.fake.failNext({ collection: "workspaces", op: "insertOne", error: new MongoServerError({ message: "boom", code: 1 }) });
    assert.equal((await model.applyAfterSave(() => model.createWorkspace({ name: "Not replayed" }))).ok, false);
    assert.equal(protectedCalls(back).slice(before).filter((r) => r.method === "POST").length, 1);
  });

  test("ACCESS DENIED: a disabled account gets the denied state", async () => {
    const { b } = await signedIn("ben");
    await app.db.collection("users").updateOne({ entraObjectId: people.get("ben").oid }, { $set: { status: "disabled" } });
    const p = page(b);
    assert.equal((await p.prepare()).state, "denied");
    assert.ok(p.events.includes("jarc-access-denied"));
    await app.db.collection("users").updateOne({ entraObjectId: people.get("ben").oid }, { $set: { status: "active" } });
  });

  test("PERMISSION DENIED (403): a non-admin can't create a workspace; rolled back with FORBIDDEN", async () => {
    const { back } = await signedIn("ana");
    const model = back.model();
    await model.init();
    const res = await model.applyAfterSave(() => model.createWorkspace({ name: "Not allowed" }));
    same([res.ok, res.code], [false, "FORBIDDEN"]);
  });

  test("SIGN-OUT: the server session ends, then Microsoft sign-out back to JARC's sign-in page in resource mode", async () => {
    const { b, back, result } = await signedIn("ana");
    await result.entra.signOut();
    const signOut = back.requests.find((r) => r.path === "/api/v1/auth/sign-out");
    assert.ok(signOut && signOut.csrf, "sign-out is a CSRF-protected request");
    assert.ok(!b.cookies.has("__Host-jarc_session"), "cookie cleared");
    const url = new URL(back.navigations.at(-1));
    same([url.origin + url.pathname, url.searchParams.get("post_logout_redirect_uri")], [`https://login.microsoftonline.com/${issuer.config.tenantId}/oauth2/v2.0/logout`, issuer.config.redirectUri]);
    const landing = page(b, issuer.config.redirectUri);
    assert.equal(landing.selectedMode, "resource");
    assert.equal((await landing.prepare()).state, "signed-out");
    assert.equal(`${landing.location.pathname}${landing.location.search}`, "/?storage=resource");
  });

  test("ACCOUNT ISOLATION: two people in the same browser keep separate JARC preferences", async () => {
    const b = browser();
    const ana = (await signedIn("ana", b)).back;
    const modelA = ana.model(); await modelA.init();
    modelA.updateSetting("theme", "dark"); await modelA.whenSaved(); // Ana leaves the default (JARC Default — Light)
    const anaKey = ana.adapter.userKey;
    await (await ana.prepare()).entra.signOut();
    const ben = (await signedIn("ben", b)).back;
    const modelB = ben.model(); await modelB.init();
    assert.equal(modelB.settings.theme, "light", "Ben doesn't get Ana's settings");
    modelB.updateSetting("density", "compact"); await modelB.whenSaved();
    assert.notEqual(ben.adapter.userKey, anaKey);
    same(JSON.parse(b.local.getItem(anaKey)).settings.theme, "dark");
  });

  test("tokens never appear in console output", () => {
    assert.ok(!consoleLines.some((line) => /eyJ[A-Za-z0-9_-]{20,}/.test(line)));
  });

  test("AUTH_MODE=dev resource mode: prepare reports dev (no Microsoft)", async () => {
    const dev = await startMongoApp();
    try {
      const window = { location: { origin: dev.url, search: "?storage=resource", hash: "", pathname: "/" }, sessionStorage: memoryStorage(), localStorage: memoryStorage(), dispatchEvent() {}, addEventListener() {} };
      const context = vm.createContext({ window, console, URL, URLSearchParams, AbortController, setTimeout, clearTimeout, structuredClone, crypto: globalThis.crypto, document: {}, CustomEvent: class {} });
      for (const file of ["ResourceApiAdapter.js", "EntraAuth.js", "StorageService.js"]) vm.runInContext(fs.readFileSync(path.join(ASSETS, file), "utf8"), context);
      const adapter = new window.ResourceApiAdapter({ baseUrl: `${dev.url}/api/v1`, fetch: (...a) => fetch(...a) });
      same(await window.EntraAuth.prepare(adapter), { mode: "dev" });
    } finally { await dev.close(); }
  });
});

describe("Inside OneJarc's frame", () => {
  const BLANK = `${ORIGIN}/auth/blank.html`;
  const calls = (p, name) => p.msal.calls().filter((c) => c.call === name);
  const framedPage = (b, url = "/?storage=resource") => page(b, url, { framed: true });
  const starts = (p) => p.requests.filter((r) => r.method === "POST" && r.path === "/api/v1/auth/sign-in/start").length;

  test("POP-UP READY: prepared before the click, the button opens the pop-up at once (nothing awaited first)", async () => {
    const b = browser();
    const p = framedPage(b);
    const out = await p.prepare();
    loginAs(p, "ana");
    assert.equal(await out.entra.prepareFrameSignIn(), true);
    assert.equal(starts(p), 1, "the nonce is fetched while the sign-in screen shows");
    const pending = out.entra.signIn();
    assert.equal(calls(p, "loginPopup").length, 1, "loginPopup is called in the same turn as the click");
    same(await pending, { outcome: "signed-in" });
    assert.equal(starts(p), 1, "no second nonce");
    assert.ok(b.cookies.has("__Host-jarc_session"));
  });

  test("POP-UP READY: a preparation older than 8 minutes isn't used; the click fetches a fresh nonce", async () => {
    const b = browser();
    const p = framedPage(b);
    const out = await p.prepare();
    loginAs(p, "ana");
    await out.entra.prepareFrameSignIn();
    const later = Date.now() + 9 * 60 * 1000;
    out.entra.now = () => later;
    same(await out.entra.signIn(), { outcome: "signed-in" });
    assert.equal(starts(p), 2);
  });

  test("POP-UP READY: a click while it is still being prepared waits for it: one nonce, never two racing", async () => {
    const b = browser();
    const p = framedPage(b);
    const out = await p.prepare();
    loginAs(p, "ana");
    const preparing = out.entra.prepareFrameSignIn();
    assert.equal(out.entra.prepareFrameSignIn(), preparing, "never two preparations at once");
    same(await out.entra.signIn(), { outcome: "signed-in" });
    assert.equal(await preparing, true);
    assert.equal(starts(p), 1);
    assert.equal(out.entra.prepared, null, "used once");
    assert.ok(b.cookies.has("__Host-jarc_session"));
  });

  test("POP-UP READY: outside a frame nothing is prepared", async () => {
    const p = page(browser());
    const out = await p.prepare();
    assert.equal(await out.entra.prepareFrameSignIn(), false);
    assert.equal(starts(p), 0);
  });

  test("opened from OneJarc: a silent Microsoft sign-in in a hidden frame (no redirect), then a reload signs the page in", async () => {
    const b = browser();
    const p = framedPage(b, "/?storage=resource&sso=1&login_hint=ana%40jarc.example");
    const out = await p.prepare();
    assert.equal(out.entra.framed, true);
    loginAs(p, "ana");
    same(await out.entra.signIn({ auto: true, ...out.autoSignIn }), { outcome: "signed-in" });
    const [silent] = calls(p, "ssoSilent");
    same([silent.scopes, silent.prompt, silent.loginHint, silent.redirectUri, silent.hasNonce], [["openid", "profile", "email"], undefined, "ana@jarc.example", BLANK, true]);
    assert.equal(calls(p, "loginRedirect").length, 0, "Microsoft's page is never loaded in the frame");
    same(p.navigations, ["reload"]);
    assert.ok(b.cookies.has("__Host-jarc_session"));
    assert.equal(p.requests.filter((r) => r.bodyHasToken).length, 1, "the ID token travels exactly once");
    assert.ok(![...b.session.store.values(), ...b.local.store.values()].some((v) => /eyJ/.test(v)), "no token is kept in browser storage");
    const reloaded = framedPage(b);
    assert.equal((await reloaded.prepare()).state, "signed-in");
  });

  test("the browser keeps Microsoft out of the hidden frame: the sign-in screen stays; its button opens a pop-up with the same account", async () => {
    const b = browser();
    const p = framedPage(b, "/?storage=resource&sso=1&login_hint=ana%40jarc.example");
    const out = await p.prepare();
    loginAs(p, "ana");
    p.msal.setSilent("fail");
    same(await out.entra.signIn({ auto: true, ...out.autoSignIn }), { outcome: "needs-click" });
    assert.ok(!b.cookies.has("__Host-jarc_session"));
    same(p.navigations, []);
    same(await out.entra.signIn(), { outcome: "signed-in" });
    const [popup] = calls(p, "loginPopup");
    same([popup.prompt, popup.loginHint, popup.redirectUri, popup.hasNonce], [undefined, "ana@jarc.example", BLANK, true]);
    assert.ok(b.cookies.has("__Host-jarc_session"));
    same(p.navigations, ["reload"]);
    p.msal.setSilent("ok");
  });

  test("no hint from OneJarc: the pop-up lets the person pick an account", async () => {
    const b = browser();
    const p = framedPage(b);
    const out = await p.prepare();
    loginAs(p, "ben");
    same(await out.entra.signIn(), { outcome: "signed-in" });
    same(calls(p, "loginPopup")[0].prompt, "select_account");
  });

  test("a closed pop-up changes nothing; a blocked pop-up is an error (the screen says to allow pop-ups)", async () => {
    const b = browser();
    const p = framedPage(b);
    const out = await p.prepare();
    loginAs(p, "ana");
    p.msal.setPopup("cancel");
    same(await out.entra.signIn(), { outcome: "cancelled" });
    p.msal.setPopup("blocked");
    await assert.rejects(out.entra.signIn(), (error) => error.errorCode === "popup_window_error");
    assert.ok(!b.cookies.has("__Host-jarc_session"));
    same(p.navigations, []);
    p.msal.setPopup("ok");
  });

  test("SIGN-OUT inside the frame ends JARC's session only: no Microsoft sign-out page, the frame reloads to the sign-in screen", async () => {
    const b = browser();
    const p = framedPage(b);
    const out = await p.prepare();
    loginAs(p, "ana");
    await out.entra.signIn();
    assert.ok(b.cookies.has("__Host-jarc_session"));
    const signedInPage = framedPage(b);
    const signedInOut = await signedInPage.prepare();
    await signedInOut.entra.signOut();
    assert.ok(!b.cookies.has("__Host-jarc_session"));
    same(signedInPage.navigations, ["reload"]);
    assert.equal(b.session.getItem("jarc-auth-signed-out"), null);
    assert.equal((await framedPage(b).prepare()).state, "signed-out");
  });

  test("not in a frame: sign-in still goes to Microsoft's page by redirect", async () => {
    const p = page(browser());
    const out = await p.prepare();
    assert.equal(out.entra.framed, false);
    loginAs(p, "ana");
    await out.entra.signIn();
    assert.equal(calls(p, "ssoSilent").length + calls(p, "loginPopup").length, 0);
    assert.equal(calls(p, "loginRedirect").length, 1);
  });
});
