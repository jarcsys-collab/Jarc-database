// Records: always on an existing board, and always in that board's workspace (workspaceId is copied from the board,
// never taken from the request). Updates and deletes are version checked: a stale expectedVersion gets 409.
// The copy can lag a board move made at the same moment (P4-0): creates read the board again after writing and correct
// what they wrote (board-workspace-sync.js), and activity entries and responses always use the board's workspace.
const { ObjectId } = require("mongodb");
const { settleRecords } = require("./board-workspace-sync");
const validate = require("../validation/resources");
const { applyVersionedUpdate } = require("../repositories/mongo/base-repository");
const { notFound, conflict, missingOrStale, activityEntry, appendActivity } = require("./shared");
const { sameValue, valueList, USER_REF } = require("../domain/board-schema");

const { ApiError } = require("../middleware/errors");
const recordFilter = require("../domain/record-filter");

const FILTER_TIME_MS = 10000;
const filterTimedOut = (error) => (error?.code === 50 || error?.codeName === "MaxTimeMSExpired" ? new ApiError(503, "FILTER_TIMEOUT", "This filter took too long. Try narrowing it.") : error);

class RecordService {
  // recordLinks: the RecordLinkService (relations/record-links.js), attached by createApp ONLY while JARC_FEATURE_CONNECT_BOARDS is
  // on (data-layer attachRecordLinks). null (the switch off): every delete path below is exactly as before.
  constructor({ repos, connection, logger, searchIndex = null, recordLinks = null }) { Object.assign(this, { repos, connection, logger, searchIndex, recordLinks }); }

  // People cells may only name real, active JARC users ("user:<id>") who may be assigned in this workspace:
  // { everyone: true } (development_shared) → any active user; otherwise → the workspace's active members.
  // Anything else is refused before writing. Without a rule (internal callers), members only — the strict default.
  async checkPeople(board, valueSets, { everyone = false } = {}) {
    const keys = board.columns.filter((c) => c.type === "owner").map((c) => c.key);
    const refs = [...new Set(valueSets.flatMap((values) => keys.flatMap((k) => valueList(values?.[k]))).filter((v) => USER_REF.test(v)))];
    if (!refs.length) return;
    const users = await this.repos.users.findByIds(refs.map((r) => new ObjectId(r.slice(5))));
    let eligible = users.filter((u) => u.status === "active");
    if (!everyone) {
      const members = new Set((await this.repos.memberships.listByWorkspace(board.workspaceId)).filter((m) => m.status === "active").map((m) => m.userId.toHexString()));
      eligible = eligible.filter((u) => members.has(u._id.toHexString()));
    }
    const active = new Set(eligible.map((u) => `user:${u._id.toHexString()}`));
    const unknown = refs.filter((r) => !active.has(r));
    if (unknown.length) throw new ApiError(400, "VALIDATION_ERROR", "A People value names someone who can't be assigned in this workspace.", { unknown: unknown.length });
  }

  async board(boardId) {
    const board = await this.repos.boards.findById(boardId);
    if (!board) throw notFound("board");
    return board;
  }

  // reading: { me, restricted } — restricted: the Connect / Mirror keys this reader can't open (filters on them are refused); me: the reader as "user:<id>", from the authenticated session (routes/resources.js), for "@me" conditions.
  async list(boardId, query, reading = {}) {
    const board = await this.board(boardId);
    const parsed = validate.recordListQuery(query, board);
    if (parsed.filtered) return this.listFiltered(board, parsed, reading);
    const { limit, sort, filter, after } = parsed;
    const page = await this.repos.records.listPage(boardId, { sort, limit, after, filter });
    const last = page.items.at(-1);
    return { items: page.items, limit, nextCursor: page.hasMore ? validate.encodeCursor(sort, last[sort.field], last._id) : null };
  }

