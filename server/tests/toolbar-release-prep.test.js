// T1–T3 release preparation (doc 11 / 13; synthetic data only, no database except stubs):
//   - the resource limits are exactly those the release documents (one test);
//   - long values in the Quick filters panel (the real QuickFilters.js + FilterValues.js + BoardModel.js in Node): two values sharing
//     their first 500 characters are two disabled entries with their own counts, a cell that IS those 500 characters is a third,
//     choosable entry, and nothing ever builds a condition from a shortened value; a complete board marks its long values the same;
//   - allowDiskUse refused by the server (RecordRepository.facets, stub collection): asked again once without it, never a loop.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path"), vm = require("vm");
const { loadBrowser } = require("./support/browser-model");
const FV = require("../../site/assets/FilterValues.js");
const F = require("../src/domain/record-filter");
const facets = require("../src/domain/record-facets");
const { FacetCache } = require("../src/services/facet-cache");
const { inFlightLimiter } = require("../src/routes/in-flight");
const { RecordRepository, refusesDiskUse } = require("../src/repositories/mongo/record-repository");

const ASSETS = path.resolve(__dirname, "..", "..", "site", "assets");
const SRC = path.resolve(__dirname, "..", "src");
const ME = "user:aaaaaaaaaaaaaaaaaaaaaaaa";
const plain = (v) => JSON.parse(JSON.stringify(v)); // values from the browser context (another realm)

describe("release limits", () => {
  test("cache 32 MB / 1 MB per answer; 21 values per column; per person 2 Quick counts / 4 counts, in all 10 / 20; bounded wait; 6,000-character filter", async () => {
    const cache = new FacetCache();
    assert.equal(cache.maxBytes, 32 * 1024 * 1024, "cache: 32 MB in all");
    assert.equal(cache.maxEntryBytes, 1024 * 1024, "cache: 1 MB per answer");
    // The panel asks for 21 values per column (20 shown + Blank).
    const ctx = vm.createContext({ window: {} });
    vm.runInContext(fs.readFileSync(path.join(ASSETS, "QuickFilters.js"), "utf8"), ctx, { filename: "QuickFilters.js" });
    assert.equal(ctx.window.QuickFilters.TOP, 20); assert.equal(ctx.window.QuickFilters.ASK, 21);
    // Running at once (routes/resources.js defaults): counts 4 per person / 20 in all; Quick counts 2 per person / 10 in all.
    const routes = fs.readFileSync(path.join(SRC, "routes", "resources.js"), "utf8");
    assert.match(routes, /countRunning = inFlightLimiter\(\{ perKey: 4, global: 20 \}\)/);
    assert.match(routes, /facetRunning = inFlightLimiter\(\{ perKey: 2, global: 10 \}\)/);
    // The wait in line is bounded (default 2 s, then null → 429 + Retry-After), and the caps hold with those numbers.
    assert.match(fs.readFileSync(path.join(SRC, "routes", "in-flight.js"), "utf8"), /function inFlightLimiter\(\{ perKey = 2, global = 8, queueMs = 2000, maxQueuedPerKey = 4, maxQueued = 64 \} = \{\}\)/);
    const lim = inFlightLimiter({ perKey: 2, global: 10 });
    const held = [await lim("a"), await lim("a")];
    const started = Date.now(), third = await lim("a"), waited = Date.now() - started;
    assert.equal(third, null, "a third Quick count for the same person gets no slot"); assert.ok(waited >= 1900 && waited < 4000, `waited ${waited} ms`);
    const others = []; for (let i = 0; i < 8; i += 1) others.push(await lim(`p${i}`));
    assert.ok(others.every((r) => typeof r === "function"), "10 in all");
    held.forEach((r) => r()); others.forEach((r) => r());
    // The filter: 6,000 characters as JSON (server and browser), 500 per value (the long-value limit).
    assert.equal(F.MAX.text, 6000); assert.equal(F.MAX.value, 500); assert.equal(facets.VALUE_MAX, 500);
    const { window } = loadBrowser();
    assert.equal(window.BoardModel.FILTER_LIMITS.text, 6000); assert.equal(window.BoardModel.FILTER_LIMITS.value, 500);
  });
});

