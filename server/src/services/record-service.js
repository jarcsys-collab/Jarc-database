// Records: always on an existing board, and always in that board's workspace (workspaceId is copied from the board,
// never taken from the request). Updates and deletes are version checked: a stale expectedVersion gets 409.
// The copy can lag a board move made at the same moment (P4-0): creates read the board again after writing and correct
// what they wrote (board-workspace-sync.js), and activity entries and responses always use the board's workspace.
const { ObjectId } = require("mongodb");
const { settleRecords } = require("./board-workspace-sync");
const validate = require("../validation/resources");
const { applyVersionedUpdate } = require("../repositories/mongo/base-repository");
const { notFound, missingOrStale, activityEntry, appendActivity } = require("./shared");
const { sameValue, valueList, USER_REF } = require("../domain/board-schema");

const { ApiError } = require("../middleware/errors");
const recordFilter = require("../domain/record-filter");
const recordFacets = require("../domain/record-facets");
const { FacetCache } = require("./facet-cache");
// Column conversion write guard (conversion/write-guard.js): a write naming a column that is being converted is refused
// (409 COLUMN_CONVERTING); every write that changes a column's data counts it on the board (columnMeta.<key>.writes) in the
// same transaction (O9); new records leave a converting column out (O10); the counter update is conditional on no lock and on the column
// definitions the write was validated against. No time fence on these paths (review 34 I1: identical to 197f2d9 without a
// conversion).
// Only columns a conversion could ever lock are counted (countedKeys), only cells a write really changes (changedKeys, with
// the record as read inside the transaction), and the board update comes LAST in each transaction so the board document is
// held for the shortest time (19-G4-GUARD-PERFORMANCE.md).
const { assertValuesWritable, prepareNewRecords, countColumnWrites, notePendingDefaults, createdKeys, countedKeys, changedKeys, onBoardQueue } = require("../conversion/write-guard");
const { writeMetrics } = require("../monitoring/write-metrics");
const { versionClause, versionAccepts } = require("../conversion/record-version");
// The raw create body with the converting columns taken care of (prepareNewRecords), and the validation option that goes with it.
function guardedCreate(board, raw, { many = false } = {}) {
  const items = many ? (Array.isArray(raw?.records) ? raw.records : null) : [raw];
  if (!items) return { raw, skipDefaults: null, deferred: [] };
  const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
  const prepared = prepareNewRecords(board, items.map((i) => (isObj(i) ? i.values : undefined)));
  if (!prepared.skipDefaults.size) return { raw, skipDefaults: null, deferred: [] };
  const next = items.map((i, n) => (isObj(i) && isObj(i.values) ? { ...i, values: prepared.valueSets[n] } : i));
  return { raw: many ? { ...raw, records: next } : next[0], skipDefaults: prepared.skipDefaults, deferred: prepared.deferred };
}

const FILTER_TIME_MS = 10000;
// Quick filter counts (T2): bounded tighter than a list, since the panel asks again as choices change.
const FACET_TIME_MS = 8000;
// Board search through the search index: at most this many matching IDs go into the query ($in); a broader search reads the cells
// instead (the same records, without a list of tens of thousands of IDs).
const SEARCH_IDS_MAX = 5000;
const isTimeout = (error) => error?.code === 50 || error?.codeName === "MaxTimeMSExpired";
const isDatabaseError = (error) => typeof error?.code === "number" && !(error instanceof ApiError);
// Quick counts that can't be computed (not a time-out): a clear 503, never a bare 500 (BSONObjectTooLarge is code 10334).
const facetError = (error) => (isTimeout(error) ? filterTimedOut(error) : isDatabaseError(error) ? new ApiError(503, "FACETS_UNAVAILABLE", "These counts couldn't be computed. Try fewer columns, or use Advanced filters.") : error);
const filterTimedOut = (error) => (error?.code === 50 || error?.codeName === "MaxTimeMSExpired" ? new ApiError(503, "FILTER_TIMEOUT", "This filter took too long. Try narrowing it.") : error);

