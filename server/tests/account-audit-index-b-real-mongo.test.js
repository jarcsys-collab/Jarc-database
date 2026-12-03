// History index B (EM 63 §2) on a REAL MongoDB: the isolated local test instance (loopback 127.0.0.1:27027 only; node
// scripts/migration-test-db.js start), in a throwaway database (jarc_migration_test_t<12 hex>) emptied afterwards. Proves:
// (a) ensureDatabase creates target_ws_time and ref_ws_time with the exact key patterns and no other options; (b) a second run is a
// no-op; (c) the exact query listForTarget builds (captured from the repository itself) is planned on the B indexes, never a
// COLLSCAN, with and without excludeWorkspaceIds, and examines about one person's entries, not the collection; (d) listForTarget
// answers are identical with and without the B indexes; (e) a deployment that already has target_time/time gets the two B indexes
// added and the existing two untouched. Skipped when that instance isn't running. Never reads server/.env; synthetic data only.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto"), fs = require("fs"), net = require("net"), path = require("path");
const { MongoClient, ObjectId } = require("mongodb");
const { ensureDatabase, COLLECTIONS } = require("../src/db/bootstrap");
const { AccountAuditRepository } = require("../src/repositories/mongo/account-audit-repository");

const ENV_FILE = path.resolve(__dirname, "..", "..", ".env.migration-test");
function localUri() {
  if (process.env.JARC_MIGRATION_TEST_MONGODB_URI) return process.env.JARC_MIGRATION_TEST_MONGODB_URI;
  if (!fs.existsSync(ENV_FILE)) return null;
  const match = /^\s*JARC_MIGRATION_TEST_MONGODB_URI\s*=\s*(\S+)/m.exec(fs.readFileSync(ENV_FILE, "utf8"));
  return match ? match[1] : null;
}
const portOpen = () => new Promise((resolve) => { const s = net.connect({ host: "127.0.0.1", port: 27027 }); s.once("connect", () => { s.end(); resolve(true); }); s.once("error", () => resolve(false)); setTimeout(() => { s.destroy(); resolve(false); }, 1000); });

const B = { target_ws_time: { targetUserId: 1, workspaceId: 1, at: -1, _id: -1 }, ref_ws_time: { targetRef: 1, workspaceId: 1, at: -1, _id: -1 } };
const OLD = ["target_time", "time"];
const ALLOWED_INDEX_FIELDS = new Set(["v", "key", "name"]); // anything else (unique, sparse, partialFilterExpression, collation, expireAfterSeconds, hidden…) fails

// Every stage name and index name anywhere in an explain document (classic winningPlan, SBE queryPlan, $or inputStages).
function planNames(explain) {
  const stages = [], indexes = [];
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    if (typeof node.stage === "string") stages.push(node.stage);
    if (typeof node.indexName === "string") indexes.push(node.indexName);
    for (const [k, v] of Object.entries(node)) if (k !== "rejectedPlans") walk(v);
  };
  walk(explain.queryPlanner?.winningPlan);
  return { stages, indexes };
}

