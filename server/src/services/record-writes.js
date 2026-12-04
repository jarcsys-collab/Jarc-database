// One write path for a single record, shared by the session API (routes/resources.js: POST /boards/:boardId/records and
// PATCH /records/:recordId) and the external API's write routes (routes/external-api.js). Both go through exactly the same steps,
// in the same order, so an API key can never write anything a signed-in employee couldn't, and no route has its own MongoDB
// shortcut:
//
//   create  access.board(actor, boardId, "MEMBER") → writable(board) → afterWritable(board) → related.checkLinks (create)
//           → records.create(boardId, body, actor, peopleRule) → { board, doc, dropped }
//   update  access.record(actor, recordId, "MEMBER") → records.board → writable(board) → related.checkLinks (update)
//           → afterLinks(board, record) → records.update(recordId, body, actor, peopleRule) → { board, record, doc, dropped }
//
// The hooks only keep each caller's own checks where they always were (the session routes check their query string there), so
// session behaviour is unchanged. Responses are left to the caller: the session API serializes through recordsOut, the external
// API through its own record shape. The record service brings the validation, version checks, R4/conversion fences, People rule,
// write guards and the activity entry (which feeds live updates); the related service the Connect checks.
const { ApiError } = require("../middleware/errors");
const { isObject } = require("../validation/common");

// Boards synchronized from monday.com are read-only here: their records and schema change only through the sync.
const readOnly = () => new ApiError(403, "READ_ONLY_BOARD", "This board is synchronized from monday.com and is read-only in JARC.");
const writable = (board) => { if (board?.source?.readOnly) throw readOnly(); };

// Every values object a write carries: one record (values), a batch create (records[].values), a bulk update (items[].values).
const valuesIn = (body) => (isObject(body) ? [body.values, ...(Array.isArray(body.records) ? body.records.map((r) => r?.values) : []), ...(Array.isArray(body.items) ? body.items.map((i) => i?.values) : [])].filter(isObject) : []);
// The writes of a body for checkLinks: create paths carry no stored values.
const createWrites = (body) => valuesIn(body).map((values) => ({ values, current: null }));

// C3.1-1 the single relationship writer (relations/record-links.js): ONLY while Connect is on AND the record link index check
// exists and passed (server.js runs it only while Connect is on) AND the records service has a database connection. Built on
// first use, never while Connect is off (with the switch off no Connect key reaches a write: checkLinks refuses it first).
// When it is in use, checkLinks only authorizes; the existence / archived checks, the tolerant drop, the cell and the
// link index rows happen together in the write's transaction (services/record-service.js). Without it (tests without the
// index check) the R6 behaviour is unchanged: checkLinks validates and nothing writes the link index.
// → () => RecordLinkService | null. Shared by the session routes and the external API, so both write the link index the same way.
function connectLinkWriter({ services, features, relations }) {
  let linkService = null;
  return () => {
    if (!features?.connectBoards || !relations || relations.status?.()?.ok !== true || !services?.records?.connection) return null;
    // The deletion paths and these writes share the one RecordLinkService createApp attached while Connect is on.
    // G-1: either way the gate is R4's per-board queue (write-guard boardGate).
    const { RecordLinkService } = require("../relations/record-links");
    const { boardGate } = require("../conversion/write-guard");
    return (linkService ??= services.records.recordLinks || new RecordLinkService({ db: services.records.connection.db, connection: services.records.connection, gate: boardGate }));
  };
}
// The linking options of one write, and its dropped counts: from the writer (inside the transaction) when it ran, otherwise from checkLinks.
const linking = (links) => ({ links, report: {} });
const droppedOf = (checked, linkOpts) => linkOpts.report.dropped || checked.dropped;

// services: the data layer's services (records); related: the RelatedService of the caller (Connect / Mirror checks);
// features.connectBoards: whether links may be written at all (JARC_FEATURE_CONNECT_BOARDS); linkWriter: connectLinkWriter(…) or
// null (no single writer: the R6 behaviour).
function recordWrites({ services, access, related, features = { connectBoards: true }, linkWriter = null }) {
  // Who may be named in a People cell: everyone active under development_shared (and for the local developer), otherwise the
  // record's workspace's active members. Members-only workspaces: never everyone (access.sharedIn).
  const peopleRule = (actor, workspaceId) => ({ everyone: access.sharedIn(workspaceId) || actor.kind === "development" });
  const ctxValue = (ctx) => (typeof ctx === "function" ? ctx() : ctx);

  // id: a pre-assigned record ObjectId (the external API's idempotent create); only passed on when given.
  async function create({ actor, ctx, boardId, body, id = null, afterWritable = null }) {
    const { board } = await access.board(actor, boardId, "MEMBER");
    writable(board);
    if (afterWritable) await afterWritable(board);
    const linkOpts = linking(linkWriter ? linkWriter() : null);
    const checked = await related.checkLinks(ctxValue(ctx), board, createWrites(body), { allowWrite: features.connectBoards, mode: "create", authorizeOnly: Boolean(linkOpts.links) });
    const people = peopleRule(actor, board.workspaceId);
    const options = { ...(id ? { id } : {}), ...(linkOpts.links ? linkOpts : {}) };
    const doc = await (Object.keys(options).length ? services.records.create(board._id, body, actor, people, options) : services.records.create(board._id, body, actor, people));
    return { board, doc, dropped: droppedOf(checked, linkOpts) };
  }

  async function update({ actor, ctx, recordId, body, afterLinks = null }) {
    const { record } = await access.record(actor, recordId, "MEMBER");
    const board = await services.records.board(record.boardId);
    writable(board);
    const linkOpts = linking(linkWriter ? linkWriter() : null);
    const checked = await related.checkLinks(ctxValue(ctx), board, valuesIn(body).map((values) => ({ values, current: record.values || {} })), { allowWrite: features.connectBoards, mode: "update", authorizeOnly: Boolean(linkOpts.links) });
    if (afterLinks) await afterLinks(board, record);
    const people = peopleRule(actor, board.workspaceId);
    const doc = await (linkOpts.links ? services.records.update(record._id, body, actor, people, linkOpts) : services.records.update(record._id, body, actor, people));
    return { board, record, doc, dropped: droppedOf(checked, linkOpts) };
  }

  return { create, update, peopleRule };
}

module.exports = { recordWrites, writable, readOnly, valuesIn, createWrites, connectLinkWriter, linking, droppedOf };
