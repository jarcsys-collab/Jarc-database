// R5-3 A: board-scoped conversion activation (JARC_COLUMN_CONVERSION_BOARD_IDS, Column plan 21 §3 "C1"). Local only: the
// in-memory fake MongoDB through the development API, synthetic data only.
//   - config: format, limits and errors that never echo the value; unset = an empty list (fail closed);
//   - switch on: only a listed board may preview / start / resume (403 CONVERSION_BOARD_NOT_ENABLED before any write), on the
//     conversion routes AND the session type-change route; an empty list refuses every board;
//   - a running job whose board leaves the list pauses (BOARD_NOT_ENABLED); Resume refused; Cancel and Undo still work;
//   - System Health and the board's capabilities report it as counts, never IDs; createDataLayer always restricts.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { startMongoApp, api } = require("./helpers");
const { ensureConversionCollections, CONVERSION_COLLECTIONS: CC } = require("../src/conversion/collections");
const { loadColumnConversion, loadConfig, ConfigError, MAX_CONVERSION_BOARDS } = require("../src/config");
const { createDataLayer } = require("../src/data-layer");
const { viewerView } = require("../src/routes/system-health");

const hex = (n) => n.toString(16).padStart(24, "0");
const A = "65a0000000000000000000a1", B = "65a0000000000000000000b2";

describe("JARC_COLUMN_CONVERSION_BOARD_IDS: parsing", () => {
  const load = (v) => loadColumnConversion({ JARC_FEATURE_COLUMN_CONVERSION: "true", JARC_COLUMN_CONVERSION_BOARD_IDS: v });
  test("unset or empty = no board (fail closed), also inside loadConfig", () => {
    assert.deepEqual(loadColumnConversion({ JARC_FEATURE_COLUMN_CONVERSION: "true" }).boardIds, []);
    assert.deepEqual(load("").boardIds, []);
    assert.deepEqual(loadConfig({}).columnConversion, { enabled: false, boardIds: [] });
    assert.ok(Object.isFrozen(loadConfig({}).columnConversion.boardIds));
  });
  test("comma-separated 24-hex board _ids, spaces around commas trimmed, at most 5; inert while the switch is off", () => {
    assert.deepEqual(load(A).boardIds, [A]);
    assert.deepEqual(load(` ${A} , ${B} `).boardIds, [A, B]);
    assert.equal(MAX_CONVERSION_BOARDS, 5);
    assert.equal(load(Array.from({ length: 5 }, (_, i) => hex(i + 1)).join(",")).boardIds.length, 5);
    assert.deepEqual(loadColumnConversion({ JARC_COLUMN_CONVERSION_BOARD_IDS: A }), { enabled: false, boardIds: [A] });
  });
  test("anything else stops startup with a ConfigError that never echoes the value", () => {
    const secretish = "65A0000000000000000000A1";
    for (const bad of [secretish, "100004", `${A},,${B}`, `${A},`, `${A},${A}`, `${A};${B}`, "all", "*", `${A} ${B}`, Array.from({ length: 6 }, (_, i) => hex(i + 1)).join(",")]) {
      assert.throws(() => load(bad), (e) => e instanceof ConfigError && /JARC_COLUMN_CONVERSION_BOARD_IDS/.test(e.message) && !e.message.includes(bad) && !e.message.includes(A), `refused: ${bad.slice(0, 30)}`);
    }
  });
});

