// Employees keep editing OTHER columns while a column is converted (owner decision O10; spec 18 §2.6), on a REAL MongoDB
// (the isolated local test instance, loopback only; a throwaway database dropped at the end; synthetic data). Through the
// real routes (Entra sign-in in test mode) and the production conversion service, driven step by step or concurrently:
//   - no conflict is caused by the conversion alone: single and batch edits of another column, based on the version read
//     before the conversion rewrote the record, are saved (409 rate ~0 on a 2,000-record board with concurrent writers);
//   - every successful employee edit survives conversion, cancel (restore), undo and recovery after a crash/restart, and
//     each record's version = its first version + successful edits + conversion writes (nothing lost, nothing skipped);
//   - genuine conflicts are still refused: two employees on the same record (same or different column), a stale write of
//     the converted column (never a silent overwrite of the converted value), a re-sent request after its response was lost;
//   - writes to the converting column stay 409 COLUMN_CONVERTING; schema changes of it stay refused (BOARD_BUSY rules);
//   - deletes based on a pre-conversion version, O10 deferred defaults, undo skipping an employee-edited converted cell;
//   - live updates (SSE) reach another person with the new values and version; the token API (read-only) reads the same
//     values and versions; the unchanged browser model (ResourceApiAdapter + BoardModel) saves without conflicts, merges
//     the converted cells into its rows and undo history, and a stale tab gets a conflict instead of overwriting.
// Skipped when the local instance isn't running. Never reads server/.env.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto"), fs = require("fs"), net = require("net"), path = require("path");
const { MongoClient, ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { openStream } = require("./support/sse-client");
const { loadBrowser } = require("./support/browser-model");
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
const plain = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const columnsWith = (kind = {}) => [{ key: "serial", label: "Item", type: "text", required: true }, { key: "kind", label: "Kind", type: "dropdown", options: [...LETTERS], ...kind }, { key: "qty", label: "Qty", type: "text" }, { key: "note", label: "Note", type: "text" }];

describe("Editing other columns during a conversion (real MongoDB)", { concurrency: false }, async () => {
  const uri = localUri();
  if (!uri || !(await portOpen())) { test("local test instance not running (scripts/migration-test-db.js start)", { skip: true }, () => {}); return; }
  assert.match(uri, /^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//);
  const dbName = `jarc_migration_test_ce${crypto.randomBytes(5).toString("hex")}`;
  const KEY = crypto.randomBytes(32);
  let client, app, c, c2, db, svc, ws, issuer, secret;
  const call = (method, p, body, who = c) => who.request(method, `/api/v1${p}`, body);
  const ext = async (p) => { const r = await fetch(`${app.url}/api/v1/external${p}`, { headers: { Authorization: `Bearer ${secret}` } }); return { status: r.status, body: await r.json() }; };

  before(async () => {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    const scoped = { connect: async () => {}, close: async () => {}, db: () => client.db(dbName), startSession: (...a) => client.startSession(...a) };
    issuer = await createTokenIssuer();
    app = await startEntraApp({ issuer, fake: scoped, apiTokens: { key: KEY, issuePerHour: 1000, maxActive: 1000 } });
    db = app.db;
    assert.equal(db.databaseName, dbName);
    await ensureConversionCollections(db);
    svc = app.dataLayer.services.conversions;
    svc.switch = () => true; svc.ready = null;
    if (svc.timer) clearInterval(svc.timer); svc.timer = null; svc.wake = () => {}; // the test drives every step itself
    svc.engine.options = { ...svc.engine.options, allowShortGrace: true, graceMs: 50, pauseMs: 0, idlePauseMs: 0, opsPerSecond: 1e6, batchSize: 10, maxAttempts: 5 };
    svc.engine.batchSize = 10;
    svc.engine.sleep = (ms) => pause(Math.min(ms, 10));
    c = new SessionClient(app.url, app.entra.appOrigin);
    const admin = issuer.person("CE Admin", { admin: true });
    assert.equal((await c.signIn(admin)).status, 201);
    app.dataLayer.services.apiTokens.adminObjectIds = Object.freeze([admin.oid.toLowerCase()]);
    c2 = new SessionClient(app.url, app.entra.appOrigin);
    assert.equal((await c2.signIn(issuer.person("CE Colleague", { admin: true }))).status, 201);
    ws = (await call("POST", "/workspaces", { name: "CE (synthetic)" })).body.workspace;
  });
  after(async () => { svc?.stopWorker(); app?.app?.locals?.realtime?.closeAll?.(); await app?.close(); await dropAll(client, dbName); await client?.close(); });

  async function newBoard({ kind = {}, n = 40 } = {}) {
    const b = (await call("POST", `/workspaces/${ws.id}/boards`, { name: "CE board", columns: columnsWith(kind) })).body.board;
    for (let i = 0; i < n; i += 500) assert.equal((await call("POST", `/boards/${b.id}/records/batch`, { records: Array.from({ length: Math.min(500, n - i) }, (_, j) => ({ values: { serial: `Synthetic ${i + j}`, kind: LETTERS[(i + j) % 3], qty: String(i + j) } })) })).status, 201);
    return b;
  }
  const oid = (x) => new ObjectId(String(x));
  const rows = (b) => db.collection("records").find({ boardId: oid(b.id) }).sort({ _id: 1 }).toArray();
  const rec = (id) => db.collection("records").findOne({ _id: oid(id) });
  const job = (id) => db.collection(CC.jobs).findOne({ _id: oid(id) });
  const versions = async (b) => new Map((await rows(b)).map((r) => [String(r._id), r.version]));
  async function start(b, { target = MULTI } = {}) {
    const p = await call("POST", `/boards/${b.id}/columns/kind/conversions/preview`, target); assert.equal(p.status, 200, p.text);
    const s = await call("POST", `/boards/${b.id}/columns/kind/conversions`, { ...target, previewToken: p.body.preview.previewToken, confirmApiImpact: true, previewTotal: p.body.preview.summary.total });
    assert.equal(s.status, 202, s.text);
    return s.body.conversion.id;
  }
  async function stepUntil(id, until, rounds = 2000) {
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
  const finish = (id) => stepUntil(id, (j) => !j.active || ["failed", "paused"].includes(j.state));
  const patch = (id, expectedVersion, values, who = c) => call("PATCH", `/records/${id}`, { expectedVersion, values }, who);
  const code = (r) => r.body?.error?.code;

  test("2,000 records: concurrent single and batch edits of other columns while the job runs — no conflict, nothing lost, exact versions", async () => {
    const b = await newBoard({ n: 2000 });
    const initial = await rows(b), v0 = new Map(initial.map((r) => [String(r._id), r.version]));
    svc.engine.batchSize = 100; svc.engine.options = { ...svc.engine.options, batchSize: 100 };
    // The writers' copies: the versions read BEFORE the conversion (as a browser that loaded the board).
    const known = new Map(v0), written = new Map(), okWrites = new Map();
    const stats = { ok: 0, conflicts: 0, retries: 0, other: {}, batchOk: 0, batchConflicts: 0 };
    const id = await start(b);
    let running = true;
    const engine = (async () => { try { await finish(id); } finally { running = false; } })();
    const ids = initial.map((r) => String(r._id));
    const single = async (w) => {
      for (let i = 0; running; i += 1) {
        const rid = ids[(w * 97 + i * 13) % ids.length], value = `w${w}-${i}`;
        const r = await patch(rid, known.get(rid), { qty: value });
        if (r.status === 200) { stats.ok += 1; known.set(rid, r.body.record.version); written.set(rid, value); okWrites.set(rid, (okWrites.get(rid) || 0) + 1); }
        else if (r.status === 409 && code(r) === "CONFLICT") { stats.conflicts += 1; stats.retries += 1; known.set(rid, (await call("GET", `/records/${rid}`)).body.record.version); }
        else stats.other[`${r.status} ${code(r)}`] = (stats.other[`${r.status} ${code(r)}`] || 0) + 1;
      }
    };
    const batch = async () => {
      for (let i = 0; running; i += 1) {
        const slice = ids.slice(1500 + (i % 20) * 25, 1500 + (i % 20) * 25 + 25), value = `batch-${i}`;
        const r = await call("PATCH", `/boards/${b.id}/records`, { items: slice.map((rid) => ({ id: rid, expectedVersion: known.get(rid), values: { note: value } })) });
        if (r.status === 200) { stats.batchOk += 1; for (const x of r.body.items) { known.set(x.id, x.version); okWrites.set(x.id, (okWrites.get(x.id) || 0) + 1); } for (const rid of slice) written.set(`note:${rid}`, value); }
        else if (r.status === 409 && code(r) === "CONFLICT") { stats.batchConflicts += 1; stats.retries += 1; for (const rid of slice) known.set(rid, (await rec(rid)).version); }
        else stats.other[`${r.status} ${code(r)}`] = (stats.other[`${r.status} ${code(r)}`] || 0) + 1;
      }
    };
    // Writers start only once the conversion writes records (the grace and check phases change nothing).
    while (running && !["applying", "verifying", "publishing", "done"].includes((await job(id)).state)) await pause(5);
    await Promise.all([engine, single(0), single(1), single(2), single(3), single(4), batch()]);
    const total = stats.ok + stats.conflicts;
    console.log(`[concurrent-edits] single ok=${stats.ok} conflicts=${stats.conflicts} (${total ? ((100 * stats.conflicts) / total).toFixed(1) : 0}%); batch ok=${stats.batchOk} conflicts=${stats.batchConflicts}; retries=${stats.retries}; other=${JSON.stringify(stats.other)}`);
    const j = await job(id);
    assert.equal(j.state, "done", JSON.stringify(j.lastError));
    assert.ok(stats.ok > 50, `the writers overlapped the job (${stats.ok} edits)`);
    assert.deepEqual(stats.other, {});
    assert.equal(stats.conflicts, 0, "no single edit refused because of the conversion");
    assert.equal(stats.batchConflicts, 0, "no batch edit refused because of the conversion");
    for (const r of await rows(b)) {
      const rid = String(r._id), i = Number(r.values.serial.split(" ")[1]);
      assert.deepEqual(r.values.kind, [LETTERS[i % 3]], "every cell converted");
      assert.equal(r.values.qty, written.has(rid) ? written.get(rid) : String(i), "the last successful edit is kept");
      if (written.has(`note:${rid}`)) assert.equal(r.values.note, written.get(`note:${rid}`));
      assert.equal(r.version, v0.get(rid) + (okWrites.get(rid) || 0) + 1, "version = first + successful edits + the conversion's write");
    }
    svc.engine.batchSize = 10; svc.engine.options = { ...svc.engine.options, batchSize: 10 };
  });

  test("genuine conflicts stay conflicts; the converting column stays refused; a stale tab can't overwrite a converted cell; re-sends don't double-apply", async () => {
    const b = await newBoard({ n: 30 });
    const [r0, r1, r2, r3] = await rows(b);
    // Existing behaviour without any conversion: two people, DIFFERENT columns of one record → the second gets 409.
    assert.equal((await patch(r3._id, r3.version, { qty: "first" })).status, 200);
    assert.equal(code(await patch(r3._id, r3.version, { note: "second" }, c2)), "CONFLICT", "record-level versions, unchanged");
    const id = await start(b);
    await stepUntil(id, (j) => j.state === "applying");
    assert.equal(code(await patch(r0._id, r0.version, { kind: "b" })), "COLUMN_CONVERTING", "the converting column stays read-only");
    assert.equal(code(await call("PATCH", `/boards/${b.id}/records`, { items: [{ id: String(r1._id), expectedVersion: r1.version, values: { kind: "c" } }] })), "COLUMN_CONVERTING");
    const busy = await call("DELETE", `/boards/${b.id}?expectedVersion=${(await call("GET", `/boards/${b.id}`)).body.board.version}`);
    assert.equal(code(busy), "BOARD_BUSY", "board-level operations stay refused while it runs");
    await stepUntil(id, (j) => j.counts.scanned >= 20);
    assert.equal((await rec(r0._id)).version, r0.version + 1, "converted (version + 1)");
    // Same record, same column, both from the pre-conversion copy: the first wins, the second is a genuine conflict.
    const first = await patch(r0._id, r0.version, { qty: "ana" });
    assert.equal(first.status, 200, first.text);
    assert.equal(first.body.record.version, r0.version + 2);
    assert.deepEqual(first.body.record.values.kind, ["a"], "the response carries the converted cell");
    assert.equal(code(await patch(r0._id, r0.version, { qty: "ben" }, c2)), "CONFLICT");
    assert.equal(code(await patch(r0._id, r0.version, { note: "ben" }, c2)), "CONFLICT", "different column after someone's edit: conflict, as before");
    // A re-sent request (its response lost): refused, applied once.
    const again = await patch(r0._id, r0.version, { qty: "ana" });
    assert.equal(code(again), "CONFLICT");
    assert.equal((await rec(r0._id)).version, r0.version + 2, "not applied twice");
    // Batch: same rules.
    const bat = await call("PATCH", `/boards/${b.id}/records`, { items: [{ id: String(r1._id), expectedVersion: r1.version, values: { qty: "b1" } }, { id: String(r2._id), expectedVersion: r2.version, values: { note: "b2" } }] });
    assert.equal(bat.status, 200, bat.text);
    assert.equal(code(await call("PATCH", `/boards/${b.id}/records`, { items: [{ id: String(r1._id), expectedVersion: r1.version, values: { qty: "again" } }] })), "CONFLICT");
    assert.equal((await finish(id)).state, "done");
    // After publication: a stale tab (copy from before the conversion) writing the CONVERTED column is refused, never applied.
    const stale = await patch(r2._id, r2.version, { kind: ["c"] });
    assert.equal(code(stale), "CONFLICT", "no silent overwrite of a converted value");
    assert.deepEqual((await rec(r2._id)).values.kind, [LETTERS[2]], "r2 keeps its converted value");
    // The same stale tab editing another column of an untouched-since-conversion record: saved, converted cell kept.
    const r5 = (await rows(b))[5];
    const before5 = (await db.collection("records").findOne({ _id: r5._id }));
    const ok5 = await patch(r5._id, before5.conversionRun.from, { note: "stale tab, other column" });
    assert.equal(ok5.status, 200, ok5.text);
    assert.deepEqual((await rec(r5._id)).values.kind, [LETTERS[5 % 3]]);
  });

  test("deletes from a pre-conversion copy are not conflicts; deleted records are not re-created", async () => {
    const b = await newBoard({ n: 30 });
    const all = await rows(b);
    const id = await start(b);
    await stepUntil(id, (j) => j.counts.scanned >= 20);
    assert.equal((await call("DELETE", `/records/${all[1]._id}?expectedVersion=${all[1].version}`)).status, 200);
    const many = await call("POST", `/boards/${b.id}/records/delete`, { records: [all[2], all[3], all[25]].map((r) => ({ id: String(r._id), expectedVersion: r.version })) });
    assert.equal(many.status, 200, many.text);
    assert.equal((await finish(id)).state, "done");
    assert.equal((await rows(b)).length, 26);
    for (const r of [all[1], all[2], all[3], all[25]]) assert.equal(await rec(r._id), null);
  });

  test("O10 deferred defaults: a record created during the job and edited before publication keeps the edit; its version from the edit still saves later", async () => {
    const b = await newBoard({ kind: { defaultValue: "a" }, n: 20 });
    const id = await start(b);
    await stepUntil(id, (j) => j.state === "applying");
    const made = await call("POST", `/boards/${b.id}/records`, { values: { serial: "Created during", qty: "1" } });
    assert.equal(made.status, 201, made.text);
    const r = made.body.record;
    const edited = await patch(r.id, r.version, { qty: "2" });
    assert.equal(edited.status, 200);
    assert.equal((await finish(id)).state, "done");
    const stored = await rec(r.id);
    assert.deepEqual(stored.values.kind, ["a"], "the default arrived at publication");
    assert.equal(stored.version, edited.body.record.version + 1);
    const later = await patch(r.id, edited.body.record.version, { qty: "3" });
    assert.equal(later.status, 200, later.text);
    assert.deepEqual(later.body.record.values, { serial: "Created during", qty: "3", note: "", kind: ["a"] });
  });

  test("cancel restores the originals and keeps every employee edit; edits based on versions before the restore still save", async () => {
    const b = await newBoard({ n: 40 });
    const all = await rows(b);
    const id = await start(b);
    await stepUntil(id, (j) => j.counts.scanned >= 30);
    const mine = new Map();
    for (const r of all.slice(0, 8)) { const res = await patch(r._id, r.version, { qty: `edit ${r.values.serial}` }); assert.equal(res.status, 200, res.text); mine.set(String(r._id), res.body.record.version); }
    assert.equal((await call("POST", `/boards/${b.id}/conversions/${id}/cancel`)).status < 300, true);
    assert.equal((await finish(id)).state, "cancelled");
    for (const r of all) {
      const now = await rec(r._id);
      assert.equal(now.values.kind, r.values.kind, "original restored");
      if (mine.has(String(r._id))) assert.equal(now.values.qty, `edit ${r.values.serial}`, "the edit survived the restore");
    }
    for (const r of all.slice(0, 8)) assert.equal((await patch(r._id, mine.get(String(r._id)), { note: "after cancel" })).status, 200, "no conflict caused by the restore");
    for (const r of all.slice(30, 34)) assert.equal((await patch(r._id, r.version, { note: "never converted" })).status, 200);
  });

  test("recovery after a crash and an instance restart keeps employee edits; versions exact", async () => {
    const b = await newBoard({ n: 60 });
    const all = await rows(b);
    const id = await start(b);
    await stepUntil(id, (j) => j.counts.scanned >= 20);
    let crashed = 0;
    svc.engine.faults = (point) => { if (point === "apply:afterCommit" && crashed === 0) { crashed += 1; throw new Crash(point); } };
    try { await stepUntil(id, () => crashed > 0, 50); } catch (e) { if (!(e instanceof Crash)) throw e; }
    const edits = new Map();
    for (const r of all.slice(0, 40)) { const res = await patch(r._id, r.version, { qty: `edit ${r.values.serial}` }); assert.equal(res.status, 200, `${res.status} ${code(res)}`); edits.set(String(r._id), 1); }
    svc.engine.faults = null;
    await db.collection(CC.jobs).updateOne({ _id: oid(id) }, { $set: { leaseUntil: new Date(Date.now() - 1000) } });
    svc.engine.instanceId = `restarted-${crypto.randomBytes(3).toString("hex")}`;
    assert.equal((await finish(id)).state, "done");
    for (const r of all) {
      const now = await rec(r._id);
      assert.deepEqual(now.values.kind, [r.values.kind]);
      assert.equal(now.values.qty, edits.has(String(r._id)) ? `edit ${r.values.serial}` : r.values.qty);
      assert.equal(now.version, r.version + 1 + (edits.get(String(r._id)) || 0));
    }
  });

  test("undo keeps an employee's edit of another column and skips a converted cell an employee changed; no conflict from the undo", async () => {
    const b = await newBoard({ n: 30 });
    const all = await rows(b);
    const id = await start(b);
    assert.equal((await finish(id)).state, "done");
    const [r0, r1] = all;
    const e0 = await patch(r0._id, r0.version, { qty: "kept through undo" }); // from the pre-conversion copy
    assert.equal(e0.status, 200);
    const fresh1 = await rec(r1._id);
    assert.equal((await patch(r1._id, fresh1.version, { kind: ["c"] })).status, 200, "an employee changes a converted cell");
    const boardVersion = (await call("GET", `/boards/${b.id}`)).body.board.version;
    const u = await call("POST", `/boards/${b.id}/conversions/${id}/undo`, { expectedVersion: boardVersion });
    assert.equal(u.status, 202, u.text);
    const undo = await finish(u.body.conversion.id);
    assert.equal(undo.state, "done");
    assert.ok(undo.counts.skipped >= 1);
    const n0 = await rec(r0._id), n1 = await rec(r1._id);
    assert.equal(n0.values.kind, r0.values.kind, "restored");
    assert.equal(n0.values.qty, "kept through undo", "the other column's edit survived undo");
    assert.equal(n1.values.kind, "c", "the employee's value is kept (in the old type), not replaced by the backup");
    assert.equal((await patch(r0._id, e0.body.record.version, { note: "after undo" })).status, 200, "no conflict caused by the undo");
  });

  test("live updates and the token API: another person sees the edit, the converted value and the new version", async () => {
    const b = await newBoard({ n: 20 });
    const issued = await call("POST", "/me/api-tokens", { name: "CE reader (synthetic)", workspaceId: ws.id, boardIds: [b.id], scopes: ["read"], expiresAt: new Date(Date.now() + 86400000).toISOString() });
    assert.equal(issued.status, 201, issued.text);
    secret = issued.body.secret;
    const cookie = [...c2.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    const stream = await openStream(`${app.url}/api/v1/events`, { headers: { Cookie: cookie } });
    try {
      const all = await rows(b);
      const id = await start(b);
      await stepUntil(id, (j) => j.counts.scanned >= 10);
      const saved = await patch(all[0]._id, all[0].version, { qty: "live" });
      assert.equal(saved.status, 200);
      const change = await stream.waitFor((m) => m.event === "change" && m.data.recordId === String(all[0]._id), 30000); // the poller may still be delivering the earlier tests' entries (500 per poll)
      assert.ok(change, "the other person is told which record changed");
      const seen = (await call("GET", `/records/${all[0]._id}`, undefined, c2)).body.record;
      assert.equal(seen.version, saved.body.record.version);
      assert.equal(seen.values.qty, "live");
      assert.deepEqual(seen.values.kind, ["a"]);
      const viaToken = (await ext(`/boards/${b.id}/records?limit=100`)).body.items.find((x) => x.id === String(all[0]._id));
      assert.equal(viaToken.version, seen.version, "the token API reads the same version");
      assert.equal(viaToken.values.qty, "live");
      assert.equal(viaToken.conversionRun, undefined, "internal bookkeeping is never served");
      assert.equal(seen.conversionRun, undefined);
      assert.equal((await finish(id)).state, "done");
      assert.ok(await stream.waitFor((m) => m.event === "change" && /^column\.type_changed$/.test(m.data.action), 30000), "publication is announced (browsers reload the board)");
    } finally { stream.close(); }
  });

  test("browser model (ResourceApiAdapter + BoardModel): edits during the job save without conflicts, converted cells merge into rows and undo; a stale tab gets a conflict, never overwrites", async () => {
    const b = await newBoard({ n: 30 });
    const fetchAs = (who) => (url, init = {}) => fetch(url, { ...init, headers: { ...(init.headers || {}), Cookie: [...who.cookies].map(([k, v]) => `${k}=${v}`).join("; "), Origin: app.entra.appOrigin, ...(init.method && init.method !== "GET" ? { "X-CSRF-Token": who.csrf } : {}) } });
    const tab = async (who) => {
      const browser = loadBrowser();
      const model = browser.newResourceModel({ baseUrl: `${app.url}/api/v1`, fetchImpl: fetchAs(who) });
      await model.init();
      model.openBoard(b.id, ws.id);
      for (let i = 0; i < 200 && model.boardLoadState(b.id).state !== "full"; i += 1) await pause(10);
      assert.equal(model.boardLoadState(b.id).state, "full");
      return Object.assign(model, { browser });
    };
    const settle = async (m) => { await m.whenSaved(); await m.storage.queue; };
    const rollbacks = (m) => m.browser.events.filter((e) => e.type === "jarc-rollback").map((e) => e.detail);
    const A = await tab(c), stale = await tab(c2);
    const all = await rows(b);
    const id = await start(b);
    await stepUntil(id, (j) => j.counts.scanned >= 20);
    const r0 = String(all[0]._id), r1 = String(all[1]._id);
    A.updateCell(r0, "qty", "from the browser"); await settle(A);
    assert.deepEqual(rollbacks(A), [], "saved, no conflict");
    assert.deepEqual(plain(A.rows.find((r) => r.id === r0).kind), ["a"], "the converted cell merged into the row");
    A.updateCell(r0, "qty", "second edit"); await settle(A);
    assert.deepEqual(rollbacks(A), [], "a second edit doesn't send the converted column back (no COLUMN_CONVERTING)");
    A.undo(); await settle(A);
    assert.deepEqual(rollbacks(A), [], "undo of the edit doesn't send the old value of the converting column");
    assert.equal((await rec(r0)).values.qty, "from the browser");
    assert.deepEqual((await rec(r0)).values.kind, ["a"]);
    assert.equal((await finish(id)).state, "done");
    // The stale tab never heard of the conversion (no live updates in this test): an edit of another column merges...
    stale.updateCell(r1, "note", "stale tab note"); await settle(stale);
    assert.deepEqual(rollbacks(stale), []);
    assert.equal((await rec(r1)).values.note, "stale tab note");
    assert.deepEqual((await rec(r1)).values.kind, ["b"], "the converted value is kept");
    // ...but its old copy of the converted column is never written over the converted value.
    const r2 = String(all[2]._id);
    stale.updateCell(r2, "kind", "a"); await settle(stale);
    const refused = rollbacks(stale);
    assert.equal(refused.length, 1);
    assert.equal(refused[0].code, "CONFLICT");
    assert.equal(refused[0].refreshed, true, "the latest server copy is loaded instead");
    assert.deepEqual((await rec(r2)).values.kind, ["c"], "the converted value is untouched");
  });
});
