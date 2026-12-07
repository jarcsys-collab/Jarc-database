// Record versions and conversion writes (G4; spec 18-G4-INTEGRATION-AND-DATABASE-SPEC.md §2.6).
//
// A record's `version` still goes up by one on EVERY change of the stored record, including the cells a column conversion
// rewrites (apply, verify re-passes, cancel restore, undo, O10 deferred defaults): caches, the browser's diff, the token API's
// readers and the import rollback all keep seeing every change. What changes is which stale versions a record write accepts.
//
// The engine notes its own writes on the record, in the same update:
//   conversionRun = { from, to, keys }   versions from+1 … to were ALL written by conversion jobs, to the column keys `keys`
// It extends the run when the record's version is still run.to (only conversion writes since), otherwise starts a new one at
// the record's current version. Any other write moves `version` past run.to, which ends the run (nothing to clear).
//
// A versioned record write (update or delete) based on expectedVersion E is accepted when
//   version == E                                                  (as before), or
//   run.from <= E < version == run.to and the write names no key in run.keys
// i.e. everything that happened since the writer's read was a conversion rewriting OTHER columns. The write only $sets the
// fields it names (dotted values.<key> paths), so the converted cells are kept; the response carries the record as stored
// (new version, converted cells), and the browser merges those cells into its row (ResourceApiAdapter.updateRecords).
// Everything else stays a 409 CONFLICT: a stale write that names a converted column (a tab that still shows the old value
// can't overwrite the converted one), and any write after another person's change (even to a different column — the
// record-level rule is unchanged). Writes to a column while it is locked are refused before this (409 COLUMN_CONVERTING).
// Older releases ignore conversionRun and compare versions exactly (safe: they only refuse more).
const RUN = "conversionRun";

// The query clause for "the stored record accepts a write based on expectedVersion that names `keys`".
function versionClause(expectedVersion, keys = []) {
  const run = { version: { $gt: expectedVersion }, [`${RUN}.from`]: { $lte: expectedVersion }, $expr: { $eq: [`$${RUN}.to`, "$version"] } };
  if (keys.length) run[`${RUN}.keys`] = { $nin: [...new Set(keys)] };
  return { $or: [{ version: expectedVersion }, run] };
}

// The same rule on a record read in the writing transaction (batch pre-checks).
function versionAccepts(record, expectedVersion, keys = []) {
  if (!record) return false;
  if (record.version === expectedVersion) return true;
  const run = record[RUN];
  if (!run || !Number.isInteger(record.version) || run.to !== record.version || !(run.from <= expectedVersion && expectedVersion < record.version)) return false;
  const touched = new Set(run.keys || []);
  return !keys.some((k) => touched.has(k));
}

// The conversion's update of one record (read in the engine's transaction, with version and conversionRun): the filter part
// that pins the version read and the $set part with the run after this write. Null for a record without an integer version
// (none is written by this application; such a record is then written as before, without a run).
function conversionWrite(record, key) {
  if (!Number.isInteger(record?.version)) return null;
  const run = record[RUN], extend = run && run.to === record.version && Number.isInteger(run.from);
  const next = extend ? { from: run.from, to: record.version + 1, keys: [...new Set([...(run.keys || []), key])] } : { from: record.version, to: record.version + 1, keys: [key] };
  return { filter: { version: record.version }, set: { [RUN]: next } };
}

module.exports = { RUN, versionClause, versionAccepts, conversionWrite };
