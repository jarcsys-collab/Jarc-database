// MO1 owner decisions on the ZZ-SYNTH- validation workspace (EM plan 53 §12): the name marker ALONE never isolates anything;
// a workspace is a validation workspace only when it is ALSO listed in JARC_MEMBERS_ONLY_WORKSPACE_IDS. Then: no API key
// issuance (any mode, any path), no API key USE (keys made before listing included), the marker can't be renamed away, boards
// can't be moved into or out of it, a production monday migration can't target it; all of it survives a restart.
// Normalization (auth/validation-marker.js) is broad on purpose (fails closed): case, leading Unicode white space (NBSP), full-width,
// zero-width / format characters, dash variants and Greek / Cyrillic look-alikes all still count as marked.
// Synthetic data only. Actors, under ACCESS_POLICY=development_shared:
//   wade  WORKSPACE_ADMIN of the validation workspace, API administrator
//   sys   JARC.Admin and API administrator (created everything)
//   nora  employee, API administrator, no membership
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { ObjectId } = require("mongodb");
const { startEntraApp, SessionClient } = require("./helpers");
const { createTokenIssuer } = require("./support/entra-tokens");
const { FakeMongoClient } = require("./support/fake-mongo");
const { Access } = require("../src/auth/access");
const { hasValidationMarker, normalizeMarkerName, VALIDATION_PREFIX } = require("../src/auth/validation-marker");
const { checkProductionApproval } = require("../src/migration/monday/production-target");

const cp = (...points) => String.fromCodePoint(...points);
const KEY = crypto.randomBytes(32);
const COLUMNS = [{ key: "serial", label: "Item", type: "text", required: true }];
const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
const code = (res) => res.body?.error?.code;

// Spellings that MUST count as marked (fail closed) and that must NOT (ordinary names stay ordinary).
const MARKED = {
  literal: "ZZ-SYNTH-G4",
  lower: "zz-synth-g4",
  mixed: "Zz-SyNtH-g4",
  "leading spaces": "   ZZ-SYNTH-G4",
  "leading tab/newline": "\t\nZZ-SYNTH-G4",
  "leading NBSP": `${cp(0xa0)}ZZ-SYNTH-G4`,
  "leading ideographic space": `${cp(0x3000)}ZZ-SYNTH-G4`,
  "leading BOM": `${cp(0xfeff)}ZZ-SYNTH-G4`,
  "full-width": `${cp(0xff3a, 0xff3a, 0xff0d, 0xff33, 0xff39, 0xff2e, 0xff34, 0xff28, 0xff0d)}G4`,
  "full-width lower": `${cp(0xff5a, 0xff5a)}-${cp(0xff53, 0xff59, 0xff4e, 0xff54, 0xff48)}-g4`,
  "zero-width inside": `Z${cp(0x200b)}Z-SY${cp(0x200d)}NTH-G4`,
  "soft hyphen inside": `ZZ-SYN${cp(0xad)}TH-G4`,
  "bidi mark first": `${cp(0x200f)}ZZ-SYNTH-G4`,
  "non-breaking hyphens": `ZZ${cp(0x2011)}SYNTH${cp(0x2011)}G4`,
  "en dash": `ZZ${cp(0x2013)}SYNTH${cp(0x2013)}G4`,
  "minus sign": `ZZ${cp(0x2212)}SYNTH${cp(0x2212)}G4`,
  "Greek zeta": `${cp(0x396, 0x396)}-SYNTH-G4`,
  "Cyrillic S/T/H": `ZZ-${cp(0x405)}YN${cp(0x422, 0x41d)}-G4`,
  "Greek Y/N/T/H": `ZZ-S${cp(0x3a5, 0x39d, 0x3a4, 0x397)}-G4`,
  "small capitals": `${cp(0x1d22, 0x1d22)}-${cp(0xa731, 0x28f, 0x274, 0x1d1b, 0x29c)}-G4`,
  "combining accent": `Z${cp(0x301)}Z-SYNTH-G4`,
  "mathematical bold": `${cp(0x1d419, 0x1d419)}-SYNTH-G4`,
  "space separators": "ZZ SYNTH G4",
  underscores: "ZZ_SYNTH_G4",
  "no separator before SYNTH": "ZZSYNTH-G4",
  "marker only": "ZZ-SYNTH",
  "marker with trailing dash only": "ZZ-SYNTH-",
};
const ORDINARY = ["MOH Restricted", "G4 ZZ-SYNTH-", "ZZ-SYNTHETIC data", "ZZ-SYNT-H", "Z-SYNTH-G4", "ZZZ-SYNTH-G4", "", "   ", "SYNTH-ZZ-", "XZ-SYNTH-G4"];

