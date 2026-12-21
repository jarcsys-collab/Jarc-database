// Fabric Data preferences (routes/fabric-preferences.js): each signed-in Fabric reader's own rows-per-page, one number on their
// own user document (users.preferences.fabric). The real app (createApp, Entra sign-in) on the fake MongoDB with a Fabric fake;
// synthetic people only, never a database connection.
//   GET /api/v1/fabric/preferences → { rowsPerPage: integer | null, defaultRowsPerPage: 200, maxRowsPerPage: 5000 }
//   PUT /api/v1/fabric/preferences { rowsPerPage: 1..5000 | null }
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { createFabricData, fabricLimiter } = require("../src/fabric");
const { loadConfig } = require("../src/config");
const { SessionClient, entraEnv } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FabricFakeClient, row, inventoryRows, startFabricApp } = require("./support/fabric-fake");
const { FABRIC_DEFAULT_ROWS_PER_PAGE, FABRIC_MAX_ROWS_PER_PAGE, _internal: { rowsPerPageFrom } } = require("../src/routes/fabric-preferences");

const express = require("express");
const { sessionAuthentication } = require("../src/auth/session");
const { errorHandler } = require("../src/middleware/errors");
const { requireFabricDataRead } = require("../src/fabric/access");
const { fabricPreferenceRoutes } = require("../src/routes/fabric-preferences");

const PATH = "/api/v1/fabric/preferences"; // the real mount (app.js)
const FREE = "/api/v1/fabric-preferences-unlimited"; // the same router without its rate limits (see before())
const ENFORCED = "/api/v1/fabric-preferences-enforced"; // the same router behind sign-in with ACCOUNT_MANAGEMENT=enforced
const DEFAULTS = { defaultRowsPerPage: 200, maxRowsPerPage: 5000 };
const code = (res) => res.body?.error?.code;

let issuer, people, env, ana, ben, cy;
const signedIn = async (person) => { const client = new SessionClient(env.app.url, issuer.config.appOrigin); assert.equal((await client.signIn(person)).status, 201); return client; };
const userDoc = async (client) => env.app.dataLayer.repos.users.findById(ObjectId.createFromHexString((await client.request("GET", "/api/v1/me")).body.user.id));

before(async () => {
  issuer = await createTokenIssuer();
  people = { ana: issuer.person("Ana Reader"), ben: issuer.person("Ben Reader"), cy: issuer.person("Cy Outsider", { admin: true }), dee: issuer.person("Dee Waiting") };
  const config = loadConfig(entraEnv({ JARC_FEATURE_FABRIC_DATA: "true", FABRIC_MONGODB_URI: "mongodb://fabric.invalid", FABRIC_MONGODB_DB_NAME: "FabricTestDb", FABRIC_DATA_READER_OIDS: [people.ana, people.ben, people.dee].map((p) => p.oid).join(",") })).fabricData;
  const client = new FabricFakeClient({ docs: [row({ Company: "ALPHA", invoice_id: "1001" })], inventory: { docs: inventoryRows(20) } });
  const stack = { ...createFabricData({ config, logger: { warn() {}, error() {} }, createClient: () => client }), limiter: fabricLimiter({ perWindow: 10000 }) };
  // Open access and JARC.Admin on: neither grants Fabric Data, so neither grants its preferences.
  const started = await startFabricApp({ issuer, fabricData: stack, accessPolicy: "development_shared", betaOpenEditing: true });
  // In front of the real app (whose own mount, PATH, keeps its per-person rate limits): the same router composed exactly as
  // app.js composes it, without the rate limits, at FREE, for the tests that send many changes.
  const identify = sessionAuthentication({ sessions: started.dataLayer.repos.sessions, users: started.dataLayer.repos.users, entra: issuer.config, accountMode: "off" });
  const outer = express();
  outer.use(FREE, express.json(), identify, requireFabricDataRead({ config, tenantId: issuer.config.tenantId }), fabricPreferenceRoutes({ repos: started.dataLayer.repos, readLimiter: null, writeLimiter: null }));
  // And once more with Account Management ENFORCED (not yet approved for production; app.js mounts the same `identify` in front
  // of this router), for the account that is still waiting for approval.
  const enforced = sessionAuthentication({ sessions: started.dataLayer.repos.sessions, users: started.dataLayer.repos.users, entra: issuer.config, accountMode: "enforced" });
  outer.use(ENFORCED, express.json(), enforced, requireFabricDataRead({ config, tenantId: issuer.config.tenantId }), fabricPreferenceRoutes({ repos: started.dataLayer.repos, readLimiter: null, writeLimiter: null }));
  outer.use(started.app);
  outer.use(errorHandler(started.logger));
  const server = await new Promise((resolve) => { const srv = outer.listen(0, "127.0.0.1", () => resolve(srv)); });
  const app = { ...started, url: `http://127.0.0.1:${server.address().port}` };
  env = { app, close: async () => { await new Promise((resolve) => server.close(resolve)); await started.close(); await stack.close(); } };
  [ana, ben, cy] = await Promise.all([people.ana, people.ben, people.cy].map(signedIn));
});
after(() => env.close());

