// Review 32 M-5: backlinks apply the visibility filter BEFORE the cap on source boards — with more than 500 source boards, hidden
// boards that come first never push the visible ones out, and the cap counts only visible boards (`partial: "limit"`, no oracle).
// Pure fakes (no MongoDB, no app): ctx.boards refuses more than MAX_BOARD_IDS per call like the real AuthzContext (F4).
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { ObjectId } = require("mongodb");
const { RelatedService } = require("../src/services/related-service");
const { MAX_BOARD_IDS } = require("../src/auth/authz-context");

const hex = (id) => id.toHexString();
// n source boards, ascending _id (the order inboundBoards returns); visibleFrom: index of the first board the reader can open.
function world(n, visibleFrom) {
  const host = new ObjectId(), record = { _id: new ObjectId(), boardId: host };
  const boards = Array.from({ length: n }, (_, i) => ({ _id: new ObjectId(), name: `B${i}`, visible: i >= visibleFrom, columns: [{ key: "link", type: "connect", label: "Link", multiple: true, link: { boardId: hex(host) } }] }))
    .sort((a, b) => hex(a._id).localeCompare(hex(b._id)));
  boards.forEach((b, i) => { b.visible = i >= visibleFrom; b.name = `B${i}`; });
  const docs = boards.map((b) => ({ _id: new ObjectId(), boardId: b._id, values: { serial: `r-${b.name}`, link: [hex(record._id)] }, archived: false }));
  const byId = new Map(boards.map((b) => [hex(b._id), b]));
  const calls = { boards: [], rowsBoards: null };
  const ctx = {
    visibility: async () => {},
    boards: async (ids) => { if (ids.length > MAX_BOARD_IDS) throw new Error("TOO_MANY_BOARDS"); calls.boards.push(ids.length); return new Map(ids.filter((id) => byId.has(id)).map((id) => [id, byId.get(id)])); },
    can: (_cap, b) => Boolean(b?.visible)
  };
  const links = {
    inboundBoards: async () => boards.map((b) => hex(b._id)),
    inboundRows: async (_rid, ids, { limit }) => { calls.rowsBoards = ids.length; const want = new Set(ids); return docs.filter((d) => want.has(hex(d.boardId))).slice(0, limit).map((d) => ({ fromBoardId: d.boardId, fromRecordId: d._id, columnKey: "link", toBoardId: host })); }
  };
  const repos = { records: { findByIds: async (boardId, ids) => { const want = new Set(ids.map(hex)); return docs.filter((d) => hex(d.boardId) === hex(boardId) && want.has(hex(d._id))); } } };
  return { svc: new RelatedService({ repos, access: null, relations: null }), ctx, links, record, boards, calls };
}

describe("review 32 M-5: backlinks — visibility before the source-board cap", () => {
  test("600 source boards, the 550 first hidden: all 50 visible ones are listed, no partial, nothing of the hidden ones", async () => {
    const w = world(600, 550);
    const r = await w.svc.backlinks(w.ctx, w.record, w.links);
    assert.equal(r.items.length, 50);
    assert.equal(r.partial, undefined, "only visible boards count towards any limit");
    assert.deepEqual(new Set(r.items.map((i) => i.boardName)), new Set(w.boards.slice(550).map((b) => b.name)));
    assert.ok(w.calls.boards.every((n) => n <= MAX_BOARD_IDS) && w.calls.boards.length === 2, `chunks of ≤ ${MAX_BOARD_IDS}: ${w.calls.boards}`);
    assert.equal(w.calls.rowsBoards, 50, "rows read from the visible boards only");
  });

  test("more visible source boards than the cap: 500 visible kept, partial \"limit\" (counted on visible boards only)", async () => {
    const w = world(700, 100);
    const r = await w.svc.backlinks(w.ctx, w.record, w.links);
    assert.equal(w.calls.rowsBoards, MAX_BOARD_IDS);
    assert.equal(r.partial, "limit");
    assert.ok(r.items.every((i) => w.boards.find((b) => b.name === i.boardName).visible));
  });

  test("a real-sized world (77 boards): one ctx.boards call, as before", async () => {
    const w = world(77, 10);
    const r = await w.svc.backlinks(w.ctx, w.record, w.links);
    assert.equal(r.items.length, 67);
    assert.deepEqual(w.calls.boards, [77]);
    assert.equal(r.partial, undefined);
  });
});
