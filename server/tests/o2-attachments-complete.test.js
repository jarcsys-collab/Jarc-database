// O-2 round 3 (server, plus the import save through the resource adapter): GET /boards/:id/attachments lists at most 20,000
// ready files (oldest first) and says `complete: false` when there were more, so the browser never presents a cut-off list
// as every file on the board. Additive: the items keep their shape; permissions are unchanged. Offline: fake MongoDB and the
// in-memory file store. Synthetic data only.
//
// Harness choices:
//  - repository: AttachmentRepository.listByBoard with a SMALL limit option (documents inserted straight into the fake
//    collection's array; insertMany in the fake is O(n²)).
//  - route at the 20,000 boundary: the real fileRoutes router mounted on a bare Express app with a stub services.files
//    (returns up to limit + 1 synthetic docs, as the repository does) and a stub access.board, so 20,000 / 20,001 cost only
//    building the arrays; plus ONE end-to-end check on the real app with 20,001 + 20,000 ready and some pending documents
//    inserted straight into the fake collection (the slowest part: a few seconds at most).
//  - access: one role_based case (Microsoft sign-in) — an outsider gets 404, no session 401, as before.
//  - import save: the unchanged browser model in resource mode (support/browser-model) against the real API; every record
//    POST body is captured at fetch.
const { test, describe, before, after } = require("node:test");
const strict = require("node:assert/strict");
const plain = (x) => (x === undefined ? x : JSON.parse(JSON.stringify(x)));
const assert = Object.assign((...a) => strict(...a), strict, { deepEqual: (a, b, m) => strict.deepEqual(plain(a), plain(b), m) });
const express = require("express");
const { ObjectId } = require("mongodb");
const { startMongoApp, startEntraApp, SessionClient, api } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { loadBrowser } = require("./support/browser-model");
const { fileRoutes } = require("../src/routes/files");

const LIMIT = 20000;
const ITEM_KEYS = ["boardId", "columnKey", "createdAt", "id", "name", "recordId", "size", "type", "uploadedBy", "uploadedByName"];
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png-body-".repeat(50))]);
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "photos", label: "Files", type: "files" }, { key: "note", label: "Note", type: "text" }];
const T0 = Date.parse("2026-01-01T00:00:00.000Z");
// A synthetic attachment document (as stored), the n-th oldest on its board.
const doc = (boardId, recordId, n, status = "ready") => ({ _id: new ObjectId(), boardId, recordId, columnKey: "photos", name: `pump-photo-${n}.png`, type: "image/png", size: 100 + (n % 7), status, uploadedBy: recordId, uploadedByName: "Ana Reyes", createdAt: new Date(T0 + n * 1000) });
const insertRaw = (app, docs) => { const col = app.db.collection("attachments"); col.docs = col.docs.concat(docs); };

