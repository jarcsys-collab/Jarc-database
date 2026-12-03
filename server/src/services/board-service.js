// Boards: always inside an existing workspace. Columns, groups and saved views are embedded; records are not.
const { ObjectId } = require("mongodb");
const validate = require("../validation/resources");
const { normalizeColumns, normalizeGroups, splitSavedViews, BLANK_BOARD_COLUMNS, LEGACY_DEFAULT_GROUPS, optionsRemovedByUpdate } = require("../domain/board-schema");
const { ApiError } = require("../middleware/errors");
const { notFound, conflict, missingOrStale, activityEntry, appendActivity, fieldChanges, sweepAfterCommit } = require("./shared");
const { planOf } = require("./record-search-index");
const { assertSchemaWritable, assertBoardUnlocked } = require("../conversion/write-guard");

class BoardService {
  // recordLinks: RecordLinkService, attached only while JARC_FEATURE_CONNECT_BOARDS is on (null: delete exactly as before).
  constructor({ repos, connection, logger, searchIndex = null, recordLinks = null }) { Object.assign(this, { repos, connection, logger, searchIndex, recordLinks }); }

  // Board summaries carry recordCount (active records), so lists can show counts without loading records.
  async listByWorkspace(workspaceId) {
    if (!await this.repos.workspaces.findById(workspaceId)) throw notFound("workspace");
    const boards = await this.repos.boards.listByWorkspace(workspaceId);
    return Promise.all(boards.map(async (board) => ({ ...board, recordCount: await this.repos.records.countActive(board._id) })));
  }
  recordCount(boardId) { return this.repos.records.countActive(boardId); }

  // Board history, newest first. Read-only: the API offers no way to write activity.
  async activity(boardId, query) {
    const { limit } = validate.activityQuery(query);
    await this.get(boardId);
    return this.repos.activities.listByBoard(boardId, { limit });
  }

  async get(id) {
    const board = await this.repos.boards.findById(id);
    if (!board) throw notFound("board");
    return board;
  }

  // The workspace ID comes from the URL and is checked against the database; a board is never created for a
  // workspace that doesn't exist. If the workspace is deleted while the board is being written, the board is
  // removed again (the workspace delete also sweeps after committing), so no orphan board remains.
  // from: an import creating its own new board, with an ID fixed in advance so that a restarted job finds the same board again.
  async create(workspaceId, raw, actor, { id = null, importJobId = null } = {}) {
    const now = new Date();
    const input = validate.boardCreate(raw, { actorId: actor.userId, now });
    if (!await this.repos.workspaces.findById(workspaceId)) throw notFound("workspace");
    const doc = {
      _id: id || new ObjectId(), ...(importJobId ? { importJobId } : {}), workspaceId, name: input.name, description: input.description, icon: input.icon, archived: input.archived,
      position: input.position ?? await this.repos.boards.nextPosition(workspaceId), manualOrder: input.manualOrder,
      columns: input.columns ?? normalizeColumns(BLANK_BOARD_COLUMNS), ...(input.columnSettings ? { columnSettings: input.columnSettings } : {}), groups: input.groups ?? normalizeGroups(LEGACY_DEFAULT_GROUPS.map((name) => ({ name }))),
      savedViews: input.savedViews ?? [], createdBy: actor.userId, createdAt: now, updatedAt: now, version: 1
    };
    await this.repos.boards.insert(doc);
    if (!await this.repos.workspaces.findById(workspaceId)) {
      await this.repos.boards.deleteVersioned(doc._id, 1);
      throw notFound("workspace");
    }
    await appendActivity(this.repos.activities, this.logger, activityEntry({ workspaceId, boardId: doc._id, actorUserId: actor.userId, actorName: actor.displayName, action: "board.created", entityType: "board", entityId: doc._id, summary: `Created board ${doc.name}`, now }));
    return doc;
  }

