// Owner decision 2026-12-01 (doc 25 §20.8, doc 17 §1.2 row 12): "Linked board was deleted" only for a reader AUTHORIZED for the
// deleted board's former context; everyone else gets the generic "Linked board unavailable" — the SAME answer as for a board that
// exists but they can't open: same keys, same shape and size, same refusal code and message, same reads.
// Real Access + AuthzContext (role_based / development_shared / SYSTEM_ADMIN / token) over in-memory repositories; no database.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { ObjectId } = require("mongodb");
const { Access } = require("../src/auth/access");
const { RelatedService } = require("../src/services/related-service");
const RG = require("../src/services/relation-guard");

const hex = (id) => id.toHexString();
const eq = (a, b) => String(a) === String(b);
const USER = new ObjectId();
const W_TARGET = new ObjectId(), W_HOST = new ObjectId();

function world() {
  const targetId = new ObjectId();
  const target = { _id: targetId, workspaceId: W_TARGET, name: "Clients", columns: [{ key: "serial", type: "text", label: "Item" }], groups: [] };
  const host = { _id: new ObjectId(), workspaceId: W_HOST, name: "Orders", columns: [
    { key: "serial", type: "text", label: "Item" },
    { key: "client", type: "connect", label: "Client", multiple: true, link: { boardId: hex(targetId) } },
    { key: "clientCount", type: "mirror", label: "Clients", mirror: { via: "client", column: "serial", show: "count" } }
  ], groups: [] };
  const linked = new ObjectId();
  const h = { _id: new ObjectId(), boardId: host._id, workspaceId: W_HOST, values: { serial: "Order 1", client: [hex(linked)] }, archived: false, version: 1 };
  return { target, host, h, linked };
}

// deleted: the target board is gone (with a "board.deleted" tombstone naming W_TARGET unless tombstone: false).
function repos(w, { deleted, roles = { [hex(W_HOST)]: "MEMBER" }, tombstone = true, failTombstone = false, tombstones = null } = {}) {
  const calls = { boards: 0, tombstones: 0, records: 0 };
  const boards = deleted ? [w.host] : [w.host, w.target];
  return {
    calls,
    memberships: { async listForUser() { return Object.entries(roles).map(([ws, role]) => ({ workspaceId: new ObjectId(ws), userId: USER, role, status: "active" })); }, async findActive() { return null; } },
    boards: { async findManyByIds(ids) { calls.boards += 1; return boards.filter((b) => ids.some((id) => eq(id, b._id))).map((b) => ({ ...b })); }, async findById(id) { return boards.find((b) => eq(b._id, id)) || null; } },
    records: { async findByIds(boardId, ids) { calls.records += 1; return [w.h].filter((d) => eq(d.boardId, boardId) && ids.some((id) => eq(id, d._id))); } },
    activities: {
      async deletedBoards(ids) {
        calls.tombstones += 1;
        if (failTombstone) throw new Error("injected");
        const rows = tombstones || (deleted && tombstone ? [{ boardId: w.target._id, workspaceId: W_TARGET, createdAt: new Date() }] : []);
        return rows.filter((r) => ids.some((id) => eq(id, r.boardId)));
      }
    },
    workspaces: { collection: null }
  };
}
const actor = (isSystemAdmin = false) => Object.freeze({ userId: USER, kind: "entra", isSystemAdmin });
const ctxFor = (r, { policy = "role_based", admin = false, token = null } = {}) => new Access(r, { policy }).context(actor(admin), token || undefined);
const svc = (r) => new RelatedService({ repos: r, access: null, relations: null, broken: true, archived: false });
const settle = (p) => p.then((v) => ({ ok: v }), (e) => ({ status: e.status, code: e.code, message: e.message, details: e.details ?? null }));