// The real panel code over a real browser model; the server's answer is given directly (what GET .../facets returns).
async function panel(records, facetsAnswer, source = "server") {
  const { window } = loadBrowser({ extra: ["QuickFilters.js"] });
  const m = new window.BoardModel(new window.StorageService(new window.LocalAsyncAdapter()));
  await m.init();
  m.screen = "board"; m.currentBoardId = m.workspace.boards[0].id; m.me = ME;
  m.board.columns = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "memo", label: "Memo", type: "text" }];
  m.board.records = records.map((r, i) => ({ id: `r${i}`, ...r }));
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const view = { escape: esc, attr: esc, pill: esc, cssColor: () => "#000", initials: (t) => String(t).slice(0, 2), toast(msg) { this.toasts.push(msg); }, toasts: [] };
  const qf = new window.QuickFilters({ model: m, view, update() {}, root: null });
  qf.result = { sig: "x", source, total: records.length, facets: facetsAnswer, today: null };
  qf.changed = function (error) { if (error) view.toast(error); };
  return { window, m, qf, view };
}
const HEAD = "k".repeat(500);

describe("long values in the Quick filters panel", () => {
  test("server answer: same 500-character beginning → two disabled entries with their own counts; the exact 500-character value stays choosable", async () => {
    const answer = { memo: { values: [{ value: "", count: 2 }, { value: HEAD, count: 2, truncated: true, hash: "111" }, { value: HEAD, count: 1, truncated: true, hash: "222" }, { value: HEAD, count: 1 }], more: false } };
    const { m, qf, window } = await panel([], answer);
    const column = m.board.columns.find((c) => c.key === "memo");
    const list = qf.choices(column).filter((x) => x.value === HEAD);
    assert.equal(list.length, 3, "three entries: two long values and the exact one (never merged)");
    assert.deepEqual(plain(list.map((x) => [x.truncated, x.hash ?? null, qf.countText("memo", x.value, x.truncated, x.hash)])), [[true, "111", "2"], [true, "222", "1"], [false, null, "1"]]);
    // The markup: the long ones are disabled and marked; the exact one is a normal choice.
    const html = qf.columnHtml(column, true);
    const buttons = [...html.matchAll(/<button type="button" role="checkbox"[^>]*>/g)].map((x) => x[0]).filter((b) => b.includes(`data-value="${HEAD}"`));
    assert.equal(buttons.length, 3);
    assert.equal(buttons.filter((b) => b.includes("is-truncated") && b.includes("disabled")).length, 2);
    assert.equal(buttons.filter((b) => !b.includes("disabled")).length, 1);
    // A click that reaches a truncated entry anyway (no disabled attribute) builds no condition.
    const truncatedTarget = { dataset: { key: "memo", value: HEAD }, disabled: false, classList: { contains: (c) => c === "is-truncated" } };
    qf.onAction("qf-value", truncatedTarget);
    assert.ok(!m.viewFilter, "no condition from a shortened value");
    // The exact value is chosen exactly (500 characters, an `in` condition on the whole text).
    qf.onAction("qf-value", { dataset: { key: "memo", value: HEAD }, disabled: false, classList: { contains: () => false } });
    assert.deepEqual(JSON.parse(JSON.stringify(m.viewFilter)), { op: "and", rules: [{ key: "memo", cmp: "in", values: [HEAD] }] });
    assert.ok(!window.BoardModel.filterLimitError(m.viewFilter), "within the server limits");
  });

  test("an answer without hashes (older server) still lists each long entry once with its count; Blank is unaffected", async () => {
    const answer = { memo: { values: [{ value: "", count: 3 }, { value: HEAD, count: 4, truncated: true }, { value: "short", count: 1 }], more: false } };
    const { m, qf } = await panel([], answer);
    const column = m.board.columns.find((c) => c.key === "memo"), list = qf.choices(column);
    assert.deepEqual(plain(list.map((x) => [x.value === HEAD ? "HEAD" : x.value, x.truncated, qf.countText("memo", x.value, x.truncated, x.hash)])), [["HEAD", true, "4"], ["short", false, "1"], ["", false, "3"]]);
  });

  test("a complete board (counted here): values over 500 characters are marked as the server marks them, each counted whole", async () => {
    const rows = [{ serial: "A1", memo: `${HEAD}-alpha` }, { serial: "A2", memo: `${HEAD}-alpha` }, { serial: "B1", memo: `${HEAD}-beta` }, { serial: "E1", memo: HEAD }, { serial: "N1", memo: "" }];
    const { window, m } = await panel(rows, {}, "local");
    const r = FV.localFacets(m, ["memo"]);
    const v = r.facets.memo.values.map((x) => [x.value === HEAD ? "HEAD" : x.value.startsWith(HEAD) ? x.value.slice(500) : x.value, x.count, Boolean(x.truncated)]);
    assert.deepEqual(plain(v), [["", 1, false], ["-alpha", 2, true], ["HEAD", 1, false], ["-beta", 1, true]]);
    // Choosing the exact value shows exactly that record; Blank shows only the blank one.
    FV.setSelection(m, "memo", [HEAD]); assert.deepEqual(plain(m.visibleRows.map((x) => x.serial)), ["E1"]);
    FV.setSelection(m, "memo", [""]); assert.deepEqual(plain(m.visibleRows.map((x) => x.serial)), ["N1"]);
    // A whole long value can't become a condition (over the server's 500): refused with a message, never shortened.
    const before = JSON.stringify(m.viewFilter);
    assert.match(FV.setSelection(m, "memo", [`${HEAD}-alpha`]), /\S/);
    assert.equal(JSON.stringify(m.viewFilter), before);
  });
});

