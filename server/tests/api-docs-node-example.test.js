// The Node.js examples in Developer → Documentation (site/assets/ApiTokenDocs.js), run exactly as the page shows them: the docs
// are rendered, the code is taken from the rendered <pre>, its HTML escaping undone, and it runs against a stub fetch (no server,
// no network, synthetic IDs, a placeholder base URL). Waiting is instant: setTimeout is replaced and records the requested delays.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");

const BASE = "https://jarc.example.invalid";
const API = `${BASE}/api/v1/external`;
const BOARD = "665f0c2a9b1e8a0012ab3411", RECORD = "665f0c2a9b1e8a0012ab34ce";

function renderedExample(id) {
  const source = fs.readFileSync(path.resolve(__dirname, "..", "..", "site", "assets", "ApiTokenDocs.js"), "utf8");
  const sandbox = { window: {} };
  vm.runInNewContext(source, sandbox);
  const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const html = sandbox.window.ApiTokenDocs.html(esc, BASE);
  const match = new RegExp(`<pre id="apitok-example-${id}"[^>]*><code>([\\s\\S]*?)</code></pre>`).exec(html);
  assert.ok(match, `the docs show the ${id} example`);
  return match[1].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");
}

const response = (status, body, headers = {}) => ({
  status, ok: status >= 200 && status < 300,
  headers: { get: (name) => headers[name.toLowerCase()] ?? null },
  json: async () => body
});
const fakeTimers = () => { const waits = []; return { waits, setTimeout: (fn, ms) => { waits.push(ms); fn(); return 0; } }; };

// Runs one example's code and returns the functions it defines.
function load(id, names, { fetch, setTimeout, require: req = require }) {
  const code = renderedExample(id);
  assert.ok(code.includes(API), "the example uses this server's address");
  assert.doesNotMatch(code, /jarc_[0-9a-f]{24}_/, "no real-looking token");
  return new Function("process", "fetch", "URL", "setTimeout", "require", `${code}\nreturn { ${names.join(", ")} };`)({ env: { JARC_API_TOKEN: "placeholder-not-a-key" } }, fetch, URL, setTimeout, req);
}

describe("Documentation: key owner checks", () => {
  test("offboarding is documented honestly; no Microsoft account-status check or timing is promised", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "..", "..", "site", "assets", "ApiTokenDocs.js"), "utf8");
    const sandbox = { window: {} };
    vm.runInNewContext(source, sandbox);
    const html = sandbox.window.ApiTokenDocs.html((v) => String(v ?? ""), BASE);
    assert.ok(html.includes("Disabling someone in Microsoft Entra does not by itself stop their JARC API keys. When someone leaves, also block or suspend them in JARC (Account Management or Employee Management → Manage access) or revoke their keys; each of these stops the keys on their next request."));
    assert.doesNotMatch(html, /OWNER_(DISABLED_IN_ENTRA|STATUS_UNVERIFIED|STATUS_UNAVAILABLE|SIGNIN_STALE|STATUS_STALE)|5 minutes|account status|sign in to JARC periodically/);
  });
});