class RecordService {
  constructor({ repos, connection, logger, searchIndex = null, facetCache = new FacetCache() }) { Object.assign(this, { repos, connection, logger, searchIndex, facetCache }); }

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
    let page;
    try { page = await this.repos.records.listPage(boardId, { sort, limit, after, filter, maxTimeMS: FILTER_TIME_MS }); } catch (error) { throw filterTimedOut(error); }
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
      const ids = this.searchIndex?.active ? await this.searchIndex.boardIds(board._id, recordFilter.escapeRegex(q.toLowerCase()), { maxTimeMS: FILTER_TIME_MS, archived, limit: SEARCH_IDS_MAX + 1 }) : null;
      if (ids && ids.length <= SEARCH_IDS_MAX) parts.push({ _id: { $in: ids } }, live);
      else parts.push(live);
    }
    return parts;
  }

  // Every record of the board is considered, not only those a browser has loaded.
  async listFiltered(board, { limit, filtered: { filter, also, q, orderBy, archived, after: cursorAfter, groupId, requested = null } }, reading = {}) {
    // A cursor from before a conversion paused or restored a sort by its column: the first page of the order used now, marked.
    const restarted = Boolean(cursorAfter?.restart), after = restarted ? null : cursorAfter, mark = restarted ? { restarted: true } : {};
    const parts = await this.filterParts(board, { filter, also, q, archived }, reading);
    if (groupId !== undefined) parts.push({ groupId });
    const byColumn = orderBy.some((s) => s.path.startsWith("values."));
    if (byColumn) {
      const stages = recordFilter.columnSortStages(orderBy, after ? { values: after.values, oid: new ObjectId(after.id) } : null);
      try {
        const page = await this.repos.records.listByColumn(board._id, { query: { $and: parts }, stages, sortField: recordFilter.SORT_FIELD, collation: recordFilter.COLLATION, limit, maxTimeMS: FILTER_TIME_MS });
        return { items: page.items, limit, nextCursor: page.hasMore ? recordFilter.encodeCursor(orderBy, page.items.at(-1), page.lastSort, requested) : null, ...mark };
      } catch (error) { throw filterTimedOut(error); }
    }
    if (after) parts.push(recordFilter.afterQuery(orderBy, after.values, new ObjectId(after.id)));
    const sort = Object.fromEntries([...orderBy.map((s) => [s.path, s.dir === "desc" ? -1 : 1]), ["_id", orderBy.at(-1).dir === "desc" ? -1 : 1]]);
    try {
      const page = await this.repos.records.listFiltered(board._id, { query: { $and: parts }, sort, limit, maxTimeMS: FILTER_TIME_MS });
      return { items: page.items, limit, nextCursor: page.hasMore ? recordFilter.encodeCursor(orderBy, page.items.at(-1), null, requested) : null, ...mark };
    } catch (error) { throw filterTimedOut(error); }
  }

  async count(boardId, query, reading = {}) {
    const board = await this.board(boardId);
    const parts = await this.filterParts(board, validate.recordCountQuery(query, board), reading);
    try { return await this.repos.records.countFiltered(boardId, { query: { $and: parts }, maxTimeMS: FILTER_TIME_MS }); }
    catch (error) { throw filterTimedOut(error); }
  }

  // Quick filter values with counts (domain/record-facets.js). reading: { me, restricted, scope } — scope: the reader's permission
  // scope as text (routes/resources.js), part of the cache key so readers with different permissions never share an entry.
  async facets(boardId, query, reading = {}) {
    const board = await this.board(boardId);
    const { columns, search, limit, filter, also, q, archived } = validate.recordFacetQuery(query, board);
    // A restricted column is a Connect / Mirror column, which facetKeys already refuses for everyone (with the same message).
    recordFilter.refuseRestricted([filter, also], board, reading.restricted);
    const today = recordFilter.dayIn(), ctx = { me: reading.me || null, today };
    const usesMe = [filter, also].some((f) => f && recordFilter.rulesIn(f).some((r) => (r.values || []).includes(recordFilter.ME)));
    const key = FacetCache.keyOf([String(board._id), board.version ?? null, columns.map((c) => c.key), filter, also, q, archived, search, limit, today, usesMe ? ctx.me : null, reading.scope ?? null]);
    // The board's change stamp is read BEFORE counting: a write that lands meanwhile changes it, so that answer is never reused.
    const stamp = await this.repos.activities.latestStamp(board._id);
    const cached = this.facetCache?.get(key, stamp);
    if (cached) return cached; // the answer never says it was cached: that would tell that someone with the same rights asked
    const searchParts = (await this.filterParts(board, { filter: null, also: null, q, archived }, reading)).slice(1);
    const run = (cols, maxTimeMS) => this.repos.records.facets(board._id, recordFacets.facetPipeline(board, cols, { filter, also, searchParts, archived }, { ctx, search, limit }), { maxTimeMS });
    // One budget for the whole request (review 12b-2): the first attempt and any column-by-column retry share FACET_TIME_MS.
    let doc, failed = [];
    const started = Date.now();
    try { doc = await run(columns, FACET_TIME_MS); }
    catch (error) {
      // A time-out is the whole request's (asking again column by column would only cost more). Any other database error (for
      // instance an answer over MongoDB's 16 MB document limit) is retried one column at a time within what is left of the
      // budget: a column that still fails is marked failed, and the others keep their counts (review 12 I2).
      if (isTimeout(error) || columns.length === 1 || !isDatabaseError(error)) throw facetError(error);
      this.logger?.warn?.("[facets] retrying column by column", { code: error.code ?? null, codeName: error.codeName ?? null, columns: columns.length });
      doc = {};
      for (const column of columns) {
        const left = FACET_TIME_MS - (Date.now() - started);
        if (left < 250) { failed.push(column.key); continue; }
        try { const one = await run([column], left); doc[column.key] = one?.[column.key] || []; if (!doc[recordFacets.TOTAL]) doc[recordFacets.TOTAL] = one?.[recordFacets.TOTAL]; }
        catch (e) { if (isTimeout(e)) throw facetError(e); failed.push(column.key); }
      }
      if (failed.length === columns.length) throw facetError(error);
    }
    const value = { ...recordFacets.facetResult(board, columns, doc, { limit }), today };
    for (const key of failed) value.facets[key] = { values: [], more: false, failed: true };
    if (!failed.length) this.facetCache?.set(key, { boardId: board._id, stamp, value }); // a partial answer is asked again next time
    return value;
  }

  async exists(id) { return Boolean(await this.repos.records.findById(id)); }

  async get(id) {
    const record = await this.repos.records.findById(id);
    if (!record) throw notFound("record");
    return record;
  }

  // If the board is deleted while the record is being written, the record is removed again (the board delete also
  // sweeps after committing), so a record never outlives its board.
  // id: an optional pre-assigned ObjectId (only the external API passes it: services/api-idempotency-service.js reserves it
  // with the Idempotency-Key, so MongoDB's _id uniqueness refuses a second record for the same key). Omitted → a new one.
  async create(boardId, raw, actor, people, options = {}) {
    return writeMetrics.timed("write.record", "create", () => this.createOne(boardId, raw, actor, people, options));
  }
  async createOne(boardId, raw, actor, people, { id } = {}) {
    if (id !== undefined && !(id instanceof ObjectId)) throw new TypeError("A pre-assigned record id must be an ObjectId.");
    const board = await this.board(boardId);
    const guard = guardedCreate(board, raw);
    const input = validate.recordCreate(guard.raw, board, { skipDefaults: guard.skipDefaults });
    await this.checkPeople(board, [input.values], people);
    const now = new Date();
    const doc = {
      _id: id ?? new ObjectId(), workspaceId: board.workspaceId, boardId, values: input.values, groupId: input.groupId,
      position: input.position ?? await this.repos.records.firstPosition(boardId), archived: input.archived, pinned: input.pinned,
      createdBy: actor.userId, updatedBy: actor.userId, createdAt: now, updatedAt: now, version: 1
    };
    await this.insertCounted([doc], { boardId, board, deferred: guard.deferred });
    // Read the board again: gone → remove the record; moved meanwhile → this record follows it.
    const current = await settleRecords(this.repos, boardId, doc.workspaceId, [doc._id]);
    if (!current) {
      await this.repos.records.deleteVersioned(doc._id, 1);
      throw notFound("board");
    }
    doc.workspaceId = current.workspaceId;
    await appendActivity(this.repos.activities, this.logger, activityEntry({ workspaceId: doc.workspaceId, boardId, recordId: doc._id, actorUserId: actor.userId, actorName: actor.displayName, action: "record.created", entityType: "record", entityId: doc._id, now }));
    this.facetCache?.invalidate(boardId);
    this.searchIndex?.refresh(boardId, [doc._id]);
    return doc;
  }

  // Inserts new records in one short transaction: the inserts, `also` (e.g. the activity entry), the note on a conversion
  // job for records whose converting column has a default (O10), and last the column write counts of the convertible
  // columns they give a value (O9; conditional on no lock and on the column definitions they were validated against, so a
  // lock or a published conversion meanwhile refuses all). No time fence (review 34 I1): with no conversion, a slow create
  // succeeds exactly as before G4.
  async insertCounted(docs, { session: outer = null, also = null, boardId = docs[0].boardId, deferred = [], board = null } = {}) {
    const db = this.connection?.db;
    const keys = createdKeys(docs.map((d) => d.values));
    const run = async (session) => {
      await this.repos.records.insertMany(docs, { session });
      if (also) await also(session);
      if (deferred.length) await notePendingDefaults(db, deferred, docs.map((d) => d._id), { session });
      await countColumnWrites(db, boardId, board ? countedKeys(board, keys) : keys, { session, validatedOn: board });
    };
    if (outer) return run(outer);
    // Creates that count a column queue per board in this process (write-guard onBoardQueue: fewer WriteConflict retries).
    if ((board ? countedKeys(board, keys) : keys).length) return onBoardQueue(boardId, () => this.connection.withTransaction(run, { metric: "record" }), { source: "record" });
    return this.connection.withTransaction(run, { metric: "record" });
  }

  async update(id, raw, actor, people) { return writeMetrics.timed("write.record", "update", () => this.updateOne(id, raw, actor, people)); }
  async updateOne(id, raw, actor, people) {
    const record = await this.get(id);
    const board = await this.board(record.boardId);
    const { expectedVersion, change } = validate.recordPatch(raw, board);
    assertValuesWritable(board, [change.values]);
    await this.checkPeople(board, [change.values], people);
    const now = new Date();
    const set = { updatedBy: actor.userId, updatedAt: now };
    for (const [key, value] of Object.entries(change.values || {})) set[`values.${key}`] = value; // validated column keys
    for (const field of ["groupId", "position", "archived", "pinned"]) if (change[field] !== undefined) set[field] = change[field];
    const keys = countedKeys(board, Object.keys(change.values || {}));
    // A change of values in a convertible column: one transaction — the versioned record update, then the write count of the
    // cells it really changed (O9; conditional on no lock and on the definitions validated against, so a lock or a published
    // conversion meanwhile aborts the whole write with 409). A cell written with its current value changes nothing and is
    // not counted. Group moves, reorders, archive, pin and values of never-convertible columns (the Item name, Group, Files,
    // Connect, Mirror): one conditional update exactly as before G4. No time fence on either (review 34 I1).
    const before = keys.length
      ? await onBoardQueue(record.boardId, () => this.connection.withTransaction(async (session) => {
        const prior = await this.repos.records.updateVersioned(id, expectedVersion, set, { session, keys: Object.keys(change.values || {}) });
        if (prior) await countColumnWrites(this.connection.db, record.boardId, changedKeys(board, prior, change.values), { session, validatedOn: board });
        return prior;
      }, { metric: "record" }), { source: "record" })
      : await this.repos.records.updateVersioned(id, expectedVersion, set, { keys: Object.keys(change.values || {}) });
    if (!before) throw await missingOrStale(this.repos.records, id, "record");
    const after = { ...applyVersionedUpdate(before, set), workspaceId: board.workspaceId };
    const changes = [
      ...Object.entries(change.values || {}).filter(([key, value]) => !sameValue(before.values[key], value)).map(([key, value]) => ({ field: `values.${key}`, from: before.values[key] ?? null, to: value })),
      ...["groupId", "position", "archived", "pinned"].filter((f) => change[f] !== undefined && before[f] !== change[f]).map((f) => ({ field: f, from: before[f] ?? null, to: change[f] }))
    ];
    await appendActivity(this.repos.activities, this.logger, activityEntry({ workspaceId: board.workspaceId, boardId: record.boardId, recordId: id, actorUserId: actor.userId, actorName: actor.displayName, action: "record.updated", entityType: "record", entityId: id, changes, now }));
    this.facetCache?.invalidate(record.boardId);
    this.searchIndex?.refresh(record.boardId, [id]);
    return after;
  }

  async delete(id, expectedVersion, actor) {
    const record = await this.get(id);
    if (!await this.repos.records.deleteVersioned(id, expectedVersion)) throw await missingOrStale(this.repos.records, id, "record");
    const board = await this.repos.boards.workspaceOf(record.boardId); // the entry goes to the board's workspace, not the copy's
    await appendActivity(this.repos.activities, this.logger, activityEntry({ workspaceId: board?.workspaceId ?? record.workspaceId, boardId: record.boardId, recordId: id, actorUserId: actor.userId, actorName: actor.displayName, action: "record.deleted", entityType: "record", entityId: id, summary: String(record.values?.serial ?? "").slice(0, 200), now: new Date() }));
    this.facetCache?.invalidate(record.boardId);
    this.searchIndex?.refresh(record.boardId, [id]);
  }
}

