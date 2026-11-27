// records collection: one document per board row. Values live in `values`, keyed by stable column key.
const { COLLECTIONS } = require("../../db/bootstrap");
const { VersionedRepository, scopedId } = require("./base-repository");
const { versionClause } = require("../../conversion/record-version");

// The server refused the allowDiskUse option itself (not a time-out, not a memory limit): its message names the option. Atlas
// shared tiers have answered { code: 8000, codeName: "AtlasError", errmsg: "... allowDiskUse ..." }; a server that doesn't know
// the option answers BadValue / unknown field naming it.
const refusesDiskUse = (error) => error?.code !== 50 && error?.code !== 292 && /allowDiskUse/i.test(String(error?.errmsg || error?.message || ""));

// Only these fields can ever be sorted on; the API maps its allowlisted sort names onto them.
const SORTABLE = new Set(["position", "createdAt", "updatedAt"]);

class RecordRepository extends VersionedRepository {
  constructor(db) { super(db.collection(COLLECTIONS.records)); }

  // Versioned update / delete of one record. As VersionedRepository's, except that a version moved on only by column
  // conversion writes to keys the write doesn't name is accepted too (conversion/record-version.js); keys: the value keys
  // the write names (an update's values; none for a delete). Returns the document before the update (its real version).
  updateVersioned(id, expectedVersion, set, { session, deadline = null, keys = [] } = {}) {
    const filter = { _id: id, ...versionClause(expectedVersion, keys) };
    return this.collection.findOneAndUpdate(deadline ? { $and: [filter, { $expr: { $lt: ["$$NOW", deadline] } }] } : filter, { $set: set, $inc: { version: 1 } }, { returnDocument: "before", session });
  }

  async deleteVersioned(id, expectedVersion, { session } = {}) {
    const { deletedCount } = await this.collection.deleteOne({ _id: id, ...versionClause(expectedVersion) }, { session });
    return deletedCount === 1;
  }

  // Cursor pagination on (sort field, _id): stable while other records are added or removed, and served by the
  // board_position / board_created / board_updated indexes. Fetches one extra document to know if more exist.
  async listPage(boardId, { sort, limit, after = null, filter = {}, maxTimeMS = 10000 }) {
    if (!SORTABLE.has(sort.field)) throw new TypeError("Unsupported sort field.");
    const direction = sort.dir === "desc" ? -1 : 1;
    const query = { boardId };
    if (filter.ids) query._id = { $in: filter.ids };
    if (filter.groupId !== undefined) query.groupId = filter.groupId;
    if (filter.archived !== undefined) query.archived = filter.archived;
    if (filter.status) query[`values.${filter.status.key}`] = filter.status.value; // key is a validated column key
    if (after) {
      const beyond = direction === 1 ? "$gt" : "$lt";
      query.$or = [{ [sort.field]: { [beyond]: after.value } }, { [sort.field]: after.value, _id: { [beyond]: after.id } }];
    }
    // batchSize: the whole page in one round trip (the driver's default first batch of 101 needs a getMore).
    const items = await this.collection.find(query, { sort: { [sort.field]: direction, _id: direction }, limit: limit + 1, batchSize: limit + 1, maxTimeMS }).toArray();
    return { items: items.slice(0, limit), hasMore: items.length > limit };
  }

  // Quick filter counts: the pipeline from domain/record-facets.js, scoped to this board in its first $match. One document comes
  // back. Bounded by maxTimeMS.
  // allowDiskUse (review 12 I3): each column's $group holds one key per distinct value, at most 500 characters each (values are
  // truncated before grouping), so it stays under the 100 MB stage memory limit unless a column has well over 50,000 distinct long
  // values. MongoDB 6.0+ spills to disk by default anyway (allowDiskUseByDefault), so the flag only states the intent. Whether
  // Atlas Flex honours it is NOT verified; if a tier refuses to spill, that column fails alone (code 292 → retried column by
  // column in services/record-service.js, marked failed) rather than the whole request.
  // A server that refuses the OPTION itself (Atlas shared tiers have answered AtlasError 8000 naming allowDiskUse) would refuse
  // every request: the same aggregation is asked again once without it, within what is left of maxTimeMS, and this process stops
  // sending the option (one retry per call at most, never a loop). Any other error is thrown as before.
  async facets(boardId, pipeline, { maxTimeMS }) {
    const [first, ...rest] = pipeline;
    const stages = [{ $match: { boardId, ...first.$match } }, ...rest];
    const run = async (options) => (await this.collection.aggregate(stages, options).toArray())[0] || null;
    if (this.diskUseRefused) return run({ maxTimeMS });
    const started = Date.now();
    try { return await run({ maxTimeMS, allowDiskUse: true }); }
    catch (error) {
      if (!refusesDiskUse(error)) throw error;
      this.diskUseRefused = true;
      return run({ maxTimeMS: Math.max(1, maxTimeMS - (Date.now() - started)) });
    }
  }

