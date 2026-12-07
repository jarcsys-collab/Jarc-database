// O10 — deferred defaults — on a REAL MongoDB (the isolated local test instance, loopback only; a throwaway database dropped
// at the end; synthetic data). The owner's acceptance conditions, through the real routes (Entra sign-in in test mode, a fresh
// JARC administrator), the token API and the production conversion service:
//   - required-column semantics with and without a default: create / edit DURING a conversion, after publish, after cancel,
//     after undo (the behaviour matrix in spec 18 §2.2);
//   - no user-entered value or default lost; defaults applied exactly once (a crash inside the publishing transaction and a
//     take-over by a restarted instance write them once; backups once); a cell that has a value is never overwritten by a
//     pending default (compare-and-set on the absent cell);
//   - new records correct after success, cancellation, failure (+ resume), restart and undo; backups of default rows are
//     retained like any converted cell (no expiry while the job could need them, 30 days after it ended well);
//   - what the session API and the token API say about a pending default (columnState.defaultPending / pendingDefault +
//     convertingSince; the cell itself is absent / null until the conversion ends).
// Skipped when the local instance isn't running. Never reads server/.env.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto"), fs = require("fs"), net = require("net"), path = require("path");
const { MongoClient, ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { ensureConversionCollections, CONVERSION_COLLECTIONS: CC } = require("../src/conversion/collections");
const { Crash } = require("../src/conversion/engine");

const ENV_FILE = path.resolve(__dirname, "..", "..", ".env.migration-test");
function localUri() {
  if (!fs.existsSync(ENV_FILE)) return null;
  const match = /^\s*JARC_MIGRATION_TEST_MONGODB_URI\s*=\s*(\S+)/m.exec(fs.readFileSync(ENV_FILE, "utf8"));
  return match ? match[1] : null;
}
const portOpen = () => new Promise((resolve) => { const s = net.connect({ host: "127.0.0.1", port: 27027 }); s.once("connect", () => { s.end(); resolve(true); }); s.once("error", () => resolve(false)); setTimeout(() => { s.destroy(); resolve(false); }, 1000); });
// The test user may not dropDatabase: drop every collection (an empty database disappears).
const dropAll = async (client, name) => { if (!client) return; const d = client.db(name); for (const x of await d.listCollections({}, { nameOnly: true }).toArray().catch(() => [])) await d.collection(x.name).drop().catch(() => {}); };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const LETTERS = ["a", "b", "c"];
const MULTI = { type: "dropdown", multiple: true };
const columnsWith = (kind) => [{ key: "serial", label: "Item", type: "text", required: true }, { key: "note", label: "Note", type: "text" }, { key: "kind", label: "Kind", type: "dropdown", options: [...LETTERS], ...kind }];

describe("O10 deferred defaults: acceptance conditions on the local test MongoDB", { concurrency: false }, async () => {
  const uri = localUri();
  if (!uri || !(await portOpen())) { test("local test instance not running (scripts/migration-test-db.js start)", { skip: true }, () => {}); return; }
  assert.match(uri, /^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//);
  const dbName = `jarc_migration_test_o10${crypto.randomBytes(5).toString("hex")}`;
  const KEY = crypto.randomBytes(32);
  let client, app, c, db, svc, ws, secret;
  const call = (method, p, body) => c.request(method, `/api/v1${p}`, body);
  const ext = async (p) => { const r = await fetch(`${app.url}/api/v1/external${p}`, { headers: { Authorization: `Bearer ${secret}` } }); return { status: r.status, body: await r.json() }; };

  before(async () => {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    const scoped = { connect: async () => {}, close: async () => {}, db: () => client.db(dbName), startSession: (...a) => client.startSession(...a) };
    const issuer = await createTokenIssuer();
    app = await startEntraApp({ issuer, fake: scoped, apiTokens: { key: KEY, issuePerHour: 1000, maxActive: 1000 } });
    db = app.db;
    assert.equal(db.databaseName, dbName);
    await ensureConversionCollections(db);
    svc = app.dataLayer.services.conversions;
    svc.switch = () => true; svc.ready = null;
    svc.engine.options = { ...svc.engine.options, allowShortGrace: true, graceMs: 50, pauseMs: 0, idlePauseMs: 0, opsPerSecond: 1e6, batchSize: 10, maxAttempts: 3 };
    svc.engine.batchSize = 10;
    svc.engine.sleep = (ms) => pause(Math.min(ms, 10));
    const admin = issuer.person("O10 Admin", { admin: true });
    c = new SessionClient(app.url, app.entra.appOrigin);
    assert.equal((await c.signIn(admin)).status, 201);
    app.dataLayer.services.apiTokens.adminObjectIds = Object.freeze([admin.oid.toLowerCase()]);
    ws = (await call("POST", "/workspaces", { name: "O10 (synthetic)" })).body.workspace;
  });
  after(async () => { svc?.stopWorker(); await app?.close(); await dropAll(client, dbName); await client?.close(); });

  async function newBoard(kind, n = 25) {
    const b = (await call("POST", `/workspaces/${ws.id}/boards`, { name: "O10 board", columns: columnsWith(kind) })).body.board;
    assert.equal((await call("POST", `/boards/${b.id}/records/batch`, { records: Array.from({ length: n }, (_, i) => ({ values: { serial: `Synthetic ${i}`, kind: LETTERS[i % 3] } })) })).status, 201);
    return b;
  }
  const rec = (id) => db.collection("records").findOne({ _id: new ObjectId(id) });
  const job = (id) => db.collection(CC.jobs).findOne({ _id: new ObjectId(id) });
  const backupsOf = (jobId, recordId) => db.collection(CC.backups).find({ jobId: new ObjectId(jobId), ...(recordId ? { recordId: new ObjectId(recordId) } : {}) }).toArray();
  async function startJob(b) {
    const p = await call("POST", `/boards/${b.id}/columns/kind/conversions/preview`, MULTI);
    assert.equal(p.status, 200, p.text);
    const s = await call("POST", `/boards/${b.id}/columns/kind/conversions`, { ...MULTI, previewToken: p.body.preview.previewToken, confirmApiImpact: true });
    assert.equal(s.status, 202, s.text);
    return s.body.conversion.id;
  }
  async function runToEnd(id, rounds = 400) { for (let i = 0; i < rounds; i += 1) { try { await svc.tick(); } catch (e) { if (!(e instanceof Crash)) throw e; return job(id); } const j = await job(id); if (!j.active || ["failed", "paused"].includes(j.state)) return j; await pause(10); } return job(id); }
  const create = (b, values) => call("POST", `/boards/${b.id}/records`, { values });
  const edit = async (id, values) => { const r = await rec(id); return call("PATCH", `/records/${id}`, { expectedVersion: r.version, values }); };

  test("required WITH a default: during → created without the cell (noted), API says pending; publish → converted default once; after; undo → old default", async () => {
    const b = await newBoard({ required: true, defaultValue: "b" });
    const issued = await call("POST", "/me/api-tokens", { name: "O10 reader (synthetic)", workspaceId: ws.id, boardIds: [b.id], scopes: ["read"], expiresAt: new Date(Date.now() + 86400000).toISOString() });
    assert.equal(issued.status, 201, issued.text); secret = issued.body.secret;
    const id = await startJob(b);
    // DURING: create without a value → 201 without the cell; with a value → 409; edit of the cell → 409; other columns fine.
    const during = await create(b, { serial: "During" });
    assert.equal(during.status, 201, during.text);
    assert.equal(during.body.record.values.kind, undefined, "no cell yet (not blank: pending)");
    assert.deepEqual((await job(id)).pendingDefaults.map(String), [during.body.record.id], "noted on the job in the creating transaction");
    const valued = await create(b, { serial: "Valued", kind: "a" });
    assert.equal(valued.status, 409); assert.equal(valued.body.error.code, "COLUMN_CONVERTING");
    assert.equal((await edit(during.body.record.id, { kind: "c" })).status, 409, "a user can't set the cell while it converts");
    assert.equal((await edit(during.body.record.id, { note: "other columns stay editable" })).status, 200);
    // What the APIs say meanwhile.
    const state = (await call("GET", `/boards/${b.id}`)).body.board.columnState.kind;
    assert.equal(state.converting, true); assert.equal(state.defaultPending, true); assert.ok(state.since);
    assert.ok((await call("GET", `/records/${during.body.record.id}`)).body.record.createdAt >= state.since, "created since the lock: pending, not blank");
    const cols = (await ext(`/boards/${b.id}/columns`)).body; const kcol = (cols.items || cols.columns).find((x) => x.id === "kind");
    assert.equal(kcol.state, "converting"); assert.equal(kcol.pendingDefault, true); assert.equal(kcol.convertingSince, state.since); assert.equal(kcol.pendingType, "dropdown_multiple");
    const cell = await ext(`/boards/${b.id}/records/${during.body.record.id}/columns/kind`);
    assert.equal(cell.status, 200, JSON.stringify(cell.body));
    assert.equal(cell.body.value.value, null, "the token API returns the cell as stored (null)…");
    assert.equal(cell.body.value.columnState, "converting"); assert.equal(cell.body.value.pendingDefault, true, "…and says it is a pending default, not a blank");
    const older = (await db.collection("records").findOne({ boardId: new ObjectId(b.id), "values.serial": "Synthetic 0" }))._id;
    assert.equal((await ext(`/boards/${b.id}/records/${older}/columns/kind`)).body.value.pendingDefault, undefined, "a record from before the lock is not pending");
    // PUBLISH
    const end = await runToEnd(id);
    assert.equal(end.state, "done"); assert.equal(end.counts.defaults, 1);
    assert.deepEqual((await rec(during.body.record.id)).values.kind, ["b"], "the old default converted by the job's own rule");
    const bk = await backupsOf(id, during.body.record.id);
    assert.equal(bk.length, 1); assert.equal(bk[0].original, "b"); assert.deepEqual(bk[0].convertedTo, ["b"]);
    assert.ok(bk[0].expiresAt, "retained like any converted cell: expiry set only now that the job ended well");
    assert.equal((await call("GET", `/boards/${b.id}`)).body.board.columnState?.kind?.defaultPending, undefined, "no longer pending");
    // AFTER: required + the converted default → a create without a value gets ["b"]; edits work; a user edit is kept.
    const afterCreate = await create(b, { serial: "After" });
    assert.equal(afterCreate.status, 201, afterCreate.text); assert.deepEqual(afterCreate.body.record.values.kind, ["b"]);
    assert.equal((await edit(during.body.record.id, { kind: ["c"] })).status, 200, "the user's later edit wins");
    // UNDO: the record created during the conversion goes back to the OLD default; the user's later edit is kept (reported).
    const up = await call("POST", `/boards/${b.id}/conversions/${id}/undo/preview`, {});
    assert.equal(up.status, 200, up.text);
    const u = await call("POST", `/boards/${b.id}/conversions/${id}/undo`, { expectedVersion: up.body.preview.boardVersion });
    assert.equal(u.status, 202, u.text);
    const undoId = u.body.conversion.id;
    // A record created DURING the undo gets the (old) default when the undo publishes.
    const duringUndo = await create(b, { serial: "During undo" });
    assert.equal(duringUndo.status, 201); assert.equal(duringUndo.body.record.values.kind, undefined);
    const undone = await runToEnd(undoId);
    assert.equal(undone.state, "done", JSON.stringify(undone.reasons));
    assert.equal((await rec(during.body.record.id)).values.kind, "c", "edited since the conversion: kept, converted back to one value");
    assert.equal((await rec(duringUndo.body.record.id)).values.kind, "b", "created during the undo: the restored column's default");
    const first = (await db.collection("records").find({ boardId: new ObjectId(b.id), "values.serial": "Synthetic 0" }).toArray())[0];
    assert.equal(first.values.kind, "a", "every original value restored");
    assert.equal((await create(b, { serial: "After undo" })).body.record.values.kind, "b", "after undo: the old default again");
  });

  test("required WITHOUT a default: during → 409 (needs a value); after publish → value required in the new type; after cancel → as before", async () => {
    const b = await newBoard({ required: true });
    const id = await startJob(b);
    const none = await create(b, { serial: "None" });
    assert.equal(none.status, 409); assert.match(none.body.error.message, /new records need a value for it/);
    assert.equal((await create(b, { serial: "Valued", kind: "a" })).status, 409);
    assert.equal(await db.collection("records").countDocuments({ boardId: new ObjectId(b.id) }), 25, "nothing written");
    assert.equal((await call("GET", `/boards/${b.id}`)).body.board.columnState.kind.defaultPending, undefined, "no default to wait for");
    assert.equal((await runToEnd(id)).state, "done");
    assert.equal((await create(b, { serial: "After none" })).status, 400, "required in the new type");
    const ok = await create(b, { serial: "After", kind: ["a"] }); assert.equal(ok.status, 201); assert.deepEqual(ok.body.record.values.kind, ["a"]);
    // Cancel (a second board): back to the old type's rules.
    const b2 = await newBoard({ required: true });
    const id2 = await startJob(b2);
    assert.equal((await call("POST", `/boards/${b2.id}/conversions/${id2}/cancel`, {})).status, 200);
    assert.equal((await runToEnd(id2)).state, "cancelled");
    assert.equal((await create(b2, { serial: "After cancel" })).status, 400);
    assert.equal((await create(b2, { serial: "After cancel", kind: "a" })).status, 201);
  });

  test("NOT required WITH a default, cancelled: records created meanwhile get the OLD default (no backup); nothing lost", async () => {
    const b = await newBoard({ defaultValue: "c" });
    const id = await startJob(b);
    const made = await Promise.all(Array.from({ length: 8 }, (_, i) => create(b, { serial: `Par ${i}`, kind: i % 2 ? "" : undefined })));
    assert.ok(made.every((r) => r.status === 201), JSON.stringify(made.map((r) => r.status)));
    assert.equal((await job(id)).pendingDefaults.length, 8, "8 concurrent creates noted, exactly");
    assert.equal((await call("POST", `/boards/${b.id}/conversions/${id}/cancel`, {})).status, 200);
    const end = await runToEnd(id);
    assert.equal(end.state, "cancelled");
    for (const r of made) assert.equal((await rec(r.body.record.id)).values.kind, "c", "the unchanged column's default, once");
    assert.equal((await backupsOf(id)).filter((x) => made.some((r) => r.body.record.id === String(x.recordId))).length, 0, "cancel: no backup for a default");
    assert.equal((await db.collection("records").find({ boardId: new ObjectId(b.id), "values.serial": /^Synthetic/ }).toArray()).filter((r) => !LETTERS.includes(r.values.kind)).length, 0, "originals restored");
  });

  test("NOT required, NO default: during → created without the cell; it stays absent after publish (absent is valid in both types)", async () => {
    const b = await newBoard({});
    const id = await startJob(b);
    const r = await create(b, { serial: "Plain" });
    assert.equal(r.status, 201);
    assert.equal((await job(id)).pendingDefaults.length, 0);
    assert.equal((await runToEnd(id)).state, "done");
    assert.equal((await rec(r.body.record.id)).values.kind, undefined);
  });

  test("failure then resume: the pending default waits (cell absent, still reported pending) and is written once on publish", async () => {
    const b = await newBoard({ defaultValue: "a" }, 40);
    const id = await startJob(b);
    const r = await create(b, { serial: "During failure" });
    assert.equal(r.status, 201);
    svc.engine.faults = (point) => { if (point === "apply:afterRecords") throw new Error("SIMULATED"); };
    const failed = await runToEnd(id);
    svc.engine.faults = null;
    assert.equal(failed.state, "failed", failed.state);
    assert.equal((await rec(r.body.record.id)).values.kind, undefined, "no default while failed");
    assert.equal((await call("GET", `/boards/${b.id}`)).body.board.columnState.kind.defaultPending, true, "still shown as pending");
    assert.equal((await call("POST", `/boards/${b.id}/conversions/${id}/resume`, {})).status, 200);
    const end = await runToEnd(id);
    assert.equal(end.state, "done"); assert.equal(end.counts.defaults, 1);
    assert.deepEqual((await rec(r.body.record.id)).values.kind, ["a"]);
    assert.equal((await backupsOf(id, r.body.record.id)).length, 1, "one backup");
  });

  test("crash INSIDE the publishing transaction, then a restarted instance: defaults written exactly once; a cell with a value is never overwritten", async () => {
    const b = await newBoard({ defaultValue: "b" }, 30);
    const id = await startJob(b);
    const made = [];
    for (let i = 0; i < 5; i += 1) made.push((await create(b, { serial: `Crash ${i}` })).body.record.id);
    // A cell given a value by code that ignores the lock (e.g. an older release during a deploy): the pending default must
    // not overwrite it (compare-and-set on the absent cell).
    await db.collection("records").updateOne({ _id: new ObjectId(made[0]) }, { $set: { "values.kind": "c" } });
    let crashed = 0;
    svc.engine.faults = (point) => { if (point === "publish:beforeCommit" && crashed === 0) { crashed += 1; throw new Crash(point); } };
    const mid = await runToEnd(id);
    assert.equal(crashed, 1); assert.equal(mid.state, "publishing", "the process died inside the publishing transaction");
    for (const m of made.slice(1)) assert.equal((await rec(m)).values.kind, undefined, "aborted: no default written");
    // The process is gone: its lease expires; a restarted instance takes over.
    svc.engine.faults = null;
    await db.collection(CC.jobs).updateOne({ _id: new ObjectId(id) }, { $set: { leaseUntil: new Date(Date.now() - 1000) } });
    svc.engine.instanceId = `restarted-${crypto.randomBytes(3).toString("hex")}`;
    const end = await runToEnd(id);
    assert.equal(end.state, "done", JSON.stringify(end.lastError));
    assert.equal(end.counts.defaults, 4, "4 absent cells got the default; the one with a value didn't");
    for (const m of made.slice(1)) { assert.deepEqual((await rec(m)).values.kind, ["b"]); assert.equal((await backupsOf(id, m)).length, 1, "one backup per default"); }
    assert.notDeepEqual((await rec(made[0])).values.kind, ["b"], "the value written meanwhile was not overwritten by the default");
    // Publishing again (a retry after the commit) can't duplicate: the job is no longer publishing.
    await assert.doesNotReject(svc.tick());
    assert.equal((await job(id)).counts.defaults, 4);
    assert.equal(await db.collection(CC.backups).countDocuments({ jobId: new ObjectId(id) }), (await job(id)).counts.changed + 4);
  });
});
