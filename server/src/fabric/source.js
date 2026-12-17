// What one dataset (datasets.js) can do right now, cached for 60 s: its indexes (listIndexes), its size
// (estimatedDocumentCount, collection metadata, no scan) and its earliest / latest date. From these, per sort:
//   indexed  a plain index with exactly the sort's keys (or their reverse) exists: queries hint it
//   small    no such index, but the dataset has at most FABRIC_UNINDEXED_SCAN_MAX documents: queries may run without an index
//            (still maxTimeMS, an inclusion projection and a limit; sorted in memory over the projected fields)
//   otherwise 503 FABRIC_INDEX_REQUIRED before any query is sent.
// The dates come from the date index (sort + limit 1, twice) or, in small mode, from one bounded aggregate; they are cached
// separately, so the cheap index re-check after an empty answer doesn't re-read them.
const { detectSorts, CACHE_MS } = require("./indexes");
const { fabricError, isFabricError } = require("./errors");
// The dataset's base filter (datasets.js) is part of every date-bound query too: excluded rows never shape the dates shown.
const { scoped } = require("./repository");

// The earliest date BSON can hold that JS can too: { field: { $gte: MIN_DATE } } keeps dates only (type bracketing) and gives an
// index bound.
const MIN_DATE = new Date(-8.64e15);
// Business Central's "no date" is 0001-01-01: a date before 1900 in a blankDateFields field is blank (filter-model.js
// BLANK_DATE_BEFORE, service.js outValue).
const BLANK_BEFORE = new Date(Date.UTC(1900, 0, 1));
// The most served rows rowCounts() counts (one index walk, under the query time limit): past it the count is reported unknown.
const ROW_COUNT_MAX = 5000000;

class DatasetSource {
  // dataset: a datasets.js entry. repository: FabricRepository. scanMax: config.unindexedScanMax.
  constructor({ dataset, repository, scanMax = 20000, cacheMs = CACHE_MS, now = Date.now }) {
    this.dataset = dataset;
    this.repository = repository;
    this.scanMax = scanMax;
    this.cacheMs = cacheMs;
    this.now = now;
    this.cached = null; this.loading = null;
    this.boundsCache = null; this.boundsLoading = null;
    this.countsCache = null;
  }

  // { estimate, hints: { sort: name|null }, missingIndexes, small } — throws FABRIC_SOURCE_MISSING when there's no collection.
  async info() {
    if (this.cached && this.now() - this.cached.at < this.cacheMs) return this.cached.value;
    this.loading ??= (async () => {
      const collection = this.dataset.collection;
      const list = await this.repository.listIndexes(collection);
      const { hints, missingIndexes } = detectSorts(this.dataset, list);
      const estimate = await this.repository.estimate(collection);
      const value = { estimate, hints, missingIndexes, small: Number.isInteger(estimate) && estimate <= this.scanMax };
      // The index names seen (internal, for index health only: kept beside the value, so /status never sees them).
      this.cached = { at: this.now(), value, names: (Array.isArray(list) ? list : []).map((i) => i?.name).filter((n) => typeof n === "string") };
      return value;
    })().finally(() => { this.loading = null; });
    return this.loading;
  }

  // How a query with this sort runs: { mode: "indexed", hint } | { mode: "small", hint: null }, or FABRIC_INDEX_REQUIRED.
  async plan(sortName) {
    const info = await this.info();
    const hint = info.hints[sortName];
    if (hint) return { mode: "indexed", hint };
    // Small mode is never decided from the cached size alone: the estimate (collection metadata, no scan) is re-read right
    // before every unindexed query; a collection grown past FABRIC_UNINDEXED_SCAN_MAX is FABRIC_INDEX_REQUIRED.
    if (info.small && await this.stillSmall()) return { mode: "small", hint: null };
    throw fabricError("FABRIC_INDEX_REQUIRED", { missingIndexes: info.missingIndexes.filter((m) => m.neededFor.includes(`sort:${sortName}`)) });
  }

  // A fresh estimate ≤ the threshold; otherwise the cached size is dropped (status then reports the larger one).
  async stillSmall() {
    const estimate = await this.repository.estimate(this.dataset.collection);
    if (Number.isInteger(estimate) && estimate <= this.scanMax) return true;
    this.invalidate();
    return false;
  }

  // The dataset's mode as a whole (its default sort): indexed | small | unavailable.
  static modeOf(info, dataset) {
    return info.hints[dataset.defaultSort] ? "indexed" : info.small ? "small" : "unavailable";
  }

