// R5-3 A: board-scoped conversion activation (JARC_COLUMN_CONVERSION_BOARD_IDS, Column plan 21 §3 "C1"). Local only: the
// in-memory fake MongoDB through the development API, synthetic data only.
//   - config: format, limits and errors that never echo the value; unset = an empty list (fail closed);
//   - the matrix listed / unlisted × switch off / on × a lossless target on a small board / the same target on a board over
//     S0-A's size limit (engine-only): the engine only on a listed board with the switch on; everywhere else S0-A's
//     synchronous change exactly as with the switch off (lossless + small: done, no job; too large: refused, nothing written);
//   - the engine's own routes (preview / start / resume) on an unlisted board: 503 CONVERSION_DISABLED (plan 21's code),
//     after the conversion right, before any write; a running job whose board leaves the list pauses; Cancel / Undo still work;
//   - the R4 write guard: S0-A and record writes are refused on a column a conversion has locked;
//   - capabilities (boardListed, typeChange), System Health counts (never IDs); createDataLayer always restricts.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { startMongoApp, api } = require("./helpers");
const { ensureConversionCollections, CONVERSION_COLLECTIONS: CC } = require("../src/conversion/collections");
const { loadColumnConversion, loadConfig, ConfigError, MAX_CONVERSION_BOARDS } = require("../src/config");
const { createDataLayer } = require("../src/data-layer");
const { viewerView } = require("../src/routes/system-health");
const { SYNC_LIMITS } = require("../src/domain/column-conversion");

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
    const upper = "65A0000000000000000000A1";
    for (const bad of [upper, "100004", `${A},,${B}`, `${A},`, `${A},${A}`, `${A};${B}`, "all", "*", `${A} ${B}`, Array.from({ length: 6 }, (_, i) => hex(i + 1)).join(",")]) {
      assert.throws(() => load(bad), (e) => e instanceof ConfigError && /JARC_COLUMN_CONVERSION_BOARD_IDS/.test(e.message) && !e.message.includes(bad) && !e.message.includes(A), `refused: ${bad.slice(0, 30)}`);
    }
  });
});

