// TEST-ONLY: an in-memory stand-in for the Fabric MongoDB (FactSales), with just the query semantics src/fabric/repository.js
// uses: $match (equality, $eq/$gt/$gte/$lt/$lte/$ne/$in/$nin/$regex/$not/$type/$exists/$or/$and/$nor/$expr; Decimal128 compared
// exactly), $project, $addFields, $group ($sum/$max/$min/$addToSet/
// $push), $sort, $limit, $facet, and the expressions $ifNull, $cond, $eq, $ne, $gt, $lt, $or, $and, $concat, $toString, $toDouble, $convert
// (to decimal), $multiply, $subtract, $divide and $getField. It follows MongoDB's BSON ordering (null first) and its hint rule
// (a hint naming no index fails). Synthetic data only. It has NO write methods: any write attempt throws a TypeError.
const { Decimal128, ObjectId } = require("mongodb");
const { createApp } = require("../../src/app");
const { MemoryStateRepository } = require("../../src/repositories/memory-state-repository");
const { MongoConnection } = require("../../src/db/connection");
const { ensureDatabase } = require("../../src/db/bootstrap");
const { createDataLayer } = require("../../src/data-layer");
const { MemoryFileStore } = require("../../src/files/file-store");
const { FakeMongoClient } = require("./fake-mongo");

const isDec = (v) => v?._bsontype === "Decimal128";
const isOid = (v) => v?._bsontype === "ObjectId";
const num = (v) => (isDec(v) ? Number(v.toString()) : v);
const isNum = (v) => typeof v === "number" || isDec(v);
const dec = (n) => Decimal128.fromString(String(n));
// Two Decimal128 values compared exactly (as MongoDB does), from their text: no rounding through a JS number.
function decParts(text) {
  const m = /^([+-]?)(\d+)(?:\.(\d+))?(?:E([+-]?\d+))?$/i.exec(text);
  if (!m) return null;
  const frac = m[3] || "";
  return { n: BigInt(`${m[1] === "-" ? "-" : ""}${m[2]}${frac}`), scale: frac.length - Number(m[4] || 0) };
}
function decCmp(x, y) {
  const a = decParts(x), b = decParts(y);
  if (!a || !b) return Number(x) - Number(y);
  const s = Math.max(a.scale, b.scale);
  const p = (d) => (s - d.scale >= 0 ? d.n * 10n ** BigInt(s - d.scale) : d.n / 10n ** BigInt(d.scale - s));
  const l = p(a), r = p(b);
  return l < r ? -1 : l > r ? 1 : 0;
}
// BSON comparison order: missing/null, numbers, strings, objects, arrays, ObjectId, booleans, dates.
const rank = (v) => (v === undefined || v === null ? 1 : isNum(v) ? 2 : typeof v === "string" ? 3 : isOid(v) ? 7 : typeof v === "boolean" ? 8 : v instanceof Date ? 9 : Array.isArray(v) ? 5 : 4);
function cmp(a, b) {
  const ra = rank(a), rb = rank(b);
  if (ra !== rb) return ra - rb;
  switch (ra) {
    case 1: return 0;
    case 2: {
      if (isDec(a) && isDec(b)) return decCmp(a.toString(), b.toString());
      // As MongoDB orders numbers: NaN is below every other number and equal to itself (a JS subtraction would make NaN, and
      // Infinity next to Infinity, "equal to everything": rows could then be skipped by a keyset that MongoDB serves).
      const x = num(a), y = num(b);
      if (Number.isNaN(x) || Number.isNaN(y)) return Number.isNaN(x) ? (Number.isNaN(y) ? 0 : -1) : 1;
      return x < y ? -1 : x > y ? 1 : 0;
    }
    case 3: return a < b ? -1 : a > b ? 1 : 0;
    case 7: { const x = a.toHexString(), y = b.toHexString(); return x < y ? -1 : x > y ? 1 : 0; }
    case 8: return Number(a) - Number(b);
    // An invalid Date stands for a stored date outside what JavaScript can hold (the driver reads those as Invalid Date); here
    // it is modelled as BELOW every other date (so below the dated range, as MongoDB places a date before the earliest JS date).
    case 9: { const x = Number.isNaN(a.getTime()) ? -Infinity : a.getTime(), y = Number.isNaN(b.getTime()) ? -Infinity : b.getTime(); return x < y ? -1 : x > y ? 1 : 0; }
    case 4: { // documents: field by field (name, then value), as MongoDB compares them
      const x = Object.entries(a), y = Object.entries(b);
      for (let i = 0; i < Math.min(x.length, y.length); i += 1) {
        const c = (x[i][0] < y[i][0] ? -1 : x[i][0] > y[i][0] ? 1 : 0) || cmp(x[i][1], y[i][1]);
        if (c) return c;
      }
      return x.length - y.length;
    }
    default: { const x = JSON.stringify(a), y = JSON.stringify(b); return x < y ? -1 : x > y ? 1 : 0; }
  }
}
const get = (doc, path) => path.split(".").reduce((v, k) => (v === null || v === undefined || typeof v !== "object" ? undefined : v[k]), doc);
const isOperators = (v) => v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date) && !v._bsontype && Object.keys(v).length > 0 && Object.keys(v).every((k) => k.startsWith("$"));
const sameType = (a, b) => rank(a) === rank(b);

// $type names/numbers the compiler may emit.
const TYPE_OF = { null: (v) => v === null, 10: (v) => v === null, string: (v) => typeof v === "string", 2: (v) => typeof v === "string", bool: (v) => typeof v === "boolean", 8: (v) => typeof v === "boolean", date: (v) => v instanceof Date, 9: (v) => v instanceof Date, decimal: isDec, 19: isDec, double: (v) => typeof v === "number", 1: (v) => typeof v === "number",
  // The rest of the value types a row rule names (datasets.js VALUE_TYPES). A JS number is the fake's only number, so it is a
  // "double"; int and long match only the driver's own wrappers.
  int: (v) => v?._bsontype === "Int32", long: (v) => v?._bsontype === "Long", objectId: isOid, timestamp: (v) => v?._bsontype === "Timestamp",
  binData: (v) => v?._bsontype === "Binary" || Buffer.isBuffer(v), regex: (v) => v instanceof RegExp || v?._bsontype === "BSONRegExp", array: (v) => Array.isArray(v),
  object: (v) => v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof RegExp) && !Buffer.isBuffer(v) && !v._bsontype };