  // { earliestDate, latestDate } (Date or null). Never fails for a timeout or an index problem: the dates are then null.
  // The cached dates are only reused while they were worked out the same way (same index, or small mode, or neither): dates
  // cached as null while an index was missing are dropped as soon as the index appears, instead of up to a minute later.
  async bounds() {
    const current = await this.info();
    const basis = current.hints[this.dataset.defaultSort] || (current.small ? "small" : "none");
    if (this.boundsCache && this.boundsCache.basis === basis && this.now() - this.boundsCache.at < this.cacheMs) return this.boundsCache.value;
    this.boundsLoading ??= (async () => {
      const info = await this.info();
      const ds = this.dataset, field = ds.dateField;
      const hint = info.hints[ds.defaultSort];
      let value = { earliestDate: null, latestDate: null };
      try {
        if (hint) {
          const one = async (dir) => {
            const [doc] = await this.repository.aggregate([{ $match: scoped(ds, { [field]: { $gte: MIN_DATE } }) }, { $sort: { [field]: dir } }, { $limit: 1 }, { $project: { _id: 0, [field]: 1 } }], { collection: ds.collection, hint });
            return doc?.[field] instanceof Date ? doc[field] : null;
          };
          value = { latestDate: await one(-1), earliestDate: await one(1) };
        } else if (info.small && await this.stillSmall()) {
          const [doc] = await this.repository.aggregate([
            { $match: scoped(ds, { [field]: { $gte: MIN_DATE } }) }, { $limit: this.scanMax + 1 }, { $project: { _id: 0, d: "$" + field } },
            { $group: { _id: null, min: { $min: "$d" }, max: { $max: "$d" } } }
          ], { collection: ds.collection, unindexed: true });
          value = { earliestDate: doc?.min instanceof Date ? doc.min : null, latestDate: doc?.max instanceof Date ? doc.max : null };
        }
      } catch (error) {
        if (!isFabricError(error) || ["FABRIC_SOURCE_MISSING", "FABRIC_UNSAFE_CREDENTIALS", "FABRIC_UNAVAILABLE"].includes(error.code)) throw error;
      }
      this.boundsCache = { at: this.now(), value, basis: hint || (info.small ? "small" : "none") };
      return value;
    })().finally(() => { this.boundsLoading = null; });
    return this.boundsLoading;
  }

  // The latest date that is not after `now` (Date or null): for a dataset whose default window must not follow a future-dated
  // row (datasets.js defaultWindowAtLatestPast). One query, hinted with the date index (or the small-mode scan); only asked for
  // while the latest date is in the future. Null when there is none, or it can't be read without a scan or in time.
  async latestNotAfter(now) {
    const ds = this.dataset, field = ds.dateField;
    const info = await this.info();
    const hint = info.hints[ds.defaultSort];
    const match = { $match: scoped(ds, { [field]: { $gte: MIN_DATE, $lte: now } }) };
    try {
      if (hint) {
        const [doc] = await this.repository.aggregate([match, { $sort: { [field]: -1 } }, { $limit: 1 }, { $project: { _id: 0, [field]: 1 } }], { collection: ds.collection, hint });
        return doc?.[field] instanceof Date ? doc[field] : null;
      }
      if (info.small && await this.stillSmall()) {
        const [doc] = await this.repository.aggregate([match, { $limit: this.scanMax + 1 }, { $project: { _id: 0, d: "$" + field } }, { $group: { _id: null, max: { $max: "$d" } } }], { collection: ds.collection, unindexed: true });
        return doc?.max instanceof Date ? doc.max : null;
      }
    } catch (error) {
      if (!isFabricError(error) || ["FABRIC_SOURCE_MISSING", "FABRIC_UNSAFE_CREDENTIALS", "FABRIC_UNAVAILABLE"].includes(error.code)) throw error;
    }
    return null;
  }

