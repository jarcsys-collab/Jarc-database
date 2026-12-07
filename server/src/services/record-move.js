// Server-side record move between boards (doc 25 §19.4 row 8, §17 finding 6; C3.1-4). POST /boards/:boardId/records/move — registered
// ONLY while JARC_FEATURE_CONNECT_BOARDS is on (routes/resources.js); with the switch off the route doesn't exist and the browser's move
// (create on the target + delete here) is exactly as in production. A move gives each record a NEW ID on the destination board.
//
// Rules (all checked before anything is written; nothing is written on any refusal):
//   permissions   MEMBER on the source AND on the destination (the create + delete pair needs exactly that), neither read-only
//                 (monday.com-synced), destination not archived and not in an archived workspace, not the same board. Connect values on the destination need the
//                 destination column's linked board viewable (RelatedService.checkLinks, authorize-first, 403).
//   compatibility every source column that holds a value in a moved record must exist on the destination with the same key, type
//                 and single / multiple, and a Connect column must link the SAME board (IDs of one board never land in a column of
//                 another); a Connect / Mirror column of the same key with other settings is refused even when empty — the browser's
//                 relationMoveReason, kept on the server. Values are validated for the destination (options, formats) like a create.
//                 Records with files or with updates (comments) can't move (their files / discussions are keyed by record ID) — as in
//                 the browser. Mirror cells are never copied (worked out at read time).
//   unauthorized  a Connect column of the source the mover can't open (restricted) holding a value in a moved record → 403, nothing
//                 moved: links the mover can't see are never copied and never silently lost. A broken column (its linked board was
//                 deleted, C3.0-a) holds only IDs of deleted records: those are dropped silently (no count, review 32 M-4).
//   integrity     ONE transaction through the single relationship writer (RecordLinkService): the destination board is guarded by a
//                 conditional write (a concurrent board delete / archive conflicts), the originals are deleted at their versions
//                 (stale → 409) with the inbound-link cleanup of their old IDs (links from other records are pulled: their columns link
//                 the old board, so they can't be re-pointed; > the immediate limit → one durable job), the copies are inserted with
//                 their Connect cells staged as CARRIED links (already linked: archived kept, deleted dropped, every ID guarded) and
//                 their recordLinks rows written by syncRecords, and the activity entries appended — all or nothing.
//   activity      IDs only, fixed texts: "Moved to another board" (record.deleted, source), "Moved from another board" (record.created,
//                 destination), "Linked record moved" on records elsewhere whose links to an old ID were removed (record.updated).
//   response      { items (destination records via recordsOut), moved: [{ from, to }], droppedLinks?, movedTogetherLinks?, linksRemoved? }
//                 — linksRemoved counts only links on boards the mover can view (no count otherwise); movedTogetherLinks counts the
//                 links between records moved together in a column linking the source board (review 32 M-1), which can't be kept.
const { ObjectId } = require("mongodb");
const { ApiError } = require("../middleware/errors");
const validate = require("../validation/resources");
const { hasValue } = require("../domain/board-schema");
const { activityEntry } = require("./shared");
const { connectStates, connectsOf } = require("./relation-guard");
const { archivedAmong } = require("../relations/record-links");
// G-1 (R4): the destination side of a move is a create under the conversion write guard — values for a converting column are
// refused (409 COLUMN_CONVERTING), its default is deferred to the conversion job (O10), and the convertible columns the copies
// fill are counted on the destination board in the move's transaction (O9). The board turns come from the gate (onDeletion).
const { prepareNewRecords, notePendingDefaults, countColumnWrites, countedKeys, createdKeys, noteBoardSession } = require("../conversion/write-guard");
const { versionAccepts } = require("../conversion/record-version");

const MOVE_MAX = 500;
const bad = (message, reason, details = {}) => new ApiError(400, "VALIDATION_ERROR", message, { reason, ...details });
const label = (c) => String(c.label || c.key).slice(0, 60);
const sameRelation = (c, t) => (c.type === "connect" ? String(t.link?.boardId) === String(c.link?.boardId) : JSON.stringify(t.mirror || null) === JSON.stringify(c.mirror || null));