// ---- Batch operations (Stage 11): CSV import, bulk edits, multi-delete, reorders and undo. Each batch is ONE
// transaction: every record is validated first, versions are checked for all of them, and either everything is
// written or nothing is. A stale version anywhere → 409 CONFLICT listing the records.
RecordService.prototype.createMany = function createMany(boardId, raw, actor, people) { return writeMetrics.timed("write.batch", "create", () => this.createManyNow(boardId, raw, actor, people)); };
RecordService.prototype.createManyNow = async function createManyNow(boardId, raw, actor, people) {
  const board = await this.board(boardId);
  const guard = guardedCreate(board, raw, { many: true });
  const inputs = validate.recordBatchCreate(guard.raw, board, { skipDefaults: guard.skipDefaults });
  await this.checkPeople(board, inputs.map((i) => i.values), people);
  const now = new Date();
  let next = await this.repos.records.firstPosition(boardId) - 1000 * (inputs.length + 1);
  const docs = inputs.map((input) => ({
    _id: new ObjectId(), workspaceId: board.workspaceId, boardId, values: input.values, groupId: input.groupId,
    position: input.position ?? (next += 1000), archived: input.archived, pinned: input.pinned,
    createdBy: actor.userId, updatedBy: actor.userId, createdAt: now, updatedAt: now, version: 1
  }));
  const counted = countedKeys(board, createdKeys(docs.map((d) => d.values))).length > 0;
  const insert = () => this.connection.withTransaction(async (session) => {
    await this.insertCounted(docs, { session, boardId, board, deferred: guard.deferred, also: (s) => this.repos.activities.append(activityEntry({ workspaceId: board.workspaceId, boardId, actorUserId: actor.userId, actorName: actor.displayName, action: "records.created", entityType: "board", entityId: boardId, summary: `Added ${docs.length} records`, now }), { session: s }) });
  }, { metric: "batch" });
  await (counted ? onBoardQueue(boardId, insert, { source: "batch" }) : insert());
  // Read the board again: gone → remove its records; moved meanwhile → these records follow it.
  const current = await settleRecords(this.repos, boardId, board.workspaceId, docs.map((d) => d._id));
  if (!current) { await this.repos.records.deleteByBoard(boardId); throw notFound("board"); }
  for (const d of docs) d.workspaceId = current.workspaceId;
  this.searchIndex?.refresh(boardId, docs.map((d) => d._id));
  this.facetCache?.invalidate(boardId); // Quick counts of this board are asked again (the change stamp would also tell)
  return docs;
};