  // The conditions as query parts. Text search uses the search index when it is active; otherwise it reads the cells.
  async filterParts(board, { filter, also, q, archived }, reading = {}) {
    // reading.restricted: Connect / Mirror keys this reader can't open (routes/resources.js, restrictedFor). Refused before any query.
    recordFilter.refuseRestricted([filter, also], board, reading.restricted);
    const parts = [{ archived }], ctx = { me: reading.me || null }; // today: decided once per request, in recordFilter.TIME_ZONE
    if (filter) parts.push(recordFilter.filterQuery(filter, board, ctx));
    if (also) parts.push(recordFilter.filterQuery(also, board, ctx));
    if (q) {
      const { searchableKeys } = require("./record-search-index");
      const live = { $or: searchableKeys(board).map((k) => ({ [`values.${k}`]: { $regex: recordFilter.escapeRegex(q), $options: "i" } })) };
      // From the index: only its matching IDs, and each must still match in the live record (a stale entry is never shown).
      if (this.searchIndex?.active) parts.push({ _id: { $in: await this.searchIndex.boardIds(board._id, recordFilter.escapeRegex(q.toLowerCase()), { maxTimeMS: FILTER_TIME_MS, archived }) } }, live);
      else parts.push(live);
    }
    return parts;
  }

  // Every record of the board is considered, not only those a browser has loaded.
  async listFiltered(board, { limit, filtered: { filter, also, q, orderBy, archived, after, groupId } }, reading = {}) {
    const parts = await this.filterParts(board, { filter, also, q, archived }, reading);
    if (groupId !== undefined) parts.push({ groupId });
    const byColumn = orderBy.some((s) => s.path.startsWith("values."));
    if (byColumn) {
      const stages = recordFilter.columnSortStages(orderBy, after ? { values: after.values, oid: new ObjectId(after.id) } : null);
      try {
        const page = await this.repos.records.listByColumn(board._id, { query: { $and: parts }, stages, sortField: recordFilter.SORT_FIELD, collation: recordFilter.COLLATION, limit, maxTimeMS: FILTER_TIME_MS });
        return { items: page.items, limit, nextCursor: page.hasMore ? recordFilter.encodeCursor(orderBy, page.items.at(-1), page.lastSort) : null };
      } catch (error) { throw filterTimedOut(error); }
    }
    if (after) parts.push(recordFilter.afterQuery(orderBy, after.values, new ObjectId(after.id)));
    const sort = Object.fromEntries([...orderBy.map((s) => [s.path, s.dir === "desc" ? -1 : 1]), ["_id", orderBy.at(-1).dir === "desc" ? -1 : 1]]);
    try {
      const page = await this.repos.records.listFiltered(board._id, { query: { $and: parts }, sort, limit, maxTimeMS: FILTER_TIME_MS });
      return { items: page.items, limit, nextCursor: page.hasMore ? recordFilter.encodeCursor(orderBy, page.items.at(-1)) : null };
    } catch (error) { throw filterTimedOut(error); }
  }

  async count(boardId, query, reading = {}) {
    const board = await this.board(boardId);
    const parts = await this.filterParts(board, validate.recordCountQuery(query, board), reading);
    try { return await this.repos.records.countFiltered(boardId, { query: { $and: parts }, maxTimeMS: FILTER_TIME_MS }); }
    catch (error) { throw filterTimedOut(error); }
  }

  async exists(id) { return Boolean(await this.repos.records.findById(id)); }

  async get(id) {
    const record = await this.repos.records.findById(id);
    if (!record) throw notFound("record");
    return record;
  }

