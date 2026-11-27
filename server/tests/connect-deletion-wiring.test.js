// Wiring of the 14 deletion paths into RecordLinkService (doc 25 §19.4; complements the existing inventory
// connect-deletion-paths.test.js, whose 6 todos this file makes concrete). No database: static scans of server/src plus the
// services run against in-memory repositories, so a missing hook is a failing assertion, not a crash.
// D6 (retired key re-added while its job runs), D7 (workspace board IDs only listed with search on) and D8 (import / monday
// removal outside RecordLinkService) FAIL today and are `todo` until stream B wires them.
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs"), path = require("path");
const { ObjectId } = require("mongodb");
const W = require("./support/connect-cleanup-world");
const { WorkspaceService } = require("../src/services/workspace-service");
const { BoardService } = require("../src/services/board-service");

const ACTOR = { userId: new ObjectId(), displayName: "Wiring Tester" };
const logger = { error() {}, warn() {}, info() {} };
function scan(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const f = path.join(dir, e.name); if (e.isDirectory()) scan(f, out); else if (e.name.endsWith(".js")) out.push(f); }
  return out;
}
// A connection whose transaction hands out one recognisable session object.
const fakeConnection = () => { const session = { id: "txn-session" }; return { session, withTransaction: async (fn) => fn(session) }; };
// recordLinks double: records every cleanup hook call with the session it got.
const linksSpy = () => { const calls = []; return { calls, onBoardDeleted: async (boardId, opts = {}) => { calls.push({ hook: "board", boardId: String(boardId), session: opts.session, actor: opts.actor }); return { job: true }; }, deleteRecord: async () => ({}), deleteRecords: async () => ({}), onColumnDeleted: async () => ({}) }; };

describe("Connect deletion paths are wired through RecordLinkService", () => {
  test("single writer: no service outside relations/ $pulls Connect IDs from cells (cleanup lives in RecordLinkService only)", () => {
    const offenders = [];
    for (const file of scan(W.SRC)) {
      const rel = path.relative(W.SRC, file).split(path.sep).join("/");
      if (rel.startsWith("relations/")) continue;
      if (/\$pull[^\n]{0,80}values\./.test(fs.readFileSync(file, "utf8"))) offenders.push(rel);
    }
    assert.deepEqual(offenders, []);
  });

  test("D7: workspace delete lists its board IDs in the transaction ALWAYS (not only with search on) and hands each to onBoardDeleted in that session", { todo: "D7: workspace-service.delete → recordLinks.onBoardDeleted per board" }, async () => {
    const ws = new ObjectId(), boardIds = [new ObjectId(), new ObjectId()];
    const repos = {
      workspaces: { findById: async () => ({ _id: ws, name: "W", version: 1 }), deleteVersioned: async () => true },
      records: { deleteByWorkspace: async () => 0 },
      boards: { deleteByWorkspace: async () => boardIds.length, collection: { find: () => ({ toArray: async () => boardIds.map((_id) => ({ _id })) }) } },
      memberships: { deleteByWorkspace: async () => 0 },
      activities: { append: async () => {} }
    };
    const connection = fakeConnection(), recordLinks = linksSpy();
    await new WorkspaceService({ repos, connection, logger, searchIndex: null, recordLinks }).delete(ws, 1, ACTOR);
    assert.deepEqual(recordLinks.calls.map((c) => c.boardId).sort(), boardIds.map(String).sort(), "one board job per board, search on or off");
    assert.ok(recordLinks.calls.every((c) => c.session === connection.session), "inside the deleting transaction");
    W.assertLacks(W.readSrc("services/workspace-service.js"), /listBoards = async \(session\) => \{ if \(this\.searchIndex\?\.enabled\)/, "D7: the listing isn't gated on search");
  });

  test("board delete hands the board to onBoardDeleted INSIDE its transaction (a rolled-back delete never has a job)", { todo: "C3.1-4: board-service.delete → recordLinks.onBoardDeleted" }, async () => {
    const id = new ObjectId();
    const repos = { boards: { findById: async () => ({ _id: id, workspaceId: new ObjectId(), name: "B", version: 4 }), deleteVersioned: async () => true }, records: { deleteByBoard: async () => 0 }, activities: { append: async () => {} } };
    const connection = fakeConnection(), recordLinks = linksSpy();
    await new BoardService({ repos, connection, logger, recordLinks }).delete(id, 4, ACTOR);
    assert.deepEqual(recordLinks.calls.map((c) => [c.boardId, c.session === connection.session, c.actor?.userId]), [[String(id), true, ACTOR.userId]]);
  });

  test("record deletes (single, bulk, move originals) go through RecordLinkService.deleteRecord / deleteRecords", { todo: "C3.1-4: record-service delete paths" }, () => {
    const text = W.readSrc("services/record-service.js");
    W.assertHas(text, /recordLinks\.deleteRecord\(/, "DELETE /records/:id");
    W.assertHas(text, /recordLinks\.deleteRecords\(/, "POST /boards/:id/records/delete (bulk, group delete, move originals)");
  });

  test("D8: import remove-board, import leftovers and the monday rollback delete records through deleteRecords (inbound links pulled per batch)", { todo: "D8: import-job-service.js runRemoval / leftovers + migration/monday/rollback.js" }, () => {
    const imports = W.readSrc("services/import-job-service.js");
    assert.equal((imports.match(/deleteRecords\(/g) || []).length >= 2, true, "runRemoval and the leftovers sweep");
    W.assertLacks(imports, /records\.deleteMany\(\{ \.\.\.mine/, "no plain deleteMany outside a transaction");
    W.assertHas(W.readSrc("migration/monday/rollback.js"), /deleteRecords\(|cleanupInbound\(/, "monday rollback pulls inbound JARC links per batch");
  });

  test("D6: Connect column delete calls onColumnDeleted in its transaction; re-adding the retired key (undo) is refused 409 CLEANUP_PENDING while the column job runs", { todo: "D6: board-schema-service.deleteColumn + validation/resources.js" }, () => {
    W.assertHas(W.readSrc("services/board-schema-service.js"), /recordLinks\??\.onColumnDeleted\(/);
    const both = W.readSrc("services/board-schema-service.js") + W.readSrc("validation/resources.js");
    W.assertHas(both, /CLEANUP_PENDING/);
  });

  test("record-links-collection.js --apply creates recordLinkCleanups together with recordLinks (approval A1 extended); never at startup", { todo: "E: collection script" }, () => {
    const script = fs.readFileSync(path.join(W.ROOT, "server", "scripts", "record-links-collection.js"), "utf8");
    W.assertHas(script, /ensureRecordLinkCleanups/);
    W.assertLacks(fs.readFileSync(path.join(W.SRC, "server.js"), "utf8"), /ensureRecordLinkCleanups/, "startup stays check-only");
  });
});