describe("allowDiskUse refused by the server (RecordRepository.facets)", () => {
  const stub = (behaviour) => {
    const calls = [];
    const collection = { aggregate(stages, options) { calls.push(options); return { toArray: async () => behaviour(options, calls.length) }; } };
    const repo = Object.create(RecordRepository.prototype); repo.collection = collection;
    return { repo, calls };
  };
  const pipeline = [{ $match: { archived: false } }, { $facet: { __total: [{ $group: { _id: null, n: { $sum: 1 } } }] } }];
  const atlas = () => Object.assign(new Error("allowDiskUse is not allowed in this atlas tier"), { code: 8000, codeName: "AtlasError" });

  test("refused once → asked again without it, then never sent again; the time left is passed on", async () => {
    const { repo, calls } = stub((options) => { if (options.allowDiskUse) throw atlas(); return [{ __total: [{ n: 3 }] }]; });
    assert.deepEqual(await repo.facets("b", pipeline, { maxTimeMS: 2000 }), { __total: [{ n: 3 }] });
    assert.equal(calls.length, 2); assert.equal(calls[0].allowDiskUse, true); assert.equal(calls[1].allowDiskUse, undefined);
    assert.ok(calls[1].maxTimeMS > 0 && calls[1].maxTimeMS <= 2000);
    await repo.facets("b", pipeline, { maxTimeMS: 2000 });
    assert.equal(calls.length, 3); assert.equal(calls[2].allowDiskUse, undefined, "not sent again");
  });

  test("refused, and the second attempt fails too → that error is thrown (two attempts, never a loop)", async () => {
    const { repo, calls } = stub((options) => { if (options.allowDiskUse) throw atlas(); throw Object.assign(new Error("Exceeded memory limit"), { code: 292 }); });
    await assert.rejects(repo.facets("b", pipeline, { maxTimeMS: 2000 }), (e) => e.code === 292);
    assert.equal(calls.length, 2);
  });

  test("other errors are not a refusal of the option: thrown at once, the option kept", async () => {
    for (const error of [{ code: 50, codeName: "MaxTimeMSExpired", message: "operation exceeded time limit" }, { code: 292, message: "Exceeded memory limit for $group, but didn't allow external spilling; pass allowDiskUse:true to opt in." }, { code: 10334, message: "BSONObjectTooLarge" }, { code: 8000, codeName: "AtlasError", message: "user is not allowed to do action [aggregate]" }]) {
      assert.equal(refusesDiskUse(Object.assign(new Error(error.message), error)), false, error.message);
      const { repo, calls } = stub(() => { throw Object.assign(new Error(error.message), error); });
      await assert.rejects(repo.facets("b", pipeline, { maxTimeMS: 2000 }));
      assert.equal(calls.length, 1); assert.equal(repo.diskUseRefused, undefined);
    }
    assert.equal(refusesDiskUse(Object.assign(new Error("x"), { code: 8000, codeName: "AtlasError", errmsg: "allowDiskUse is not allowed in this atlas tier" })), true);
    assert.equal(refusesDiskUse(Object.assign(new Error("BSON field 'aggregate.allowDiskUse' is an unknown field."), { code: 40415 })), true);
  });
});

