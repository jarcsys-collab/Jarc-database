// Resource API. Every route authorizes against the STORED resource before doing anything else: boards and records
// are loaded and their workspace is read from the database (never taken from the request), then the caller's role in
// that workspace is checked (see auth/access.js). Non-members get 404; members without the role get 403.
//
//   AUTH_MODE=entra  the caller is the Microsoft Entra user of the server session (auth/session.js).
//   AUTH_MODE=dev    DEVELOPMENT / PRE-AUTH only: the fixed development actor (never in production).
//
// Responses use `id` (string), never `_id`, and ISO 8601 dates. Single resources are wrapped ({ workspace },
// { board }, { record }); lists are { items } (records add nextCursor and limit).
const express = require("express");
const { ObjectId } = require("mongodb");
const { parseId, versionParam, allowOnly, queryString, fail, isSafeKey, requireBody, isObject } = require("../validation/common");
const { GROUP_ID, optionsPlan } = require("../domain/board-schema");
const validate = require("../validation/resources");
const { Access, forbidden, hasValidationMarker, VALIDATION_PREFIX } = require("../auth/access");
const { workspaceToApi, boardToApi } = require("../api/serialize");
const { ApiError } = require("../middleware/errors");
const { RelatedService } = require("../services/related-service");
const { authzFor, recordsOut, activityOut, connectsOf, restrictedFor, brokenFor, linksRemovedFor } = require("../services/relation-guard");
const { moveRecords } = require("../services/record-move");
const { searchLimiter } = require("./search");
const { inFlightLimiter } = require("./in-flight");
const { sendError } = require("../middleware/errors");
// One record's create and update: the same path as the external API's write routes (services/record-writes.js).
// readOnly / writable: boards synchronized from monday.com are read-only here (their records and schema change only through the sync).
// connectLinkWriter / linking / droppedOf: the C3.1-1 single relationship writer, shared with the external API's writes.
const { recordWrites, readOnly, writable, createWrites, connectLinkWriter, linking, droppedOf } = require("../services/record-writes");

