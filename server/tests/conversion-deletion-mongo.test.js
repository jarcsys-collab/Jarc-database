// D4 — record deletion during a conversion, on a REAL MongoDB (the isolated local test instance, loopback only; a throwaway
// database dropped at the end; synthetic data). The owner accepts "a deletion doesn't make the preview stale" only if it is
// proven safe. Through the real routes (Entra sign-in in test mode, a fresh JARC administrator) and the production
// conversion service, this file proves:
//   - deleted records are never re-created: not by applying, verify passes, crash recovery / resume, cancel (restore), or
//     undo — a backup whose record is gone is skipped and reported (counts.missing), never re-inserted;
//   - deleted records never receive a deferred default (O10 pendingDefaults);
//   - the job reports records removed since the preview (counts.removed, status.removed, the activity entry);
//   - deletion can't invalidate the safety assessment: a refused preview stays refused after the refusing record is deleted
//     (only a new preview allows the start), re-creating a deleted record with its value during a job is refused by the guard
//     (the server always assigns a new _id; an id can't be chosen), and even code that ignores the lock re-inserting a record
//     with the SAME _id and an unchecked value can't get it published (verification fails; cancel keeps it for a person);
//   - archive and moving a record OUT of the board during a job (archived records are converted; a move out is a deletion).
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
const dropAll = async (client, name) => { if (!client) return; const d = client.db(name); for (const x of await d.listCollections({}, { nameOnly: true }).toArray().catch(() => [])) await d.collection(x.name).drop().catch(() => {}); };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const LETTERS = ["a", "b", "c"];
const MULTI = { type: "dropdown", multiple: true };
const NUMBER = { type: "number" };
const BOGUS = { bogus: true }; // a stored value no rule accepts (only code that ignores validation could write it)
const columnsWith = (kind = {}) => [{ key: "serial", label: "Item", type: "text", required: true }, { key: "kind", label: "Kind", type: "dropdown", options: [...LETTERS], ...kind }, { key: "qty", label: "Qty", type: "text" }];