// The read-only release checks' guard rails (scripts/lib/read-only-check.js), without a database. Real MongoDB: toolbar-review12-scripts-real.
describe("read-only checks: where they connect, what they send, when they stop", () => {
  const lib = require("../scripts/lib/read-only-check");
  const { EventEmitter } = require("events");
  test("loopback only, or --production-read-only with the connection string from JARC_READ_ONLY_CHECK_URI (never --uri)", () => {
    assert.deepEqual(lib.target(["--uri", "mongodb://127.0.0.1:27017", "--db", "x"], {}), { uri: "mongodb://127.0.0.1:27017", dbName: "x", production: false, pauseMs: 0 });
    assert.throws(() => lib.target(["--uri", "mongodb+srv://cluster.example.net", "--db", "x"], {}), /only connects to a loopback MongoDB/);
    assert.throws(() => lib.target(["--uri", "mongodb://127.0.0.1.example.net:27017", "--db", "x"], {}), /only connects to a loopback MongoDB/);
    assert.equal(lib.target(["--uri", "mongodb://u:p@127.0.0.1:27027/?authSource=admin&directConnection=true", "--db", "x"], {}).production, false, "a loopback URI with a user");
    for (const other of ["mongodb://127.0.0.1@evil.example.net:27017", "mongodb://u@127.0.0.1,evil.example.net:27017", "mongodb+srv://127.0.0.1", "mongodb://localhost.evil.example.net"]) assert.throws(() => lib.target(["--uri", other, "--db", "x"], {}), /only connects to a loopback MongoDB/, other);
    assert.throws(() => lib.target(["--production-read-only", "--db", "x"], {}), /needs JARC_READ_ONLY_CHECK_URI/);
    assert.throws(() => lib.target(["--production-read-only", "--uri", "mongodb+srv://a.example.net", "--db", "x"], { JARC_READ_ONLY_CHECK_URI: "mongodb+srv://a.example.net" }), /never from --uri/);
    const prod = lib.target(["--production-read-only", "--db", "x"], { JARC_READ_ONLY_CHECK_URI: "mongodb+srv://u:secret@a.example.net/" });
    assert.equal(prod.production, true); assert.equal(prod.pauseMs, 250, "a pause between boards by default in production");
    assert.throws(() => lib.target(["--uri", "mongodb://127.0.0.1", "--db", "x; drop"], {}), /Usage/);
  });
  test("the command watch: anything but a read, a read without maxTimeMS, or an aggregate that writes stops the run", async () => {
    class FakeClient extends EventEmitter { constructor(uri, options) { super(); this.options = options; } async connect() {} db() { return {}; } async close() {} }
    const exits = [], problems = [];
    const { client } = await lib.connect({ uri: "mongodb://127.0.0.1" }, { MongoClient: FakeClient, exit: (c) => exits.push(c), onViolation: (p) => problems.push(p) });
    assert.equal(client.options.readPreference, "secondaryPreferred"); assert.equal(client.options.monitorCommands, true); assert.equal(client.options.maxPoolSize, 1);
    const errors = console.error; console.error = () => {};
    try {
      for (const [commandName, command] of [["find", { maxTimeMS: 1000 }], ["aggregate", { maxTimeMS: 1000, pipeline: [{ $match: {} }] }], ["count", { maxTimeMS: 5 }], ["getMore", {}], ["hello", {}], ["endSessions", {}]]) client.emit("commandStarted", { commandName, command });
      assert.deepEqual(exits, [], "reads with maxTimeMS pass");
      for (const [commandName, command] of [["insert", {}], ["update", {}], ["delete", {}], ["findAndModify", { maxTimeMS: 5 }], ["createIndexes", {}], ["dropDatabase", {}], ["find", {}], ["aggregate", { pipeline: [] }], ["aggregate", { maxTimeMS: 9, pipeline: [{ $match: {} }, { $merge: "x" }] }], ["aggregate", { maxTimeMS: 9, pipeline: [{ $out: "x" }] }]]) client.emit("commandStarted", { commandName, command });
    } finally { console.error = errors; }
    assert.equal(exits.length, 10); assert.ok(exits.every((c) => c === 2));
    assert.deepEqual(problems.slice(0, 3), ["command insert is not a read", "command update is not a read", "command delete is not a read"]);
  });
  test("bounded: an error or a run over its bound stops the check with the step and the code only (never the message)", async () => {
    await assert.rejects(lib.bounded("count board 1/2", 100, async () => { throw Object.assign(new Error("value Alice Example"), { code: 2, codeName: "BadValue" }); }), (e) => e instanceof lib.CheckAborted && e.step === "count board 1/2" && e.detail.code === 2 && !JSON.stringify(e.detail).includes("Alice"));
    await assert.rejects(lib.bounded("slow", 10, () => new Promise((r) => setTimeout(() => r(1), 1700))), (e) => e.detail.reason === "over its bound");
    assert.equal(await lib.bounded("ok", 1000, async (ms) => ms), 1000, "the bound is the maxTimeMS given to the query");
  });
  test("the Flex check: accepted, refused (AtlasError 8000: the app falls back), or a time-out (stops); a large board is refused", async () => {
    const { allowDiskUseCheck } = require("../scripts/flex-allow-disk-use-check");
    const db = (aggregate, records = 10, calls = []) => ({ calls, collection: (name) => ({
      findOne: async (q, o) => { calls.push(["findOne", o.maxTimeMS]); return { _id: "b1" }; },
      countDocuments: async (q, o) => { calls.push(["count", o.maxTimeMS]); return records; },
      aggregate: (p, o) => { calls.push(["aggregate", o.maxTimeMS, o.allowDiskUse]); return { toArray: aggregate }; }
    }) });
    const ok = db(async () => [{ __total: [{ n: 10 }], groups: [{ _id: "g", n: 10 }] }]);
    assert.deepEqual({ ...(await allowDiskUseCheck(ok, 100005)), ms: 0 }, { board: 100005, records: 10, accepted: true, code: null, codeName: null, appFallsBack: false, ms: 0, total: 10, distinctGroups: 1 });
    assert.deepEqual(ok.calls, [["findOne", 2000], ["count", 2000], ["aggregate", 2000, true]], "one aggregation, maxTimeMS 2000");
    const refused = db(async () => { throw Object.assign(new Error("allowDiskUse is not allowed in this atlas tier"), { code: 8000, codeName: "AtlasError" }); });
    const r = await allowDiskUseCheck(refused, 100005);
    assert.deepEqual([r.accepted, r.code, r.codeName, r.appFallsBack], [false, 8000, "AtlasError", true]);
    assert.equal(refused.calls.filter((c) => c[0] === "aggregate").length, 1, "not retried by the check");
    await assert.rejects(allowDiskUseCheck(db(async () => { throw Object.assign(new Error("t"), { code: 50, codeName: "MaxTimeMSExpired" }); }), 100005), (e) => e.detail.reason === "over its bound");
    const big = db(async () => [], 501);
    await assert.rejects(allowDiskUseCheck(big, 100005), (e) => e.step === "count"); assert.equal(big.calls.some((c) => c[0] === "aggregate"), false);
  });
});

