// Workspaces: create (creator becomes WORKSPACE_ADMIN), read, versioned update, and a controlled cascading delete.
const { ObjectId } = require("mongodb");
const validate = require("../validation/resources");
const { accessTransaction } = require("../auth/access-change");
const { notFound, conflict, missingOrStale, activityEntry, appendActivity, fieldChanges, sweepAfterCommit } = require("./shared");
const { assertBoardUnlocked } = require("../conversion/write-guard");

class WorkspaceService {
  // recordLinks: RecordLinkService, attached only while JARC_FEATURE_CONNECT_BOARDS is on (null: delete exactly as before).
  constructor({ repos, connection, logger, searchIndex = null, recordLinks = null }) { Object.assign(this, { repos, connection, logger, searchIndex, recordLinks }); }

  list() { return this.repos.workspaces.list(); }

  async get(id) {
    const workspace = await this.repos.workspaces.findById(id);
    if (!workspace) throw notFound("workspace");
    return workspace;
  }

  // The workspace and its creator's membership are written together in one transaction, so a workspace never
  // exists without an admin.
  async create(raw, actor) {
    const input = validate.workspaceCreate(raw);
    const now = new Date();
    const position = input.position ?? await this.repos.workspaces.nextPosition();
    const doc = { _id: new ObjectId(), name: input.name, description: input.description, icon: input.icon, color: input.color, archived: false, position, createdBy: actor.userId, createdAt: now, updatedAt: now, version: 1 };
    await this.connection.withTransaction(async (session) => {
      await this.repos.workspaces.insert(doc, { session });
      await this.repos.memberships.add({ workspaceId: doc._id, userId: actor.userId, role: "WORKSPACE_ADMIN", now }, { session });
      await this.repos.activities.append(activityEntry({ workspaceId: doc._id, actorUserId: actor.userId, actorName: actor.displayName, action: "workspace.created", entityType: "workspace", entityId: doc._id, summary: `Created workspace ${doc.name}`, now }), { session });
    });
    return doc;
  }

  async update(id, raw, actor) {
    const { expectedVersion, set } = validate.workspacePatch(raw);
    const now = new Date();
    const before = await this.repos.workspaces.updateVersioned(id, expectedVersion, { ...set, updatedAt: now });
    if (!before) throw await missingOrStale(this.repos.workspaces, id, "workspace");
    const after = { ...before, ...set, updatedAt: now, version: before.version + 1 };
    await appendActivity(this.repos.activities, this.logger, activityEntry({ workspaceId: id, actorUserId: actor.userId, actorName: actor.displayName, action: "workspace.updated", entityType: "workspace", entityId: id, changes: fieldChanges(before, after, Object.keys(set)), now }));
    return after;
  }

  // DELETE policy: cascade. In one transaction, removes the workspace's records, boards and memberships (each
  // deleteMany is scoped to this workspace's ObjectId) and the workspace itself, if its version still matches.
  // Activity history is kept as the audit trail, plus one "workspace.deleted" entry. A final scoped sweep after the
  // commit removes any board or record created concurrently while the transaction ran, so no orphans remain.
  async delete(id, expectedVersion, actor) {
    const now = new Date();
    // The boards removed, listed inside the transaction and again before the sweep, so a board created concurrently is covered
    // too (IDs only, at most MAX_BOARDS_PER_WORKSPACE each time) — for the search index, and (D7) ALWAYS while Connect is on: each
    // board gets its cleanup job (recordLinks.onBoardDeleted), in the transaction for the boards listed there, after the commit for
    // boards created meanwhile. Switch off and search off: nothing is listed (as before).
    const boardIds = [];
    const listed = () => Boolean(this.searchIndex?.enabled || this.recordLinks);
    const listBoards = async (session) => {
      if (!listed()) return [];
      const found = (await this.repos.boards.collection.find({ workspaceId: id }, { projection: { _id: 1 }, session }).toArray()).map((b) => b._id);
      boardIds.push(...found.filter((b) => !boardIds.some((x) => String(x) === String(b))));
      return found;
    };
    let inTransaction = []; // the boards the committed attempt queued jobs for (a retried attempt lists and queues again)
    // live-auth D3: workspace.deleted increments the access epoch in this transaction; a failure says plainly nothing changed.
    const removed = await accessTransaction(this.connection, this.logger, "workspace deletion", async (session) => {
      const workspace = await this.repos.workspaces.findById(id, { session });
      if (!workspace) throw notFound("workspace");
      if (workspace.version !== expectedVersion) throw conflict("workspace", workspace);
      // A board with a column being converted can't be deleted (column conversion engine): cancel or finish it first.
      for (const b of await this.repos.boards.collection.find({ workspaceId: id, columnMeta: { $exists: true } }, { projection: { columnMeta: 1 }, session }).toArray()) assertBoardUnlocked(b, "deleted");
      inTransaction = await listBoards(session);
      if (this.recordLinks) for (const boardId of inTransaction) await this.recordLinks.onBoardDeleted(boardId, { session, actor });
      const records = await this.repos.records.deleteByWorkspace(id, { session });
      const boards = await this.repos.boards.deleteByWorkspace(id, { session });
      const memberships = await this.repos.memberships.deleteByWorkspace(id, { session });
      if (!await this.repos.workspaces.deleteVersioned(id, expectedVersion, { session })) throw conflict("workspace", workspace);
      await this.repos.activities.append(activityEntry({ workspaceId: id, actorUserId: actor.userId, actorName: actor.displayName, action: "workspace.deleted", entityType: "workspace", entityId: id, summary: `Deleted workspace ${workspace.name} with ${boards} boards and ${records} records`, now }), { session });
      return { boards, records, memberships };
    });
    removed.records += await sweepAfterCommit(this.logger, "workspace records", () => this.repos.records.deleteByWorkspace(id));
    const late = (await listBoards().catch(() => [])).filter((b) => !inTransaction.some((x) => String(x) === String(b)));
    if (this.recordLinks) for (const boardId of late) await sweepAfterCommit(this.logger, "workspace board cleanup job", () => this.recordLinks.onBoardDeleted(boardId, { actor }));
    removed.boards += await sweepAfterCommit(this.logger, "workspace boards", () => this.repos.boards.deleteByWorkspace(id));
    this.searchIndex?.removeBoards(boardIds);
    return removed;
  }
}

module.exports = { WorkspaceService };