// features: { personalViews, connectBoards } (config JARC_FEATURE_PERSONAL_VIEWS / JARC_FEATURE_CONNECT_BOARDS). While a switch is off,
// nothing new of that kind can be made; what already exists keeps working and stays private (see the deployment notes).
// relations: the record link index status (relations/record-links.js; null = not checked). When it isn't ready, Connect and Mirror
// fail CLOSED (read-only, not resolved, with a clear status) and every other board function keeps working.
// countLimiter / facetLimiter: per person (like search), for filtered counts and Quick filter counts, which read a whole board.
// countRunning / facetRunning (review 12 I3): how many of those may run AT ONCE, per person and in this process; a request past
// that waits up to 2 s in line for a slot, then gets 429 + Retry-After (routes/in-flight.js).
// testOnly.mirrorConfig: test fixtures only (createApp refuses it in production): lets a test create Mirror columns through the API
// while R7 refuses them (D-35-1, RelatedService MIRROR_CONFIG_ENABLED). testOnly.mirrorChecks: test fixtures only, the Mirror v1
// configuration checks (doc 35 F2 / F3: host mirror.configure, then the linked board and the source, on the final configuration).
function resourceRoutes({ services, access, features = { personalViews: true, connectBoards: true }, relations = null, testOnly = null, countLimiter = searchLimiter({ perWindow: 120, windowMs: 10000 }), facetLimiter = searchLimiter({ perWindow: 40, windowMs: 10000 }), countRunning = inFlightLimiter({ perKey: 4, global: 20 }), facetRunning = inFlightLimiter({ perKey: 2, global: 10 }), mirrorColumns = null }) {
  const router = express.Router();
  const send = (res, status, body) => res.status(status).set("Cache-Control", "no-store").json(body);
  const deleteQuery = (req) => { allowOnly(req.query, ["expectedVersion"], "the query"); return versionParam(req.query.expectedVersion); };
  const noQuery = (req) => allowOnly(req.query, [], "the query");
  const workspaceId = (req) => parseId(req.params.workspaceId, "workspaceId");
  const boardId = (req) => parseId(req.params.boardId, "boardId");
  const recordId = (req) => parseId(req.params.recordId, "recordId");
  // Who may be named in a People cell: everyone active under development_shared (and for the local developer),
  // otherwise the record's workspace's active members — the same people GET /workspaces/:id/people offers.
  // Files of deleted records, boards, workspaces and columns are removed after the delete (never fails the request;
  // the file sweep catches anything missed).
  const purgeFiles = (filter) => services.files?.purge(filter);
  // A deleted record, board or workspace takes its discussion with it (column changes never touch comments).
  const purgeComments = (filter) => services.comments?.repos.comments.purge(filter);
  // Members-only workspaces: never everyone (access.sharedIn), only the workspace's members.
  const peopleRule = (req, workspaceId) => writes.peopleRule(req.actor, workspaceId);
  // Who is reading, for "@me" filter conditions: only the authenticated actor set by the session middleware (never anything
  // in the request). No valid user → null, and such conditions match no record.
  // A board as the signed-in person receives it: shared views plus their own personal views (stored apart; serialize.js).
  const personalRepo = services?.records?.repos?.personalViews;
  const boardOut = async (req, doc) => boardToApi(doc, { personal: personalRepo && req.actor?.userId ? await personalRepo.get(doc._id, req.actor.userId) : null });
  // mirrorColumns: JARC_MIRROR_COLUMNS, parsed (config/index.js); null = not given (RelatedService: read, or "on" for a test fixture
  // that passes testOnly.mirrorConfig).
  // Connect / Mirror columns: cross-board checks and lookups, always for the person asking (services/related-service.js).
  const related = new RelatedService({ repos: services?.records?.repos, access, relations, broken: Boolean(features.connectBoards), archived: Boolean(features.connectBoards), ...(testOnly?.mirrorConfig === true ? { mirrorConfig: true } : {}), ...(testOnly?.mirrorChecks === true ? { mirrorChecks: true } : {}), mirrorColumns }); // services is absent only in start-up checks that fail later
  // C3.1-1 the single relationship writer (services/record-writes.js connectLinkWriter): ONLY while Connect is on AND the record
  // link index check exists and passed AND the records service has a database connection; otherwise null (R6 behaviour).
  const linkWriter = connectLinkWriter({ services, features, relations });
  const writes = recordWrites({ services, access, related, features, linkWriter });
  // S0-B: one authorization context per request (auth/authz-context.js); records leave through recordsOut (restricted Connect
  // cells left out), activity through activityOut (restricted Connect changes redacted).
  const ctxOf = (req) => authzFor(req, access);
  const out = (req, board, docs) => recordsOut(ctxOf(req), board, docs);
  const withDropped = (body, dropped) => (Object.keys(dropped).length ? { ...body, droppedLinks: dropped } : body);
  const itemWrites = (body) => (isObject(body) && Array.isArray(body.items) ? body.items.filter((i) => isObject(i) && isObject(i.values)).map((i) => ({ values: i.values, current: null })) : []);
  // The writes of a body for checkLinks: create paths carry no stored values (createWrites); update paths the stored values of each record.
  const bulkWrites = async (board, body) => {
    const items = isObject(body) && Array.isArray(body.items) ? body.items.filter((i) => isObject(i) && isObject(i.values)) : [];
    const touches = connectsOf(board).some((c) => items.some((i) => Object.prototype.hasOwnProperty.call(i.values, c.key)));
    const ids = [...new Set(items.map((i) => String(i.id)).filter((id) => /^[0-9a-f]{24}$/.test(id)))].map((id) => new ObjectId(id));
    const docs = touches && ids.length ? await services.records.repos.records.findByIds(board._id, ids, { projection: Object.fromEntries(connectsOf(board).map((c) => [`values.${c.key}`, 1])) }) : [];
    const stored = new Map(docs.map((d) => [d._id.toHexString(), d.values || {}]));
    return items.map((i) => ({ values: i.values, current: stored.get(String(i.id)) || null }));
  };
  const columnsIn = (body) => (isObject(body) ? [...(Array.isArray(body.columns) ? body.columns : []), ...(isObject(body.column) ? [body.column] : []), ...(body.type === "connect" ? [body] : [])].filter(isObject) : []);
  // Members-only workspaces in activity (roles: access.visibleRoles of the caller). A board moved between a listed workspace and a
  // visible one is listed under the visible one; the other side's ID is left out of its changes for anyone who can't see that
  // workspace. Owner MO1 fix 4 (no oracle): a null "from" ONLY for hidden origins would tell a viewer that a hidden workspace
  // exists, so for a viewer who can't see EVERY listed workspace (restricted) the origin of EVERY board move is left out
  // (from: null); the destination, the entry and its actor stay. JARC's screens never show these IDs (API only). Unrestricted
  // viewers and an empty list: unchanged (no-op).
  const movedRedaction = (roles) => {
    const hidden = (value) => typeof value === "string" && access.membersOnlyWorkspace(value) && !access.seesWorkspace(roles, value);
    const restricted = access.membersOnlyIds?.size > 0 && access.membersOnlyIds.values().some((id) => !access.seesWorkspace(roles, id));
    const moved = (a, c) => restricted && a.action === "board.moved" && c.field === "workspaceId";
    return (a) => (a.changes.some((c) => c.field === "workspaceId" && (hidden(c.from) || hidden(c.to) || moved(a, c))) ? { ...a, changes: a.changes.map((c) => (c.field === "workspaceId" ? { ...c, from: hidden(c.from) || moved(a, c) ? null : c.from, to: hidden(c.to) ? null : c.to } : c)) } : a);
  };
  const reading = (req) => { const id = req.actor?.userId, hex = typeof id?.toHexString === "function" ? id.toHexString() : typeof id === "string" ? id : ""; return { me: /^[0-9a-f]{24}$/.test(hex) ? `user:${hex}` : null }; };

  // ---- Workspaces
  // Only the workspaces the caller belongs to (system admins, and everyone under development_shared: all), each with
  // the caller's role.
  router.get("/workspaces", async (req, res) => {
    noQuery(req);
    const roles = await access.visibleRoles(req.actor);
    const items = (await services.workspaces.list())
      .filter((w) => !roles || roles.has(w._id.toHexString()))
      .map((w) => ({ ...workspaceToApi(w), role: roles ? roles.get(w._id.toHexString()) : access.globalRole(req.actor) }));
    send(res, 200, { items });
  });
  router.post("/workspaces", async (req, res) => {
    access.requireWorkspaceManager(req.actor);
    noQuery(req);
    send(res, 201, { workspace: { ...workspaceToApi(await services.workspaces.create(req.body, req.actor)), role: "WORKSPACE_ADMIN" } });
  });
  router.get("/workspaces/:workspaceId", async (req, res) => {
    const { workspace, role } = await access.workspace(req.actor, workspaceId(req), "VIEWER");
    noQuery(req);
    send(res, 200, { workspace: { ...workspaceToApi(workspace), role } });
  });
  router.patch("/workspaces/:workspaceId", async (req, res) => {
    const { workspace, role } = await access.workspace(req.actor, workspaceId(req), "WORKSPACE_ADMIN");
    noQuery(req);
    // A listed validation workspace keeps its marker (Access.validationWorkspace): renaming it away would make it token-issuable.
    // Remove it from JARC_MEMBERS_ONLY_WORKSPACE_IDS first (an approved configuration change). Everyone, JARC.Admin included.
    if (access.validationWorkspace?.(workspace) &&isObject(req.body) && Object.hasOwn(req.body, "name") && !hasValidationMarker(req.body.name)) throw new ApiError(409, "VALIDATION_WORKSPACE_NAME", `This validation workspace's name must keep starting with ${VALIDATION_PREFIX}.`);
    send(res, 200, { workspace: { ...workspaceToApi(await services.workspaces.update(workspace._id, req.body, req.actor)), role } });
  });
  router.delete("/workspaces/:workspaceId", async (req, res) => {
    const { workspace } = await access.deletableWorkspace(req.actor, workspaceId(req));
    // Files are purged by the workspace's boards (read before deleting), never by a stored workspace ID that could
    // be out of date after a board move.
    const boardIds = (await services.boards.listByWorkspace(workspace._id)).map((b) => b._id);
    const removed = await services.workspaces.delete(workspace._id, deleteQuery(req), req.actor);
    if (boardIds.length) { await purgeFiles({ boardId: { $in: boardIds } }); await purgeComments({ boardId: { $in: boardIds } }); await personalRepo?.deleteByBoards(boardIds); }
    send(res, 200, { deleted: true, removed });
  });

  // ---- Boards
  router.get("/workspaces/:workspaceId/boards", async (req, res) => {
    const { workspace } = await access.workspace(req.actor, workspaceId(req), "VIEWER");
    noQuery(req);
    const list = await services.boards.listByWorkspace(workspace._id), mine = personalRepo && req.actor?.userId ? await personalRepo.forBoards(list.map((b) => b._id), req.actor.userId) : new Map();
    send(res, 200, { items: list.map((b) => boardToApi(b, { personal: mine.get(String(b._id)) || null })) });
  });
  router.post("/workspaces/:workspaceId/boards", async (req, res) => {
    const { workspace } = await access.workspace(req.actor, workspaceId(req), "MEMBER");
    noQuery(req);
    // Mirror v1 (mirrorChecks only): the host is the board being created in this workspace; its final columns are the submitted ones.
    await related.checkColumns(ctxOf(req), columnsIn(req.body), [], { allowNew: features.connectBoards, host: { workspaceId: workspace._id }, final: isObject(req.body) && Array.isArray(req.body.columns) ? req.body.columns : [] });
    send(res, 201, { board: await boardOut(req, await services.boards.create(workspace._id, req.body, req.actor)) });
  });
  router.get("/boards/:boardId", async (req, res) => {
    const { board } = await access.board(req.actor, boardId(req), "VIEWER");
    noQuery(req);
    send(res, 200, { board: await boardOut(req, { ...board, recordCount: await services.boards.recordCount(board._id) }) });
  });
  // Members edit names, descriptions, columns, groups and views; archiving a board is for workspace admins.
  router.patch("/boards/:boardId", async (req, res) => {
    // Viewers may change only their own personal saved views (nothing else on the board; board-schema checks the views).
    const viewsOnly = features.personalViews && isObject(req.body) && Object.keys(req.body).every((k) => k === "expectedVersion" || k === "savedViews");
    const { board, role } = await access.board(req.actor, boardId(req), viewsOnly ? "VIEWER" : "MEMBER");
    if (board.source?.readOnly && isObject(req.body) && Object.keys(req.body).some((k) => !["expectedVersion", "archived", "savedViews", "position"].includes(k))) throw readOnly(); // only archiving, views and order
    noQuery(req);
    // Mirror v1 (mirrorChecks only): columns is a full replacement, so the submitted list is the final configuration (the stored one
    // when columns is absent or isn't a list, which validation then refuses).
    await related.checkColumns(ctxOf(req), columnsIn(req.body), board.columns, { allowNew: features.connectBoards, host: { boardId: board._id }, final: isObject(req.body) && Array.isArray(req.body.columns) ? req.body.columns : board.columns });
    if (isObject(req.body) && req.body.archived !== undefined && !Access.atLeast(role, "WORKSPACE_ADMIN")) throw forbidden("Only workspace admins can archive or restore boards.");
    // canRemoveOptions: removing options through the full column list is for workspace admins, as on PUT …/options. Checked by
    // board-service after its version check, against the exact stored board the write replaces (no race with a concurrent change).
    send(res, 200, { board: await boardOut(req, await services.boards.update(board._id, req.body, req.actor, { canEditShared: Access.atLeast(role, "MEMBER"), allowPersonal: features.personalViews, canRemoveOptions: Access.atLeast(role, "WORKSPACE_ADMIN") })) });
  });
  router.delete("/boards/:boardId", async (req, res) => {
    const { board } = await access.board(req.actor, boardId(req), "WORKSPACE_ADMIN");
    const removed = await services.boards.delete(board._id, deleteQuery(req), req.actor);
    await purgeFiles({ boardId: board._id });
    await purgeComments({ boardId: board._id });
    await personalRepo?.deleteByBoards([board._id]); // everyone's personal views of it
    if (board.source) await services.integration?.forgetBoard(board._id);
    send(res, 200, { deleted: true, removed });
  });

  // ---- Records (a board's records belong to the board's workspace; batches can only touch that board's records)
  router.get("/boards/:boardId/records", async (req, res) => {
    const { board } = await access.board(req.actor, boardId(req), "VIEWER");
    const restricted = await restrictedFor(ctxOf(req), board);
    const page = await services.records.list(board._id, req.query, { ...reading(req), restricted });
    // S0-B: the board's Connect / Mirror columns this reader can't open (only when there are any), so the browser applies the same
    // refusal to saved-view conditions on boards it filters itself. Column keys only: the board already lists those columns.
    // C3.0-a (Connect on only): the Connect columns whose linked board was deleted (keys only; still left out of the cells as above).
    const broken = features.connectBoards && restricted.size ? await brokenFor(ctxOf(req), board) : new Set();
    // restarted (review 34 P5): page 1 of the order in use now, because a conversion paused / restored a sort since the cursor.
    send(res, 200, { items: await out(req, board, page.items), nextCursor: page.nextCursor, limit: page.limit, ...(page.restarted ? { restarted: true } : {}), ...(restricted.size ? { restrictedColumns: [...restricted] } : {}), ...(broken.size ? { brokenColumns: [...broken] } : {}) });
  });
  const readerKey = (req) => { const id = req.actor?.userId; return typeof id?.toHexString === "function" ? id.toHexString() : String(id || req.actor?.kind || "anonymous"); };
  // T3: Retry-After (seconds) tells API clients when to ask again; the browser keeps to half of each limit per tab and asks once more
  // after 3 s on a 429 (ResourceApiAdapter.budgeted).
  const tooMany = (res) => { res.set("Retry-After", "3"); return sendError(res, 429, "RATE_LIMITED", "Too many requests for this board's counts. Wait a few seconds and try again."); };
  // One slot of `running` around work (released however it ends); none within the wait → 429 + Retry-After.
  const oneAtATime = async (running, req, res, work) => {
    const release = await running(readerKey(req));
    if (!release) return tooMany(res);
    try { return await work(); } finally { release(); }
  };
  router.get("/boards/:boardId/records/count", async (req, res) => {
    const { board } = await access.board(req.actor, boardId(req), "VIEWER");
    if (!countLimiter(readerKey(req))) return tooMany(res);
    return oneAtATime(countRunning, req, res, async () => send(res, 200, await services.records.count(board._id, req.query, { ...reading(req), restricted: await restrictedFor(ctxOf(req), board) })));
  });
  // Quick filter values with counts (T2, domain/record-facets.js). Access first (404 / 403 as for the list), then the limiter, then
  // the cache, whose key includes the reader's permission scope: role here + the Connect / Mirror columns restricted for them +
  // (MO1, only while JARC_MEMBERS_ONLY_WORKSPACE_IDS lists something) the members-only workspaces hidden from them, so an answer
  // computed for a member is never served to a non-member. With nothing listed the set is empty (no read) and the scope is
  // exactly bcffd41's.
  router.get("/boards/:boardId/records/facets", async (req, res) => {
    const { board, role } = await access.board(req.actor, boardId(req), "VIEWER");
    if (!facetLimiter(readerKey(req))) return tooMany(res);
    const restricted = await restrictedFor(ctxOf(req), board);
    const hidden = await access.hiddenWorkspaceIds(req.actor);
    const scope = `${role || ""}|${[...restricted].sort().join(",")}${hidden.size ? `|mo:${[...hidden].sort().join(",")}` : ""}`;
    return oneAtATime(facetRunning, req, res, async () => send(res, 200, await services.records.facets(board._id, req.query, { ...reading(req), restricted, scope })));
  });
  router.post("/boards/:boardId/records", async (req, res) => {
    // With Connect on, the single writer (record-writes.js linkWriter) stages the links inside the create's transaction.
    const { board, doc, dropped } = await writes.create({ actor: req.actor, ctx: () => ctxOf(req), boardId: boardId(req), body: req.body, afterWritable: () => noQuery(req) });
    const [record] = await out(req, board, [doc]);
    send(res, 201, withDropped({ record }, dropped));
  });
  router.post("/boards/:boardId/records/batch", async (req, res) => {
    const { board } = await access.board(req.actor, boardId(req), "MEMBER");
    writable(board);
    noQuery(req);
    const linkOpts = linking(linkWriter());
    const checked = await related.checkLinks(ctxOf(req), board, createWrites(req.body), { allowWrite: features.connectBoards, mode: "create", authorizeOnly: Boolean(linkOpts.links) });
    const items = await out(req, board, await services.records.createMany(board._id, req.body, req.actor, peopleRule(req, board.workspaceId), linkOpts));
    send(res, 201, withDropped({ items }, droppedOf(checked, linkOpts)));
  });
  router.patch("/boards/:boardId/records", async (req, res) => {
    const { board } = await access.board(req.actor, boardId(req), "MEMBER");
    writable(board);
    noQuery(req);
    const linkOpts = linking(linkWriter());
    // With the writer, the stored values come from the write transaction itself (no read of them here).
    const checked = await related.checkLinks(ctxOf(req), board, linkOpts.links ? itemWrites(req.body) : await bulkWrites(board, req.body), { allowWrite: features.connectBoards, mode: "update", authorizeOnly: Boolean(linkOpts.links) });
    const items = await out(req, board, await services.records.updateMany(board._id, req.body, req.actor, peopleRule(req, board.workspaceId), linkOpts));
    send(res, 200, withDropped({ items }, droppedOf(checked, linkOpts)));
  });
  router.post("/boards/:boardId/records/delete", async (req, res) => {
    const { board } = await access.board(req.actor, boardId(req), "MEMBER");
    writable(board);
    noQuery(req);
    const result = await services.records.deleteMany(board._id, req.body, req.actor);
    const ids = validate.recordBatchDelete(req.body).map((i) => i.id);
    const gone = (await Promise.all(ids.map(async (id) => (await services.records.exists(id)) ? null : id))).filter(Boolean);
    if (gone.length) { await purgeFiles({ boardId: board._id, recordId: { $in: gone } }); await purgeComments({ boardId: board._id, recordId: { $in: gone } }); }
    // Connect on: links removed from other records, counted only on boards this person can view (doc 25 §19.4 rows 2 / 8).
    const linksRemoved = result.pulledByBoard ? await linksRemovedFor(ctxOf(req), result.pulledByBoard) : 0;
    send(res, 200, linksRemoved ? { ...result, linksRemoved } : result);
  });

  // C3.1-4 server-side record move with relationship integrity (services/record-move.js). Registered ONLY while Connect is on: with
  // the switch off this route doesn't exist (404, as in production) and the browser's move (create there + delete here) is unchanged.
  // MEMBER on both boards; one transaction through the single relationship writer; new IDs on the destination.
  if (features.connectBoards) router.post("/boards/:boardId/records/move", async (req, res) => {
    const { board: source } = await access.board(req.actor, boardId(req), "MEMBER");
    writable(source);
    noQuery(req);
    const body = requireBody(req.body);
    allowOnly(body, ["targetBoardId", "records", "groupId"], "the move");
    const { board: target } = await access.board(req.actor, parseId(body.targetBoardId, "targetBoardId"), "MEMBER");
    writable(target);
    const items = validate.recordBatchDelete({ records: body.records });
    const moved = await moveRecords({ records: services.records, links: linkWriter(), related, ctx: ctxOf(req), source, target, items, groupId: body.groupId, actor: req.actor, people: peopleRule(req, target.workspaceId) });
    const linksRemoved = await linksRemovedFor(ctxOf(req), moved.pulledByBoard);
    send(res, 200, { items: await out(req, target, moved.docs), moved: moved.moved, ...(Object.keys(moved.dropped).length ? { droppedLinks: moved.dropped } : {}), ...(Object.keys(moved.movedTogether || {}).length ? { movedTogetherLinks: moved.movedTogether } : {}), ...(linksRemoved ? { linksRemoved } : {}) });
  });

  // ---- Board schema changes (each one transaction; ?dryRun=true → { affected })
  const columnKey = (req) => { if (!isSafeKey(req.params.key)) fail("The column key is not valid."); return req.params.key; };
  const schemaResult = async (res, result) => send(res, 200, result.dryRun ? result : { board: await boardOut(res.req, result.board), affected: result.affected, recordsChanged: result.recordsChanged });
  router.post("/boards/:boardId/columns", async (req, res) => {
    const { board } = await access.board(req.actor, boardId(req), "MEMBER");
    writable(board);
    noQuery(req);
    // Mirror v1 (mirrorChecks only): final = stored + the new column. A duplicate (copyFrom) and an Undo re-add of a retired key send
    // the full column in body.column (the schema service requires a duplicate's Mirror settings to equal the original's), so the
    // column checked is the column written.
    await related.checkColumns(ctxOf(req), columnsIn(req.body), board.columns, { allowNew: features.connectBoards, host: { boardId: board._id }, final: [...(board.columns || []), ...(isObject(req.body) && isObject(req.body.column) ? [req.body.column] : [])] });
    const result = await services.schema.addColumn(board._id, req.body, req.actor);
    send(res, 201, { board: await boardOut(req, result.board), recordsChanged: result.recordsChanged });
  });
  // Deleting a column or changing its type can lose data: workspace admins only.
  router.delete("/boards/:boardId/columns/:key", async (req, res) => {
    const { board } = await access.board(req.actor, boardId(req), "WORKSPACE_ADMIN");
    writable(board);
    const key = columnKey(req);
    const result = await services.schema.deleteColumn(board._id, key, req.query, req.actor);
    if (!result.dryRun) await purgeFiles({ boardId: board._id, columnKey: key });
    await schemaResult(res, result);
  });
  // With the column conversion engine switched on (JARC_FEATURE_COLUMN_CONVERSION=true) AND the board listed in
  // JARC_COLUMN_CONVERSION_BOARD_IDS, every real type change goes through the engine: 202 { conversion }, the engine's rights
  // (services/conversion-service.js) and the dry run's previewToken are required. The dry run itself stays S0-A's.
  // Switched off, or a board that isn't listed (plan 21 §3, R5-3 A): S0-A's synchronous change exactly as with the switch off
  // (lossless only, ≤ SYNC_LIMITS, refused on a column a conversion has locked; it never creates or resumes a job).
  // While the switch is on, everyone first needs what S0-A needs (WORKSPACE_ADMIN on the board, as with the switch off), so a
  // person without it gets the same refusal whether or not the board is listed. (No board list at all exists only in tests;
  // there the engine path keeps R5's VIEWER load and the engine's own refusal.)
  router.post("/boards/:boardId/columns/:key/type", async (req, res) => {
    const switchOn = Boolean(services.conversions?.enabled()) && queryString(req.query.dryRun, "dryRun") !== "true";
    const { board } = await access.board(req.actor, boardId(req), switchOn && !services.conversions.boardList ? "VIEWER" : "WORKSPACE_ADMIN");
    const engine = switchOn && services.conversions.boardListed(board._id) ? services.conversions : null;
    writable(board);
    if (engine) {
      allowOnly(req.query, ["dryRun"], "the query");
      const key = columnKey(req);
      if (!board.columns.some((c) => c.key === key)) throw new ApiError(404, "NOT_FOUND", "This column doesn't exist on the board.");
      try {
        return send(res, 202, { conversion: await engine.start(req.adminFreshUntil !== undefined ? Object.freeze({ ...req.actor, adminFreshUntil: req.adminFreshUntil }) : req.actor, board, key, req.body) });
      } catch (error) {
        // Review 34 M3: a browser still running pre-engine code sends S0-A's dry-run token here, which the engine can never
        // accept, so every attempt said "refresh the preview". If the token is exactly S0-A's dry-run token for this column
        // and target, say what really helps: reload the page (the new code uses the conversion panel). Only after a stale
        // refusal, so the extra dry run (one column scan, no write) is never on the normal path.
        if (error?.code !== "PREVIEW_STALE" || typeof req.body?.previewToken !== "string" || typeof req.body?.type !== "string") throw error;
        const dry = await services.schema.changeType(board._id, key, { expectedVersion: board.version, type: req.body.type, multiple: req.body.multiple === true }, { dryRun: "true" }, req.actor).catch(() => null);
        if (dry?.previewToken !== req.body.previewToken) throw error;
        throw new ApiError(409, "RELOAD_REQUIRED", "Column types are now changed with a progress bar that keeps working while you edit. Reload the page, then change the type again.");
      }
    }
    await schemaResult(res, await services.schema.changeType(board._id, columnKey(req), req.body, req.query, req.actor));
  });
  // Adding and renaming options: members. Removing an option (which clears values that use it): admins.
  router.put("/boards/:boardId/columns/:key/options", async (req, res) => {
    const { board, role } = await access.board(req.actor, boardId(req), "MEMBER");
    writable(board);
    const key = columnKey(req);
    if (!Access.atLeast(role, "WORKSPACE_ADMIN")) {
      const { items } = validate.columnOptions(req.body);
      const column = board.columns.find((c) => c.key === key);
      if (column && optionsPlan(column, items).removed.size) throw forbidden("Only workspace admins can remove options.");
    }
    await schemaResult(res, await services.schema.editOptions(board._id, key, req.body, req.query, req.actor));
  });
  router.delete("/boards/:boardId/groups/:groupId", async (req, res) => {
    const { board } = await access.board(req.actor, boardId(req), "MEMBER");
    writable(board);
    if (!GROUP_ID.test(req.params.groupId)) fail("The group ID is not valid.");
    await schemaResult(res, await services.schema.deleteGroup(board._id, req.params.groupId, req.query, req.actor));
  });
  // Moving a board needs admin rights in BOTH workspaces; the target is checked like any other workspace.
  router.post("/boards/:boardId/move", async (req, res) => {
    const { board } = await access.board(req.actor, boardId(req), "WORKSPACE_ADMIN");
    noQuery(req);
    const { workspaceId: target } = validate.boardMove(requireBody(req.body));
    const { workspace: targetWorkspace } = await access.workspace(req.actor, target, "WORKSPACE_ADMIN");
    // A listed validation workspace (Access.validationWorkspace) keeps its boards and takes no others: a move either way would
    // take synthetic data out of the members-only boundary or put real data under it. Everyone, JARC.Admin included; un-list it
    // first (an approved configuration change). No-op while nothing is listed (no extra read).
    const closedSide = async (id, doc) => access.membersOnlyWorkspace(id) && access.validationWorkspace(doc || (await services.workspaces.repos.workspaces.findById(id)) || { _id: id });
    if (await closedSide(board.workspaceId) || await closedSide(target, targetWorkspace)) throw new ApiError(409, "VALIDATION_WORKSPACE_MOVE", "Boards can't be moved into or out of this validation workspace.");
    // The move also aligns the workspace copies on the board's records, attachments and comments (bounded batches, P4-0).
    const result = await services.schema.moveBoard(board._id, req.body, req.actor);
    send(res, 200, { board: await boardOut(req, result.board), recordsMoved: result.records });
  });
  router.get("/boards/:boardId/activity", async (req, res) => {
    const { board } = await access.board(req.actor, boardId(req), "VIEWER");
    const items = await activityOut(ctxOf(req), await services.boards.activity(board._id, req.query), { connect: Boolean(features.connectBoards) });
    // Members-only (owner MO1 fix 4): a board moved out of a listed workspace keeps its history; entries recorded while it was in a
    // workspace this viewer can't see are left out (restricted history), and board moves are redacted as in GET /activity.
    if (!(access.membersOnlyIds?.size > 0)) return send(res, 200, { items });
    const roles = await access.visibleRoles(req.actor);
    const hiddenEntry = (a) => typeof a.workspaceId === "string" && access.membersOnlyWorkspace(a.workspaceId) && !access.seesWorkspace(roles, a.workspaceId);
    send(res, 200, { items: items.filter((a) => !hiddenEntry(a)).map(movedRedaction(roles)) });
  });

  router.get("/records/:recordId", async (req, res) => {
    const { record } = await access.record(req.actor, recordId(req), "VIEWER");
    noQuery(req);
    const recordBoard = await services.records.board(record.boardId);
    send(res, 200, { record: (await out(req, recordBoard, [record]))[0] });
  });
  router.patch("/records/:recordId", async (req, res) => {
    // With Connect on, the single writer (record-writes.js linkWriter) stages the links inside the update's transaction.
    const { board: recordBoard, doc, dropped } = await writes.update({ actor: req.actor, ctx: () => ctxOf(req), recordId: recordId(req), body: req.body, afterLinks: () => noQuery(req) });
    const [updated] = await out(req, recordBoard, [doc]);
    send(res, 200, withDropped({ record: updated }, dropped));
  });
  // Connect / Mirror: for up to 200 records of this board (those on screen), the names of their linked records and their
  // mirror values, from linked boards this person may see. ?ids=<recordId>,<recordId>,…
  router.get("/boards/:boardId/related", async (req, res) => {
    const { board } = await access.board(req.actor, boardId(req), "VIEWER");
    allowOnly(req.query, ["ids"], "the query");
    const ids = String(queryString(req.query.ids, "ids") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (ids.length > 200 || ids.some((id) => !/^[0-9a-f]{24}$/.test(id))) fail("ids must be up to 200 record IDs, separated by commas.");
    send(res, 200, await related.resolve(ctxOf(req), board, ids));
  });
  // C3.1-5 backlinks: the records that link TO this record, from boards this person can open (others are left out, with no count).
  // Registered only while Connect is on (off: 404, as before). Link index not ready: { items: [], status: "unavailable" }.
  // Session API only: tokens get no backlinks (D-C-5).
  if (features.connectBoards) router.get("/records/:recordId/backlinks", async (req, res) => {
    const { record } = await access.record(req.actor, recordId(req), "VIEWER");
    noQuery(req);
    send(res, 200, await related.backlinks(ctxOf(req), record, linkWriter()));
  });
  router.delete("/records/:recordId", async (req, res) => {
    const { record } = await access.record(req.actor, recordId(req), "MEMBER");
    writable(await services.records.board(record.boardId));
    const done = await services.records.delete(record._id, deleteQuery(req), req.actor);
    await purgeFiles({ recordId: record._id });
    await purgeComments({ recordId: record._id });
    const linksRemoved = done?.pulledByBoard ? await linksRemovedFor(ctxOf(req), done.pulledByBoard) : 0;
    send(res, 200, linksRemoved ? { deleted: true, linksRemoved } : { deleted: true });
  });

  // ---- Migration of a legacy state document or browser backup (creates workspaces): JARC administrators only.
  router.post("/imports", async (req, res) => {
    access.requireSystemAdmin(req.actor);
    allowOnly(req.query, ["dryRun"], "the query");
    const dryRun = queryString(req.query.dryRun, "dryRun") ?? "false";
    if (!["true", "false"].includes(dryRun)) fail("dryRun must be true or false.");
    const result = await services.imports.run(req.body, { dryRun: dryRun === "true", actor: req.actor });
    send(res, result.dryRun ? 200 : 201, result);
  });

  // ---- Notification feed: the activity log of every workspace the caller can see, newest first. Each entry names
  // its actor with the ID and the display-name snapshot stored when the change was made (null for older entries).
  router.get("/activity", async (req, res) => {
    allowOnly(req.query, ["limit", "before"], "the query");
    const limitText = queryString(req.query.limit, "limit"), beforeText = queryString(req.query.before, "before");
    if (limitText !== undefined && (!/^\d{1,3}$/.test(limitText) || Number(limitText) < 1 || Number(limitText) > 100)) fail("limit must be a whole number from 1 to 100.");
    const before = beforeText === undefined ? null : new Date(beforeText);
    if (before && Number.isNaN(before.getTime())) fail("before must be a date and time.");
    const roles = await access.visibleRoles(req.actor);
    const workspaceIds = roles ? [...roles.keys()].map((id) => new ObjectId(id)) : null;
    const items = workspaceIds && !workspaceIds.length ? [] : await services.activity.recent({ workspaceIds, limit: limitText === undefined ? 50 : Number(limitText), before });
    // R6 (S0-B) first: activityOut redacts restricted Connect changes; then the members-only redaction (movedRedaction).
    send(res, 200, { items: (await activityOut(ctxOf(req), items, { connect: Boolean(features.connectBoards) })).map(movedRedaction(roles)) });
  });

  // ---- People who can be assigned in a workspace (People columns). development_shared, and the local developer:
  // every active JARC user (all from the configured Microsoft tenant); role_based: the workspace's members.
  router.get("/workspaces/:workspaceId/people", async (req, res) => {
    const { workspace } = await access.workspace(req.actor, workspaceId(req), "VIEWER");
    allowOnly(req.query, ["q"], "the query");
    const q = (queryString(req.query.q, "q") ?? "").trim().toLowerCase().slice(0, 100);
    const everyone = access.sharedIn(workspace._id) || req.actor.kind === "development";
    const users = everyone ? await services.people.active() : await services.people.members(workspace._id);
    const items = users
      .filter((u) => u.status === "active" && (!q || `${u.displayName || ""} ${u.email || ""}`.toLowerCase().includes(q)))
      .map((u) => ({ id: `user:${u._id.toHexString()}`, displayName: u.displayName || u.email || "Unnamed user", email: u.email || null, isYou: u._id.equals(req.actor.userId) }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
    send(res, 200, { items });
  });

  return router;
}

module.exports = { resourceRoutes };