describe("Fabric rows per page: the signed-in reader's own preference", () => {
  test("the constants: 200 by default, 5000 at most (the initial maximum the owner accepted on 2026-12-21: an operational limit)", () => {
    assert.deepEqual([FABRIC_DEFAULT_ROWS_PER_PAGE, FABRIC_MAX_ROWS_PER_PAGE], [200, 5000]);
  });

  test("nothing chosen yet: rowsPerPage null with the default and the maximum; never cached", async () => {
    const res = await ana.request("GET", PATH);
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.body, { rowsPerPage: null, ...DEFAULTS });
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal((await userDoc(ana)).preferences?.fabric, undefined, "reading stores nothing");
  });

  test("a whole number from 1 to the maximum is saved as given (below and above 200) and read back, in this and in a new session", async () => {
    for (const n of [350, 1, 199, 200, 201, 5000, 73]) {
      const put = await ana.request("PUT", PATH, { rowsPerPage: n });
      assert.equal(put.status, 200, put.text);
      assert.deepEqual(put.body, { rowsPerPage: n, ...DEFAULTS }, "never clamped or replaced");
      assert.equal(put.headers.get("cache-control"), "no-store");
      assert.deepEqual((await ana.request("GET", PATH)).body, { rowsPerPage: n, ...DEFAULTS });
    }
    const later = await signedIn(people.ana); // another browser, a later visit
    assert.deepEqual((await later.request("GET", PATH)).body, { rowsPerPage: 73, ...DEFAULTS });
  });

  test("what is stored is the number and when it was set, on the person's own document; nothing else of theirs changes", async () => {
    const appearance = await ana.request("PUT", "/api/v1/me/preferences", { appearance: { theme: "dark" } });
    assert.equal(appearance.status, 200, appearance.text);
    assert.equal((await ana.request("PUT", PATH, { rowsPerPage: 640 })).status, 200);
    const doc = await userDoc(ana);
    assert.deepEqual(Object.keys(doc.preferences.fabric).sort(), ["rowsPerPage", "updatedAt"]);
    assert.equal(doc.preferences.fabric.rowsPerPage, 640);
    assert.ok(doc.preferences.fabric.updatedAt instanceof Date);
    assert.equal(doc.preferences.appearance.theme, "dark", "the appearance preferences are untouched");
    // /me/preferences keeps its own answer (it does not carry the Fabric preference).
    const me = await ana.request("GET", "/api/v1/me/preferences");
    assert.deepEqual(Object.keys(me.body), ["appearance"]);
    // And saving the appearance again does not erase the Fabric preference.
    assert.equal((await ana.request("PUT", "/api/v1/me/preferences", { appearance: { theme: "light" } })).status, 200);
    assert.deepEqual((await ana.request("GET", PATH)).body, { rowsPerPage: 640, ...DEFAULTS });
  });

  test("anything that is not a whole number in range is refused with the reason, and the saved value stays", async () => {
    assert.equal((await ana.request("PUT", FREE, { rowsPerPage: 640 })).status, 200);
    const cases = [
      [{ rowsPerPage: "200" }, "type", /must be a number \(not text\)/], [{ rowsPerPage: "" }, "type", /must be a number/], [{ rowsPerPage: " " }, "type", /must be a number/],
      [{ rowsPerPage: true }, "type", /must be a number/], [{ rowsPerPage: [200] }, "type", /must be a number/], [{ rowsPerPage: { n: 200 } }, "type", /must be a number/],
      [{ rowsPerPage: 0 }, "min", /at least 1/], [{ rowsPerPage: -1 }, "min", /at least 1/], [{ rowsPerPage: -200 }, "min", /at least 1/],
      [{ rowsPerPage: 1.5 }, "integer", /whole number/], [{ rowsPerPage: 199.999 }, "integer", /whole number/], [{ rowsPerPage: 0.5 }, "integer", /whole number/],
      [{ rowsPerPage: 5001 }, "max", /^Rows per page can be at most 5000 for now\.$/], [{ rowsPerPage: 1000000000 }, "max", /at most 5000 for now\./], [{ rowsPerPage: 1e21 }, "max", /at most 5000 for now\./],
      [{}, "required", /Send rowsPerPage: a whole number from 1 to 5000, or null to use the default \(200\)/]
    ];
    for (const [body, reason, message] of cases) {
      const res = await ana.request("PUT", FREE, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(code(res), "VALIDATION_ERROR");
      assert.match(res.body.error.message, message, JSON.stringify(body));
      assert.deepEqual(res.body.error.details, { path: "rowsPerPage", reason, min: 1, max: 5000 }, JSON.stringify(body));
    }
    // Unknown fields (a person can't be named), bodies that aren't an object, and query parameters.
    for (const body of [{ rowsPerPage: 10, userId: "000000000000000000000001" }, { rowsPerPage: 10, defaultRowsPerPage: 50 }, { rowsPerPage: 10, maxRowsPerPage: 99999 }, { rows: 10 }, [200], { rowsPerPage: 10, $set: 1 }]) {
      const res = await ana.request("PUT", FREE, body);
      assert.deepEqual([res.status, code(res)], [400, "VALIDATION_ERROR"], JSON.stringify(body));
    }
    // One refusal through the real mount too (the same router).
    const real = await ana.request("PUT", PATH, { rowsPerPage: "200" });
    assert.deepEqual([real.status, code(real), real.body.error.details.reason], [400, "VALIDATION_ERROR", "type"]);
    for (const [method, path, body] of [["PUT", `${FREE}?rowsPerPage=10`, { rowsPerPage: 10 }], ["GET", `${PATH}?user=ben`, undefined]]) {
      const res = await ana.request(method, path, body);
      assert.deepEqual([res.status, code(res)], [400, "VALIDATION_ERROR"], path);
    }
    assert.deepEqual((await ana.request("GET", PATH)).body, { rowsPerPage: 640, ...DEFAULTS }, "the last valid value is kept");
  });

  test("the validator itself: integers only, never converted", () => {
    for (const ok of [1, 2, 200, 4999, 5000]) assert.equal(rowsPerPageFrom(ok), ok);
    assert.equal(rowsPerPageFrom(null), null);
    for (const bad of [undefined, "1", "200", 0, -0, -1, 1.1, NaN, Infinity, -Infinity, 5001, Number.MAX_SAFE_INTEGER, true, false, [], {}, 200n]) {
      assert.throws(() => rowsPerPageFrom(bad), (e) => e.status === 400 && e.code === "VALIDATION_ERROR", String(bad));
    }
  });

  test("null returns to the default, and can be set again afterwards", async () => {
    assert.equal((await ana.request("PUT", PATH, { rowsPerPage: 640 })).status, 200);
    const reset = await ana.request("PUT", PATH, { rowsPerPage: null });
    assert.equal(reset.status, 200, reset.text);
    assert.deepEqual(reset.body, { rowsPerPage: null, ...DEFAULTS });
    assert.deepEqual((await ana.request("GET", PATH)).body, { rowsPerPage: null, ...DEFAULTS });
    assert.equal((await userDoc(ana)).preferences.fabric.rowsPerPage, null);
    assert.deepEqual((await ana.request("PUT", PATH, { rowsPerPage: 25 })).body, { rowsPerPage: 25, ...DEFAULTS });
  });

  test("one person's choice never changes another's, in either direction, even in the same browser one after the other", async () => {
    assert.equal((await ana.request("PUT", PATH, { rowsPerPage: 77 })).status, 200);
    assert.deepEqual((await ben.request("GET", PATH)).body, { rowsPerPage: null, ...DEFAULTS }, "Ben has chosen nothing");
    assert.equal((await ben.request("PUT", PATH, { rowsPerPage: 900 })).status, 200);
    assert.deepEqual((await ana.request("GET", PATH)).body, { rowsPerPage: 77, ...DEFAULTS });
    assert.equal((await ben.request("PUT", PATH, { rowsPerPage: null })).status, 200);
    assert.deepEqual((await ana.request("GET", PATH)).body, { rowsPerPage: 77, ...DEFAULTS });
    // The same browser: Ana signs out, Ben signs in. He gets his own preference, not hers.
    const shared = await signedIn(people.ana);
    assert.equal((await shared.request("GET", PATH)).body.rowsPerPage, 77);
    assert.equal((await ben.request("PUT", PATH, { rowsPerPage: 12 })).status, 200);
    await shared.request("POST", "/api/v1/auth/sign-out");
    assert.equal((await shared.request("GET", PATH)).status, 401, "signed out: nothing is readable");
    assert.equal((await shared.signIn(people.ben)).status, 201);
    assert.deepEqual((await shared.request("GET", PATH)).body, { rowsPerPage: 12, ...DEFAULTS });
    assert.equal((await userDoc(ana)).preferences.fabric.rowsPerPage, 77);
    assert.equal((await userDoc(ben)).preferences.fabric.rowsPerPage, 12);
  });

  test("a stored value that is not a whole number in range (never written by this route) reads as nothing chosen", async () => {
    const id = (await userDoc(ben))._id;
    for (const junk of ["40", 12.5, 0, -3, { n: 5 }, "999999", 5000.5, null]) {
      await env.app.dataLayer.repos.users.setPreferences(id, { fabric: { rowsPerPage: junk } });
      assert.deepEqual((await ben.request("GET", PATH)).body, { rowsPerPage: null, ...DEFAULTS }, String(junk));
    }
    // A whole number above the maximum (saved under a higher maximum, or outside this route): still nothing chosen, never
    // clamped to 5000, and the answer says so, so the page can explain why it shows the default.
    for (const above of [5001, 999999, Number.MAX_SAFE_INTEGER]) {
      await env.app.dataLayer.repos.users.setPreferences(id, { fabric: { rowsPerPage: above } });
      const res = await ben.request("GET", PATH);
      assert.deepEqual(res.body, { rowsPerPage: null, ...DEFAULTS, storedOutOfRange: true }, String(above));
      assert.equal((await userDoc(ben)).preferences.fabric.rowsPerPage, above, "reading changes nothing that is stored");
    }
    // The flag is only ever there for that case: at the maximum, and after a valid change, it is absent.
    await env.app.dataLayer.repos.users.setPreferences(id, { fabric: { rowsPerPage: 5000 } });
    assert.deepEqual((await ben.request("GET", PATH)).body, { rowsPerPage: 5000, ...DEFAULTS });
    await env.app.dataLayer.repos.users.setPreferences(id, { fabric: { rowsPerPage: 5001 } });
    const put = await ben.request("PUT", FREE, { rowsPerPage: 5001 });
    assert.deepEqual([put.status, put.body.error.details.reason], [400, "max"]);
    assert.equal("storedOutOfRange" in put.body, false);
    assert.equal((await ben.request("PUT", PATH, { rowsPerPage: 12 })).status, 200);
  });
});