describe("History index B on the local test MongoDB", { concurrency: false }, async () => {
  const uri = localUri();
  if (!uri || !(await portOpen())) { test("local test instance not running: SKIPPED, nothing proven here", { skip: true }, () => {}); return; }
  assert.match(uri, /^mongodb:\/\/[^@]+@127\.0\.0\.1:27027\//, "never anything but this machine");
  const dbName = `jarc_migration_test_t${crypto.randomBytes(6).toString("hex")}`;
  let client, db, audit, repo, firstIndexes;
  // Synthetic data (deterministic): 3,000 entries over 150 registered people and 60 profile IDs (targetRef only, targetUserId null),
  // 6 workspaces (stored as ObjectIds), about 40% without a workspace, some sign-ins (left out by listForTarget), timestamps on a
  // 10-minute grid so (at, _id) ties are exercised.
  const people = Array.from({ length: 150 }, (_, i) => new ObjectId(`64${String(i).padStart(22, "0")}`));
  const refs = Array.from({ length: 60 }, (_, i) => `SYNTHref${String(i).padStart(14, "0")}`); // 22 chars, [A-Za-z0-9_-]
  const workspaces = Array.from({ length: 6 }, (_, i) => new ObjectId(`65${String(i).padStart(22, "0")}`));
  const ACTIONS = ["account.signed_in", "employee.membership.added", "employee.membership.role_changed", "employee.access.granted", "account.role_changed", "employee.access.rejected"];
  const FOCUS = { user: people[7], ref: refs[3] }; // the person viewed: a users document plus older entries under their profile ID
  const T0 = Date.UTC(2026, 0, 1);
  // The listForTarget calls exercised (the same shapes access-admin.js:709 makes: both ids, the excluded list as ObjectId + hex).
  const hide = (...ws) => ws.flatMap((w) => [w, w.toHexString()]);
  const CALLS = [
    { targetUserId: FOCUS.user, targetRef: FOCUS.ref, limit: 101 },
    { targetUserId: FOCUS.user, targetRef: FOCUS.ref, limit: 101, excludeWorkspaceIds: hide(workspaces[0], workspaces[2]) },
    { targetUserId: FOCUS.user, targetRef: FOCUS.ref, limit: 6 },
    { targetUserId: FOCUS.user, targetRef: FOCUS.ref, limit: 6, excludeWorkspaceIds: hide(workspaces[1]) },
    { targetUserId: people[20], limit: 51 },
    { targetUserId: people[20], limit: 51, excludeWorkspaceIds: hide(...workspaces.slice(0, 5)) },
    { targetRef: refs[40], limit: 51 },
    { targetRef: refs[40], limit: 51, excludeWorkspaceIds: hide(workspaces[3]) },
    { targetUserId: new ObjectId("66ffffffffffffffffffffff"), targetRef: "SYNTHnone0000000000000", limit: 101, excludeWorkspaceIds: hide(workspaces[4]) }
  ];

  // The exact { filter, options } listForTarget sends, captured from the repository (no copy of its query here).
  function shapeOf(args) {
    const r = new AccountAuditRepository(db);
    let captured = null;
    r.collection = { find: (filter, options) => { captured = { filter, options }; return { toArray: async () => [] }; } };
    r.listForTarget(args);
    assert.ok(captured, "listForTarget queried");
    return captured;
  }
  const explain = (args, verbosity) => { const { filter, options } = shapeOf(args); return audit.find(filter, options).explain(verbosity); };
  // Every page of a call, following the (at, _id) cursor the way access-admin does, so `before` is exercised too.
  async function allPages(args) {
    const pages = [];
    let cursor = null;
    for (let n = 0; n < 50; n += 1) {
      const rows = await repo.listForTarget({ ...args, before: cursor });
      pages.push(rows.map((d) => d._id.toHexString()));
      if (rows.length < args.limit) break;
      const last = rows.at(-1);
      cursor = { at: last.at, id: last._id };
    }
    return pages;
  }
  const answers = async () => { const out = []; for (const args of CALLS) out.push(JSON.stringify(await allPages(args))); return out; };
  const indexDocs = async () => (await audit.listIndexes().toArray()).sort((a, b) => a.name.localeCompare(b.name));

  before(async () => {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    db = client.db(dbName);
    await ensureDatabase(db);
    audit = db.collection(COLLECTIONS.accountAudit);
    repo = new AccountAuditRepository(db);
    firstIndexes = await indexDocs();
    let seed = 12345;
    const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const docs = [];
    for (let i = 0; i < 3000; i += 1) {
      const kind = rand(10);
      const who = i < 40 ? { targetUserId: FOCUS.user } : i < 55 ? { targetUserId: null, targetRef: FOCUS.ref }
        : kind < 7 ? { targetUserId: people[rand(people.length)] } : kind < 9 ? { targetUserId: null, targetRef: refs[rand(refs.length)] }
        : { targetUserId: people[rand(people.length)], targetRef: refs[rand(refs.length)] };
      const ws = rand(10) < 4 ? {} : { workspaceId: workspaces[rand(workspaces.length)] };
      docs.push({ _id: new ObjectId(), action: ACTIONS[rand(ACTIONS.length)], ...who, actorUserId: null, actorName: "Synthetic Admin", changes: [], ...ws, at: new Date(T0 + rand(400) * 600000) });
    }
    await audit.insertMany(docs, { ordered: false });
  });
  // The test user can't dropDatabase (readWriteAnyDatabase): this run's own throwaway database is emptied collection by collection
  // (an empty database disappears). Never another database.
  after(async () => {
    if (!client) return;
    if (db?.databaseName === dbName && /^jarc_migration_test_t[0-9a-f]{12}$/.test(dbName)) for (const c of await db.listCollections({}, { nameOnly: true }).toArray()) await db.collection(c.name).drop().catch(() => {});
    await client.close();
  });

  test("(a) ensureDatabase creates target_ws_time and ref_ws_time with the exact key patterns and no other options", () => {
    const byName = new Map(firstIndexes.map((i) => [i.name, i]));
    assert.deepEqual([...byName.keys()].sort(), ["_id_", "ref_ws_time", "target_time", "target_ws_time", "time"]);
    for (const [name, key] of Object.entries(B)) {
      const spec = byName.get(name);
      assert.equal(JSON.stringify(spec.key), JSON.stringify(key), `${name}: key pattern in this exact order`);
      for (const field of Object.keys(spec)) assert.ok(ALLOWED_INDEX_FIELDS.has(field), `${name}: unexpected index option ${field}`);
    }
    assert.equal(JSON.stringify(byName.get("target_time").key), JSON.stringify({ targetUserId: 1, at: -1 }));
    assert.equal(JSON.stringify(byName.get("time").key), JSON.stringify({ at: -1 }));
  });

  test("(b) a second ensureDatabase run is a no-op: no error, the same index list", async () => {
    const again = await ensureDatabase(db);
    assert.deepEqual(again.createdCollections, []);
    assert.deepEqual(await indexDocs(), firstIndexes);
  });

  test("(c) the listForTarget query is planned on the B indexes, never a COLLSCAN, and examines one person's entries", async (t) => {
    const total = await audit.countDocuments({});
    assert.equal(total, 3000);
    for (const args of CALLS) {
      const label = JSON.stringify({ user: Boolean(args.targetUserId), ref: Boolean(args.targetRef), limit: args.limit, excluded: args.excludeWorkspaceIds?.length || 0 });
      const { stages, indexes } = planNames(await explain(args, "queryPlanner"));
      t.diagnostic(`${label}: stages ${stages.join(",")}; indexes ${indexes.join(",")}`);
      assert.ok(!stages.includes("COLLSCAN"), `${label}: no COLLSCAN (${stages.join(",")})`);
      assert.ok(indexes.length > 0 && indexes.every((n) => n === "target_ws_time" || n === "ref_ws_time" || n === "target_time"), `${label}: index scans only (${indexes.join(",")})`);
      if (args.targetRef) assert.ok(indexes.includes("ref_ws_time"), `${label}: the targetRef branch uses ref_ws_time (${indexes.join(",")})`);
      if (args.targetRef && args.targetUserId) assert.equal(stages.filter((s) => s === "IXSCAN").length >= 2, true, `${label}: one IXSCAN per $or branch`);
      const stats = (await explain(args, "executionStats")).executionStats;
      const own = await audit.countDocuments({ $or: [...(args.targetUserId ? [{ targetUserId: args.targetUserId }] : []), ...(args.targetRef ? [{ targetRef: args.targetRef }] : [])] });
      t.diagnostic(`${label}: own entries ${own}, docs examined ${stats.totalDocsExamined}, keys ${stats.totalKeysExamined}, returned ${stats.nReturned}`);
      // An entry matching both $or branches may be fetched once per branch, hence at most 2 × own.
      assert.ok(stats.totalDocsExamined <= 2 * own, `${label}: examined ${stats.totalDocsExamined} ≤ 2 × this person's ${own} entries`);
      assert.ok(stats.totalDocsExamined < total / 10, `${label}: examined ${stats.totalDocsExamined}, not the collection (${total})`);
    }
  });

  test("(d) listForTarget answers are identical with and without the B indexes; (e) an existing target_time/time deployment gets B added, the old two untouched", async () => {
    const withB = await answers();
    assert.ok(JSON.parse(withB[0]).flat().length > 20, "the focus person has a real history");
    assert.ok(JSON.parse(withB[2]).length > 1, "the small-limit call pages (before cursor exercised)");
    assert.ok(JSON.parse(withB[1]).flat().length < JSON.parse(withB[0]).flat().length, "excludeWorkspaceIds hides something");
    for (const name of Object.keys(B)) await audit.dropIndex(name);
    const oldState = await indexDocs();
    assert.deepEqual(oldState.map((i) => i.name), ["_id_", "target_time", "time"], "an existing deployment before B");
    // Without B the targetRef branch has no index: the same query is a full collection scan (what G3 measured).
    assert.ok(planNames(await explain(CALLS[1], "queryPlanner")).stages.includes("COLLSCAN"), "without B: COLLSCAN");
    assert.deepEqual(await answers(), withB, "the indexes change speed, never answers");
    // (e) start-up on that deployment
    await ensureDatabase(db);
    const upgraded = await indexDocs();
    const byName = new Map(upgraded.map((i) => [i.name, i]));
    for (const old of OLD) assert.deepEqual(byName.get(old), oldState.find((i) => i.name === old), `${old} untouched`);
    for (const [name, key] of Object.entries(B)) {
      assert.equal(JSON.stringify(byName.get(name)?.key), JSON.stringify(key), `${name} added`);
      for (const field of Object.keys(byName.get(name))) assert.ok(ALLOWED_INDEX_FIELDS.has(field), `${name}: unexpected index option ${field}`);
    }
    assert.deepEqual(upgraded, firstIndexes, "the same index list as a fresh bootstrap");
    assert.deepEqual(await answers(), withB);
    assert.ok(!planNames(await explain(CALLS[1], "queryPlanner")).stages.includes("COLLSCAN"));
  });
});
