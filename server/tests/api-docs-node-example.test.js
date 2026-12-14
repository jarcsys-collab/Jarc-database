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

describe("Documentation: Node.js read example, completeness", () => {
  test("a last page with hasMore: true but no nextCursor is an error, never a complete list", async () => {
    const timers = fakeTimers();
    const { allRecords } = load("js", ["allRecords"], { fetch: async () => response(200, { items: [{ id: "a" }], pagination: { hasMore: true, nextCursor: null } }), setTimeout: timers.setTimeout });
    await assert.rejects(allRecords(BOARD), /Incomplete/);
  });
});

// The export example (P12 contract: NDJSON lines start / record / checkpoint / end). Bodies are streamed in chunks that split lines.
describe("Documentation: Node.js export example", () => {
  const enc = new TextEncoder();
  const stream = (lines, { dropAfter = Infinity } = {}) => ({
    async *[Symbol.asyncIterator]() {
      const text = lines.map((l) => JSON.stringify(l) + "\n").join("");
      for (let i = 0; i < text.length; i += 7) {
        if (i >= dropAfter) throw Object.assign(new TypeError("terminated"), { code: "ECONNRESET" });
        yield enc.encode(text.slice(i, i + 7));
      }
    }
  });
  const ndjson = (lines, opts) => ({ status: 200, ok: true, headers: { get: () => null }, body: stream(lines, opts), json: async () => { throw new Error("not JSON"); } });
  const rec = (id) => ({ type: "record", record: { id, values: {} } });

  test("continues after a time-limit end line, a dropped connection and a 429; each record once; returns only on end complete:true", async () => {
    const timers = fakeTimers(), cursors = [];
    const first = [{ type: "start", boardId: BOARD, complete: false }, rec("a"), rec("b"), { type: "checkpoint", cursor: "k1", count: 2 }, rec("c"), { type: "end", complete: false, reason: "time_limit", cursor: "k2" }];
    const second = [{ type: "start", boardId: BOARD, complete: false }, rec("c"), rec("d"), { type: "checkpoint", cursor: "k3", count: 2 }, rec("e")];
    const third = [{ type: "start", boardId: BOARD, complete: false }, rec("e"), rec("f"), { type: "checkpoint", cursor: "k4", count: 2 }, { type: "end", complete: true, count: 2 }];
    const secondText = second.map((l) => JSON.stringify(l) + "\n").join("");
    const answers = [ndjson(first), ndjson(second, { dropAfter: secondText.length - 10 }), response(429, { error: { code: "EXPORT_IN_PROGRESS", message: "x" } }, { "retry-after": "4" }), ndjson(third)];
    const fetch = async (url, init) => {
      const u = new URL(String(url));
      assert.equal(u.pathname, "/api/v1/external/boards/BOARD_ID/records/export", "the page shows the BOARD_ID placeholder");
      assert.equal(init.headers.Authorization, "Bearer placeholder-not-a-key");
      cursors.push(u.searchParams.get("cursor"));
      return answers.shift();
    };
    const { exportAllRecords } = load("js-export", ["exportAllRecords"], { fetch, setTimeout: timers.setTimeout });
    const records = await exportAllRecords();
    assert.deepEqual(records.map((r) => r.id), ["a", "b", "c", "d", "e", "f"], "every record, once");
    assert.deepEqual(cursors, [null, "k2", "k3", "k3"], "continues from the end line's cursor, then the last checkpoint; a 429 repeats it");
    assert.ok(timers.waits.includes(4000), "waits Retry-After");
  });

  test("never complete: it gives up loudly after repeated attempts without progress; a refusal is thrown at once", async () => {
    const timers = fakeTimers();
    const stuck = load("js-export", ["exportAllRecords"], { fetch: async () => ndjson([{ type: "start", complete: false }, rec("a")]), setTimeout: timers.setTimeout });
    await assert.rejects(stuck.exportAllRecords(), /Export incomplete \(no end line\)/);
    const denied = load("js-export", ["exportAllRecords"], { fetch: async () => response(404, { error: { code: "NOT_FOUND", message: "Board not found" } }), setTimeout: timers.setTimeout });
    await assert.rejects(denied.exportAllRecords(), /404 NOT_FOUND: Board not found/);
    const ended = load("js-export", ["exportAllRecords"], { fetch: async () => ndjson([{ type: "end", complete: false, reason: "error", cursor: null }]), setTimeout: timers.setTimeout });
    await assert.rejects(ended.exportAllRecords(), /Export incomplete \(error\)/);
  });
});

