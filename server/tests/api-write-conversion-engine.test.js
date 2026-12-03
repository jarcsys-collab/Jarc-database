// R5 (G4 conversion ENGINE) x external API writes (production 629315f): api-write-conversion-guard.test.js proves the R4 guard
// with a lock written by hand; this file runs REAL conversions (services/conversion-service.js on the fake MongoDB, switch on,
// no grace wait; the job advances only when the test calls svc.tick()) and checks what an API key sees:
//   - while the job runs: a value for the converting column → 409 COLUMN_CONVERTING (create and PATCH), nothing written; other
//     columns, creates without it and archive proceed;
//   - record version runs: a PATCH based on a version read before the conversion rewrote the record is accepted when it names
//     only other columns, and stays 409 VERSION_CONFLICT when it names the converted column;
//   - O10: an idempotent create during the conversion of a column WITH a default is created without it, noted on the job and
//     given the converted default at publish; a replay of the same Idempotency-Key returns the record as stored now;
//   - a publish between validation and commit (the validatedOn / columnMeta.<key>.rev path) refuses create and PATCH in the
//     write's own transaction (nothing written; a fresh create's reservation is released), answered 409 COLUMN_CHANGED
//     (proposed contract; the session API keeps 409 CONFLICT unchanged);
//   - a COLUMN_CONVERTING refusal after an idempotency TAKEOVER keeps the reservation (never released: the earlier attempt may
//     still write its record under it), with the same recordId.
// Synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { COLLECTIONS } = require("../src/db/bootstrap");
const { ensureConversionCollections, CONVERSION_COLLECTIONS: CC } = require("../src/conversion/collections");

const KEY = crypto.randomBytes(32);
const WRITE = { enabled: true, ratePerMinute: 5000, maxBodyBytes: 32 * 1024 };
const LETTERS = ["a", "b", "c"];
const columns = (kindDefault) => [
  { key: "serial", label: "Item", type: "text", required: true },
  { key: "note", label: "Note", type: "text" },
  { key: "kind", label: "Kind", type: "dropdown", options: LETTERS, ...(kindDefault ? { defaultValue: kindDefault } : {}) }
];
const code = (res) => res.body?.error?.code;