  // If the board is deleted while the record is being written, the record is removed again (the board delete also
  // sweeps after committing), so a record never outlives its board.
  // linking: { links, report } (C3.1-1). links: the RecordLinkService single relationship writer, passed by the routes ONLY while
  // Connect is on and the record link index is ready; report: an object that receives { dropped }. When the write carries a
  // Connect key, the cell and its link index rows are written in ONE transaction (links.stageCells → write → links.syncRecords).
  // Without links, or when no Connect key is written, nothing differs from before (no transaction added, the link index untouched).
  async create(boardId, raw, actor, people, { links = null, report = null } = {}) {
    const board = await this.board(boardId);
    const input = validate.recordCreate(raw, board);
    await this.checkPeople(board, [input.values], people);
    const now = new Date();
    const doc = {
      _id: new ObjectId(), workspaceId: board.workspaceId, boardId, values: input.values, groupId: input.groupId,
      position: input.position ?? await this.repos.records.firstPosition(boardId), archived: input.archived, pinned: input.pinned,
      createdBy: actor.userId, updatedBy: actor.userId, createdAt: now, updatedAt: now, version: 1
    };
    if (links?.touches(board, [doc.values], { create: true })) {
      await links.onBoard(boardId, () => this.connection.withTransaction(async (session) => {
        const staged = await links.stageCells(board, [{ recordId: doc._id, values: doc.values, current: null }], { session });
        await this.repos.records.insert(doc, { session });
        await links.syncRecords(board, [doc], { session });
        if (report) report.dropped = staged.dropped;
      }));
    } else await this.repos.records.insert(doc);
    // Read the board again: gone → remove the record; moved meanwhile → this record follows it.
    const current = await settleRecords(this.repos, boardId, doc.workspaceId, [doc._id]);
    if (!current) {
      // Connect on (review 30 M-1): through the cleanup, so the rows this create wrote never outlive it (the board job's outbound
      // phase may already have run). Off: exactly as before.
      if (this.recordLinks) await this.recordLinks.deleteRecords(boardId, [doc._id], { actor, versions: new Map([[doc._id.toHexString(), 1]]) });
      else await this.repos.records.deleteVersioned(doc._id, 1);
      throw notFound("board");
    }
    doc.workspaceId = current.workspaceId;
    await appendActivity(this.repos.activities, this.logger, activityEntry({ workspaceId: doc.workspaceId, boardId, recordId: doc._id, actorUserId: actor.userId, actorName: actor.displayName, action: "record.created", entityType: "record", entityId: doc._id, now }));
    this.searchIndex?.refresh(boardId, [doc._id]);
    return doc;
  }

  // Partial update: only the values sent are changed ($set on values.<column key>), with $inc on version, matched on
  // _id AND expectedVersion in one atomic operation.
  // linking: { links, report } as for create. With a Connect key (and links): ONE transaction holding the stored-value read, the
  // guard, the single versioned write (one version bump), the rows and the activity entry. Otherwise exactly as before.
  async update(id, raw, actor, people, { links = null, report = null } = {}) {
    const record = await this.get(id);
    const board = await this.board(record.boardId);
    const { expectedVersion, change } = validate.recordPatch(raw, board);
    await this.checkPeople(board, [change.values], people);
    const linked = Boolean(links?.touches(board, [change.values]));
    const write = async (session) => {
      if (linked) {
        const current = await this.repos.records.findById(id, { session });
        if (!current) throw notFound("record");
        if (current.version !== expectedVersion) throw conflict("record", current);
        const staged = await links.stageCells(board, [{ recordId: id, values: change.values, current: current.values || {} }], { session });
        if (report) report.dropped = staged.dropped;
      }
      const now = new Date();
      const set = { updatedBy: actor.userId, updatedAt: now };
      for (const [key, value] of Object.entries(change.values || {})) set[`values.${key}`] = value; // validated column keys
      for (const field of ["groupId", "position", "archived", "pinned"]) if (change[field] !== undefined) set[field] = change[field];
      const before = await this.repos.records.updateVersioned(id, expectedVersion, set, session ? { session } : undefined);
      if (!before) throw await missingOrStale(this.repos.records, id, "record");
      const after = { ...applyVersionedUpdate(before, set), workspaceId: board.workspaceId };
      const changes = [
        ...Object.entries(change.values || {}).filter(([key, value]) => !sameValue(before.values[key], value)).map(([key, value]) => ({ field: `values.${key}`, from: before.values[key] ?? null, to: value })),
        ...["groupId", "position", "archived", "pinned"].filter((f) => change[f] !== undefined && before[f] !== change[f]).map((f) => ({ field: f, from: before[f] ?? null, to: change[f] }))
      ];
      const entry = activityEntry({ workspaceId: board.workspaceId, boardId: record.boardId, recordId: id, actorUserId: actor.userId, actorName: actor.displayName, action: "record.updated", entityType: "record", entityId: id, changes, now });
      if (linked) { await links.syncRecords(board, [after], { session }); await this.repos.activities.append(entry, { session }); }
      return { after, entry };
    };
    const { after, entry } = linked ? await links.onBoard(record.boardId, () => this.connection.withTransaction(write)) : await write(undefined);
    if (!linked) await appendActivity(this.repos.activities, this.logger, entry);
    this.searchIndex?.refresh(record.boardId, [id]);
    return after;
  }

