// Inside OneJarc's frame: FRAME_ANCESTORS (config), the page headers that let only those sites frame JARC (security-headers.js),
// and the empty page Microsoft returns to for a sign-in made inside the frame (/auth/blank.html, app.js). Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { loadConfig } = require("../src/config");
const { securityHeaders, frameAncestorsOf } = require("../src/middleware/security-headers");
const { startApp, startEntraApp, entraEnv } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");

const ONEJARC = "https://onejarc.jarcgroup.example";
const listen = (app) => new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve({ server: s, url: `http://127.0.0.1:${s.address().port}` })); });
const close = (s) => new Promise((r) => (s ? s.close(r) : r()));

describe("FRAME_ANCESTORS", () => {
  const frames = (value, extra = {}) => loadConfig(entraEnv({ ENTRA_REDIRECT_URI: "http://localhost:3000/", FRAME_ANCESTORS: value, ...extra })).entra.frameAncestors;

  test("not set: nobody may frame JARC (as before)", () => {
    assert.deepEqual(frames(undefined), []);
    assert.deepEqual(frames("  "), []);
  });
  test("exact https origins, comma- or space-separated, duplicates and a trailing slash dropped", () => {
    assert.deepEqual(frames(`${ONEJARC}/, ${ONEJARC} https://other.jarcgroup.example:8443`), [ONEJARC, "https://other.jarcgroup.example:8443"]);
  });
  test("refused: plain http (except localhost outside production), paths, queries, wildcards, user info, too many", () => {
    for (const bad of ["http://onejarc.jarcgroup.example", `${ONEJARC}/app`, `${ONEJARC}/?x=1`, `${ONEJARC}/#x`, "https://*.jarcgroup.example", "https://me:pw@onejarc.jarcgroup.example", "onejarc.jarcgroup.example"]) {
      assert.throws(() => frames(bad), /FRAME_ANCESTORS/, bad);
    }
    assert.deepEqual(frames("http://localhost:5173"), ["http://localhost:5173"]);
    assert.throws(() => frames(Array.from({ length: 6 }, (_, i) => `https://a${i}.jarcgroup.example`).join(",")), /at most 5/);
  });
  test("production refuses plain http even for localhost", () => {
    const env = entraEnv({ NODE_ENV: "production", DATA_STORE: "mongodb", ENTRA_REDIRECT_URI: "https://database.jarcgroup.example/", FRAME_ANCESTORS: "http://localhost:5173" });
    assert.throws(() => loadConfig(env), /FRAME_ANCESTORS/);
  });
});

describe("page headers with FRAME_ANCESTORS", () => {
  let allowed, closed;
  before(async () => {
    const build = (entra) => {
      const app = express();
      app.use(securityHeaders({ entra }));
      app.get("/", (req, res) => res.type("html").send("<p>page</p>"));
      app.get("/api/v1/x", (req, res) => res.json({ ok: true }));
      return listen(app);
    };
    allowed = await build({ tenantId: "t", frameAncestors: [ONEJARC] });
    closed = await build({ tenantId: "t", frameAncestors: [] });
  });
  after(async () => { await close(allowed?.server); await close(closed?.server); });

  test("pages: only JARC itself and the listed sites may frame them; no X-Frame-Options (it can't name another site)", async () => {
    const res = await fetch(`${allowed.url}/`);
    assert.match(res.headers.get("content-security-policy"), new RegExp(`^frame-ancestors 'self' ${ONEJARC}; base-uri 'self'; object-src 'none'$`));
    assert.equal(res.headers.get("x-frame-options"), null);
  });
  test("the JSON API is never framable", async () => {
    const res = await fetch(`${allowed.url}/api/v1/x`);
    assert.equal(res.headers.get("content-security-policy"), "frame-ancestors 'none'");
    assert.equal(res.headers.get("x-frame-options"), "DENY");
  });
  test("an empty list keeps today's headers exactly", async () => {
    const res = await fetch(`${closed.url}/`);
    assert.equal(res.headers.get("content-security-policy"), "frame-ancestors 'none'; base-uri 'self'; object-src 'none'");
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal(frameAncestorsOf(null), "frame-ancestors 'none'");
  });
});

