// MO1 + workspace metadata privacy: with EVERY new variable UNSET (no JARC_MEMBERS_ONLY_WORKSPACE_IDS, no JARC_ADMIN_POLICY), the
// administrative and workspace-metadata surfaces answer exactly as production 197f2d9 (PARITY_REF) does, on the SAME data.
//
// Cross-version (the S0-B parity method, tests/s0b-contract-parity.test.js): one fake MongoDB is served by PARITY_REF (its files
// read from git into node_modules/.cache, or JARC_PARITY_SOURCE, a checkout of that release) and by this code, each with its own
// modules (createApp, data layer, Employee Management, Entra verifier). Everyone signs in on both first; then every read is made
// on each release and the answers must be deep-equal after masking times (index refresh / session-touch times only). Offline,
// synthetic values only; a ZZ-SYNTH- workspace exists but nothing is listed (the marker alone changes nothing).
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { ObjectId } = require("mongodb");
const { FakeMongoClient } = require("./support/fake-mongo");
const { createTokenIssuer } = require("./support/entra-tokens");

const PARITY_REF = process.env.JARC_PARITY_REF || "197f2d9"; // production (R6 S0-B)
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const NEEDED = ["server/src", "server/package.json", "server/tests/helpers.js", "server/tests/support", "site"];

function paritySource() {
  if (process.env.JARC_PARITY_SOURCE) return path.resolve(process.env.JARC_PARITY_SOURCE);
  const dir = path.join(REPO_ROOT, "server", "node_modules", ".cache", `jarc-parity-${PARITY_REF.replace(/[^0-9A-Za-z_-]/g, "")}`);
  if (fs.existsSync(path.join(dir, ".complete"))) return dir;
  const git = (args, input) => execFileSync("git", args, { cwd: REPO_ROOT, input, maxBuffer: 256 * 1024 * 1024 });
  const listing = git(["ls-tree", "-r", PARITY_REF, "--", ...NEEDED]).toString("utf8").split("\n").filter(Boolean)
    .map((line) => { const [meta, file] = line.split("\t"); const [, type, sha] = meta.split(" "); return { type, sha, file }; })
    .filter((e) => e.type === "blob");
  const out = git(["cat-file", "--batch"], listing.map((e) => e.sha).join("\n") + "\n");
  let at = 0;
  for (const entry of listing) {
    const eol = out.indexOf(10, at);
    const size = Number(out.subarray(at, eol).toString("utf8").split(" ")[2]);
    const target = path.join(dir, ...entry.file.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, out.subarray(eol + 1, eol + 1 + size));
    at = eol + 1 + size + 1;
  }
  fs.writeFileSync(path.join(dir, ".complete"), PARITY_REF);
  return dir;
}

// Only times are masked (when an index was built, when a session was last touched): every ID, name, count and flag must match.
const mask = (v) => {
  if (Array.isArray(v)) return v.map(mask);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mask(x)]));
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) return "<time>";
  return v;
};

const BASE = "/api/v1/admin/employees";
const KEYS = ["emA", "emM", "emSys", "viewer", "tina", "zed"];
const SECRET = "ZZ-SYNTH-MOP Secret", OPEN = "MOP Open";
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }];

