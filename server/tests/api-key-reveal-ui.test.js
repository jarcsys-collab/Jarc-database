// Developer → API Keys → Connection details with encrypted copies on (JARC_API_TOKEN_REVEAL_KEY; here JARC_TEST_API_REVEAL=1): the
// key's OWNER sees their own key, in full and unmasked, every time the details open; an older key says it can't be shown; another
// person's key is never offered; and the key is never written to browser storage, the address or the page's HTML text.
// The REAL app in a headless browser against the test Entra server (local test keys, fake MongoDB, synthetic data only).
// Skipped without Chrome or Edge.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { spawn } = require("child_process");
const { findBrowser, launch, freePort, waitForServer } = require("./support/headless-browser");

const BROWSER = findBrowser();
const DESKTOP = { width: 1440, height: 900 };
// A comparison whose values may be a key: as strict as assert.equal, but a failure reports only the message, never the values,
// so a synthetic key is never written to the test log.
const quietEqual = (actual, expected, message = "the values are equal (not printed: they may hold a key)") => assert.equal(actual === expected, true, message);
// Both are JARC API administrators (JARC_API_ADMIN_OIDS), so both may create keys and the second lists the first one's keys.
const OWNER = "0e7e7e7e-0000-4000-8000-0000000000d1", OTHER_ADMIN = "0e7e7e7e-0000-4000-8000-0000000000d2";
// In every page: each request for a key (POST …/api-tokens/:id/secret) is noted with its status, and window.__failKeyRequests
// makes the next ones fail as a lost connection does (fetch rejects before anything is sent).
const PROBE = `(() => {
  window.__keyCalls = [];
  const of = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    const asked = /\\/api-tokens\\/[0-9a-f]{24}\\/secret$/.test(url) && String((init && init.method) || "GET").toUpperCase() === "POST";
    if (asked && window.__failKeyRequests) { window.__keyCalls.push({ status: 0 }); throw new TypeError("Failed to fetch"); }
    const res = await of(input, init);
    if (asked) window.__keyCalls.push({ status: res.status });
    return res;
  };
})();`;
// What both suites below do in the page. `b` is read when called (it is launched in each suite's before()).
function pageTools(browser, baseUrl) {
  const b = () => browser(), q = JSON.stringify;
  const has = (sel) => b().evaluate(`!!document.querySelector(${q(sel)})`);
  const text = (sel) => b().evaluate(`document.querySelector(${q(sel)})?.textContent || ""`);
  const click = (sel) => b().evaluate(`(() => { const el = document.querySelector(${q(sel)}); if (!el) return false; el.click(); return true; })()`);
  const wait = (expr, ms = 10000) => b().waitFor(expr, ms);
  const signIn = (oid, name) => b().evaluate(`(async () => { const s = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=${oid}&name=${encodeURIComponent(name)}&email=${oid}@example.invalid&admin=1&nonce=" + encodeURIComponent(s.nonce))).json(); return (await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) })).status; })()`);
  const api = (method, p, body) => b().evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1" + ${q(p)}, { method: ${q(method)}, headers: { "Content-Type": "application/json", ...(csrfToken ? { "X-CSRF-Token": csrfToken } : {}) }, ${body === undefined ? "" : `body: ${q(JSON.stringify(body))},`} }); let json = null; try { json = await r.json(); } catch {} return { status: r.status, body: json }; })()`);
  const testConfig = (body) => b().evaluate(`(async () => (await fetch("/__test/config", { method: "POST", headers: { "Content-Type": "application/json" }, body: ${q(JSON.stringify(body))} })).status)()`);
  const openKeys = async () => {
    await b().open(`${baseUrl()}/`, DESKTOP);
    assert.ok(await wait("!!document.querySelector('.app-shell')", 15000), "app loaded");
    let open = false;
    for (let i = 0; i < 4 && !open; i += 1) {
      if (!(await has(".developer-window"))) { if (!(await has(".profile-popover"))) await click('[data-action="profile-menu"]'); await wait("!!document.querySelector('.profile-popover [data-action=\"developer\"]')", 2000); await click('.profile-popover [data-action="developer"]'); }
      open = await wait("!!document.querySelector('.developer-window #apitok-root')", 3000);
    }
    assert.ok(open, "Developer opens from the profile menu");
    await click('.developer-window .settings-nav [data-action="apitok-tab"][data-tab="tokens"]');
    assert.ok(await wait("!!document.querySelector('#apikey-list')"), "the keys have loaded");
  };
  const card = (id) => `#apikey-list [data-action="apitok-details"][data-id="${id}"]`;
  const openDetails = async (id) => {
    assert.ok(await wait(`!!document.querySelector(${q(card(id))})`, 8000), "the key's card is listed");
    await click(card(id));
    assert.ok(await wait("!!document.querySelector('.apikey-details')"), "Connection details open");
  };
  const done = async () => { await click('[data-action="apitok-conn-close"]'); assert.ok(await wait(`!document.querySelector(".apikey-details")`, 4000), "the details close"); };
  const shownValue = () => b().evaluate(`document.querySelector("#apikey-shown-secret")?.value ?? null`);
  const keyCalls = async () => JSON.parse(await b().evaluate(`JSON.stringify((window.__keyCalls || []).map((c) => c.status))`));
  // Is any of the key in the page: in a field's value, or anywhere in the document's HTML (the whole key or its secret part).
  const inPage = (secret) => b().evaluate(`(() => { const whole = ${q(secret)}, part = whole.slice(-43); const fields = [...document.querySelectorAll("input, textarea")].some((el) => (el.value || "").includes(part)); const html = document.documentElement.outerHTML; return fields || html.includes(whole) || html.includes(part); })()`);
  const stored = () => b().evaluate(`JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage), document.cookie, location.href])`);
  // The key is shown, the window is closed, then `breakIt` happens while the page still lists the key as before (the list is
  // not reloaded), and the details are opened again: the page asks once more, gets `status`, shows the note `kind` in place of
  // the field, and nothing of the key shown a moment ago is anywhere in the page.
  const failsOnReopen = async ({ id, secret }, breakIt, { status, kind, says, never = [] }) => {
    await openKeys();
    await openDetails(id);
    assert.ok(await wait(`document.querySelector("#apikey-shown-secret")?.value?.length > 0`, 8000), "shown first");
    quietEqual(await shownValue(),secret, "the exact key, before anything goes wrong");
    await done();
    assert.equal(await inPage(secret), false, "gone when the window closed");
    assert.ok(await wait(`!!document.querySelector(${q(card(id))})`, 8000), "back on the key list, which still shows the key");
    await breakIt();
    const asked = (await keyCalls()).length; // after breakIt: a test may ask for the key itself there (to reach the limit)
    await openDetails(id);
    assert.ok(await wait(`!!document.querySelector('.apikey-details [data-key-note="${kind}"]')`, 8000), `the "${kind}" note replaces the field (notes shown: ${await b().evaluate(`[...document.querySelectorAll(".apikey-details [data-key-note]")].map((el) => el.dataset.keyNote).join(",")`)})`);
    assert.deepEqual((await keyCalls()).slice(asked), [status], "the page asked once more and got this answer");
    const note = await text(`.apikey-details [data-key-note="${kind}"]`);
    for (const pattern of says) assert.match(note, pattern);
    for (const pattern of never) assert.doesNotMatch(note, pattern);
    assert.equal(await b().evaluate(`document.querySelectorAll(".apikey-details [data-key-note]").length`), 1, "one note, not two");
    assert.equal(await has("#apikey-shown-secret"), false, "no field is left to hold a value");
    assert.equal(await has('[data-action="apitok-copy-key"]'), false, "and no Copy");
    assert.equal(await inPage(secret), false, "nothing of the key shown earlier is in the page");
    assert.ok(!(await stored()).includes(secret.slice(-43)), "nor in storage, cookies or the address");
    await done();
    assert.equal(await inPage(secret), false);
  };
  return { has, text, click, wait, signIn, api, testConfig, openKeys, openDetails, done, shownValue, keyCalls, inPage, failsOnReopen };
}

