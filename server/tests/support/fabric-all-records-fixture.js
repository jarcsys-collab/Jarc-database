// TEST-ONLY: the fixture of the "all records" tests (tests/fabric-all-records*.test.js). For each of the seven Fabric datasets,
// a small synthetic collection whose date field holds every kind of value the all-records phases must place: future dates,
// ordinary dates (several rows per day, so pages cut through equal dates), the instants on both sides of 1900-01-01, the
// sources' "no date" dates (1899-12-31, 0001-01-01), and undated rows (null, missing, text, a number, a boolean, a document).
// The other sort keys repeat, and the company is null or missing on some rows, so only _id separates some neighbours.
// Invented values only (CO-A, K-3, SYN-TAG-0007); never real data, never a database connection.
const { DATASETS } = require("../../src/fabric/datasets");
const fake = require("./fabric-fake");

const MISSING = Symbol("missing");
const BLANK_BEFORE = new Date(Date.UTC(1900, 0, 1));
const d = (iso) => new Date(iso);
// 46 date-field values, in no particular order.
const DATE_VALUES = () => [
  d("2026-03-10T00:00:00Z"), null, d("2031-01-05T00:00:00Z"), d("1899-12-31T00:00:00Z"), MISSING, d("2026-03-09T00:00:00Z"), "2026-03-10", d("0001-01-01T00:00:00Z"),
  d("2026-03-10T00:00:00Z"), d("2025-11-01T00:00:00Z"), 20260310, d("1900-01-01T00:00:00.000Z"), d("2024-02-29T00:00:00Z"), true, d("2026-03-10T00:00:00Z"), d("2030-12-31T00:00:00Z"),
  null, d("1899-12-31T23:59:59.999Z"), d("2026-03-09T00:00:00Z"), MISSING, d("2025-11-01T00:00:00Z"), { y: 2026 }, d("0001-01-01T00:00:00Z"), d("2026-03-10T00:00:00Z"),
  d("1999-12-31T00:00:00Z"), d("2031-01-05T00:00:00Z"), "2026-03-10", d("2026-03-09T00:00:00Z"), d("1899-12-31T00:00:00Z"), d("2024-02-29T00:00:00Z"), null, d("2025-11-01T00:00:00Z"),
  d("1900-01-01T00:00:00.000Z"), 20260310, d("2026-03-10T00:00:00Z"), MISSING, d("2026-03-09T00:00:00Z"), d("0001-01-01T00:00:00Z"), d("2025-11-01T00:00:00Z"), d("1999-12-31T00:00:00Z"),
  d("2024-02-29T00:00:00Z"), d("2026-03-10T08:30:00Z"), d("2026-03-09T00:00:00Z"), d("2027-06-01T00:00:00Z"), d("1950-05-05T00:00:00Z"), d("2026-03-10T00:00:00Z")
];
const COMPANIES = ["CO-A", "CO-B", null, MISSING, "CO-A"];

// Per dataset: the fake client's option that holds its collection, its row maker, its indexes, and a searchable text field
// that carries a unique tag per row.
const SETS = Object.freeze({
  sales: { option: null, make: fake.row, indexes: fake.DEFAULT_INDEXES, tag: "customer_name" },
  inventory: { option: "inventory", make: fake.invRow, indexes: fake.INVENTORY_INDEXES, tag: "Item_No" },
  customerLedger: { option: "custLedger", make: fake.ledRow, indexes: fake.LEDGER_INDEXES, tag: "Customer_No" },
  purchaseOrders: { option: "purchaseOrders", make: fake.poRow, indexes: fake.PO_INDEXES, tag: "Buy_from_Vendor_Name" },
  salesOrders: { option: "salesOrders", make: fake.soRow, indexes: fake.SO_INDEXES, tag: "customer_name" },
  receivingReport: { option: "receivingReport", make: fake.rrRow, indexes: fake.RR_INDEXES, tag: "Buy_from_Vendor_Name" },
  issuance: { option: "issuance", make: fake.issRow, indexes: fake.ISS_INDEXES, tag: "ITEM_ID" }
});
const NAMES = Object.freeze(Object.keys(SETS));
const tagOf = (i) => `SYN-TAG-${String(i).padStart(4, "0")}`;