// Pure: what the destination receives for one source record, or a refusal. → { values } (Mirror and empty cells left out)
function moveValues(source, target, docs) {
  const tcols = new Map((target.columns || []).map((c) => [c.key, c]));
  for (const c of (source.columns || []).filter((x) => x.type === "connect" || x.type === "mirror")) {
    const t = tcols.get(c.key);
    if (t && (t.type !== c.type || !sameRelation(c, t))) throw bad(`"${label(c)}" links a different board there.`, "move-relation-mismatch", { column: c.key });
  }
  const used = (source.columns || []).filter((c) => c.type !== "mirror" && docs.some((d) => hasValue(d.values?.[c.key])));
  if (used.some((c) => c.type === "files")) throw bad("Records with files can't move between boards yet.", "move-files");
  const missing = used.filter((c) => { const t = tcols.get(c.key); return !t || t.type !== c.type || Boolean(t.multiple) !== Boolean(c.multiple) || (c.type === "connect" && !sameRelation(c, t)); });
  if (missing.length) throw bad(`Needs matching column${missing.length === 1 ? "" : "s"}: ${missing.map(label).join(", ")}`, "move-columns", { columns: missing.map((c) => c.key) });
  return docs.map((d) => ({ values: Object.fromEntries(used.filter((c) => hasValue(d.values?.[c.key])).map((c) => [c.key, Array.isArray(d.values[c.key]) ? [...d.values[c.key]] : d.values[c.key]])) }));
}