  // Groups that still contain records can't be removed (records would point at a missing group).
  // savedViews arrive as the person sees them; personal ones are stored apart (repositories/mongo/personal-view-repository.js)
  // and never in the board document. A change to personal views alone doesn't touch the board (no new version, no activity).
  //   canEditShared: false for a workspace Viewer (personal views only)   allowPersonal: the personal views switch, for new ones
  //   canRemoveOptions: false below WORKSPACE_ADMIN (CAP column.destructive, as PUT …/columns/:key/options): see writeBoard
  async update(id, raw, actor, { canEditShared = true, allowPersonal = true, canRemoveOptions = false } = {}) {
    const board = await this.get(id);
    const now = new Date();
    let body = raw, personal = null;
    if (raw && typeof raw === "object" && !Array.isArray(raw) && raw.savedViews !== undefined && this.repos.personalViews) {
      const mine = await this.repos.personalViews.get(id, actor.userId);
      const split = splitSavedViews(raw.savedViews, { board, mine, actorId: actor.userId, now, canEditShared, allowPersonal });
      personal = { mine, views: split.personal, order: split.order };
      body = { ...raw };
      // No personal views involved (the case before personal views existed, and every case while they're switched off):
      // the board is written exactly as before — version checked, new version, activity — even if the views didn't change.
      const involved = Boolean(mine) || split.personal.length > 0;
      if (split.sharedChanged || !involved) body.savedViews = split.shared.map(({ id: viewId, name, state }) => ({ id: viewId, name, state })); else delete body.savedViews;
      if (!involved) personal = null;
    }
    let after = board;
    if (!personal || Object.keys(body).some((k) => k !== "expectedVersion")) after = await this.writeBoard(board, body, actor, now, canEditShared, canRemoveOptions);
    if (personal && (personal.mine || personal.views.length) && JSON.stringify([personal.mine?.views || [], personal.mine?.order || []]) !== JSON.stringify([personal.views, personal.order])) {
      await this.repos.personalViews.put(id, actor.userId, { views: personal.views, order: personal.order }, now);
    }
    return after;
  }
  async writeBoard(board, raw, actor, now, canEditShared, canRemoveOptions = false) {
    const id = board._id;
    const { expectedVersion, set, removedGroupIds } = validate.boardPatch(raw, board, { actorId: actor.userId, now, canEditShared });
    if (board.version !== expectedVersion) throw conflict("board", board);
    // Removing options (a full column list with a shorter options list) is for workspace admins, as on PUT …/options. Checked here,
    // after the version check, against the EXACT stored board this write replaces (updateVersioned below only writes over this
    // version): a stale request gets 409, a current one 403 before anything is written, and no concurrent change can slip a
    // removal past it. Same definition as the options route (domain/board-schema.js optionsRemovedByUpdate).
    if (!canRemoveOptions && set.columns) {
      const next = new Map(set.columns.map((c) => [c.key, c]));
      if ((board.columns || []).some((c) => optionsRemovedByUpdate(c, next.get(c.key)).size)) throw new ApiError(403, "FORBIDDEN", "Only workspace admins can remove options.");
    }
    // Then the conversion write guard (after the version check and the authorization above): a column being converted keeps its
    // type, options and settings (409 COLUMN_CONVERTING; conversion/write-guard.js).
    assertSchemaWritable(board, set.columns); // a column being converted keeps its type, options and settings (conversion/write-guard.js)
    if (removedGroupIds.length) {
      const inUse = await this.repos.records.countInGroups(id, removedGroupIds);
      if (inUse) throw new ApiError(400, "VALIDATION_ERROR", `${inUse} record${inUse === 1 ? " is" : "s are"} still in a group you removed. Move ${inUse === 1 ? "it" : "them"} to another group first.`);
    }
    const before = await this.repos.boards.updateVersioned(id, expectedVersion, { ...set, updatedAt: now });
    if (!before) throw await missingOrStale(this.repos.boards, id, "board");
    const after = { ...before, ...set, updatedAt: now, version: before.version + 1 };
    const changed = fieldChanges(before, after, Object.keys(set)).map((c) => (["columns", "columnSettings", "groups", "savedViews"].includes(c.field) ? { field: c.field } : c));
    await appendActivity(this.repos.activities, this.logger, activityEntry({ workspaceId: board.workspaceId, boardId: id, actorUserId: actor.userId, actorName: actor.displayName, action: "board.updated", entityType: "board", entityId: id, changes: changed, now }));
    // Search index: new columns can change what is searchable on every record of the board.
    if (set.columns && this.searchIndex?.enabled && planOf(before).sig !== planOf(after).sig) this.searchIndex.refreshBoard(id);
    return after;
  }

  // DELETE policy: cascade. One transaction removes the board's records (deleteMany scoped to this board's ObjectId)
  // and the board, if its version still matches; a scoped sweep after the commit catches records created meanwhile.
  // Activity history stays as the audit trail, plus one "board.deleted" entry.
  // Connect on (doc 25 §19.4 row 4, D1 / D5): ONE durable board cleanup job is queued IN this transaction (recordLinks.onBoardDeleted):
  // its record IDs are pulled from Connect cells on other boards, its own rows and the rows to it removed; its final phase also covers
  // records the post-commit sweep removes. A rolled-back delete never has a job.
  async delete(id, expectedVersion, actor) {
    const now = new Date();
    const removed = await this.connection.withTransaction(async (session) => {
      const board = await this.repos.boards.findById(id, { session });
      if (!board) throw notFound("board");
      if (board.version !== expectedVersion) throw conflict("board", board);
      assertBoardUnlocked(board, "deleted");
      const records = await this.repos.records.deleteByBoard(id, { session });
      if (!await this.repos.boards.deleteVersioned(id, expectedVersion, { session })) throw conflict("board", board);
      await this.repos.activities.append(activityEntry({ workspaceId: board.workspaceId, boardId: id, actorUserId: actor.userId, actorName: actor.displayName, action: "board.deleted", entityType: "board", entityId: id, summary: `Deleted board ${board.name} with ${records} records`, now }), { session });
      if (this.recordLinks) await this.recordLinks.onBoardDeleted(id, { session, actor });
      return { records };
    });
    removed.records += await sweepAfterCommit(this.logger, "board records", () => this.repos.records.deleteByBoard(id));
    this.searchIndex?.refreshBoard(id);
    return removed;
  }
}

module.exports = { BoardService };
