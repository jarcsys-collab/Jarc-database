// MINOR-4: the app's AUTOMATIC save retry (after reconnecting, at most RETRY_AUTO_MAX per failure) must not extend the idle
// session; the person's own Retry still does. The retry's requests are marked X-JARC-Background: 1, which the server already
// treats as "authenticated, not activity" for every method (auth/session.js). Nothing is replayed once the session has ended.
//   1. Browser files in a vm (no server): which requests carry the background mark, and that the mark never leaks.
//   2. Server (local test keys, fake MongoDB): a background WRITE is authenticated, CSRF-checked, refused after expiry, and
//      leaves the idle timeout alone; the same write without the mark extends it.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { loadBrowser } = require("./support/browser-model");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");

describe("MINOR-4 (browser files): automatic retries are sent as background requests", () => {
  // One adapter whose fetch records the background header of every request; `status` decides the answer.
  const setup = () => {
    const { window } = loadBrowser();
    const seen = [];
    let status = 200;
    const fetchImpl = async (url, init = {}) => {
      seen.push({ method: init.method, path: new URL(url, "http://jarc.invalid").pathname, background: init.headers?.["X-JARC-Background"] === "1" });
      return new Response(JSON.stringify(status === 200 ? { ok: true } : { error: { code: "SERVICE_UNAVAILABLE" } }), { status, headers: { "Content-Type": "application/json" } });
    };
    const adapter = new window.ResourceApiAdapter({ baseUrl: "http://jarc.invalid/api/v1", fetch: fetchImpl, timeoutMs: 2000 });
    // The real commitState; its sync stands in for the save's writes (one PATCH), so only the marking is under test.
    adapter.sync = async function () { await this.request("PATCH", "/records/r1", { values: { a: "1" } }); };
    return { window, adapter, seen, setStatus: (s) => { status = s; } };
  };
  const state = { data: { workspaces: [], members: [] }, user: {} };

  test("an automatic retry's writes are background; an ordinary save and a manual Retry are not", async () => {
    const { adapter, seen } = setup();
    await adapter.commitState({ op: "updateRecord", auto: true, retry: true }, state);
    await adapter.commitState({ op: "updateRecord", retry: true }, state); // manual Retry
    await adapter.commitState({ op: "updateRecord" }, state);            // an ordinary save
    assert.deepEqual(seen.map((r) => r.background), [true, false, false]);
  });

  test("the mark ends with the retry, also when it fails: the next ordinary request counts as activity", async () => {
    const { adapter, seen, setStatus } = setup();
    setStatus(503);
    await assert.rejects(adapter.commitState({ op: "updateRecord", auto: true, retry: true }, state));
    setStatus(200);
    await adapter.request("GET", "/workspaces");
    assert.deepEqual(seen.map((r) => r.background), [true, false]);
    assert.equal(adapter.autoCommit, false);
  });

  test("BoardModel.retryFailedSave: auto only when asked; a manual Retry after a failed automatic one is not marked", async () => {
    const { window } = loadBrowser();
    const model = Object.create(window.BoardModel.prototype), saved = [];
    model.adoptState = () => {}; model.save = (change) => { saved.push(change); return Promise.resolve(true); };
    model.failure = { text: "{}", history: [], change: { op: "updateRecord", recordId: "r1" } };
    model.retryFailedSave({ auto: true });
    model.failure = { text: "{}", history: [], change: saved[0] }; // the automatic retry failed too: its change is kept
    model.retryFailedSave();                                         // the person clicks Retry
    model.failure = null; model.retryFailedSave();                  // nothing failed: a plain save of the current state
    assert.equal(saved[0].auto, true); assert.equal(saved[0].retry, true);
    assert.equal("auto" in saved[1], false, "the manual Retry carries no automatic mark");
    assert.equal(saved[1].recordId, "r1");
    assert.equal("auto" in saved[2], false);
  });
});

describe("MINOR-4 (server): a background write is authenticated but is not activity", () => {
  let app, issuer, c, user, record;
  const idleOf = async () => (await app.db.collection("sessions").findOne({ userId: user._id })).idleExpiresAt.getTime();
  // The session last seen 5 minutes ago, with one minute left: a write that counts as activity moves the deadline ~30 min ahead.
  const age = () => app.db.collection("sessions").updateOne({ userId: user._id }, { $set: { lastSeenAt: new Date(Date.now() - 5 * 60 * 1000), idleExpiresAt: new Date(Date.now() + 60 * 1000) } });
  const patch = async (headers) => {
    const r = await c.request("PATCH", `/api/v1/records/${record.id}`, { expectedVersion: record.version, values: { serial: `S-${Date.now()}` } }, { headers });
    if (r.status === 200) record = r.body.record;
    return r;
  };
  before(async () => {
    issuer = await createTokenIssuer();
    app = await startEntraApp({ issuer });
    c = new SessionClient(app.url, app.entra.appOrigin);
    const person = issuer.person("Retry Writer", { admin: true });
    await c.signIn(person);
    user = await app.db.collection("users").findOne({ entraObjectId: person.oid });
    const ws = (await c.request("POST", "/api/v1/workspaces", { name: "Retry" })).body.workspace;
    const board = (await c.request("POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Retry board", columns: [{ key: "serial", label: "Item", type: "text", required: true }] })).body.board;
    record = (await c.request("POST", `/api/v1/boards/${board.id}/records`, { values: { serial: "S-0" } })).body.record;
  });
  after(async () => { await app.close(); });

  test("a background write is saved without extending the idle timeout; the same write by the person extends it", async () => {
    await age(); const before = await idleOf();
    assert.equal((await patch({ "X-JARC-Background": "1" })).status, 200, "the automatic retry is saved");
    assert.equal(await idleOf(), before, "and leaves the idle deadline alone");
    assert.equal((await patch({})).status, 200);
    assert.ok(await idleOf() > before + 25 * 60 * 1000, "a write by the person (manual Retry) extends it");
  });

  test("a background write still needs the CSRF token and is refused once the session has expired", async () => {
    const noCsrf = await fetch(`${app.url}/api/v1/records/${record.id}`, { method: "PATCH", headers: { "Content-Type": "application/json", "X-JARC-Background": "1", Origin: app.entra.appOrigin, Cookie: [...c.cookies].map(([k, v]) => `${k}=${v}`).join("; ") }, body: JSON.stringify({ expectedVersion: record.version, values: { serial: "S-x" } }) });
    assert.equal(noCsrf.status, 403, "CSRF is checked as for any write");
    await app.db.collection("sessions").updateOne({ userId: user._id }, { $set: { idleExpiresAt: new Date(Date.now() - 1000) } });
    assert.equal((await patch({ "X-JARC-Background": "1" })).status, 401, "after expiry the retry is refused, not replayed into a new session");
  });
});
