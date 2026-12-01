// Application version and asset versioning (server side): with Microsoft sign-in every script and stylesheet in every served
// page is named with its content hash, the page carries one opaque application version computed once at start-up from them,
// every API response (401s included) and GET /api/v1/version repeat it, pages are revalidated (no-cache) and versioned
// assets still answer 304 to a matching ETag. No commit, branch, deployment ID or environment appears. Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), os = require("os"), path = require("path"), crypto = require("crypto");
const { startApp, startEntraApp } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { appShell } = require("../src/app");

const SITE = path.resolve(__dirname, "..", "..", "site");
const BOARD = "0123456789abcdef01234567";
const sha = (buf, n) => crypto.createHash("sha256").update(buf).digest("hex").slice(0, n);
const metaVersion = (html) => /<meta name="jarc-version" content="([^"]*)">/.exec(html)?.[1] ?? null;

describe("Application version (Microsoft sign-in configured)", () => {
  let app;
  before(async () => { app = await startEntraApp({ issuer: await createTokenIssuer() }); });
  after(async () => { await app.close(); });
  const get = (p, init) => fetch(app.url + p, init);

  test("the page carries one opaque version; / , /index.html and board links agree; pages are revalidated (no-cache)", async () => {
    const res = await get("/");
    assert.equal(res.headers.get("cache-control"), "no-cache");
    const html = await res.text(), version = metaVersion(html);
    assert.match(version, /^[0-9a-f]{12}$/);
    assert.equal(res.headers.get("x-jarc-version"), version, "header = meta");
    for (const p of ["/index.html", `/boards/${BOARD}`]) {
      const r = await get(p);
      assert.equal(r.headers.get("cache-control"), "no-cache", p);
      assert.equal(r.headers.get("x-jarc-version"), version, p);
      assert.equal(metaVersion(await r.text()), version, p);
    }
    assert.equal((await get("/", { method: "HEAD" })).headers.get("x-jarc-version"), version, "HEAD / too");
  });

  test("every script and stylesheet (and the sign-in library) is content-versioned; the version is derived from them", async () => {
    const html = await (await get("/")).text();
    const tags = [...html.matchAll(/<(script|link)\b[^>]*>/g)].map((m) => m[0]);
    const code = tags.filter((t) => /<script\b[^>]*\ssrc=|rel="stylesheet"/.test(t));
    assert.ok(code.length > 60, `scripts and stylesheets found (${code.length})`);
    for (const tag of code) {
      const url = /(?:src|href)="([^"]+)"/.exec(tag)[1];
      const [file, v] = url.split("?v=");
      assert.equal(v, sha(fs.readFileSync(path.join(SITE, file)), 10), `${file} versioned by its content`);
    }
    // The page has no other script/stylesheet references (inline or unversioned).
    assert.equal([...html.matchAll(/<script\b(?![^>]*\ssrc=)/g)].length, 0, "no inline scripts");
    const msal = /<meta name="jarc-msal-src" content="([^"]+)">/.exec(html)?.[1];
    assert.match(msal, /^\/vendor\/msal-browser\.min\.js\?v=[0-9a-f]{10}$/);
    const lib = await get(msal);
    assert.equal(lib.status, 200);
    assert.equal(sha(Buffer.from(await lib.arrayBuffer()), 10), msal.split("?v=")[1], "the sign-in library's version is its content");
    // Derived from the page (= every asset hash), computed once: the same as a fresh computation over the same files.
    assert.equal(metaVersion(html), appShell(SITE).version);
    const entra = fs.readFileSync(path.join(SITE, "assets", "EntraAuth.js"), "utf8");
    assert.match(entra, /jarc-msal-src/, "EntraAuth loads the versioned library URL");
  });

  test("every API response repeats it (signed out 401, 404, health), and GET /api/v1/version needs no sign-in and is never cached", async () => {
    const version = metaVersion(await (await get("/")).text());
    const v = await get("/api/v1/version");
    assert.equal(v.status, 200);
    assert.equal(v.headers.get("cache-control"), "no-store");
    assert.deepEqual(await v.json(), { version }, "only the version");
    for (const [p, status] of [["/api/v1/health", 200], ["/api/v1/auth/session", null], ["/api/v1/boards", 401], ["/api/v1/no-such-thing", null]]) {
      const r = await get(p);
      if (status) assert.equal(r.status, status, p);
      assert.equal(r.headers.get("x-jarc-version"), version, `${p} (${r.status})`);
    }
    const unauth = await (await get("/api/v1/boards")).json();
    assert.equal(unauth.error?.code, "UNAUTHENTICATED", "401 body unchanged");
  });

  test("cache headers: versioned assets long-lived + immutable; another ?v= no-store; unversioned no-cache (ETag/304 kept)", async () => {
    const html = await (await get("/")).text();
    const css = /href="(assets\/ui-foundation\.css\?v=[0-9a-f]{10})"/.exec(html)[1];
    const first = await get("/" + css);
    assert.equal(first.status, 200);
    const etag = first.headers.get("etag");
    assert.ok(etag, "ETag");
    assert.equal(first.headers.get("cache-control"), "public, max-age=31536000, immutable", "its own content hash: cached for a year, never revalidated");
    const js = /src="(assets\/AppView\.js\?v=[0-9a-f]{10})"/.exec(html)[1];
    assert.equal((await get("/" + js)).headers.get("cache-control"), "public, max-age=31536000, immutable", "scripts too");
    assert.equal((await get("/" + js, { method: "HEAD" })).headers.get("cache-control"), "public, max-age=31536000, immutable", "HEAD too");
    const other = await get("/assets/AppView.js?v=0000000000");
    assert.equal(other.status, 200, "another release's URL still gets the current file (an open tab keeps working)");
    assert.equal(other.headers.get("cache-control"), "no-store", "... but never cached under that URL");
    for (const p of ["/assets/AppView.js", "/assets/ui-foundation.css", `/boards/assets/AppView.js`]) {
      const r = await get(p);
      if (r.status === 200 && /javascript|css/.test(r.headers.get("content-type") || "")) assert.equal(r.headers.get("cache-control"), "no-cache", `${p}: unversioned fallback revalidates`);
    }
    const msal = /<meta name="jarc-msal-src" content="([^"]+)">/.exec(html)[1];
    assert.equal((await get(msal)).headers.get("cache-control"), "public, max-age=31536000, immutable", "versioned sign-in library");
    assert.equal((await get("/vendor/msal-browser.min.js")).headers.get("cache-control"), "public, max-age=3600", "unversioned sign-in library as before");
    assert.equal((await get("/vendor/msal-browser.min.js?v=0000000000")).headers.get("cache-control"), "no-store");
    assert.equal((await get("/")).headers.get("cache-control"), "no-cache", "the page itself is always revalidated");
    // node:http, not fetch: fetch adds Cache-Control: no-cache to a conditional request (a browser revalidating doesn't).
    const status = await new Promise((resolve, reject) => require("http").get(`${app.url}/${css}`, { headers: { "If-None-Match": etag } }, (r) => { r.resume(); resolve(r.statusCode); }).on("error", reject));
    assert.equal(status, 304, "unchanged: 304");
  });

  test("no secrets or deployment metadata: only a 12-hex opaque version", async () => {
    const html = await (await get("/")).text();
    const extra = html.match(/<meta name="jarc-[^>]+>/g);
    assert.deepEqual(extra.map((m) => /name="([^"]+)"/.exec(m)[1]).sort(), ["jarc-msal-src", "jarc-storage-default", "jarc-version"]);
    assert.doesNotMatch(html, /RAILWAY|railway\.app|NODE_ENV|MONGO|ENTRA_CLIENT_SECRET|refs\/heads|\bmain\b|commit/i);
  });
});

