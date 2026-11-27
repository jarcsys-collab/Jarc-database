// JARC_MEMBERS_ONLY_WORKSPACE_IDS (EM plan 53, Column plan 21 §1.2 "I1"): in a listed workspace shared access does not apply.
// The real app with Entra sign-in on the fake MongoDB, synthetic data only (no real IDs or names). Actors, under
// ACCESS_POLICY=development_shared:
//   nora  employee, no membership in the listed workspace            → must not be able to see or discover it
//   mia   real MEMBER of the listed workspace                         → sees it with MEMBER, nothing more
//   wade  real WORKSPACE_ADMIN of the listed workspace (API admin)    → manages it; issues tokens only when the rule allows
//   sys   JARC.Admin                                                  → sees everything (role_based semantics)
// Covered: config, workspace list, workspace/board/record/member/people routes, delete and move, mentions, search, Command
// Center, activity feed (incl. board.moved redaction), live updates (incl. events without a workspace), API tokens (options,
// create, rotate, use, intersection with current membership), discovery (same 404 as nothing), Access vs AuthzContext parity,
// the EM access index, and unset = today's behaviour.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient, entraEnv } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FakeMongoClient } = require("./support/fake-mongo");
const { openStream } = require("./support/sse-client");
const { loadConfig } = require("../src/config");
const { Access } = require("../src/auth/access");
const { CAP } = require("../src/auth/capabilities");
const { JarcAccessIndex } = require("../src/employees/jarc-access");