// body: { targetBoardId, records: [{ id, expectedVersion }] (≤ 500), groupId? }. links: the RecordLinkService (required).
// → { docs (destination records), moved: [{ from, to }], dropped: { key: n }, movedTogether: { key: n }, pulledByBoard }
async function moveRecords({ records: recordService, links, related, ctx, source, target, items, groupId, actor, people }) {
  if (!links) throw new ApiError(503, "RELATIONS_UNAVAILABLE", "Records can't be moved between boards right now: the link storage isn't ready.");
  const repos = recordService.repos;
  if (String(source._id) === String(target._id)) throw bad("Choose another board to move the records to.", "move-same-board");
  if (target.archived) throw bad("Records can't be moved to an archived board.", "move-archived");
  // Review 32 M-2: a board in an archived workspace counts as archived (C3.0-b archivedAmong), checked after the route's permission
  // checks; again inside the transaction (read in the session) against the board's workspace at that point.
  const archivedWorkspace = (why) => bad("Records can't be moved to a board in an archived workspace.", "move-archived", { archived: why });
  if ((await archivedAmong([target], repos.workspaces?.collection || null)).get(target._id.toHexString()) === "workspace") throw archivedWorkspace("workspace");
  if (items.length > MOVE_MAX) throw bad(`At most ${MOVE_MAX} records can be moved at once.`, "move-limit");
  const ids = items.map((i) => i.id);
  const docs = await repos.records.findManyInBoard(source._id, ids);
  if (docs.length !== items.length) throw new ApiError(404, "NOT_FOUND", `${items.length - docs.length} record(s) no longer exist.`);
  const byId = new Map(docs.map((d) => [d._id.toHexString(), d]));
  // R5 rule (F2): a move names no column, so conversion-only changes since the mover's read are accepted; a person's change is not.
  const stale = items.filter((i) => !versionAccepts(byId.get(i.id.toHexString()), i.expectedVersion, []));
  if (stale.length) throw new ApiError(409, "CONFLICT", "Some records were changed by someone else. Reload them and try again.", { conflicts: stale.map((i) => ({ id: i.id.toHexString(), currentVersion: byId.get(i.id.toHexString()).version })) });
  const ordered = items.map((i) => byId.get(i.id.toHexString()));
  // Unauthorized / broken Connect columns of the source, for this mover (one context; boards memoised).
  const states = (await connectStates(ctx, [source], { broken: true })).get(source._id.toHexString()) || { restricted: new Set(), broken: new Set() };
  const holds = (key) => ordered.some((d) => hasValue(d.values?.[key]));
  if (connectsOf(source).some((c) => states.restricted.has(c.key) && !states.broken.has(c.key) && holds(c.key))) throw new ApiError(403, "FORBIDDEN", "Records with links you can't open can't move between boards.");
  if (repos.comments && await repos.comments.collection.countDocuments({ recordId: { $in: ids }, deletedAt: null }, { limit: 1 })) throw bad("Records with updates can't move between boards yet.", "move-comments");
  const plan = moveValues(source, target, ordered);
  const dropped = {};
  // A broken column (its linked board was deleted) holds only IDs of deleted records, and its cells read as restricted: they are
  // dropped SILENTLY (review 32 M-4, doc 17: no count for a column the reader can't read) — never counted in droppedLinks.
  for (const p of plan) for (const k of states.broken) delete p.values[k];
  // Review 32 M-1: links BETWEEN records moved together (a Connect column linking the source board itself). The destination column
  // links the source board too (same board required), and the linked records leave it: their old IDs can't be kept and can't be
  // re-pointed to the new IDs (those are on another board). Dropped here with their own count (movedTogether), never reported as
  // links to deleted records.
  const together = {}, movedHex = new Set(ids.map((id) => id.toHexString())), selfKeys = connectsOf(source).filter((c) => String(c.link?.boardId) === source._id.toHexString() && !states.broken.has(c.key)).map((c) => c.key);
  for (const p of plan) for (const k of selfKeys) if (Array.isArray(p.values[k])) {
    const kept = p.values[k].filter((id) => !movedHex.has(String(id)));
    if (kept.length !== p.values[k].length) { together[k] = (together[k] || 0) + p.values[k].length - kept.length; p.values[k] = kept; }
  }
  // Validated for the destination exactly like a batch create (defaults for its other columns, options, formats, groups).
  const keepGroup = (d) => (groupId !== undefined ? groupId : (target.groups || []).some((g) => g.id === d.groupId) ? d.groupId : undefined);
  const guarded = prepareNewRecords(target, plan.map((p) => p.values));
  const inputs = validate.recordBatchCreate({ records: plan.map((p, i) => ({ values: guarded.valueSets[i], archived: Boolean(ordered[i].archived), pinned: Boolean(ordered[i].pinned), ...(keepGroup(ordered[i]) !== undefined ? { groupId: keepGroup(ordered[i]) } : {}) })) }, target, { skipDefaults: guarded.skipDefaults.size ? guarded.skipDefaults : null });
  await recordService.checkPeople(target, inputs.map((i) => i.values), people);
  await related.checkLinks(ctx, target, inputs.map((i) => ({ values: i.values, current: null })), { allowWrite: true, mode: "create", authorizeOnly: true });
  const now = new Date();
  let next = await repos.records.firstPosition(target._id) - 1000 * (inputs.length + 1);
  const copies = inputs.map((input, i) => ({
    _id: new ObjectId(), workspaceId: target.workspaceId, boardId: target._id, values: input.values, groupId: input.groupId,
    position: next += 1000, archived: input.archived, pinned: input.pinned,
    createdBy: ordered[i].createdBy ?? actor.userId, updatedBy: actor.userId, createdAt: ordered[i].createdAt ?? now, updatedAt: now, version: 1
  }));
  // The copies above were built from `docs`: the originals are deleted only at exactly that version (pinned), so a write in
  // between (a person's or a conversion's) refuses the move instead of copying values older than the record it deletes.
  const pinned = new Map(ordered.map((d) => [d._id.toHexString(), d.version]));
  let result = null;
  await links.onDeletion(source._id, ids, () => links.write(async (session) => {
    // The destination board: a conditional write a concurrent delete / archive / workspace move of it conflicts with. Inside the
    // gate, so its session is named first (G4 rule 4: a nested second transaction on this board fails at once).
    noteBoardSession(target._id, session);
    const guard = await repos.boards.collection.updateOne({ _id: target._id, archived: { $ne: true } }, { $inc: { linkGuard: 1 } }, { session });
    if (guard.matchedCount !== 1) throw new ApiError(404, "NOT_FOUND", "The board to move to no longer exists or was archived.");
    const ws = (await repos.boards.workspaceOf(target._id, { session }))?.workspaceId ?? target.workspaceId;
    // Review 32 M-3: the updates check again, in the session. An update posted meanwhile guards its record (comment-service, Connect
    // on), so it either committed before this snapshot (seen here → refused) or conflicts with the delete below (retry → seen).
    if (repos.comments && await repos.comments.collection.countDocuments({ recordId: { $in: ids }, deletedAt: null }, { session, limit: 1 })) throw bad("Records with updates can't move between boards yet.", "move-comments");
    if (repos.workspaces?.collection && await repos.workspaces.collection.countDocuments({ _id: ws, archived: true }, { session, limit: 1 })) throw archivedWorkspace("workspace");
    for (const c of copies) c.workspaceId = ws;
    const del = await links.deleteRecords(source._id, ids, { session, actor, pinned, summary: "Linked record moved" });
    if (del.deleted !== ids.length) throw new ApiError(409, "CONFLICT", "Some records were changed by someone else. Reload them and try again.");
    const fresh = copies.map((c) => ({ ...c, values: { ...c.values } })); // a transaction retry starts again from the plan
    const staged = await links.stageCells(target, fresh.map((c) => ({ recordId: c._id, values: c.values, current: null, carry: true })), { session });
    await repos.records.insertMany(fresh, { session });
    await links.syncRecords(target, fresh, { session });
    // R4 (O10 / O9), last on the destination board document: defaults deferred to a running conversion, then the write counts of
    // the convertible columns the copies fill (conditional on no lock and on the definitions validated against → else 409).
    if (guarded.deferred.length) await notePendingDefaults(links.db, guarded.deferred, fresh.map((c) => c._id), { session });
    await countColumnWrites(links.db, target._id, countedKeys(target, createdKeys(fresh.map((c) => c.values))), { session, validatedOn: target });
    const sourceWs = (await repos.boards.workspaceOf(source._id, { session }))?.workspaceId ?? source.workspaceId;
    await repos.activities.appendMany([
      ...ordered.map((d) => activityEntry({ workspaceId: sourceWs, boardId: source._id, recordId: d._id, actorUserId: actor.userId, actorName: actor.displayName, action: "record.deleted", entityType: "record", entityId: d._id, summary: "Moved to another board", now })),
      ...fresh.map((c) => activityEntry({ workspaceId: ws, boardId: target._id, recordId: c._id, actorUserId: actor.userId, actorName: actor.displayName, action: "record.created", entityType: "record", entityId: c._id, summary: "Moved from another board", now }))
    ], { session });
    const out = { ...dropped };
    for (const [k, n] of Object.entries(staged.dropped)) out[k] = (out[k] || 0) + n;
    result = { docs: fresh, moved: ordered.map((d, i) => ({ from: d._id.toHexString(), to: fresh[i]._id.toHexString() })), dropped: out, movedTogether: { ...together }, pulledByBoard: del.pulledByBoard || new Map() };
  }), { also: [target._id] });
  recordService.facetCache?.invalidate(source._id); // Quick filter counts of both boards are asked again (R4 / T2 facet cache)
  recordService.facetCache?.invalidate(target._id);
  recordService.searchIndex?.refresh(source._id, ids);
  recordService.searchIndex?.refresh(target._id, result.docs.map((d) => d._id));
  return result;
}

module.exports = { moveRecords, moveValues, MOVE_MAX };
