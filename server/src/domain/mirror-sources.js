// Which source columns a Mirror can show, and how (Column plan doc 35 §5.1 / §8.5; doc 24 D-M-2). ONE table, used both when a
// Mirror is read (services/related-service.js resolve → `source-type`) and when one is configured (doc 35 F2, checkMirrorSources),
// so a configuration that is accepted can never read as `source-type`, and the other way round.
//
// Two policies:
//   CURRENT: today's read-time rule, unchanged. Text counts as a numeric and a date source (asNumber / date-prefix parsing), and
//            People (owner) may be listed or counted.
//   STRICT:  doc 35 D-35-3, RECOMMENDED but NOT DECIDED by the owner. Text is no numeric or date source, and People is deferred
//            (directory authorization for another workspace isn't proven, doc 35 §8.5).
// SOURCE_POLICY selects the one in force. It stays CURRENT until the owner decides D-35-3. CAUTION: doc 35 §5.1 / §8.5 apply STRICT
// to NEW configurations. Flipping this constant alone would also make existing stored Mirrors (e.g. `sum` over text) read as
// `source-type`. Adopting STRICT therefore needs either the inventory (D-35-6) showing no such Mirror, or a config-only policy
// (sourceFits(show, type, STRICT) at configuration, CURRENT at read).
const NOT_MIRRORABLE = Object.freeze(new Set(["mirror", "connect", "files"])); // depth 1, no chains (D-M-2): refused under every policy
const NUMERIC_SHOWS = Object.freeze(new Set(["sum", "avg", "min", "max"]));
const DATE_SHOWS = Object.freeze(new Set(["earliest", "latest"]));

const CURRENT = Object.freeze({ name: "current", numeric: new Set(["number", "text"]), date: new Set(["date", "text"]), refused: NOT_MIRRORABLE });
const STRICT = Object.freeze({ name: "strict", numeric: new Set(["number"]), date: new Set(["date"]), refused: new Set([...NOT_MIRRORABLE, "owner"]) });
const SOURCE_POLICY = CURRENT; // D-35-3 pending: do not change without the owner's decision.

// show: a MIRROR_SHOWS value (missing = "list"); type: the source column's type. → true when that source can be shown that way.
function sourceFits(show, type, policy = SOURCE_POLICY) {
  const how = show ?? "list";
  if (policy.refused.has(type)) return false; // types come from COLUMN_TYPES (the schema refuses any other)
  if (NUMERIC_SHOWS.has(how)) return policy.numeric.has(type);
  if (DATE_SHOWS.has(how)) return policy.date.has(type);
  return true;
}

module.exports = { sourceFits, SOURCE_POLICY, CURRENT, STRICT, NOT_MIRRORABLE, NUMERIC_SHOWS, DATE_SHOWS };