// Checks that every listed record exists on this board with the expected version. Missing records → 404 (or are
// skipped for deletes); stale versions → 409 with each record's current version.
async function checkVersions(repos, boardId, items, { session, skipMissing = false }) {
  const found = new Map((await repos.records.findManyInBoard(boardId, items.map((i) => i.id), { session })).map((r) => [r._id.toHexString(), r]));
  const missing = items.filter((i) => !found.has(i.id.toHexString()));
  if (missing.length && !skipMissing) throw new ApiError(404, "NOT_FOUND", `${missing.length} record(s) no longer exist.`, { missing: missing.map((i) => i.id.toHexString()) });
  // A version moved on only by conversion writes to other columns is not stale (conversion/record-version.js).
  const stale = items.filter((i) => found.has(i.id.toHexString()) && !versionAccepts(found.get(i.id.toHexString()), i.expectedVersion, Object.keys(i.change?.values || {})));
  if (stale.length) throw new ApiError(409, "CONFLICT", "Some records were changed by someone else. Reload them and try again.", { conflicts: stale.map((i) => ({ id: i.id.toHexString(), currentVersion: found.get(i.id.toHexString()).version })) });
  return found;
}

RecordService.prototype.updateMany = function updateMany(boardId, raw, actor, people) { return writeMetrics.timed("write.batch", "update", () => this.updateManyNow(boardId, raw, actor, people)); };
RecordService.prototype.updateManyNow = async function updateManyNow(boardId, raw, actor, people) {
  const board = await this.board(boardId);
  const items = validate.recordBatchUpdate(raw, board);
  assertValuesWritable(board, items.map((i) => i.change.values));
  await this.checkPeople(board, items.map((i) => i.change.values), people);
  const now = new Date();
  const counted = items.some((i) => countedKeys(board, Object.keys(i.change.values || {})).length);
  const updated = await (counted ? (fn) => onBoardQueue(boardId, fn, { source: "batch" }) : (fn) => fn())(() => this.connection.withTransaction(async (session) => {
    const found = await checkVersions(this.repos, boardId, items, { session });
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
      return { filter: { _id: id, boardId, ...versionClause(expectedVersion, Object.keys(change.values || {})) }, update: { $set: set, $inc: { version: 1 } } };
    });
    // Activity entries, the versioned record writes, then the column write counts of the cells really changed (the records
    // as read in this transaction; conditional on no lock and on the definitions validated against) — the board document is
    // held for the shortest time. No time fence (review 34 I1).
    await this.repos.activities.appendMany(entries, { session });
    const matched = await this.repos.records.bulkUpdate(updates, { session });
    if (matched !== items.length) throw new ApiError(409, "CONFLICT", "Some records were changed by someone else. Reload them and try again.");
    await countColumnWrites(this.connection.db, boardId, items.flatMap((i) => changedKeys(board, found.get(i.id.toHexString()), i.change.values)), { session, validatedOn: board });
    const after = new Map((await this.repos.records.findManyInBoard(boardId, items.map((i) => i.id), { session })).map((r) => [r._id.toHexString(), r]));
    return items.map((i) => after.get(i.id.toHexString()));
  }, { metric: "batch" }));
  this.searchIndex?.refresh(boardId, items.map((i) => i.id));
  this.facetCache?.invalidate(boardId); // Quick counts of this board are asked again (the change stamp would also tell)
  return updated;
};