// Owner decision (release prep): an older view's long setting is never rewritten, cut or refused, and filters exactly in the
// browser (small boards) and through serverQuery (large boards: the server applies values of any length up to 6,000 characters).
describe("older long settings and long conditions in the browser", () => {
  const V500 = "q".repeat(500), V501 = `${V500}x`, V5000 = "z".repeat(5000), NAME700 = `Legacy ${"n".repeat(693)}`;
  async function board() {
    const { window } = loadBrowser();
    const m = new window.BoardModel(new window.StorageService(new window.LocalAsyncAdapter()));
    await m.init();
    m.screen = "board"; m.currentBoardId = m.workspace.boards[0].id; m.me = ME;
    m.board.columns = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "memo", label: "Memo", type: "text" }, { key: "who", label: "Who", type: "owner" }, { key: "state", label: "State", type: "status", options: ["Open", "Done"] }];
    m.board.records = [["E500", V500], ["L501a", V501], ["L501b", V501], ["L5000", V5000], ["P5000", `${V5000.slice(0, 4999)}y`], ["S", "short"]].map(([serial, memo], i) => ({ id: `r${i}`, serial, memo, who: [], state: "Open" }));
    m.board.records.push({ id: "rw", serial: "WHO", memo: "", who: NAME700, state: "Done" });
    return { window, m };
  }
  const shown = (m) => plain(m.visibleRows.map((r) => r.serial).sort());
  test("conditions of 500 / 501 / 5,000 characters filter exactly in the browser (in, notIn, contains)", async () => {
    const { m } = await board();
    for (const [value, expected] of [[V500, ["E500"]], [V501, ["L501a", "L501b"]], [V5000, ["L5000"]]]) {
      m.setViewFilter({ op: "and", rules: [{ key: "memo", cmp: "in", values: [value] }] }); assert.deepEqual(shown(m), expected, `${value.length}`);
      m.setViewFilter({ op: "and", rules: [{ key: "memo", cmp: "notIn", values: [value] }] }); assert.equal(m.visibleRows.length, 7 - expected.length);
    }
    m.setViewFilter({ op: "and", rules: [{ key: "memo", cmp: "contains", values: [V5000.slice(0, 4999)] }] }); assert.deepEqual(shown(m), ["L5000", "P5000"]);
  });
  test("an older view with a 700-character person setting: kept as it is, exact here and in the server query, re-saved unchanged, never dropped by Quick choices", async () => {
    const { m } = await board();
    m.board.savedViews = [{ id: "v-old", name: "Older view", view: "table", personFilter: NAME700 }];
    m.applyView("v-old");
    assert.equal(m.personFilter, NAME700, "not lifted (a condition holds 500 characters), not cut");
    assert.ok(!m.viewFilter, "no rewritten condition");
    assert.deepEqual(shown(m), ["WHO"], "small board: exact in the browser");
    const sq = m.serverQuery();
    assert.deepEqual(plain(sq.also), { op: "and", rules: [{ key: "who", cmp: "in", values: [NAME700] }] }, "large board: the same condition goes to the server whole");
    // Quick choices on that column refuse with a message instead of dropping it; other columns still work alongside it.
    assert.match(FV.setSelection(m, "who", ["@me"]), /too long to show here/);
    assert.equal(m.togglePerson(ME), false);
    assert.equal(m.personFilter, NAME700);
    assert.equal(FV.setSelection(m, "state", ["Done"]), ""); assert.deepEqual(shown(m), ["WHO"]); assert.equal(m.personFilter, NAME700);
    // Saving the view keeps the setting exactly.
    assert.equal(plain(m.viewSnapshot()).personFilter, NAME700, "what Save writes");
    // Clear filters is the explicit way to remove it.
    m.clearAllFilters(); assert.equal(m.personFilter, ""); assert.equal(m.visibleRows.length, 7);
  });
  test("an older status setting longer than 500 characters is kept; the Quick status choice refuses instead of replacing it", async () => {
    const { m } = await board();
    const long = "S".repeat(600);
    m.board.savedViews = [{ id: "v-st", name: "Old status", view: "table", status: long }];
    m.applyView("v-st");
    assert.equal(m.status, long); assert.ok(!m.viewFilter);
    assert.equal(m.setQuickStatus("Done"), false); assert.equal(m.status, long);
    assert.match(FV.setSelection(m, "state", ["Done"]), /too long to show here/);
    assert.deepEqual(plain(m.serverQuery().also.rules[0]), { key: "state", cmp: "in", values: [long] });
  });
  test("short older settings are still lifted into conditions (T1 unchanged)", async () => {
    const { m } = await board();
    m.board.savedViews = [{ id: "v-short", name: "Short", view: "table", status: "Done" }];
    m.applyView("v-short");
    assert.equal(m.status, "All"); assert.deepEqual(plain(m.viewFilter), { op: "and", rules: [{ key: "state", cmp: "in", values: ["Done"] }] });
  });
});