describe("Documentation: the other complete-read examples", () => {
  test("Apps Script, n8n Code node and Postman script are valid JavaScript; each checks completeness and retries 429/503", () => {
    const apps = renderedExample("apps");
    assert.doesNotThrow(() => new Function(apps));
    assert.match(apps, /JARC_CURSOR/); assert.match(apps, /status === 429 \|\| status === 503/); assert.match(apps, /hasMore === true/); assert.match(apps, /COMPLETE/);
    const n8n = renderedExample("n8n");
    assert.doesNotThrow(() => new Function("$input", n8n.slice(n8n.indexOf("  const pages")).replace(/^ {2}/gm, "")));
    assert.match(n8n, /Limit Pages Fetched:\s+off/);
    const postman = renderedExample("postman");
    assert.match(postman, /ONE page/);
    assert.doesNotThrow(() => new Function("pm", postman.slice(postman.indexOf("const code"), postman.indexOf("\n5. "))));
    const m = renderedExample("m");
    for (const part of ["records/export", "Lines.FromBinary", "Json.Document", "Timeout = #duration", "ManualStatusHandling = {429, 503}", "Retry-After", "Table.Distinct", "error \"The JARC export is incomplete"]) assert.ok(m.includes(part), part);
    assert.match(renderedExample("automate"), /"retryPolicy"/);
    assert.match(renderedExample("curl-export"), /records\/export[\s\S]*tail -n 1/);
    assert.match(renderedExample("python"), /iter_lines\(\)[\s\S]*end\.get\("complete"\) is True/);
  });

  test("Create API key → Connect an application shows the same complete-read examples", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "..", "..", "site", "assets", "ApiTokenDocs.js"), "utf8");
    const sandbox = { window: {} };
    vm.runInNewContext(source, sandbox);
    const ex = sandbox.window.ApiTokenDocs.examples(BASE, BOARD);
    assert.ok(ex.jsExport.includes(`${API}/boards/${BOARD}/records/export`));
    assert.ok(ex.m.includes(`${API}/boards/${BOARD}`));
  });
});