// Records that are already gone are skipped, so repeating a delete is safe.
RecordService.prototype.deleteMany = function deleteMany(boardId, raw, actor) { return writeMetrics.timed("write.batch", "delete", () => this.deleteManyNow(boardId, raw, actor)); };
RecordService.prototype.deleteManyNow = async function deleteManyNow(boardId, raw, actor) {
  const board = await this.board(boardId);
  const items = validate.recordBatchDelete(raw);
  const now = new Date();
  const result = await this.connection.withTransaction(async (session) => {
    const found = await checkVersions(this.repos, boardId, items, { session, skipMissing: true });
    const present = items.filter((i) => found.has(i.id.toHexString()));
    const deleted = await this.repos.records.bulkDelete(present.map((i) => ({ _id: i.id, boardId, ...versionClause(i.expectedVersion) })), { session });
    if (deleted !== present.length) throw new ApiError(409, "CONFLICT", "Some records were changed by someone else. Reload them and try again.");
    await this.repos.activities.appendMany(present.map((i) => activityEntry({ workspaceId: board.workspaceId, boardId, recordId: i.id, actorUserId: actor.userId, actorName: actor.displayName, action: "record.deleted", entityType: "record", entityId: i.id, summary: String(found.get(i.id.toHexString()).values?.serial ?? "").slice(0, 200), now })), { session });
    return { deleted, alreadyDeleted: items.length - present.length };
  }, { metric: "batch" });
  this.searchIndex?.refresh(boardId, items.map((i) => i.id));
  this.facetCache?.invalidate(boardId); // Quick counts of this board are asked again (the change stamp would also tell)
  return result;
};

module.exports = { RecordService };