// A partial index serves only a query that carries the index's own expression: MongoDB finds no plan for a hinted partial index
// otherwise. `filter` carries `expression` when it IS it or ANDs it in (repository.js scoped).
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const carries = (filter, expression) => Boolean(filter) && (sameJson(filter, expression) || (Array.isArray(filter.$and) && filter.$and.some((part) => carries(part, expression))));
function matches(doc, filter) {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === "$or") { if (!cond.some((f) => matches(doc, f))) return false; continue; }
    if (key === "$and") { if (!cond.every((f) => matches(doc, f))) return false; continue; }
    if (key === "$nor") { if (cond.some((f) => matches(doc, f))) return false; continue; }
    if (key === "$expr") { if (!evaluate(cond, doc)) return false; continue; }
    if (key.startsWith("$")) throw new Error(`fabric-fake: unsupported ${key}`);
    const v = get(doc, key);
    if (!isOperators(cond)) { if (!matchOps(v, { $eq: cond })) return false; continue; }
    if (!matchOps(v, cond)) return false;
  }
  return true;
}
// One field's operator object, MongoDB style (type bracketing for ranges; null also matches missing).
// An ARRAY in the field is matched as MongoDB matches it in a query: each operator holds when the array as one value OR ANY ONE
// of its elements satisfies it (different operators may be satisfied by different elements: { $gte: a, $lt: b } without
// $elemMatch); $ne / $nin / $not are the negations of that. ($expr is different, there and here: it compares the array as ONE
// value, evaluate() below.)
function matchOps(v, cond) {
  const any = (test) => test(v) || (Array.isArray(v) && v.some((element) => test(element)));
  const same = (x, want) => (want === null ? x === null || x === undefined : sameType(x, want) && cmp(x, want) === 0);
  const equal = (want) => any((x) => same(x, want));
  for (const [op, arg] of Object.entries(cond)) {
    let ok;
    switch (op) {
      case "$eq": ok = equal(arg); break;
      case "$gt": ok = any((x) => sameType(x, arg) && cmp(x, arg) > 0); break;
      case "$gte": ok = arg === null ? equal(null) : any((x) => sameType(x, arg) && cmp(x, arg) >= 0); break;
      case "$lt": ok = any((x) => sameType(x, arg) && cmp(x, arg) < 0); break;
      case "$lte": ok = arg === null ? equal(null) : any((x) => sameType(x, arg) && cmp(x, arg) <= 0); break;
      case "$ne": ok = !equal(arg); break;
      case "$in": ok = arg.some((a) => equal(a)); break;
      case "$nin": ok = !arg.some((a) => equal(a)); break;
      case "$regex": ok = any((x) => typeof x === "string" && new RegExp(arg, cond.$options || "").test(x)); break;
      case "$options": ok = true; break;
      case "$exists": ok = (v !== undefined) === Boolean(arg); break;
      // One type, or a list of types (any of them).
      case "$type": { const tests = (Array.isArray(arg) ? arg : [arg]).map((a) => { const t = TYPE_OF[a]; if (!t) throw new Error(`fabric-fake: unsupported $type ${a}`); return t; }); ok = v !== undefined && any((x) => tests.some((t) => t(x))); break; }
      case "$not": { if (!isOperators(arg)) throw new Error("fabric-fake: $not needs an operator object"); ok = !matchOps(v, arg); break; }
      default: throw new Error(`fabric-fake: unsupported ${op}`);
    }
    if (!ok) return false;
  }
  return true;
}

const arith = (args, fn) => {
  if (args.some((a) => a === null || a === undefined)) return null;
  const result = fn(...args.map(num));
  return args.some(isDec) ? dec(result) : result;
};
const DECIMAL_TEXT = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
function evaluate(expr, doc) {
  if (typeof expr === "string") {
    if (expr === "$$REMOVE") return undefined;
    if (expr === "$$ROOT" || expr === "$$CURRENT") return doc;
    return expr.startsWith("$") ? get(doc, expr.slice(1)) : expr;
  }
  if (Array.isArray(expr)) return expr.map((e) => evaluate(e, doc));
  if (expr === null || typeof expr !== "object" || expr instanceof Date || expr._bsontype) return expr;
  const keys = Object.keys(expr);
  if (keys.length === 1 && keys[0].startsWith("$")) {
    const op = keys[0], arg = expr[op];
    const args = () => arg.map((a) => evaluate(a, doc));
    switch (op) {
      case "$literal": return arg;
      case "$ifNull": { const [a, b] = arg; const v = evaluate(a, doc); return v === null || v === undefined ? evaluate(b, doc) : v; }
      case "$cond": { const [c, t, f] = Array.isArray(arg) ? arg : [arg.if, arg.then, arg.else]; return evaluate(c, doc) ? evaluate(t, doc) : evaluate(f, doc); }
      case "$eq": { const [a, b] = args(); return (a === undefined) === (b === undefined) && cmp(a, b) === 0; }
      case "$ne": { const [a, b] = args(); return !((a === undefined) === (b === undefined) && cmp(a, b) === 0); }
      case "$gt": { const [a, b] = args(); return cmp(a, b) > 0; }
      case "$lt": { const [a, b] = args(); return cmp(a, b) < 0; }
      case "$or": return args().some(Boolean);
      case "$and": return args().every(Boolean);
      case "$isArray": return Array.isArray(evaluate(Array.isArray(arg) ? arg[0] : arg, doc));
      case "$concat": { const parts = args(); return parts.some((p) => typeof p !== "string") ? null : parts.join(""); }
      case "$toString": { const v = evaluate(arg, doc); return v === null || v === undefined ? null : isDec(v) || isOid(v) ? v.toString() : String(v); }
      case "$toDouble": { const v = evaluate(arg, doc); return v === null || v === undefined ? null : Number(num(v)); }
      case "$multiply": return arith(args(), (...n) => n.reduce((x, y) => x * y, 1));
      case "$subtract": return arith(args(), (a, b) => a - b);
      case "$divide": return arith(args(), (a, b) => { if (b === 0) throw Object.assign(new Error("can't divide by zero"), { code: 16608 }); return a / b; });
      case "$convert": {
        if (arg.to !== "decimal") throw new Error(`fabric-fake: unsupported $convert to ${arg.to}`);
        const v = evaluate(arg.input, doc);
        if (v === null || v === undefined) return arg.onNull;
        if (isDec(v)) return v;
        if (typeof v === "number") return dec(v);
        if (typeof v === "string" && DECIMAL_TEXT.test(v)) return Decimal128.fromString(v);
        return arg.onError;
      }
      case "$getField": { if (typeof arg !== "string") throw new Error("fabric-fake: only the $getField shorthand is supported"); return doc?.[arg]; }
      default: throw new Error(`fabric-fake: unsupported expression ${op}`);
    }
  }
  return Object.fromEntries(keys.map((k) => [k, evaluate(expr[k], doc)]).filter(([, v]) => v !== undefined));
}