describe("Documentation: Node.js read example", () => {
  test("a 429 on the FIRST page is waited out and retried, and every page's records are returned", async () => {
    const calls = [], timers = fakeTimers();
    const pages = [{ items: [{ id: "a" }, { id: "b" }], pagination: { limit: 500, hasMore: true, nextCursor: "c1" } }, { items: [{ id: "c" }], pagination: { limit: 500, hasMore: false, nextCursor: null } }];
    let first = true;
    const fetch = async (url, init) => {
      const u = new URL(String(url)); calls.push({ path: u.pathname, cursor: u.searchParams.get("cursor"), auth: init.headers.Authorization });
      if (first) { first = false; return response(429, { error: { code: "RATE_LIMITED", message: "Too many requests" } }, { "retry-after": "7" }); }
      return response(200, u.searchParams.get("cursor") === "c1" ? pages[1] : pages[0]);
    };
    const { allRecords } = load("js", ["allRecords"], { fetch, setTimeout: timers.setTimeout });
    const records = await allRecords(BOARD);
    assert.deepEqual(records.map((r) => r.id), ["a", "b", "c"], "the data after the 429, not an empty list");
    assert.deepEqual(calls.map((c) => c.cursor), [null, null, "c1"], "the first page is asked for again, then the next");
    assert.deepEqual(timers.waits, [7000], "waits Retry-After seconds");
    assert.ok(calls.every((c) => c.path === `/api/v1/external/boards/${BOARD}/records` && c.auth === "Bearer placeholder-not-a-key"));
  });

  test("a 503 mid-way repeats the same page; a 429 without Retry-After waits a minute", async () => {
    const timers = fakeTimers(), answers = [
      response(200, { items: [{ id: "a" }], pagination: { nextCursor: "c1" } }),
      response(503, { error: { code: "SERVICE_UNAVAILABLE", message: "x" } }, { "retry-after": "3" }),
      response(429, { error: { code: "RATE_LIMITED", message: "x" } }),
      response(200, { items: [{ id: "b" }], pagination: { nextCursor: null } })
    ];
    const cursors = [];
    const { allRecords } = load("js", ["allRecords"], { fetch: async (url) => { cursors.push(new URL(String(url)).searchParams.get("cursor")); return answers.shift(); }, setTimeout: timers.setTimeout });
    assert.deepEqual((await allRecords(BOARD)).map((r) => r.id), ["a", "b"]);
    assert.deepEqual(cursors, [null, "c1", "c1", "c1"]);
    assert.deepEqual(timers.waits, [3000, 60000]);
  });

  test("it gives up after 5 refusals in a row instead of looping forever, and other errors are thrown", async () => {
    const timers = fakeTimers();
    const always = load("js", ["allRecords"], { fetch: async () => response(429, { error: { code: "RATE_LIMITED", message: "Too many requests" } }, { "retry-after": "1" }), setTimeout: timers.setTimeout });
    await assert.rejects(always.allRecords(BOARD), /RATE_LIMITED/);
    assert.equal(timers.waits.length, 5);
    const denied = load("js", ["allRecords"], { fetch: async () => response(404, { error: { code: "NOT_FOUND", message: "Board not found" } }), setTimeout: timers.setTimeout });
    await assert.rejects(denied.allRecords(BOARD), /NOT_FOUND: Board not found/);
  });
});

