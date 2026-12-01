// Members-only hardening (owner decisions A–D, EM plans 52 / 53 §9-§10, Column plan 21): the real app with Entra sign-in on the
// fake MongoDB, synthetic data only (no real IDs or names). Actors, under ACCESS_POLICY=development_shared:
//   nora  employee, API administrator, no membership in the listed workspaces
//   mia   real MEMBER of the listed workspace "MOH Restricted" (removed later)
//   wade  real WORKSPACE_ADMIN of both listed workspaces (API administrator)
//   sys   JARC.Admin and API administrator; created the workspaces (so their WORKSPACE_ADMIN member)
//   ada   JARC.Admin and API administrator, NOT a member of the listed workspaces
// Covered:
//   A  the validation workspace (listed + "ZZ-SYNTH-" name) is never token-issuable, even with workspace_admins; its marker can't
//      be renamed away while listed; unlisted workspaces (even "ZZ-SYNTH-" ones) unchanged; using an existing key isn't issuance
//   B  a non-member JARC administrator can't issue keys for a listed workspace (options, create, rotate, board scope)
//   C  restriction of FUTURE access after listing: more routes answer 404 like nothing; removed membership → open live stream
//      stops delivering, search / Command Center / recents drop it at once; a carried session on a restarted app is denied
//   D  the start-up self-check (fail closed), System Health enforcement marker, and the boundary build serving data / config written
//      by newer releases (unknown fields, collections and variables) with enforcement intact
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient, entraEnv } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FakeMongoClient } = require("./support/fake-mongo");
const { openStream } = require("./support/sse-client");
const { loadConfig } = require("../src/config");
const { Access, MEMBERS_ONLY_ENFORCEMENT } = require("../src/auth/access");
const { membersOnlySelfCheck, assertMembersOnlyEnforced } = require("../src/auth/members-only-check");

