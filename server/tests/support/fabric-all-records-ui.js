// TEST-ONLY: the browser files of Fabric Data in a vm, with a fake backend that speaks the "All records" contract
// (window=all, /count, /preferences, cursors, limit 1–200). No server, no network, synthetic data only.
const fs = require("fs"), path = require("path"), vm = require("vm");

const ASSETS = path.resolve(__dirname, "..", "..", "..", "site", "assets");
const read = (f) => fs.readFileSync(path.join(ASSETS, f), "utf8");
const settle = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const FILES = ["AppView.js", "EntraAuth.js", "FabricFilterModel.js", "FabricFilterBuilder.js", "FabricSavedFilters.js", "FabricExplorer.js", "FabricDataPanel.js"];

// The browser files in one vm context. storage: the Map behind window.localStorage (to check what is, and isn't, kept there).
function load({ files = FILES } = {}) {
  const storage = new Map();
  const localStorage = { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => { storage.set(k, String(v)); }, removeItem: (k) => { storage.delete(k); } };
  const window = { location: { pathname: "/fabric/inventory", search: "", origin: "https://jarc.example.test" }, history: { replaceState() {}, pushState() {} }, localStorage, addEventListener() {}, dispatchEvent() {} };
  const document = { documentElement: { dataset: {}, style: { setProperty() {} } }, querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, body: { classList: { add() {}, remove() {}, toggle() {}, contains: () => false } } };
  const context = vm.createContext({ window, document, console, Intl, Date, URL, URLSearchParams, encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout, AbortController, CSS: { escape: (v) => v } });
  for (const f of files.filter((f) => fs.existsSync(path.join(ASSETS, f)))) vm.runInContext(read(f), context, { filename: f });
  const get = (name) => vm.runInContext(name, context);
  const X = get("FabricExplorer"), B = get("FabricRequestBudget");
  // No real waiting in these tests: a refusal without Retry-After waits 1 ms instead of 10 s / 2 s, without jitter, and a
  // refused request is asked again twice. The budget's own numbers (2 at once, 24 in 10.5 s) are the real ones unless a test
  // names others; the pacing, the pause and the real waits have their own tests under a fake clock (fakeClock below).
  B.LIMITED_WAIT_MS = 1; B.BUSY_WAIT_MS = 1; B.JITTER_MS = [0, 0]; X.MAX_RETRIES = 2;
  return { context, get, storage, document, FabricDataPanel: get("FabricDataPanel"), FabricExplorer: X, FabricRequestBudget: B, AppView: get("AppView") };
}

// A clock for FabricRequestBudget that only moves when the test says so: { now, setTimeout, clearTimeout, random } plus
// advance(ms) (runs the timers that come due, in order) and pending() (timers waiting). random() is 0.5 unless set.
function fakeClock(start = 1000000) {
  let t = start, id = 0; const timers = new Map();
  const clock = {
    now: () => t, random: () => 0.5,
    setTimeout(fn, ms) { id += 1; timers.set(id, { at: t + Math.max(0, Number(ms) || 0), fn }); return id; },
    clearTimeout(i) { timers.delete(i); },
    pending: () => timers.size,
    nextIn: () => (timers.size ? Math.min(...[...timers.values()].map((x) => x.at)) - t : null),
    // Moves the time on by ms, running each timer when it comes due; lets promise callbacks run in between.
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, x]) => x.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]); t = Math.max(t, due[1].at); due[1].fn();
        await settle(0);
      }
      t = end; await settle(0);
    }
  };
  return clock;
}

const idOf = (i) => i.toString(16).padStart(24, "0");
const FIELDS = [["_id", "objectId"], ["Posting_Date", "date"], ["Company", "string"], ["Entry_No", "int"], ["Item_No", "string"], ["Quantity", "decimal"]];
const schemaFor = (dataset, { advanced = false, required = false } = {}) => ({
  dataset, label: dataset === "sales" ? "Sales" : "Inventory",
  fields: FIELDS.map(([name, type]) => ({ name, type, searchable: name === "Item_No", ...(advanced ? { kind: type === "date" ? "date" : type === "int" || type === "decimal" ? "number" : "text", operators: name === "_id" ? [] : [{ op: "eq", class: "fast" }, { op: "contains", class: "bounded" }], orderable: name !== "_id" } : {}) })),
  filters: [{ name: "company", field: "Company", type: "company" }],
  sorts: [{ name: "date", field: "Posting_Date", keys: ["Posting_Date", "Company", "Entry_No", "_id"], default: true, requiresCompany: false, dateRange: true }],
  defaultColumns: ["Posting_Date", "Company", "Entry_No", "Item_No", "Quantity"], dateField: "Posting_Date", companyField: "Company", recordKey: ["Company", "Entry_No"],
  ...(advanced ? { filterModel: { version: 1 }, dateWindow: { field: "Posting_Date", required, defaultDays: 30, maxDays: 92 } } : {})
});
// Row i of a dataset: newest first; the last rows are a placeholder date and an undated row (dateStatus), like the source.
const rowOf = (i, total) => {
  const status = i === total - 1 ? "undated" : i === total - 2 ? "placeholder" : "valid";
  return { id: idOf(i), values: { Posting_Date: status === "valid" ? new Date(Date.UTC(2031, 0, 1) - i * 86400000).toISOString() : null, Company: `CO_${i % 3}`, Entry_No: i + 1, Item_No: `ITEM-${String(i + 1).padStart(5, "0")}`, Quantity: i % 7 }, dateStatus: status };
};