describe("board list: engine on listed boards, S0-A elsewhere (development API, fake MongoDB)", () => {
  let app, ws, svc;
  const state = { on: true };
  const call = (method, path, body) => api(app.url, method, `/api/v1${path}`, body);
  const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }, { key: "kind", label: "Kind", type: "dropdown", options: ["a", "b", "c"] }];
  const board = async (id) => (await call("GET", `/boards/${id}`)).body.board;
  async function newBoard(records = 12) {
    const b = (await call("POST", `/workspaces/${ws.id}/boards`, { name: "List board", columns: COLUMNS })).body.board;
    const items = Array.from({ length: records }, (_, i) => ({ values: { serial: `Synthetic ${i}`, kind: ["a", "b", "c"][i % 3] } }));
    for (let i = 0; i < items.length; i += 100) assert.equal((await call("POST", `/boards/${b.id}/records/batch`, { records: items.slice(i, i + 100) })).status, 201);
    return board(b.id);
  }
  const jobsOf = (b) => app.db.collection(CC.jobs).find({ boardId: new ObjectId(b.id) }).toArray();
  const MULTI = { type: "dropdown", multiple: true }; // lossless here: every value becomes a one-entry list
  const preview = (b) => call("POST", `/boards/${b.id}/columns/kind/conversions/preview`, MULTI);
  const start = (b, token) => call("POST", `/boards/${b.id}/columns/kind/conversions`, { ...MULTI, previewToken: token });
  const typeRoute = (b, extra = {}) => call("POST", `/boards/${b.id}/columns/kind/type`, { expectedVersion: b.version, ...MULTI, ...extra });
  async function startListed(b) {
    const p = await preview(b);
    assert.equal(p.status, 200, JSON.stringify(p.body));
    const s = await start(b, p.body.preview.previewToken);
    assert.equal(s.status, 202, JSON.stringify(s.body));
    return s.body.conversion;
  }
  // Nothing written: no job, the board document (version, lock, column) and the records exactly as before.
  async function assertUntouched(b) {
    const now = await board(b.id);
    assert.equal(now.version, b.version, "board version unchanged");
    assert.equal(now.columnState?.kind?.converting, undefined, "no lock");
    assert.equal(now.columns.find((c) => c.key === "kind").multiple, undefined, "column unchanged");
    assert.equal((await jobsOf(b)).length, 0, "no job");
    assert.equal(await app.db.collection("records").countDocuments({ boardId: new ObjectId(b.id), "values.kind": { $type: "array" } }), 0, "no value rewritten");
  }
  const disabledHere = (res, what) => { assert.equal(res.status, 503, `${what}: ${JSON.stringify(res.body)}`); assert.equal(res.body.error.code, "CONVERSION_DISABLED", what); };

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

  test("matrix: listed / unlisted × switch off / on × lossless small board / engine-only (over S0-A's size limit)", async () => {
    const big = SYNC_LIMITS.records + 1;
    for (const on of [false, true]) {
      for (const listed of [false, true]) {
        for (const size of ["small", "large"]) {
          const label = `${on ? "on" : "off"} · ${listed ? "listed" : "unlisted"} · ${size}`;
          state.on = on;
          const b = await newBoard(size === "small" ? 12 : big);
          svc.setBoardList(listed ? [b.id] : [A]);
          const caps = (await call("GET", `/boards/${b.id}/conversions`)).body;
          assert.equal(caps.boardListed, listed, label);
          assert.equal(caps.enabled, on && listed, label);
          assert.deepEqual(caps.typeChange, { engine: on && listed, legacyMaxRecords: SYNC_LIMITS.records, legacyTooLarge: on && !listed && size === "large" }, label);
          if (on && listed) {
            // The engine: preview, then the type route (or the conversion route) starts a job; nothing synchronous.
            const p = await preview(b);
            assert.equal(p.status, 200, `${label}: ${JSON.stringify(p.body)}`);
            const r = await typeRoute(b, { previewToken: p.body.preview.previewToken });
            assert.equal(r.status, 202, `${label}: ${JSON.stringify(r.body)}`);
            assert.equal((await jobsOf(b)).length, 1, `${label}: one job`);
            assert.equal((await call("POST", `/boards/${b.id}/conversions/${r.body.conversion.id}/cancel`)).status, 200);
            await svc.tick();
            continue;
          }
          // The engine's own routes: refused (switch off: "switched off"; unlisted: "not turned on for this board").
          const p = await preview(b);
          disabledHere(p, `${label}: preview`);
          assert.match(p.body.error.message, on ? /aren't turned on for this board/ : /switched off on this server/, label);
          disabledHere(await start(b, "0".repeat(32)), `${label}: start`);
          // The type route: S0-A's synchronous change, exactly as with the switch off.
          const dry = await call("POST", `/boards/${b.id}/columns/kind/type?dryRun=true`, { expectedVersion: b.version, ...MULTI });
          assert.equal(dry.status, 200, label);
          const r = await typeRoute(b, { previewToken: dry.body.previewToken });
          if (size === "small") {
            assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.body).slice(0, 300)}`);
            assert.equal(r.body.recordsChanged, 12, `${label}: done at once`);
            assert.equal((await board(b.id)).columns.find((c) => c.key === "kind").multiple, true, label);
            assert.equal((await jobsOf(b)).length, 0, `${label}: the legacy path never creates a job`);
          } else {
            assert.equal(r.status, 400, `${label}: ${JSON.stringify(r.body).slice(0, 300)}`);
            assert.equal(r.body.error.details?.reason, "BOARD_TOO_LARGE", `${label}: engine-only change refused by S0-A`);
            await assertUntouched(b);
          }
        }
      }
    }
  });

  test("engine routes on an unlisted board: the conversion right is checked first (no list information without it)", async () => {
    state.on = true;
    const listed = await newBoard(3), other = await newBoard(3);
    svc.setBoardList([listed.id]);
    const stranger = Object.freeze({ kind: "entra", userId: new ObjectId(), displayName: "Synthetic Viewer" });
    for (const b of [listed, other]) {
      const doc = await app.dataLayer.repos.boards.findById(new ObjectId(b.id));
      await assert.rejects(svc.preview(stranger, doc, "kind", MULTI), (e) => e.code === "CONVERSION_FORBIDDEN", "preview: the same refusal on both");
      await assert.rejects(svc.start(stranger, doc, "kind", { ...MULTI, previewToken: "0".repeat(32) }), (e) => e.code === "CONVERSION_FORBIDDEN", "start: the same refusal on both");
    }
    await assertUntouched(other);
  });

  test("an empty list refuses the engine on every board (fail closed); type changes there stay S0-A's", async () => {
    state.on = true;
    const b = await newBoard();
    svc.setBoardList([]);
    disabledHere(await preview(b), "preview");
    disabledHere(await start(b, "0".repeat(32)), "start");
    assert.equal((await typeRoute(b)).status, 200, "S0-A");
    assert.equal((await jobsOf(b)).length, 0);
    const h = await svc.healthSummary();
    assert.deepEqual(h.boards, { listed: 0, notFound: 0 });
    assert.ok(h.problems.includes("conversion on, no boards listed"));
  });

  test("a running job whose board leaves the list pauses; Resume refused; the R4 guard holds the lock against S0-A and record writes; Cancel restores", async () => {
    state.on = true;
    const b = await newBoard(40);
    svc.setBoardList([b.id]);
    const conversion = await startListed(b);
    svc.setBoardList([]);
    await svc.tick();
    const paused = (await call("GET", `/boards/${b.id}/conversions/${conversion.id}`)).body.conversion;
    assert.equal(paused.state, "paused"); assert.equal(paused.lastError, "BOARD_NOT_ENABLED");
    const locked = await board(b.id);
    assert.equal(locked.columnState.kind.converting, true, "lock held while paused");
    disabledHere(await call("POST", `/boards/${b.id}/conversions/${conversion.id}/resume`), "resume");
    // The legacy path on the locked column: refused by the write guard (no bypass of the lock).
    const s0a = await call("POST", `/boards/${b.id}/columns/kind/type`, { expectedVersion: locked.version, type: "text" });
    assert.equal(s0a.status, 409, JSON.stringify(s0a.body)); assert.equal(s0a.body.error.code, "COLUMN_CONVERTING");
    const rec = await app.db.collection("records").findOne({ boardId: new ObjectId(b.id) });
    const edit = await call("PATCH", `/records/${rec._id}`, { expectedVersion: rec.version, values: { kind: "b" } });
    assert.equal(edit.status, 409); assert.equal(edit.body.error.code, "COLUMN_CONVERTING");
    assert.equal((await jobsOf(b)).length, 1, "still the one job");
    const c = await call("POST", `/boards/${b.id}/conversions/${conversion.id}/cancel`);
    assert.equal(c.status, 200, JSON.stringify(c.body));
    await svc.tick();
    assert.equal((await call("GET", `/boards/${b.id}/conversions/${conversion.id}`)).body.conversion.state, "cancelled");
    assert.equal((await board(b.id)).columnState?.kind?.converting, undefined, "lock released");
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