describe("Validation marker normalization (unit)", () => {
  test("every look-alike spelling counts as marked; ordinary names don't", () => {
    for (const [label, name] of Object.entries(MARKED)) assert.equal(hasValidationMarker(name), true, `${label}: ${JSON.stringify(name)} → ${JSON.stringify(normalizeMarkerName(name))}`);
    for (const name of ORDINARY) assert.equal(hasValidationMarker(name), false, JSON.stringify(name));
    for (const value of [null, undefined, 42, {}, ["ZZ-SYNTH-"]]) assert.equal(hasValidationMarker(value), false, "not a string: not a NAME match (Access fails closed separately)");
    assert.equal(hasValidationMarker(VALIDATION_PREFIX), true);
  });

  test("the marker alone isolates nothing: only a LISTED workspace is a validation workspace", () => {
    const listed = new ObjectId(), other = new ObjectId();
    for (const policy of ["role_based", "development_shared"]) {
      const access = new Access({}, { policy, membersOnly: [listed.toHexString()] });
      const none = new Access({}, { policy });
      for (const name of Object.values(MARKED)) {
        assert.equal(access.validationWorkspace({ _id: other, name }), false, `unlisted ${JSON.stringify(name)}`);
        assert.equal(none.validationWorkspace({ _id: listed, name }), false, "nothing listed");
        assert.equal(access.validationWorkspace({ _id: listed, name }), true, `listed ${JSON.stringify(name)}`);
        assert.equal(access.sharedIn(other), policy === "development_shared", "unlisted ZZ-SYNTH- names keep shared access");
      }
      assert.equal(access.validationWorkspace({ _id: listed }), true, "listed, name unreadable: fails closed");
      assert.equal(access.validationWorkspace({ _id: listed, name: "MOH Restricted" }), false, "listed, ordinary name: an ordinary members-only workspace");
      assert.equal(access.validationWorkspace(null), false);
    }
  });

  test("the marker module is ASCII-only and requires nothing (safe for CLIs and workers; look-alikes visible as code points)", () => {
    const source = fs.readFileSync(path.join(__dirname, "../src/auth/validation-marker.js"), "utf8");
    assert.equal(/[^\x00-\x7f]/.test(source), false);
    assert.equal(/require\(/.test(source), false);
  });

  test("a production monday migration can't target a listed validation workspace (env read loosely, fails closed)", () => {
    const id = new ObjectId();
    const problem = (p) => p.some((s) => /validation workspace/.test(s));
    const run = (workspace, membersOnlyRaw) => checkProductionApproval({ kind: "monday-migration-approval", version: 3, scope: "production", targetWorkspaceId: id.toHexString() }, { workspace, membersOnlyRaw, adminPolicy: null });
    assert.equal(problem(run({ _id: id, name: MARKED["full-width"] }, id.toHexString())), true);
    assert.equal(problem(run({ _id: id, name: "ZZ-SYNTH-G4" }, ` ${id.toHexString().toUpperCase()} ,`)), true, "upper case / spaces in the variable still count");
    assert.equal(problem(run({ _id: id }, id.toHexString())), true, "no readable name: refused");
    assert.equal(problem(run({ _id: id, name: "ZZ-SYNTH-G4" }, undefined)), false, "unlisted ZZ-SYNTH-: the marker alone changes nothing");
    assert.equal(problem(run({ _id: id, name: "MOH Restricted" }, id.toHexString())), false, "listed, ordinary name: not this rule");
  });

  test("tripwire: workspace documents are changed only by WorkspaceService (rename guard covers every update path)", () => {
    const root = path.join(__dirname, "..");
    const files = [];
    const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { if (e.name === "node_modules") continue; const p = path.join(dir, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith(".js")) files.push(p); } };
    walk(path.join(root, "src")); walk(path.join(root, "scripts"));
    const hits = [];
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      const rel = path.relative(root, file).split(path.sep).join("/");
      // Any write through the workspace repository, or straight to the workspaces collection.
      if (/workspaces\.(updateVersioned|updateOne|updateMany|replaceOne|findOneAndUpdate|bulkWrite|collection\.(update|replace|findOneAndUpdate|bulkWrite))\s*\(/.test(text)) hits.push(rel);
      if (/collection\((COLLECTIONS\.workspaces|["']workspaces["'])\)\s*\.\s*(update|replace|findOneAndUpdate|bulkWrite)/.test(text)) hits.push(rel);
    }
    assert.deepEqual([...new Set(hits)].sort(), ["src/services/workspace-service.js"], "a new workspace write path needs the validation-name guard (EM plan 53 §12)");
  });
});

describe("Validation workspace on the real app (session + external API)", () => {
  let issuer, fake, seed, app, again, people, validation, open, synthOpen, vBoard, oBoard, sBoard, preOne, preMulti;
  const clients = new Map();
  const browser = async (target, person) => {
    const key = `${target.url}|${person.name}`;
    if (!clients.has(key)) { const c = new SessionClient(target.url, target.entra.appOrigin); assert.equal((await c.signIn(person)).status, 201); clients.set(key, c); }
    return clients.get(key);
  };
  const as = async (person, method, url, body, target = app) => (await browser(target, person)).request(method, url, body);
  const userId = async (person, target) => (await as(person, "GET", "/api/v1/me", undefined, target)).body.user.id;
  const external = async (token, url, target = app) => { const res = await fetch(`${target.url}/api/v1/external${url}`, { headers: { Authorization: `Bearer ${token}` } }); const text = await res.text(); return { status: res.status, body: text ? JSON.parse(text) : null }; };
  const grantApiAdmin = (target) => { const s = target.dataLayer.services.apiTokens; s.adminObjectIds = Object.freeze(Object.values(people).map((p) => p.oid.toLowerCase())); };
  const start = async (membersOnly) => { const a = await startEntraApp({ issuer, fake, accessPolicy: "development_shared", apiTokens: { key: KEY, issuePerHour: 1000, maxActive: 1000 }, app: membersOnly ? { membersOnly } : {} }); grantApiAdmin(a); return a; };
  const tokenBody = (extra) => ({ name: "Probe", scopes: ["read"], expiresAt: inDays(30), ...extra });
  const version = async (w, target = app, person = people.sys) => (await as(person, "GET", `/api/v1/workspaces/${w.id}`, undefined, target)).body.workspace.version;
  const boardVersion = async (b, target = app) => (await as(people.sys, "GET", `/api/v1/boards/${b.id}`, undefined, target)).body.board.version;

  before(async () => {
    issuer = await createTokenIssuer();
    fake = new FakeMongoClient();
    people = { wade: issuer.person("Wade Wsadmin"), sys: issuer.person("Sys Admin", { admin: true }), nora: issuer.person("Nora Nonmember") };
    seed = await start(null);
    for (const p of Object.values(people)) await browser(seed, p);
    const ws = async (name) => (await as(people.sys, "POST", "/api/v1/workspaces", { name }, seed)).body.workspace;
    // The validation workspace is named with a look-alike spelling (full-width) on purpose: listing + this name = validation.
    validation = await ws(MARKED["full-width"]);
    open = await ws("MOV Open");
    synthOpen = await ws("ZZ-SYNTH-unlisted copy");
    const board = async (w, name) => (await as(people.sys, "POST", `/api/v1/workspaces/${w.id}/boards`, { name, columns: COLUMNS }, seed)).body.board;
    vBoard = await board(validation, "MOV validation board");
    oBoard = await board(open, "MOV open board");
    sBoard = await board(synthOpen, "MOV unlisted synth board");
    await as(people.sys, "POST", `/api/v1/boards/${vBoard.id}/records`, { values: { serial: "synthetic 1" } }, seed);
    const wadeId = await userId(people.wade, seed);
    assert.equal((await as(people.sys, "POST", `/api/v1/workspaces/${validation.id}/members`, { userId: wadeId, role: "WORKSPACE_ADMIN" }, seed)).status, 201);
    // Before listing (shared access): keys that reach the future validation workspace, alone and together with an open one.
    preOne = (await as(people.wade, "POST", "/api/v1/me/api-tokens", tokenBody({ boardIds: [vBoard.id] }), seed)).body;
    preMulti = (await as(people.wade, "POST", "/api/v1/me/api-tokens", tokenBody({ boardIds: [vBoard.id, oBoard.id] }), seed)).body;
    assert.ok(preOne.secret && preMulti.secret);
    assert.equal((await external(preOne.secret, `/boards/${vBoard.id}`, seed)).status, 200, "before listing: works (today)");
    app = await start({ workspaceIds: [validation.id], tokenIssuance: "workspace_admins" });
  });
  after(async () => { await again?.close(); await app?.close(); await seed?.close(); });

  test("prefix alone (nothing listed / unlisted workspace): no isolation, keys and renames as today", async () => {
    assert.equal((await as(people.nora, "GET", `/api/v1/boards/${sBoard.id}`, undefined, app)).status, 200, "unlisted ZZ-SYNTH-: shared access");
    const made = await as(people.nora, "POST", "/api/v1/me/api-tokens", tokenBody({ boardIds: [sBoard.id] }), app);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal((await external(made.body.secret, `/boards/${sBoard.id}`, app)).status, 200);
    assert.equal((await as(people.nora, "PATCH", `/api/v1/workspaces/${synthOpen.id}`, { name: "ZZ-SYNTH-unlisted renamed", expectedVersion: await version(synthOpen, app, people.nora) }, app)).status, 200);
  });

  test("issuance refused on every path: options, one workspace, board scope (multi-workspace wizard), rotate", async () => {
    const options = (await as(people.wade, "GET", "/api/v1/me/api-tokens/options", undefined, app)).body.workspaces.map((w) => w.id);
    assert.ok(!options.includes(validation.id));
    const one = await as(people.wade, "POST", "/api/v1/me/api-tokens", tokenBody({ workspaceId: validation.id, boardIds: [vBoard.id] }), app);
    assert.deepEqual([one.status, code(one)], [403, "MEMBERS_ONLY_TOKENS"]);
    for (const boardIds of [[vBoard.id], [vBoard.id, oBoard.id], [oBoard.id, vBoard.id]]) {
      const res = await as(people.wade, "POST", "/api/v1/me/api-tokens", tokenBody({ boardIds }), app);
      assert.equal(res.status, 400, `board scope ${boardIds.length}: whole request refused`);
    }
    for (const t of [preOne, preMulti]) {
      const rot = await as(people.wade, "POST", `/api/v1/me/api-tokens/${t.token.id}/rotate`, { graceHours: 0 }, app);
      assert.deepEqual([rot.status, code(rot)], [403, "MEMBERS_ONLY_TOKENS"], "rotation is issuance");
    }
    // A JARC administrator (not a member) gets nothing either.
    const sysTry = await as(people.sys, "POST", "/api/v1/me/api-tokens", tokenBody({ workspaceId: validation.id, boardIds: [vBoard.id] }), app);
    assert.equal(sysTry.status, 403);
  });

  test("keys issued BEFORE listing can't reach it: single-workspace key refused, multi-workspace key keeps only the open one", async () => {
    const one = await external(preOne.secret, `/boards/${vBoard.id}`, app);
    assert.deepEqual([one.status, code(one)], [403, "TOKEN_ACCESS_REVOKED"]);
    const ws = await external(preMulti.secret, "/workspaces", app);
    assert.equal(ws.status, 200);
    assert.deepEqual(ws.body.items.map((w) => w.id), [open.id], "the validation workspace is left out");
    assert.equal((await external(preMulti.secret, `/boards/${vBoard.id}`, app)).status, 404);
    assert.equal((await external(preMulti.secret, `/boards/${vBoard.id}/records`, app)).status, 404);
    assert.equal((await external(preMulti.secret, `/boards/${oBoard.id}`, app)).status, 200, "the open workspace keeps working");
  });

  test("rename guard: unmarked or look-alike-breaking names refused for everyone; marked variants kept", async () => {
    for (const name of ["G4 renamed", "ZZ-SYNTHETIC", "Z-SYNTH-G4", "XZ-SYNTH-G4", "G4 ZZ-SYNTH-"]) {
      for (const p of [people.wade, people.sys]) {
        const res = await as(p, "PATCH", `/api/v1/workspaces/${validation.id}`, { name, expectedVersion: await version(validation) }, app);
        assert.deepEqual([res.status, code(res)], [409, "VALIDATION_WORKSPACE_NAME"], `${p.name}: ${name}`);
      }
    }
    for (const name of [MARKED["leading NBSP"], MARKED["Greek zeta"], "zz-synth-G4 kept"]) {
      const res = await as(people.wade, "PATCH", `/api/v1/workspaces/${validation.id}`, { name, expectedVersion: await version(validation) }, app);
      if (res.status === 400) continue; // the name validator may refuse the spelling itself: also fine (not renamed)
      assert.equal(res.status, 200, JSON.stringify(res.body));
    }
    const other = await as(people.wade, "PATCH", `/api/v1/workspaces/${validation.id}`, { description: "still synthetic", expectedVersion: await version(validation) }, app);
    assert.equal(other.status, 200, "other fields: normal rules");
    assert.equal((await as(people.wade, "POST", "/api/v1/me/api-tokens", tokenBody({ workspaceId: validation.id, boardIds: [vBoard.id] }), app)).status, 403, "still a validation workspace");
  });

  test("board moves into or out of it are refused for everyone; other moves unchanged", async () => {
    for (const p of [people.wade, people.sys]) {
      const out = await as(p, "POST", `/api/v1/boards/${vBoard.id}/move`, { workspaceId: open.id, expectedVersion: await boardVersion(vBoard) }, app);
      assert.deepEqual([out.status, code(out)], [409, "VALIDATION_WORKSPACE_MOVE"], `${p.name}: out`);
      const into = await as(p, "POST", `/api/v1/boards/${oBoard.id}/move`, { workspaceId: validation.id, expectedVersion: await boardVersion(oBoard) }, app);
      assert.deepEqual([into.status, code(into)], [409, "VALIDATION_WORKSPACE_MOVE"], `${p.name}: into`);
    }
    const fine = await as(people.sys, "POST", `/api/v1/boards/${sBoard.id}/move`, { workspaceId: open.id, expectedVersion: await boardVersion(sBoard) }, app);
    assert.equal(fine.status, 200, JSON.stringify(fine.body));
    const back = await as(people.sys, "POST", `/api/v1/boards/${sBoard.id}/move`, { workspaceId: synthOpen.id, expectedVersion: await boardVersion(sBoard) }, app);
    assert.equal(back.status, 200);
  });

  test("restart (new process, same data): every restriction holds; un-listing (config change) restores today's rules", async () => {
    again = await start({ workspaceIds: [validation.id], tokenIssuance: "workspace_admins" });
    assert.equal((await external(preOne.secret, `/boards/${vBoard.id}`, again)).status, 403);
    assert.equal((await as(people.wade, "POST", "/api/v1/me/api-tokens", tokenBody({ workspaceId: validation.id, boardIds: [vBoard.id] }), again)).status, 403);
    assert.equal((await as(people.wade, "PATCH", `/api/v1/workspaces/${validation.id}`, { name: "G4 renamed", expectedVersion: await version(validation, again) }, again)).status, 409);
    assert.equal((await as(people.nora, "GET", `/api/v1/boards/${vBoard.id}`, undefined, again)).status, 404, "non-member: nothing");
    // The seed app has no list: the same data behaves as today (the name alone never isolates).
    assert.equal((await external(preOne.secret, `/boards/${vBoard.id}`, seed)).status, 200);
    assert.equal((await as(people.nora, "GET", `/api/v1/boards/${vBoard.id}`, undefined, seed)).status, 200);
  });
});