const keyOf = (v) => JSON.stringify(v, (k, x) => (x instanceof Date ? `D:${x.toISOString()}` : x === undefined ? null : x));
function group(rows, spec) {
  const groups = new Map();
  for (const row of rows) {
    const id = evaluate(spec._id, row);
    const k = keyOf(id ?? null);
    if (!groups.has(k)) groups.set(k, { _id: id ?? null, rows: [] });
    groups.get(k).rows.push(row);
  }
  return [...groups.values()].map(({ _id, rows: members }) => {
    const out = { _id };
    for (const [field, acc] of Object.entries(spec)) {
      if (field === "_id") continue;
      const [op] = Object.keys(acc), e = acc[op];
      const values = members.map((r) => evaluate(e, r));
      switch (op) {
        case "$sum": { const nums = values.filter(isNum); const total = nums.reduce((s, v) => s + num(v), 0); out[field] = nums.some(isDec) ? dec(total) : total; break; }
        case "$max": case "$min": { const present = values.filter((v) => v !== null && v !== undefined); out[field] = present.length ? present.reduce((a, b) => ((op === "$max" ? cmp(b, a) > 0 : cmp(b, a) < 0) ? b : a)) : null; break; }
        case "$addToSet": { const set = []; for (const v of values) if (v !== undefined && !set.some((s) => sameType(s, v) && cmp(s, v) === 0)) set.push(v); out[field] = set; break; }
        case "$push": out[field] = values.filter((v) => v !== undefined); break;
        case "$first": out[field] = values[0] ?? null; break;
        default: throw new Error(`fabric-fake: unsupported accumulator ${op}`);
      }
    }
    return out;
  });
}

function project(doc, spec) {
  const out = {};
  if (spec._id !== 0 && spec._id !== false && doc._id !== undefined && (spec._id === undefined || spec._id === 1 || spec._id === true)) out._id = doc._id;
  for (const [k, v] of Object.entries(spec)) {
    if (k === "_id" && (v === 0 || v === false || v === 1 || v === true)) continue;
    if (v === 1 || v === true) { if (k.includes(".")) throw new Error("fabric-fake: dotted inclusion"); if (doc[k] !== undefined) out[k] = doc[k]; continue; }
    if (v === 0 || v === false) throw new Error("fabric-fake: exclusion in an inclusion projection");
    const value = evaluate(v, doc);
    if (value !== undefined) out[k] = value;
  }
  return out;
}

// A sort key as MongoDB takes it from an ARRAY: its lowest element going up, its highest going down (an empty array: no value,
// placed here with null / missing; MongoDB puts it just below null). Any other value is its own key.
const sortKey = (v, d) => (Array.isArray(v) ? (v.length ? v.reduce((a, b) => ((d === 1 ? cmp(b, a) < 0 : cmp(b, a) > 0) ? b : a)) : undefined) : v);
function sortRows(rows, spec) {
  const keys = Object.entries(spec);
  return rows.map((r, i) => [r, i]).sort(([a, i], [b, j]) => { for (const [k, d] of keys) { const c = cmp(sortKey(get(a, k), d), sortKey(get(b, k), d)); if (c) return c * d; } return i - j; }).map(([r]) => r);
}

function run(rows, pipeline) {
  let out = rows;
  for (const stage of pipeline) {
    const [name] = Object.keys(stage), arg = stage[name];
    switch (name) {
      case "$match": out = out.filter((d) => matches(d, arg)); break;
      case "$limit": out = out.slice(0, arg); break;
      case "$project": out = out.map((d) => project(d, arg)); break;
      case "$addFields": out = out.map((d) => ({ ...d, ...Object.fromEntries(Object.entries(arg).map(([k, e]) => [k, evaluate(e, d)])) })); break;
      case "$group": out = group(out, arg); break;
      case "$sort": out = sortRows(out, arg); break;
      case "$facet": { const input = out; out = [Object.fromEntries(Object.entries(arg).map(([k, p]) => [k, run(input, p)]))]; break; }
      default: throw new Error(`fabric-fake: unsupported stage ${name}`);
    }
  }
  return out;
}

const serverError = (code, codeName, message) => Object.assign(new Error(message), { name: "MongoServerError", code, codeName });
const DEFAULT_INDEXES = Object.freeze([
  { v: 2, key: { _id: 1 }, name: "_id_" },
  { v: 2, key: { invoice_date: -1, Company: 1, invoice_id: 1, _id: 1 }, name: "fabric_invoice_date" },
  { v: 2, key: { Company: 1, invoice_id: 1, Line_No: 1, _id: 1 }, name: "fabric_invoice_detail" }
]);
// FactInventory as it is today: only _id (small-collection mode). INVENTORY_INDEXES: the recommended ones.
const ID_ONLY = Object.freeze([{ v: 2, key: { _id: 1 }, name: "_id_" }]);
const INVENTORY_INDEXES = Object.freeze([
  ID_ONLY[0],
  { v: 2, key: { Posting_Date: -1, Company: 1, Entry_No: 1, _id: 1 }, name: "fabric_inventory_date" },
  { v: 2, key: { Company: 1, Entry_No: 1, _id: 1 }, name: "fabric_inventory_entry" }
]);
// FactDetailedCustLedgerEntry: production has only _id; LEDGER_INDEXES: the recommended ones (datasets.js).
const LEDGER_INDEXES = Object.freeze([
  ID_ONLY[0],
  { v: 2, key: { Posting_Date: -1, Company: 1, Entry_No: 1, _id: 1 }, name: "fabric_custledger_date" },
  { v: 2, key: { Company: 1, Entry_No: 1, _id: 1 }, name: "fabric_custledger_entry" }
]);
// FactPurchaseOrders: the source has only _id; PO_INDEXES: the recommended ones (datasets.js).
const PO_INDEXES = Object.freeze([
  ID_ONLY[0],
  { v: 2, key: { Order_Date: -1, Company: 1, Document_No: 1, Line_No: 1, _id: 1 }, name: "fabric_purchaseorders_date" },
  { v: 2, key: { Company: 1, Document_No: 1, Line_No: 1, _id: 1 }, name: "fabric_purchaseorders_doc" }
]);
// FactSalesOrders: the source has only _id; SO_INDEXES: the recommended ones (datasets.js).
const SO_INDEXES = Object.freeze([
  ID_ONLY[0],
  { v: 2, key: { so_posting_date: -1, company: 1, so_order_id: 1, _id: 1 }, name: "fabric_salesorders_date" },
  { v: 2, key: { company: 1, so_order_id: 1, _id: 1 }, name: "fabric_salesorders_order" }
]);
// FactReceivingReport: the source has only _id; RR_INDEXES: the recommended ones (datasets.js).
const RR_INDEXES = Object.freeze([
  ID_ONLY[0],
  { v: 2, key: { Posting_Date: -1, Company: 1, No: 1, _id: 1 }, name: "fabric_receivingreport_date" },
  { v: 2, key: { Company: 1, No: 1, _id: 1 }, name: "fabric_receivingreport_no" }
]);
// FactIssuance: the source has only _id; ISS_INDEXES: the one recommended index, a PARTIAL index whose expression is the
// dataset's row rule (datasets.js). ISS_PLAIN_INDEXES: the same keys WITHOUT the expression (never accepted for this dataset).
const issuanceIndex = () => { const { DATASETS } = require("../../src/fabric/datasets"); return DATASETS.issuance.indexes.date; };
const ISS_INDEXES = Object.freeze([
  ID_ONLY[0],
  { v: 2, key: { DATE_OF_ISSUANCE_SLIP: -1, COMPANY: 1, _id: 1 }, name: "fabric_issuance_date", get partialFilterExpression() { return JSON.parse(JSON.stringify(issuanceIndex().partialFilterExpression)); } }
]);
const ISS_PLAIN_INDEXES = Object.freeze([ID_ONLY[0], { v: 2, key: { DATE_OF_ISSUANCE_SLIP: -1, COMPANY: 1, _id: 1 }, name: "fabric_issuance_date" }]);