// Check 5 approval bounds (owner): at most 300 boards / 500 personal-view documents, 10 s per read, 60 s for the whole run.
describe("check 5 (long-value-views.js): hard bounds", () => {
  const { longValueViews, BOUNDS } = require("../scripts/long-value-views");
  const { CheckAborted } = require("../scripts/lib/read-only-check");
  const stub = (counts, { delay = 0 } = {}) => {
    const calls = [];
    return { calls, collection: (name) => ({ find: (q, o) => { calls.push({ name, ...o }); return { toArray: async () => { if (delay) await new Promise((r) => setTimeout(r, delay)); return Array.from({ length: Math.min(counts[name], o.limit) }, () => (name === "boards" ? { savedViews: [] } : { views: [] })); } }; } }) };
  };
  test("the bounds are exactly 300 / 500 documents, 10 s per read, 60 s in all", () => {
    assert.deepEqual(plain(BOUNDS), { find: 10000, totalMs: 60000, maxDocs: { boards: 300, personalViews: 500 } });
  });
  test("within the limits: one more document is asked for than the limit (to know there are more); maxTimeMS 10 s", async () => {
    const db = stub({ boards: 300, personalViews: 500 });
    const r = await longValueViews(db);
    assert.equal(r.views.shared, 0);
    assert.deepEqual(db.calls.map((c) => [c.name, c.limit, c.maxTimeMS]), [["boards", 301, 10000], ["personalViews", 501, 10000]]);
  });
  test("more boards than 300, or personal views than 500: stops, reporting the step and the limit only", async () => {
    await assert.rejects(longValueViews(stub({ boards: 301, personalViews: 0 })), (e) => e instanceof CheckAborted && e.step === "boards" && e.detail.reason === "over its document limit" && e.detail.limit === 300);
    const db = stub({ boards: 10, personalViews: 501 });
    await assert.rejects(longValueViews(db), (e) => e.step === "personal views" && e.detail.limit === 500);
  });
  test("the run's 60 s budget: a read gets only what is left; past it, the check stops before the next read", async () => {
    let t = 0; const now = () => t;
    const db = stub({ boards: 1, personalViews: 1 });
    db.collection = ((orig) => (name) => { const c = orig(name); return { find: (q, o) => { const cur = c.find(q, o); if (name === "boards") t = 55000; return cur; } }; })(db.collection);
    await longValueViews(db, { now });
    assert.equal(db.calls[1].maxTimeMS, 5000, "the second read gets the 5 s left");
    t = 0; const late = stub({ boards: 1, personalViews: 1 });
    late.collection = ((orig) => (name) => { const c = orig(name); return { find: (q, o) => { const cur = c.find(q, o); if (name === "boards") t = 61000; return cur; } }; })(late.collection);
    await assert.rejects(longValueViews(late, { now }), (e) => e.detail.reason === "over the run's time budget");
    assert.equal(late.calls.length, 1, "nothing more is read");
  });
});