const KEY = crypto.randomBytes(32);
const LIVE = { pollMs: 50, overlapMs: 2000, timings: { session: 150, access: 150, heartbeat: 1000 } };
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }];
const SECRET_WORD = "ZZSYNTHMEMBERSONLY"; // a unique string stored only in the listed workspace
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
const cookieOf = (client) => [...client.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
const code = (res) => res.body?.error?.code;

describe("JARC_MEMBERS_ONLY_WORKSPACE_IDS configuration", () => {
  const A = "a".repeat(24), B = "0123456789abcdef01234567";
  test("unset or empty: nothing listed, issuance off (today's behaviour)", () => {
    for (const v of [undefined, ""]) assert.deepEqual(loadConfig(entraEnv({ JARC_MEMBERS_ONLY_WORKSPACE_IDS: v })).membersOnly, { workspaceIds: [], tokenIssuance: "off" });
  });
  test("24 lower-case hex ids, comma separated, spaces trimmed, at most 50", () => {
    assert.deepEqual(loadConfig(entraEnv({ JARC_MEMBERS_ONLY_WORKSPACE_IDS: `${A}, ${B}` })).membersOnly.workspaceIds, [A, B]);
    const fifty = Array.from({ length: 50 }, (_, i) => i.toString(16).padStart(24, "0")).join(",");
    assert.equal(loadConfig(entraEnv({ JARC_MEMBERS_ONLY_WORKSPACE_IDS: fifty })).membersOnly.workspaceIds.length, 50);
  });
  test("anything else stops start-up with a ConfigError that never echoes the value", () => {
    const bad = [A.toUpperCase(), `${A},`, `,${A}`, `${A},,${B}`, `${A};${B}`, `${A} ${B}`, `${A},${A}`, "a".repeat(23), "g".repeat(24), " ", Array.from({ length: 51 }, (_, i) => i.toString(16).padStart(24, "0")).join(",")];
    for (const value of bad) {
      assert.throws(() => loadConfig(entraEnv({ JARC_MEMBERS_ONLY_WORKSPACE_IDS: value })), (e) => e.name === "ConfigError" && !e.message.includes(value.trim() || "\u0000"), JSON.stringify(value));
    }
  });
  test("JARC_MEMBERS_ONLY_TOKEN_ISSUANCE: off | workspace_admins only", () => {
    assert.equal(loadConfig(entraEnv({ JARC_MEMBERS_ONLY_TOKEN_ISSUANCE: "workspace_admins" })).membersOnly.tokenIssuance, "workspace_admins");
    for (const value of ["on", "true", "Workspace_Admins", "members", " off"]) assert.throws(() => loadConfig(entraEnv({ JARC_MEMBERS_ONLY_TOKEN_ISSUANCE: value })), /JARC_MEMBERS_ONLY_TOKEN_ISSUANCE must be/);
  });
  test("Access refuses a malformed list or issuance mode (programming error)", () => {
    assert.throws(() => new Access({}, { membersOnly: [A.toUpperCase()] }), /membersOnly/);
    assert.throws(() => new Access({}, { membersOnly: "abc" }), /membersOnly/);
    assert.throws(() => new Access({}, { membersOnlyTokenIssuance: "on" }), /issuance/);
    const access = new Access({}, { membersOnly: [A] });
    assert.equal(access.membersOnlyWorkspace(A.toUpperCase()), true);
    assert.equal(access.membersOnlyWorkspace(B), false);
    assert.equal(Object.keys(access).includes("membersOnlyIds"), false, "the list is not enumerable");
  });
});

describe("Members-only workspace under shared access (session API)", () => {
  let issuer, fake, seed, app, people, listed, open, gBoard, gRecord, uBoard, uRecord, legacyToken;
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
  const start = (membersOnly) => startEntraApp({ issuer, fake, accessPolicy: "development_shared", live: LIVE, apiTokens: { key: KEY, issuePerHour: 1000, maxActive: 1000 }, app: membersOnly ? { membersOnly } : {} });

  before(async () => {
    issuer = await createTokenIssuer();
    fake = new FakeMongoClient();
    people = { nora: issuer.person("Nora Nonmember"), mia: issuer.person("Mia Member"), wade: issuer.person("Wade Wsadmin"), sys: issuer.person("Sys Admin", { admin: true }) };
    // 1) Seed with nothing listed (today's behaviour): two workspaces, a board and a record in each.
    seed = await start(null);
    for (const p of Object.values(people)) await browser(seed, p);
    listed = (await as(people.sys, "POST", "/api/v1/workspaces", { name: "ZZ-SYNTH-G4" }, seed)).body.workspace;
    open = (await as(people.sys, "POST", "/api/v1/workspaces", { name: "Open Example" }, seed)).body.workspace;
    gBoard = (await as(people.sys, "POST", `/api/v1/workspaces/${listed.id}/boards`, { name: "Synthetic G4 board", columns: COLUMNS }, seed)).body.board;
    uBoard = (await as(people.sys, "POST", `/api/v1/workspaces/${open.id}/boards`, { name: "Open board", columns: COLUMNS }, seed)).body.board;
    gRecord = (await as(people.sys, "POST", `/api/v1/boards/${gBoard.id}/records`, { values: { serial: `${SECRET_WORD} 1` } }, seed)).body.record;
    uRecord = (await as(people.sys, "POST", `/api/v1/boards/${uBoard.id}/records`, { values: { serial: "Open 1" } }, seed)).body.record;
    assert.equal((await as(people.sys, "POST", `/api/v1/workspaces/${listed.id}/members`, { userId: await userId(people.mia, seed), role: "MEMBER" }, seed)).status, 201);
    assert.equal((await as(people.sys, "POST", `/api/v1/workspaces/${listed.id}/members`, { userId: await userId(people.wade, seed), role: "WORKSPACE_ADMIN" }, seed)).status, 201);
    // Under shared access today, nora (no membership) can see and token the listed workspace's board.
    assert.ok((await as(people.nora, "GET", "/api/v1/workspaces", undefined, seed)).body.items.some((w) => w.id === listed.id), "today: visible to everyone");
    grantApiAdmin(seed, people.nora, people.mia, people.wade);
    const issued = await as(people.nora, "POST", "/api/v1/me/api-tokens", { name: "Old token", scopes: ["read"], expiresAt: inDays(30), boardIds: [gBoard.id, uBoard.id] }, seed);
    assert.equal(issued.status, 201, issued.body && JSON.stringify(issued.body));
    legacyToken = issued.body.secret;
    assert.equal((await external(legacyToken, `/boards/${gBoard.id}`, seed)).status, 200, "today: the token reads it");
    // 2) The same database, now with the workspace listed (issuance off: the G4 setting).
    app = await start({ workspaceIds: [listed.id], tokenIssuance: "off" });
    grantApiAdmin(app, people.nora, people.mia, people.wade);
  });
  after(async () => { await app?.close(); await seed?.close(); });

  test("workspace list: absent for a non-member, real role for members, everything for JARC.Admin", async () => {
    const ids = async (p) => (await as(p, "GET", "/api/v1/workspaces")).body.items.map((w) => [w.id, w.role]);
    assert.deepEqual((await ids(people.nora)).filter(([id]) => id === listed.id), []);
    assert.deepEqual((await ids(people.nora)).find(([id]) => id === open.id), [open.id, "WORKSPACE_ADMIN"], "unlisted workspaces keep shared access");
    assert.deepEqual((await ids(people.mia)).find(([id]) => id === listed.id), [listed.id, "MEMBER"]);
    assert.deepEqual((await ids(people.wade)).find(([id]) => id === listed.id), [listed.id, "WORKSPACE_ADMIN"]);
    assert.deepEqual((await ids(people.sys)).find(([id]) => id === listed.id), [listed.id, "SYSTEM_ADMIN"]);
  });

  test("every route answers a non-member exactly like a workspace that doesn't exist (404, same body)", async () => {
    const missingWs = new ObjectId().toHexString(), missingBoard = new ObjectId().toHexString(), missingRecord = new ObjectId().toHexString();
    const pairs = [
      [`/api/v1/workspaces/${listed.id}`, `/api/v1/workspaces/${missingWs}`],
      [`/api/v1/workspaces/${listed.id}/members`, `/api/v1/workspaces/${missingWs}/members`],
      [`/api/v1/workspaces/${listed.id}/people`, `/api/v1/workspaces/${missingWs}/people`],
      [`/api/v1/workspaces/${listed.id}/boards`, `/api/v1/workspaces/${missingWs}/boards`],
      [`/api/v1/boards/${gBoard.id}`, `/api/v1/boards/${missingBoard}`],
      [`/api/v1/boards/${gBoard.id}/records`, `/api/v1/boards/${missingBoard}/records`],
      [`/api/v1/records/${gRecord.id}`, `/api/v1/records/${missingRecord}`],
      [`/api/v1/records/${gRecord.id}/comments`, `/api/v1/records/${missingRecord}/comments`],
      [`/api/v1/records/${gRecord.id}/mentionable`, `/api/v1/records/${missingRecord}/mentionable`]
    ];
    for (const [real, none] of pairs) {
      const a = await as(people.nora, "GET", real), b = await as(people.nora, "GET", none);
      assert.equal(a.status, 404, real);
      assert.deepEqual([a.status, a.body.error.code, a.body.error.message], [b.status, b.body.error.code, b.body.error.message], real);
    }
    // Writes too: members (was 403 under shared access), records, comments, delete, move INTO the listed workspace.
    const noraId = await userId(people.nora, app);
    assert.equal((await as(people.nora, "POST", `/api/v1/workspaces/${listed.id}/members`, { userId: noraId, role: "WORKSPACE_ADMIN" })).status, 404);
    assert.equal((await as(people.nora, "POST", `/api/v1/boards/${gBoard.id}/records`, { values: { serial: "x" } })).status, 404);
    assert.equal((await as(people.nora, "POST", `/api/v1/records/${gRecord.id}/comments`, { body: "hi" })).status, 404);
    assert.equal((await as(people.nora, "DELETE", `/api/v1/workspaces/${listed.id}`)).status, 404);
    const mine = (await as(people.nora, "POST", "/api/v1/workspaces", { name: "Nora's" })).body.workspace;
    const nb = (await as(people.nora, "POST", `/api/v1/workspaces/${mine.id}/boards`, { name: "Nora board", columns: COLUMNS })).body.board;
    assert.equal((await as(people.nora, "POST", `/api/v1/boards/${nb.id}/move`, { workspaceId: listed.id, expectedVersion: nb.version })).status, 404, "moving a board into it");
  });

  test("members keep their real role; deleting a listed workspace needs JARC.Admin (role_based rule)", async () => {
    assert.equal((await as(people.mia, "GET", `/api/v1/boards/${gBoard.id}`)).status, 200);
    assert.equal((await as(people.mia, "GET", `/api/v1/workspaces/${listed.id}/members`)).status, 200);
    assert.equal((await as(people.mia, "POST", `/api/v1/workspaces/${listed.id}/members`, { userId: await userId(people.nora, app), role: "VIEWER" })).status, 403, "MEMBER can't manage members");
    assert.equal((await as(people.mia, "DELETE", `/api/v1/workspaces/${listed.id}`)).status, 403);
    assert.equal((await as(people.wade, "DELETE", `/api/v1/workspaces/${listed.id}`)).status, 403, "a real WORKSPACE_ADMIN can't delete a listed workspace");
    assert.equal((await as(people.sys, "GET", `/api/v1/boards/${gBoard.id}`)).status, 200);
  });

  test("people and mention lists: only the listed workspace's members; a non-member can't be mentioned", async () => {
    const names = async (p, ws) => (await as(p, "GET", `/api/v1/workspaces/${ws}/people`)).body.items.map((u) => u.displayName).sort();
    assert.deepEqual(await names(people.mia, listed.id), ["Mia Member", "Sys Admin", "Wade Wsadmin"], "the members (the creator is one)");
    assert.ok((await names(people.mia, open.id)).includes("Nora Nonmember"), "unlisted: everyone, as today");
    const mentionable = (await as(people.mia, "GET", `/api/v1/records/${gRecord.id}/mentionable`)).body.items.map((u) => u.displayName || u.name).sort();
    assert.ok(!mentionable.includes("Nora Nonmember"));
    const noraRef = `user:${await userId(people.nora, app)}`;
    const refused = await as(people.mia, "POST", `/api/v1/records/${gRecord.id}/comments`, { body: "ping", mentions: [noraRef] });
    assert.equal(refused.status, 400, "mentioning someone who can't open the board is refused (so nobody is notified)");
    const ok = await as(people.mia, "POST", `/api/v1/records/${uRecord.id}/comments`, { body: "ping", mentions: [noraRef] });
    assert.equal(ok.status, 201, "unlisted: unchanged");
  });

  test("search and Command Center: no record, board or workspace hit for a non-member; members find it", async () => {
    const recordHits = async (p) => (await as(p, "GET", `/api/v1/search?q=${SECRET_WORD}`)).body.items.length;
    assert.equal(await recordHits(people.nora), 0);
    assert.ok(await recordHits(people.mia) > 0);
    const global = async (p, q) => (await as(p, "GET", `/api/v1/search/global?q=${encodeURIComponent(q)}`)).body.groups.flatMap((g) => g.items);
    for (const q of [SECRET_WORD, "ZZ-SYNTH", "Synthetic G4"]) {
      assert.deepEqual((await global(people.nora, q)).filter((i) => i.workspace?.id === listed.id || i.id === listed.id), [], q);
    }
    assert.ok((await global(people.mia, "Synthetic G4")).some((i) => i.board?.id === gBoard.id));
    const noraBody = JSON.stringify((await as(people.nora, "GET", `/api/v1/search/global?q=${SECRET_WORD}`)).body);
    assert.ok(!noraBody.includes(listed.id) && !noraBody.includes(gBoard.id), "no ids in the response");
  });

  test("activity feed: nothing of the listed workspace for a non-member; a board moved out of it names no listed id", async () => {
    const feed = async (p) => (await as(p, "GET", "/api/v1/activity?limit=100")).body.items;
    assert.ok((await feed(people.nora)).every((a) => a.workspaceId !== listed.id));
    assert.ok((await feed(people.mia)).some((a) => a.workspaceId === listed.id));
    // sys moves a board from the listed workspace into an open one: the entry is listed under the open workspace.
    const temp = (await as(people.sys, "POST", `/api/v1/workspaces/${listed.id}/boards`, { name: "Leaving board", columns: COLUMNS })).body.board;
    assert.equal((await as(people.sys, "POST", `/api/v1/boards/${temp.id}/move`, { workspaceId: open.id, expectedVersion: temp.version })).status, 200);
    const moved = (await feed(people.nora)).find((a) => a.action === "board.moved" && a.boardId === temp.id);
    assert.ok(moved, "the move is visible in the destination");
    assert.deepEqual(moved.changes.find((c) => c.field === "workspaceId"), { field: "workspaceId", from: null, to: open.id });
    const forMember = (await feed(people.mia)).find((a) => a.action === "board.moved" && a.boardId === temp.id);
    assert.equal(forMember.changes.find((c) => c.field === "workspaceId").from, listed.id, "a member still sees where it came from");
    assert.ok(!JSON.stringify(await feed(people.nora)).includes(listed.id), "no listed id anywhere in the feed");
  });

  test("live updates: a non-member gets no event of the listed workspace, unattributed board events are withheld, global ones pass", async () => {
    const nora = await browser(app, people.nora), mia = await browser(app, people.mia);
    const sNora = await openStream(`${app.url}/api/v1/events`, { headers: { Cookie: cookieOf(nora) } });
    const sMia = await openStream(`${app.url}/api/v1/events`, { headers: { Cookie: cookieOf(mia) } });
    try {
      assert.ok(await sNora.waitFor((m) => m.event === "ready"));
      assert.ok(await sMia.waitFor((m) => m.event === "ready"));
      const rec = (await as(people.mia, "POST", `/api/v1/boards/${gBoard.id}/records`, { values: { serial: "live G" } })).body.record;
      const open1 = (await as(people.mia, "POST", `/api/v1/boards/${uBoard.id}/records`, { values: { serial: "live U" } })).body.record;
      // Hand-made activity documents without a workspace (old data): one naming a board, one naming nothing.
      const activities = app.db.collection("activities");
      const orphan = { _id: new ObjectId(), workspaceId: null, boardId: new ObjectId(gBoard.id), recordId: null, action: "legacy.board.activity", entityType: "board", entityId: new ObjectId(gBoard.id), changes: [], summary: "", createdAt: new Date(), loggedAt: new Date() };
      const global = { _id: new ObjectId(), workspaceId: null, boardId: null, recordId: null, action: "system.notice", entityType: "system", entityId: null, changes: [], summary: "", createdAt: new Date(), loggedAt: new Date() };
      await activities.insertOne(orphan); await activities.insertOne(global);
      assert.ok(await sMia.waitFor((m) => m.event === "change" && m.data.recordId === rec.id), "the member gets it");
      assert.ok(await sNora.waitFor((m) => m.event === "change" && m.data.recordId === open1.id), "unlisted events still flow");
      assert.ok(await sNora.waitFor((m) => m.event === "change" && m.data.id === global._id.toHexString()), "a genuinely global event is delivered");
      await new Promise((r) => setTimeout(r, 400));
      const seen = sNora.messages.filter((m) => m.event === "change");
      assert.ok(seen.every((m) => m.data.workspaceId !== listed.id && m.data.boardId !== gBoard.id), "nothing of the listed workspace");
      assert.ok(!seen.some((m) => m.data.id === orphan._id.toHexString()), "an unattributed board event is withheld");
      assert.ok(!JSON.stringify(sNora.messages).includes(listed.id));
    } finally { await sNora.close(); await sMia.close(); }
  });

  test("API tokens, issuance off (G4): listed workspace absent from options and refused for everyone, members included", async () => {
    for (const p of [people.nora, people.mia, people.wade]) {
      const options = (await as(p, "GET", "/api/v1/me/api-tokens/options")).body.workspaces.map((w) => w.id);
      assert.ok(!options.includes(listed.id), p.name);
      assert.ok(options.includes(open.id), `${p.name}: unlisted workspaces unchanged`);
    }
    const body = (extra) => ({ name: "Probe", scopes: ["read"], expiresAt: inDays(30), ...extra });
    assert.equal((await as(people.nora, "POST", "/api/v1/me/api-tokens", body({ workspaceId: listed.id, boardIds: [gBoard.id] }))).status, 404, "non-member: as if it didn't exist");
    const mia = await as(people.mia, "POST", "/api/v1/me/api-tokens", body({ workspaceId: listed.id, boardIds: [gBoard.id] }));
    assert.deepEqual([mia.status, code(mia)], [403, "MEMBERS_ONLY_TOKENS"]);
    const wade = await as(people.wade, "POST", "/api/v1/me/api-tokens", body({ workspaceId: listed.id, boardIds: [gBoard.id] }));
    assert.deepEqual([wade.status, code(wade)], [403, "MEMBERS_ONLY_TOKENS"], "issuance off: even its Workspace admin");
    for (const p of [people.nora, people.wade]) assert.equal((await as(p, "POST", "/api/v1/me/api-tokens", body({ boardIds: [gBoard.id, uBoard.id] }))).status, 400, `${p.name}: board scope refuses the whole request`);
    assert.equal((await as(people.nora, "POST", "/api/v1/me/api-tokens", body({ boardIds: [uBoard.id] }))).status, 201, "unlisted: unchanged");
  });

  test("an existing token reaches a listed workspace only through the owner's CURRENT real membership", async () => {
    // nora's token (issued under shared access before the listing) covers gBoard and uBoard: gBoard is now out of reach.
    assert.equal((await external(legacyToken, `/boards/${gBoard.id}`)).status, 404);
    assert.equal((await external(legacyToken, `/records/${gRecord.id}`)).status, 404);
    assert.equal((await external(legacyToken, `/boards/${uBoard.id}`)).status, 200);
    const ws = (await external(legacyToken, "/workspaces")).body.items.map((w) => w.id);
    assert.deepEqual(ws, [open.id], "the listed workspace isn't named");
    // The token list doesn't name the listed workspace or board for its owner either.
    const listed1 = JSON.stringify((await as(people.nora, "GET", "/api/v1/me/api-tokens")).body);
    assert.ok(!listed1.includes("ZZ-SYNTH-G4") && !listed1.includes("Synthetic G4 board"));
  });

  test("issuance workspace_admins: only the workspace's own Workspace admin; removing the membership stops the token at once", async () => {
    const strict = await start({ workspaceIds: [listed.id], tokenIssuance: "workspace_admins" });
    try {
      grantApiAdmin(strict, people.nora, people.mia, people.wade);
      const options = async (p) => (await as(p, "GET", "/api/v1/me/api-tokens/options", undefined, strict)).body.workspaces.map((w) => w.id);
      assert.ok((await options(people.wade)).includes(listed.id));
      assert.ok(!(await options(people.mia)).includes(listed.id), "MEMBER: never");
      assert.ok(!(await options(people.nora)).includes(listed.id));
      const body = { name: "G4 reader", scopes: ["read"], expiresAt: inDays(30), workspaceId: listed.id, boardIds: [gBoard.id] };
      assert.equal(code(await as(people.mia, "POST", "/api/v1/me/api-tokens", body, strict)), "MEMBERS_ONLY_TOKENS");
      assert.equal((await as(people.nora, "POST", "/api/v1/me/api-tokens", body, strict)).status, 404);
      const made = await as(people.wade, "POST", "/api/v1/me/api-tokens", body, strict);
      assert.equal(made.status, 201, JSON.stringify(made.body));
      assert.equal((await external(made.body.secret, `/boards/${gBoard.id}`, strict)).status, 200);
      assert.equal((await external(made.body.secret, `/boards/${uBoard.id}`, strict)).status, 404, "only its own boards");
      // Rotation follows the same rule (wade still Workspace admin → allowed).
      const rotated = await as(people.wade, "POST", `/api/v1/me/api-tokens/${made.body.token.id}/rotate`, { graceHours: 0 }, strict);
      assert.equal(rotated.status, 201, JSON.stringify(rotated.body));
      // Demoted to VIEWER: reading continues (a read-only token never exceeds the owner), rotating is refused.
      const members = (await as(people.sys, "GET", `/api/v1/workspaces/${listed.id}/members`, undefined, strict)).body.items;
      const wadeRow = members.find((m) => m.user?.displayName === "Wade Wsadmin" || m.displayName === "Wade Wsadmin");
      assert.ok(wadeRow, "wade's membership row");
      const demote = await as(people.sys, "PATCH", `/api/v1/workspaces/${listed.id}/members/${wadeRow.id}`, { role: "VIEWER", expectedVersion: wadeRow.version }, strict);
      assert.ok(demote.status < 300, JSON.stringify(demote.body));
      assert.equal((await external(rotated.body.secret, `/boards/${gBoard.id}`, strict)).status, 200);
      assert.equal(code(await as(people.wade, "POST", `/api/v1/me/api-tokens/${rotated.body.token.id}/rotate`, {}, strict)), "MEMBERS_ONLY_TOKENS");
      // Membership removed: the token stops on its very next request.
      const removed = await as(people.sys, "DELETE", `/api/v1/workspaces/${listed.id}/members/${wadeRow.id}`, undefined, strict);
      assert.ok(removed.status < 300, JSON.stringify(removed.body));
      const after = await external(rotated.body.secret, `/boards/${gBoard.id}`, strict);
      assert.deepEqual([after.status, after.body.error.code], [403, "TOKEN_ACCESS_REVOKED"]);
    } finally { await strict.close(); }
  });

  test("unset list = today's behaviour on the same data (regression guard)", async () => {
    const ids = (await as(people.nora, "GET", "/api/v1/workspaces", undefined, seed)).body.items.map((w) => w.id);
    assert.ok(ids.includes(listed.id));
    const m = await as(people.nora, "POST", `/api/v1/workspaces/${listed.id}/members`, { userId: await userId(people.nora, seed), role: "VIEWER" }, seed);
    assert.equal(m.status, 403, "shared access: non-member member management is 403, not 404, while unlisted");
  });
});

describe("Access and AuthzContext agree on a listed workspace (parity)", () => {
  const W1 = new ObjectId(), W2 = new ObjectId(), B1 = new ObjectId(), B2 = new ObjectId(), U = new ObjectId();
  const repos = (rows) => ({
    memberships: { findActive: async (ws, user) => rows.find((r) => String(r.workspaceId) === String(ws) && String(r.userId) === String(user)) || null, listForUser: async (user) => rows.filter((r) => String(r.userId) === String(user)) },
    workspaces: { list: async () => [{ _id: W1 }, { _id: W2 }], findById: async (id) => [{ _id: W1 }, { _id: W2 }].find((w) => String(w._id) === String(id)) || null },
    boards: { findById: async (id) => [{ _id: B1, workspaceId: W1 }, { _id: B2, workspaceId: W2 }].find((b) => String(b._id) === String(id)) || null, findManyByIds: async (ids) => [{ _id: B1, workspaceId: W1 }, { _id: B2, workspaceId: W2 }].filter((b) => ids.some((i) => String(i) === String(b._id))) }
  });
  for (const [label, rows] of [["non-member", []], ["MEMBER", [{ workspaceId: W1, userId: U, role: "MEMBER", status: "active" }]], ["VIEWER", [{ workspaceId: W1, userId: U, role: "VIEWER", status: "active" }]]]) {
    test(`${label}: roleIn, visibleRoles, board checks and token roles match`, async () => {
      const access = new Access(repos(rows), { policy: "development_shared", membersOnly: [W1.toHexString()] });
      const actor = { userId: U, isSystemAdmin: false };
      const ctx = access.context(actor);
      await ctx.visibility();
      for (const ws of [W1, W2]) assert.equal(ctx.workspaceRole(ws), await access.roleIn(actor, ws), String(ws));
      const roles = await access.visibleRoles(actor);
      assert.deepEqual([...ctx.visibleWorkspaceIds()].sort(), [...roles.keys()].sort());
      for (const b of [B1, B2]) {
        const viaAccess = await access.board(actor, b, "VIEWER").then(() => true, () => false);
        assert.equal(await ctx.canBoard(CAP.BOARD_VIEW, b), viaAccess, String(b));
      }
      const tctx = access.context(actor, { mode: "token", boardIds: [B1, B2], workspaceIds: [W1, W2] });
      await tctx.visibility();
      assert.equal(tctx.workspaceRole(W1), rows[0]?.role ?? null, "token: real membership only in the listed workspace");
      assert.equal(tctx.workspaceRole(W2), "VIEWER", "token: shared VIEWER elsewhere (unchanged)");
    });
  }
  test("SYSTEM_ADMIN sees listed workspaces; an empty list is exactly today's Access", async () => {
    const access = new Access(repos([]), { policy: "development_shared", membersOnly: [W1.toHexString()] });
    assert.equal(await access.roleIn({ userId: U, isSystemAdmin: true }, W1), "SYSTEM_ADMIN");
    assert.equal(await access.visibleRoles({ userId: U, isSystemAdmin: true }), null);
    const today = new Access(repos([]), { policy: "development_shared" });
    assert.equal(await today.visibleRoles({ userId: U }), null);
    assert.equal(await today.roleIn({ userId: U }, W1), "WORKSPACE_ADMIN");
    const roleBased = new Access(repos([]), { membersOnly: [W1.toHexString()] });
    assert.deepEqual([...(await roleBased.visibleRoles({ userId: U })).keys()], [], "role_based: the list changes nothing");
  });
});

describe("Employee Management access index reports the members-only exception", () => {
  test("a non-member is not shown as Workspace admin of a listed workspace", () => {
    const W1 = new ObjectId(), W2 = new ObjectId(), U = new ObjectId();
    const T = "00000000-0000-4000-8000-00000000a001";
    const stub = { find: () => ({ toArray: async () => [] }) };
    const access = new Access({}, { policy: "development_shared", membersOnly: [W1.toHexString()] });
    const index = new JarcAccessIndex({ repos: { users: stub, memberships: stub, workspaces: stub, boards: stub, sessions: stub }, access, tenantId: T });
    const oid = "00000000-0000-4000-8000-0000000000e1", M = new ObjectId();
    const build = (memberships) => index.build({ users: [{ _id: U, source: "entra", tenantId: T, entraObjectId: oid, status: "active", displayName: "Employee" }], memberships, workspaces: [{ _id: W1, name: "Listed" }, { _id: W2, name: "Open" }], boards: [], sessions: [], at: new Date() }).byOid.get(oid);
    const none = build([]);
    assert.deepEqual(none.workspaces.map((w) => [w.name, w.effectiveRole, w.source]), [["Open", "WORKSPACE_ADMIN", "shared"]], "listed workspace not shown for a non-member");
    const member = build([{ _id: M, workspaceId: W1, userId: U, role: "VIEWER", status: "active" }]);
    assert.deepEqual(member.workspaces.map((w) => [w.name, w.effectiveRole, w.sharedRole]).sort(), [["Listed", "VIEWER", null], ["Open", "WORKSPACE_ADMIN", "WORKSPACE_ADMIN"]], "a member: the membership role only");
  });
});

// Linked records (Connect / Mirror) are on the S0-B branch (R6), not on this base. These run after R6 is integrated: once
// AuthzContext honours the list (done here), relation-guard / related-service inherit it through ctx.can.
describe("Linked records across a members-only workspace (after R6 integration)", () => {
  for (const name of [
    "relation-guard: a Connect cell pointing into a listed workspace is `restricted` for a non-member (no ids, no count); a member gets the values",
    "Mirror columns follow the Connect restriction; activity changes naming listed records are redacted",
    "related-service lookups (names of linked records) leave out records of a listed workspace for a non-member",
    "external API restrictedFor: a token whose owner isn't a member sees the cell as restricted",
    "writes: linking a record of a listed workspace is refused for a non-member exactly as a record that doesn't exist"
  ]) test(name, { todo: "S0-B (R6) not on this branch" });
});
