// TEST-ONLY: the cases and the runner of tests/fabric-all-records-equivalence.test.js, shared with the recorder
// (fabric-all-records-equivalence-record.js) so that the golden and the test can never drift apart.
//
// What is compared: for a fixed list of requests, what the Fabric code ANSWERS and what it ASKS THE DATABASE, as two short
// hashes a case. The list is the reviewer's differential probe of the all-records change (old 3f8c0a4 against the new code):
//   service cases   FabricService.listRecords for every dataset, with and without indexes (small mode), as a token, as a session
//                   reader with and without the sensitive permission, with the session route's new option (allRecords) but no
//                   window=all, and as the export's undated read; every page of each list is followed.
//   route cases     the same through fabricDataRouter over HTTP: the Fabric API tokens' mount (window, /count and /values
//                   included: they must stay refused / absent) and the session mount WITHOUT window=all and /count.
// Never in the list: a session request with `window` or the session /count (they are what the change adds).
// Only invented data (the all-records fixture: CO-A, K-3, SYN-TAG-0007), an in-memory stand-in for the database, no network.
const crypto = require("crypto");
const http = require("http");
const express = require("express");
const { ObjectId } = require("mongodb");
const fx = require("./fabric-all-records-fixture");
const { DATASETS } = require("../../src/fabric/datasets");

const NOW = new Date("2026-06-15T03:00:00Z");
const short = (text) => crypto.createHash("sha256").update(text).digest("hex").slice(0, 12);
const config = (scan) => Object.defineProperty({ enabled: true, dbName: "FabricTestDb", queryTimeMs: 8000, poolSize: 3, maxWindowRows: 1000, unindexedScanMax: scan, invoiceViews: false, readerObjectIds: [], costReaderObjectIds: [], apiAdminObjectIds: [], apiRatePerMinute: 60 }, "uri", { value: "mongodb://fabric.invalid" });
const filterOf = (...items) => Buffer.from(JSON.stringify({ v: 1, op: "and", items })).toString("base64url");

// The fixture's rows with FIXED record ids (the fake's own ids depend on how many rows the process made before): the same
// documents for every stack, in every process. Nothing is ever written to them.
let fixed = null;
function fixedRows() {
  if (fixed) return fixed;
  fixed = {};
  fx.NAMES.forEach((name, n) => {
    const rows = fx.rowsFor(name);
    rows.all.forEach((doc, i) => { doc._id = ObjectId.createFromHexString(`e0${n.toString(16).padStart(2, "0")}${i.toString(16).padStart(20, "0")}`); });
    fixed[name] = { docs: rows.all, served: rows.served };
  });
  return fixed;
}
// A Fabric stack of `mod` (src/fabric of the old or the new code) over the fixed rows.
function stackOf(mod, scan) {
  const { client } = fx.buildClient(fixedRows());
  return { stack: mod.createFabricData({ config: config(scan), logger: { warn() {}, error() {} }, createClient: () => client, now: () => NOW }), client };
}

const ACCESS = Object.freeze({
  token: () => ({ datasets: new Set(fx.NAMES), sensitive: false, via: "token", tokenId: "t1" }),
  session: () => ({ datasets: new Set(fx.NAMES), sensitive: false, via: "session", actorId: "user-a" }),
  sensitive: () => ({ datasets: new Set(fx.NAMES), sensitive: true, customerLedgerSensitive: true, purchaseOrdersSensitive: true, receivingReportSensitive: true, issuanceSensitive: true, via: "session", actorId: "user-a" })
});