  // One page for the token API (routes/external-api.js). Keyset pagination in an order other rows' changes can't disturb: by _id
  // (index board_id), or from updatedSince by updatedAt then _id (index board_updated, walked backwards).
  async listForExternalApi(boardId, { limit, byUpdated, updatedSince, after, filter, projection, maxTimeMS }) {
    const query = { boardId, ...filter };
    if (byUpdated) {
      query.updatedAt = { $gte: updatedSince };
      if (after) query.$or = [{ updatedAt: { $gt: after.updatedAt } }, { updatedAt: after.updatedAt, _id: { $gt: after.id } }];
    } else if (after) query._id = { $gt: after.id };
    const sort = byUpdated ? { updatedAt: 1, _id: 1 } : { _id: 1 };
    const items = await this.collection.find(query, { sort, limit: limit + 1, batchSize: limit + 1, maxTimeMS, ...(projection ? { projection } : {}) }).toArray();
    return { items: items.slice(0, limit), hasMore: items.length > limit };
  }

  // A filtered, ordered page of one board (domain/record-filter.js builds query and after). Bounded by limit and maxTimeMS.
  async listFiltered(boardId, { query, sort, collation, limit, maxTimeMS }) {
    const items = await this.collection.find({ boardId, ...query }, { sort, limit: limit + 1, batchSize: limit + 1, maxTimeMS, ...(collation ? { collation } : {}) }).toArray();
    return { items: items.slice(0, limit), hasMore: items.length > limit };
  }

  // The same, sorted by a column, which needs each row's sort value worked out (domain/record-filter.js). Returns the last row's
  // sort values too, for the next page's cursor; the rows themselves come back as stored.
  async listByColumn(boardId, { query, stages, sortField, collation, limit, maxTimeMS }) {
    const rows = await this.collection.aggregate([{ $match: { boardId, ...query } }, ...stages, { $limit: limit + 1 }], { maxTimeMS, batchSize: limit + 1, allowDiskUse: true, ...(collation ? { collation } : {}) }).toArray();
    const items = rows.slice(0, limit), lastSort = items.at(-1)?.[sortField] ?? null;
    for (const row of items) delete row[sortField];
    return { items, hasMore: rows.length > limit, lastSort };
  }

  // Matching records of one board, in total and per group.
  async countFiltered(boardId, { query, maxTimeMS }) {
    const rows = await this.collection.aggregate([{ $match: { boardId, ...query } }, { $group: { _id: "$groupId", n: { $sum: 1 } } }], { maxTimeMS }).toArray();
    return { total: rows.reduce((sum, r) => sum + r.n, 0), groups: Object.fromEntries(rows.map((r) => [r._id ?? "", r.n])) };
  }

  // New records go first, like the frontend (which adds new rows to the top).
  // Global search: non-archived records matching any clause ({ boardId, $or: [field regexes] } per board), only the
  // projected fields, at most `limit` documents, and never running longer than maxTimeMS on the server.
  searchText(clauses, { projection, limit, maxTimeMS }) {
    return this.collection.find({ archived: false, $or: clauses }, { projection, limit, maxTimeMS }).toArray();
  }

  // Command Center search: the same per-board clauses, newest-updated first with a stable _id tie-break. Each board
  // branch walks its board_updated index ({ boardId, updatedAt: -1, _id: -1 }), so the server merges already-sorted
  // branches and stops after `limit` documents.
  searchPage(clauses, { projection, limit, maxTimeMS }) {
    return this.collection.find({ archived: false, $or: clauses }, { projection, sort: { updatedAt: -1, _id: -1 }, limit, maxTimeMS }).toArray();
  }

  // The given records with only the projected fields (search results from the index), bounded by maxTimeMS.
  byIds(ids, { projection, maxTimeMS }) {
    return this.collection.find({ _id: { $in: ids } }, { projection, limit: ids.length, maxTimeMS }).toArray();
  }

  // Item names (and the fields needed to check access) of the given records, at most 200.
  titles(ids) {
    return this.collection.find({ _id: { $in: ids.slice(0, 200) } }, { projection: { _id: 1, boardId: 1, workspaceId: 1, archived: 1, "values.serial": 1 }, limit: 200 }).toArray();
  }

  async firstPosition(boardId) {
    const first = await this.collection.findOne({ boardId }, { sort: { position: 1 }, projection: { position: 1 }, maxTimeMS: 5000 });
    return first ? first.position - 1000 : 0;
  }

