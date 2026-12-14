// P12 complete retrieval, board API: GET /external/boards/:boardId/records/export (NDJSON, every record) and the additive
// pagination.complete of the paged routes. The real app with Entra sign-in on the fake MongoDB, synthetic data only: more records
// than a default page (100) and than the page maximum (500), columns and group filters, hidden columns, a token without the board
// (404), limit refused, an interrupted read continued from its last checkpoint, the time limit, the concurrency caps, HEAD and the
// token's request limit (one export = one request).
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const express = require("express");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { externalApiRoutes } = require("../src/routes/external-api");
const { ExportSlots, stopAllExports } = require("../src/routes/board-export");

const KEY = crypto.randomBytes(32);
const COLUMNS = [
  { key: "serial", label: "Item", type: "text", required: true }, { key: "group", label: "Group", type: "group" },
  { key: "status", label: "Status", type: "status", options: ["New", "Done"] }, { key: "amount", label: "Amount", type: "number" },
  { key: "secretNote", label: "Hidden note", type: "text", visible: false }
];
const TOTAL = 1150;
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();

let app, issuer, admin, f, token, otherToken, side, sideServer;
const clients = new Map();
async function browserOf(person) {
  if (!clients.has(person.name)) { const c = new SessionClient(app.url, app.entra.appOrigin); assert.equal((await c.signIn(person)).status, 201); clients.set(person.name, c); }
  return clients.get(person.name);
}
const as = async (person, method, url, body) => (await browserOf(person)).request(method, url, body);
async function call(url, { base = `${app.url}/api/v1/external`, bearer = token, method = "GET" } = {}) {
  const res = await fetch(`${base}${url}`, { method, headers: { Authorization: `Bearer ${bearer}` } });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text && res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null, text };
}
// Reads an export; stopWhen(line, records) aborts right after a line.
async function exportOf(url, { base = `${app.url}/api/v1/external`, bearer = token, stopWhen = null, method = "GET", onLine = null } = {}) {
  const controller = new AbortController();
  const res = await fetch(`${base}${url}`, { method, headers: { Authorization: `Bearer ${bearer}` }, signal: controller.signal });
  const out = { status: res.status, headers: res.headers, lines: [], aborted: false };
  if (!res.headers.get("content-type")?.startsWith("application/x-ndjson")) { out.body = await res.json().catch(() => null); return out; }
  if (method === "HEAD") return out;
  const decoder = new TextDecoder();
  let buffer = "", n = 0;
  try {
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = JSON.parse(buffer.slice(0, nl)); buffer = buffer.slice(nl + 1);
        out.lines.push(line); onLine?.(line);
        if (line.type === "record") n += 1;
        if (stopWhen?.(line, n)) { out.aborted = true; controller.abort(); throw new Error("stopped"); }
      }
    }
  } catch (error) { if (!out.aborted) throw error; }
  return out;
}
const records = (r) => r.lines.filter((l) => l.type === "record").map((l) => l.record);
const endOf = (r) => (r.lines.at(-1)?.type === "end" ? r.lines.at(-1) : null);
async function exportWhenFree(url, opts) {
  for (let i = 0; i < 50; i += 1) { const r = await exportOf(url, opts); if (r.status !== 429) return r; await new Promise((x) => setTimeout(x, 20)); }
  throw new Error("export slot never freed");
}
// Every record through the paged route (limit 500), for comparison.
async function pagedAll(boardId, query = "") {
  const out = []; let cursor = null;
  do {
    const r = await call(`/boards/${boardId}/records?limit=500${query}${cursor ? `&cursor=${cursor}` : ""}`);
    assert.equal(r.status, 200);
    out.push(...r.body.items);
    cursor = r.body.pagination.nextCursor;
  } while (cursor);
  return out;
}