  // Connect on (recordLinks attached, doc 25 §19.4 row 1): the delete, the link cleanup (its ID pulled from every source cell + the
  // rows, ≤ the immediate limit, else one durable job) and the record.deleted entry run in ONE transaction. The probe for links is
  // the cleanup's own indexed read INSIDE that transaction, so a link saved concurrently either is seen or conflicts.
  // → { pulledByBoard? } (links pulled per source board, for the response; never returned to the client as is)
  async delete(id, expectedVersion, actor) {
    const record = await this.get(id);
    const entryFor = (board, now) => activityEntry({ workspaceId: board?.workspaceId ?? record.workspaceId, boardId: record.boardId, recordId: id, actorUserId: actor.userId, actorName: actor.displayName, action: "record.deleted", entityType: "record", entityId: id, summary: String(record.values?.serial ?? "").slice(0, 200), now });
    if (this.recordLinks) {
      const links = this.recordLinks;
      let result;
      try {
        // onDeletion: the deleting board and the source boards of its links, taken up front in ascending _id (G4 seam, review I-3).
        result = await links.onDeletion(record.boardId, [id], () => this.connection.withTransaction(async (session) => {
          const r = await this.recordLinks.deleteRecord(record.boardId, id, { expectedVersion, actor, session });
          const board = await this.repos.boards.workspaceOf(record.boardId, { session });
          await this.repos.activities.append(entryFor(board, new Date()), { session });
          return r;
        }));
      } catch (error) {
        if (error?.status === 404 && error?.code === "NOT_FOUND") throw await missingOrStale(this.repos.records, id, "record");
        throw error;
      }
      this.searchIndex?.refresh(record.boardId, [id]);
      return { pulledByBoard: result.pulledByBoard || new Map() };
    }
    if (!await this.repos.records.deleteVersioned(id, expectedVersion)) throw await missingOrStale(this.repos.records, id, "record");
    const board = await this.repos.boards.workspaceOf(record.boardId); // the entry goes to the board's workspace, not the copy's
    await appendActivity(this.repos.activities, this.logger, entryFor(board, new Date()));
    this.searchIndex?.refresh(record.boardId, [id]);
  }
}

