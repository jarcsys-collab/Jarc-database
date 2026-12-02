// boards collection. A board holds its bounded configuration (columns, groups, saved views); records are separate.
const { COLLECTIONS } = require("../../db/bootstrap");
const { VersionedRepository, scopedId } = require("./base-repository");
const { allocateBoardPublicId } = require("../../domain/board-public-id");

const MAX_BOARDS_PER_WORKSPACE = 1000;
const MAX_BOARDS_BY_IDS = 500; // = authz-context MAX_BOARD_IDS (tests/authz-review.test.js checks they agree)

class BoardRepository extends VersionedRepository {
  constructor(db) { super(db.collection(COLLECTIONS.boards)); this.db = db; }

  // Every new board gets its public number here, however it is created (the app, the monday.com integration, an import):
  // allocated before the board is written and outside any transaction, so an aborted creation only leaves a gap.
  async insert(doc, options) { await this.assignPublicIds([doc]); return super.insert(doc, options); }
  // Only the board's workspace (P4-0): what authorization and the workspace-copy checks need, one _id index read.
  workspaceOf(boardId, { session } = {}) { return this.collection.findOne({ _id: boardId }, { projection: { _id: 1, workspaceId: 1 }, session }); }
  async insertMany(docs, options) { await this.assignPublicIds(docs); return super.insertMany(docs, options); }
  async assignPublicIds(docs) { for (const doc of docs) if (doc.publicId === undefined) doc.publicId = await allocateBoardPublicId(this.db); }

  // Column display settings (G3 / D12): `columnSettings: null` in a board update removes the field ($unset), so a board
  // without settings has no such field at all. Every other field is a plain $set, as before.
  updateVersioned(id, expectedVersion, set, options = {}) {
    if (!(Object.hasOwn(set, "columnSettings") && set.columnSettings === null)) return super.updateVersioned(id, expectedVersion, set, options);
    const { columnSettings, ...rest } = set;
    return this.collection.findOneAndUpdate({ _id: id, version: expectedVersion }, { $set: rest, $unset: { columnSettings: "" }, $inc: { version: 1 } }, { returnDocument: "before", session: options.session });
  }

  // Global search: the non-archived boards of the given workspaces (null = all), only the fields search needs.
  // withNames (Command Center): also the name, icon and read-only source, to show and open board results.
  listForSearch(workspaceIds, { limit, withNames = false }) {
    const projection = { _id: 1, workspaceId: 1, columns: 1, ...(withNames ? { name: 1, icon: 1, "source.readOnly": 1 } : {}) };
    return this.collection.find({ archived: false, ...(workspaceIds ? { workspaceId: { $in: workspaceIds } } : {}) }, { sort: { workspaceId: 1, position: 1, _id: 1 }, limit, projection }).toArray();
  }

  listByWorkspace(workspaceId) {
    return this.collection.find({ workspaceId }, { sort: { position: 1, _id: 1 }, limit: MAX_BOARDS_PER_WORKSPACE }).toArray();
  }

  // The given boards, if they are in this workspace, in board order.
  findManyInWorkspace(workspaceId, ids) {
    return this.collection.find({ workspaceId, _id: { $in: ids } }, { sort: { position: 1, _id: 1 }, limit: ids.length }).toArray();
  }

  // API tokens: boards by ID, wherever they are, with only what a token's scope needs (never the columns or views), in board
  // order. Missing IDs are simply absent: the caller compares the counts.
  findSummariesByIds(ids) {
    if (!ids.length) return Promise.resolve([]);
    return this.collection.find({ _id: { $in: ids } }, { sort: { workspaceId: 1, position: 1, _id: 1 }, limit: ids.length, projection: { _id: 1, workspaceId: 1, name: 1, archived: 1, position: 1 } }).toArray();
  }
  // P4 authorization context (auth/authz-context.js, ctx.boards): boards by ID, wherever they are, in ONE $in read. projection
  // null = whole boards (what Access.board returns). Missing IDs are simply absent. Not used by any route yet (P4-0).
  // At most MAX_BOARDS_BY_IDS IDs (plan 35 F4; the context refuses earlier with 400 TOO_MANY_BOARDS).
  // readPreference (optional): the live stream's BoardScope pins "primary" (realtime/live-authz.js, plan 56 §12).
  findManyByIds(ids, projection = null, { readPreference } = {}) {
    if (ids.length > MAX_BOARDS_BY_IDS) return Promise.reject(new RangeError(`findManyByIds: at most ${MAX_BOARDS_BY_IDS} board IDs per read.`));
    if (!ids.length) return Promise.resolve([]);
    return this.collection.find({ _id: { $in: ids } }, { limit: ids.length, ...(projection ? { projection } : {}), ...(readPreference ? { readPreference } : {}) }).toArray();
  }
  // Employee Management P2 (employees/jarc-access.js, read-only): every board in one bounded query, only ID, workspace, name,
  // public number, archived and whether it is a read-only synchronized board (never the columns or views).
  listForAccessIndex() {
    return this.collection.find({}, { sort: { workspaceId: 1, position: 1, _id: 1 }, limit: 5000, projection: { _id: 1, workspaceId: 1, name: 1, publicId: 1, archived: 1, "source.readOnly": 1 } }).toArray();
  }
  // API tokens: a workspace's boards as a list to choose from (ID, name, archived), without each board's configuration.
  listSummariesByWorkspace(workspaceId) {
    return this.collection.find({ workspaceId }, { sort: { position: 1, _id: 1 }, limit: MAX_BOARDS_PER_WORKSPACE, projection: { _id: 1, workspaceId: 1, name: 1, archived: 1, position: 1 } }).toArray();
  }

  async nextPosition(workspaceId, { session } = {}) {
    const last = await this.collection.findOne({ workspaceId }, { sort: { position: -1 }, projection: { position: 1 }, session });
    return (last?.position ?? 0) + 1000;
  }

  async countByWorkspace(workspaceId, { session } = {}) { return this.collection.countDocuments({ workspaceId }, { session }); }

  async deleteByWorkspace(workspaceId, { session } = {}) {
    const { deletedCount } = await this.collection.deleteMany({ workspaceId: scopedId(workspaceId, "workspaceId") }, { session });
    return deletedCount;
  }
}

module.exports = { BoardRepository, MAX_BOARDS_PER_WORKSPACE, MAX_BOARDS_BY_IDS };