class FabricFakeCollection {
  // shared: { calls, pipelines, failures } for the whole client; store: this collection's { name, docs, indexes, missing }.
  constructor(store, shared = store) { this.store = store; this.shared = shared; }
  get calls() { return this.shared.calls; }
  // filter: the query's own filter (find, countDocuments, an aggregate's first $match), kept with the call so a test can read it.
  check(op, options, filter) {
    this.shared.calls.push({ op, options, collection: this.store.name, ...(filter !== undefined ? { filter } : {}) });
    const failure = this.shared.failures.shift();
    if (failure) throw failure;
    const hinted = options?.hint ? this.store.indexes.find((i) => i.name === options.hint) : null;
    if (options?.hint && !hinted) throw serverError(2, "BadValue", "hint provided does not correspond to an existing index");
    if (hinted?.partialFilterExpression && !carries(filter, hinted.partialFilterExpression)) throw serverError(291, "NoQueryExecutionPlans", "error processing query: no query solutions (the hinted partial index does not cover this query)");
  }
  rows() { return this.store.missing ? [] : this.store.docs; }
  aggregate(pipeline, options = {}) {
    this.shared.pipelines.push(pipeline);
    return { toArray: async () => { this.check("aggregate", options, pipeline?.[0]?.$match); return run(this.rows(), pipeline); } };
  }
  async countDocuments(filter, options = {}) {
    this.check("countDocuments", options, filter);
    const n = this.rows().filter((d) => matches(d, filter)).length;
    return options.limit ? Math.min(n, options.limit) : n;
  }
  find(filter, options = {}) {
    return { toArray: async () => { this.check("find", options, filter); let rows = this.rows().filter((d) => matches(d, filter)); if (options.sort) rows = sortRows(rows, options.sort); return rows.slice(0, options.limit).map((d) => project(d, options.projection)); } };
  }
  listIndexes() {
    return { toArray: async () => { this.check("listIndexes", {}); if (this.store.missing) throw serverError(26, "NamespaceNotFound", "ns does not exist"); return this.store.indexes.map((i) => ({ ...i })); } };
  }
  // The collection's metadata estimate: its row count, unless a test sets store.estimate (a stale estimate, as real
  // collection metadata can be while a load is running).
  async estimatedDocumentCount(options = {}) { this.check("estimatedDocumentCount", options); return Number.isInteger(this.store.estimate) ? this.store.estimate : this.rows().length; }
}

// A MongoClient look-alike with two collections: FactSales (docs, indexes, missing) and FactInventory (inventory: { docs,
// indexes, missing }; default empty with only _id). Any other collection name throws. authInfo: the connectionStatus authInfo
// (default: read@<db> with read actions only). listCollections is counted (listCollectionsCalls) and always fails: nothing in
// src/fabric may ever call it.
class FabricFakeClient {
  constructor({ docs = [], indexes = DEFAULT_INDEXES, connectError = null, authInfo = null, missing = false, inventory = {}, custLedger = {}, purchaseOrders = {}, salesOrders = {}, receivingReport = {}, issuance = {} } = {}) {
    this.shared = { calls: [], pipelines: [], failures: [] };
    this.store = { name: "FactSales", docs, indexes: indexes.map((i) => ({ ...i })), missing };
    this.inventory = { name: "FactInventory", docs: inventory.docs || [], indexes: (inventory.indexes || ID_ONLY).map((i) => ({ ...i })), missing: inventory.missing ?? missing };
    // FactDetailedCustLedgerEntry (custLedger: { docs, indexes, missing }; default empty with only _id).
    this.custLedger = { name: "FactDetailedCustLedgerEntry", docs: custLedger.docs || [], indexes: (custLedger.indexes || ID_ONLY).map((i) => ({ ...i })), missing: custLedger.missing ?? missing };
    // FactPurchaseOrders (purchaseOrders: { docs, indexes, missing }; default empty with only _id).
    this.purchaseOrders = { name: "FactPurchaseOrders", docs: purchaseOrders.docs || [], indexes: (purchaseOrders.indexes || ID_ONLY).map((i) => ({ ...i })), missing: purchaseOrders.missing ?? missing };
    // FactSalesOrders (salesOrders: { docs, indexes, missing }; default empty with only _id).
    this.salesOrders = { name: "FactSalesOrders", docs: salesOrders.docs || [], indexes: (salesOrders.indexes || ID_ONLY).map((i) => ({ ...i })), missing: salesOrders.missing ?? missing };
    // FactReceivingReport (receivingReport: { docs, indexes, missing }; default empty with only _id).
    this.receivingReport = { name: "FactReceivingReport", docs: receivingReport.docs || [], indexes: (receivingReport.indexes || ID_ONLY).map((i) => ({ ...i })), missing: receivingReport.missing ?? missing };
    // FactIssuance (issuance: { docs, indexes, missing }; default empty with only _id).
    this.issuance = { name: "FactIssuance", docs: issuance.docs || [], indexes: (issuance.indexes || ID_ONLY).map((i) => ({ ...i })), missing: issuance.missing ?? missing };
    this.stores = { FactSales: this.store, FactInventory: this.inventory, FactDetailedCustLedgerEntry: this.custLedger, FactPurchaseOrders: this.purchaseOrders, FactSalesOrders: this.salesOrders, FactReceivingReport: this.receivingReport, FactIssuance: this.issuance };
    this.connectError = connectError;
    this.authInfo = authInfo;
    this.connectCalls = 0; this.closeCalls = 0; this.created = [];
    this.commands = [];
    this.collectionNames = [];
    this.listCollectionsCalls = 0;
  }
  get calls() { return this.shared.calls; }
  get pipelines() { return this.shared.pipelines; }
  queries(collection) { return this.shared.calls.filter((c) => ["aggregate", "countDocuments", "find"].includes(c.op) && (!collection || c.collection === collection)); }
  failNext(error) { this.shared.failures.push(error); }
  async connect() { this.connectCalls += 1; if (this.connectError) throw this.connectError; return this; }
  async close() { this.closeCalls += 1; }
  db(name) {
    return {
      collection: (collection) => {
        this.collectionNames.push(collection);
        if (!this.stores[collection]) throw new Error(`fabric-fake: no collection ${collection}`);
        return new FabricFakeCollection(this.stores[collection], this.shared);
      },
      listCollections: () => { this.listCollectionsCalls += 1; throw new Error("fabric-fake: listCollections is never allowed"); },
      command: async (command) => {
        this.commands.push(Object.keys(command)[0]);
        if (command.listCollections) { this.listCollectionsCalls += 1; throw new Error("fabric-fake: listCollections is never allowed"); }
        if (command.ping) return { ok: 1 };
        if (command.connectionStatus) return { ok: 1, authInfo: this.authInfo || { authenticatedUsers: [{ user: "reader", db: "admin" }], authenticatedUserRoles: [{ role: "read", db: name }], authenticatedUserPrivileges: [{ resource: { db: name, collection: "" }, actions: ["changeStream", "collStats", "dbHash", "dbStats", "find", "killCursors", "listCollections", "listIndexes", "listSearchIndexes"] }, { resource: { db: name, collection: "system.js" }, actions: ["find", "listIndexes"] }] } };
        throw new Error(`fabric-fake: unsupported command ${Object.keys(command)[0]}`);
      }
    };
  }
}

