// Fabric Data → API Management with encrypted key copies on (JARC_API_TOKEN_REVEAL_KEY): the REAL app (createApp with Fabric on,
// API tokens with a reveal key made here, Microsoft Entra sign-in with local test keys, JARC on its fake MongoDB, Fabric on
// tests/support/fabric-fake.js) in a headless Chrome/Edge, driving the real page (FabricApiPanel.js).
//   - a key's OWNER opens its Connection details and sees the full key, unmasked, on every open; it is gone when the dialog goes;
//   - another Fabric API administrator and an oversight administrator are not offered it and can't obtain it, also by calling
//     the route from the page: 404 / 403 API_KEY_OWNER_ONLY, never a value;
//   - an expired key carries an Expired label;
//   - a refused or rate-limited request (403, and the real 10-a-minute limit) leaves no earlier key in the page and says what
//     happened.
// Synthetic people and keys made here only; nothing leaves 127.0.0.1; no key is printed. Skipped without Chrome or Edge.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { ObjectId } = require("mongodb");
const { createApp } = require("../src/app");
const { createFabricData, fabricLimiter } = require("../src/fabric");
const { loadConfig } = require("../src/config");
const { MemoryStateRepository } = require("../src/repositories/memory-state-repository");
const { MongoConnection } = require("../src/db/connection");
const { ensureDatabase, COLLECTIONS } = require("../src/db/bootstrap");
const { createDataLayer } = require("../src/data-layer");
const { MemoryFileStore } = require("../src/files/file-store");
const { createEntraVerifier } = require("../src/auth/entra-token");
const { entraEnv } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FakeMongoClient } = require("./support/fake-mongo");
const { FabricFakeClient, inventoryRows, ID_ONLY } = require("./support/fabric-fake");
const { findBrowser, launch, freePort } = require("./support/headless-browser");

const BROWSER = findBrowser();
const DESKTOP = { width: 1440, height: 900 };
// A comparison whose values may be a key: as strict as assert.equal, but a failure reports only the message, never the values,
// so a synthetic key is never written to the test log.
const quietEqual = (actual, expected, message = "the values are equal (not printed: they may hold a key)") => assert.equal(actual === expected, true, message);
const KEYS_URL = "/api/v1/fabric/api-tokens";
// Every /api/v1/fabric request the page makes (method, path, status), to see whether the key was asked for at all.
const PROBE = `(() => {
  window.__calls = [];
  const of = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    const res = await of(input, init);
    if (url.includes("/api/v1/fabric")) window.__calls.push({ url: url.replace(/^https?:\\/\\/[^/]+/, ""), status: res.status, method: String((init && init.method) || "GET").toUpperCase() });
    return res;
  };
})();`;