describe(`MO1 metadata privacy, variables unset: the same answers as ${PARITY_REF} (same database, both releases)`, () => {
  const fake = new FakeMongoClient();
  const silent = () => ({ lines: [], errors: [], error() {}, warn() {}, info() {} });
  let issuer, P, W = {}, secret, snaps = {};
  const apps = [];

  // One release, booted from its own modules (root: this checkout or the parity source).
  async function boot(root) {
    const r = (p) => require(path.join(root, "server", ...p.split("/")));
    const { MongoConnection } = r("src/db/connection"), { ensureDatabase } = r("src/db/bootstrap"), { createDataLayer } = r("src/data-layer");
    const { MemoryFileStore } = r("src/files/file-store"), { createEntraVerifier } = r("src/auth/entra-token"), { createEmployees, profileId } = r("src/employees");
    const { startApp, SessionClient } = r("tests/helpers"), { EmployeeFakeClient, syntheticPeople, COLLECTION, DB_NAME, TEST_ID_KEY } = r("tests/support/employee-fake");
    const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
    await connection.connect();
    await ensureDatabase(connection.db);
    const logger = silent();
    const dataLayer = createDataLayer({ connection, logger, fileStore: new MemoryFileStore(), environment: "test" });
    const docs = syntheticPeople(KEYS.length, { seed: "mop" });
    KEYS.forEach((k, i) => { docs[i].user_id = P[k].oid; docs[i].user_type = "Member"; docs[i].account_enabled = k !== "zed"; });
    const config = Object.defineProperty({ enabled: true, collection: COLLECTION, dbName: DB_NAME, tenantId: issuer.config.tenantId, viewerObjectIds: [P.viewer.oid], adminObjectIds: [P.emA.oid, P.emM.oid, P.emSys.oid], accessAdmin: true }, "uri", { value: "mongodb://directory.invalid", enumerable: false });
    const employees = createEmployees({ config, createClient: () => new EmployeeFakeClient({ docs }), idKey: TEST_ID_KEY, logger });
    const started = await startApp({ dataLayer, logger, employees, auth: { mode: "entra", entra: issuer.config, verify: createEntraVerifier({ ...issuer.config, keySet: issuer.keySet }) }, accessPolicy: "development_shared", betaOpenEditing: true, apiTokens: { key: Buffer.alloc(32, 9), adminObjectIds: [P.emA.oid, P.emSys.oid] }, employeeWriteLimiter: () => true });
    const sessions = new Map();
    const as = async (k, method, url, body) => {
      if (!sessions.has(k)) { const c = new SessionClient(started.url, issuer.config.appOrigin); assert.equal((await c.signIn(P[k])).status, 201, `sign-in ${k}`); sessions.set(k, c); }
      const res = await sessions.get(k).request(method, url, body);
      return { status: res.status, body: res.body };
    };
    const app = { ...started, db: connection.db, repos: dataLayer.repos, as, idOf: (k) => profileId(TEST_ID_KEY, P[k].oid), close: async () => { await started.close(); await employees.close(); } };
    apps.push(app);
    return app;
  }

  // Every metadata read, for each actor class (EM admin non-member, EM admin member, JARC admin, EM viewer).
  const reads = async (app) => {
    const out = {};
    const get = async (k, url) => { out[`${k} ${url}`] = await app.as(k, "GET", url); };
    for (const k of ["emA", "emM", "emSys"]) {
      await get(k, `${BASE}/status`);
      await get(k, `${BASE}/all/records?fields=displayName,jarcWorkspaces,jarcMemberships,jarcWorkspaceRole,jarcAccessSource,jarcDisabledWithAccess&limit=200`);
      await get(k, `${BASE}/all/values?field=jarcWorkspaces`);
      for (const t of ["tina", "zed"]) for (const p of ["", "/jarc-access", "/manage-access", "/access-history"]) await get(k, `${BASE}/all/records/${app.idOf(t)}${p}`);
      await get(k, "/api/v1/workspaces");
      await get(k, "/api/v1/activity");
      await get(k, `/api/v1/search?q=${encodeURIComponent("MOP")}`);
      await get(k, `/api/v1/workspaces/${W.secret}/members`);
    }
    for (const k of ["emA", "emSys"]) for (const u of ["/api/v1/me/api-tokens", "/api/v1/me/api-tokens/activity", "/api/v1/me/api-tokens/options"]) await get(k, u);
    await get("viewer", `${BASE}/status`);
    await get("viewer", `${BASE}/active/records?limit=200`);
    return mask(out);
  };
  // The token API, read after BOTH releases' session reads (a key's use changes its lastUsedAt / requestCount in the lists).
  const tokenReads = async (app) => {
    const out = {};
    for (const u of ["/me", "/workspaces", `/workspaces/${W.secret}/boards`]) {
      const res = await fetch(`${app.url}/api/v1/external${u}`, { headers: { Authorization: `Bearer ${secret}` } });
      out[`token ${u}`] = { status: res.status, body: await res.json() };
    }
    return mask(out);
  };

  before(async () => {
    const source = paritySource();
    issuer = await createTokenIssuer();
    P = Object.fromEntries(KEYS.map((k) => [k, issuer.person(`Synthetic ${k}`, k === "emSys" ? { admin: true } : {})]));
    const seed = await boot(REPO_ROOT);
    for (const k of KEYS) await seed.as(k, "GET", "/api/v1/me");
    const now = new Date();
    for (const [key, name, i] of [["secret", SECRET, 1], ["open", OPEN, 2]]) { W[key] = new ObjectId(); await seed.db.collection("workspaces").insertOne({ _id: W[key], name, archived: false, position: i, createdAt: now, updatedAt: now, version: 1 }); }
    const uid = async (k) => (await seed.db.collection("users").findOne({ entraObjectId: P[k].oid }))._id;
    await seed.repos.memberships.add({ workspaceId: W.open, userId: await uid("tina"), role: "MEMBER", now });
    await seed.repos.memberships.add({ workspaceId: W.secret, userId: await uid("emM"), role: "VIEWER", now });
    await seed.repos.memberships.add({ workspaceId: W.secret, userId: await uid("zed"), role: "MEMBER", now });
    const ref = (await seed.as("emSys", "GET", `${BASE}/all/records/${seed.idOf("tina")}/manage-access`)).body.workspaces.find((w) => w.name === SECRET).workspaceRef;
    assert.equal((await seed.as("emSys", "POST", `${BASE}/all/records/${seed.idOf("tina")}/memberships`, { workspaceRef: ref, role: "WORKSPACE_ADMIN" })).status, 201);
    const sb = (await seed.as("emSys", "POST", `/api/v1/workspaces/${W.secret}/boards`, { name: "MOP Secret Board", columns: COLUMNS })).body.board;
    const ob = (await seed.as("emSys", "POST", `/api/v1/workspaces/${W.open}/boards`, { name: "MOP Open Board", columns: COLUMNS })).body.board;
    const issued = await seed.as("emSys", "POST", "/api/v1/me/api-tokens", { name: "MOP parity key", boardIds: [sb.id, ob.id], scopes: ["read"], expiresAt: new Date(Date.now() + 86400000).toISOString() });
    assert.equal(issued.status, 201, JSON.stringify(issued.body));
    secret = issued.body.secret;
    await seed.close();
    // Both releases, everyone signed in on both BEFORE any read (sessions and sign-in times are then the same data for both).
    const oldApp = await boot(source), newApp = await boot(REPO_ROOT);
    for (const k of KEYS) { await oldApp.as(k, "GET", "/api/v1/me"); await newApp.as(k, "GET", "/api/v1/me"); }
    snaps.old = await reads(oldApp);
    snaps.new = await reads(newApp);
    Object.assign(snaps.old, await tokenReads(oldApp));
    Object.assign(snaps.new, await tokenReads(newApp));
  });
  after(async () => { for (const a of apps) await a.close().catch(() => {}); });

  test("every read answers 2xx/4xx as before and is deep-equal (times masked)", () => {
    assert.deepEqual(Object.keys(snaps.new), Object.keys(snaps.old));
    // External API write access (03-OFFBOARDING-DESIGN.md §9) changed key management on purpose: answers gained additive fields
    // (list: isKeyAdmin, canCreateKeys, each key's access; options: canCreateKeys, isKeyAdmin, writeAvailable, writeReason,
    // write; activity: an issuance entry's scopes and access), and a non-administrator now gets their OWN keys (200) instead of 403 API_ADMIN_REQUIRED. Those additive fields are
    // left out here, and a key-management answer that was a refusal before is compared only for what it now leaks (nothing of the
    // listed workspace: tests/api-write-auth-privacy.test.js). Every other answer must still be deep-equal.
    const ADDITIVE = new Set(["isKeyAdmin", "canCreateKeys", "access", "scopes", "writeAvailable", "writeReason", "write"]);
    const strip = (v) => (Array.isArray(v) ? v.map(strip) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([k]) => !ADDITIVE.has(k)).map(([k, x]) => [k, strip(x)])) : v);
    for (const key of Object.keys(snaps.old)) {
      if (/ \/api\/v1\/me\/api-tokens/.test(key)) {
        if (snaps.old[key].status === 403 && snaps.old[key].body?.error?.code === "API_ADMIN_REQUIRED") continue;
        assert.deepEqual(strip(snaps.new[key]), strip(snaps.old[key]), key);
      } else if (key === "token /me" && snaps.new[key].body?.token) {
        // /external/me gained one additive field, access ("read" for this read-only key); everything else, scopes included, as before.
        const { access, ...rest } = snaps.new[key].body.token;
        assert.equal(access, "read", key);
        assert.deepEqual({ ...snaps.new[key], body: { ...snaps.new[key].body, token: rest } }, snaps.old[key], key);
      } else assert.deepEqual(snaps.new[key], snaps.old[key], key);
    }
  });

  test("the comparison is meaningful: the ZZ-SYNTH- workspace is named to the non-member EM administrator on both", () => {
    for (const s of [snaps.old, snaps.new]) {
      const row = s[`emA ${BASE}/all/records?fields=displayName,jarcWorkspaces,jarcMemberships,jarcWorkspaceRole,jarcAccessSource,jarcDisabledWithAccess&limit=200`].body.items;
      assert.ok(JSON.stringify(row).includes(SECRET));
      assert.ok(JSON.stringify(s["emA /api/v1/me/api-tokens"].body).includes(SECRET));
      assert.equal(s["token /me"].status, 200);
    }
  });
});
