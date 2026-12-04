// External API x Connect: droppedLinks on PATCH (doc 42 §5, option A). When a key's PATCH sends back stored links whose linked
// records no longer exist, the EXISTING tolerant write (relations/record-links.js stageCells, the single writer) removes them and
// the answer says how many, per column it sent: { record, droppedLinks: { columnId: n } } (the session API's shape). Counts only; left out when nothing was removed and always while
// Connect is off. A key never learns anything about a Connect column whose linked board it can't read (it can't write that
// column: 403, and a cell it didn't send is never cleaned, so never counted).
// The real app with Entra sign-in on the fake MongoDB; `relations` is a ready stub, as in api-write-connect. Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FakeMongoClient } = require("./support/fake-mongo");

const KEY = crypto.randomBytes(32);
const WRITE = { enabled: true, ratePerMinute: 1000, maxBodyBytes: 32 * 1024 };
const serial = { key: "serial", label: "Item", type: "text", required: true };
const amount = { key: "amount", label: "Amount", type: "number" };
const READY = { status: () => ({ ok: true }) };

describe("external API x Connect: droppedLinks on PATCH", () => {
  let issuer, admin, fake, on, off, b;
  const ctx = {};
  const call = (app, secret, url, { method = "GET", body, headers = {} } = {}) => fetch(`${app.url}/api/v1/external${url}`, { method, headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json", ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
    .then(async (res) => { const text = await res.text(); return { status: res.status, body: text ? JSON.parse(text) : null, text }; });
  const patch = (app, secret, id, version, values) => call(app, secret, `/records/${id}`, { method: "PATCH", body: { expectedVersion: version, values } });
  const records = (app) => app.db.collection("records");
  const stored = (id) => records(on).findOne({ _id: new ObjectId(id) });
  // A linked record removed without its cleanup having reached this cell yet (a dead pointer, as the tolerant write expects).
  const vanish = (id) => records(on).deleteOne({ _id: new ObjectId(id) });
  const issue = async (wsId, boardIds) => {
    const res = await b.request("POST", "/api/v1/me/api-tokens", { name: `Synthetic key ${boardIds.length}`, workspaceId: wsId, boardIds, scopes: ["read", "records.write"], expiresAt: new Date(Date.now() + 30 * 86400000).toISOString() });
    assert.equal(res.status, 201, res.text);
    return res.body.secret;
  };
  const seed = async (board, name) => (await b.request("POST", `/api/v1/boards/${board.id}/records`, { values: { serial: name } })).body.record;
  // An order linked through the full key (both linked boards in it).
  const order = async (values) => {
    const res = await call(on, ctx.full, `/boards/${ctx.host.id}/records`, { method: "POST", body: { values: { serial: "Synthetic order", ...values } }, headers: { "Idempotency-Key": crypto.randomUUID() } });
    assert.equal(res.status, 201, res.text);
    assert.equal(res.body.droppedLinks, undefined, "a create never reports droppedLinks");
    return res.body.record;
  };

  before(async () => {
    issuer = await createTokenIssuer();
    admin = issuer.person("Synthetic Dropped Links Admin", { admin: true });
    fake = new FakeMongoClient();
    const apiTokens = { key: KEY, issuePerHour: 1000, maxActive: 1000, write: WRITE };
    on = await startEntraApp({ issuer, fake, apiTokens, features: { connectBoards: true }, relations: READY });
    off = await startEntraApp({ issuer, fake, apiTokens, features: { connectBoards: false } });
    for (const app of [on, off]) app.dataLayer.services.apiTokens.adminObjectIds = Object.freeze([admin.oid.toLowerCase()]);
    b = new SessionClient(on.url, on.entra.appOrigin);
    assert.equal((await b.signIn(admin)).status, 201);
    ctx.ws = (await b.request("POST", "/api/v1/workspaces", { name: "Synthetic Dropped Links" })).body.workspace.id;
    const boardOf = async (name, columns) => (await b.request("POST", `/api/v1/workspaces/${ctx.ws}/boards`, { name, columns })).body.board;
    ctx.target = await boardOf("Synthetic Suppliers", [serial]);
    ctx.hidden = await boardOf("Synthetic Hidden Suppliers", [serial]);
    ctx.host = await boardOf("Synthetic Purchases", [serial, amount]);
    for (const [key, t] of [["supplier", ctx.target], ["secretSupplier", ctx.hidden]]) {
      const version = (await b.request("GET", `/api/v1/boards/${ctx.host.id}`)).body.board.version;
      const res = await b.request("POST", `/api/v1/boards/${ctx.host.id}/columns`, { expectedVersion: version, column: { key, label: key, type: "connect", link: { boardId: t.id }, multiple: true } });
      assert.equal(res.status, 201, res.text);
    }
    ctx.full = await issue(ctx.ws, [ctx.host.id, ctx.target.id, ctx.hidden.id]);
    ctx.hostOnly = await issue(ctx.ws, [ctx.host.id, ctx.target.id]); // not the hidden board
  });
  after(async () => { await on?.close(); await off?.close(); });

  test("a PATCH sending back dead links → 200 with droppedLinks = N; the record no longer holds them", async () => {
    const [a, d1, d2] = [await seed(ctx.target, "Synthetic supplier A"), await seed(ctx.target, "Synthetic supplier D1"), await seed(ctx.target, "Synthetic supplier D2")];
    const rec = await order({ supplier: [a.id, d1.id, d2.id] });
    await vanish(d1.id); await vanish(d2.id);
    const res = await patch(on, ctx.full, rec.id, rec.version, { supplier: [a.id, d1.id, d2.id], amount: 5 });
    assert.equal(res.status, 200, `${res.text} ${JSON.stringify(on.logger.errors.slice(-3))}`);
    assert.deepEqual(Object.keys(res.body), ["record", "droppedLinks"]);
    assert.deepEqual(res.body.droppedLinks, { supplier: 2 });
    assert.deepEqual(res.body.record.values.supplier, [a.id]);
    assert.equal(res.body.record.values.amount, 5, "the rest of the PATCH is saved");
    const after = await stored(rec.id);
    assert.deepEqual(after.values.supplier, [a.id], "the dead links are gone from the stored cell");
    assert.equal(after.version, res.body.record.version);
  });

  test("a PATCH with no dead links → no droppedLinks field (the answer is unchanged)", async () => {
    const a = await seed(ctx.target, "Synthetic supplier live");
    const rec = await order({ supplier: [a.id] });
    const same = await patch(on, ctx.full, rec.id, rec.version, { supplier: [a.id] });
    assert.equal(same.status, 200, `${same.text} ${JSON.stringify(on.logger.errors.slice(-3))}`);
    assert.deepEqual(Object.keys(same.body), ["record"]);
    const other = await patch(on, ctx.full, rec.id, same.body.record.version, { amount: 9 });
    assert.equal(other.status, 200, `${other.text} ${JSON.stringify(on.logger.errors.slice(-3))}`);
    assert.deepEqual(Object.keys(other.body), ["record"]);
    assert.deepEqual((await stored(rec.id)).values.supplier, [a.id]);
  });

  test("a Connect cell the PATCH doesn't send is never cleaned or counted (the existing cleanup's scope is unchanged)", async () => {
    const [a, d] = [await seed(ctx.target, "Synthetic supplier keep"), await seed(ctx.target, "Synthetic supplier gone")];
    const rec = await order({ supplier: [a.id, d.id] });
    await vanish(d.id);
    const res = await patch(on, ctx.full, rec.id, rec.version, { amount: 1 });
    assert.equal(res.status, 200, `${res.text} ${JSON.stringify(on.logger.errors.slice(-3))}`);
    assert.deepEqual(Object.keys(res.body), ["record"]);
    assert.deepEqual((await stored(rec.id)).values.supplier, [a.id, d.id], "untouched cell kept as stored");
  });

  test("a key without access to the linked board: the count only, and only for columns it can read; nothing else leaks", async () => {
    const [a, d] = [await seed(ctx.target, "Synthetic supplier visible"), await seed(ctx.target, "Synthetic supplier visible gone")];
    const s = await seed(ctx.hidden, "Synthetic hidden supplier");
    const rec = await order({ supplier: [a.id, d.id], secretSupplier: [s.id] });
    await vanish(d.id); await vanish(s.id); // one dead link the narrower key can read, one it can't
    const secretWords = (text) => { assert.ok(!text.includes(s.id), "the hidden record's ID never appears"); assert.ok(!text.includes(ctx.hidden.id), "the hidden board's ID never appears"); assert.doesNotMatch(text, /Synthetic Hidden Suppliers|Synthetic hidden supplier|secretSupplier"\s*:\s*\[/); };

    // An edit of another column: 200, no count (the hidden cell isn't touched), the hidden cell redacted, its stored value intact.
    const edit = await patch(on, ctx.hostOnly, rec.id, rec.version, { amount: 2 });
    assert.equal(edit.status, 200, edit.text);
    assert.deepEqual(Object.keys(edit.body), ["record"]);
    assert.equal(edit.body.record.values.secretSupplier, null);
    assert.deepEqual(edit.body.record.restricted, ["secretSupplier"]);
    secretWords(edit.text);

    // Writing the hidden column is refused before anything is written: no count, no ID, no name.
    const sneaky = await patch(on, ctx.hostOnly, rec.id, edit.body.record.version, { secretSupplier: [s.id] });
    assert.ok(sneaky.status >= 400 && sneaky.status < 500, sneaky.text);
    assert.equal(sneaky.body.droppedLinks, undefined);
    secretWords(sneaky.text);
    assert.equal((await stored(rec.id)).version, edit.body.record.version, "nothing written");

    // Its own column: the count covers only that column (1), never the hidden one's dead link.
    const own = await patch(on, ctx.hostOnly, rec.id, edit.body.record.version, { supplier: [a.id, d.id] });
    assert.equal(own.status, 200, `${own.text} ${JSON.stringify(on.logger.errors.slice(-3))}`);
    assert.deepEqual(Object.keys(own.body), ["record", "droppedLinks"]);
    assert.deepEqual(own.body.droppedLinks, { supplier: 1 }, "only the column it sent and can read; never the hidden one");
    assert.ok(Object.values(own.body.droppedLinks).every(Number.isInteger), "counts only: no IDs or names");
    assert.equal(own.body.record.values.secretSupplier, null);
    secretWords(own.text);
    const after = await stored(rec.id);
    assert.deepEqual(after.values.supplier, [a.id]);
    assert.deepEqual(after.values.secretSupplier, [s.id], "the hidden column's stored value is untouched");
  });

  test("Connect switched off: unchanged behaviour (no droppedLinks; Connect values refused as before)", async () => {
    const [a, d] = [await seed(ctx.target, "Synthetic supplier off"), await seed(ctx.target, "Synthetic supplier off gone")];
    const rec = await order({ supplier: [a.id, d.id] });
    await vanish(d.id);
    const edit = await patch(off, ctx.full, rec.id, rec.version, { amount: 4 });
    assert.equal(edit.status, 200, edit.text);
    assert.deepEqual(Object.keys(edit.body), ["record"]);
    const link = await patch(off, ctx.full, rec.id, edit.body.record.version, { supplier: [a.id, d.id] });
    assert.deepEqual([link.status, link.body.error.code], [400, "UNSUPPORTED_COLUMN"], link.text);
    assert.equal(link.body.droppedLinks, undefined);
    assert.deepEqual((await stored(rec.id)).values.supplier, [a.id, d.id], "nothing removed while Connect is off");
  });

  test("API docs: the droppedLinks sentence appears only while Connect is on", () => {
    const vm = require("vm"), fs = require("fs"), path = require("path");
    const c = { window: {} };
    vm.createContext(c);
    vm.runInContext(`${fs.readFileSync(path.join(__dirname, "../../site/assets/ApiTokenDocs.js"), "utf8")};window.ApiTokenDocs = ApiTokenDocs;`, c);
    const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
    const docs = c.window.ApiTokenDocs;
    assert.match(docs.html(esc, "https://jarc.example.test", { connectOn: true }), /droppedLinks/);
    assert.doesNotMatch(docs.html(esc, "https://jarc.example.test", { connectOn: false }), /droppedLinks/);
  });
});