// ---- Batch operations (Stage 11): CSV import, bulk edits, multi-delete, reorders and undo. Each batch is ONE
// transaction: every record is validated first, versions are checked for all of them, and either everything is
// written or nothing is. A stale version anywhere → 409 CONFLICT listing the records.
// linking: { links, report } as for create; with a Connect key the stage, the insert and the rows share the batch's transaction.
RecordService.prototype.createMany = async function createMany(boardId, raw, actor, people, { links = null, report = null } = {}) {
  const board = await this.board(boardId);
  const inputs = validate.recordBatchCreate(raw, board);
  await this.checkPeople(board, inputs.map((i) => i.values), people);
  const now = new Date();
  let next = await this.repos.records.firstPosition(boardId) - 1000 * (inputs.length + 1);
  const docs = inputs.map((input) => ({
    _id: new ObjectId(), workspaceId: board.workspaceId, boardId, values: input.values, groupId: input.groupId,
    position: input.position ?? (next += 1000), archived: input.archived, pinned: input.pinned,
    createdBy: actor.userId, updatedBy: actor.userId, createdAt: now, updatedAt: now, version: 1
  }));
  const linked = Boolean(links?.touches(board, docs.map((d) => d.values), { create: true }));
  const write = () => this.connection.withTransaction(async (session) => {
    if (linked) { const staged = await links.stageCells(board, docs.map((d) => ({ recordId: d._id, values: d.values, current: null })), { session }); if (report) report.dropped = staged.dropped; }
    await this.repos.records.insertMany(docs, { session });
    if (linked) await links.syncRecords(board, docs, { session });
    await this.repos.activities.append(activityEntry({ workspaceId: board.workspaceId, boardId, actorUserId: actor.userId, actorName: actor.displayName, action: "records.created", entityType: "board", entityId: boardId, summary: `Added ${docs.length} records`, now }), { session });
  });
  await (linked ? links.onBoard(boardId, write) : write());
  // Read the board again: gone → remove its records; moved meanwhile → these records follow it.
  const current = await settleRecords(this.repos, boardId, board.workspaceId, docs.map((d) => d._id));
  if (!current) {
    // Connect on (review 30 M-1): this batch's records go through the cleanup first (their rows with them); then the rest as before.
    if (this.recordLinks) await this.recordLinks.deleteRecords(boardId, docs.map((d) => d._id), { actor });
    await this.repos.records.deleteByBoard(boardId);
    throw notFound("board");
  }
  for (const d of docs) d.workspaceId = current.workspaceId;
  this.searchIndex?.refresh(boardId, docs.map((d) => d._id));
  return docs;
};

// Checks that every listed record exists on this board with the expected version. Missing records → 404 (or are
// skipped for deletes); stale versions → 409 with each record's current version.
async function checkVersions(repos, boardId, items, { session, skipMissing = false }) {
  const found = new Map((await repos.records.findManyInBoard(boardId, items.map((i) => i.id), { session })).map((r) => [r._id.toHexString(), r]));
  const missing = items.filter((i) => !found.has(i.id.toHexString()));
  if (missing.length && !skipMissing) throw new ApiError(404, "NOT_FOUND", `${missing.length} record(s) no longer exist.`, { missing: missing.map((i) => i.id.toHexString()) });
  const stale = items.filter((i) => found.has(i.id.toHexString()) && found.get(i.id.toHexString()).version !== i.expectedVersion);
  if (stale.length) throw new ApiError(409, "CONFLICT", "Some records were changed by someone else. Reload them and try again.", { conflicts: stale.map((i) => ({ id: i.id.toHexString(), currentVersion: found.get(i.id.toHexString()).version })) });
  return found;
}