async function upload(base, recordId, { name = "pump-photo.png", headers = {} } = {}) {
  const res = await fetch(`${base}/api/v1/records/${recordId}/attachments?column=photos`, { method: "POST", body: PNG, headers: { "Content-Type": "image/png", "X-File-Name": encodeURIComponent(name), ...headers } });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

describe("O-2: attachment repository listByBoard fetches limit + 1 (ready files only, oldest first)", () => {
  let app;
  before(async () => { app = await startMongoApp(); });
  after(async () => { await app.close(); });

  test("small limits: fewer than, exactly, and one under the number of ready files; pending files never count", async () => {
    const boardId = new ObjectId(), recordId = new ObjectId(), other = new ObjectId();
    const ready = Array.from({ length: 5 }, (_, i) => doc(boardId, recordId, i + 1));
    insertRaw(app, [...ready.slice().reverse(), doc(boardId, recordId, 0, "pending"), doc(boardId, recordId, 99, "pending"), doc(other, recordId, 1)]);
    const repo = app.dataLayer.repos.attachments;
    const names = async (limit) => (await repo.listByBoard(boardId, { limit })).map((d) => d.name);
    assert.deepEqual(await names(10), ready.map((d) => d.name), "under the limit: all ready, oldest first");
    assert.deepEqual(await names(5), ready.map((d) => d.name), "exactly the limit: all 5 (no extra exists)");
    assert.deepEqual(await names(4), ready.map((d) => d.name), "one under: limit + 1 = 5 returned, so the caller sees more than 4");
    assert.deepEqual(await names(2), ready.slice(0, 3).map((d) => d.name), "limit 2 → the 3 oldest");
    const col = app.db.collection("attachments");
    col.calls.length = 0;
    await repo.listByBoard(boardId);
    assert.equal(col.calls.at(-1).options.limit, LIMIT + 1, "default: 20,000 + 1");
    assert.deepEqual(col.calls.at(-1).filter, { boardId, status: "ready" });
  });
});

describe("O-2: GET /boards/:id/attachments at the 20,000 boundary (real router, stub file service)", () => {
  let server, url, docs, calls, all;
  const boardId = new ObjectId(), recordId = new ObjectId();
  before(async () => {
    all = Array.from({ length: LIMIT + 1 }, (_, i) => doc(boardId, recordId, i + 1));
    calls = [];
    const services = { files: { listByBoard: async (id, options) => { calls.push({ id: String(id), options }); return docs.slice(0, options.limit + 1); } } };
    const access = { board: async () => ({ board: { _id: boardId } }) };
    const app = express();
    app.use((req, res, next) => { req.actor = { id: "synthetic" }; next(); });
    app.use(fileRoutes({ services, access }));
    await new Promise((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
    url = `http://127.0.0.1:${server.address().port}/boards/${boardId}/attachments`;
    docs = all;
  });
  after(async () => { await new Promise((r) => server.close(r)); });
  const get = async (n) => { docs = all.slice(0, n); const res = await fetch(url); return { status: res.status, body: await res.json() }; };

  test("exactly 20,000 ready files: complete: true, all 20,000 listed", async () => {
    const { status, body } = await get(LIMIT);
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(body).sort(), ["complete", "items"]);
    assert.equal(body.complete, true);
    assert.equal(body.items.length, LIMIT);
    assert.deepEqual(calls.at(-1), { id: String(boardId), options: { limit: LIMIT } }, "asks the service for limit 20,000");
  });
  test("20,001 ready files: complete: false, exactly the 20,000 oldest listed", async () => {
    const { body } = await get(LIMIT + 1);
    assert.equal(body.complete, false);
    assert.equal(body.items.length, LIMIT);
    assert.equal(body.items[0].name, "pump-photo-1.png");
    assert.equal(body.items.at(-1).name, `pump-photo-${LIMIT}.png`);
    assert.ok(!body.items.some((a) => a.name === `pump-photo-${LIMIT + 1}.png`), "the newest is the one left out");
  });
  test("a small board: complete: true; items keep their shape (no new fields per item)", async () => {
    const { body } = await get(2);
    assert.equal(body.complete, true);
    assert.equal(body.items.length, 2);
    for (const item of body.items) assert.deepEqual(Object.keys(item).sort(), ITEM_KEYS);
  });
});

describe("O-2: GET /boards/:id/attachments end to end (development API, fake MongoDB)", () => {
  let app, ws;
  const call = (method, path, body) => api(app.url, method, `/api/v1${path}`, body);
  const board = async (name) => (await call("POST", `/workspaces/${ws}/boards`, { name, columns: COLUMNS })).body.board;
  const record = async (b, serial) => (await call("POST", `/boards/${b.id}/records`, { values: { serial } })).body.record;
  before(async () => { app = await startMongoApp(); ws = (await call("POST", "/workspaces", { name: "O-2 files" })).body.workspace.id; });
  after(async () => { await app.close(); });

  test("a normal board: complete: true, items shaped exactly as before", async () => {
    const b = await board("Small"), r = await record(b, "Pump A");
    for (const name of ["pump-photo.png", "service-report.png"]) assert.equal((await upload(app.url, r.id, { name })).status, 201);
    const res = await call("GET", `/boards/${b.id}/attachments`);
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(res.body).sort(), ["complete", "items"]);
    assert.equal(res.body.complete, true);
    assert.deepEqual(res.body.items.map((a) => a.name), ["pump-photo.png", "service-report.png"]);
    for (const item of res.body.items) assert.deepEqual(Object.keys(item).sort(), ITEM_KEYS);
  });

  test("20,001 ready files → complete: false and exactly 20,000 items; 20,000 ready + pending → complete: true", async () => {
    const big = await board("Big"), exact = await board("Exact");
    const bigId = new ObjectId(big.id), exactId = new ObjectId(exact.id), rid = new ObjectId((await record(big, "Pump B")).id), rid2 = new ObjectId((await record(exact, "Pump C")).id);
    insertRaw(app, [
      ...Array.from({ length: LIMIT + 1 }, (_, i) => doc(bigId, rid, i + 1)),
      ...Array.from({ length: LIMIT }, (_, i) => doc(exactId, rid2, i + 1)),
      ...Array.from({ length: 5 }, (_, i) => doc(exactId, rid2, LIMIT + 10 + i, "pending"))
    ]);
    const cut = await call("GET", `/boards/${big.id}/attachments`);
    assert.equal(cut.status, 200);
    assert.equal(cut.body.complete, false);
    assert.equal(cut.body.items.length, LIMIT);
    assert.ok(!cut.body.items.some((a) => a.name === `pump-photo-${LIMIT + 1}.png`), "the newest is left out");
    const full = await call("GET", `/boards/${exact.id}/attachments`);
    assert.equal(full.body.complete, true, "pending files don't count towards the limit");
    assert.equal(full.body.items.length, LIMIT);
  });
});

describe("O-2: board attachment list access is unchanged (Microsoft sign-in, role_based)", () => {
  let app, issuer, admin, outsider, b;
  const client = () => new SessionClient(app.url, app.entra.appOrigin);
  const cookie = (c) => [...c.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  before(async () => {
    issuer = await createTokenIssuer();
    app = await startEntraApp({ issuer });
    admin = client(); outsider = client();
    await admin.signIn(issuer.person("Ana Reyes", { admin: true })); await outsider.signIn(issuer.person("Ben Cruz"));
    const ws = (await admin.request("POST", "/api/v1/workspaces", { name: "Team" })).body.workspace;
    b = (await admin.request("POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Docs", columns: COLUMNS })).body.board;
  });
  after(async () => { app.app?.locals?.realtime?.closeAll(); await app.close(); });

  test("a workspace member sees complete: true; someone without access gets 404 (no list, no complete flag); no session 401", async () => {
    const own = await admin.request("GET", `/api/v1/boards/${b.id}/attachments`);
    assert.equal(own.status, 200);
    assert.equal(own.body.complete, true);
    const path = `${app.url}/api/v1/boards/${b.id}/attachments`;
    const res = await fetch(path, { headers: { Cookie: cookie(outsider) } });
    assert.equal(res.status, 404);
    assert.doesNotMatch(await res.text(), /complete|items/);
    assert.equal((await fetch(path)).status, 401);
  });
});

describe("O-2 review: an import save sends \"\" for the Files column (resource adapter → real API)", () => {
  let app, ws;
  const call = (method, path, body) => api(app.url, method, path, body);
  const until = async (check, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await new Promise((r) => setTimeout(r, 10)); } return false; };
  before(async () => { app = await startMongoApp(); ws = (await call("POST", "/api/v1/workspaces", { name: "O-2 import" })).body.workspace.id; });
  after(async () => { await app.close(); });

  for (const [label, mapping] of [["no mapping", null], ["Files header mapped to the Files column", { serial: "Item", photos: "Files", note: "Note" }]]) {
    test(`importing exported rows (names, "[not loaded]", "[partial]") with ${label}: every record body has photos "" and the server accepts them`, async () => {
      const board = (await call("POST", `/api/v1/workspaces/${ws}/boards`, { name: `Import ${label}`, columns: COLUMNS })).body.board;
      const bodies = [];
      const fetchImpl = (u, init = {}) => { const p = new URL(String(u)).pathname; if (init.method === "POST" && /\/boards\/[^/]+\/records(\/batch)?$/.test(p)) bodies.push(JSON.parse(String(init.body))); return fetch(u, init); };
      const browser = loadBrowser();
      const model = browser.newResourceModel({ baseUrl: `${app.url}/api/v1`, fetchImpl, timeoutMs: 5000 });
      await model.init();
      model.openBoard(board.id, ws);
      assert.ok(await until(() => !["loading", "none"].includes(model.boardLoadState(board.id).state)));
      const rows = [
        { Item: "Pump A", Files: "pump-photo.png, service-report.pdf", Note: "Ana Reyes" },
        { Item: "Pump B", Files: "[not loaded]", Note: "Ben Cruz" },
        { Item: "Pump C", Files: "'=1+2.png [partial]", Note: "n" }
      ];
      const result = model.importRows(rows, mapping);
      assert.equal(result.valid.length, 3);
      assert.equal(await model.whenSaved(), true, "saved");
      await model.storage.queue;
      const sent = bodies.flatMap((b) => (Array.isArray(b.records) ? b.records : [b]));
      assert.equal(sent.length, 3);
      for (const r of sent) assert.equal(r.values.photos, "", JSON.stringify(r.values));
      assert.ok(!JSON.stringify(bodies).match(/pump-photo|not loaded|partial/), "no file text sent");
      assert.equal(browser.events.filter((e) => e.type === "jarc-rollback").length, 0, "nothing refused");
      const stored = (await call("GET", `/api/v1/boards/${board.id}/records?limit=200`)).body.items;
      assert.deepEqual(stored.map((r) => [r.values.serial, r.values.photos, r.values.note]).sort(), [["Pump A", "", "Ana Reyes"], ["Pump B", "", "Ben Cruz"], ["Pump C", "", "n"]]);
    });
  }
});