describe("Documentation: Node.js write example", () => {
  const names = ["createRecord", "updateRecord", "archiveRecord", "findByReference"];
  const record = (over = {}) => ({ id: RECORD, boardId: BOARD, archived: false, version: 3, values: { status: "Working on it" }, ...over });

  test("findByReference lists and compares (no value filter exists): every page, archived too, changed since just before the first attempt", async () => {
    const seen = [];
    const pages = [
      { items: [{ id: "r1", values: { order: "ORDER-1" } }, { id: "r2", values: { order: null } }], pagination: { nextCursor: "c1" } },
      { items: [{ id: "r3", values: { order: "ORDER-1042" } }], pagination: { nextCursor: null } }
    ];
    const fetch = async (url, init) => { const u = new URL(String(url)); seen.push({ method: init.method, path: u.pathname, q: Object.fromEntries(u.searchParams), key: init.headers["Idempotency-Key"] }); return response(200, pages[seen.length - 1]); };
    const { findByReference } = load("js-write", names, { fetch, setTimeout: fakeTimers().setTimeout });
    const first = new Date("2026-03-02T08:15:00.000Z");
    assert.equal((await findByReference(BOARD, "order", "ORDER-1042", first)).id, "r3");
    assert.equal(seen.length, 2);
    for (const s of seen) {
      assert.equal(s.method, "GET"); assert.equal(s.path, `/api/v1/external/boards/${BOARD}/records`); assert.equal(s.key, undefined, "a lookup never sends a key");
      assert.deepEqual([s.q.columns, s.q.includeArchived, s.q.updatedSince, s.q.limit], ["order", "true", "2026-03-02T08:14:00.000Z", "500"]);
      // Only query parameters the records list really accepts (routes/external-api.js parseRecordQuery + columns).
      assert.ok(Object.keys(s.q).every((k) => ["limit", "cursor", "groupId", "includeArchived", "updatedSince", "columns"].includes(k)), Object.keys(s.q).join());
    }
    assert.deepEqual(seen.map((s) => s.q.cursor), [undefined, "c1"]);
    const none = load("js-write", names, { fetch: async () => response(200, { items: [{ id: "x", values: { order: "OTHER" } }], pagination: { nextCursor: null } }), setTimeout: fakeTimers().setTimeout });
    assert.equal(await none.findByReference(BOARD, "order", "ORDER-1042", first), null);
  });

  test("the example never switches keys by itself: a create that keeps failing throws, with the key unchanged on every attempt", async () => {
    const timers = fakeTimers(), keys = [];
    let made = 0;
    const { createRecord } = load("js-write", names, { fetch: async (url, init) => { keys.push(init.headers["Idempotency-Key"]); throw new TypeError("fetch failed"); }, setTimeout: timers.setTimeout, require: () => ({ randomUUID: () => `k-${made++}` }) });
    await assert.rejects(createRecord(BOARD, { status: "x" }), /fetch failed/);
    assert.equal(made, 1); assert.equal(keys.length, 5); assert.ok(keys.every((k) => k === "k-0"));
    assert.ok(timers.waits.reduce((a, b) => a + b, 0) <= 5 * 60 * 1000, "a bounded retry budget, far inside 24 hours");
  });

  test("the docs state the 24-hour boundary and the safe recovery order", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "..", "..", "site", "assets", "ApiTokenDocs.js"), "utf8");
    const sandbox = { window: {} };
    vm.runInNewContext(source, sandbox);
    const html = sandbox.window.ApiTokenDocs.html((v) => String(v ?? ""), BASE);
    assert.match(html, /The guarantee lasts 24 hours from the key's first use/);
    assert.match(html, /After 24 hours JARC forgets the key\.<\/strong> The same key then acts like a new one and <strong>can create a second record/);
    assert.match(html, /expire while a very slow request is still running/);
    assert.match(html, /retry with the same key first/);
    assert.match(html, /The API can't search by value, so list and compare/);
    assert.match(html, /Create again, with a <strong>new<\/strong> key, only when the list shows no such record/);
    assert.match(html, /retry with the same key before you ever switch keys/);
  });

  test("create: one Idempotency-Key, reused on a network error, 429, 503 and IDEMPOTENCY_IN_PROGRESS; the replay is accepted", async () => {
    const timers = fakeTimers(), seen = [];
    const answers = [
      () => { throw new TypeError("fetch failed"); },
      () => response(429, { error: { code: "RATE_LIMITED", message: "x" } }, { "retry-after": "4" }),
      () => response(409, { error: { code: "IDEMPOTENCY_IN_PROGRESS", message: "x" } }, { "retry-after": "2" }),
      () => response(200, { record: record({ version: 1 }) }, { "idempotency-replayed": "true" })
    ];
    const fetch = async (url, init) => { seen.push({ url: String(url), method: init.method, key: init.headers["Idempotency-Key"], type: init.headers["Content-Type"], body: init.body }); return answers.shift()(); };
    let made = 0;
    const { createRecord } = load("js-write", names, { fetch, setTimeout: timers.setTimeout, require: (m) => { assert.equal(m, "node:crypto"); return { randomUUID: () => `7d0f6a52-3c1e-4b8a-9f0e-2a6b5d8e1f4${made++}` }; } });
    const created = await createRecord(BOARD, { status: "Working on it" });
    assert.equal(created.id, RECORD);
    assert.equal(made, 1, "the key is made once");
    assert.equal(seen.length, 4);
    assert.ok(seen.every((s) => s.method === "POST" && s.url === `${API}/boards/${BOARD}/records` && s.key === seen[0].key && s.body === seen[0].body && s.type === "application/json"), "the same request every time");
    assert.deepEqual(JSON.parse(seen[0].body), { values: { status: "Working on it" } });
    assert.deepEqual(timers.waits, [2000, 4000, 2000], "network error: backs off; otherwise Retry-After");
  });

  test("create: IDEMPOTENCY_IN_PROGRESS is waited out past the 30-second lease with the SAME key; a key can be passed in to resume", async () => {
    const timers = fakeTimers(), keys = [];
    const answers = [...Array.from({ length: 16 }, () => () => response(409, { error: { code: "IDEMPOTENCY_IN_PROGRESS", message: "x" } }, { "retry-after": "2" })), () => response(201, { record: record({ version: 1 }) })];
    const fetch = async (url, init) => { keys.push(init.headers["Idempotency-Key"]); return answers.shift()(); };
    let made = 0;
    const { createRecord } = load("js-write", names, { fetch, setTimeout: timers.setTimeout, require: () => ({ randomUUID: () => `fresh-${made++}` }) });
    assert.equal((await createRecord(BOARD, { status: "Working on it" }, "saved-key-1")).id, RECORD);
    assert.equal(made, 0, "a key passed in is used; no new one is made");
    assert.equal(keys.length, 17); assert.ok(keys.every((k) => k === "saved-key-1"), "never a new key on IN_PROGRESS");
    assert.equal(timers.waits.reduce((a, b) => a + b, 0), 32000, "waits beyond the 30-second lease");
  });

  test("the docs tell clients to keep the key on IN_PROGRESS and network errors", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "..", "..", "site", "assets", "ApiTokenDocs.js"), "utf8");
    const sandbox = { window: {} };
    vm.runInNewContext(source, sandbox);
    const html = sandbox.window.ApiTokenDocs.html((v) => String(v ?? ""), BASE);
    assert.match(html, /Retry the same request with the same <code>Idempotency-Key<\/code> after <code>Retry-After<\/code> seconds; do not use a new key\./);
    assert.match(html, /Never switch keys on <code>409 IDEMPOTENCY_IN_PROGRESS<\/code> or on a network error or timeout\./);
    assert.match(renderedExample("js-write"), /Never switch to a new key on\n\/\/ 409 IDEMPOTENCY_IN_PROGRESS or on a network error/);
  });

  test("create: a 400 is not retried and its code reaches the caller", async () => {
    const timers = fakeTimers(); let calls = 0;
    const { createRecord } = load("js-write", names, { fetch: async () => { calls += 1; return response(400, { error: { code: "UNSUPPORTED_COLUMN", message: "x", details: { field: "files" } } }); }, setTimeout: timers.setTimeout });
    await assert.rejects(createRecord(BOARD, { files: [] }), (e) => e.code === "UNSUPPORTED_COLUMN" && e.status === 400 && e.details.field === "files");
    assert.equal(calls, 1);
  });

  test("update: expectedVersion is the version read; on 409 VERSION_CONFLICT the record is read again and the change re-applied", async () => {
    const timers = fakeTimers(), seen = [];
    const answers = [
      response(200, { record: record({ version: 3 }) }),
      response(409, { error: { code: "VERSION_CONFLICT", message: "x", details: { currentVersion: 4 } } }),
      response(200, { record: record({ version: 4, values: { status: "Stuck" } }) }),
      response(200, { record: record({ version: 5, values: { status: "Done" } }) })
    ];
    const fetch = async (url, init) => { seen.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : undefined }); return answers.shift(); };
    const { updateRecord } = load("js-write", names, { fetch, setTimeout: timers.setTimeout });
    const looked = [];
    const done = await updateRecord(RECORD, (current) => { looked.push(current.values.status); return { status: "Done" }; });
    assert.equal(done.version, 5);
    assert.deepEqual(seen.map((s) => s.method), ["GET", "PATCH", "GET", "PATCH"]);
    assert.deepEqual(seen.filter((s) => s.method === "PATCH").map((s) => s.body.expectedVersion), [3, 4]);
    assert.deepEqual(looked, ["Working on it", "Stuck"], "the change is decided again on the fresh copy");
    assert.equal(seen[0].url, `${API}/records/${RECORD}`);
    assert.deepEqual(timers.waits, [], "a conflict is not waited out blindly");
  });

  test("archive: with the version read; already archived counts as done", async () => {
    const timers = fakeTimers(), seen = [];
    const answers = [response(200, { record: record() }), response(409, { error: { code: "ALREADY_ARCHIVED", message: "x" } })];
    const { archiveRecord } = load("js-write", names, { fetch: async (url, init) => { seen.push({ url: String(url), method: init.method, body: init.body }); return answers.shift(); }, setTimeout: timers.setTimeout });
    assert.equal((await archiveRecord(RECORD)).archived, true);
    assert.equal(seen[0].url, `${API}/records/${RECORD}?includeArchived=true`);
    assert.deepEqual([seen[1].method, seen[1].url, JSON.parse(seen[1].body)], ["POST", `${API}/records/${RECORD}/archive`, { expectedVersion: 3 }]);
  });
});