// ---- Service cases ----
// → [{ label, name, scan, access, optsOld, optsNew, params }]: optsOld is what 3f8c0a4's caller passed, optsNew what today's does.
function serviceCases(name) {
  const ds = DATASETS[name], tag = fx.SETS[name].tag;
  const P = [
    {}, { limit: "7" }, { limit: "7", dir: "asc" }, { dateFrom: "2026-03-01", dateTo: "2026-03-31", limit: "3" }, { dateFrom: "2026-03-01", limit: "5", dir: "asc" }, { dateTo: "2026-03-09" },
    { dateFrom: "2020-01-01", dateTo: "2026-03-31" }, { q: "SYN-TAG-000", limit: "2" }, { company: "CO-A", limit: "4" }, { company: "~", limit: "4" }, { company: "CO-A", q: "SYN", dateFrom: "2026-03-01", dateTo: "2026-03-31" },
    { window: "all" }, { window: "x" }, { limit: "0" }, { limit: "201" }, { fields: "nope" }, { cursor: "abc" }, { sort: "nope" }, { dir: "up" }, { dateFrom: "2031-01-01", limit: "2" }, { dateFrom: "1800-01-01", dateTo: "1899-12-31" },
    ...Object.keys(ds.sorts).filter((s) => s !== "date").flatMap((s) => [{ sort: s }, { sort: s, company: "CO-A", limit: "3" }, { sort: s, company: "CO-A", limit: "3", dir: "desc" }, { sort: s, company: "~", limit: "2" }, { sort: s, company: "CO-A", dateFrom: "2026-01-01" }]),
    ...ds.sensitive.slice(0, 1).map((f) => ({ fields: f }))
  ];
  const ADV = [
    { filter: filterOf({ field: tag, op: "contains", value: "SYN-TAG-001" }), limit: "3" }, { filter: filterOf({ field: ds.companyField, op: "eq", value: "CO-A" }), limit: "3" },
    { orderBy: `${ds.dateField}:asc`, limit: "6" }, { orderBy: `${ds.dateField}:desc`, limit: "6" }, { orderBy: `${tag}:asc`, limit: "6" }, { searchField: tag, q: "SYN-TAG-002", limit: "3" }, { filter: "!!" }, { orderBy: `${ds.dateField}:asc`, sort: "date" }
  ];
  const noWindow = P.filter((p) => p.window === undefined);
  const groups = [
    ["token", {}, {}, P], ["token", undefined, undefined, P],
    ["session", { advanced: true }, { advanced: true }, [...P, ...ADV]], ["sensitive", { advanced: true }, { advanced: true }, [...P, ...ADV]],
    // The session route today: the new option is on for every request; without window=all it must change nothing.
    ["session", { advanced: true }, { advanced: true, allRecords: true }, [...noWindow, ...ADV]],
    // The export's undated read (session and token).
    ["session", { undated: true, advanced: true }, { undated: true, advanced: true, allRecords: true }, [{ dir: "asc", limit: "5" }, { dir: "asc", limit: "5", q: "SYN" }]],
    ["token", { undated: true }, { undated: true }, [{ dir: "asc", limit: "5" }]]
  ];
  const cases = [];
  for (const scan of [0, 20000]) for (const [access, optsOld, optsNew, list] of groups) for (const params of list) {
    cases.push({ label: `service ${name} scan=${scan} ${access} old=${JSON.stringify(optsOld)} new=${JSON.stringify(optsNew)} ${JSON.stringify(params)}`, name, scan, access, optsOld, optsNew, params });
  }
  return cases;
}
const strip = (page) => JSON.stringify(page, (k, v) => (k === "nextCursor" ? (v ? "<cursor>" : null) : v)); // cursors are signed with a per-process key
const callsOf = (client) => JSON.stringify(client.shared.calls.map((c) => ({ op: c.op, collection: c.collection, pipeline: c.pipeline, filter: c.filter, options: c.options, hint: c.hint, limit: c.limit })), (k, v) => (v && v._bsontype ? `${v._bsontype}:${v}` : v instanceof RegExp ? String(v) : v));
// One service case on `mod`: every page of the list (or its refusal) and every database call. side: "old" | "new".
async function runServiceCase(mod, c, side) {
  const { stack, client } = stackOf(mod, c.scan);
  const outs = [];
  let cursor, refusal = null;
  try {
    for (let i = 0; i < 400; i += 1) {
      const page = await stack.service.listRecords(c.name, { ...c.params, ...(cursor ? { cursor } : {}) }, ACCESS[c.access](), side === "new" ? c.optsNew : c.optsOld);
      outs.push(strip(page));
      cursor = page.pagination.nextCursor;
      if (!cursor) break;
    }
  } catch (error) { refusal = `${error.status}|${error.code}|${error.message}|${JSON.stringify(error.details ?? error.extra ?? null)}`; }
  await stack.close();
  return `${short(JSON.stringify([refusal, outs]))}.${short(callsOf(client))}`;
}

