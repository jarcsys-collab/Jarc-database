// Access changes that fail without a known reason (plan 56 §12.6 / §14, owner D3). The revoking paths (account block / role /
// approval / workspace access, membership role change and removal, workspace deletion, Employee Management suspend / revoke /
// grant / restore, End sessions, membership changes) run in ONE transaction with their audit entry and the live-update epoch
// increment. When that transaction fails for a reason the code did not raise itself (an ApiError keeps its own code and message:
// conflicts, validation, last-admin rules…), the administrator must be told plainly what happened, never a generic error that
// could be read as "done", and pointed to the documented escalation.
//
//   CONFLICT                (409)  a duplicate key not handled by the path itself: unchanged from the API's generic mapping.
//   ACCESS_CHANGE_UNKNOWN   (503)  the commit's outcome is unknown, so it MAY have been saved and the message never claims either
//                                  way: MongoDB's "UnknownTransactionCommitResult" label, a write-concern error, or the codes
//                                  64 WriteConcernFailed / 79 UnknownReplWriteConcern / 100 UnsatisfiableWriteConcern /
//                                  91 ShutdownInProgress (unless the error says the transaction was aborted: TransientTransactionError).
//   ACCESS_CHANGE_NOT_SAVED (503)  anything else: the transaction aborted, nothing was saved, access is exactly as before. This
//                                  includes transient errors after the driver's retries (formerly 503 SERVICE_UNAVAILABLE) and
//                                  unexpected errors (formerly 500 INTERNAL_ERROR) on these paths only. API note: these routes are
//                                  session-only administration routes (no API token reaches them); clients that matched
//                                  SERVICE_UNAVAILABLE / INTERNAL_ERROR there now receive ACCESS_CHANGE_NOT_SAVED / _UNKNOWN.
//
// Called only at the OUTERMOST transaction: inside a caller's transaction the original error must propagate unchanged so that
// the driver can still retry a transient error (its labels would be lost here).
// Logged with the error class and code only: no person, ID, value or driver message. A non-driver error (a programming error such
// as a TypeError) also logs its stack FRAMES (file:line only; never the error's message, which could hold data).
const { MongoError } = require("mongodb");
const { ApiError } = require("../middleware/errors");

const ACCESS_CHANGE_MESSAGES = Object.freeze({
  ACCESS_CHANGE_NOT_SAVED: "Access was NOT changed: nothing was saved. Try again; if it keeps failing, follow the access-escalation procedure.",
  ACCESS_CHANGE_UNKNOWN: "It isn't known whether this access change was saved. Reload and check the current access before trying again; if it is still unclear, follow the access-escalation procedure."
});
const DUPLICATE_KEY = new Set([11000, 11001]);
const UNKNOWN_OUTCOME_CODES = new Set([64, 79, 91, 100]);

const label = (error, name) => typeof error?.hasErrorLabel === "function" && error.hasErrorLabel(name);
function unknownOutcome(error) {
  if (label(error, "UnknownTransactionCommitResult")) return true;
  if (label(error, "TransientTransactionError")) return false; // the transaction was aborted: nothing committed
  const wce = error?.writeConcernError || error?.errInfo?.writeConcernError || null;
  return Boolean(wce) || UNKNOWN_OUTCOME_CODES.has(error?.code) || UNKNOWN_OUTCOME_CODES.has(wce?.code);
}
// Stack frames only ("at fn (file:line:col)"), never the first line (the error's message).
const frames = (error) => String(error?.stack || "").split("\n").slice(1).map((l) => l.trim()).filter((l) => l.startsWith("at ")).slice(0, 8).join(" | ");

async function accessTransaction(connection, logger, what, fn) {
  try {
    return await connection.withTransaction(fn);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (DUPLICATE_KEY.has(error?.code)) throw new ApiError(409, "CONFLICT", "This item already exists.");
    const code = unknownOutcome(error) ? "ACCESS_CHANGE_UNKNOWN" : "ACCESS_CHANGE_NOT_SAVED";
    const driver = error instanceof MongoError || /^Mongo/.test(String(error?.name || ""));
    logger?.error?.(`[access] ${what}: ${code} (${error?.name || "Error"}${error?.code !== undefined ? ` ${String(error.code).slice(0, 40)}` : ""})${driver ? "" : ` stack: ${frames(error)}`}`);
    throw new ApiError(503, code, ACCESS_CHANGE_MESSAGES[code]);
  }
}

module.exports = { accessTransaction, ACCESS_CHANGE_MESSAGES };
