// Access epochs (live-auth-fix, plan 56 §9): two counters in the existing `counters` collection ({ _id, value }, read and written by
// _id only: no new collection, no new index). Every change that can TAKE AWAY access increments one of them INSIDE the same
// transaction as the change itself (the activity / account-audit append that already runs in that transaction does it):
//
//   liveAccessEpoch   member.removed, member.role_changed, workspace.deleted, board.moved (activities)
//   liveAccountEpoch  every account-audit entry except sign-ins, account creation and refused attempts (block, suspend, revoke,
//                     account role / status, End sessions, workspace access changes)
//
// Why this is clock-free and loses nothing: the increment becomes visible exactly when the revocation commits (same transaction).
// The live stream reads the epochs AFTER reading a batch of events; any event in that batch that was written after a revocation
// committed therefore sees that revocation's increment, and the stream re-checks access before judging the batch. No timestamp,
// cursor or overlap window is involved, so clock skew and late-committing transactions can't make a revocation be missed.
// Concurrent revocations conflict on the counter document and are retried by the driver's withTransaction (they are serialised).
const { COLLECTIONS } = require("../db/bootstrap");

const ACCESS_EPOCH = "liveAccessEpoch";
const ACCOUNT_EPOCH = "liveAccountEpoch";
const REVOKING_ACTIVITIES = Object.freeze(["member.removed", "member.role_changed", "workspace.deleted", "board.moved"]);
// admin_policy.readiness_verified: MO1's sign-in evidence (routes/auth.js, written without a transaction). Quiet so that an ordinary
// sign-in never makes every live stream re-check its session (plan 56 §12.5).
const QUIET_AUDIT = Object.freeze(["account.signed_in", "account.created", "employee.access.rejected", "admin_policy.readiness_verified"]);
// Reads that authorization depends on are pinned to the PRIMARY (plan 56 §12.3): the epochs, the session check, the access re-read and
// the boards' current workspaces must be at least as new as the event batch they judge. Set per operation, so it holds whatever the
// connection string's readPreference is (the main client sets none: the driver default is primary unless the URI says otherwise).
const PRIMARY = Object.freeze({ readPreference: "primary" });

const bump = (db, name, session) => db.collection(COLLECTIONS.counters).updateOne({ _id: name }, { $inc: { value: 1 } }, { upsert: true, ...(session ? { session } : {}) });

// → { access, account } (0 when a counter doesn't exist yet). One _id $in read.
async function readEpochs(db) {
  const docs = await db.collection(COLLECTIONS.counters).find({ _id: { $in: [ACCESS_EPOCH, ACCOUNT_EPOCH] } }, { projection: { _id: 1, value: 1 }, ...PRIMARY }).toArray();
  const get = (id) => Number(docs.find((d) => d._id === id)?.value || 0);
  return { access: get(ACCESS_EPOCH), account: get(ACCOUNT_EPOCH) };
}

// A session was deleted by sign-out (or replaced by a new sign-in in the same browser): liveAccountEpoch +1 AFTER the deletion, so
// every live stream re-checks its session (that one ends with "session-ended"; the others continue). Not a transaction (the
// deletion is one write); a failed increment is logged by error class only and the sign-out still succeeds: that session's
// streams then end at their next 30 s session check (the documented residual for this failure only).
async function sessionEnded(repos, logger = console) {
  const db = repos?.activities?.db;
  if (!db) return;
  try { await bump(db, ACCOUNT_EPOCH); } catch (error) { logger?.error?.(`[live] session end not signalled to live streams: ${error?.name || "Error"}`); }
}

module.exports = { ACCESS_EPOCH, ACCOUNT_EPOCH, REVOKING_ACTIVITIES, QUIET_AUDIT, PRIMARY, bump, readEpochs, sessionEnded };