describe("Fabric API Management: viewing your own key again (real app)", { skip: BROWSER ? false : "no Chrome or Edge installed", concurrency: false }, () => {
  let issuer, people, server, base, b, stack, app, db;
  let current = null;
  const q = JSON.stringify;
  const wait = (expr, ms = 10000) => b.waitFor(expr, ms);
  const has = (sel) => b.evaluate(`!!document.querySelector(${q(sel)})`);
  const text = (sel) => b.evaluate(`document.querySelector(${q(sel)})?.textContent || ""`);
  const click = (sel) => b.evaluate(`(() => { const el = document.querySelector(${q(sel)}); if (!el) return false; el.click(); return true; })()`);
  const json = async (expr) => JSON.parse(await b.evaluate(`JSON.stringify(${expr})`));
  const signIn = async (person) => {
    if (current === person) return;
    // Away from the app first: an open app would notice its session change under it.
    await b.open(`${base}/api/v1/health`, DESKTOP);
    const nonce = await b.evaluate(`fetch("/api/v1/auth/sign-in/start", { method: "POST" }).then((r) => r.json()).then((s) => s.nonce)`);
    const idToken = await person.idToken(nonce);
    assert.equal(await b.evaluate(`fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: ${q(idToken)} }) }).then((r) => r.status)`), 201, `sign-in ${person.name}`);
    current = person;
  };
  // A request from the page itself (its cookie, Origin and CSRF token): what a script in the signed-in page could send.
  const api = (method, url, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch(${q(url)}, { method: ${q(method)}, headers: { "Content-Type": "application/json", "X-CSRF-Token": csrfToken }, ${body === undefined ? "" : `body: ${q(JSON.stringify(body))},`} }); const text = await r.text(); let body = null; try { body = JSON.parse(text); } catch {} return JSON.stringify({ status: r.status, body, text }); })()`).then(JSON.parse);
  const userId = async () => (await api("GET", "/api/v1/me")).body.user.id;
  const createKey = async (name) => { const res = await api("POST", KEYS_URL, { name, scopes: ["fabric.sales.read"], expiresAt: new Date(Date.now() + 30 * 86400000).toISOString() }); assert.equal(res.status, 201, `create ${name}`); return { id: res.body.token.id, secret: res.body.secret }; };
  const tokens = () => db.collection(COLLECTIONS.apiTokens);
  const openKeys = async () => {
    await b.open(`${base}/fabric/api`, DESKTOP);
    assert.ok(await wait("!!document.querySelector('.app-shell')", 20000), "app loaded");
    assert.ok(await wait(`document.querySelector('#fabric-obj-api')?.getAttribute('aria-current') === 'page' && !!document.querySelector('[data-action="fabric-api-new"]')`, 15000), "API Management");
    assert.ok(await wait("!!document.querySelector('.fabric-api-tokens tbody tr') || !!document.querySelector('.fx-api__empty')", 10000), "the keys have loaded");
  };
  const detailsButton = (id) => `.fabric-api-tokens [data-action="fabric-api-details"][data-id="${id}"]`;
  const openDetails = async (id) => {
    assert.ok(await wait(`!!document.querySelector(${q(detailsButton(id))})`, 8000), "the key is listed");
    await click(detailsButton(id));
    assert.ok(await wait("!!document.querySelector('.fx-api-overlay .fx-api-dialog--wide')"), "the key's details open");
  };
  const closeDetails = async () => { await click('.fx-api-overlay .fx-dialog__foot [data-action="close-overlay"]'); assert.ok(await wait("!document.querySelector('.fx-api-overlay .fx-api-dialog--wide')", 4000), "the details close"); };
  const shownValue = () => b.evaluate(`document.querySelector("#fabric-api-shown-secret")?.value ?? null`);
  const arrives = () => wait(`document.querySelector("#fabric-api-shown-secret")?.value?.length > 0`, 8000);
  const secretCalls = async (id) => (await json("window.__calls || []")).filter((c) => c.method === "POST" && c.url === `${KEYS_URL}/${id}/secret`);
  // Is any of the key in the page: in a field's value, or anywhere in the document's HTML (the whole key or its secret part).
  const inPage = (secret) => b.evaluate(`(() => { const whole = ${q(secret)}, part = whole.slice(-43); const fields = [...document.querySelectorAll("input, textarea")].some((el) => (el.value || "").includes(part)); const html = document.documentElement.outerHTML; return fields || html.includes(whole) || html.includes(part); })()`);
  // Everything the page could have kept: web storage, cookies readable by the page, the address, and every IndexedDB store.
  const kept = () => b.evaluate(`(async () => {
    const out = [JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage), document.cookie, location.href])];
    const dbs = indexedDB.databases ? await indexedDB.databases() : [];
    for (const { name } of dbs) {
      if (!name) continue;
      const db = await new Promise((resolve, reject) => { const r = indexedDB.open(name); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
      for (const store of [...db.objectStoreNames]) {
        const rows = await new Promise((resolve) => { const r = db.transaction(store, "readonly").objectStore(store).getAll(); r.onsuccess = () => resolve(r.result); r.onerror = () => resolve([]); });
        try { out.push(JSON.stringify(rows)); } catch { out.push(String(rows.length)); }
      }
      db.close();
    }
    return out.join("\\n");
  })()`);
  const viewsOf = async (id) => (await db.collection(COLLECTIONS.apiTokenAudit).find({ tokenId: new ObjectId(id) }).toArray()).filter((e) => e.action === "token.secret_viewed").length;
  const keys = {};

  before(async () => {
    issuer = await createTokenIssuer();
    // All three are Fabric readers and Fabric API administrators; only Ove has oversight (lists everyone's keys).
    people = { owner: issuer.person("Fay Fabric"), admin: issuer.person("Nico Neighbour"), oversight: issuer.person("Ove Oversight") };
    const oids = (...ps) => ps.map((p) => p.oid).join(",");
    const port = await freePort();
    base = `http://localhost:${port}`;
    const entra = { ...issuer.config, redirectUri: `${base}/`, appOrigin: base };
    const everyone = oids(people.owner, people.admin, people.oversight);
    const config = loadConfig(entraEnv({ JARC_FEATURE_FABRIC_DATA: "true", FABRIC_MONGODB_URI: "mongodb://fabric.invalid", FABRIC_MONGODB_DB_NAME: "FabricTestDb", FABRIC_DATA_READER_OIDS: everyone, FABRIC_API_ADMIN_OIDS: everyone, FABRIC_API_OVERSIGHT_OIDS: oids(people.oversight) })).fabricData;
    stack = createFabricData({ config, logger: { warn() {}, error() {} }, createClient: () => new FabricFakeClient({ docs: [], indexes: ID_ONLY, inventory: { docs: inventoryRows(20) } }) });
    const fake = new FakeMongoClient();
    const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
    await connection.connect();
    await ensureDatabase(connection.db);
    db = connection.db;
    const dataLayer = createDataLayer({ connection, logger: { error() {} }, fileStore: new MemoryFileStore(), environment: "test" });
    app = createApp({
      repository: new MemoryStateRepository(), environment: "test", logger: { error() {}, warn() {} }, dataLayer,
      auth: { mode: "entra", entra, verify: createEntraVerifier({ ...entra, keySet: issuer.keySet }) },
      accessPolicy: "development_shared", betaOpenEditing: true,
      // The reveal key exists only in this process. The Fabric routes keep their real limit: 10 views a minute per person.
      apiTokens: { key: crypto.randomBytes(32), revealKey: crypto.randomBytes(32), adminObjectIds: [], issuePerHour: 1000, maxActive: 1000 },
      fabricData: { config, service: stack.service, values: stack.values, limiter: fabricLimiter({ perWindow: 100000 }) }
    });
    server = await new Promise((resolve) => { const s = app.listen(port, "127.0.0.1", () => resolve(s)); });
    b = await launch(BROWSER);
    await b.motionPreference("reduce");
    await b.send("Page.addScriptToEvaluateOnNewDocument", { source: PROBE });
    await signIn(people.owner);
    keys.viewable = await createKey("Synthetic viewable");
    keys.expiring = await createKey("Synthetic expiring");
    keys.refused = await createKey("Synthetic limited");
    await signIn(people.oversight);
    keys.overseers = await createKey("Synthetic overseer's own");
  });
  after(async () => { await b?.close(); app?.locals.realtime?.closeAll(); await new Promise((r) => (server ? server.close(r) : r())); await stack?.close(); });

  test("the owner sees the full key, unmasked, on every open; it is gone when the dialog closes and is never kept anywhere", async () => {
    const { id, secret } = keys.viewable;
    await signIn(people.owner);
    await openKeys();
    assert.equal(await inPage(secret), false, "the key list never holds the key");
    // Every way the dialog can go: Done, the ✕ in its head, and Escape.
    const closings = [["Done", () => click('.fx-api-overlay .fx-dialog__foot [data-action="close-overlay"]')], ["✕", () => click('.fx-api-overlay .fx-dialog__head [data-action="close-overlay"]')], ["Escape", () => b.evaluate(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`)]];
    for (const [round, close] of closings) {
      await openDetails(id);
      assert.ok(await arrives(), `open ${round}: the key arrives`);
      quietEqual(await shownValue(),secret, `open ${round}: the exact key`);
      const field = await json(`(() => { const el = document.querySelector("#fabric-api-shown-secret"), style = getComputedStyle(el); return { type: el.type, readOnly: el.readOnly, security: style.webkitTextSecurity || "none", visible: el.getBoundingClientRect().width > 0, copy: !document.querySelector('[data-action="fabric-api-copy-key"]').disabled }; })()`);
      assert.deepEqual(field, { type: "text", readOnly: true, security: "none", visible: true, copy: true }, `open ${round}: shown in full, not masked, with Copy`);
      assert.match(await text("#fabric-api-shown-note"), /you own this key/);
      assert.equal(await has("[data-key-expired]"), false, "a live key has no Expired label");
      // Only the field's value holds it: not the dialog's HTML text, an attribute, the address or any storage.
      assert.ok(!(await b.evaluate(`document.querySelector(".fx-api-overlay").outerHTML`)).includes(secret), `open ${round}: not in the HTML`);
      assert.ok(!(await kept()).includes(secret), `open ${round}: not in storage, cookies or the address`);
      // The field itself is kept in hand, to see that its value is cleared when it leaves the page (not only removed with it).
      await b.evaluate(`(() => { window.__shownKeyField = document.querySelector("#fabric-api-shown-secret"); return true; })()`);
      await close();
      assert.ok(await wait(`!document.querySelector(".fx-api-overlay .fx-api-dialog--wide")`, 4000), `${round}: the details close`);
      quietEqual(await shownValue(),null, `${round}: the field is gone`);
      assert.ok(await wait(`window.__shownKeyField && !window.__shownKeyField.isConnected && window.__shownKeyField.value === ""`, 2000), `${round}: and its value was cleared`);
      await b.evaluate(`(() => { delete window.__shownKeyField; return true; })()`);
      assert.equal(await inPage(secret), false, `${round}: nothing of it stays in the page`);
    }
    assert.ok(!(await kept()).includes(secret), "never stored");
    assert.equal((await secretCalls(id)).length, closings.length, "asked from the server on each open");
    assert.equal(await viewsOf(id), closings.length, "and audited each time");
  });

  test("an expired key is shown to its owner with an Expired label", async () => {
    const { id, secret } = keys.expiring;
    await tokens().updateOne({ _id: new ObjectId(id) }, { $set: { expiresAt: new Date(Date.now() - 60000) } });
    await signIn(people.owner);
    await openKeys();
    await openDetails(id);
    assert.ok(await arrives(), "the key arrives");
    quietEqual(await shownValue(),secret);
    assert.ok(await has("#fabric-api-shown [data-key-expired]"), "the label is beside the shown key");
    assert.match(await text("#fabric-api-shown [data-key-expired] .account-badge"), /^Expired$/);
    assert.match(await text("#fabric-api-shown [data-key-expired]"), /requests with it are refused/);
    assert.match(await text("#fabric-api-shown-note"), /has expired/);
    assert.match(await text(".fx-api-overlay .fx-dialog__body"), /no longer works \(Expired\)/);
    const stored = await tokens().findOne({ _id: new ObjectId(id) });
    assert.ok(stored.expiresAt < new Date() && stored.revokedAt === null, "viewing changed nothing on the key");
    assert.ok(!(await kept()).includes(secret));
    await closeDetails();
    assert.equal(await inPage(secret), false);
  });

  test("another Fabric API administrator and an oversight administrator are not offered the key and can't obtain it", async () => {
    const { id, secret } = keys.viewable;
    const viewsBefore = await viewsOf(id);
    // Another Fabric API administrator (no oversight): the key isn't even listed, and asking for it by its ID is a 404.
    await signIn(people.admin);
    await openKeys();
    assert.equal(await has(detailsButton(id)), false, "another administrator doesn't see the owner's key");
    const stranger = await api("POST", `${KEYS_URL}/${id}/secret`, {});
    assert.deepEqual([stranger.status, stranger.body?.error?.code], [404, "NOT_FOUND"]);
    assert.deepEqual(Object.keys(stranger.body), ["error"]);
    assert.ok(!stranger.text.includes(secret) && !stranger.text.includes(secret.slice(-43)), "no value");
    assert.equal(await inPage(secret), false);
    // Oversight: lists it and opens its details, which say it is its owner's alone and never ask for it.
    await signIn(people.oversight);
    await openKeys();
    await openDetails(id);
    assert.ok(await has('.fx-api-overlay [data-key-note="owner-only"]'), "it says only the owner can view it");
    assert.match(await text('.fx-api-overlay [data-key-note="owner-only"]'), /Only its owner can view this key/);
    assert.match(await text('.fx-api-overlay [data-key-note="owner-only"]'), /Fay Fabric/);
    assert.equal(await has("#fabric-api-shown-secret"), false, "no field for it");
    assert.equal(await has('[data-action="fabric-api-copy-key"]'), false, "and no Copy");
    assert.equal((await secretCalls(id)).length, 0, "the page never asks for another person's key");
    // Asked for directly from the page: refused, with no value.
    const refused = await api("POST", `${KEYS_URL}/${id}/secret`, {});
    assert.deepEqual([refused.status, refused.body?.error?.code], [403, "API_KEY_OWNER_ONLY"]);
    assert.deepEqual(Object.keys(refused.body), ["error"]);
    assert.ok(!refused.text.includes(secret) && !refused.text.includes(secret.slice(-43)), "no value");
    const got = await api("GET", `${KEYS_URL}/${id}/secret`);
    assert.equal(got.status, 404, "and there is no GET of it");
    assert.ok(!got.text.includes(secret.slice(-43)));
    assert.equal(await inPage(secret), false, "nothing of the key reached the page");
    assert.ok(!(await kept()).includes(secret));
    await closeDetails();
    assert.equal(await viewsOf(id), viewsBefore, "nothing was shown, so nothing was audited as viewed");
    // The overseer's own key is theirs to see.
    await openDetails(keys.overseers.id);
    assert.ok(await arrives(), "their own key arrives");
    quietEqual(await shownValue(),keys.overseers.secret);
    await closeDetails();
  });

  test("403 after the key was shown: reopening shows no earlier value and says only its owner can view it", async () => {
    const { id, secret } = keys.overseers;
    await signIn(people.oversight);
    await openKeys();
    await openDetails(id);
    assert.ok(await arrives(), "shown first");
    quietEqual(await shownValue(),secret);
    await closeDetails();
    // Meanwhile the key becomes someone else's (the page still lists it as this person's own, so it asks again).
    await signIn(people.owner);
    const ownerId = await userId();
    await signIn(people.oversight);
    await openKeys();
    const original = await tokens().findOne({ _id: new ObjectId(id) });
    await tokens().updateOne({ _id: original._id }, { $set: { ownerUserId: new ObjectId(ownerId) } });
    try {
      await openDetails(id);
      assert.ok(await wait(`!!document.querySelector('.fx-api-overlay [data-key-note="owner-only"]')`, 8000), "the refusal replaces the field");
      const calls = await secretCalls(id);
      assert.deepEqual(calls.map((c) => c.status), [403], "the page asked once and was refused");
      assert.match(await text('.fx-api-overlay [data-key-note="owner-only"]'), /Only its owner can view this key/);
      assert.doesNotMatch(await text('.fx-api-overlay [data-key-note="owner-only"]'), /couldn't be loaded|Try again in a minute/);
      assert.equal(await has("#fabric-api-shown-secret"), false, "no field left");
      assert.equal(await has('[data-action="fabric-api-copy-key"]'), false);
      assert.equal(await inPage(secret), false, "nothing of the key shown earlier is in the page");
      assert.ok(!(await kept()).includes(secret));
      await closeDetails();
    } finally { await tokens().updateOne({ _id: original._id }, { $set: { ownerUserId: original.ownerUserId } }); }
  });

  test("rate limited (the real limit of 10 a minute) after the key was shown: reopening shows no earlier value and says to try again in a minute", async () => {
    const { id, secret } = keys.refused;
    await signIn(people.owner);
    await openKeys();
    await openDetails(id);
    assert.ok(await arrives(), "shown first");
    quietEqual(await shownValue(),secret);
    await closeDetails();
    assert.equal(await inPage(secret), false);
    // Reach the limit with requests from the page itself, until one is refused.
    let limited = null;
    for (let i = 0; i < 14 && !limited; i += 1) { const res = await api("POST", `${KEYS_URL}/${id}/secret`, {}); if (res.status === 429) limited = res; else assert.equal(res.status, 200); }
    assert.ok(limited, "the limit was reached within 14 requests");
    assert.equal(limited.body?.error?.code, "RATE_LIMITED");
    assert.deepEqual(Object.keys(limited.body), ["error"]);
    assert.ok(!limited.text.includes(secret.slice(-43)), "a refused request carries nothing");
    const viewsBefore = await viewsOf(id), callsBefore = (await secretCalls(id)).length;
    await openDetails(id);
    assert.ok(await wait(`!!document.querySelector('.fx-api-overlay [data-key-note="rate_limited"]')`, 8000), "the rate-limit note replaces the field");
    assert.deepEqual((await secretCalls(id)).slice(callsBefore).map((c) => c.status), [429]);
    const note = await text('.fx-api-overlay [data-key-note="rate_limited"]');
    assert.match(note, /Too many views in the last minute/);
    assert.match(note, /Try again in a minute/);
    assert.match(note, /The key itself isn't affected/);
    assert.doesNotMatch(note, /can't be shown|revoked|couldn't open/);
    assert.equal(await has("#fabric-api-shown-secret"), false, "no field left");
    assert.equal(await has('[data-action="fabric-api-copy-key"]'), false);
    assert.equal(await inPage(secret), false, "nothing of the key shown earlier is in the page");
    assert.ok(!(await kept()).includes(secret));
    assert.equal(await viewsOf(id), viewsBefore, "a refused request shows nothing and audits no view");
    await closeDetails();
  });
});
