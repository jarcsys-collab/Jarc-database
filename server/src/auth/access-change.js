// Access changes that fail without a known reason (plan 56 §12.6 / §14, owner D3). The revoking paths (account block / role /
// approval / workspace access, membership role change and removal, Employee Management suspend / revoke / grant / restore,
// End sessions, membership changes) run in ONE transaction with their audit entry and the live-update epoch increment. When that
// transaction fails for a reason the code did not raise itself (an ApiError keeps its own code and message: conflicts,
// validation, last-admin rules…), the administrator must be told plainly that NOTHING changed, never a generic error that could
// be read as "done", and pointed to the documented escalation.
//
//   ACCESS_CHANGE_NOT_SAVED (503)  the transaction aborted: nothing was saved, access is exactly as before.
//   ACCESS_CHANGE_UNKNOWN   (503)  the commit's outcome is unknown (MongoDB "UnknownTransactionCommitResult" after the driver's
//                                  retries): it MAY have been saved, so the message never claims either way.
//
// Called only at the OUTERMOST transaction: inside a caller's transaction the original error must propagate unchanged so that
// the driver can still retry a transient error (its labels would be lost here).
// Logged with the error class and code only: no person, ID, value or driver message.
const { ApiError } = require("../middleware/errors");

const ACCESS_CHANGE_MESSAGES = Object.freeze({
  ACCESS_CHANGE_NOT_SAVED: "Access was NOT changed: nothing was saved. Try again; if it keeps failing, follow the access-escalation procedure.",
  ACCESS_CHANGE_UNKNOWN: "It isn't known whether this access change was saved. Reload and check the current access before trying again; if it is still unclear, follow the access-escalation procedure."
});

const unknownCommit = (error) => typeof error?.hasErrorLabel === "function" && error.hasErrorLabel("UnknownTransactionCommitResult");

async function accessTransaction(connection, logger, what, fn) {
  try {
    return await connection.withTransaction(fn);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    const code = unknownCommit(error) ? "ACCESS_CHANGE_UNKNOWN" : "ACCESS_CHANGE_NOT_SAVED";
    logger?.error?.(`[access] ${what}: ${code} (${error?.name || "Error"}${error?.code !== undefined ? ` ${String(error.code).slice(0, 40)}` : ""})`);
    throw new ApiError(503, code, ACCESS_CHANGE_MESSAGES[code]);
  }
}

module.exports = { accessTransaction, ACCESS_CHANGE_MESSAGES };