// Everything a reader can observe about the column, through every server surface touched by the rule.
async function observe(w, r, opts) {
  const out = {};
  out.related = await svc(r).resolve(ctxFor(r, opts), w.host, [hex(w.h._id)]);
  out.records = await RG.recordsOut(ctxFor(r, opts), w.host, [w.h]);
  out.brokenColumns = [...await RG.brokenFor(ctxFor(r, opts), w.host)];
  out.states = [...(await RG.connectStates(ctxFor(r, opts), [w.host], { broken: true })).values()].map((s) => ({ restricted: [...s.restricted].sort(), broken: [...s.broken] }));
  out.addLink = await settle(svc(r).checkLinks(ctxFor(r, opts), w.host, [{ values: { client: [hex(new ObjectId("0".repeat(24)))] }, current: { client: [] } }]));
  out.clear = await settle(svc(r).checkLinks(ctxFor(r, opts), w.host, [{ values: { client: [] }, current: { client: [hex(w.linked)] } }]));
  out.create = await settle(svc(r).checkLinks(ctxFor(r, opts), w.host, [{ values: { client: [hex(new ObjectId("0".repeat(24)))] }, current: null }], { mode: "create" }));
  return out;
}

describe("Connect deleted-board disclosure (owner decision 2026-12-01)", () => {
  test("UNAUTHORIZED reader (no role in the deleted board's former workspace): deleted and inaccessible are indistinguishable on every surface, with the same reads", async () => {
    const w = world();
    const rDeleted = repos(w, { deleted: true }), rHidden = repos(w, { deleted: false });
    const a = await observe(w, rDeleted), b = await observe(w, rHidden);
    assert.deepEqual(a, b, "same keys, values, refusal codes and messages");
    assert.equal(JSON.stringify(a).length, JSON.stringify(b).length, "same response size");
    assert.deepEqual(rDeleted.calls, rHidden.calls, "same reads (boards, tombstones, records) whichever it is");
    assert.ok(rDeleted.calls.tombstones > 0, "the tombstone read happens for an inaccessible board too");
    assert.deepEqual(a.related.restricted.sort(), ["client", "clientCount"]);
    assert.equal(a.related.broken, undefined);
    assert.deepEqual(a.related.unavailableReasons, {});
    assert.deepEqual(a.brokenColumns, []);
    assert.equal(a.addLink.status, 403);
    assert.equal(a.clear.status, 403, "clearing is refused the same way too");
    assert.equal(a.create.status, 403);
    assert.doesNotMatch(JSON.stringify(a), /deleted/i);
    assert.doesNotMatch(JSON.stringify(a), new RegExp(hex(w.target._id)));
  });

  test("AUTHORIZED reader (a role with board.view in the former workspace, at read time): the specific broken state and 400 connect-broken", async () => {
    const w = world();
    const r = repos(w, { deleted: true, roles: { [hex(W_HOST)]: "MEMBER", [hex(W_TARGET)]: "VIEWER" } });
    const o = await observe(w, r);
    assert.deepEqual(o.related.broken, ["client"]);
    assert.equal(o.related.unavailableReasons.client, "broken");
    assert.equal(o.related.unavailableReasons.clientCount, "connect-broken");
    assert.deepEqual(o.related.restricted, []);
    assert.deepEqual(o.brokenColumns, ["client"]);
    assert.equal(o.records[0].values.client, undefined, "no IDs served even when the deletion is disclosed");
    assert.equal(o.addLink.status, 400);
    assert.equal(o.addLink.details.reason, "connect-broken");
    assert.deepEqual(o.clear.ok, { dropped: {} });
  });

  test("SYSTEM_ADMIN and shared access (development_shared): authorized without any tombstone read; token contexts: never", async () => {
    const w = world();
    for (const opts of [{ admin: true }, { policy: "development_shared" }]) {
      const r = repos(w, { deleted: true, roles: {}, tombstone: false });
      const o = await observe(w, r, opts);
      assert.deepEqual(o.related.broken, ["client"], JSON.stringify(opts));
      assert.equal(r.calls.tombstones, 0);
    }
    const r = repos(w, { deleted: true, roles: { [hex(W_TARGET)]: "WORKSPACE_ADMIN", [hex(W_HOST)]: "WORKSPACE_ADMIN" } });
    const tctx = new Access(r, {}).context(actor(), { mode: "token", boardIds: [w.host._id, w.target._id], workspaceIds: [W_HOST, W_TARGET] });
    assert.deepEqual([...await tctx.formerBoardsViewable([hex(w.target._id)])], []);
    assert.equal(r.calls.tombstones, 0);
  });

  test("members-only list under shared access: a non-member gets the generic answer for a deleted LISTED board; a member and unlisted boards keep 'deleted'", async () => {
    const w = world();
    const shared = (r, listed) => new Access(r, { policy: "development_shared", membersOnly: listed }).context(actor());
    const withWs = (r) => ({ ...r, workspaces: { collection: null, async list() { return [{ _id: W_HOST }, { _id: W_TARGET }]; } } });
    const nonMember = withWs(repos(w, { deleted: true, roles: { [hex(W_HOST)]: "MEMBER" } }));
    assert.deepEqual([...await shared(nonMember, [hex(W_TARGET)]).formerBoardsViewable([hex(w.target._id)])], [], "listed former workspace, no membership → not disclosed");
    const member = withWs(repos(w, { deleted: true, roles: { [hex(W_HOST)]: "MEMBER", [hex(W_TARGET)]: "VIEWER" } }));
    assert.deepEqual([...await shared(member, [hex(W_TARGET)]).formerBoardsViewable([hex(w.target._id)])], [hex(w.target._id)], "member of the listed workspace → disclosed");
    const unlisted = withWs(repos(w, { deleted: true, roles: { [hex(W_HOST)]: "MEMBER" } }));
    assert.deepEqual([...await shared(unlisted, [hex(W_HOST)]).formerBoardsViewable([hex(w.target._id)])], [hex(w.target._id)], "former workspace not listed → shared access discloses as before");
  });

  test("fails closed: no tombstone, a failed tombstone read, or a membership removed since → generic", async () => {
    const w = world();
    const member = { [hex(W_HOST)]: "MEMBER", [hex(W_TARGET)]: "VIEWER" };
    for (const r of [repos(w, { deleted: true, roles: member, tombstone: false }), repos(w, { deleted: true, roles: member, failTombstone: true }), repos(w, { deleted: true })]) {
      const o = await observe(w, r);
      assert.equal(o.related.broken, undefined);
      assert.ok(o.related.restricted.includes("client"));
      assert.equal(o.addLink.status, 403);
    }
  });

  test("the NEWEST tombstone decides (a board moved between workspaces before it was deleted)", async () => {
    const w = world();
    const old = new Date(Date.now() - 86400000), recent = new Date();
    // repository rows come newest first (deletedBoards sorts createdAt -1)
    const rows = [{ boardId: w.target._id, workspaceId: W_HOST, createdAt: recent }, { boardId: w.target._id, workspaceId: W_TARGET, createdAt: old }];
    const r1 = repos(w, { deleted: true, roles: { [hex(W_TARGET)]: "VIEWER" }, tombstones: rows });
    assert.deepEqual([...await ctxFor(r1).formerBoardsViewable([hex(w.target._id)])], []);
    const r2 = repos(w, { deleted: true, roles: { [hex(W_HOST)]: "VIEWER" }, tombstones: rows });
    assert.deepEqual([...await ctxFor(r2).formerBoardsViewable([hex(w.target._id)])], [hex(w.target._id)]);
  });

  test("switch off (broken: false / connectStates default): no tombstone read and the S0-B answer of 197f2d9 (restricted)", async () => {
    const w = world();
    const r = repos(w, { deleted: true, roles: { [hex(W_HOST)]: "MEMBER", [hex(W_TARGET)]: "VIEWER" } });
    const off = new RelatedService({ repos: r, access: null, relations: null, broken: false });
    const out = await off.resolve(ctxFor(r), w.host, [hex(w.h._id)]);
    assert.equal(out.broken, undefined);
    assert.deepEqual(out.restricted.sort(), ["client", "clientCount"]);
    const states = await RG.connectStates(ctxFor(r), [w.host]);
    assert.deepEqual([...[...states.values()][0].broken], []);
    await RG.restrictedFor(ctxFor(r), w.host);
    await RG.recordsOut(ctxFor(r), w.host, [w.h]);
    assert.equal(r.calls.tombstones, 0);
  });

  test("move: an unauthorized mover gets the same 403 for a deleted board's column as for an inaccessible one (record-move reads connectStates with broken)", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "src", "services", "record-move.js"), "utf8");
    assert.match(src, /connectStates\(ctx, \[source\], \{ broken: true \}\)/);
    assert.match(src, /states\.restricted\.has\(c\.key\) && !states\.broken\.has\(c\.key\) && holds\(c\.key\)\)\) throw new ApiError\(403/);
  });

  test("System Health: the viewer view carries no job kind, job ID or board ID (a board cleanup job is not disclosed); the full view is JARC administrators only (SYSTEM_ADMIN, authorized under the rule)", () => {
    const { viewerView } = require("../src/routes/system-health");
    const boardId = hex(new ObjectId());
    const admin = { enabled: true, ready: true, status: "healthy", jobs: { pending: 1, running: 0, held: 0, completed24h: 0, active: 1 }, oldestPendingAgeSec: 5, retries: 0, lastSuccessAt: null, integrity: { result: "clean", at: null }, rows: 3, active: [{ jobId: boardId, kind: "board", phase: "inbound", ageSec: 5, attempts: 0 }] };
    const v = viewerView({ generatedAt: new Date().toISOString(), server: {}, database: {}, api: {}, integrations: { monday: {}, googleDrive: {} }, jobs: { relationCleanup: admin } }).jobs.relationCleanup;
    assert.doesNotMatch(JSON.stringify(v), /board|kind|active/);
    assert.doesNotMatch(JSON.stringify(v), new RegExp(boardId));
  });

  test("UI: restricted columns show 'Restricted' everywhere, Connect on or off (owner decision 2026-12-04; cell, drawer, toasts, settings, CSV)", () => {
    const site = (f) => fs.readFileSync(path.join(__dirname, "..", "..", "site", "assets", f), "utf8");
    const view = site("AppView.js"), ctl = site("AppController.js"), settings = site("ColumnSettings.js"), model = site("BoardModel.js"), docs = site("ApiTokenDocs.js");
    assert.match(model, /get connectOn\(\)\{return this\.features\?\.connectBoards===true;\}/);
    assert.match(view, /if\(access==="restricted"\)return `<span class="cell-empty relation-locked" title="Restricted" aria-label="Restricted">/);
    assert.doesNotMatch(view, /title="You can't open the linked board"/, "superseded 2026-12-04");
    assert.match(ctl, /if\(a==="restricted"\)\{this\.view\.toast\("Restricted: links can't be shown or changed"\)/);
    assert.match(ctl, /this\.view\.toast\(a==="restricted"\?"Restricted":/);
    assert.match(ctl, /if\(access==="restricted"\)return this\.csvCell\("\[restricted\]"\);/);
    assert.doesNotMatch(ctl, /Linked board unavailable/, "no longer said to restricted readers");
    // Column settings: no link section at all with the switch off (connect-switch-off-ui-parity.test.js renders it against 3da5a98).
    assert.match(settings, /if \(!model\.connectOn \|\| \(c\.type !== "connect" && c\.type !== "mirror"\)\) return "";/);
    assert.match(settings, /text = "Restricted\. Its links can't be shown or changed here\."/);
    assert.match(docs, /\$\{connectOn \? " A linked board that was deleted is answered the same way: the API never tells a deleted board from one this key can't read\." : ""\}/);
  });
});