// linking: { links, report } as for create; with a Connect key the stage (stored values from this transaction's own version
// check), the writes, the rows and the activity share the batch's transaction.
RecordService.prototype.updateMany = async function updateMany(boardId, raw, actor, people, { links = null, report = null } = {}) {
  const board = await this.board(boardId);
  const items = validate.recordBatchUpdate(raw, board);
  await this.checkPeople(board, items.map((i) => i.change.values), people);
  const now = new Date();
  const linked = Boolean(links?.touches(board, items.map((i) => i.change.values)));
  const write = () => this.connection.withTransaction(async (session) => {
    const found = await checkVersions(this.repos, boardId, items, { session });
    if (linked) { const staged = await links.stageCells(board, items.map((i) => ({ recordId: i.id, values: i.change.values, current: found.get(i.id.toHexString()).values || {} })), { session }); if (report) report.dropped = staged.dropped; }
    const entries = [];
    const updates = items.map(({ id, expectedVersion, change }) => {
      const before = found.get(id.toHexString());
      const set = { updatedBy: actor.userId, updatedAt: now };
      for (const [key, value] of Object.entries(change.values || {})) set[`values.${key}`] = value; // validated column keys
      for (const field of ["groupId", "position", "archived", "pinned"]) if (change[field] !== undefined) set[field] = change[field];
      const changes = [
        ...Object.entries(change.values || {}).filter(([k, v]) => !sameValue(before.values[k], v)).map(([k, v]) => ({ field: `values.${k}`, from: before.values[k] ?? null, to: v })),
        ...["groupId", "archived", "pinned"].filter((f) => change[f] !== undefined && before[f] !== change[f]).map((f) => ({ field: f, from: before[f] ?? null, to: change[f] }))
      ];
      if (changes.length) entries.push(activityEntry({ workspaceId: board.workspaceId, boardId, recordId: id, actorUserId: actor.userId, actorName: actor.displayName, action: "record.updated", entityType: "record", entityId: id, changes, now }));
      return { filter: { _id: id, boardId, version: expectedVersion }, update: { $set: set, $inc: { version: 1 } } };
    });
    const matched = await this.repos.records.bulkUpdate(updates, { session });
    if (matched !== items.length) throw new ApiError(409, "CONFLICT", "Some records were changed by someone else. Reload them and try again.");
    await this.repos.activities.appendMany(entries, { session });
    const after = new Map((await this.repos.records.findManyInBoard(boardId, items.map((i) => i.id), { session })).map((r) => [r._id.toHexString(), r]));
    if (linked) await links.syncRecords(board, [...after.values()], { session });
    return items.map((i) => after.get(i.id.toHexString()));
  });
  const updated = await (linked ? links.onBoard(boardId, write) : write());
  this.searchIndex?.refresh(boardId, items.map((i) => i.id));
  return updated;
};

// Records that are already gone are skipped, so repeating a delete is safe.
// Connect on (recordLinks attached, doc 25 §19.4 rows 2 / 8): the same transaction deletes through recordLinks.deleteRecords, which
// cleans every inbound link of the whole batch (≤ the immediate limit, else ONE records job) — also the browser's group delete with
// records and the originals of a record move. Off: exactly as before. The result gains pulledByBoard only while on (internal).
RecordService.prototype.deleteMany = async function deleteMany(boardId, raw, actor) {
  const board = await this.board(boardId);
  const items = validate.recordBatchDelete(raw);
  const now = new Date();
  const links = this.recordLinks;
  let pulledByBoard = null;
  const write = () => this.connection.withTransaction(async (session) => {
    const found = await checkVersions(this.repos, boardId, items, { session, skipMissing: true });
    const present = items.filter((i) => found.has(i.id.toHexString()));
    let deleted;
    if (links) {
      const r = await this.recordLinks.deleteRecords(boardId, present.map((i) => i.id), { session, actor, versions: new Map(present.map((i) => [i.id.toHexString(), i.expectedVersion])) });
      deleted = r.deleted; pulledByBoard = r.pulledByBoard;
    } else deleted = await this.repos.records.bulkDelete(present.map((i) => ({ _id: i.id, boardId, version: i.expectedVersion })), { session });
    if (deleted !== present.length) throw new ApiError(409, "CONFLICT", "Some records were changed by someone else. Reload them and try again.");
    await this.repos.activities.appendMany(present.map((i) => activityEntry({ workspaceId: board.workspaceId, boardId, recordId: i.id, actorUserId: actor.userId, actorName: actor.displayName, action: "record.deleted", entityType: "record", entityId: i.id, summary: String(found.get(i.id.toHexString()).values?.serial ?? "").slice(0, 200), now })), { session });
    return { deleted, alreadyDeleted: items.length - present.length };
  });
  const result = await (links ? links.onDeletion(boardId, items.map((i) => i.id), write) : write());
  this.searchIndex?.refresh(boardId, items.map((i) => i.id));
  if (links && pulledByBoard) Object.defineProperty(result, "pulledByBoard", { value: pulledByBoard, enumerable: false });
  return result;
};

module.exports = { RecordService };