describe("D4 deletion during a conversion: proven safe on the local test MongoDB", { concurrency: false }, async () => {
  const uri = localUri();
  if (!uri || !(await portOpen())) { test("local test instance not running (scripts/migration-test-db.js start)", { skip: true }, () => {}); return; }
  assert.match(uri, /^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//);
  const dbName = `jarc_migration_test_d4${crypto.randomBytes(5).toString("hex")}`;
  let client, app, c, db, svc, ws;
  const call = (method, p, body) => c.request(method, `/api/v1${p}`, body);

  before(async () => {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    const scoped = { connect: async () => {}, close: async () => {}, db: () => client.db(dbName), startSession: (...a) => client.startSession(...a) };
    const issuer = await createTokenIssuer();
    app = await startEntraApp({ issuer, fake: scoped });
    db = app.db;
    assert.equal(db.databaseName, dbName);
    await ensureConversionCollections(db);
    svc = app.dataLayer.services.conversions;
    svc.switch = () => true; svc.ready = null;
    if (svc.timer) clearInterval(svc.timer); svc.timer = null; svc.wake = () => {}; // the test drives every step itself
    svc.engine.options = { ...svc.engine.options, allowShortGrace: true, graceMs: 50, pauseMs: 0, idlePauseMs: 0, opsPerSecond: 1e6, batchSize: 10, maxAttempts: 3 };
    svc.engine.batchSize = 10;
    svc.engine.sleep = (ms) => pause(Math.min(ms, 10));
    c = new SessionClient(app.url, app.entra.appOrigin);
    assert.equal((await c.signIn(issuer.person("D4 Admin", { admin: true }))).status, 201);
    ws = (await call("POST", "/workspaces", { name: "D4 (synthetic)" })).body.workspace;
  });
  after(async () => { svc?.stopWorker(); await app?.close(); await dropAll(client, dbName); await client?.close(); });

  async function newBoard({ kind = {}, n = 40, qty = (i) => String(i) } = {}) {
    const b = (await call("POST", `/workspaces/${ws.id}/boards`, { name: "D4 board", columns: columnsWith(kind) })).body.board;
    if (n) assert.equal((await call("POST", `/boards/${b.id}/records/batch`, { records: Array.from({ length: n }, (_, i) => ({ values: { serial: `Synthetic ${i}`, kind: LETTERS[i % 3], qty: qty(i) } })) })).status, 201);
    return b;
  }
  const oid = (x) => new ObjectId(String(x));
  const rows = (b) => db.collection("records").find({ boardId: oid(b.id) }).sort({ _id: 1 }).toArray();
  const rec = (id) => db.collection("records").findOne({ _id: oid(id) });
  const job = (id) => db.collection(CC.jobs).findOne({ _id: oid(id) });
  const backupsOf = (jobId, recordId) => db.collection(CC.backups).find({ jobId: oid(jobId), ...(recordId ? { recordId: oid(recordId) } : {}) }).toArray();
  const del = async (r) => { const res = await call("DELETE", `/records/${r._id}?expectedVersion=${(await rec(r._id)).version}`); assert.equal(res.status, 200, res.text); };
  async function preview(b, key = "kind", target = MULTI) { const p = await call("POST", `/boards/${b.id}/columns/${key}/conversions/preview`, target); assert.equal(p.status, 200, p.text); return p.body.preview; }
  async function start(b, { key = "kind", target = MULTI, pv = null, total = true } = {}) {
    pv = pv || await preview(b, key, target);
    const s = await call("POST", `/boards/${b.id}/columns/${key}/conversions`, { ...target, previewToken: pv.previewToken, confirmApiImpact: true, ...(total ? { previewTotal: pv.summary.total } : {}) });
    assert.equal(s.status, 202, s.text);
    return s.body.conversion.id;
  }
  // One engine step at a time (claim + step, as the worker does) until `until(job)` holds.
  async function stepUntil(id, until, rounds = 500) {
    for (let i = 0; i < rounds; i += 1) {
      const j = await job(id);
      if (until(j)) return j;
      if (!j.active) throw new Error(`job ended (${j.state}) before the expected point`);
      const claimed = await svc.engine.claim(j._id);
      if (!claimed) { await pause(10); continue; }
      const r = await svc.engine.stepSafe(claimed);
      if (r.wait) await pause(Math.min(r.wait, 60));
    }
    throw new Error("point not reached");
  }
  async function runToEnd(id, rounds = 400) { for (let i = 0; i < rounds; i += 1) { try { await svc.tick(); } catch (e) { if (!(e instanceof Crash)) throw e; return job(id); } const j = await job(id); if (!j.active || ["failed", "paused"].includes(j.state)) return j; await pause(10); } return job(id); }
  async function restartInstance(id) {
    svc.engine.faults = null;
    await db.collection(CC.jobs).updateOne({ _id: oid(id) }, { $set: { leaseUntil: new Date(Date.now() - 1000) } });
    svc.engine.instanceId = `restarted-${crypto.randomBytes(3).toString("hex")}`;
  }
  const status = async (b, id) => (await call("GET", `/boards/${b.id}/conversions/${id}`)).body.conversion;

  test("deleted while converting (already converted, not yet reached, inside a crashed batch) and before the start: never re-created by apply, verify, recovery or undo; removals reported", async () => {
    const b = await newBoard();
    const pv = await preview(b);
    assert.equal(pv.summary.total, 40);
    const initial = await rows(b);
    // Two deletions between the preview and the start: not stale (O9), reported as removed since the preview.
    await del(initial[39]); await del(initial[38]);
    const id = await start(b, { pv });
    // First batch (10 records) committed: their backups exist.
    const mid = await stepUntil(id, (j) => j.state === "applying" && j.counts.scanned >= 10);
    const converted = initial[2], ahead = initial[25];
    assert.equal((await backupsOf(id, converted._id)).length, 1, "a converted record has its backup");
    assert.ok(Array.isArray((await rec(converted._id)).values.kind));
    await del(converted); await del(ahead); // deletions stay allowed during the conversion
    // A crash inside the next batch (after its backups, before commit): the whole batch aborts.
    let crashed = 0;
    svc.engine.faults = (point) => { if (point === "apply:afterBackups" && crashed === 0) { crashed += 1; throw new Crash(point); } };
    await assert.rejects(stepUntil(id, () => false, 50), Crash);
    assert.equal(crashed, 1);
    const inAborted = initial[mid.counts.scanned + 1];
    assert.equal((await backupsOf(id, inAborted._id)).length, 0, "the aborted batch left no backup");
    await del(inAborted);
    await restartInstance(id);
    const end = await runToEnd(id);
    assert.equal(end.state, "done", JSON.stringify({ reasons: end.reasons, lastError: end.lastError }));
    const gone = [initial[39], initial[38], converted, ahead, inAborted].map((r) => r._id);
    for (const g of gone) assert.equal(await rec(g), null, "a deleted record is never re-created");
    assert.equal((await rows(b)).length, 35);
    assert.ok((await rows(b)).every((r) => Array.isArray(r.values.kind)), "every remaining record converted; verify passed");
    assert.equal((await backupsOf(id, converted._id)).length, 1, "the deleted record's backup stays (retention), without a record");
    assert.equal(end.counts.atCheck, 38); assert.equal(end.counts.previewTotal, 40);
    assert.equal(end.counts.removed, 5, "2 removed before the start + 3 during the job");
    assert.equal((await status(b, id)).removed, 5);
    const entry = await db.collection("activities").findOne({ boardId: oid(b.id), action: "column.type_changed" });
    assert.match(entry.summary, /5 records removed since the preview/);
    // Recovery afterwards changes nothing.
    await svc.engine.recover();
    assert.equal((await rows(b)).length, 35);
    // UNDO: one more converted record deleted after publication; the undo skips both deleted backups and reports them.
    await del(initial[5]);
    const up = await call("POST", `/boards/${b.id}/conversions/${id}/undo/preview`, {});
    assert.equal(up.status, 200, up.text);
    assert.equal(up.body.preview.missing, 2, "the undo preview reports records deleted since (backup without a record)");
    assert.equal(up.body.preview.restorable, 34);
    const u = await call("POST", `/boards/${b.id}/conversions/${id}/undo`, { expectedVersion: up.body.preview.boardVersion });
    assert.equal(u.status, 202, u.text);
    const undone = await runToEnd(u.body.conversion.id);
    assert.equal(undone.state, "done", JSON.stringify(undone.reasons));
    assert.equal(undone.counts.missing, 2);
    assert.equal((await status(b, u.body.conversion.id)).missing, 2);
    for (const g of [...gone, initial[5]._id]) assert.equal(await rec(g), null, "undo never re-inserts a deleted record");
    const left = await rows(b);
    assert.equal(left.length, 34);
    assert.ok(left.every((r) => LETTERS.includes(r.values.kind)), "every remaining original restored");
  });

  test("cancel / restore after deletions (and a crash while restoring): missing records skipped and reported, never re-inserted; backups released", async () => {
    const b = await newBoard({ n: 30 });
    const initial = await rows(b);
    const id = await start(b);
    await stepUntil(id, (j) => j.state === "applying" && j.counts.scanned >= 20);
    const deleted = [initial[1], initial[12]];
    for (const r of deleted) { assert.equal((await backupsOf(id, r._id)).length, 1); await del(r); }
    assert.equal((await call("POST", `/boards/${b.id}/conversions/${id}/cancel`, {})).status, 200);
    let crashed = 0;
    svc.engine.faults = (point) => { if (point === "rollback:afterRestore" && crashed === 0) { crashed += 1; throw new Crash(point); } };
    const mid = await runToEnd(id);
    assert.equal(crashed, 1); assert.equal(mid.state, "cancelling");
    await restartInstance(id);
    const end = await runToEnd(id);
    assert.equal(end.state, "cancelled", JSON.stringify(end.lastError));
    assert.equal(end.counts.missing, 2, "the two deleted records' backups were skipped and reported");
    assert.equal(end.counts.conflicts, 0);
    assert.equal((await status(b, id)).missing, 2);
    for (const r of deleted) assert.equal(await rec(r._id), null, "cancel never re-inserts a deleted record");
    const left = await rows(b);
    assert.equal(left.length, 28);
    assert.ok(left.every((r) => LETTERS.includes(r.values.kind)), "originals restored");
    assert.ok((await backupsOf(id)).every((x) => x.expiresAt), "cancelled without conflicts: backups released (30 days)");
    assert.equal((await svc.engine.recover()).repaired.length, 0);
  });

  test("O10: a record deleted while its default is pending never gets it and is never re-created (publish and cancel)", async () => {
    for (const how of ["publish", "cancel"]) {
      const b = await newBoard({ kind: { defaultValue: "b" }, n: 12 });
      const id = await start(b);
      const made = [];
      for (let i = 0; i < 3; i += 1) { const r = await call("POST", `/boards/${b.id}/records`, { values: { serial: `During ${i}` } }); assert.equal(r.status, 201, r.text); made.push(r.body.record.id); }
      assert.equal((await job(id)).pendingDefaults.length, 3);
      await del({ _id: made[1] });
      if (how === "cancel") assert.equal((await call("POST", `/boards/${b.id}/conversions/${id}/cancel`, {})).status, 200);
      const end = await runToEnd(id);
      assert.equal(end.state, how === "publish" ? "done" : "cancelled", how);
      assert.equal(await rec(made[1]), null, `${how}: the deleted record didn't come back`);
      if (how === "publish") {
        assert.equal(end.counts.defaults, 2, "defaults written only for the records that still exist");
        assert.deepEqual((await rec(made[0])).values.kind, ["b"]); assert.deepEqual((await rec(made[2])).values.kind, ["b"]);
        assert.equal((await backupsOf(id, made[1])).length, 0, "no backup for a deleted pending record");
      } else {
        assert.equal((await rec(made[0])).values.kind, "b"); assert.equal((await rec(made[2])).values.kind, "b");
      }
      assert.equal((await rows(b)).length, 14);
    }
  });

  test("guard: during a job, re-creating a deleted record WITH its value (browser undo of a delete, move back in) is refused; without it the record gets a NEW id; an id can't be chosen", async () => {
    const b = await newBoard({ n: 12 });
    const other = await newBoard({ n: 1 });
    const initial = await rows(b);
    const id = await start(b);
    await stepUntil(id, (j) => j.state === "applying");
    const r = initial[0];
    await del(r);
    const before = (await rows(b)).length;
    const batch = await call("POST", `/boards/${b.id}/records/batch`, { records: [{ values: r.values, groupId: r.groupId }] });
    assert.equal(batch.status, 409, batch.text); assert.equal(batch.body.error.code, "COLUMN_CONVERTING");
    const single = await call("POST", `/boards/${b.id}/records`, { values: r.values });
    assert.equal(single.status, 409); assert.equal(single.body.error.code, "COLUMN_CONVERTING");
    const [o] = await rows(other);
    const moveIn = await call("POST", `/boards/${b.id}/records`, { values: { serial: o.values.serial, kind: o.values.kind } });
    assert.equal(moveIn.status, 409, "moving a record INTO the converting board with a value is refused too");
    for (const field of ["id", "_id"]) assert.equal((await call("POST", `/boards/${b.id}/records`, { [field]: String(r._id), values: { serial: "Chosen id" } })).status, 400, `${field} can't be chosen`);
    assert.equal((await rows(b)).length, before, "nothing written");
    assert.equal(await rec(r._id), null);
    const plain = await call("POST", `/boards/${b.id}/records`, { values: { serial: r.values.serial } });
    assert.equal(plain.status, 201, plain.text);
    assert.notEqual(plain.body.record.id, String(r._id), "a re-created record always gets a new id");
    const end = await runToEnd(id);
    assert.equal(end.state, "done");
    assert.equal(await rec(r._id), null);
    assert.equal((await rec(plain.body.record.id)).values.kind, undefined, "created without the cell: stays absent");
  });

  test("lock-ignoring code re-inserting a deleted record with the SAME _id and an unchecked value can't get it published; cancel keeps it for a person", async () => {
    const b = await newBoard({ n: 30 });
    const initial = await rows(b);
    const id = await start(b);
    await stepUntil(id, (j) => j.state === "applying" && j.counts.scanned >= 10);
    const converted = initial[3], ahead = initial[22];
    assert.deepEqual((await rec(converted._id)).values.kind, [converted.values.kind], "already converted");
    for (const r of [converted, ahead]) {
      await del(r);
      // An older release / a script ignoring the lock: same _id, a value that doesn't fit the new type.
      await db.collection("records").insertOne({ ...r, values: { ...r.values, kind: BOGUS }, version: 1 });
    }
    const end = await runToEnd(id);
    assert.equal(end.state, "failed", `never published: ${end.state}`);
    assert.equal(end.lastError.code, "VERIFY");
    const board = await db.collection("boards").findOne({ _id: oid(b.id) });
    assert.equal(board.columns.find((x) => x.key === "kind").multiple, undefined, "the new type was not published");
    assert.ok(board.columnMeta.kind.lock, "the column stays read-only until a person resumes or cancels");
    for (const r of [converted, ahead]) assert.deepEqual((await rec(r._id)).values.kind, BOGUS, "the unchecked value was never converted or overwritten");
    assert.equal((await call("POST", `/boards/${b.id}/conversions/${id}/cancel`, {})).status, 200);
    const cancelled = await runToEnd(id);
    assert.equal(cancelled.state, "cancelled");
    assert.ok(cancelled.counts.conflicts >= 1, "the re-inserted converted record is a conflict, reported");
    assert.ok((await backupsOf(id)).every((x) => !x.expiresAt), "conflicts: backups held until a person resolves them");
    assert.ok((await rows(b)).filter((r) => !r.values.kind?.bogus).every((r) => LETTERS.includes(r.values.kind)), "every other original restored");
  });

  test("a refused value deleted: the refused preview stays refused (only a fresh preview allows the start); archive and move-out during the job", async () => {
    const b = await newBoard({ n: 20, qty: (i) => (i === 7 ? "seven" : String(i)) });
    const refused = await preview(b, "qty", NUMBER);
    assert.equal(refused.allowed, false);
    const r7 = (await rows(b))[7];
    const bad = () => call("POST", `/boards/${b.id}/columns/qty/conversions`, { ...NUMBER, previewToken: refused.previewToken, confirmApiImpact: true });
    assert.equal((await bad()).body.error.code, "CONVERSION_REFUSED");
    await del(r7);
    const again = await bad();
    assert.equal(again.status, 400); assert.equal(again.body.error.code, "CONVERSION_REFUSED", "deleting the refused record doesn't turn the refused token into an allowed one");
    const fresh = await preview(b, "qty", NUMBER);
    assert.equal(fresh.allowed, true, "fewer refusals after the deletion");
    const id = await start(b, { key: "qty", target: NUMBER, pv: fresh });
    await stepUntil(id, (j) => ["applying", "verifying"].includes(j.state));
    const [first, second] = await rows(b);
    assert.equal((await call("PATCH", `/records/${first._id}`, { expectedVersion: first.version, archived: true })).status, 200, "archive allowed during the job");
    const other = await newBoard({ n: 0 });
    assert.equal((await call("POST", `/boards/${other.id}/records`, { values: { serial: second.values.serial, qty: second.values.qty } })).status, 201, "the target board isn't converting");
    await del(second); // the move's second half: a deletion here
    const end = await runToEnd(id);
    assert.equal(end.state, "done", JSON.stringify(end.reasons));
    assert.ok((await rec(first._id)).archived, "archived during the job; the job still finished (archived records are in scope)");
    assert.equal(await rec(second._id), null);
    assert.equal(end.counts.removed, 1, "the record moved out is reported as removed");
    assert.equal((await rows(b)).length, 18);
  });
});
