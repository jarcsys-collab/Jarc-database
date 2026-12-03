// Small helpers shared by the resource services.
const { ApiError } = require("../middleware/errors");
const { redact } = require("../db/connection");
const { currentRequestId, currentVia } = require("../monitoring/request-context");

const notFound = (what) => new ApiError(404, "NOT_FOUND", `This ${what} doesn't exist or was deleted.`);
const conflict = (what, current) => new ApiError(409, "CONFLICT", `This ${what} was changed by someone else. Reload it and try again.`, { currentVersion: current.version });

// After a versioned update or delete matched nothing: 404 if the document is gone, otherwise 409 (stale version).
async function missingOrStale(repository, id, what) {
  const current = await repository.findById(id);
  return current ? conflict(what, current) : notFound(what);
}

// actorName is a snapshot of the actor's display name when the change was made (from the signed-in session, never
// from the request), so history stays readable if the person is renamed later. Older entries have none.
// requestId: the API request that made the change (monitoring/request-context.js), so an entry can be matched to the server
// log and to System Health's recent errors. Left out when the change didn't come from a request (workers, scripts).
function activityEntry({ workspaceId, boardId = null, recordId = null, actorUserId, actorName = null, action, entityType, entityId, changes = [], summary = "", now }) {
  const entry = { workspaceId, boardId, recordId, actorUserId, actorName: typeof actorName === "string" && actorName ? actorName.slice(0, 200) : null, action, entityType, entityId, changes, summary, createdAt: now };
  const requestId = currentRequestId();
  if (requestId) entry.requestId = requestId;
  // via: an external API write (routes/external-api.js) is recorded as its key's owner, plus the key that made it. Only the
  // fields below are stored, whatever the context holds.
  const via = currentVia();
  if (via?.kind === "api_token") entry.via = { kind: "api_token", tokenId: via.tokenId ?? null, tokenName: typeof via.tokenName === "string" ? via.tokenName.slice(0, 200) : null };
  return entry;
}

// Activity is history, not the source of truth: outside a transaction, a failure to append it is logged and the
// (already saved) change still succeeds.
async function appendActivity(activities, logger, entry) {
  try { await activities.append(entry); }
  catch (error) { logger.error(`[activity] could not record ${entry.action}: ${error?.name || "Error"} ${redact(error?.message || "")}`); }
}

// The scoped sweep after a cascade commit is a safety net for children created concurrently. The delete itself has
// already committed, so a failing sweep is logged and does not turn a successful delete into an error.
async function sweepAfterCommit(logger, what, fn) {
  try { return await fn(); }
  catch (error) { logger.error(`[cascade] post-commit sweep for ${what} failed: ${error?.name || "Error"} ${redact(error?.message || "")}`); return 0; }
}

// Field-level changes between two plain documents, for activity entries.
function fieldChanges(before, after, fields) {
  return fields.filter((field) => JSON.stringify(before[field]) !== JSON.stringify(after[field])).map((field) => ({ field, from: before[field] ?? null, to: after[field] ?? null }));
}

module.exports = { notFound, conflict, missingOrStale, activityEntry, appendActivity, fieldChanges, sweepAfterCommit };