// ---- Route cases ----
// → [{ label, mount: "token" | "session", method, path }]
function routeCases(name) {
  const ds = DATASETS[name], tag = fx.SETS[name].tag, rows = fixedRows()[name];
  const id = rows.served[0]._id.toHexString();
  const enc = encodeURIComponent;
  const shared = [
    "/status", `/${name}/schema`, `/${name}/schema?x=1`, `/${name}/records`, `/${name}/records?limit=7&dir=asc`, `/${name}/records?dateFrom=2026-03-01&dateTo=2026-03-31&limit=3`,
    `/${name}/records?company=CO-A&limit=4`, `/${name}/records?q=SYN-TAG-000&limit=2`, `/${name}/records?limit=201`, `/${name}/records?cursor=abc`, `/${name}/records?filter=${filterOf({ field: ds.companyField, op: "eq", value: "CO-A" })}&limit=3`,
    `/${name}/records?orderBy=${enc(`${ds.dateField}:asc`)}&limit=6`, `/${name}/records?searchField=${enc(tag)}&q=SYN-TAG-002`, `/${name}/records/${id}`, `/${name}/records/${id}?x=1`, `/${name}/records/not-an-id`,
    `/${name}/records/${"a".repeat(24)}`, `/${name}/export?dateFrom=2026-03-01&dateTo=2026-03-31`, `/${name}/export`, `/${name}/export?window=all`, `/${name}/values?field=${enc(ds.companyField)}`, `/${name}/values?field=${enc(tag)}&q=SYN`,
    `/${name}/values?field=${enc(ds.companyField)}&window=all`, `/${name}/nothing`, "/nothing/records"
  ];
  // Token mount only: on the session mount `window` on /records and the /count path are the new feature.
  const tokenOnly = ["/nothing/count",`/${name}/records?window=all`, `/${name}/records?window=all&limit=5`, `/${name}/records?window=x`, `/${name}/count`, `/${name}/count?window=all`, `/${name}/count?dateFrom=2026-03-01&dateTo=2026-03-31`];
  const cases = [];
  for (const path of [...shared, ...tokenOnly]) cases.push({ label: `route token GET ${path}`, mount: "token", method: "GET", path });
  for (const path of shared) cases.push({ label: `route session GET ${path}`, mount: "session", method: "GET", path });
  for (const mount of ["token", "session"]) for (const method of ["POST", "DELETE"]) cases.push({ label: `route ${mount} ${method} /${name}/records`, mount, method, path: `/${name}/records` });
  return cases;
}
// The routers of `mod` as app.js mounts them (token: plain; session: advanced with the value lists), on a local port.
// exportSlots: the export's slot holder (routes/board-export.js ExportSlots with fabric/export.js FABRIC_EXPORT_CAPS).
async function startRoutes(mod, { exportSlots }) {
  const { stack, client } = stackOf(mod, 0);
  const app = express();
  const as = (who) => (req, res, next) => { req.fabricAccess = who; next(); };
  const limiter = () => mod.fabricLimiter({ perWindow: 100000 });
  app.use("/token", as(ACCESS.token()), mod.fabricDataRouter({ service: stack.service, logger: { error() {} }, limiter: limiter(), perCallerInFlight: 1000, exportSlots: exportSlots() }));
  app.use("/session", as(ACCESS.session()), mod.fabricDataRouter({ service: stack.service, advanced: true, values: stack.values, logger: { error() {} }, limiter: limiter(), perCallerInFlight: 1000, exportSlots: exportSlots() }));
  app.use((req, res) => res.status(404).json({ error: { code: "NOT_FOUND_OUTSIDE" } })); // what the router itself did not answer
  const server = await new Promise((resolve) => { const srv = app.listen(0, "127.0.0.1", () => resolve(srv)); });
  return { port: server.address().port, client, close: async () => { await new Promise((resolve) => server.close(resolve)); await stack.close(); } };
}
const HEADERS = ["content-type", "cache-control", "retry-after", "allow", "content-disposition", "x-content-type-options"];
function request(port, method, path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: HEADERS.map((h) => `${h}=${res.headers[h] ?? ""}`).join("\n"), text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}
// One route case on a started server: status, the headers above and the body exactly as sent, except the signed cursors.
async function runRouteCase(routes, c) {
  const sent = routes.client.shared.calls.length;
  const res = await request(routes.port, c.method, `/${c.mount}${c.path}`);
  const body = res.text.replace(/"(nextCursor|cursor)":"[A-Za-z0-9_-]+"/g, "\"$1\":\"<cursor>\"");
  const calls = { shared: { calls: routes.client.shared.calls.slice(sent) } };
  return `${short(`${res.status}\n${res.headers}\n${body}`)}.${short(callsOf(calls))}`;
}

const allCases = () => Object.fromEntries(fx.NAMES.map((name) => [name, { service: serviceCases(name), routes: routeCases(name) }]));
const labelsHash = (cases) => crypto.createHash("sha256").update(JSON.stringify(Object.values(cases).flatMap((c) => [...c.service, ...c.routes].map((x) => x.label)))).digest("hex");

module.exports = { NAMES: fx.NAMES, allCases, labelsHash, runServiceCase, runRouteCase, startRoutes };
