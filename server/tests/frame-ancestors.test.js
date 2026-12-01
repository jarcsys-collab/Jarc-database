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