describe("external API writes during a real column conversion (R5 engine)", () => {
  let issuer, admin, app, browser, svc, wsId;
  const state = { on: false };
  const db = () => app.db;
  const records = () => db().collection(COLLECTIONS.records);
  const reservations = () => db().collection(COLLECTIONS.apiIdempotencyKeys);
  const fresh = (id) => records().findOne({ _id: new ObjectId(String(id)) });
  const jobDoc = (id) => db().collection(CC.jobs).findOne({ _id: new ObjectId(id) });
  const session = (method, path, body) => browser.request(method, `/api/v1${path}`, body);

  // A board with `count` records (kind a/b/c, every 4th empty) and a write key for it.
  async function setup({ count = 8, kindDefault = null } = {}) {
    const board = (await session("POST", `/workspaces/${wsId}/boards`, { name: "Engine x API", columns: columns(kindDefault) })).body.board;
    const items = Array.from({ length: count }, (_, i) => ({ values: { serial: `S${i}`, kind: i % 4 === 3 ? "" : LETTERS[i % 3] } }));
    assert.equal((await session("POST", `/boards/${board.id}/records/batch`, { records: items })).status, 201);
    const issued = await session("POST", "/me/api-tokens", { name: "Synthetic sync", workspaceId: wsId, boardIds: [board.id], scopes: ["read", "records.write"], expiresAt: new Date(Date.now() + 30 * 86400000).toISOString() });
    assert.equal(issued.status, 201, issued.text);
    const secret = issued.body.secret;
    const call = async (url, { method = "GET", body, headers = {} } = {}) => {
      const res = await fetch(`${app.url}/api/v1/external${url}`, { method, headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json", ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : null, text, headers: res.headers };
    };
    return {
      board, call, tokenId: new ObjectId(issued.body.token.id),
      create: (values, idemKey = crypto.randomUUID()) => call(`/boards/${board.id}/records`, { method: "POST", body: { values }, headers: { "Idempotency-Key": idemKey } }),
      patch: (id, version, values) => call(`/records/${id}`, { method: "PATCH", body: { expectedVersion: version, values } }),
      archive: (id, version) => call(`/records/${id}/archive`, { method: "POST", body: { expectedVersion: version } }),
      all: () => records().find({ boardId: new ObjectId(board.id) }).toArray()
    };
  }
  // Preview + start of kind: dropdown → dropdown (several values), through the session API as an administrator. → job id
  async function convert(board) {
    const p = await session("POST", `/boards/${board.id}/columns/kind/conversions/preview`, { type: "dropdown", multiple: true });
    assert.equal(p.status, 200, p.text);
    const s = await session("POST", `/boards/${board.id}/columns/kind/conversions`, { type: "dropdown", multiple: true, previewToken: p.body.preview.previewToken, confirmApiImpact: true });
    assert.equal(s.status, 202, s.text);
    return s.body.conversion.id;
  }

  before(async () => {
    issuer = await createTokenIssuer();
    admin = issuer.person("Conversion Admin", { admin: true });
    app = await startEntraApp({ issuer, apiTokens: { key: KEY, issuePerHour: 1000, maxActive: 1000, write: WRITE } });
    svc = app.dataLayer.services.conversions;
    // Kill switch unset in the test configuration: the engine is constructed but off (production default).
    assert.equal(svc.enabled(), false, "JARC_FEATURE_COLUMN_CONVERSION unset = off");
    await ensureConversionCollections(app.db);
    svc.switch = () => state.on;
    svc.engine.options = { ...svc.engine.options, graceMs: 0, pauseMs: 0, idlePauseMs: 0 };
    svc.engine.sleep = async () => {};
    svc.ready = null;
    app.dataLayer.services.apiTokens.adminObjectIds = Object.freeze([admin.oid.toLowerCase()]);
    browser = new SessionClient(app.url, app.entra.appOrigin);
    assert.equal((await browser.signIn(admin)).status, 201);
    wsId = (await session("POST", "/workspaces", { name: "R5 API" })).body.workspace.id;
  });
  after(async () => { svc?.stopWorker(); await app?.close(); });

  test("switch off: no conversion can start; external creates and edits behave as without the engine", async () => {
    state.on = false;
    const t = await setup({ count: 2 });
    const p = await session("POST", `/boards/${t.board.id}/columns/kind/conversions/preview`, { type: "dropdown", multiple: true });
    assert.deepEqual([p.status, p.body.error.code], [503, "CONVERSION_DISABLED"]);
    const made = await t.create({ serial: "Off", kind: "b" });
    assert.equal(made.status, 201, made.text);
    const res = await t.patch(made.body.record.id, made.body.record.version, { kind: "c" });
    assert.equal(res.status, 200, res.text);
    assert.equal(await db().collection(CC.jobs).countDocuments({ boardId: new ObjectId(t.board.id) }), 0);
  });

  test("a running conversion fences API writes naming the column (409 COLUMN_CONVERTING); other columns, creates without it and archive proceed", async () => {
    state.on = true;
    const t = await setup();
    const [r1, r2] = await t.all();
    const jobId = await convert(t.board);
    assert.equal((await jobDoc(jobId)).state, "grace");
    let res = await t.patch(r1._id, r1.version, { kind: "b" });
    assert.deepEqual([res.status, code(res)], [409, "COLUMN_CONVERTING"], res.text);
    assert.match(res.body.error.message, /Kind is being converted/);
    assert.equal((await fresh(r1._id)).version, r1.version, "nothing written");
    res = await t.patch(r1._id, r1.version, { note: "other column" });
    assert.equal(res.status, 200, res.text);
    const idemKey = crypto.randomUUID();
    const count = (await t.all()).length;
    res = await t.create({ serial: "With kind", kind: "a" }, idemKey);
    assert.deepEqual([res.status, code(res)], [409, "COLUMN_CONVERTING"], res.text);
    assert.equal((await t.all()).length, count, "no record");
    assert.equal(await reservations().countDocuments({ key: idemKey }), 0, "a refused fresh create releases its reservation");
    res = await t.create({ serial: "Without kind" });
    assert.equal(res.status, 201, res.text);
    assert.equal(res.body.record.values.kind, null, "created without the converting column (no default)");
    res = await t.archive(r2._id, r2.version);
    assert.equal(res.status, 200, "archive names no column");
    await svc.tick();
    assert.equal((await jobDoc(jobId)).state, "done");
    res = await t.create({ serial: "After", kind: ["a", "c"] }, idemKey);
    assert.equal(res.status, 201, `the released key works after the conversion, with the new type: ${res.text}`);
    assert.deepEqual((await fresh(res.body.record.id)).values.kind, ["a", "c"]);
  });

  test("record version runs: a version from before the conversion rewrote the record is accepted for other columns, not for the converted one", async () => {
    state.on = true;
    const t = await setup();
    const read = (await t.all()).find((r) => r.values.kind === "a");
    const jobId = await convert(t.board);
    await svc.tick();
    assert.equal((await jobDoc(jobId)).state, "done");
    const converted = await fresh(read._id);
    assert.ok(converted.version > read.version, "the conversion rewrote the cell (version moved)");
    assert.deepEqual(converted.values.kind, ["a"]);
    let res = await t.patch(read._id, read.version, { kind: ["b"] });
    assert.deepEqual([res.status, code(res)], [409, "VERSION_CONFLICT"], "a stale write naming the converted column is refused");
    assert.deepEqual((await fresh(read._id)).values.kind, ["a"], "the converted value is kept");
    res = await t.patch(read._id, read.version, { note: "edited from an older read" });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.body.record.values.kind, ["a"], "the response carries the converted cell");
    assert.equal(res.body.record.values.note, "edited from an older read");
    res = await t.patch(read._id, read.version, { note: "again from the same old read" });
    assert.deepEqual([res.status, code(res)], [409, "VERSION_CONFLICT"], "after another change the record-level rule is unchanged");
  });

  test("O10: an idempotent create during the conversion of a defaulted column gets the converted default at publish; its replay shows it", async () => {
    state.on = true;
    const t = await setup({ kindDefault: "b" });
    const jobId = await convert(t.board);
    const idemKey = crypto.randomUUID();
    const made = await t.create({ serial: "Created during" }, idemKey);
    assert.equal(made.status, 201, made.text);
    const id = made.body.record.id;
    assert.equal((await fresh(id)).values.kind, undefined, "created without the converting column");
    assert.ok((await jobDoc(jobId)).pendingDefaults.some((r) => String(r) === id), "noted on the job");
    let replay = await t.create({ serial: "Created during" }, idemKey);
    assert.equal(replay.status, 200, replay.text);
    assert.equal(replay.headers.get("idempotency-replayed"), "true");
    assert.equal(replay.body.record.id, id);
    await svc.tick();
    const done = await jobDoc(jobId);
    assert.equal(done.state, "done", JSON.stringify(done.reasons));
    assert.deepEqual((await fresh(id)).values.kind, ["b"], "the old default, converted by the job's rule");
    replay = await t.create({ serial: "Created during" }, idemKey);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.record.id, id, "the same record, never a second one");
    assert.deepEqual(replay.body.record.values.kind, ["b"], "the replay reads the record as stored now");
    assert.equal((await t.all()).filter((r) => r.values.serial === "Created during").length, 1);
  });

  test("a publish between validation and commit (validatedOn rev) refuses PATCH and create in the write's own transaction", async () => {
    state.on = true;
    const t = await setup();
    // A record without a Kind cell: the conversion doesn't rewrite it, so its version stays and only the rev check can refuse.
    // (Created directly: "" or null would be rewritten to [] by a conversion to several values.)
    const { insertedId } = await records().insertOne({ ...(await t.all())[0], _id: new ObjectId(), values: { serial: "No kind" }, version: 1 });
    const empty = await fresh(insertedId);
    assert.equal("kind" in empty.values, false);
    const service = app.dataLayer.services.records;
    const real = service.checkPeople;
    // checkPeople runs after the values were validated against the board (Kind still single) and before the transaction:
    // a whole conversion runs and publishes there, so columnMeta.kind.rev moves.
    const publishMeanwhile = () => { service.checkPeople = async function (...args) { service.checkPeople = real; const id = await convert(t.board); await svc.tick(); assert.equal((await jobDoc(id)).state, "done"); return real.apply(this, args); }; };
    publishMeanwhile();
    try {
      const res = await t.patch(empty._id, empty.version, { kind: "b" });
      assert.equal(res.status, 409, res.text);
      assert.equal(code(res), "COLUMN_CHANGED", "the column changed, not the record (proposed contract)");
      assert.match(res.body.error.message, /Nothing was written/);
      assert.deepEqual(res.body.error.details, { columns: ["kind"] });
      const stored = await fresh(empty._id);
      assert.deepEqual([stored.version, stored.values.kind ?? ""], [empty.version, empty.values.kind ?? ""], "nothing written");
    } finally { service.checkPeople = real; }
    // Undo is not needed: the next conversion of the same column (multiple → single) is just another publish.
    const back = async () => {
      const p = await session("POST", `/boards/${t.board.id}/columns/kind/conversions/preview`, { type: "dropdown", multiple: false });
      assert.equal(p.status, 200, p.text);
      const s = await session("POST", `/boards/${t.board.id}/columns/kind/conversions`, { type: "dropdown", multiple: false, previewToken: p.body.preview.previewToken, confirmApiImpact: true });
      assert.equal(s.status, 202, s.text);
      await svc.tick();
      assert.equal((await jobDoc(s.body.conversion.id)).state, "done");
    };
    service.checkPeople = async function (...args) { service.checkPeople = real; await back(); return real.apply(this, args); };
    const idemKey = crypto.randomUUID();
    const count = (await t.all()).length;
    try {
      const res = await t.create({ serial: "Race create", kind: ["a"] }, idemKey);
      assert.equal(res.status, 409, res.text);
      assert.equal(code(res), "COLUMN_CHANGED", "a create has no version: never VERSION_CONFLICT (proposed contract)");
      assert.match(res.body.error.message, /same Idempotency-Key/);
      assert.deepEqual(res.body.error.details, { columns: ["kind"] }, "the rev check named the column");
      assert.equal((await t.all()).length, count, "no record");
      assert.equal(await reservations().countDocuments({ key: idemKey }), 0, "a fresh create's reservation is released (4xx, nothing written)");
    } finally { service.checkPeople = real; }
    // The session API is unchanged: the same race answers 409 CONFLICT with the same message and details, and no extra field.
    const now = await fresh(empty._id);
    publishMeanwhile();
    try {
      const res = await session("PATCH", `/records/${now._id}`, { expectedVersion: now.version, values: { kind: "b" } });
      assert.equal(res.status, 409, res.text);
      assert.deepEqual(Object.keys(res.body.error).sort(), ["code", "details", "message"]);
      assert.deepEqual([res.body.error.code, res.body.error.message, res.body.error.details], ["CONFLICT", "Kind changed type while saving. Reload and try again.", { columns: ["kind"] }]);
    } finally { service.checkPeople = real; }
  });

  test("the two 409s side by side: a stale expectedVersion → VERSION_CONFLICT (unchanged); a type change mid-save → COLUMN_CHANGED", async () => {
    state.on = true;
    const t = await setup({ count: 1 });
    const { insertedId } = await records().insertOne({ ...(await t.all())[0], _id: new ObjectId(), values: { serial: "Pair" }, version: 1 });
    // Genuine conflict: someone else changed the record after our read.
    const read = await fresh(insertedId);
    assert.equal((await t.patch(read._id, read.version, { note: "someone else" })).status, 200);
    let res = await t.patch(read._id, read.version, { note: "mine" });
    assert.equal(res.status, 409, res.text);
    assert.deepEqual(res.body.error, { code: "VERSION_CONFLICT", message: "This record has changed since that version. Read it again and retry with its current version.", details: { currentVersion: read.version + 1 } }, "the existing contract, exactly");
    // A column changed type between validation and commit (the record itself did not change).
    const current = await fresh(insertedId);
    const service = app.dataLayer.services.records;
    const real = service.checkPeople;
    service.checkPeople = async function (...args) { service.checkPeople = real; const id = await convert(t.board); await svc.tick(); assert.equal((await jobDoc(id)).state, "done"); return real.apply(this, args); };
    try { res = await t.patch(current._id, current.version, { kind: "b" }); } finally { service.checkPeople = real; }
    assert.equal(res.status, 409, res.text);
    assert.equal(res.body.error.code, "COLUMN_CHANGED");
    assert.deepEqual(res.body.error.details, { columns: ["kind"] });
    assert.doesNotMatch(res.body.error.message, /\bversion\b/i, "no version wording (also used for creates)");
    assert.equal((await fresh(insertedId)).version, current.version, "nothing written");
  });

  test("COLUMN_CONVERTING after an idempotency takeover keeps the reservation (same recordId, nothing written)", async () => {
    state.on = true;
    const t = await setup();
    const idemKey = crypto.randomUUID();
    const service = app.dataLayer.services.records;
    const realCreate = service.create;
    // First attempt: reserves, then fails on the server side (not a client error) → the reservation stays pending.
    service.create = async function () { service.create = realCreate; throw new Error("synthetic outage"); };
    let res;
    try { res = await t.create({ serial: "Taken over", kind: "a" }, idemKey); } finally { service.create = realCreate; }
    assert.equal(res.status, 500, res.text);
    const pending = await reservations().findOne({ key: idemKey });
    assert.equal(pending.state, "pending");
    // Its lease expires (older than 30 s).
    await reservations().updateOne({ _id: pending._id }, { $set: { updatedAt: new Date(Date.now() - 60000) } });
    const jobId = await convert(t.board);
    const count = (await t.all()).length;
    res = await t.create({ serial: "Taken over", kind: "a" }, idemKey);
    assert.deepEqual([res.status, code(res)], [409, "COLUMN_CONVERTING"], res.text);
    const kept = await reservations().findOne({ key: idemKey });
    assert.ok(kept, "a taken-over reservation is never released");
    assert.equal(kept.state, "pending");
    assert.ok(kept.recordId.equals(pending.recordId), "one key, one recordId for the reservation's whole life");
    assert.ok(kept.updatedAt > pending.updatedAt, "the takeover renewed the lease");
    assert.equal((await t.all()).length, count, "nothing written");
    res = await t.create({ serial: "Taken over", kind: "a" }, idemKey);
    assert.deepEqual([res.status, code(res)], [409, "IDEMPOTENCY_IN_PROGRESS"], "inside the renewed lease the key answers IN_PROGRESS");
    await svc.tick();
    assert.equal((await jobDoc(jobId)).state, "done");
  });
});