describe("/auth/blank.html (where a sign-in made inside the frame returns)", () => {
  let issuer;
  before(async () => { issuer = await createTokenIssuer(); });

  test("an empty page: no script, never cached, framable only by JARC and FRAME_ANCESTORS", async () => {
    const app = await startEntraApp({ issuer, entra: { frameAncestors: [ONEJARC] } });
    try {
      const res = await fetch(`${app.url}/auth/blank.html#code=x&state=y`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type"), /^text\/html/);
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.headers.get("content-security-policy"), `default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' ${ONEJARC}`);
      assert.equal(res.headers.get("x-frame-options"), null);
      const body = await res.text();
      assert.ok(!/<script/i.test(body));
    } finally { await app.close(); }
  });
  test("without FRAME_ANCESTORS it still answers (a pop-up isn't framed) but can't be framed", async () => {
    const app = await startEntraApp({ issuer });
    try {
      const res = await fetch(`${app.url}/auth/blank.html`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-security-policy"), /frame-ancestors 'none'$/);
      assert.equal(res.headers.get("x-frame-options"), "DENY");
    } finally { await app.close(); }
  });
  test("without Microsoft sign-in there is no such page", async () => {
    const app = await startApp();
    try { assert.equal((await fetch(`${app.url}/auth/blank.html`)).status, 404); } finally { await app.close(); }
  });
});

describe("FRAME_COOKIES: sign-in cookies that work inside OneJarc's frame on a different site", () => {
  const cookieMode = (value, extra = {}) => loadConfig(entraEnv({ ENTRA_REDIRECT_URI: "http://localhost:3000/", FRAME_COOKIES: value, ...extra })).entra.frameCookies;
  let issuer;
  before(async () => { issuer = await createTokenIssuer(); });
  const { SessionClient } = require("./helpers");
  const line = (c, name, { cleared = false } = {}) => c.setCookies.filter((l) => l.startsWith(`${name}=`) && /Max-Age=0/.test(l) === cleared);

  test("strict by default; partitioned only together with FRAME_ANCESTORS; anything else refused", () => {
    assert.equal(cookieMode(undefined), "strict");
    assert.equal(cookieMode("partitioned", { FRAME_ANCESTORS: ONEJARC }), "partitioned");
    assert.throws(() => cookieMode("partitioned"), /needs FRAME_ANCESTORS/);
    assert.throws(() => cookieMode("none", { FRAME_ANCESTORS: ONEJARC }), /FRAME_COOKIES must be/);
  });

  test("partitioned: the attempt and session cookies are SameSite=None; Partitioned (still __Host-, Secure, HttpOnly, Path=/, no Domain)", async () => {
    const app = await startEntraApp({ issuer, entra: { frameAncestors: [ONEJARC], frameCookies: "partitioned" } });
    try {
      const c = new SessionClient(app.url, app.entra.appOrigin);
      assert.equal((await c.signIn(issuer.person("Frame Cookie"))).status, 201);
      for (const name of ["__Host-jarc_signin", "__Host-jarc_session"]) {
        const [set] = line(c, name);
        assert.ok(set, name);
        for (const flag of ["Path=/", "Secure", "HttpOnly", "SameSite=None", "Partitioned"]) assert.ok(set.includes(flag), `${name} ${flag}`);
        assert.ok(!/SameSite=Strict|Domain=/i.test(set), name);
      }
      // the one-time sign-in cookie is cleared in both kinds
      const cleared = line(c, "__Host-jarc_signin", { cleared: true });
      assert.equal(cleared.length, 2);
      assert.ok(cleared.some((l) => l.includes("Partitioned")) && cleared.some((l) => l.includes("SameSite=Strict")));
      // the CSRF token and the Origin check still apply
      assert.equal((await c.request("POST", "/api/v1/workspaces", { name: "X" }, { csrf: null })).status, 403);
      assert.equal((await c.request("POST", "/api/v1/workspaces", { name: "X" }, { origin: "https://evil.example" })).status, 403);
      // sign-out clears both kinds
      c.setCookies.length = 0;
      assert.equal((await c.request("POST", "/api/v1/auth/sign-out")).status, 200);
      const out = line(c, "__Host-jarc_session", { cleared: true });
      assert.equal(out.length, 2);
      assert.ok(out.some((l) => l.includes("Partitioned")) && out.some((l) => l.includes("SameSite=Strict")));
    } finally { await app.close(); }
  });

  test("a Strict cookie left from before the switch is cleared at the first 401, not kept", async () => {
    const app = await startEntraApp({ issuer, entra: { frameAncestors: [ONEJARC], frameCookies: "partitioned" } });
    try {
      const c = new SessionClient(app.url, app.entra.appOrigin);
      c.cookies.set("__Host-jarc_session", "x".repeat(43)); // an old, unknown session secret
      assert.equal((await c.request("GET", "/api/v1/auth/session")).status, 401);
      const cleared = line(c, "__Host-jarc_session", { cleared: true });
      assert.ok(cleared.some((l) => l.includes("SameSite=Strict")) && cleared.some((l) => l.includes("Partitioned")));
    } finally { await app.close(); }
  });

  test("default (strict): exactly today's cookies, one Strict clear", async () => {
    const app = await startEntraApp({ issuer, entra: { frameAncestors: [ONEJARC] } });
    try {
      const c = new SessionClient(app.url, app.entra.appOrigin);
      await c.signIn(issuer.person("Strict Cookie"));
      const [set] = line(c, "__Host-jarc_session");
      assert.ok(set.includes("SameSite=Strict") && !set.includes("Partitioned"));
      assert.equal(line(c, "__Host-jarc_signin", { cleared: true }).length, 1);
    } finally { await app.close(); }
  });
});