describe("Viewing your own API key again (real app)", { skip: BROWSER ? false : "no Chrome or Edge installed", concurrency: false }, () => {
  let server, base, b;
  const keys = {};
  const q = JSON.stringify;
  const signIn = (oid, name) => b.evaluate(`(async () => { const s = await (await fetch("/api/v1/auth/sign-in/start", { method: "POST" })).json(); const { token } = await (await fetch("/__test/id-token?oid=${oid}&name=${encodeURIComponent(name)}&email=${oid}@example.invalid&admin=1&nonce=" + encodeURIComponent(s.nonce))).json(); return (await fetch("/api/v1/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: token }) })).status; })()`);
  const api = (method, p, body) => b.evaluate(`(async () => { const { csrfToken } = await (await fetch("/api/v1/auth/session")).json(); const r = await fetch("/api/v1" + ${q(p)}, { method: ${q(method)}, headers: { "Content-Type": "application/json", ...(csrfToken ? { "X-CSRF-Token": csrfToken } : {}) }, ${body === undefined ? "" : `body: ${q(JSON.stringify(body))},`} }); let json = null; try { json = await r.json(); } catch {} return { status: r.status, body: json }; })()`);
  const has = (sel) => b.evaluate(`!!document.querySelector(${q(sel)})`);
  const text = (sel) => b.evaluate(`document.querySelector(${q(sel)})?.textContent || ""`);
  const click = (sel) => b.evaluate(`(() => { const el = document.querySelector(${q(sel)}); if (!el) return false; el.click(); return true; })()`);
  const wait = (expr, ms = 10000) => b.waitFor(expr, ms);
  // { own: false }: someone who may have no keys of their own. My keys then has no list (it says "You have no API keys yet."),
  // so the page counts as loaded when its introduction is drawn; the caller switches to All keys and waits for the list there.
  const openKeys = async ({ own = true } = {}) => {
    await b.open(`${base}/`, DESKTOP);
    assert.ok(await wait("!!document.querySelector('.app-shell')", 15000), "app loaded");
    let open = false;
    for (let i = 0; i < 4 && !open; i += 1) {
      if (!(await has(".developer-window"))) { if (!(await has(".profile-popover"))) await click('[data-action="profile-menu"]'); await wait("!!document.querySelector('.profile-popover [data-action=\"developer\"]')", 2000); await click('.profile-popover [data-action="developer"]'); }
      open = await wait("!!document.querySelector('.developer-window #apitok-root')", 3000);
    }
    assert.ok(open, "Developer opens from the profile menu");
    await click('.developer-window .settings-nav [data-action="apitok-tab"][data-tab="tokens"]');
    assert.ok(await wait(`!!document.querySelector(${q(own ? "#apikey-list" : "#apitok-root .apitok-intro")})`), "the keys have loaded");
  };
  const openDetails = async (id) => {
    assert.ok(await wait(`!!document.querySelector('#apikey-list [data-action="apitok-details"][data-id="${id}"]')`, 8000), "the key's card is listed");
    await click(`#apikey-list [data-action="apitok-details"][data-id="${id}"]`);
    assert.ok(await wait("!!document.querySelector('.apikey-details')"), "Connection details open");
  };
  const shownValue = () => b.evaluate(`document.querySelector("#apikey-shown-secret")?.value ?? null`);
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
  // Views recorded for a key: API Activity shows repeated views as one row with a count.
  const viewsOf = async (id) => (await api("GET", "/me/api-tokens/activity")).body.items.filter((e) => e.action === "token.secret_viewed" && e.token?.id === id).reduce((sum, e) => sum + (e.count || 1), 0);
  const testConfig = (body) => b.evaluate(`(async () => (await fetch("/__test/config", { method: "POST", headers: { "Content-Type": "application/json" }, body: ${q(JSON.stringify(body))} })).status)()`);

  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    const proc = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port)], { stdio: "ignore", env: { ...process.env, JARC_TEST_API_TOKENS: "1", JARC_TEST_API_ADMINS: [OWNER, OTHER_ADMIN].join(","), JARC_TEST_API_REVEAL: "1" } });
    await waitForServer(base, { child: proc });
    server = { proc };
    b = await launch(BROWSER);
    await b.motionPreference("reduce");
    await b.send("Page.addScriptToEvaluateOnNewDocument", { source: PROBE });
    await b.open(`${base}/api/v1/health`, DESKTOP);
    // The second administrator signs in once first, so their account exists (a key is handed to it in one test below).
    assert.equal(await signIn(OTHER_ADMIN, "Ada Admin"), 201);
    assert.equal(await signIn(OWNER, "Olga Owner"), 201);
    const { workspace } = (await api("POST", "/workspaces", { name: "Synthetic Reveal" })).body;
    const { board } = (await api("POST", `/workspaces/${workspace.id}/boards`, { name: "Synthetic Board", columns: [{ key: "serial", label: "Item", type: "text", required: true }] })).body;
    const expiresAt = new Date(Date.now() + 30 * 86400000).toISOString();
    for (const [key, name] of [["viewable", "Viewable key"], ["older", "Older key"], ["expiring", "Expiring key"], ["revokedLater", "Revoked meanwhile"], ["damaged", "Damaged copy"], ["disowned", "Someone else's meanwhile"], ["removed", "Gone meanwhile"], ["offline", "Connection lost"]]) {
      const res = await api("POST", "/me/api-tokens", { name, workspaceId: workspace.id, boardIds: [board.id], scopes: ["read"], expiresAt });
      assert.equal(res.status, 201);
      keys[key] = { id: res.body.token.id, secret: res.body.secret };
    }
    // "Older key": as stored before encrypted copies existed (only its digest).
    assert.equal(await testConfig({ stripSealedCopy: keys.older.id }), 200);
  });
  after(async () => { await b?.close(); server?.proc?.kill(); });

  test("the owner sees the full key, unmasked, on every open; it is gone when the window closes and is never kept anywhere", async () => {
    const { id, secret } = keys.viewable;
    await openKeys();
    assert.ok(!(await b.evaluate("document.documentElement.outerHTML")).includes(secret), "the key list never holds the key");
    // Every way the window can close: Done, the ✕ in its head, and Escape.
    const closings = [["Done", () => click('[data-action="apitok-conn-close"]')], ["✕", () => click('.apikey-details .modal-head [data-action="close-overlay"]')], ["Escape", () => b.evaluate(`document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`)]];
    for (const [round, close] of closings) {
      await openKeys(); // ✕ and Escape close the Developer window too: start from the key list each time
      await openDetails(id);
      assert.ok(await wait(`document.querySelector("#apikey-shown-secret")?.value?.length > 0`, 8000), `open ${round}: the key arrives`);
      quietEqual(await shownValue(),secret, `open ${round}: the exact key`);
      const field = await b.evaluate(`(() => { const el = document.querySelector("#apikey-shown-secret"), style = getComputedStyle(el); return { type: el.type, readOnly: el.readOnly, security: style.webkitTextSecurity || "none", visible: el.getBoundingClientRect().width > 0, copy: !document.querySelector('[data-action="apitok-copy-key"]').disabled }; })()`);
      assert.deepEqual(field, { type: "text", readOnly: true, security: "none", visible: true, copy: true }, `open ${round}: shown in full, not masked, with Copy`);
      assert.match(await text("#apikey-shown-note"), /you own this key/);
      // Only the field's value holds it: not the dialog's HTML text, an attribute, the address or any storage.
      assert.ok(!(await b.evaluate(`document.querySelector(".apikey-details").outerHTML`)).includes(secret), `open ${round}: not in the HTML`);
      assert.ok(!(await kept()).includes(secret), `open ${round}: not in storage, cookies or the address`);
      // The field itself is kept in hand, to see that its value is cleared when it leaves the page (not only removed with it).
      await b.evaluate(`(() => { window.__shownKeyField = document.querySelector("#apikey-shown-secret"); return true; })()`);
      await close();
      assert.ok(await wait(`!document.querySelector(".apikey-details")`, 4000), `${round}: the details close`);
      quietEqual(await shownValue(),null, `${round}: the field is gone`);
      assert.ok(await wait(`window.__shownKeyField && !window.__shownKeyField.isConnected && window.__shownKeyField.value === ""`, 2000), `${round}: and its value was cleared`);
      await b.evaluate(`(() => { delete window.__shownKeyField; return true; })()`);
      assert.ok(!(await b.evaluate("document.documentElement.outerHTML")).includes(secret), `${round}: nothing of it stays in the page`);
    }
    assert.ok(!(await kept()).includes(secret), "never stored");
    assert.equal(await viewsOf(id), closings.length, "asked from the server on each open, and audited each time");
  });

  test("an expired key is shown to its owner with an Expired label, and stays refused", async () => {
    const { id, secret } = keys.expiring;
    assert.equal(await testConfig({ expireApiKey: id }), 200);
    await openKeys();
    await openDetails(id);
    assert.ok(await wait(`document.querySelector("#apikey-shown-secret")?.value?.length > 0`, 8000), "the key arrives");
    quietEqual(await shownValue(),secret);
    assert.ok(await has("#apikey-shown [data-key-expired]"), "the label is beside the shown key");
    assert.match(await text("#apikey-shown [data-key-expired] .account-badge"), /^Expired$/);
    assert.match(await text("#apikey-shown [data-key-expired]"), /requests with it are refused/);
    assert.match(await text("#apikey-shown-note"), /has expired/);
    assert.match(await text(".apikey-details .apikey-review"), /Expired/);
    const used = await b.evaluate(`(async () => { const r = await fetch("/api/v1/external/me", { credentials: "omit", headers: { Authorization: "Bearer " + document.querySelector("#apikey-shown-secret").value } }); let body = null; try { body = await r.json(); } catch {} return { status: r.status, code: body?.error?.code }; })()`);
    assert.deepEqual(used, { status: 401, code: "TOKEN_EXPIRED" }, "viewing it didn't make it usable");
    assert.ok(!(await kept()).includes(secret));
    await click('[data-action="apitok-conn-close"]');
    // A live key has no such label.
    await openDetails(keys.viewable.id);
    assert.ok(await wait(`document.querySelector("#apikey-shown-secret")?.value?.length > 0`, 8000));
    assert.equal(await has("[data-key-expired]"), false);
    await click('[data-action="apitok-conn-close"]');
  });

  test("a key created before encrypted copies says plainly that it can't be shown and keeps working", async () => {
    await openKeys();
    await openDetails(keys.older.id);
    assert.ok(await wait(`!!document.querySelector('.apikey-details [data-key-note="created_before_storage"]')`, 8000), "the explanation replaces the field");
    const note = await text('.apikey-details [data-key-note="created_before_storage"]');
    assert.match(note, /can't be shown/);
    assert.match(note, /one-way digest/);
    assert.match(note, /keeps working/);
    assert.match(note, /your choice/);
    assert.equal(await has("#apikey-shown-secret"), false);
    assert.equal(await has('[data-action="apitok-copy-key"]'), false);
    assert.equal(await viewsOf(keys.older.id), 0);
    await click('[data-action="apitok-conn-close"]');
  });

  // A request for the key that fails AFTER the key was shown once: the earlier value is nowhere, and the page says what happened.
  describe("when the next request for the key fails", () => {
    const tools = pageTools(() => b, () => base);

    test("revoked meanwhile (in another tab): no earlier value, and it says the key was revoked", async () => {
      const key = keys.revokedLater;
      await tools.failsOnReopen(key, async () => {
        const revoked = await api("POST", `/me/api-tokens/${key.id}/revoke`, {});
        assert.deepEqual([revoked.status, revoked.body?.token?.status], [200, "revoked"]);
      }, { status: 200, kind: "revoked", says: [/This key was revoked, so it can't be shown/, /It no longer works/], never: [/couldn't be loaded/, /Try again in a minute/] });
      const used = await b.evaluate(`(async () => (await fetch("/api/v1/external/me", { credentials: "omit", headers: { Authorization: "Bearer " + ${q(key.secret)} } })).status)()`);
      assert.equal(used, 401, "and the key itself is refused");
    });

    test("the stored copy can no longer be opened: no earlier value, and it says so without calling the key lost", async () => {
      const key = keys.damaged;
      await tools.failsOnReopen(key, async () => { assert.equal(await testConfig({ damageSealedCopy: key.id }), 200); },
        { status: 200, kind: "unreadable", says: [/JARC couldn't open the stored copy of this key/, /The key itself keeps working/], never: [/revoked/, /Try again in a minute/] });
      const used = await b.evaluate(`(async () => (await fetch("/api/v1/external/me", { credentials: "omit", headers: { Authorization: "Bearer " + ${q(key.secret)} } })).status)()`);
      assert.equal(used, 200, "the key keeps working, as the note says");
    });

    test("403 API_KEY_OWNER_ONLY (the key is someone else's now): no earlier value, and it says only its owner can view it", async () => {
      const key = keys.disowned;
      await tools.failsOnReopen(key, async () => { assert.equal(await testConfig({ disownApiKey: key.id, toEmail: `${OTHER_ADMIN}@example.invalid` }), 200); },
        { status: 403, kind: "owner-only", says: [/Only its owner can view this key/], never: [/couldn't be loaded/, /Try again in a minute/, /revoked/] });
    });

    test("404 (the key is gone): no earlier value, and it says the key no longer exists or isn't yours", async () => {
      const key = keys.removed;
      await tools.failsOnReopen(key, async () => { assert.equal(await testConfig({ removeApiKey: key.id }), 200); },
        { status: 404, kind: "not_found", says: [/This key can't be shown/, /no longer exists, or it isn't one of your keys/], never: [/Try again in a minute/, /revoked/, /couldn't open/] });
    });

    test("the connection is lost: no earlier value, and it says the server can't be reached", async () => {
      const key = keys.offline;
      try {
        await tools.failsOnReopen(key, async () => { await b.evaluate(`(() => { window.__failKeyRequests = true; return true; })()`); },
          { status: 0, kind: "offline", says: [/Can't reach the JARC server/, /Check your connection/, /The key itself isn't affected/], never: [/revoked/, /can't be shown/, /Try again in a minute/] });
      } finally { await b.evaluate(`(() => { window.__failKeyRequests = false; return true; })()`); }
      // With the connection back, the same key is shown again.
      await openDetails(key.id);
      assert.ok(await wait(`document.querySelector("#apikey-shown-secret")?.value?.length > 0`, 8000), "shown again once the server answers");
      quietEqual(await shownValue(),key.secret);
      await click('[data-action="apitok-conn-close"]');
    });
  });

  test("another person's key is never offered, even to an API administrator who lists it", async () => {
    // Leave the first person's open app before the next person signs in (as the other UI tests do): an app that is still open
    // would notice its session change under it and sign out, and the next page load would then show the sign-in screen.
    await b.open(`${base}/api/v1/health`, DESKTOP);
    assert.equal(await signIn(OTHER_ADMIN, "Ada Admin"), 201);
    assert.equal(await b.evaluate(`fetch("/api/v1/me").then((r) => r.status)`), 200, "the second person is signed in");
    await openKeys({ own: false });
    assert.ok(await click('#apitok-root [data-action="apitok-keys-view"][data-view="all"]'), "an API administrator has All keys");
    await openDetails(keys.viewable.id);
    assert.ok(await has('.apikey-details [data-key-note="owner-only"]'), "it says only the owner can view it");
    assert.match(await text('.apikey-details [data-key-note="owner-only"]'), /Only its owner can view this key/);
    assert.equal(await has("#apikey-shown-secret"), false);
    assert.equal(await b.evaluate(`(window.__keyCalls || []).length`), 0, "the page never asks for another person's key");
    const refused = await api("POST", `/me/api-tokens/${keys.viewable.id}/secret`, {});
    assert.deepEqual([refused.status, refused.body?.error?.code], [403, "API_KEY_OWNER_ONLY"]);
    assert.ok(!JSON.stringify(refused.body).includes(keys.viewable.secret));
    assert.ok(!(await b.evaluate("document.documentElement.outerHTML")).includes(keys.viewable.secret));
    await click('[data-action="apitok-conn-close"]');
    // The key that was handed to this person in the database (the 403 test above): the list calls it theirs, so the page asks,
    // and the copy, which is bound to the person it was made for, doesn't open for them.
    assert.ok(await wait(`!!document.querySelector('#apikey-list [data-action="apitok-details"][data-id="${keys.disowned.id}"]')`, 8000), "back on the key list");
    await openDetails(keys.disowned.id);
    assert.ok(await wait(`!!document.querySelector('.apikey-details [data-key-note="unreadable"]')`, 8000), "a key moved to another person can't be shown to them");
    assert.equal(await has("#apikey-shown-secret"), false);
    assert.ok(!(await b.evaluate("document.documentElement.outerHTML")).includes(keys.disowned.secret.slice(-43)));
    await click('[data-action="apitok-conn-close"]');
  });
});

// The real limiter, set low for this server (JARC_TEST_API_VIEW_LIMIT=3; production: 10 a minute per person).
describe("Viewing your own API key again: rate limited (real app)", { skip: BROWSER ? false : "no Chrome or Edge installed", concurrency: false }, () => {
  let server, base, b, key;
  const tools = pageTools(() => b, () => base);

  before(async () => {
    const port = await freePort();
    base = `http://localhost:${port}`;
    const proc = spawn(process.execPath, [path.join(__dirname, "support", "entra-server.js"), String(port)], { stdio: "ignore", env: { ...process.env, JARC_TEST_API_TOKENS: "1", JARC_TEST_API_ADMINS: OWNER, JARC_TEST_API_REVEAL: "1", JARC_TEST_API_VIEW_LIMIT: "3" } });
    await waitForServer(base, { child: proc });
    server = { proc };
    b = await launch(BROWSER);
    await b.motionPreference("reduce");
    await b.send("Page.addScriptToEvaluateOnNewDocument", { source: PROBE });
    await b.open(`${base}/api/v1/health`, DESKTOP);
    assert.equal(await tools.signIn(OWNER, "Olga Owner"), 201);
    const { workspace } = (await tools.api("POST", "/workspaces", { name: "Synthetic Limit" })).body;
    const { board } = (await tools.api("POST", `/workspaces/${workspace.id}/boards`, { name: "Synthetic Board", columns: [{ key: "serial", label: "Item", type: "text", required: true }] })).body;
    const res = await tools.api("POST", "/me/api-tokens", { name: "Limited key", workspaceId: workspace.id, boardIds: [board.id], scopes: ["read"], expiresAt: new Date(Date.now() + 30 * 86400000).toISOString() });
    assert.equal(res.status, 201);
    key = { id: res.body.token.id, secret: res.body.secret };
  });
  after(async () => { await b?.close(); server?.proc?.kill(); });

  test("429 after the key was shown: no earlier value, and it says to try again in a minute (not that the key can't be shown)", async () => {
    let limited = null;
    await tools.failsOnReopen(key, async () => {
      // The first open used one view; requests from the page itself use the rest, until one is refused.
      for (let i = 0; i < 6 && !limited; i += 1) {
        const res = await tools.api("POST", `/me/api-tokens/${key.id}/secret`, {});
        if (res.status === 429) limited = res; else assert.deepEqual([res.status, res.body?.available], [200, true]);
      }
      assert.ok(limited, "the limit was reached");
      assert.equal(limited.body?.error?.code, "RATE_LIMITED");
      assert.deepEqual(Object.keys(limited.body), ["error"], "a refused request carries nothing");
    }, { status: 429, kind: "rate_limited", says: [/Too many views in the last minute/, /Try again in a minute/, /The key itself isn't affected/], never: [/can't be shown/, /revoked/, /couldn't open/, /no longer exists/] });
    const used = await b.evaluate(`(async () => (await fetch("/api/v1/external/me", { credentials: "omit", headers: { Authorization: "Bearer " + ${JSON.stringify(key.secret)} } })).status)()`);
    assert.equal(used, 200, "the key itself keeps working, as the note says");
  });
});