describe("board list on the conversion routes (development API, fake MongoDB)", () => {
  let app, ws, svc;
  const state = { on: true };
  const call = (method, path, body) => api(app.url, method, `/api/v1${path}`, body);
  const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "kind", label: "Kind", type: "dropdown", options: ["a", "b", "c"] }];
  const board = async (id) => (await call("GET", `/boards/${id}`)).body.board;
  async function newBoard(records = 12) {
    const b = (await call("POST", `/workspaces/${ws.id}/boards`, { name: "List board", columns: COLUMNS })).body.board;
    const items = Array.from({ length: records }, (_, i) => ({ values: { serial: `Synthetic ${i}`, kind: ["a", "b", "c"][i % 3] } }));
    assert.equal((await call("POST", `/boards/${b.id}/records/batch`, { records: items })).status, 201);
    return board(b.id);
  }
  const jobsOf = (b) => app.db.collection(CC.jobs).find({ boardId: new ObjectId(b.id) }).toArray();
  const preview = (b) => call("POST", `/boards/${b.id}/columns/kind/conversions/preview`, { type: "dropdown", multiple: true });
  const start = (b, token) => call("POST", `/boards/${b.id}/columns/kind/conversions`, { type: "dropdown", multiple: true, previewToken: token });
  async function startListed(b) {
    const p = await preview(b);
    assert.equal(p.status, 200, JSON.stringify(p.body));
    const s = await start(b, p.body.preview.previewToken);
    assert.equal(s.status, 202, JSON.stringify(s.body));
    return s.body.conversion;
  }
  // Refused before any write: no job, the board document (version, lock, column) and the records exactly as before.
  async function assertUntouched(b, before) {
    const now = await board(b.id);
    assert.equal(now.version, before.version, "board version unchanged");
    assert.equal(now.columnState?.kind?.converting, undefined, "no lock");
    assert.equal(now.columns.find((c) => c.key === "kind").multiple, undefined, "column unchanged");
    assert.equal((await jobsOf(b)).length, 0, "no job");
    for (const r of await app.db.collection("records").find({ boardId: new ObjectId(b.id) }).toArray()) assert.equal(typeof r.values.kind, "string");
  }
  const refused = (res, what) => { assert.equal(res.status, 403, `${what}: ${JSON.stringify(res.body)}`); assert.equal(res.body.error.code, "CONVERSION_BOARD_NOT_ENABLED", what); };

  before(async () => {
    app = await startMongoApp();
    svc = app.dataLayer.services.conversions;
    await ensureConversionCollections(app.db);
    svc.switch = () => state.on;
    svc.engine.options = { ...svc.engine.options, graceMs: 0, pauseMs: 0, idlePauseMs: 0 };
    svc.engine.sleep = async () => {};
    svc.ready = null;
    ws = (await call("POST", "/workspaces", { name: "Board list" })).body.workspace;
  });
  after(async () => { svc.stopWorker(); await app.close(); });

  test("createDataLayer: config always restricts (missing or empty list = no board); only a bare function has no list", async () => {
    const make = (columnConversion) => createDataLayer({ connection: app.connection, logger: { error() {}, warn() {}, log() {} }, columnConversion }).services.conversions;
    assert.equal(make({ enabled: true }).boardListed(A), false, "object without boardIds: fail closed");
    assert.equal(make({ enabled: true, boardIds: [] }).enabledFor(A), false);
    const one = make({ enabled: true, boardIds: [A] });
    assert.equal(one.enabledFor(A), true); assert.equal(one.enabledFor(B), false);
    assert.equal(make({ enabled: false, boardIds: [A] }).enabledFor(A), false, "inert while off");
    assert.equal(make(() => true).boardListed(B), true, "tests' bare switch function: no list");
  });

  test("listed board: preview 200, start 202; capabilities say enabled; an unlisted board: 403 before any write, capabilities say not", async () => {
    state.on = true;
    const listed = await newBoard(), other = await newBoard();
    svc.setBoardList([listed.id]);
    const list = await call("GET", `/boards/${listed.id}/conversions`);
    assert.equal(list.body.enabled, true); assert.equal(list.body.boardListed, true);
    const conversion = await startListed(listed);
    await svc.tick();
    assert.equal((await call("GET", `/boards/${listed.id}/conversions/${conversion.id}`)).body.conversion.state, "done");
    const otherList = await call("GET", `/boards/${other.id}/conversions`);
    assert.equal(otherList.status, 200); assert.equal(otherList.body.enabled, false); assert.equal(otherList.body.boardListed, false);
    refused(await preview(other), "preview");
    refused(await start(other, "0".repeat(32)), "start");
    await assertUntouched(other, other);
  });

  test("the session type-change route (the API path) gives the same refusal on an unlisted board; its dry run stays read-only", async () => {
    state.on = true;
    const listed = await newBoard(), other = await newBoard();
    svc.setBoardList([listed.id]);
    const dry = await call("POST", `/boards/${other.id}/columns/kind/type?dryRun=true`, { expectedVersion: other.version, type: "dropdown", multiple: true });
    assert.equal(dry.status, 200, "S0-A's dry run (no write) is unchanged");
    refused(await call("POST", `/boards/${other.id}/columns/kind/type`, { expectedVersion: other.version, type: "dropdown", multiple: true, previewToken: dry.body.previewToken }), "type route");
    refused(await call("POST", `/boards/${other.id}/columns/kind/type`, { expectedVersion: other.version, type: "dropdown", multiple: true }), "type route without a token");
    await assertUntouched(other, other);
    // The listed board still converts through the same route (the engine's 202).
    const p = await preview(listed);
    const ok = await call("POST", `/boards/${listed.id}/columns/kind/type`, { expectedVersion: listed.version, type: "dropdown", multiple: true, previewToken: p.body.preview.previewToken });
    assert.equal(ok.status, 202, JSON.stringify(ok.body));
    await svc.tick();
  });

  test("an empty list refuses every board (fail closed), on every start path", async () => {
    state.on = true;
    const b = await newBoard();
    svc.setBoardList([]);
    refused(await preview(b), "preview");
    refused(await start(b, "0".repeat(32)), "start");
    refused(await call("POST", `/boards/${b.id}/columns/kind/type`, { expectedVersion: b.version, type: "dropdown", multiple: true, previewToken: "0".repeat(32) }), "type route");
    await assertUntouched(b, b);
    const h = await svc.healthSummary();
    assert.deepEqual(h.boards, { listed: 0, notFound: 0 });
    assert.ok(h.problems.includes("conversion on, no boards listed"));
  });

  test("switch off still answers 503 CONVERSION_DISABLED first (the list is inert while off)", async () => {
    const b = await newBoard();
    svc.setBoardList([]);
    state.on = false;
    try {
      const p = await preview(b);
      assert.equal(p.status, 503); assert.equal(p.body.error.code, "CONVERSION_DISABLED");
    } finally { state.on = true; }
  });

  test("a running job whose board leaves the list pauses; Resume refused while unlisted; Cancel restores", async () => {
    state.on = true;
    const b = await newBoard(40);
    svc.setBoardList([b.id]);
    const conversion = await startListed(b);
    svc.setBoardList([]);
    await svc.tick();
    const paused = (await call("GET", `/boards/${b.id}/conversions/${conversion.id}`)).body.conversion;
    assert.equal(paused.state, "paused"); assert.equal(paused.lastError, "BOARD_NOT_ENABLED");
    assert.equal((await board(b.id)).columnState.kind.converting, true, "lock held while paused");
    refused(await call("POST", `/boards/${b.id}/conversions/${conversion.id}/resume`), "resume");
    const c = await call("POST", `/boards/${b.id}/conversions/${conversion.id}/cancel`);
    assert.equal(c.status, 200, JSON.stringify(c.body));
    await svc.tick();
    assert.equal((await call("GET", `/boards/${b.id}/conversions/${conversion.id}`)).body.conversion.state, "cancelled");
    const after = await board(b.id);
    assert.equal(after.columnState?.kind?.converting, undefined, "lock released");
    for (const r of await app.db.collection("records").find({ boardId: new ObjectId(b.id) }).toArray()) assert.equal(typeof r.values.kind, "string", "values restored");
  });

  test("Undo of a finished conversion works on a board that is no longer listed (recovery never depends on the list)", async () => {
    state.on = true;
    const b = await newBoard();
    svc.setBoardList([b.id]);
    const conversion = await startListed(b);
    await svc.tick();
    assert.equal((await call("GET", `/boards/${b.id}/conversions/${conversion.id}`)).body.conversion.state, "done");
    svc.setBoardList([]);
    const up = await call("POST", `/boards/${b.id}/conversions/${conversion.id}/undo/preview`);
    assert.equal(up.status, 200, JSON.stringify(up.body)); assert.equal(up.body.preview.allowed, true);
    const undo = await call("POST", `/boards/${b.id}/conversions/${conversion.id}/undo`, { expectedVersion: up.body.preview.boardVersion });
    assert.equal(undo.status, 202, JSON.stringify(undo.body));
    await svc.tick();
    assert.equal((await call("GET", `/boards/${b.id}/conversions/${undo.body.conversion.id}`)).body.conversion.state, "done");
    assert.equal((await board(b.id)).columns.find((c) => c.key === "kind").multiple, undefined, "back to the old type");
  });

  test("System Health: listed / notFound counts and problems, never the IDs; viewers get the two counts", async () => {
    state.on = true;
    const b = await newBoard(3);
    const missing = "65a00000000000000000ffff";
    svc.setBoardList([b.id, missing]);
    const h = await svc.healthSummary();
    assert.deepEqual(h.boards, { listed: 2, notFound: 1 });
    assert.ok(h.problems.includes("1 listed board not found"));
    const text = JSON.stringify({ boards: h.boards, problems: h.problems });
    assert.ok(!text.includes(missing) && !text.includes(b.id), "no IDs");
    const health = await call("GET", "/admin/system-health");
    assert.equal(health.status, 200, JSON.stringify(health.body).slice(0, 200));
    assert.deepEqual(health.body.jobs.conversions.boards, { listed: 2, notFound: 1 });
    const v = viewerView(health.body).jobs.conversions;
    assert.equal(v.boardsListed, 2); assert.equal(v.boardsNotFound, 1);
    assert.ok(!JSON.stringify(v).includes(missing), "viewers: no IDs");
    svc.setBoardList(null);
    assert.equal((await svc.healthSummary()).boards, undefined, "no list (tests only): no boards entry");
  });
});