// ---- Synthetic FactSales rows (invented values; never real data) ----
let seq = 0;
const oid = () => { seq += 1; return ObjectId.createFromHexString((0xf0000000 + seq).toString(16).padStart(24, "0")); };
// One FactSales row with every verified field (null unless given). detail: a Business Central style line.
function row(fields = {}) {
  const { FIELD_NAMES } = require("../../src/fabric/fields");
  const doc = { _id: oid() };
  for (const name of FIELD_NAMES) doc[name] = null;
  return Object.assign(doc, { invoice_item_quantity: 1, invoice_item_amount: 10, sales_data_source: "Source One", invoice_date: new Date("2026-03-10T00:00:00Z") }, fields);
}

// ---- Synthetic FactInventory rows (an item-ledger look-alike; invented values; never real data) ----
// One row with every verified field (null unless given).
function invRow(fields = {}) {
  const { INVENTORY_FIELDS } = require("../../src/fabric/datasets");
  const doc = { _id: oid() };
  for (const name of INVENTORY_FIELDS) doc[name] = null;
  return Object.assign(doc, fields);
}
// n ledger entries over companies, locations and items, deterministic (seeded). Entry_No is unique per company; Posting_Date
// runs from 2026-01-01 over `days` days; every 10th entry has BC's blank Expiration_Date (0001-01-01); cost amounts, landed
// cost and prices are filled so that sensitive-field leaks would show.
function inventoryRows(n = 400, { days = 120, seed = 7 } = {}) {
  let s = seed;
  const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const companies = ["Synthetic Co A", "Synthetic Co B", "SYNCO-C"];
  const next = Object.fromEntries(companies.map((c) => [c, 1000]));
  const rows = [];
  for (let i = 0; i < n; i += 1) {
    const company = pick(companies);
    next[company] += 1 + Math.floor(rnd() * 3);
    const qty = Math.floor(rnd() * 40) - 10;
    const entryType = pick(["Purchase", "Sale", "Positive Adjmt.", "Negative Adjmt.", "Transfer"]);
    const item = `ITEM-SYN-${String(1 + Math.floor(rnd() * 60)).padStart(3, "0")}`;
    rows.push(invRow({
      Entry_No: next[company], Posting_Date: new Date(Date.UTC(2026, 0, 1) + Math.floor(rnd() * days) * 86400000),
      Entry_Type: entryType, Document_Type: pick(["Sales Shipment", "Purchase Receipt", " ", "Transfer Receipt"]),
      Document_No: `DOC-SYN-${String(i).padStart(5, "0")}`, External_Document_No: rnd() < 0.8 ? "" : `EXT-${i}`, Document_Line_No: 10000 * (1 + (i % 4)),
      Item_No: item, Item_Description: `Synthetic item ${item.slice(-3)}`, Variant_Code: "", Description: "",
      Expiration_Date: i % 10 === 0 ? new Date("0001-01-01T00:00:00Z") : new Date(Date.UTC(2027, i % 12, 1)),
      Serial_No: rnd() < 0.7 ? "" : `SN-SYN-${i}`, Lot_No: rnd() < 0.6 ? "" : `LOT${String(i).padStart(6, "0")}`,
      Location_Code: pick(["WH-NORTH", "WH-SOUTH", "WH-EAST"]),
      Quantity: dec(qty), Invoiced_Quantity: dec(qty), Remaining_Quantity: dec(Math.max(0, qty)), Unit_of_Measure_Code: pick(["PCS", "BOX"]),
      Sales_Amount_Actual: dec(entryType === "Sale" ? qty * 10 : 0), Cost_Amount_Actual: dec((qty * 7.25).toFixed(2)), Cost_Amount_Expected: dec("0"),
      Completely_Invoiced: rnd() < 0.9, Open: qty > 0 && rnd() < 0.5, Company: company,
      item_name: `Synthetic item ${item.slice(-3)}`, landed_cost: String((rnd() * 100).toFixed(2)), distributors_price: "123", trade_price: "456",
      upstream_new_field: "never returned"
    }));
  }
  return rows;
}

// ---- Synthetic FactDetailedCustLedgerEntry rows (a customer-ledger look-alike; invented values; never real data) ----
function ledRow(fields = {}) {
  const { CUSTOMER_LEDGER_FIELDS } = require("../../src/fabric/datasets");
  const doc = { _id: oid() };
  for (const name of CUSTOMER_LEDGER_FIELDS) doc[name] = null;
  return Object.assign(doc, fields);
}
// n entries over TESTCO1..TESTCO3, deterministic. Entry_No repeats across companies (the record key is Company + Entry_No);
// every 7th row has BC's blank due date (0001-01-01); every 11th is Posting_Group "EMPLOYEE" (never returned); User_ID is
// filled so that a sensitive-field leak would show.
function ledgerRows(n = 300, { days = 120 } = {}) {
  const companies = ["TESTCO1", "TESTCO2", "TESTCO3"];
  const rows = [];
  for (let i = 0; i < n; i += 1) {
    const company = companies[i % 3], amount = ((i % 2 ? -1 : 1) * (100 + i * 1.25)).toFixed(2);
    rows.push(ledRow({
      Entry_No: 5000 + Math.floor(i / 3), Cust_Ledger_Entry_No: 900 + i, Company: company, Customer_No: `C${String(1 + (i % 9)).padStart(4, "0")}`,
      Document_No: `DOCL-${String(i).padStart(5, "0")}`, Document_Type: ["Invoice", "Payment", "Credit Memo", " "][i % 4], Initial_Document_Type: "Invoice",
      Entry_Type: i % 2 ? "Application" : "Initial Entry", Posting_Date: new Date(Date.UTC(2026, 0, 1) + (i % days) * 86400000),
      Initial_Entry_Due_Date: i % 7 === 0 ? new Date("0001-01-01T00:00:00Z") : new Date(Date.UTC(2026, 5, 1 + (i % 20))),
      Amount: dec(amount), Amount_LCY: dec(amount), Debit_Amount: dec(Number(amount) > 0 ? amount : "0"), Debit_Amount_LCY: dec(Number(amount) > 0 ? amount : "0"),
      Credit_Amount: dec(Number(amount) < 0 ? amount.slice(1) : "0"), Credit_Amount_LCY: dec(Number(amount) < 0 ? amount.slice(1) : "0"),
      Currency_Code: i % 5 ? "PHP" : "", Posting_Group: i % 11 === 0 ? "EMPLOYEE" : "DOMESTIC", Source_Code: "SALES", Initial_Entry_Global_Dim_1: "D1", Initial_Entry_Global_Dim_2: "D2",
      Unapplied: i % 6 === 0, Unapplied_by_Entry_No: 0, User_ID: `TESTUSER${i % 4}`, Reason_Code: "", ETag: null, upstream_new_field: "never returned"
    }));
  }
  return rows;
}