describe("Documentation: Node.js write example", () => {
  const names = ["createRecord", "updateRecord", "archiveRecord", "findByReference", "newCreateAttempt"];
  const record = (over = {}) => ({ id: RECORD, boardId: BOARD, archived: false, version: 3, values: { status: "Working on it" }, ...over });
  const ACCEPTED = ["limit", "cursor", "groupId", "includeArchived", "updatedSince", "columns"];
  // A fetch that records every call; answers come from fn(call index, parsed request).
  const recorder = (fn) => {
    const calls = [];
    const fetch = async (url, init) => { const u = new URL(String(url)); const c = { method: init.method, path: u.pathname, q: Object.fromEntries(u.searchParams), key: init.headers["Idempotency-Key"] }; calls.push(c); return fn(calls.length - 1, c); };
    return { calls, fetch };
  };
  const page = (items, nextCursor = null) => response(200, { items, pagination: { nextCursor } });

  test("findByReference → found: lists and compares every page (no value filter exists), archived too, since just before the first try", async () => {
    const pages = [page([{ id: "r1", values: { order: "ORDER-1" } }, { id: "r2", values: { order: null } }], "c1"), page([{ id: "r3", values: { order: "ORDER-1042" } }])];
    const r = recorder((i) => pages[i]);
    const { findByReference } = load("js-write", names, { fetch: r.fetch, setTimeout: fakeTimers().setTimeout });
    const result = await findByReference(BOARD, "order", "ORDER-1042", new Date("2026-03-02T08:15:00.000Z"));
    assert.equal(result.outcome, "found"); assert.deepEqual(result.records.map((x) => x.id), ["r3"]);
    assert.equal(r.calls.length, 2);
    for (const c of r.calls) {
      assert.equal(c.method, "GET"); assert.equal(c.path, `/api/v1/external/boards/${BOARD}/records`); assert.equal(c.key, undefined, "a lookup never sends a key");
      assert.deepEqual([c.q.columns, c.q.includeArchived, c.q.updatedSince, c.q.limit], ["order", "true", "2026-03-02T08:14:00.000Z", "500"]);
      // Only query parameters the records list really accepts (routes/external-api.js parseRecordQuery + columns).
      assert.ok(Object.keys(c.q).every((k) => ACCEPTED.includes(k)), Object.keys(c.q).join());
    }
    assert.deepEqual(r.calls.map((c) => c.q.cursor), [undefined, "c1"]);
  });

  test("findByReference: the reference is not unique in JARC, so every match is returned; an unknown first-use time lists everything", async () => {
    const r = recorder(() => page([{ id: "a", values: { order: "ORDER-7" } }, { id: "b", values: { order: "ORDER-7" } }]));
    const { findByReference } = load("js-write", names, { fetch: r.fetch, setTimeout: fakeTimers().setTimeout });
    const result = await findByReference(BOARD, "order", "ORDER-7", undefined);
    assert.equal(result.outcome, "found"); assert.deepEqual(result.records.map((x) => x.id), ["a", "b"]);
    assert.equal(r.calls[0].q.updatedSince, undefined, "no time filter when the first-use time is unknown");
  });

  test("findByReference → inconclusive on an error mid-pagination, on a 4xx, or at the page limit; it never sends a create", async () => {
    const timers = fakeTimers();
    const broken = recorder((i) => { if (i === 0) return page([{ id: "r1", values: { order: "x" } }], "c1"); throw new TypeError("fetch failed"); });
    const one = load("js-write", names, { fetch: broken.fetch, setTimeout: timers.setTimeout });
    const midway = await one.findByReference(BOARD, "order", "ORDER-1042", new Date());
    assert.equal(midway.outcome, "inconclusive"); assert.match(String(midway.error), /fetch failed/);
    assert.ok(broken.calls.every((c) => c.method === "GET"), "no create after an inconclusive lookup");
    const refused = recorder(() => response(404, { error: { code: "NOT_FOUND", message: "x" } }));
    const two = load("js-write", names, { fetch: refused.fetch, setTimeout: timers.setTimeout });
    assert.equal((await two.findByReference(BOARD, "order", "ORDER-1042", new Date())).outcome, "inconclusive");
    const endless = recorder((i) => page([], `c${i + 1}`));
    const three = load("js-write", names, { fetch: endless.fetch, setTimeout: timers.setTimeout });
    const limited = await three.findByReference(BOARD, "order", "ORDER-1042", new Date(), 3);
    assert.deepEqual([limited.outcome, endless.calls.length], ["inconclusive", 3], "bounded: pages not all read is not 'not found'");
    assert.ok([...refused.calls, ...endless.calls].every((c) => c.method === "GET"));
  });

  test("findByReference de-duplicates by record id, keeping the LAST copy (a record edited during the read comes again)", async () => {
    const pages = [
      page([{ id: "r1", version: 1, values: { order: "ORDER-9" } }, { id: "r2", version: 1, values: { order: "ORDER-9" } }], "c1"),
      page([{ id: "r1", version: 2, values: { order: "ORDER-9" } }, { id: "r2", version: 2, values: { order: "CHANGED" } }])
    ];
    const r = recorder((i) => pages[i]);
    const { findByReference } = load("js-write", names, { fetch: r.fetch, setTimeout: fakeTimers().setTimeout });
    const result = await findByReference(BOARD, "order", "ORDER-9", new Date());
    assert.equal(result.outcome, "found");
    assert.deepEqual(result.records.map((x) => [x.id, x.version]), [["r1", 2]], "each record once, as last seen; r2 no longer matches");
    const gone = recorder((i) => [page([{ id: "r2", values: { order: "ORDER-9" } }], "c1"), page([{ id: "r2", values: { order: "CHANGED" } }])][i]);
    const two = load("js-write", names, { fetch: gone.fetch, setTimeout: fakeTimers().setTimeout });
    assert.deepEqual(await two.findByReference(BOARD, "order", "ORDER-9", new Date()), { outcome: "not_found" }, "its last copy decides");
  });

  test("createRecord requires the attempt: no default that silently makes a new key", async () => {
    const r = recorder(() => response(201, { record: record() }));
    let made = 0;
    const { createRecord } = load("js-write", names, { fetch: r.fetch, setTimeout: fakeTimers().setTimeout, require: () => ({ randomUUID: () => `k-${made++}` }) });
    for (const missing of [undefined, null, {}, { idempotencyKey: 12 }, "a-bare-key"]) {
      await assert.rejects(createRecord(BOARD, { status: "x" }, missing), (e) => e instanceof TypeError && /needs the attempt you stored/.test(e.message), String(missing));
    }
    assert.equal(made, 0, "no key is made by createRecord"); assert.equal(r.calls.length, 0, "nothing sent");
    assert.match(renderedExample("js-write"), /async function createRecord\(boardId, values, attempt\) \{/);
    assert.match(renderedExample("js-write"), /createRecord requires the attempt; every retry passes the SAME stored attempt, never a new one/);
  });

  test("the docs and the API's 409 messages: reconcile before a new key after REUSED; decide after record_deleted", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "..", "..", "site", "assets", "ApiTokenDocs.js"), "utf8");
    const sandbox = { window: {} };
    vm.runInNewContext(source, sandbox);
    const html = sandbox.window.ApiTokenDocs.html((v) => String(v ?? ""), BASE);
    const { REUSED_MESSAGE, GONE_MESSAGE } = require("../src/services/api-idempotency-service");
    assert.equal(REUSED_MESSAGE, "This Idempotency-Key was already used with a different request. Use a new key for a new record. If this was a retry of an earlier create, reconcile before using a new key.");
    assert.equal(GONE_MESSAGE, "The record created with this Idempotency-Key no longer exists (it was deleted). Decide whether to create it again; if so, use a new key.");
    assert.match(html, /<code>409 IDEMPOTENCY_KEY_REUSED<\/code>\. Use a new key for a new record\. If this was a retry of an earlier create, reconcile before using a new key\./);
    assert.match(html, /<code>record_deleted<\/code>\. Decide whether to create it again; if so, use a new key\./);
    assert.match(html, /Use a new key for a new record\. If this was a retry of an earlier create, reconcile before using a new key\. With details\.reason record_deleted: the record created with this key no longer exists \(it was deleted\); decide whether to create it again, and if so, use a new key\./);
    assert.doesNotMatch(html, /Use a new key for a different record/);
  });

  test("findByReference → not_found only after every page was read without an error; still no automatic create", async () => {
    const r = recorder((i) => (i === 0 ? page([{ id: "x", values: { order: "OTHER" } }], "c1") : page([])));
    const { findByReference } = load("js-write", names, { fetch: r.fetch, setTimeout: fakeTimers().setTimeout });
    assert.deepEqual(await findByReference(BOARD, "order", "ORDER-1042", new Date()), { outcome: "not_found" });
    assert.deepEqual(r.calls.map((c) => c.method), ["GET", "GET"], "nothing but the lookup: the caller decides");
  });

  test("createRecord refuses to send when the key's first-use time is unknown or near/over 24 hours: RECONCILIATION_REQUIRED, no request", async () => {
    const r = recorder(() => response(201, { record: record() }));
    const { createRecord, newCreateAttempt } = load("js-write", names, { fetch: r.fetch, setTimeout: fakeTimers().setTimeout, require: () => ({ randomUUID: () => "k-1" }) });
    const fresh = newCreateAttempt();
    assert.equal(fresh.idempotencyKey, "k-1"); assert.ok(fresh.firstUsedAt instanceof Date && Date.now() - fresh.firstUsedAt.getTime() < 5000, "the time is recorded with the key");
    const cases = [
      [{ idempotencyKey: "k-old", firstUsedAt: new Date(Date.now() - 25 * 3600 * 1000) }, "key_expired"],
      [{ idempotencyKey: "k-edge", firstUsedAt: new Date(Date.now() - 23.5 * 3600 * 1000) }, "key_expired"],
      [{ idempotencyKey: "k-unknown" }, "first_use_unknown"],
      [{ idempotencyKey: "k-null", firstUsedAt: null }, "first_use_unknown"],
      [{ idempotencyKey: "k-bad", firstUsedAt: new Date("not a date") }, "first_use_unknown"]
    ];
    for (const [attempt, reason] of cases) {
      await assert.rejects(createRecord(BOARD, { status: "x" }, attempt), (e) => e.code === "RECONCILIATION_REQUIRED" && e.reason === reason && e.attempt === attempt, reason);
    }
    assert.equal(r.calls.length, 0, "no create was sent, not even with the same key");
  });

  test("the example never switches keys and never creates again by itself: a create that keeps failing throws, one key, bounded", async () => {
    const timers = fakeTimers(), keys = [];
    let made = 0;
    const { createRecord, newCreateAttempt } = load("js-write", names, { fetch: async (url, init) => { keys.push(init.headers["Idempotency-Key"]); throw new TypeError("fetch failed"); }, setTimeout: timers.setTimeout, require: () => ({ randomUUID: () => `k-${made++}` }) });
    await assert.rejects(createRecord(BOARD, { status: "x" }, newCreateAttempt()), /fetch failed/);
    assert.equal(made, 1); assert.equal(keys.length, 5); assert.ok(keys.every((k) => k === "k-0"));
    assert.ok(timers.waits.reduce((a, b) => a + b, 0) <= 5 * 60 * 1000, "a bounded retry budget, far inside 24 hours");
    const code = renderedExample("js-write");
    assert.doesNotMatch(code, /findByReference\([^)]*\)[\s\S]{0,200}createRecord\(/, "no create follows a lookup in the example's code");
    assert.match(code, /never creates again by itself, not even after "not_found"/);
  });

  test("the docs state the 24-hour rule, reconciliation before any further create, and no automatic create after a lookup", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "..", "..", "site", "assets", "ApiTokenDocs.js"), "utf8");
    const sandbox = { window: {} };
    vm.runInNewContext(source, sandbox);
    const html = sandbox.window.ApiTokenDocs.html((v) => String(v ?? ""), BASE);
    assert.match(html, /The guarantee lasts 24 hours from the key's first use/);
    assert.match(html, /After 24 hours JARC forgets the key\.<\/strong> The same key then acts like a new one and <strong>can create a second record/);
    assert.match(html, /expire while a very slow request is still running/);
    assert.match(html, /Retry with the same key only while you are sure you are inside those 24 hours<\/strong>, which means you recorded when you first used the key/);
    assert.match(html, /After 24 hours, or if you don't know when the key was first used, don't send another create, not even with the same key\.<\/strong> First reconcile/);
    assert.match(html, /helps you <strong>find<\/strong> it; JARC does not enforce that such a value is unique/);
    assert.match(html, /The API can't search by value, so list and compare/);
    assert.match(html, /A lookup that is incomplete or failed must never lead to another create on its own\.<\/strong>/);
    assert.match(html, /stop and have a person or your own system decide/);
    assert.match(html, /Even when a complete lookup finds nothing, decide deliberately; never create again automatically/);
    assert.match(html, /retry with the same key \(inside its 24 hours\) before you ever switch keys/);
    assert.doesNotMatch(html, /Create again, with a <strong>new<\/strong> key, only when the list shows no such record/, "the automatic-sounding step is gone");
    assert.doesNotMatch(html, /retry with the same key first<\/strong>, before anything else/);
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
    const { createRecord, newCreateAttempt } = load("js-write", names, { fetch, setTimeout: timers.setTimeout, require: (m) => { assert.equal(m, "node:crypto"); return { randomUUID: () => `7d0f6a52-3c1e-4b8a-9f0e-2a6b5d8e1f4${made++}` }; } });
    const created = await createRecord(BOARD, { status: "Working on it" }, newCreateAttempt());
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
    assert.equal((await createRecord(BOARD, { status: "Working on it" }, { idempotencyKey: "saved-key-1", firstUsedAt: new Date(Date.now() - 60 * 1000) })).id, RECORD);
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
    const { createRecord, newCreateAttempt } = load("js-write", names, { fetch: async () => { calls += 1; return response(400, { error: { code: "UNSUPPORTED_COLUMN", message: "x", details: { field: "files" } } }); }, setTimeout: timers.setTimeout });
    await assert.rejects(createRecord(BOARD, { files: [] }, newCreateAttempt()), (e) => e.code === "UNSUPPORTED_COLUMN" && e.status === 400 && e.details.field === "files");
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

  test("update: 409 COLUMN_CHANGED (a column changed type while saving) is handled like VERSION_CONFLICT: read again, re-apply", async () => {
    const timers = fakeTimers(), seen = [];
    const answers = [
      response(200, { record: record({ version: 3 }) }),
      response(409, { error: { code: "COLUMN_CHANGED", message: "x", details: { columns: ["status"] } } }),
      response(200, { record: record({ version: 3, values: { status: "Stuck" } }) }),
      response(200, { record: record({ version: 4, values: { status: "Done" } }) })
    ];
    const fetch = async (url, init) => { seen.push({ method: init.method, body: init.body ? JSON.parse(init.body) : undefined }); return answers.shift(); };
    const { updateRecord } = load("js-write", names, { fetch, setTimeout: timers.setTimeout });
    const done = await updateRecord(RECORD, () => ({ status: "Done" }));
    assert.equal(done.version, 4);
    assert.deepEqual(seen.map((s) => s.method), ["GET", "PATCH", "GET", "PATCH"], "the columns may have changed: the change is decided again on a fresh read");
    assert.deepEqual(timers.waits, []);
  });

  test("create: 409 COLUMN_CHANGED is not retried automatically (the caller retries the SAME stored attempt and body)", async () => {
    const timers = fakeTimers(); let calls = 0;
    const { createRecord, newCreateAttempt } = load("js-write", names, { fetch: async () => { calls += 1; return response(409, { error: { code: "COLUMN_CHANGED", message: "x", details: { columns: ["status"] } } }); }, setTimeout: timers.setTimeout });
    await assert.rejects(createRecord(BOARD, { status: "Done" }, newCreateAttempt()), (e) => e.code === "COLUMN_CHANGED" && e.status === 409);
    assert.equal(calls, 1);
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