// Check 6 (server-version.js): the version only, within 5 s; no data read.
describe("check 6 (server-version.js)", () => {
  const { serverVersion, CLIENT_OPTIONS } = require("../scripts/server-version");
  const { CheckAborted } = require("../scripts/lib/read-only-check");
  const db = (answer) => ({ admin: () => ({ command: (cmd) => { assert.deepEqual(cmd, { buildInfo: 1 }); return answer(); } }) });
  test("prints { version } only, from buildInfo; timeouts at most 5 s", async () => {
    assert.deepEqual(await serverVersion(db(async () => ({ version: "8.0.12", gitVersion: "abc", modules: ["enterprise"], openssl: { running: "x" }, ok: 1 }))), { version: "8.0.12" });
    assert.ok(Object.values(CLIENT_OPTIONS).every((ms) => ms <= 5000), JSON.stringify(CLIENT_OPTIONS));
    assert.deepEqual(Object.keys(CLIENT_OPTIONS).sort(), ["connectTimeoutMS", "serverSelectionTimeoutMS", "socketTimeoutMS"]);
  });
  test("a slow answer stops at the bound; an error or an answer without a version stops with the code only", async () => {
    await assert.rejects(serverVersion(db(() => new Promise(() => {})), { timeoutMs: 50 }), (e) => e instanceof CheckAborted && e.detail.reason === "over its bound");
    await assert.rejects(serverVersion(db(async () => { throw Object.assign(new Error("secret host name"), { code: 13, codeName: "Unauthorized" }); })), (e) => e.detail.code === 13 && !JSON.stringify(e.detail).includes("secret"));
    await assert.rejects(serverVersion(db(async () => ({ ok: 1 }))), (e) => e.detail.reason === "no version in the answer");
  });
});