// ---- Synthetic FactPurchaseOrders rows (a purchase-order-line look-alike; invented values; never real data) ----
function poRow(fields = {}) {
  const { PURCHASE_ORDER_FIELDS } = require("../../src/fabric/datasets");
  const doc = { _id: oid() };
  for (const name of PURCHASE_ORDER_FIELDS) doc[name] = null;
  return Object.assign(doc, fields);
}
const PO_STATUSES = Object.freeze(["Released", "Cancelled", "Open", "Pending Approval", "Pending Prepayment"]);
// The marker every sensitive field of a synthetic purchase order row carries (emails in lower case on example.invalid), so a
// leak shows in any response, log line or cursor: search the text for PO_SENSITIVE_MARKER, case-insensitively.
const PO_SENSITIVE_MARKER = "ZZSENS";
// n lines, deterministic: order k = floor(i / 9) exists in TESTCO1..TESTCO3 under the SAME Document_No with 3 lines each (the
// record key is Company + Document_No + Line_No); one Order_Date (5 days apart, wrapping at `days`, so 300 lines already span
// more than one 92-day export partition) and one Status per order number (every status, Cancelled included, in turn); every 13th line has the line flag Cancelled; every 7th has BC's blank Due_Date and every 5th a blank
// expected receipt date (0001-01-01); every sensitive field is filled with the marker.
function purchaseOrderRows(n = 300, { days = 120 } = {}) {
  const { PURCHASE_ORDER_SENSITIVE } = require("../../src/fabric/datasets");
  const companies = ["TESTCO1", "TESTCO2", "TESTCO3"], blank = () => new Date("0001-01-01T00:00:00Z");
  const rows = [];
  for (let i = 0; i < n; i += 1) {
    const order = Math.floor(i / 9), company = companies[i % 3], line = Math.floor((i % 9) / 3) + 1;
    const orderDate = new Date(Date.UTC(2026, 0, 1) + ((order * 5) % days) * 86400000), qty = 1 + (i % 12), cost = (10 + (i % 17) * 1.5).toFixed(2);
    const vendor = 1 + (order % 7), item = `ITEM-${String(1 + (i % 15)).padStart(3, "0")}`;
    const sensitive = Object.fromEntries(PURCHASE_ORDER_SENSITIVE.map((f) => [f, /Email$/.test(f) ? `${PO_SENSITIVE_MARKER.toLowerCase()}.${f.toLowerCase()}.${i % 4}@example.invalid` : `${PO_SENSITIVE_MARKER}-${f}-${i % 4}`]));
    rows.push(poRow({
      ...sensitive,
      Company: company, Document_No: `PO-${String(order).padStart(5, "0")}`, Line_No: line * 10000, Order_Date: orderDate, Status: PO_STATUSES[order % 5], Cancelled: i % 13 === 0,
      Buy_from_Vendor_No: `VEND${String(vendor).padStart(3, "0")}`, Buy_from_Vendor_Name: `Synthetic Vendor ${vendor}`, Buy_from_Country_Region_Code: "ZZ",
      Pay_to_Name: `Synthetic Vendor ${vendor}`, Pay_to_Country_Region_Code: "ZZ", PayToOptions: "TEST-OPTION-A", Vendor_Posting_Group: order % 2 ? "TESTGRP-A" : "TESTGRP-B",
      Posting_Description: `Order PO-${String(order).padStart(5, "0")}`, Vendor_Order_No: "", Vendor_Invoice_No: order % 3 ? "" : `VINV-${order}`,
      PR_Doc_No_NDPH: `PR-${String(order).padStart(5, "0")}`, Posting_No: "", Receiving_No: "", No_of_Archived_Versions: order % 3, Responsibility_Center: "", Language_Code: "",
      Document_Date: orderDate, Posting_Date: orderDate, VAT_Reporting_Date: orderDate, Due_Date: i % 7 === 0 ? blank() : new Date(orderDate.getTime() + 30 * 86400000),
      Pmt_Discount_Date: blank(), Planned_Receipt_Date: new Date(orderDate.getTime() + 7 * 86400000), Order_Date_line: orderDate,
      Requested_Receipt_Date_line: blank(), Expected_Receipt_Date_line: i % 5 === 0 ? blank() : new Date(orderDate.getTime() + 10 * 86400000), Lead_Time_Calculation_line: "",
      Currency_Code: order % 5 ? "" : "USD", Prices_Including_VAT: false, Payment_Terms_Code: "TEST-TERMS", Payment_Method_Code: "TEST-METHOD", Shortcut_Dimension_2_Code: "",
      VAT_Bus_Posting_Group: "TESTVAT", VAT_Bus_Posting_Group_line: "TESTVAT", VAT_Prod_Posting_Group: "TESTVAT12", Gen_Bus_Posting_Group: "TESTBUS", Gen_Prod_Posting_Group: "TESTPROD",
      Gen_Prod_Posting_Group_NDPH: "TESTPROD", WHT_Bus_Posting_Group_NDPH: "", WHT_Product_Posting_Group_NDPH: "", Shortcut_Dimension_1_Code_line: "", Shortcut_Dimension_2_Code_line: "",
      ShippingOptionWithLocation: "TEST-OPTION-L", Location_Code: `WH${1 + (order % 2)}`, Location_Code_line: `WH${1 + (i % 3)}`, Ship_to_Name: `Synthetic Warehouse ${1 + (order % 2)}`,
      Ship_to_Address: "1 Example Street", Ship_to_City: "Testville", Ship_to_County: "", Ship_to_Post_Code: "0000", Ship_to_Country_Region_Code: "ZZ",
      Type: i % 10 === 9 ? "G/L Account" : "Item", No_line: item, Description: `Synthetic item ${item.slice(-3)}`, Vendor_Item_No: `V-${item}`,
      Quantity: dec(qty), Reserved_Quantity: dec(0), Unit_of_Measure_Code: "PCS", Unit_of_Measure: "Piece", uom: "PCS", Direct_Unit_Cost: dec(cost), Unit_Cost_LCY: dec(cost),
      Line_Discount_Percent: dec(0), Line_Discount_Amount: dec(0), Line_Amount: dec((qty * Number(cost)).toFixed(2)), Allow_Invoice_Disc: true,
      Qty_to_Receive: dec(qty), Quantity_Received: dec(0), Qty_to_Invoice: dec(qty), Quantity_Invoiced: dec(0), Whse_Outstanding_Qty_Base: dec(0),
      warehouse_company: company, warehouse_code: `WH${1 + (i % 3)}`, warehouse_name: `Synthetic Warehouse ${1 + (i % 3)}`, warehouse_address: "1 Example Street", warehouse_post_code: "0000",
      warehouse_city: "Testville", warehouse_country_region_code: "ZZ", join_key_warehouse_company_code: `${company}-WH${1 + (i % 3)}`, warehouse_sales_group: "",
      new_product_id: `NP-${item.slice(-3)}`, pulse_id_product_db: `P${1000 + (i % 15)}`, new_main_product_database_v2: `Synthetic product ${item.slice(-3)}`,
      pulse_id_new_main_product_db: `M${2000 + (i % 15)}`, new_main_product_database: `Synthetic product ${item.slice(-3)}`, main_product_pulse_id: `M${2000 + (i % 15)}`,
      upstream_new_field: "never returned"
    }));
  }
  return rows;
}