describe("Fabric rows per page: who may use it", () => {
  test("401 without a session, and for any Authorization header (API tokens never reach it)", async () => {
    const anonymous = new SessionClient(env.app.url, issuer.config.appOrigin);
    for (const [method, body] of [["GET", undefined], ["PUT", { rowsPerPage: 10 }]]) {
      const res = await anonymous.request(method, PATH, body);
      assert.deepEqual([res.status, code(res)], [401, "UNAUTHENTICATED"], method);
    }
    for (const header of ["Bearer jarc_abc", "Basic eDp5", ""]) {
      const res = await ana.request("GET", PATH, undefined, { headers: { Authorization: header } });
      assert.deepEqual([res.status, code(res)], [401, "UNAUTHENTICATED"], header);
    }
  });

  test("403 FABRIC_DATA_FORBIDDEN for a signed-in person who is not a Fabric reader (a JARC.Admin under open access included); nothing is stored", async () => {
    for (const [method, body] of [["GET", undefined], ["PUT", { rowsPerPage: 10 }]]) {
      const res = await cy.request(method, PATH, body);
      assert.deepEqual([res.status, code(res)], [403, "FABRIC_DATA_FORBIDDEN"], method);
      assert.equal(JSON.stringify(res.body).includes("rowsPerPage"), false);
    }
    assert.equal((await userDoc(cy)).preferences?.fabric, undefined);
  });

  test("an account still waiting for approval (Account Management enforced) can neither read nor change it, although it is on the Fabric readers list; once approved it can", async () => {
    const dee = await signedIn(people.dee);
    const users = env.app.dataLayer.repos.users, id = (await userDoc(dee))._id;
    // Not enforced (today's production setting): a listed reader uses it whatever the account says.
    assert.equal((await dee.request("GET", PATH)).status, 200);
    await users.collection.updateOne({ _id: id }, { $set: { account: { status: "pending", role: null, version: 1 } } });
    for (const [method, body] of [["GET", undefined], ["PUT", { rowsPerPage: 10 }], ["PUT", { rowsPerPage: null }]]) {
      const res = await dee.request(method, ENFORCED, body);
      assert.deepEqual([res.status, code(res)], [403, "ACCOUNT_PENDING"], method);
      assert.equal(JSON.stringify(res.body).includes("rowsPerPage"), false, "no preference, default or maximum in the refusal");
    }
    assert.equal((await userDoc(dee)).preferences?.fabric, undefined, "nothing was stored");
    // Approved: the same session reads and changes its own preference.
    await users.collection.updateOne({ _id: id }, { $set: { account: { status: "active", role: "VIEWER", version: 2 } } });
    assert.deepEqual((await dee.request("GET", ENFORCED)).body, { rowsPerPage: null, ...DEFAULTS });
    assert.deepEqual((await dee.request("PUT", ENFORCED, { rowsPerPage: 10 })).body, { rowsPerPage: 10, ...DEFAULTS });
    // Blocked: refused in every mode, and the session ends.
    await users.collection.updateOne({ _id: id }, { $set: { account: { status: "blocked", role: "VIEWER", version: 3 } } });
    const blocked = await dee.request("GET", ENFORCED);
    assert.deepEqual([blocked.status, code(blocked)], [403, "ACCOUNT_DISABLED"]);
    assert.equal((await dee.request("GET", ENFORCED)).status, 401);
  });

  test("a change needs the CSRF token and JARC's own origin; a refused change stores nothing", async () => {
    assert.equal((await ana.request("PUT", PATH, { rowsPerPage: 61 })).status, 200);
    const noToken = await ana.request("PUT", PATH, { rowsPerPage: 62 }, { csrf: null });
    assert.deepEqual([noToken.status, code(noToken)], [403, "CSRF_INVALID"]);
    const wrongToken = await ana.request("PUT", PATH, { rowsPerPage: 62 }, { csrf: "not-the-token" });
    assert.deepEqual([wrongToken.status, code(wrongToken)], [403, "CSRF_INVALID"]);
    const otherOrigin = await ana.request("PUT", PATH, { rowsPerPage: 62 }, { origin: "https://elsewhere.example" });
    assert.deepEqual([otherOrigin.status, code(otherOrigin)], [403, "CSRF_INVALID"]);
    const bensToken = await ana.request("PUT", PATH, { rowsPerPage: 62 }, { csrf: ben.csrf });
    assert.deepEqual([bensToken.status, code(bensToken)], [403, "CSRF_INVALID"]);
    assert.deepEqual((await ana.request("GET", PATH)).body, { rowsPerPage: 61, ...DEFAULTS });
  });

  test("only GET and PUT on the one path exist; it is not a dataset, and the Fabric API tokens' routes have no such path", async () => {
    for (const [method, path, body] of [["POST", PATH, { rowsPerPage: 10 }], ["DELETE", PATH, undefined], ["PATCH", PATH, { rowsPerPage: 10 }], ["GET", `${PATH}/ana`, undefined], ["PUT", `${PATH}/rowsPerPage`, { rowsPerPage: 10 }]]) {
      const res = await ana.request(method, path, body);
      assert.deepEqual([res.status, code(res)], [404, "NOT_FOUND"], `${method} ${path}`);
    }
    // The data router never sees "preferences" as a dataset name.
    for (const path of ["/api/v1/fabric/preferences/records", "/api/v1/fabric/preferences/schema"]) assert.equal((await ana.request("GET", path)).status, 404, path);
    // The data routes are still there after it.
    assert.equal((await ana.request("GET", "/api/v1/fabric/status")).status, 200);
    for (const method of ["GET", "PUT"]) {
      const res = await ana.request(method, "/api/v1/external/fabric/preferences", method === "PUT" ? { rowsPerPage: 10 } : undefined);
      assert.notEqual(res.status, 200, method);
      assert.equal(JSON.stringify(res.body ?? "").includes("rowsPerPage"), false);
    }
  });

  test("changes are rate-limited per person (30 a minute): a refused change answers 429, stores nothing and does not slow anyone else", async () => {
    let accepted = null, refused = null;
    for (let n = 1; n <= 40 && !refused; n += 1) {
      const res = await ben.request("PUT", PATH, { rowsPerPage: 1000 + n });
      if (res.status === 200) accepted = 1000 + n; else refused = res;
    }
    assert.ok(refused, "the limit is reached within 40 changes");
    assert.deepEqual([refused.status, code(refused)], [429, "RATE_LIMITED"]);
    assert.equal(refused.body.error.message, "Too many preference requests. Wait a few seconds and try again.");
    // Retry-After: the whole seconds until the oldest of the 30 changes leaves the minute; never a guess, never more than it.
    const wait = refused.headers.get("retry-after");
    assert.match(wait, /^\d+$/);
    assert.ok(Number(wait) >= 1 && Number(wait) <= 60, wait);
    assert.equal(refused.headers.get("cache-control"), "no-store");
    assert.ok(accepted >= 1001 && accepted <= 1030);
    assert.deepEqual((await ben.request("GET", PATH)).body, { rowsPerPage: accepted, ...DEFAULTS }, "reading is not limited by the writes, and the last accepted value stays");
    assert.equal((await ana.request("PUT", PATH, { rowsPerPage: 88 })).status, 200, "another person is not affected");
  });
});
