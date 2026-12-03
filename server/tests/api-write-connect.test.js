// External API (production 629315f writes) x Connect (R7 integration). A key writes a Connect cell only while Connect is on and only
// to a board the key also covers; it reads a Connect cell only when the linked board is in the key (else null + restricted, no IDs
// and no count). With the record link index ready, an API link write goes through the same single writer as the session API
// (services/record-writes.js connectLinkWriter): the recordLinks rows are written in the record's own transaction. Archived target
// boards take no NEW link (C3.0-b), as for the session API. Connect is never counted by the R4 write guard.
// The real app with Entra sign-in on the fake MongoDB; `relations` is a ready stub (the real check needs a replica set). Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FakeMongoClient } = require("./support/fake-mongo");
const { COLLECTION: LINKS } = require("../src/relations/record-links");

const KEY = crypto.randomBytes(32);
const WRITE = { enabled: true, ratePerMinute: 1000, maxBodyBytes: 32 * 1024 };
const serial = { key: "serial", label: "Item", type: "text", required: true };
const amount = { key: "amount", label: "Amount", type: "number" };
const READY = { status: () => ({ ok: true }) };

describe("external API x Connect", () => {
  let issuer, admin, fake, on, off;
  const ctx = {};
  const call = (app, secret, url, { method = "GET", body, headers = {} } = {}) => fetch(`${app.url}/api/v1/external${url}`, { method, headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json", ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
    .then(async (res) => { const text = await res.text(); return { status: res.status, body: text ? JSON.parse(text) : null, text }; });
  const create = (app, secret, boardId, values) => call(app, secret, `/boards/${boardId}/records`, { method: "POST", body: { values }, headers: { "Idempotency-Key": crypto.randomUUID() } });
  const records = (app) => app.db.collection("records");
  const issue = async (browser, wsId, boardIds) => {
    const res = await browser.request("POST", "/api/v1/me/api-tokens", { name: `Synthetic key ${boardIds.length}`, workspaceId: wsId, boardIds, scopes: ["read", "records.write"], expiresAt: new Date(Date.now() + 30 * 86400000).toISOString() });
    assert.equal(res.status, 201, res.text);
    return res.body.secret;
  };
  const browserOn = async (app) => { const b = new SessionClient(app.url, app.entra.appOrigin); assert.equal((await b.signIn(admin)).status, 201); b.app = app; return b; };

  before(async () => {
    issuer = await createTokenIssuer();
    admin = issuer.person("Synthetic Connect API Admin", { admin: true });
    fake = new FakeMongoClient();
    const apiTokens = { key: KEY, issuePerHour: 1000, maxActive: 1000, write: WRITE };
    on = await startEntraApp({ issuer, fake, apiTokens, features: { connectBoards: true }, relations: READY });
    off = await startEntraApp({ issuer, fake, apiTokens, features: { connectBoards: false } });
    for (const app of [on, off]) app.dataLayer.services.apiTokens.adminObjectIds = Object.freeze([admin.oid.toLowerCase()]);
    const b = await browserOn(on);
    ctx.ws = (await b.request("POST", "/api/v1/workspaces", { name: "Synthetic Connect API" })).body.workspace.id;
    const boardOf = async (name, columns) => (await b.request("POST", `/api/v1/workspaces/${ctx.ws}/boards`, { name, columns })).body.board;
    ctx.target = await boardOf("Synthetic Clients", [serial]);
    ctx.hidden = await boardOf("Synthetic Hidden Clients", [serial]);
    ctx.host = await boardOf("Synthetic Orders", [serial, amount]);
    for (const [key, t] of [["client", ctx.target], ["secretClient", ctx.hidden]]) {
      const version = (await b.request("GET", `/api/v1/boards/${ctx.host.id}`)).body.board.version;
      const res = await b.request("POST", `/api/v1/boards/${ctx.host.id}/columns`, { expectedVersion: version, column: { key, label: key, type: "connect", link: { boardId: t.id }, multiple: true } });
      assert.equal(res.status, 201, res.text);
    }
    const seed = async (board, name) => (await b.request("POST", `/api/v1/boards/${board.id}/records`, { values: { serial: name } })).body.record;
    ctx.client = await seed(ctx.target, "Synthetic client A");
    ctx.secretRec = await seed(ctx.hidden, "Synthetic hidden client");
    ctx.full = await issue(b, ctx.ws, [ctx.host.id, ctx.target.id, ctx.hidden.id]);
    ctx.hostOnly = await issue(b, ctx.ws, [ctx.host.id, ctx.target.id]); // not the hidden board
  });
  after(async () => { await on?.close(); await off?.close(); });

  test("Connect OFF: a key can't write a Connect cell (400 UNSUPPORTED_COLUMN, nothing written)", async () => {
    const before = await records(off).countDocuments({ boardId: new ObjectId(ctx.host.id) });
    const res = await create(off, ctx.full, ctx.host.id, { serial: "Synthetic off", client: [ctx.client.id] });
    assert.deepEqual([res.status, res.body.error.code], [400, "UNSUPPORTED_COLUMN"], res.text);
    assert.equal(await records(off).countDocuments({ boardId: new ObjectId(ctx.host.id) }), before);
  });

  test("Connect ON: a key covering both boards writes a link; the single writer adds its recordLinks row in the same write", async () => {
    // The single writer is the app's RecordLinkService (R4 gate): its stageCells runs inside the record's transaction.
    const links = on.app.locals.recordLinks;
    assert.ok(links, "Connect on + index ready: the app attached its RecordLinkService");
    assert.equal(links.gate, require("../src/conversion/write-guard").boardGate, "G-1: its gate is R4's per-board queue");
    const staged = [], stage = links.stageCells;
    links.stageCells = function (...args) { staged.push(Boolean(args[2]?.session)); return stage.apply(this, args); };
    let res;
    try { res = await create(on, ctx.full, ctx.host.id, { serial: "Synthetic linked order", client: [ctx.client.id] }); }
    finally { links.stageCells = stage; }
    assert.equal(res.status, 201, res.text);
    assert.deepEqual(staged, [true], "the API create staged its links once, in a session (single writer)");
    assert.deepEqual(res.body.record.values.client, [ctx.client.id]);
    const rows = await on.db.collection(LINKS).find({}).toArray();
    assert.ok(rows.some((r) => JSON.stringify(r).includes(res.body.record.id) && JSON.stringify(r).includes(ctx.client.id)), `recordLinks row for the API link: ${JSON.stringify(rows)}`);
    const stored = await records(on).findOne({ _id: new ObjectId(res.body.record.id) });
    const writes = (await on.db.collection("boards").findOne({ _id: new ObjectId(ctx.host.id) })).columnMeta?.client?.writes;
    assert.equal(writes, undefined, "a Connect cell is never counted by the R4 write guard");
    ctx.linked = stored;
  });

  test("Connect ON: linking a record of a board OUTSIDE the key is refused, nothing written, no name or count disclosed", async () => {
    const before = await records(on).countDocuments({ boardId: new ObjectId(ctx.host.id) });
    const res = await create(on, ctx.hostOnly, ctx.host.id, { serial: "Synthetic sneaky", secretClient: [ctx.secretRec.id] });
    assert.ok(res.status >= 400 && res.status < 500, res.text);
    assert.doesNotMatch(res.text, /Synthetic Hidden Clients|Synthetic hidden client/);
    assert.equal(await records(on).countDocuments({ boardId: new ObjectId(ctx.host.id) }), before, "nothing written");
    const patch = await call(on, ctx.hostOnly, `/records/${ctx.linked._id}`, { method: "PATCH", body: { expectedVersion: ctx.linked.version, values: { secretClient: [ctx.secretRec.id] } } });
    assert.ok(patch.status >= 400 && patch.status < 500, patch.text);
    assert.equal((await records(on).findOne({ _id: ctx.linked._id })).version, ctx.linked.version, "nothing written");
  });

  test("reads: a Connect cell whose linked board is outside the key is null + restricted (no IDs, no count), on every read route", async () => {
    // Give the linked record a hidden link through the full key first.
    const full = await call(on, ctx.full, `/records/${ctx.linked._id}`, { method: "PATCH", body: { expectedVersion: ctx.linked.version, values: { secretClient: [ctx.secretRec.id] } } });
    assert.equal(full.status, 200, full.text);
    assert.deepEqual(full.body.record.values.secretClient, [ctx.secretRec.id], "the full key sees its own link");
    const id = ctx.linked._id.toHexString();
    const one = await call(on, ctx.hostOnly, `/records/${id}`);
    assert.equal(one.status, 200, one.text);
    assert.equal(one.body.record.values.secretClient, null);
    assert.deepEqual(one.body.record.restricted, ["secretClient"]);
    assert.deepEqual(one.body.record.values.client, [ctx.client.id], "a linked board inside the key is returned");
    const list = await call(on, ctx.hostOnly, `/boards/${ctx.host.id}/records`);
    const cell = await call(on, ctx.hostOnly, `/boards/${ctx.host.id}/records/${id}/columns/secretClient`);
    const values = await call(on, ctx.hostOnly, `/boards/${ctx.host.id}/columns/secretClient/values`);
    assert.equal(cell.body.value.value, null); assert.equal(cell.body.value.restricted, true);
    for (const res of [one, list, cell, values]) {
      assert.equal(res.status, 200, res.text);
      assert.ok(!res.text.includes(ctx.secretRec.id), "the hidden record's ID never appears");
      assert.doesNotMatch(res.text, /Synthetic hidden client/);
    }
    // A write answer through the narrower key is redacted the same way.
    const now = await records(on).findOne({ _id: ctx.linked._id });
    const edit = await call(on, ctx.hostOnly, `/records/${id}`, { method: "PATCH", body: { expectedVersion: now.version, values: { amount: 3 } } });
    assert.equal(edit.status, 200, edit.text);
    assert.equal(edit.body.record.values.secretClient, null);
    assert.ok(!edit.text.includes(ctx.secretRec.id));
    assert.deepEqual((await records(on).findOne({ _id: ctx.linked._id })).values.secretClient, [ctx.secretRec.id], "the stored link is untouched by a narrower key's edit");
  });

  test("Connect ON: no NEW link to a record on an archived board through a key (C3.0-b, as for the session API)", async () => {
    const b = await browserOn(on);
    const t = (await b.request("GET", `/api/v1/boards/${ctx.target.id}`)).body.board;
    const arch = await b.request("PATCH", `/api/v1/boards/${ctx.target.id}`, { archived: true, expectedVersion: t.version });
    assert.equal(arch.status, 200, arch.text);
    try {
      const before = await records(on).countDocuments({ boardId: new ObjectId(ctx.host.id) });
      const res = await create(on, ctx.full, ctx.host.id, { serial: "Synthetic to archived", client: [ctx.client.id] });
      assert.deepEqual([res.status, res.body?.error?.code, res.body?.error?.details?.reason, res.body?.error?.details?.column], [400, "VALIDATION_ERROR", "connect-archived", "client"], res.text);
      assert.equal(await records(on).countDocuments({ boardId: new ObjectId(ctx.host.id) }), before);
    } finally {
      const now = (await b.request("GET", `/api/v1/boards/${ctx.target.id}?includeArchived=true`)).body.board;
      await b.request("PATCH", `/api/v1/boards/${ctx.target.id}`, { archived: false, expectedVersion: now?.version });
    }
  });
});