  async countInGroups(boardId, groupIds) {
    if (!groupIds.length) return 0;
    return this.collection.countDocuments({ boardId, groupId: { $in: groupIds } }, { maxTimeMS: 10000 });
  }

  // Every record of one board, in board order (schema changes rewrite them all). Board-scoped by ObjectId.
  listAllForBoard(boardId, { session } = {}) {
    return this.collection.find({ boardId: scopedId(boardId, "boardId") }, { sort: { position: 1, _id: 1 }, session }).toArray();
  }

  // Every record of one board, archived ones included (a type change must account for all of them).
  countAllForBoard(boardId, { session } = {}) {
    return this.collection.countDocuments({ boardId: scopedId(boardId, "boardId") }, { session });
  }

  // One column's stored values for every record of a board, as a cursor (read with next()): projection on that column
  // only, in _id order, so a full-board check never loads whole records. key: an existing, validated column key.
  // One column of every record of a board (column type conversion scans). Bounded in time on the server (maxTimeMS).
  columnValues(boardId, key, { session, maxTimeMS = 20000 } = {}) {
    return this.collection.find({ boardId: scopedId(boardId, "boardId") }, { projection: { _id: 1, [`values.${key}`]: 1 }, sort: { _id: 1 }, batchSize: 1000, maxTimeMS, session });
  }

  findManyInBoard(boardId, ids, { session } = {}) {
    return this.collection.find({ boardId: scopedId(boardId, "boardId"), _id: { $in: ids } }, { session }).toArray();
  }

  async countActive(boardId) { return this.collection.countDocuments({ boardId, archived: false }, { maxTimeMS: 10000 }); }

  // Records by their IDs, from one board only (Connect and Mirror columns, services/related-service.js). Served by the _id
  // index; projection keeps it to the fields asked for.
  async findByIds(boardId, ids, { projection, maxTimeMS } = {}) {
    if (!ids.length) return [];
    return this.collection.find({ _id: { $in: ids }, boardId }, { ...(projection ? { projection } : {}), ...(maxTimeMS ? { maxTimeMS } : {}) }).toArray();
  }

  // Batched per-record updates. Every operation is filtered by _id AND boardId (and version when given), and only
  // uses update documents built by the services. Returns the number of matched documents.
  async bulkUpdate(updates, { session } = {}) {
    let matched = 0;
    for (let i = 0; i < updates.length; i += 1000) {
      const ops = updates.slice(i, i + 1000).map(({ filter, update }) => ({ updateOne: { filter, update } }));
      matched += (await this.collection.bulkWrite(ops, { ordered: true, session })).matchedCount;
    }
    return matched;
  }

  async bulkDelete(filters, { session } = {}) {
    let deleted = 0;
    for (let i = 0; i < filters.length; i += 1000) {
      const ops = filters.slice(i, i + 1000).map((filter) => ({ deleteOne: { filter } }));
      deleted += (await this.collection.bulkWrite(ops, { ordered: true, session })).deletedCount;
    }
    return deleted;
  }

  // Moves every record of a board to another group (or none). Board-scoped.
  async moveGroup(boardId, fromGroupId, toGroupId, { session, actorId, now }) {
    const { modifiedCount } = await this.collection.updateMany({ boardId: scopedId(boardId, "boardId"), groupId: fromGroupId }, { $set: { groupId: toGroupId, updatedBy: actorId, updatedAt: now }, $inc: { version: 1 } }, { session });
    return modifiedCount;
  }

  async setWorkspaceForBoard(boardId, workspaceId, { session }) {
    const { modifiedCount } = await this.collection.updateMany({ boardId: scopedId(boardId, "boardId") }, { $set: { workspaceId } }, { session });
    return modifiedCount;
  }

  // Corrects the copied workspaceId of the given records of one board (services/board-workspace-sync.js). Idempotent.
  async alignWorkspace(boardId, ids, workspaceId, { session } = {}) {
    if (!ids.length) return 0;
    const { modifiedCount } = await this.collection.updateMany({ _id: { $in: ids }, boardId: scopedId(boardId, "boardId"), workspaceId: { $ne: workspaceId } }, { $set: { workspaceId } }, { session });
    return modifiedCount;
  }

  async deleteByBoard(boardId, { session } = {}) {
    const { deletedCount } = await this.collection.deleteMany({ boardId: scopedId(boardId, "boardId") }, { session });
    return deletedCount;
  }

  async deleteByWorkspace(workspaceId, { session } = {}) {
    const { deletedCount } = await this.collection.deleteMany({ workspaceId: scopedId(workspaceId, "workspaceId") }, { session });
    return deletedCount;
  }
}

module.exports = { RecordRepository, refusesDiskUse };