// ---- Synthetic FactSalesOrders rows (a sales-order-line look-alike; invented values; never real data) ----
// Every source field is set, the one JARC does not serve included (pulse_id_territory_database_2025_w_whitelisted), plus one
// unknown field, so a test can show neither is ever returned.
function soRow(fields = {}) {
  const { SALES_ORDER_FIELDS } = require("../../src/fabric/datasets");
  const doc = { _id: oid() };
  for (const name of SALES_ORDER_FIELDS) doc[name] = null;
  return Object.assign(doc, { pulse_id_territory_database_2025_w_whitelisted: "" }, fields);
}
const SO_STATUSES = Object.freeze(["Released", "Cancelled", "Open", "Pending Prepayment", "Pending Approval"]);
// n lines, deterministic: order k = floor(i / 6) exists in testco1..testco3 (lowercase, as the source's company field) under the
// SAME so_order_id with 2 lines each; one posting date (5 days apart, wrapping at `days`, so 300 lines already span more than
// one 92-day export partition) and one status per order number (every status, Cancelled included, in turn). There is NO line
// number: the two lines of an order in a company differ only in item fields and _id. Lines with i % 10 in 3..9 are NON-ITEM
// lines (blank item number: most of the rows), with text in the item name and zero amounts.
function salesOrderRows(n = 300, { days = 120 } = {}) {
  const companies = ["testco1", "testco2", "testco3"];
  const rows = [];
  for (let i = 0; i < n; i += 1) {
    const order = Math.floor(i / 6), company = companies[i % 3], itemLine = i % 10 < 3;
    const posted = new Date(Date.UTC(2026, 0, 1) + ((order * 5) % days) * 86400000), qty = 1 + (i % 12), price = (20 + (i % 17) * 2.5).toFixed(2);
    const customer = 1 + (order % 7), item = `ITEM-${String(1 + (i % 15)).padStart(3, "0")}`;
    rows.push(soRow({
      company, so_order_id: `SO-${String(order).padStart(5, "0")}`, customer_id: `CUST${String(customer).padStart(3, "0")}`, customer_name: `Synthetic Customer ${customer}`,
      so_posting_date: posted, so_posting_date_month_start: new Date(Date.UTC(posted.getUTCFullYear(), posted.getUTCMonth(), 1)), so_order_status: SO_STATUSES[order % 5],
      so_payment_terms: `TEST-TERMS-${1 + (order % 3)}`,
      so_order_item_id: itemLine ? item : "", so_order_item_name: itemLine ? `Synthetic item ${item.slice(-3)}` : `Synthetic note ${i % 4}`, Location_Code: itemLine ? `WH${1 + (i % 3)}` : "",
      so_order_item_quantity: dec(itemLine ? qty : 0), uom_code: itemLine ? "PCS" : "", so_order_item_unit_price: dec(itemLine ? price : 0),
      so_order_item_amount: dec(itemLine ? (qty * Number(price)).toFixed(2) : 0), Outstanding_Quantity: dec(itemLine ? qty % 3 : 0),
      pulse_id_product_db: itemLine ? `P${1000 + (i % 15)}` : "", pulse_id_new_main_product_db: itemLine ? `M${2000 + (i % 15)}` : "", pulse_id_customer_db: order % 4 ? `C${3000 + customer}` : null,
      pulse_id_territory_db_with_distributors: order % 5 ? "" : `T${4000 + (order % 3)}`,
      upstream_new_field: "never returned"
    }));
  }
  return rows;
}

// ---- Synthetic FactReceivingReport rows (a receiving-document look-alike; invented values; never real data) ----
// Every source field is set, the three JARC does not serve included (Zone_Code, Bin_Code: blank; ETag: null), plus one unknown
// field, so a test can show none of them is ever returned.
function rrRow(fields = {}) {
  const { RECEIVING_REPORT_FIELDS } = require("../../src/fabric/datasets");
  const doc = { _id: oid() };
  for (const name of RECEIVING_REPORT_FIELDS) doc[name] = null;
  return Object.assign(doc, { Zone_Code: "", Bin_Code: "", ETag: null }, fields);
}
// The marker in the sensitive field (the assigned staff login), so a leak shows in any response, log line or cursor.
const RR_SENSITIVE_MARKER = "ZZRRSENS";
const RR_STATUSES = Object.freeze([" ", "Completely Put Away", "Partially Put Away"]);
// n documents, deterministic: document k exists once in the company i % 3 (TESTCO1..TESTCO3) under its own No, so Company + No
// is unique; posting dates 3 days apart, wrapping at `days` (so 300 documents span more than one 92-day export partition);
// Document_Status is the source's single space on two rows of three; Assignment_Date is BC's blank date (0001-01-01) except on
// every 50th row; the sensitive field is filled with the marker on every row.
function receivingReportRows(n = 300, { days = 120 } = {}) {
  const companies = ["TESTCO1", "TESTCO2", "TESTCO3"], blank = () => new Date("0001-01-01T00:00:00Z");
  const rows = [];
  for (let i = 0; i < n; i += 1) {
    const posted = new Date(Date.UTC(2026, 0, 1) + ((i * 3) % days) * 86400000), vendor = 1 + (i % 7);
    rows.push(rrRow({
      Company: companies[i % 3], No: `RR-${String(i).padStart(5, "0")}`, Posting_Date: posted, Document_Status: RR_STATUSES[i % 3 === 2 ? 1 + (i % 2) : 0],
      No_Series: "TEST-SERIES", Whse_Receipt_No: `WR-${String(i).padStart(5, "0")}`, Reference_Document_No: i % 4 ? `PO-${String(Math.floor(i / 2)).padStart(5, "0")}` : "",
      Buy_from_Vendor_Name: `Synthetic Vendor ${vendor}`, Location_Code: `WH${1 + (i % 3)}`,
      Assigned_User_ID: `${RR_SENSITIVE_MARKER}-USER-${i % 4}`, Assignment_Date: i % 50 === 0 ? new Date(posted.getTime() + 86400000) : blank(),
      upstream_new_field: "never returned"
    }));
  }
  return rows;
}