// A fake Fabric backend behind adapter.request(method, path, body).
//   totals: { inventory: 450, sales: 30 } rows per dataset · count: { kind, total } or a function(path) · prefs: Map user → rows
//   user(): who is signed in · hold: true keeps every /records answer pending until release() · fail(path, n): throw for the
//   n-th /records request (1-based) · refuse(path): an error to throw for a /records request, or null.
function backend({ totals = { inventory: 450, sales: 30 }, count = null, prefs = new Map(), user = () => "u1", hold = false, fail = null, refuse = null, max = 5000, advanced = false, required = false, status = null, prefsFail = false, putFail = null } = {}) {
  const calls = [], pending = [], seen = { records: 0 };
  const error = (code, http, extra = {}) => Object.assign(new Error(code), { code, cause: { status: http, serverCode: code, ...extra } });
  const prefsBody = () => ({ rowsPerPage: prefs.has(user()) ? prefs.get(user()) : null, defaultRowsPerPage: 200, maxRowsPerPage: max });
  const adapter = {
    mode: "resource",
    async request(method, p, body) {
      calls.push([method, p, body]);
      const [pathname, query = ""] = p.split("?"), q = new URLSearchParams(query);
      if (pathname === "/fabric/status") return status || { available: true, datasets: Object.fromEntries(Object.keys(totals).map((ds) => [ds, { mode: "indexed", missingIndexes: [], latestDate: "2031-01-01T00:00:00.000Z", window: { maxDays: 92, defaultDays: 30 } }])), access: { datasets: Object.keys(totals) } };
      if (pathname === "/fabric/preferences") {
        if (method === "GET") { if (prefsFail) throw error("SERVICE_UNAVAILABLE", 503); return prefsBody(); }
        if (method === "PUT") {
          if (putFail) throw putFail(body);
          const n = body?.rowsPerPage;
          if (!(n === null || (Number.isInteger(n) && n >= 1 && n <= max))) throw error("VALIDATION_ERROR", 400);
          if (n === null) prefs.delete(user()); else prefs.set(user(), n);
          return prefsBody();
        }
      }
      if (pathname.startsWith("/fabric/saved-filters")) return { items: [] };
      const m = /^\/fabric\/([A-Za-z]+)\/(schema|records|count)$/.exec(pathname);
      if (!m || !Object.hasOwn(totals, m[1])) throw error("NOT_FOUND", 404);
      const [, ds, what] = m, total = totals[ds];
      if (what === "schema") return schemaFor(ds, { advanced, required });
      if (what === "count") { const c = typeof count === "function" ? count(p) : count; if (c instanceof Error) throw c; return { dataset: ds, total, kind: "exact", cap: null, ...(c || {}) }; }
      seen.records += 1; const nth = seen.records;
      if (hold) await new Promise((resolve) => pending.push({ path: p, resolve }));
      const refused = refuse ? refuse(p, nth) : null; if (refused) throw refused;
      if (fail && fail(p, nth)) throw error("SERVICE_UNAVAILABLE", 503);
      const limit = Number(q.get("limit")), start = q.get("cursor") ? Number(q.get("cursor").slice(1)) : 0;
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw error("VALIDATION_ERROR", 400);
      const items = []; for (let i = start; i < Math.min(total, start + limit); i += 1) items.push(rowOf(i, total));
      const more = start + limit < total, dated = q.get("dateFrom") && q.get("dateTo");
      return { dataset: ds, items, pagination: { limit, hasMore: more, nextCursor: more ? `c${start + limit}` : null, complete: !more, window: dated ? { dateFrom: q.get("dateFrom"), dateTo: q.get("dateTo") } : null, windowIsDefault: false },
        window: dated ? { field: "Posting_Date", dateFrom: q.get("dateFrom"), dateTo: q.get("dateTo"), defaulted: false } : { field: "Posting_Date", dateFrom: null, dateTo: null, defaulted: false, all: q.get("window") === "all" } };
    }
  };
  const records = (ds = "inventory") => calls.filter(([, p]) => p.startsWith(`/fabric/${ds}/records?`)).map(([, p]) => new URLSearchParams(p.split("?")[1]));
  const of = (prefix) => calls.filter(([, p]) => p === prefix || p.startsWith(`${prefix}?`));
  return { adapter, calls, pending, prefs, records, of, error, release(n = pending.length) { for (const x of pending.splice(0, n)) x.resolve(); } };
}

// A FabricDataPanel on a fake backend. me: the signed-in person ("user:<id>"); change controller.model.me to sign someone else in.
function panelOn(env, be, { me = "user:u1", view = "inventory" } = {}) {
  const v = new env.AppView({ innerHTML: "" });
  const controller = { model: { features: { fabricData: { read: true, datasets: ["inventory", "sales"] } }, storage: { adapter: be.adapter }, screen: "fabric", me }, view: v, update() {}, syncBoardUrl() {} };
  const panel = new env.FabricDataPanel(controller);
  v.fabricPanel = panel; controller.fabric = panel; panel.route = { view, company: null, invoiceNo: "" };
  return { panel, controller, x: panel.explorers[view] };
}
async function ready(env, be, options) { const t = panelOn(env, be, options); t.panel.ensure(); await settle(30); return t; }
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await settle(5); } return Boolean(fn()); };

module.exports = { ASSETS, read, settle, until, load, backend, panelOn, ready, idOf, rowOf, schemaFor, FILES, fakeClock };