describe("Application version: computed from the files", () => {
  let dir;
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarc-appver-")); fs.cpSync(SITE, dir, { recursive: true }); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("stable for the same files; any script or stylesheet change gives another version (and only that file a new ?v=)", () => {
    const a = appShell(dir), b = appShell(dir);
    assert.equal(a.version, b.version);
    assert.equal(a.html, b.html);
    for (const file of ["assets/AppView.js", "assets/column-ui.css"]) {
      const before = appShell(dir);
      fs.appendFileSync(path.join(dir, file), "\n/* changed */\n");
      const after = appShell(dir);
      assert.notEqual(after.version, before.version, file);
      const changed = [...after.html.matchAll(/(assets\/[^"?]+)\?v=([0-9a-f]+)/g)].filter((m) => !before.html.includes(m[0])).map((m) => m[1]);
      assert.deepEqual(changed, [file], `${file}: only its URL changes`);
    }
  });
});

describe("Application version: local mode (no Microsoft sign-in) is unchanged", () => {
  let app;
  before(async () => { app = await startApp(); });
  after(async () => { await app.close(); });
  test("no version meta, header or endpoint", async () => {
    const html = await (await fetch(app.url + "/")).text();
    assert.equal(metaVersion(html), null);
    assert.match(html, /src="assets\/AppController\.js"/);
    assert.equal((await fetch(app.url + "/api/v1/version")).status, 404);
    assert.equal((await fetch(app.url + "/api/v1/health")).headers.get("x-jarc-version"), null);
    assert.match((await fetch(app.url + "/assets/AppView.js")).headers.get("cache-control") || "", /max-age=0/, "asset cache headers as before");
  });
});