// ---- Synthetic FactIssuance rows (an issuance-slip look-alike; invented values; never real data) ----
// Every served field is null unless given, like a source row that carries nothing; the one source field JARC does not serve
// (BC_DOCUMENT_NO., a name ending in a dot) is set too, so a test can show it is never returned.
function issRow(fields = {}) {
  const { ISSUANCE_FIELDS } = require("../../src/fabric/datasets");
  const doc = { _id: oid() };
  for (const name of ISSUANCE_FIELDS) doc[name] = null;
  return Object.assign(doc, { "BC_DOCUMENT_NO.": null }, fields);
}
// The marker in the sensitive fields (the two free-text fields and Column22), so a leak shows in any response, log or cursor.
const ISS_SENSITIVE_MARKER = "ZZISSSENS";
const ISS_REASONS = Object.freeze(["SAMPLE", "REPLACEMENT", "DEMO"]);
// The spreadsheet zero date some source rows carry instead of a date: a PLACEHOLDER, never a real date.
const issPlaceholderDate = () => new Date("1899-12-31T00:00:00Z");
// n rows that carry values, deterministic: companies TESTCO1..TESTCO3, three lines per slip number, issuance dates 3 days
// apart wrapping at `days` (so 300 rows span more than one 92-day export partition); COST_PER_TEST is zero on every row;
// EXPIRY is the placeholder date on every 10th row; the three sensitive fields carry the marker (Column22 on every 7th row).
function issuanceRows(n = 300, { days = 120 } = {}) {
  const companies = ["TESTCO1", "TESTCO2", "TESTCO3"], units = ["PC", "BOX", "KIT"];
  const rows = [];
  for (let i = 0; i < n; i += 1) {
    const issued = new Date(Date.UTC(2026, 0, 1) + ((i * 3) % days) * 86400000), item = 1 + (i % 40), account = 1 + (i % 6), quantity = 1 + (i % 9), price = 10.5 + (i % 5);
    rows.push(issRow({
      COMPANY: companies[i % 3], ITEM_ID: `ITEM-${String(item).padStart(4, "0")}`, ITEM_DESCRIPTION: `Synthetic Item ${item}`, WAREHOUSE_FROM: `WH${1 + (i % 3)}`,
      QUANTITY: quantity, UNIT_OF_MEASURE: units[i % 3], CONVERTED_QTY: quantity * 2, "SERIAL/LOT": `LOT-${String(i).padStart(5, "0")}`,
      EXPIRY: i % 10 === 0 ? issPlaceholderDate() : new Date(issued.getTime() + 365 * 86400000),
      "PRF_#_/_SI_#_/_RMR_#_Reference": i % 4 ? `PRF-${String(Math.floor(i / 2)).padStart(5, "0")}` : "", "ISSUANCE_SLIP_#_/_AR_#": 5000 + Math.floor(i / 3),
      DATE_OF_ISSUANCE_SLIP: issued, Customer_ID: `CUST${String(account).padStart(3, "0")}`, ACCOUNT_NAME: `Synthetic Account ${account}`,
      REASON_FOR_ISSUANCE: `${ISS_SENSITIVE_MARKER}-REASON-${i % 4}`, REASON__BC_: ISS_REASONS[i % 3], REMARKS: `${ISS_SENSITIVE_MARKER}-REMARK-${i % 5}`,
      "DISTRIBUTOR'S_PRICE": price, COST_PER_TEST: 0, "TOTAL_DISTRIBUTOR'S_PRICE": price * quantity, DIVISION: `DIV${1 + (i % 2)}`,
      Column22: i % 7 === 0 ? `${ISS_SENSITIVE_MARKER}-C22-${i % 3}` : null, PRODUCT_CATEGORY: `CAT${1 + (i % 3)}`,
      "BC_DOCUMENT_NO.": i % 2 ? "" : null, upstream_new_field: "never returned"
    }));
  }
  return rows;
}
// n rows that carry NOTHING (every served field null or missing): the rows the dataset's row rule leaves out. The unserved
// BC_DOCUMENT_NO. is null or "" on them (in the source that field does hold real values on some served rows; they are never
// returned); half of them have no fields at all beyond it.
function issuanceEmptyRows(n = 50) {
  return Array.from({ length: n }, (_, i) => (i % 2 ? { _id: oid(), "BC_DOCUMENT_NO.": "" } : issRow()));
}

// The JARC app with Microsoft Entra sign-in (on JARC's own fake MongoDB) and an optional Fabric Data stack.
// systemHealth: { viewerObjectIds } (SYSTEM_HEALTH_VIEWER_OIDS), optional.
async function startFabricApp({ issuer, fabricData = null, accessPolicy, betaOpenEditing = false, apiTokens = null, siteDir, systemHealth = null } = {}) {
  const { createEntraVerifier } = require("../../src/auth/entra-token");
  const fake = new FakeMongoClient();
  const connection = new MongoConnection({ uri: "mongodb://fake.invalid", dbName: "jarc_database", createClient: () => fake });
  await connection.connect();
  await ensureDatabase(connection.db);
  const logger = { errors: [], warnings: [], error(...args) { this.errors.push(args.map(String).join(" ")); }, warn(...args) { this.warnings.push(args.map(String).join(" ")); } };
  const dataLayer = createDataLayer({ connection, logger, fileStore: new MemoryFileStore(), environment: "test" });
  const verify = createEntraVerifier({ ...issuer.config, keySet: issuer.keySet });
  const app = createApp({ repository: new MemoryStateRepository(), environment: "test", logger, dataLayer, auth: { mode: "entra", entra: issuer.config, verify }, fabricData, betaOpenEditing, ...(accessPolicy ? { accessPolicy } : {}), ...(apiTokens ? { apiTokens } : {}), ...(siteDir ? { siteDir } : {}), ...(systemHealth ? { systemHealth } : {}) });
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  server.keepAliveTimeout = 30000; server.headersTimeout = 31000;
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, app, logger, dataLayer, close: () => { app.locals.realtime?.closeAll(); return new Promise((resolve) => server.close(resolve)); } };
}

module.exports = { FabricFakeClient, row, invRow, inventoryRows, ledRow, ledgerRows, poRow, purchaseOrderRows, PO_STATUSES, PO_SENSITIVE_MARKER, soRow, salesOrderRows, SO_STATUSES, rrRow, receivingReportRows, RR_STATUSES, RR_SENSITIVE_MARKER, issRow, issuanceRows, issuanceEmptyRows, issPlaceholderDate, ISS_REASONS, ISS_SENSITIVE_MARKER, oid, startFabricApp, DEFAULT_INDEXES, INVENTORY_INDEXES, LEDGER_INDEXES, PO_INDEXES, SO_INDEXES, RR_INDEXES, ISS_INDEXES, ISS_PLAIN_INDEXES, ID_ONLY, serverError, dec };