const KEY = crypto.randomBytes(32);
const LIVE = { pollMs: 50, overlapMs: 2000, timings: { session: 150, access: 150, heartbeat: 1000 } };
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }];
const WORD = "ZZHARDENINGWORD"; // a unique string stored only in the listed workspace
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
const cookieOf = (client) => [...client.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
const code = (res) => res.body?.error?.code;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe("Members-only hardening (session API)", () => {
  let issuer, fake, seed, app, strict, people, restricted, validation, open, synthOpen, rBoard, vBoard, oBoard, rRecord, vToken, wadeId, miaRow;
  const clients = new Map();
  const browser = async (target, person) => {
    const key = `${target.url}|${person.name}`;
    if (!clients.has(key)) { const c = new SessionClient(target.url, target.entra.appOrigin); assert.equal((await c.signIn(person)).status, 201); clients.set(key, c); }
    return clients.get(key);
  };
  const as = async (person, method, url, body, target = app) => (await browser(target, person)).request(method, url, body);
  const userId = async (person, target) => (await as(person, "GET", "/api/v1/me", undefined, target)).body.user.id;
  const external = async (token, url, target = app) => { const res = await fetch(`${target.url}/api/v1/external${url}`, { headers: { Authorization: `Bearer ${token}` } }); const text = await res.text(); return { status: res.status, body: text ? JSON.parse(text) : null }; };
  const grantApiAdmin = (target, ...persons) => { const s = target.dataLayer.services.apiTokens; s.adminObjectIds = Object.freeze([...new Set([...(s.adminObjectIds || []), ...persons.map((p) => p.oid.toLowerCase())])]); };
  const start = async (membersOnly) => { const a = await startEntraApp({ issuer, fake, accessPolicy: "development_shared", live: LIVE, apiTokens: { key: KEY, issuePerHour: 1000, maxActive: 1000 }, app: membersOnly ? { membersOnly } : {} }); grantApiAdmin(a, people.nora, people.mia, people.wade, people.sys, people.ada); return a; };
  const tokenBody = (extra) => ({ name: "Probe", scopes: ["read"], expiresAt: inDays(30), ...extra });

  before(async () => {
    issuer = await createTokenIssuer();
    fake = new FakeMongoClient();
    people = { nora: issuer.person("Nora Nonmember"), mia: issuer.person("Mia Member"), wade: issuer.person("Wade Wsadmin"), sys: issuer.person("Sys Admin", { admin: true }), ada: issuer.person("Ada Admin", { admin: true }) };
    seed = await start(null);
    for (const p of Object.values(people)) await browser(seed, p);
    const ws = async (name) => (await as(people.sys, "POST", "/api/v1/workspaces", { name }, seed)).body.workspace;
    restricted = await ws("MOH Restricted");
    validation = await ws("ZZ-SYNTH-G4 hardening");
    open = await ws("MOH Open");
    synthOpen = await ws("ZZ-SYNTH-unlisted");
    const board = async (w, name) => (await as(people.sys, "POST", `/api/v1/workspaces/${w.id}/boards`, { name, columns: COLUMNS }, seed)).body.board;
    rBoard = await board(restricted, "MOH restricted board");
    vBoard = await board(validation, "MOH validation board");
    oBoard = await board(open, "MOH open board");
    rRecord = (await as(people.sys, "POST", `/api/v1/boards/${rBoard.id}/records`, { values: { serial: `${WORD} 1` } }, seed)).body.record;
    const miaId = await userId(people.mia, seed);
    wadeId = await userId(people.wade, seed);
    assert.equal((await as(people.sys, "POST", `/api/v1/workspaces/${restricted.id}/members`, { userId: miaId, role: "MEMBER" }, seed)).status, 201);
    for (const w of [restricted, validation]) assert.equal((await as(people.sys, "POST", `/api/v1/workspaces/${w.id}/members`, { userId: wadeId, role: "WORKSPACE_ADMIN" }, seed)).status, 201);
    miaRow = (await as(people.sys, "GET", `/api/v1/workspaces/${restricted.id}/members`, undefined, seed)).body.items.find((m) => (m.user?.displayName || m.displayName) === "Mia Member");
    // Before listing (shared access): wade gets a token for the validation board (to test rotate / use after listing).
    const made = await as(people.wade, "POST", "/api/v1/me/api-tokens", tokenBody({ boardIds: [vBoard.id] }), seed);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    vToken = made.body;
    // The same database with both workspaces listed: issuance off (G4) and workspace_admins (decision A).
    app = await start({ workspaceIds: [restricted.id, validation.id], tokenIssuance: "off" });
    strict = await start({ workspaceIds: [restricted.id, validation.id], tokenIssuance: "workspace_admins" });
  });
  after(async () => { await strict?.close(); await app?.close(); await seed?.close(); });

  test("A: with workspace_admins the validation workspace stays closed to key issuance; other listed workspaces follow the rule", async () => {
    const options = (await as(people.wade, "GET", "/api/v1/me/api-tokens/options", undefined, strict)).body.workspaces.map((w) => w.id);
    assert.ok(options.includes(restricted.id), "a listed, non-validation workspace: its Workspace admin may issue");
    assert.ok(!options.includes(validation.id), "the validation workspace is never offered");
    const one = await as(people.wade, "POST", "/api/v1/me/api-tokens", tokenBody({ workspaceId: validation.id, boardIds: [vBoard.id] }), undefined);
    assert.deepEqual([one.status, code(one)], [403, "MEMBERS_ONLY_TOKENS"], "issuance off");
    const v = await as(people.wade, "POST", "/api/v1/me/api-tokens", tokenBody({ workspaceId: validation.id, boardIds: [vBoard.id] }), strict);
    assert.deepEqual([v.status, code(v)], [403, "MEMBERS_ONLY_TOKENS"], "workspace_admins: still refused for the validation workspace");
    assert.match(v.body.error.message, /validation workspace/);
    assert.equal((await as(people.wade, "POST", "/api/v1/me/api-tokens", tokenBody({ boardIds: [vBoard.id, oBoard.id] }), strict)).status, 400, "board scope: the whole request is refused");
    const r = await as(people.wade, "POST", "/api/v1/me/api-tokens", tokenBody({ workspaceId: restricted.id, boardIds: [rBoard.id] }), strict);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    // Rotating the token made before listing is issuance: refused. Using it is not issuance: it follows wade's CURRENT access.
    const rot = await as(people.wade, "POST", `/api/v1/me/api-tokens/${vToken.token.id}/rotate`, { graceHours: 0 }, strict);
    assert.deepEqual([rot.status, code(rot)], [403, "MEMBERS_ONLY_TOKENS"]);
    const listed = (await as(people.wade, "GET", "/api/v1/me/api-tokens", undefined, strict)).body.items.find((t) => t.id === vToken.token.id);
    assert.equal(listed.canRotate, false, "the token list doesn't offer Rotate");
    // MO1 owner decision (EM plan 53 §12): a key made before listing can't reach the VALIDATION workspace either (use refused);
    // for other listed workspaces use still follows the owner's current membership (members-only-validation-marker.test.js).
    const used = await external(vToken.secret, `/boards/${vBoard.id}`, strict);
    assert.deepEqual([used.status, code(used)], [403, "TOKEN_ACCESS_REVOKED"], "validation workspace: no key use, whenever issued");
  });

  test("A: unlisted workspaces are unchanged, ZZ-SYNTH- names included; validation marker can't be renamed away while listed", async () => {
    const synthBoard = (await as(people.nora, "POST", `/api/v1/workspaces/${synthOpen.id}/boards`, { name: "Unlisted synth", columns: COLUMNS }, strict)).body.board;
    assert.equal((await as(people.nora, "POST", "/api/v1/me/api-tokens", tokenBody({ boardIds: [synthBoard.id] }), strict)).status, 201, "unlisted ZZ-SYNTH-: today's rule");
    const current = (await as(people.wade, "GET", `/api/v1/workspaces/${validation.id}`, undefined, strict)).body.workspace;
    for (const p of [people.wade, people.sys]) {
      const res = await as(p, "PATCH", `/api/v1/workspaces/${validation.id}`, { name: "G4 renamed", expectedVersion: current.version }, strict);
      assert.deepEqual([res.status, code(res)], [409, "VALIDATION_WORKSPACE_NAME"], p.name);
    }
    const kept = await as(people.wade, "PATCH", `/api/v1/workspaces/${validation.id}`, { name: "zz-synth-G4 hardening 2", expectedVersion: current.version }, strict);
    assert.equal(kept.status, 200, "keeping the marker (any case) is fine");
    assert.equal((await as(people.wade, "POST", "/api/v1/me/api-tokens", tokenBody({ workspaceId: validation.id, boardIds: [vBoard.id] }), strict)).status, 403, "still a validation workspace");
    const u = (await as(people.nora, "GET", `/api/v1/workspaces/${synthOpen.id}`, undefined, strict)).body.workspace;
    assert.equal((await as(people.nora, "PATCH", `/api/v1/workspaces/${synthOpen.id}`, { name: "Renamed open", expectedVersion: u.version }, strict)).status, 200, "unlisted: rename unchanged");
  });

  test("B: a non-member JARC administrator can't issue keys for a listed workspace (options, create, board scope)", async () => {
    for (const target of [app, strict]) {
      const options = (await as(people.ada, "GET", "/api/v1/me/api-tokens/options", undefined, target)).body.workspaces.map((w) => w.id);
      assert.ok(!options.includes(restricted.id) && !options.includes(validation.id));
      assert.ok(options.includes(open.id), "unlisted: unchanged");
      const res = await as(people.ada, "POST", "/api/v1/me/api-tokens", tokenBody({ workspaceId: restricted.id, boardIds: [rBoard.id] }), target);
      assert.deepEqual([res.status, code(res)], [403, "FORBIDDEN"], "JARC.Admin sees it (404 would be wrong) but needs its own membership");
      assert.equal((await as(people.ada, "POST", "/api/v1/me/api-tokens", tokenBody({ boardIds: [rBoard.id] }), target)).status, 400);
      assert.equal((await as(people.ada, "GET", `/api/v1/boards/${rBoard.id}`, undefined, target)).status, 200, "a non-member JARC.Admin still sees the workspace");
    }
  });

  test("C: more routes answer a non-member like nothing at all (404, same body)", async () => {
    const mw = new ObjectId().toHexString(), mb = new ObjectId().toHexString(), mr = new ObjectId().toHexString();
    const pairs = [
      [`/api/v1/boards/${rBoard.id}/records/count`, `/api/v1/boards/${mb}/records/count`],
      [`/api/v1/boards/${rBoard.id}/activity`, `/api/v1/boards/${mb}/activity`],
      [`/api/v1/boards/${rBoard.id}/attachments`, `/api/v1/boards/${mb}/attachments`],
      [`/api/v1/boards/${rBoard.id}/related`, `/api/v1/boards/${mb}/related`],
      [`/api/v1/boards/${rBoard.id}/forms`, `/api/v1/boards/${mb}/forms`],
      [`/api/v1/records/${rRecord.id}/attachments`, `/api/v1/records/${mr}/attachments`],
      [`/api/v1/workspaces/${restricted.id}/imports`, `/api/v1/workspaces/${mw}/imports`]
    ];
    for (const [real, none] of pairs) {
      const a = await as(people.nora, "GET", real), b = await as(people.nora, "GET", none);
      assert.equal(a.status, b.status, real);
      assert.notEqual(a.status, 200, real);
      assert.deepEqual(a.body?.error?.code, b.body?.error?.code, real);
    }
    // Writes through every bulk path: none reaches the listed board.
    assert.equal((await as(people.nora, "POST", `/api/v1/boards/${rBoard.id}/records/batch`, { records: [{ values: { serial: "x" } }] })).status, 404);
    assert.equal((await as(people.nora, "PATCH", `/api/v1/boards/${rBoard.id}/records`, { items: [{ id: rRecord.id, values: { serial: "x" }, expectedVersion: rRecord.version }] })).status, 404);
    assert.equal((await as(people.nora, "POST", `/api/v1/boards/${rBoard.id}/records/delete`, { ids: [rRecord.id] })).status, 404);
    assert.equal((await as(people.nora, "POST", "/api/v1/me/recents", { ref: `board:${rBoard.id}` })).body.remembered, false, "a recent visit can't be planted");
  });

  test("C: removing a membership stops the open live stream, search, Command Center and recents at once", async () => {
    const mia = await browser(app, people.mia);
    assert.equal((await mia.request("POST", "/api/v1/me/recents", { ref: `board:${rBoard.id}` })).body.remembered, true);
    assert.ok((await mia.request("GET", "/api/v1/me/recents")).body.items.some((i) => i.id === rBoard.id));
    assert.ok((await mia.request("GET", `/api/v1/search?q=${WORD}`)).body.items.length > 0);
    const stream = await openStream(`${app.url}/api/v1/events`, { headers: { Cookie: cookieOf(mia) } });
    let afterRec = null;
    try {
      assert.ok(await stream.waitFor((m) => m.event === "ready"));
      const before = (await as(people.wade, "POST", `/api/v1/boards/${rBoard.id}/records`, { values: { serial: "before removal" } })).body.record;
      assert.ok(await stream.waitFor((m) => m.event === "change" && m.data.recordId === before.id), "member: delivered");
      const removed = await as(people.wade, "DELETE", `/api/v1/workspaces/${restricted.id}/members/${miaRow.id}`);
      assert.ok(removed.status < 300, JSON.stringify(removed.body));
      await sleep(400); // the member.removed event re-reads access; the periodic re-read is 150 ms here (15 s in production)
      afterRec = (await as(people.wade, "POST", `/api/v1/boards/${rBoard.id}/records`, { values: { serial: `${WORD} after removal` } })).body.record;
      const openRec = (await as(people.wade, "POST", `/api/v1/boards/${oBoard.id}/records`, { values: { serial: "open after removal" } })).body.record;
      assert.ok(await stream.waitFor((m) => m.event === "change" && m.data.recordId === openRec.id), "unlisted events still flow");
      await sleep(300);
      assert.ok(!stream.messages.some((m) => m.event === "change" && m.data.recordId === afterRec.id), "nothing after the removal");
    } finally { await stream.close(); }
    assert.equal((await mia.request("GET", `/api/v1/boards/${rBoard.id}`)).status, 404, "next request denied");
    assert.equal((await mia.request("GET", `/api/v1/search?q=${WORD}`)).body.items.length, 0, "recordSearch rows of the workspace are excluded");
    const global = (await mia.request("GET", `/api/v1/search/global?q=${encodeURIComponent("MOH restricted")}`)).body.groups.flatMap((g) => g.items);
    assert.ok(!global.some((i) => i.id === rBoard.id || i.board?.id === rBoard.id || i.workspace?.id === restricted.id));
    assert.ok(!(await mia.request("GET", "/api/v1/me/recents")).body.items.some((i) => i.id === rBoard.id), "recents drop it");
    assert.ok(!JSON.stringify((await mia.request("GET", "/api/v1/activity?limit=100")).body).includes(afterRec.id));
  });

  test("C/D: a restart (new process, same data) keeps the restriction for sessions and keys that already exist", async () => {
    const nora = await browser(app, people.nora);
    const again = await start({ workspaceIds: [restricted.id, validation.id], tokenIssuance: "off" });
    try {
      const carried = new SessionClient(again.url, again.entra.appOrigin); carried.cookies = new Map(nora.cookies); carried.csrf = nora.csrf;
      assert.equal((await carried.request("GET", `/api/v1/boards/${rBoard.id}`)).status, 404, "an existing tab's next request");
      assert.ok(!(await carried.request("GET", "/api/v1/workspaces")).body.items.some((w) => w.id === restricted.id));
      assert.equal((await again.app.locals.membersOnlyCheck()).ok, true, "the new process passed its self-check");
    } finally { await again.close(); }
  });

  test("D: System Health reports the enforcement generation, the self-check and counts (no ids)", async () => {
    const health = (await as(people.sys, "GET", "/api/v1/admin/system-health", undefined, strict)).body.access.membersOnly;
    assert.deepEqual({ ...health }, { listed: 2, notFound: 0, validation: 1, tokenIssuance: "workspace_admins", enforcement: MEMBERS_ONLY_ENFORCEMENT, selfCheck: "passed" });
    const none = (await as(people.sys, "GET", "/api/v1/admin/system-health", undefined, seed)).body.access;
    assert.equal(none.membersOnly, undefined, "unset: the block is exactly as before");
  });

  test("D: the boundary build serves data and configuration written by newer releases with enforcement intact", async () => {
    // Fields, collections, actions and variables this build doesn't know (S0-B links, G4 conversion, P4 board privacy, ...).
    const db = app.db, rb = new ObjectId(rBoard.id), rw = new ObjectId(restricted.id);
    await db.collection("boards").updateOne({ _id: rb }, { $set: { columnMeta: { serial: { writes: 3, lock: null } }, access: { visibility: "private" }, futureField: { a: 1 } } });
    await db.collection("records").insertOne({ _id: new ObjectId(), boardId: rb, workspaceId: rw, values: { serial: `${WORD} newer`, link: { type: "connect", ids: [new ObjectId().toHexString()] } }, relations: [{ boardId: new ObjectId(oBoard.id) }], version: 1, createdAt: new Date(), updatedAt: new Date(), position: 99 });
    await db.collection("workspaces").updateOne({ _id: rw }, { $set: { access: { membersOnly: true }, schemaVersion: 9 } });
    await db.collection("workspaceMembers").updateMany({ workspaceId: rw }, { $set: { grants: ["future"] } });
    await db.collection("columnConversionJobs").insertOne({ _id: new ObjectId(), boardId: rb, workspaceId: rw, active: false, state: "done" });
    await db.collection("activities").insertOne({ _id: new ObjectId(), workspaceId: rw, boardId: rb, recordId: null, action: "relation.linked", entityType: "record", entityId: null, changes: [], summary: `${WORD} linked`, createdAt: new Date(), loggedAt: new Date() });
    const env = entraEnv({ JARC_MEMBERS_ONLY_WORKSPACE_IDS: `${restricted.id},${validation.id}`, JARC_COLUMN_CONVERSION_BOARD_IDS: rBoard.id, JARC_FEATURE_COLUMN_CONVERSION: "true", JARC_FUTURE_SETTING: "x" });
    const config = loadConfig(env);
    assert.deepEqual([...config.membersOnly.workspaceIds], [restricted.id, validation.id], "unknown variables are ignored; the list still parses");
    const nora = await browser(app, people.nora);
    assert.equal((await nora.request("GET", `/api/v1/boards/${rBoard.id}`)).status, 404);
    assert.equal((await nora.request("GET", `/api/v1/search?q=${WORD}`)).body.items.length, 0);
    assert.ok(!JSON.stringify((await nora.request("GET", "/api/v1/activity?limit=100")).body).includes(restricted.id));
    assert.ok(!(await nora.request("GET", "/api/v1/workspaces")).body.items.some((w) => w.id === restricted.id));
    const wade = await browser(app, people.wade);
    assert.equal((await wade.request("GET", `/api/v1/boards/${rBoard.id}`)).status, 200, "members still work on the newer data");
  });
});

describe("Members-only self-check (fail closed at start-up)", () => {
  const A = "a".repeat(24);
  test("passes for this build under every policy; skipped when nothing is listed", async () => {
    for (const opts of [{ policy: "development_shared" }, { policy: "role_based" }, { betaOpenEditing: true }, { accountMode: "staged", policy: "development_shared" }, { accountMode: "enforced", policy: "development_shared" }]) {
      const r = await membersOnlySelfCheck(new Access({}, { ...opts, membersOnly: [A] }));
      assert.equal(r.ok, true, JSON.stringify({ opts, r }));
      assert.equal(r.enforcement, MEMBERS_ONLY_ENFORCEMENT);
    }
    assert.equal((await membersOnlySelfCheck(new Access({}, {}))).skipped, true);
  });
  test("a build that leaks a listed workspace fails with codes only (no ids) and start-up refuses", async () => {
    class Leaky extends Access { async roleIn(actor, ws, o) { return this.shared ? "WORKSPACE_ADMIN" : super.roleIn(actor, ws, o); } }
    const r = await membersOnlySelfCheck(new Leaky({}, { policy: "development_shared", membersOnly: [A] }));
    assert.equal(r.ok, false);
    assert.ok(r.failures.includes("ROLE_IN_OPEN") && r.failures.includes("BOARD_NOT_404"), JSON.stringify(r));
    assert.ok(!JSON.stringify(r).includes(A));
    class Partial extends Access { async visibleRoles() { return null; } }
    assert.ok((await membersOnlySelfCheck(new Partial({}, { policy: "development_shared", membersOnly: [A] }))).failures.includes("VISIBLE_ROLES_OPEN"));
    // Workspace metadata privacy (owner decision 2026-12-01): a build whose filter hides nothing, or hides from members, can't start.
    class NoPrivacy extends Access { async hiddenWorkspaceIds() { return new Set(); } }
    assert.ok((await membersOnlySelfCheck(new NoPrivacy({}, { policy: "development_shared", membersOnly: [A] }))).failures.includes("METADATA_OPEN"));
    class OverHidden extends Access { async hiddenWorkspaceIds(actor) { return new Set(this.membersOnlyIds.values()); } }
    assert.ok((await membersOnlySelfCheck(new OverHidden({}, { policy: "development_shared", membersOnly: [A] }))).failures.includes("METADATA_MEMBER_HIDDEN"));
    assert.equal((await membersOnlySelfCheck(new Access({}, { policy: "development_shared", membersOnly: [A] }))).ok, true);
    assert.equal((await membersOnlySelfCheck({})).ok, false, "a build without members-only support");
    const app = { locals: { membersOnlyCheck: () => membersOnlySelfCheck(new Leaky({}, { policy: "development_shared", membersOnly: [A] })) } };
    await assert.rejects(assertMembersOnlyEnforced(app, { membersOnly: { workspaceIds: [A] } }), (e) => e.name === "ConfigError" && /self-check failed/.test(e.message) && !e.message.includes(A));
    await assert.rejects(assertMembersOnlyEnforced({ locals: {} }, { membersOnly: { workspaceIds: [A] } }), /NO_RESOURCE_API/);
    assert.equal(await assertMembersOnlyEnforced({ locals: {} }, { membersOnly: { workspaceIds: [] } }), null, "unset: nothing to check");
    const lines = [];
    const good = { locals: { membersOnlyCheck: () => membersOnlySelfCheck(new Access({}, { policy: "development_shared", membersOnly: [A] })) } };
    assert.equal((await assertMembersOnlyEnforced(good, { membersOnly: { workspaceIds: [A] } }, { log: (l) => lines.push(l) })).ok, true);
    assert.match(lines[0], /^Members-only enforcement MO1: self-check passed/);
  });
  test("the configured list must reach Access (a list Access didn't receive fails)", async () => {
    const access = new Access({}, { policy: "development_shared", membersOnly: [A] });
    Object.defineProperty(access, "membersOnlyWorkspace", { value: () => false });
    assert.ok((await membersOnlySelfCheck(access)).failures.includes("CONFIGURED_ID_NOT_ENFORCED"));
  });
});