  // bounds() as /status SHOWS them. The same object for every dataset but one whose date field itself is listed in
  // blankDateFields (purchase orders): there Business Central's "no date" (0001-01-01, anything before 1900) is not a date to
  // report, so the earliest date is the earliest REAL one and a latest date before 1900 is null. One more query (hinted, or the
  // small-mode scan), only while such a row exists; kept for as long as the bounds it was worked out from. Display only:
  // windows, sorts, cursors and the export keep using bounds(), so a blank-dated row is still paged and exported.
  async shownBounds() {
    const b = await this.bounds();
    const ds = this.dataset, field = ds.dateField;
    const blank = (d) => d instanceof Date && d < BLANK_BEFORE;
    if (!ds.blankDateFields.includes(field) || !blank(b.earliestDate)) return b;
    if (this.shownCache && this.shownCache.of === b) return this.shownCache.value;
    const value = { earliestDate: null, latestDate: blank(b.latestDate) ? null : b.latestDate };
    if (value.latestDate) {
      try {
        const info = await this.info();
        const hint = info.hints[ds.defaultSort];
        const match = { $match: scoped(ds, { [field]: { $gte: BLANK_BEFORE } }) };
        if (hint) {
          const [doc] = await this.repository.aggregate([match, { $sort: { [field]: 1 } }, { $limit: 1 }, { $project: { _id: 0, [field]: 1 } }], { collection: ds.collection, hint });
          value.earliestDate = doc?.[field] instanceof Date ? doc[field] : null;
        } else if (info.small && await this.stillSmall()) {
          const [doc] = await this.repository.aggregate([match, { $limit: this.scanMax + 1 }, { $project: { _id: 0, d: "$" + field } }, { $group: { _id: null, min: { $min: "$d" } } }], { collection: ds.collection, unindexed: true });
          value.earliestDate = doc?.min instanceof Date ? doc.min : null;
        }
      } catch (error) {
        if (!isFabricError(error) || ["FABRIC_SOURCE_MISSING", "FABRIC_UNSAFE_CREDENTIALS", "FABRIC_UNAVAILABLE"].includes(error.code)) throw error;
      }
    }
    this.shownCache = { of: b, value };
    return value;
  }

  // Three row counts, for a dataset whose row rule leaves source rows out (datasets.js rowCounts; issuance):
  //   raw       the collection's rows, from collection METADATA (estimatedDocumentCount: no scan, so an estimate)
  //   included  the rows the row rule serves: ONE count of the rule alone, over the dataset's own (partial) index, which holds
  //             exactly those rows, or unindexed in small mode. Exact at the time it ran. Null when it can't be counted
  //             without a scan (no index and not small), ran out of time, or reached ROW_COUNT_MAX.
  //   excluded  raw − included (an estimate, because raw is). Null when included is, and ALSO null when the estimate is
  //             below the included count (the metadata is stale or the collection is changing): the difference is then
  //             unknown, and it is reported as unknown, never as a silent 0. raw and included are still reported as read.
  // The raw rows are NEVER counted by scanning them. Cached like the dates.
  async rowCounts() {
    const info = await this.info();
    const basis = info.hints[this.dataset.defaultSort] || (info.small ? "small" : "none");
    if (this.countsCache && this.countsCache.basis === basis && this.now() - this.countsCache.at < this.cacheMs) return this.countsCache.value;
    const raw = Number.isInteger(info.estimate) ? info.estimate : null;
    const hint = info.hints[this.dataset.defaultSort];
    let included = null;
    try {
      if (hint || (info.small && await this.stillSmall())) {
        const n = await this.repository.countMatching(this.dataset, {}, { hint: hint || null, limit: ROW_COUNT_MAX + 1 });
        included = Number.isInteger(n) && n <= ROW_COUNT_MAX ? n : null;
      }
    } catch (error) {
      if (!isFabricError(error) || ["FABRIC_SOURCE_MISSING", "FABRIC_UNSAFE_CREDENTIALS", "FABRIC_UNAVAILABLE"].includes(error.code)) throw error;
    }
    const value = { raw, included, excluded: raw === null || included === null || raw < included ? null : raw - included, rawIsEstimate: true };
    this.countsCache = { at: this.now(), value, basis };
    return value;
  }

  // The rows no date window can ever match: the date field null, missing, of another type, or a date before MIN_DATE (the
  // complement of the window queries' { $gte: MIN_DATE } type bracket). On the date index this is an index-bounded range (the
  // complement of [MIN_DATE, latest date]), so it reads only the undated keys. The base filter is added by the repository.
  static undatedMatch(dataset) { return { [dataset.dateField]: { $not: { $gte: MIN_DATE } } }; }

  // Whether at least one row the dataset serves (base filter applied) is undated: true | false; null when it can't be checked
  // without a scan (no date index and not small). One count, limit 1, hinted with the date index (or unindexed in small mode).
  async hasUndated() {
    const info = await this.info();
    const hint = info.hints[this.dataset.defaultSort];
    if (!hint && !(info.small && await this.stillSmall())) return null;
    return (await this.repository.countMatching(this.dataset, DatasetSource.undatedMatch(this.dataset), { hint: hint || null, limit: 1 })) > 0;
  }

  // Index health (health.js), read-only, never a query: when info() last succeeded (ms, or null) and the index names it saw.
  get cachedAt() { return this.cached ? this.cached.at : null; }
  get indexNames() { return this.cached ? [...this.cached.names] : null; }

  // After a query on a dropped collection (MongoDB answers it with nothing, not an error) or a vanished index.
  invalidate({ bounds = false } = {}) { this.cached = null; if (bounds) { this.boundsCache = null; this.countsCache = null; } }
}

module.exports = { DatasetSource, MIN_DATE };
