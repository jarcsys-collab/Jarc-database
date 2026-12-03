// activities collection: an append-only history of changes. It is never the source of truth for workspaces, boards
// or records, and the API offers no way to update or delete entries.
const { COLLECTIONS } = require("../../db/bootstrap");
const { ACCESS_EPOCH, REVOKING_ACTIVITIES, bump } = require("../../realtime/access-epoch");

const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

class ActivityRepository {
  constructor(db) { this.db = db; this.collection = db.collection(COLLECTIONS.activities); }

  // loggedAt: when the entry was written (createdAt is when the change began; a long transaction can be seconds apart).
  // Live updates read by loggedAt, so a slow change can't fall behind the stream's read position.
  // live-auth-fix: an entry that announces a loss of access also increments liveAccessEpoch in the SAME session/transaction
  // (realtime/access-epoch.js), so the live stream sees the revocation without relying on timestamps.
  async append(entry, { session } = {}) { entry.loggedAt = new Date(); await this.collection.insertOne(entry, { session }); if (REVOKING_ACTIVITIES.includes(entry.action)) await bump(this.db, ACCESS_EPOCH, session); return entry; }

  async appendMany(entries, { session } = {}) { const at = new Date(); for (const e of entries) e.loggedAt = at; if (entries.length) await this.collection.insertMany(entries, { session }); if (entries.some((e) => REVOKING_ACTIVITIES.includes(e.action))) await bump(this.db, ACCESS_EPOCH, session); return entries.length; }

  listByBoard(boardId, { limit = 50 } = {}) { return this.collection.find({ boardId }, { sort: { createdAt: -1, _id: -1 }, limit: Math.min(limit, 200) }).toArray(); }

  findById(id) { return this.collection.findOne({ _id: id }); }

  // The board's change stamp (Quick filter counts, services/facet-cache.js): the newest entry's ID, read on the board_created index.
  async latestStamp(boardId) {
    const doc = await this.collection.findOne({ boardId }, { sort: { createdAt: -1 }, projection: { _id: 1 }, maxTimeMS: 2000 });
    return doc ? doc._id.toHexString() : "none";
  }

  // Connect deleted-board disclosure (doc 25 §20.8, doc 17 §1.2 row 12): the "board.deleted" entries of these board IDs (ObjectIds),
  // newest first, { boardId, workspaceId, createdAt } only — the workspace each board was in when it was deleted. Uses the
  // board_created index ({ boardId, createdAt }); bounded (limit, maxTimeMS).
  deletedBoards(boardIds, { maxTimeMS = 2000 } = {}) {
    if (!boardIds.length) return Promise.resolve([]);
    return this.collection.find({ boardId: { $in: boardIds }, action: "board.deleted" }, { projection: { _id: 0, boardId: 1, workspaceId: 1, createdAt: 1 }, sort: { createdAt: -1 }, limit: boardIds.length * 4, maxTimeMS }).toArray();
  }

  // Oldest first by when entries were written (older entries without loggedAt: by createdAt), for the live update
  // stream and its replay after a reconnect. Ordered by (loggedAt, _id): a unique key, so the stream can page through a window
  // holding more than one page. after { at, id } (plan 56 §12.2): only entries after that key (entries sharing one loggedAt, as
  // appendMany writes them, are told apart by _id). Same indexes as before ("logged", "created"); the _id tie-break is sorted with
  // the bounded page, as the previous createdAt tie-break was.
  listSince(since, { limit = 500, after = null } = {}) {
    const window = { $or: [{ loggedAt: { $gte: since } }, { loggedAt: { $exists: false }, createdAt: { $gte: since } }] };
    const filter = after ? { $and: [window, { $or: [{ loggedAt: { $gt: after.at } }, { loggedAt: after.at, _id: { $gt: after.id } }] }] } : window;
    return this.collection.find(filter, { sort: { loggedAt: 1, _id: 1 }, limit: Math.min(limit, 2000) }).toArray();
  }

  // Newest first across several workspaces (null = all), for the notification feed. before: only entries older than
  // this date (paging).
  listRecent({ workspaceIds = null, limit = 50, before = null } = {}) {
    const filter = {};
    if (workspaceIds) filter.workspaceId = { $in: workspaceIds };
    if (before) filter.createdAt = { $lt: before };
    return this.collection.find(filter, { sort: { createdAt: -1, _id: -1 }, limit: Math.min(limit, 100) }).toArray();
  }

  // Activity History (administrators; Q1.4): newest first, filtered. Every value arrives validated (routes/system-health.js):
  // action and text filters are plain strings matched literally (escaped), dates are Dates, IDs are ObjectIds.
  //   before = { at: Date, id: ObjectId } continues after the last entry of the previous page.
  // Reads the "created" index backwards; maxTimeMS keeps a broad text filter on a large history from running long.
  search({ from = null, to = null, before = null, action = null, actionPrefix = null, actor = null, text = null, boardId = null, limit = 50 } = {}) {
    const and = [];
    const createdAt = {};
    if (from) createdAt.$gte = from;
    if (to) createdAt.$lte = to;
    if (Object.keys(createdAt).length) and.push({ createdAt });
    if (before) and.push({ $or: [{ createdAt: { $lt: before.at } }, { createdAt: before.at, _id: { $lt: before.id } }] });
    if (action) and.push({ action });
    else if (actionPrefix) and.push({ action: { $regex: `^${escapeRegex(actionPrefix)}` } });
    if (actor) and.push({ $or: [{ actorName: { $regex: escapeRegex(actor), $options: "i" } }, { legacyActor: { $regex: escapeRegex(actor), $options: "i" } }] });
    if (text) and.push({ $or: [{ summary: { $regex: escapeRegex(text), $options: "i" } }, { "changes.field": { $regex: escapeRegex(text), $options: "i" } }] });
    if (boardId) and.push({ boardId });
    return this.collection.find(and.length ? { $and: and } : {}, { sort: { createdAt: -1, _id: -1 }, limit: Math.min(Math.max(limit, 1), 100), maxTimeMS: 5000 }).toArray();
  }

  listByWorkspace(workspaceId, { limit = 50 } = {}) { return this.collection.find({ workspaceId }, { sort: { createdAt: -1 }, limit: Math.min(limit, 200) }).toArray(); }
}

module.exports = { ActivityRepository };