before(async () => {
  issuer = await createTokenIssuer();
  app = await startEntraApp({ issuer, apiTokens: { key: KEY, issuePerHour: 1000, maxActive: 1000 } });
  const sys = issuer.person("Sys Admin", { admin: true });
  admin = issuer.person("Wanda Admin");
  const service = app.dataLayer.services.apiTokens;
  service.adminObjectIds = Object.freeze([sys.oid.toLowerCase(), admin.oid.toLowerCase()]);
  const ws = (await as(sys, "POST", "/api/v1/workspaces", { name: "Export synthetic" })).body.workspace;
  const adminId = (await as(admin, "GET", "/api/v1/me")).body.user.id;
  assert.equal((await as(sys, "POST", `/api/v1/workspaces/${ws.id}/members`, { userId: adminId, role: "WORKSPACE_ADMIN" })).status, 201);
  const board = (await as(sys, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Big", columns: COLUMNS })).body.board;
  const other = (await as(sys, "POST", `/api/v1/workspaces/${ws.id}/boards`, { name: "Other", columns: COLUMNS })).body.board;
  const rows = Array.from({ length: TOTAL }, (_, i) => ({ values: { serial: `S-${i}`, status: i % 3 ? "New" : "Done", amount: i, secretNote: i % 7 ? "" : `hidden ${i}` } }));
  const created = await as(sys, "POST", `/api/v1/boards/${board.id}/records/batch`, { records: rows });
  assert.equal(created.status, 201, created.text);
  const full = (await as(sys, "GET", `/api/v1/boards/${board.id}`)).body.board;
  f = { ws, board: full, other };
  const issue = async (boards) => (await as(admin, "POST", "/api/v1/me/api-tokens", { name: "Export test", workspaceId: ws.id, boardIds: boards, scopes: ["read"], expiresAt: inDays(30) })).body.secret;
  token = await issue([board.id]);
  otherToken = await issue([other.id]);
  // A second mount of the same API, with a small time limit and its own slots (createApp takes no export options).
  side = { slots: new ExportSlots({ perCaller: 1, global: 4 }) };
  const sideApp = express();
  sideApp.use("/ext", externalApiRoutes({ tokens: service, repos: app.dataLayer.repos, exportLimits: { maxMs: 1 }, exportSlots: side.slots }));
  sideServer = await new Promise((resolve) => { const s = sideApp.listen(0, "127.0.0.1", () => resolve(s)); });
  side.base = `http://127.0.0.1:${sideServer.address().port}/ext`;
});
after(async () => { await new Promise((r) => sideServer.close(r)); await app.close(); });

describe("Board export", () => {
  test("every record (more than the 500 page maximum), in the /records shape, each once; checkpoints are /records cursors", async () => {
    const r = await exportOf(`/boards/${f.board.id}/records/export`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /^application\/x-ndjson; charset=utf-8/);
    assert.deepEqual(r.lines[0], { type: "start", boardId: f.board.id, complete: false });
    assert.deepEqual(endOf(r), { type: "end", complete: true, count: TOTAL });
    const got = records(r);
    assert.equal(new Set(got.map((x) => x.id)).size, TOTAL);
    const paged = await pagedAll(f.board.id);
    assert.deepEqual(got, paged, "identical to walking /records");
    assert.ok(got.some((x) => x.values.secretNote === "hidden 7"), "a hidden column is a display choice: returned, as on /records");
    const checkpoints = r.lines.filter((l) => l.type === "checkpoint");
    assert.equal(checkpoints.length, Math.ceil(TOTAL / 500) - 1);
    const page = await call(`/boards/${f.board.id}/records?limit=10&cursor=${checkpoints[0].cursor}`);
    assert.equal(page.body.items[0].id, got[500].id, "a checkpoint cursor works on /records");
  });

  test("columns, groupId, includeArchived and updatedSince are kept", async () => {
    const r = await exportOf(`/boards/${f.board.id}/records/export?columns=serial,amount`);
    assert.ok(records(r).every((x) => Object.keys(x.values).join() === "serial,amount"));
    assert.equal(records(r).length, TOTAL);
    const group = f.board.groups[0].id;
    const g = await exportOf(`/boards/${f.board.id}/records/export?groupId=${group}`);
    assert.deepEqual(records(g).map((x) => x.id), (await pagedAll(f.board.id, `&groupId=${group}`)).map((x) => x.id));
    const none = await exportOf(`/boards/${f.board.id}/records/export?groupId=none`);
    assert.deepEqual(records(none).map((x) => x.id), (await pagedAll(f.board.id, "&groupId=none")).map((x) => x.id));
    assert.equal(records(g).length + records(none).length <= TOTAL, true);
    const since = await exportOf(`/boards/${f.board.id}/records/export?updatedSince=2000-01-01T00:00:00Z&includeArchived=true`);
    assert.equal(endOf(since).count, TOTAL);
  });

  test("a token without the board: 404; limit and unknown parameters: 400; HEAD: headers only", async () => {
    const r = await exportOf(`/boards/${f.board.id}/records/export`, { bearer: otherToken });
    assert.deepEqual([r.status, r.body.error.code], [404, "NOT_FOUND"]);
    const limited = await exportOf(`/boards/${f.board.id}/records/export?limit=10`);
    assert.deepEqual([limited.status, limited.body.error.code], [400, "VALIDATION_ERROR"]);
    assert.equal((await exportOf(`/boards/${f.board.id}/records/export?sort=x`)).status, 400);
    const head = await exportOf(`/boards/${f.board.id}/records/export`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.match(head.headers.get("content-type"), /application\/x-ndjson/);
    assert.equal((await exportOf(`/boards/${f.board.id}/records/export`, { method: "HEAD", bearer: otherToken })).status, 404);
    assert.equal((await call(`/boards/${f.board.id}/records/export`, { method: "POST" })).status, 405);
  });

  test("an interrupted read continues from its last checkpoint: the union is the full set, without duplicates", async () => {
    const first = await exportOf(`/boards/${f.board.id}/records/export`, { stopWhen: (l, n) => n >= 620 });
    assert.equal(first.aborted, true);
    assert.equal(endOf(first), null);
    const checkpoint = first.lines.filter((l) => l.type === "checkpoint").at(-1);
    const kept = first.lines.slice(0, first.lines.lastIndexOf(checkpoint)).filter((l) => l.type === "record").map((l) => l.record.id);
    assert.equal(kept.length, 500);
    const rest = await exportWhenFree(`/boards/${f.board.id}/records/export?cursor=${checkpoint.cursor}`);
    assert.equal(endOf(rest).complete, true);
    const union = [...kept, ...records(rest).map((x) => x.id)];
    assert.equal(new Set(union).size, union.length);
    assert.deepEqual([...union].sort(), (await pagedAll(f.board.id)).map((x) => x.id).sort());
  });

  test("one export counts as one request against the token's limit", async () => {
    const before = Number((await call("/me")).headers.get("x-ratelimit-remaining"));
    const r = await exportOf(`/boards/${f.board.id}/records/export`);
    assert.equal(r.headers.get("x-ratelimit-remaining"), String(before - 1));
    assert.equal(endOf(r).complete, true);
    const afterwards = Number((await call("/me")).headers.get("x-ratelimit-remaining"));
    assert.equal(afterwards, before - 2, "the whole export used one request");
  });
});

describe("Board export limits", () => {
  test("the time limit ends with complete:false and a cursor; continuing gets the rest", async () => {
    const r = await exportOf(`/boards/${f.board.id}/records/export`, { base: side.base });
    const end = endOf(r);
    assert.deepEqual([end.complete, end.reason], [false, "time_limit"]);
    assert.ok(end.count > 0 && end.count < TOTAL && end.count % 500 === 0, "stopped at a batch boundary");
    const seen = records(r).map((x) => x.id);
    let cursor = end.cursor;
    for (let i = 0; i < 10 && cursor; i += 1) {
      const next = await exportWhenFree(`/boards/${f.board.id}/records/export?cursor=${cursor}`, { base: side.base });
      seen.push(...records(next).map((x) => x.id));
      cursor = endOf(next).complete ? null : endOf(next).cursor;
    }
    assert.equal(cursor, null);
    assert.equal(new Set(seen).size, TOTAL);
    assert.equal(seen.length, TOTAL);
  });

  test("access is checked again during the export: a revoked token, or a board out of scope, ends it with access_revoked", async () => {
    const service = app.dataLayer.services.apiTokens;
    // A mount whose token service refuses from the second verify on (the request's own check passes; the export's re-check,
    // after the first batch with recheckBatches 1, sees the token revoked).
    const mount = async (tokens) => {
      const a = express();
      a.use("/ext", externalApiRoutes({ tokens, repos: app.dataLayer.repos, exportLimits: { recheckBatches: 1 }, exportSlots: new ExportSlots() }));
      const s = await new Promise((resolve) => { const x = a.listen(0, "127.0.0.1", () => resolve(x)); });
      return { base: `http://127.0.0.1:${s.address().port}/ext`, close: () => new Promise((r) => s.close(r)) };
    };
    let verifies = 0;
    const revoking = Object.create(service, { verify: { value: async (t) => { verifies += 1; if (verifies > 1) { const { ApiError } = require("../src/middleware/errors"); throw new ApiError(401, "TOKEN_REVOKED", "This API token has been revoked."); } return service.verify(t); } } });
    const m1 = await mount(revoking);
    try {
      const r = await exportOf(`/boards/${f.board.id}/records/export`, { base: m1.base });
      const end = endOf(r);
      assert.deepEqual([end.complete, end.reason, end.count], [false, "access_revoked", 500]);
      assert.ok(end.cursor);
    } finally { await m1.close(); }
    // The board leaves the token's scope (authorize answers with no readable workspace for it).
    let authorizes = 0;
    const narrowing = Object.create(service, { authorize: { value: async (doc) => { authorizes += 1; const out = await service.authorize(doc); return authorizes > 1 ? { ...out, workspaceIds: [] } : out; } } });
    const m2 = await mount(narrowing);
    try { assert.equal(endOf(await exportOf(`/boards/${f.board.id}/records/export`, { base: m2.base })).reason, "access_revoked"); } finally { await m2.close(); }
    // Unchanged access: complete.
    const m3 = await mount(service);
    try { assert.equal(endOf(await exportOf(`/boards/${f.board.id}/records/export`, { base: m3.base })).complete, true); } finally { await m3.close(); }
  });

  test("one export per token (429 EXPORT_IN_PROGRESS + Retry-After), four in all", async () => {
    const tokenDoc = await app.dataLayer.services.apiTokens.verify(token);
    const release = side.slots.take(`token:${tokenDoc.publicId}`);
    const busy = await exportOf(`/boards/${f.board.id}/records/export`, { base: side.base });
    assert.deepEqual([busy.status, busy.body.error.code], [429, "EXPORT_IN_PROGRESS"]);
    assert.ok(Number(busy.headers.get("retry-after")) > 0);
    release();
    const others = ["a", "b", "c", "d"].map((k) => side.slots.take(`token:${k}`));
    const full = await exportOf(`/boards/${f.board.id}/records/export`, { base: side.base });
    assert.deepEqual([full.status, full.body.error.code], [429, "EXPORT_IN_PROGRESS"]);
    others.forEach((r) => r());
    assert.equal(side.slots.active, 0);
  });

  test("shutdown ends an open export with reason shutdown and its cursor", async () => {
    let stopping = null;
    const r = await exportOf(`/boards/${f.board.id}/records/export`, { onLine: (l) => { if (l.type === "start") stopping = stopAllExports("shutdown"); } });
    const end = endOf(r);
    assert.deepEqual([end.complete, end.reason], [false, "shutdown"]);
    assert.ok(end.cursor);
    assert.ok(await stopping >= 1);
  });
});

describe("pagination.complete on paged routes", () => {
  test("false while more pages follow, true on the last page; also on column values", async () => {
    const first = await call(`/boards/${f.board.id}/records`);
    assert.deepEqual([first.body.pagination.limit, first.body.pagination.hasMore, first.body.pagination.complete], [100, true, false]);
    assert.deepEqual(Object.keys(first.body.pagination), ["limit", "hasMore", "nextCursor", "complete"], "existing keys unchanged, complete added");
    const last = await call(`/boards/${f.board.id}/records?limit=500&cursor=${(await call(`/boards/${f.board.id}/records?limit=500&cursor=${(await call(`/boards/${f.board.id}/records?limit=500`)).body.pagination.nextCursor}`)).body.pagination.nextCursor}`);
    assert.deepEqual([last.body.pagination.hasMore, last.body.pagination.nextCursor, last.body.pagination.complete], [false, null, true]);
    const values = await call(`/boards/${f.board.id}/columns/serial/values?limit=500`);
    assert.equal(values.body.pagination.complete, false);
  });
});