// The rows of one dataset: { all (what the collection holds), served (what the dataset may ever return) }.
function rowsFor(name) {
  const ds = DATASETS[name], set = SETS[name], f = ds.dateField;
  const others = ds.sorts[ds.defaultSort].keys.map(([k]) => k).filter((k) => k !== f && k !== "_id");
  const served = DATE_VALUES().map((value, i) => {
    const doc = set.make();
    for (const k of others) {
      const v = k === ds.companyField ? COMPANIES[i % COMPANIES.length] : (ds.types[k] === "number" ? 100 + (i % 4) : `K-${i % 4}`);
      if (v === MISSING) delete doc[k]; else doc[k] = v;
    }
    if (value === MISSING) delete doc[f]; else doc[f] = value;
    doc[set.tag] = tagOf(i);
    if (name === "customerLedger") { doc.Posting_Group = "DOMESTIC"; doc.User_ID = "ZZLEDSENS-USER"; }
    if (name === "purchaseOrders") doc.Buy_from_Contact = `${fake.PO_SENSITIVE_MARKER}-CONTACT-${i}`;
    if (name === "receivingReport") doc.Assigned_User_ID = `${fake.RR_SENSITIVE_MARKER}-USER-${i}`;
    if (name === "issuance") doc.REMARKS = `${fake.ISS_SENSITIVE_MARKER}-REMARK-${i}`;
    if (name === "sales") doc.landed_cost = "987.65";
    return doc;
  });
  const excluded = [];
  if (name === "customerLedger") {
    // Employee rows in every phase (and in every spelling the base filter covers): never served.
    const groups = ["EMPLOYEE", "employee", " Employee ", "EMPLOYEE", "EmPlOyEe", "EMPLOYEE"];
    [d("2031-01-05T00:00:00Z"), d("2026-03-10T00:00:00Z"), d("2026-03-09T00:00:00Z"), d("0001-01-01T00:00:00Z"), null, MISSING].forEach((value, i) => {
      const doc = set.make({ Company: "CO-A", Entry_No: 100 + i, Posting_Group: groups[i], Customer_No: `SYN-EMP-${i}`, User_ID: "ZZLEDSENS-USER" });
      if (value === MISSING) delete doc[f]; else doc[f] = value;
      excluded.push(doc);
    });
  }
  // Rows that carry nothing: outside the issuance row rule (and outside its partial index).
  if (name === "issuance") excluded.push(...fake.issuanceEmptyRows(8));
  // Interleaved, so no query can rely on where a row sits in the collection.
  const all = [...served];
  excluded.forEach((doc, i) => all.splice(Math.min(all.length, 3 + i * 6), 0, doc));
  return { all, served, excluded };
}

// ---- The expected order, worked out here independently of src/fabric ----
// BSON comparison order of the values the fixture uses: null / missing, numbers, text, documents, ObjectIds, booleans, dates.
const rank = (v) => (v === undefined || v === null ? 1 : typeof v === "number" ? 2 : typeof v === "string" ? 3 : v?._bsontype === "ObjectId" ? 7 : typeof v === "boolean" ? 8 : v instanceof Date ? 9 : 4);
function compare(a, b) {
  const ra = rank(a), rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 1) return 0;
  // NaN: below every other number, equal to itself (MongoDB). An invalid Date (a stored date JavaScript can't hold): below every date.
  if (ra === 2 && (Number.isNaN(a) || Number.isNaN(b))) return Number.isNaN(a) ? (Number.isNaN(b) ? 0 : -1) : 1;
  if (ra === 9) { const x = Number.isNaN(a.getTime()) ? -Infinity : a.getTime(), y = Number.isNaN(b.getTime()) ? -Infinity : b.getTime(); return x < y ? -1 : x > y ? 1 : 0; }
  if (ra === 7) { const x = a.toHexString(), y = b.toHexString(); return x < y ? -1 : x > y ? 1 : 0; }
  if (ra === 8) return Number(a) - Number(b);
  if (ra === 4) { const x = JSON.stringify(a), y = JSON.stringify(b); return x < y ? -1 : x > y ? 1 : 0; }
  return a < b ? -1 : a > b ? 1 : 0;
}
// A row's phase: a date is "dated" (or "placeholder" before 1900 where the dataset's date field can be blank); anything else is
// "undated".
const hasPlaceholder = (name) => DATASETS[name].blankDateFields.includes(DATASETS[name].dateField);
const phasesOf = (name) => (hasPlaceholder(name) ? ["dated", "placeholder", "undated"] : ["dated", "undated"]);
function phaseOf(name, doc) {
  const v = doc[DATASETS[name].dateField];
  if (!(v instanceof Date) || Number.isNaN(v.getTime())) return "undated"; // (an invalid Date: a stored date before the earliest JS date)
  return hasPlaceholder(name) && v < BLANK_BEFORE ? "placeholder" : "dated";
}
// The served rows in the order all-records mode must return them: by phase, then by the date sort's keys in the direction asked
// (dir "desc": the sort as declared; "asc": every key reversed, as the index is walked backwards).
function expectedOrder(name, rows, dir = "desc") {
  const ds = DATASETS[name], order = phasesOf(name), flip = dir === "desc" ? 1 : -1;
  const keys = ds.sorts[ds.defaultSort].keys.map(([k, way]) => [k, way * flip]);
  return [...rows].sort((a, b) => {
    const p = order.indexOf(phaseOf(name, a)) - order.indexOf(phaseOf(name, b));
    if (p) return p;
    for (const [k, way] of keys) { const c = compare(a[k], b[k]); if (c) return c * way; }
    return 0;
  });
}

// A fake Fabric client holding every dataset's fixture. overrides: { [dataset]: { docs?, indexes? } }.
function buildClient(overrides = {}) {
  const sets = Object.fromEntries(NAMES.map((n) => [n, rowsFor(n)]));
  const options = {};
  for (const n of NAMES) {
    const docs = overrides[n]?.docs || sets[n].all, indexes = overrides[n]?.indexes || SETS[n].indexes;
    if (overrides[n]?.docs) sets[n] = { all: docs, served: overrides[n].served || docs, excluded: [] };
    if (SETS[n].option === null) { options.docs = docs; options.indexes = indexes; } else options[SETS[n].option] = { docs, indexes };
  }
  return { client: new fake.FabricFakeClient(options), sets };
}

module.exports = { SETS, NAMES, MISSING, BLANK_BEFORE, DATE_VALUES, rowsFor, buildClient, expectedOrder, phaseOf, phasesOf, hasPlaceholder, compare, tagOf };
