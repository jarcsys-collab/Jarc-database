// P12 complete retrieval, Fabric Data: GET /:dataset/export (NDJSON, full history by default) on the shared Fabric router, and
// the additive pagination fields of /records. Over the in-memory stand-in (tests/support/fabric-fake.js), synthetic data only:
// more rows than a page, several years and partitions, future-dated and undated rows, tied dates, filters and fields, sensitive
// fields, the ledger's EMPLOYEE exclusion, interrupted reads continued by cursor and by resumeFrom, an expired cursor, the time
// limit, shutdown, partition splitting, the concurrency caps, HEAD and the request limiter.
const { test, describe, after } = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createFabricData, fabricDataRouter, fabricLimiter } = require("../src/fabric");
const { DATASET_NAMES } = require("../src/fabric/datasets");
const { ExportSlots, stopAllExports } = require("../src/routes/board-export");
const { FABRIC_EXPORT_CAPS } = require("../src/fabric/export");
const v = require("../src/fabric/validation");
const { loadConfig } = require("../src/config");
const { entraEnv } = require("./helpers");
const { FabricFakeClient, row, ledgerRows, DEFAULT_INDEXES, LEDGER_INDEXES } = require("./support/fabric-fake");

const baseConfig = loadConfig(entraEnv({ JARC_FEATURE_FABRIC_DATA: "true", FABRIC_MONGODB_URI: "mongodb://fabric.invalid", FABRIC_MONGODB_DB_NAME: "FabricTestDb" })).fabricData;
const withConfig = (overrides) => Object.defineProperty({ ...baseConfig, ...overrides }, "uri", { value: baseConfig.uri });
const NOW = new Date("2026-11-25T10:00:00Z");
const D = (t) => new Date(`${t}T00:00:00Z`);
const SESSION = Object.freeze({ datasets: new Set(DATASET_NAMES), sensitive: false, customerLedgerSensitive: false, via: "session", actorId: "u1" });
const TOKEN = Object.freeze({ datasets: new Set(["sales", "inventory"]), sensitive: false, via: "token", tokenId: "t1" });

// ~760 synthetic sales rows: 2024-02 to 2026-11 (multi-year, many partitions), 150 tied on one date/company/invoice, 4 future-dated
// (2027), 5 with a null date and 3 with none at all.
function salesDocs() {
  const docs = [];
  const start = D("2024-02-01").getTime();
  // Dense (about 230 rows per 92 days: batches end inside partitions) for a year, then sparse for two more.
  for (let i = 0; i < 900; i += 1) docs.push(row({ invoice_date: new Date(start + (i * 0.4) * 86400000), Company: i % 2 ? "SYN-A" : "SYN-B", invoice_id: `INV-${String(i).padStart(4, "0")}`, customer_name: i % 5 ? "Synthetic Buyer" : "Rare Buyer", landed_cost: "9.99" }));
  for (let i = 0; i < 60; i += 1) docs.push(row({ invoice_date: new Date(D("2025-02-01").getTime() + i * 11 * 86400000), Company: "SYN-B", invoice_id: `INV-S${i}`, customer_name: "Synthetic Buyer" }));
  for (let i = 0; i < 150; i += 1) docs.push(row({ invoice_date: D("2025-05-05"), Company: "SYN-A", invoice_id: "INV-TIE", customer_name: "Synthetic Buyer" }));
  for (let i = 0; i < 4; i += 1) docs.push(row({ invoice_date: D(`2027-0${i + 3}-15`), Company: "SYN-B", invoice_id: `INV-FUT-${i}`, customer_name: "Synthetic Buyer" }));
  for (let i = 0; i < 5; i += 1) docs.push(row({ invoice_date: null, Company: "SYN-B", invoice_id: `INV-NULL-${i}`, customer_name: "Synthetic Buyer" }));
  for (let i = 0; i < 3; i += 1) { const d = row({ Company: "SYN-B", invoice_id: `INV-NONE-${i}`, customer_name: "Synthetic Buyer" }); delete d.invoice_date; docs.push(d); }
  return docs;
}
const SALES = salesDocs();
const idsOf = (docs) => docs.map((d) => d._id.toHexString()).sort();

const servers = [];
after(async () => { for (const s of servers) await new Promise((r) => s.close(r)); });
// A Fabric stack on the stand-in and the shared router, with the caller's access injected as the session / token mounts do.
// recheck: what req.fabricRecheck answers during an export (a function; default: none set, as on a mount without it).
async function stack({ sales = SALES, ledger = [], config = withConfig({}), access = SESSION, advanced = false, exportLimits = null, exportSlots = null, limiter = fabricLimiter({ perWindow: 100000 }), recheck = null } = {}) {
  const client = new FabricFakeClient({ docs: sales, indexes: DEFAULT_INDEXES, custLedger: { docs: ledger, indexes: LEDGER_INDEXES } });
  const fabric = createFabricData({ config, logger: { warn() {}, error() {} }, createClient: () => client, now: () => NOW });
  const app = express();
  let current = access;
  app.use("/fabric", (req, res, next) => { req.fabricAccess = current; if (recheck) req.fabricRecheck = recheck; next(); }, fabricDataRouter({ service: fabric.service, logger: { error() {} }, advanced, limiter, exportLimits, exportSlots: exportSlots || new ExportSlots(FABRIC_EXPORT_CAPS) }));
  const server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.address().port}/fabric`, client, fabric, setAccess: (a) => { current = a; } };
}
// Reads an NDJSON export. stopAfter: abort the request once that many record lines have arrived.
// stopWhen(line, records): abort right after a line for which it answers true.
async function exportOf(url, { stopAfter = null, stopWhen = null, method = "GET", onLine = null } = {}) {
  const controller = new AbortController();
  const res = await fetch(url, { method, signal: controller.signal });
  const out = { status: res.status, headers: res.headers, lines: [], aborted: false };
  if (!res.headers.get("content-type")?.startsWith("application/x-ndjson")) { out.body = await res.json().catch(() => null); return out; }
  if (method === "HEAD") return out;
  const decoder = new TextDecoder();
  let buffer = "", records = 0;
  try {
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = JSON.parse(buffer.slice(0, nl)); buffer = buffer.slice(nl + 1);
        out.lines.push(line);
        onLine?.(line);
        if (line.type === "record") records += 1;
        if ((stopAfter !== null && records >= stopAfter) || stopWhen?.(line, records)) { out.aborted = true; controller.abort(); throw new Error("stopped"); }
      }
    }
  } catch (error) { if (!out.aborted) throw error; }
  return out;
}
const records = (r) => r.lines.filter((l) => l.type === "record").map((l) => l.record);
const endOf = (r) => r.lines.at(-1)?.type === "end" ? r.lines.at(-1) : null;
const qs = (o) => new URLSearchParams(o).toString();
// Retries while the previous (aborted) export's slot is still being released.
async function exportWhenFree(url, opts) {
  for (let i = 0; i < 50; i += 1) { const r = await exportOf(url, opts); if (r.status !== 429) return r; await new Promise((x) => setTimeout(x, 20)); }
  throw new Error("export slot never freed");
}

describe("Full history", () => {
  test("no dates: every row, multi-year, future-dated and undated included, tied dates without duplicates or gaps", async () => {
    const s = await stack();
    const r = await exportOf(`${s.url}/sales/export`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /^application\/x-ndjson; charset=utf-8/);
    assert.equal(r.headers.get("cache-control"), "no-store");
    const [start] = r.lines;
    assert.deepEqual([start.type, start.complete, start.fullHistory, start.undated, start.dateFrom, start.dateTo], ["start", false, true, true, "2024-02-01", "2027-06-15"]);
    const end = endOf(r);
    assert.deepEqual(end, { type: "end", complete: true, count: SALES.length });
    const got = records(r).map((x) => x.id);
    assert.equal(new Set(got).size, got.length, "no record twice");
    assert.deepEqual([...got].sort(), idsOf(SALES), "exactly the expected id set");
    const parts = r.lines.filter((l) => l.type === "partition");
    assert.ok(parts.length >= 12, "more than three years in windows of at most 92 days");
    for (const p of parts.filter((x) => !x.undated)) assert.ok((D(p.dateTo) - D(p.dateFrom)) / 86400000 + 1 <= 92);
    assert.deepEqual(parts.at(-1), { type: "partition", dateFrom: null, dateTo: null, undated: true, count: 8 }, "null and missing dates in the final undated partition");
    assert.equal(parts.reduce((n, p) => n + p.count, 0), SALES.length);
    // Partitions walk the index: the gap between 2026-11 and 2027-03 holds no empty windows.
    assert.ok(parts.every((p) => p.undated || p.count > 0), "every dated partition starts at an existing date");
    assert.ok(r.lines.some((l) => l.type === "checkpoint" && l.cursor), "checkpoints after batches");
    // Records have the /records item shape and only the default (non-sensitive) columns.
    const page = await (await fetch(`${s.url}/sales/records?${qs({ dateFrom: "2024-02-01", dateTo: "2024-02-10", limit: "1" })}`)).json();
    assert.deepEqual(Object.keys(records(r)[0]), Object.keys(page.items[0]));
    assert.deepEqual(Object.keys(records(r)[0].values), page.fields);
    assert.ok(!JSON.stringify(r.lines).includes("9.99"), "no sensitive value");
  });

  test("explicit dates over more than 92 days: partitioned, no undated partition, rows outside left out", async () => {
    const s = await stack();
    const r = await exportOf(`${s.url}/sales/export?${qs({ dateFrom: "2024-06-01", dateTo: "2025-06-30" })}`);
    const expected = SALES.filter((d) => d.invoice_date instanceof Date && d.invoice_date >= D("2024-06-01") && d.invoice_date < D("2025-07-01"));
    assert.equal(endOf(r).complete, true);
    assert.deepEqual(records(r).map((x) => x.id).sort(), idsOf(expected));
    assert.ok(!r.lines.some((l) => l.type === "partition" && l.undated));
    assert.equal(r.lines[0].fullHistory, false);
  });

  test("filters and fields are kept; a sensitive field is refused without the permission and returned with it", async () => {
    const s = await stack();
    const r = await exportOf(`${s.url}/sales/export?${qs({ company: "SYN-A", fields: "invoice_id,Company" })}`);
    const expected = SALES.filter((d) => d.Company === "SYN-A");
    assert.equal(endOf(r).complete, true);
    assert.deepEqual(records(r).map((x) => x.id).sort(), idsOf(expected));
    assert.ok(records(r).every((x) => Object.keys(x.values).join() === "invoice_id,Company" && x.values.Company === "SYN-A"));
    const refused = await exportOf(`${s.url}/sales/export?${qs({ fields: "invoice_id,landed_cost" })}`);
    assert.equal(refused.status, 400);
    assert.equal(refused.body.error.code, "VALIDATION_ERROR");
    s.setAccess({ ...SESSION, sensitive: true });
    const allowed = await exportOf(`${s.url}/sales/export?${qs({ fields: "invoice_id,landed_cost", dateFrom: "2024-02-01", dateTo: "2024-03-01" })}`);
    assert.ok(records(allowed).some((x) => x.values.landed_cost === "9.99"));
  });

  test("the customer ledger: EMPLOYEE rows never exported, User_ID only with the ledger's own sensitive flag", async () => {
    const ledger = ledgerRows(300, { days: 400 });
    const s = await stack({ ledger });
    const r = await exportOf(`${s.url}/customerLedger/export?${qs({ fields: "Posting_Group,Company" })}`);
    const expected = ledger.filter((d) => d.Posting_Group !== "EMPLOYEE");
    assert.equal(endOf(r).complete, true);
    assert.deepEqual(records(r).map((x) => x.id).sort(), idsOf(expected));
    assert.ok(records(r).every((x) => x.values.Posting_Group !== "EMPLOYEE"));
    assert.equal((await exportOf(`${s.url}/customerLedger/export?${qs({ fields: "User_ID" })}`)).status, 400, "readers' sensitive flag doesn't unlock User_ID");
    s.setAccess({ ...SESSION, sensitive: true });
    assert.equal((await exportOf(`${s.url}/customerLedger/export?${qs({ fields: "User_ID" })}`)).status, 400);
    s.setAccess({ ...SESSION, customerLedgerSensitive: true });
    assert.equal(endOf(await exportOf(`${s.url}/customerLedger/export?${qs({ fields: "User_ID" })}`)).complete, true);
    s.setAccess(TOKEN);
    const hidden = await exportOf(`${s.url}/customerLedger/export`);
    assert.deepEqual([hidden.status, hidden.body.error.code], [404, "NOT_FOUND"], "a token without the ledger never learns it exists");
  });

  test("the token mount (external binding) exports the same set", async () => {
    const s = await stack({ access: TOKEN });
    const r = await exportOf(`${s.url}/sales/export`);
    assert.deepEqual(records(r).map((x) => x.id).sort(), idsOf(SALES));
    assert.equal(endOf(r).complete, true);
  });
});

describe("Continuation", () => {
  test("an interrupted read continues from the last checkpoint cursor and from resumeFrom; the union is the full set", async () => {
    const s = await stack();
    // Cut off a few records after a checkpoint that lies inside a partition (it carries a cursor).
    let mark = null;
    const first = await exportOf(`${s.url}/sales/export`, { stopWhen: (l, n) => { if (!mark && l.type === "checkpoint" && l.cursor && n >= 300) mark = n; return mark !== null && n >= mark + 7; } });
    assert.equal(first.aborted, true);
    assert.equal(endOf(first), null, "no end line: partial");
    const checkpoint = first.lines.filter((l) => l.type === "checkpoint").at(-1);
    assert.ok(checkpoint.cursor && checkpoint.resumeFrom);
    // Rows up to the checkpoint are the ones the client keeps.
    const kept = first.lines.slice(0, first.lines.lastIndexOf(checkpoint)).filter((l) => l.type === "record").map((l) => l.record.id);

    const byCursor = await exportWhenFree(`${s.url}/sales/export?${qs({ cursor: checkpoint.cursor })}`);
    assert.equal(endOf(byCursor).complete, true);
    const union1 = [...kept, ...records(byCursor).map((x) => x.id)];
    assert.equal(new Set(union1).size, union1.length, "a cursor continues exactly: no duplicate");
    assert.deepEqual([...union1].sort(), idsOf(SALES));

    const byDate = await exportWhenFree(`${s.url}/sales/export?${qs({ resumeFrom: checkpoint.resumeFrom })}`);
    assert.equal(endOf(byDate).complete, true);
    const again = records(byDate).map((x) => x.id);
    const union2 = new Set([...kept, ...again]);
    assert.deepEqual([...union2].sort(), idsOf(SALES), "resumeFrom: nothing missing");
    // Duplicates only inside the resumed partition (its rows dated on or after resumeFrom, sent before the checkpoint).
    const dupes = again.filter((id) => kept.includes(id));
    const resumedPartition = byDate.lines.find((l) => l.type === "partition");
    const inPartition = new Set(SALES.filter((d) => d.invoice_date instanceof Date && v.dayText(d.invoice_date) >= resumedPartition.dateFrom && v.dayText(d.invoice_date) <= resumedPartition.dateTo).map((d) => d._id.toHexString()));
    assert.ok(dupes.length > 0 && dupes.every((id) => inPartition.has(id)), "duplicates only within the resumed partition (de-duplicable by id)");
  });

  test("an expired (or foreign) cursor is 400 CURSOR_EXPIRED naming the resumeFrom", async () => {
    const s = await stack();
    const first = await exportOf(`${s.url}/sales/export`, { stopWhen: (l) => l.type === "checkpoint" && Boolean(l.cursor) });
    const checkpoint = first.lines.filter((l) => l.type === "checkpoint" && l.cursor).at(-1);
    const wrapped = JSON.parse(Buffer.from(checkpoint.cursor, "base64url").toString("utf8"));
    const inner = JSON.parse(Buffer.from(wrapped.c, "base64url").toString("utf8"));
    inner.b = "A".repeat(inner.b.length); // as if signed by a process that has since restarted
    const stale = Buffer.from(JSON.stringify({ p: wrapped.p, c: Buffer.from(JSON.stringify(inner)).toString("base64url") })).toString("base64url");
    const r = await exportWhenFree(`${s.url}/sales/export?${qs({ cursor: stale })}`);
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, "CURSOR_EXPIRED");
    assert.match(r.body.error.message, new RegExp(`resumeFrom=${checkpoint.resumeFrom}`));
    assert.deepEqual(r.body.error.details, { resumeFrom: checkpoint.resumeFrom });
    assert.equal((await exportOf(`${s.url}/sales/export?cursor=garbage!`)).body.error.code, "VALIDATION_ERROR");
  });

  test("resumeFrom=undated reads only the undated partition", async () => {
    const s = await stack();
    const r = await exportOf(`${s.url}/sales/export?resumeFrom=undated`);
    assert.deepEqual(records(r).map((x) => x.id).sort(), idsOf(SALES.filter((d) => !(d.invoice_date instanceof Date))));
    assert.equal(endOf(r).complete, true);
  });

  test("limit, sort and dir are refused; a mismatched cursor/resumeFrom pair too", async () => {
    const s = await stack();
    for (const p of ["limit=10", "sort=date", "dir=asc"]) {
      const r = await exportOf(`${s.url}/sales/export?${p}`);
      assert.deepEqual([r.status, r.body.error.code], [400, "VALIDATION_ERROR"], p);
    }
    const cursor = v.encodeExportCursor({ dateFrom: "2024-02-01", dateTo: "2024-05-02" }, "abc");
    assert.equal((await exportOf(`${s.url}/sales/export?${qs({ cursor, resumeFrom: "2025-01-01" })}`)).status, 400);
  });
});

describe("Limits", () => {
  test("the time limit ends with complete:false + resumeFrom + cursor, and the export continues from there", async () => {
    const s = await stack({ exportLimits: { maxMs: 1 } });
    const r = await exportOf(`${s.url}/sales/export`);
    const end = endOf(r);
    assert.deepEqual([end.complete, end.reason], [false, "time_limit"]);
    assert.ok(end.resumeFrom);
    const kept = records(r).map((x) => x.id);
    const seen = new Set(kept);
    let at = end, rounds = 0;
    for (;;) {
      const next = await exportWhenFree(`${s.url}/sales/export?${qs(at.cursor ? { cursor: at.cursor } : { resumeFrom: at.resumeFrom })}`);
      for (const x of records(next)) seen.add(x.id);
      const e = endOf(next);
      if (e.complete) break;
      assert.equal(e.reason, "time_limit");
      at = e; rounds += 1;
      assert.ok(rounds < 50);
    }
    assert.deepEqual([...seen].sort(), idsOf(SALES));
  });

  test("shutdown ends an open export with reason shutdown", async () => {
    const s = await stack();
    let stopped = null;
    const r = await exportOf(`${s.url}/sales/export`, { onLine: (l) => { if (l.type === "start") stopped = stopAllExports("shutdown"); } });
    const end = endOf(r);
    assert.deepEqual([end.complete, end.reason], [false, "shutdown"]);
    assert.ok(end.resumeFrom);
    assert.ok(await stopped >= 1);
  });

  test("a window over FABRIC_MAX_WINDOW_ROWS for a search is split until it fits; nothing is lost", async () => {
    const s = await stack({ config: withConfig({ maxWindowRows: 160 }) });
    const r = await exportOf(`${s.url}/sales/export?${qs({ q: "Rare" })}`);
    const expected = SALES.filter((d) => d.customer_name === "Rare Buyer");
    assert.equal(endOf(r).complete, true, JSON.stringify(endOf(r)));
    assert.ok(r.lines.some((l) => l.type === "split"), "split lines");
    assert.deepEqual(records(r).map((x) => x.id).sort(), idsOf(expected));
    // A single day still over the cap: complete:false, never a silent gap.
    const tight = await stack({ config: withConfig({ maxWindowRows: 100 }) });
    const t = await exportOf(`${tight.url}/sales/export?${qs({ q: "Synthetic", dateFrom: "2025-05-01", dateTo: "2025-05-10" })}`);
    const e = endOf(t);
    assert.deepEqual([e.complete, e.reason, e.error.code, e.resumeFrom], [false, "error", "FABRIC_RANGE_TOO_LARGE", "2025-05-05"]);
  });

  test("one export per caller and two in all: 429 EXPORT_IN_PROGRESS with Retry-After", async () => {
    const slots = new ExportSlots(FABRIC_EXPORT_CAPS);
    const s = await stack({ exportSlots: slots });
    const release = slots.take("session:u1");
    const busy = await exportOf(`${s.url}/sales/export`);
    assert.deepEqual([busy.status, busy.body.error.code], [429, "EXPORT_IN_PROGRESS"]);
    assert.ok(Number(busy.headers.get("retry-after")) > 0);
    release();
    const other = slots.take("session:other");
    assert.equal(endOf(await exportOf(`${s.url}/sales/export?dateFrom=2024-02-01&dateTo=2024-02-05`)).complete, true, "another caller's export doesn't block this one");
    const third = slots.take("session:third");
    const full = await exportOf(`${s.url}/sales/export`);
    assert.deepEqual([full.status, full.body.error.code], [429, "EXPORT_IN_PROGRESS"], "global cap of 2");
    other(); third();
    assert.equal(slots.active, 0);
  });

  test("HEAD answers headers only, with no database work and no slot", async () => {
    const s = await stack();
    const before = s.client.queries().length + s.client.calls.length;
    const r = await exportOf(`${s.url}/sales/export`, { method: "HEAD" });
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /application\/x-ndjson/);
    assert.equal(s.client.queries().length + s.client.calls.length, before, "no database call");
    assert.equal((await fetch(`${s.url}/sales/export?limit=5`, { method: "HEAD" })).status, 400, "HEAD validates like GET");
  });

  test("the router's request limiter counts an export once", async () => {
    let counted = 0;
    const s = await stack({ limiter: () => { counted += 1; return 0; } });
    const r = await exportOf(`${s.url}/sales/export`);
    assert.equal(endOf(r).complete, true);
    assert.equal(counted, 1);
  });
});

describe("Review fixes", () => {
  test("MAJOR-1: undated rows of mixed types (numbers, strings, booleans, objects; over 200) are all exported, once", async () => {
    const docs = [row({ invoice_date: D("2026-01-05"), invoice_id: "INV-D1", Company: "SYN-A" }), row({ invoice_date: D("2026-01-06"), invoice_id: "INV-D2", Company: "SYN-A" })];
    for (let i = 0; i < 120; i += 1) docs.push(row({ invoice_date: 45000 + i, invoice_id: `INV-N${i}`, Company: "SYN-A" }));
    for (let i = 0; i < 70; i += 1) docs.push(row({ invoice_date: `2026-02-${String(1 + (i % 28)).padStart(2, "0")}`, invoice_id: `INV-S${i}`, Company: "SYN-B" }));
    for (let i = 0; i < 30; i += 1) docs.push(row({ invoice_date: i % 2 === 0, invoice_id: `INV-B${i}`, Company: "SYN-B" }));
    for (let i = 0; i < 25; i += 1) docs.push(row({ invoice_date: { y: 2026, n: i }, invoice_id: `INV-O${i}`, Company: "SYN-B" }));
    for (let i = 0; i < 6; i += 1) docs.push(row({ invoice_date: null, invoice_id: `INV-Z${i}`, Company: "SYN-B" }));
    for (const access of [SESSION, TOKEN]) {
      const s = await stack({ sales: docs, access, advanced: access === SESSION });
      const r = await exportOf(`${s.url}/sales/export`);
      assert.equal(endOf(r).complete, true, JSON.stringify(endOf(r)));
      const got = records(r).map((x) => x.id);
      assert.equal(new Set(got).size, got.length, "no duplicates");
      assert.deepEqual([...got].sort(), idsOf(docs), `every row (${access.via})`);
      const undated = r.lines.find((l) => l.type === "partition" && l.undated);
      assert.equal(undated.count, docs.length - 2);
      assert.ok(r.lines.filter((l) => l.type === "checkpoint" && l.resumeFrom === "undated" && l.cursor).length >= 1, "the undated partition pages");
    }
    // The review's case: a page boundary on a number, with strings after it (a typed $gte bound would skip every string).
    const serials = [row({ invoice_date: D("2026-01-05"), invoice_id: "INV-D", Company: "SYN-A" })];
    for (let i = 0; i < 250; i += 1) serials.push(row({ invoice_date: 45000 + i, invoice_id: `INV-X${i}`, Company: "SYN-A" }));
    for (let i = 0; i < 50; i += 1) serials.push(row({ invoice_date: `31/01/2026 #${i}`, invoice_id: `INV-T${i}`, Company: "SYN-A" }));
    const s2 = await stack({ sales: serials, access: TOKEN });
    const r2 = await exportOf(`${s2.url}/sales/export`);
    assert.equal(endOf(r2).complete, true);
    assert.deepEqual(records(r2).map((x) => x.id).sort(), idsOf(serials));
  });

  test("MINOR-1: the date bounds are read fresh at export start", async () => {
    const docs = SALES.slice(0, 50).map((d) => ({ ...d }));
    const s = await stack({ sales: docs });
    const first = await exportOf(`${s.url}/sales/export`);
    assert.equal(endOf(first).count, 50);
    const late = row({ invoice_date: D("2028-01-01"), invoice_id: "INV-LATE", Company: "SYN-A" });
    s.client.store.docs.push(late); // a reload within the bounds' cache minute
    const second = await exportOf(`${s.url}/sales/export`);
    assert.equal(second.lines[0].dateTo, "2028-01-01");
    assert.ok(records(second).some((x) => x.id === late._id.toHexString()));
  });

  test("MINOR-2: orderBy is refused before any work", async () => {
    const s = await stack({ advanced: true });
    const r = await exportOf(`${s.url}/sales/export?orderBy=Company:asc`);
    assert.deepEqual([r.status, r.body.error.code], [400, "VALIDATION_ERROR"]);
  });

  test("MINOR-3: FABRIC_BUSY between batches is retried; past the retries the export ends complete:false", async () => {
    const busy = () => Object.assign(new Error("pool"), { name: "MongoWaitQueueTimeoutError" });
    const s = await stack({ exportLimits: { busyRetryMs: [1, 1, 1] } });
    let injected = false;
    const r = await exportOf(`${s.url}/sales/export`, { onLine: (l) => { if (l.type === "checkpoint" && l.cursor && !injected) { injected = true; s.client.failNext(busy()); s.client.failNext(busy()); } } });
    assert.ok(injected);
    assert.equal(endOf(r).complete, true);
    assert.deepEqual(records(r).map((x) => x.id).sort(), idsOf(SALES));
    const t = await stack({ exportLimits: { busyRetryMs: [1, 1] } });
    const failed = await exportOf(`${t.url}/sales/export`, { onLine: (l) => { if (l.type === "start") for (let i = 0; i < 6; i += 1) t.client.failNext(busy()); } });
    const end = endOf(failed);
    assert.deepEqual([end.complete, end.reason, end.error.code], [false, "error", "FABRIC_BUSY"]);
  });

  test("MINOR-4: access is checked again during the export; a loss ends it with access_revoked", async () => {
    // The first re-check (after the first batch, recheckBatches 1) sees the dataset withdrawn.
    let checks = 0;
    const s = await stack({ recheck: async () => { checks += 1; return { ...SESSION, datasets: new Set(["inventory"]) }; }, exportLimits: { recheckBatches: 1 } });
    const r = await exportOf(`${s.url}/sales/export`);
    const end = endOf(r);
    assert.deepEqual([end.complete, end.reason, checks], [false, "access_revoked", 1]);
    assert.ok(end.resumeFrom && end.count > 0 && end.count < SALES.length);
    // A refused re-check (token revoked: 401) ends it the same way.
    const t = await stack({ access: TOKEN, recheck: async () => { throw Object.assign(new Error("revoked"), { status: 401, code: "TOKEN_REVOKED" }); }, exportLimits: { recheckBatches: 1 } });
    assert.equal(endOf(await exportOf(`${t.url}/sales/export`)).reason, "access_revoked");
    // Sensitive fields requested while allowed, then no longer allowed.
    const u = await stack({ access: { ...SESSION, sensitive: true }, recheck: async () => ({ ...SESSION, sensitive: false }), exportLimits: { recheckBatches: 1 } });
    const w = await exportOf(`${u.url}/sales/export?fields=invoice_id,landed_cost`);
    assert.equal(endOf(w).reason, "access_revoked");
    // Access that holds: complete.
    const ok = await stack({ recheck: async () => SESSION, exportLimits: { recheckBatches: 1 } });
    assert.equal(endOf(await exportOf(`${ok.url}/sales/export`)).complete, true);
  });

  test("MINOR-5: /status leaves out the estimate for the customer ledger (it counts excluded rows); other datasets keep it", async () => {
    const s = await stack({ ledger: ledgerRows(60) });
    const status = await (await fetch(`${s.url}/status`)).json();
    assert.equal(status.datasets.customerLedger.estimate, null);
    assert.equal(typeof status.datasets.sales.estimate, "number");
    const { detailedView } = require("../src/fabric/health");
    const view = detailedView({ checkedAt: Date.now(), datasets: { sales: { state: "ok", mode: "indexed", estimate: 10, scanMax: 20000 }, customerLedger: { state: "small_mode", mode: "small", estimate: 77, scanMax: 20000 } } }, { datasets: ["sales", "customerLedger"] });
    assert.deepEqual([view.datasets.sales.estimate, view.datasets.customerLedger.estimate], [10, null]);
  });

  test("re-review MINOR-NEW-1: a failed undated check reports undated null, never a healthy dataset as unavailable", async () => {
    const s = await stack();
    const { fabricError } = require("../src/fabric/errors");
    const source = s.fabric.service.source("sales");
    assert.equal(s.fabric.service.source("sales"), source, "the service keeps one source per dataset");
    source.hasUndated = async () => { throw fabricError("FABRIC_BUSY"); };
    const status = await (await fetch(`${s.url}/status`)).json();
    assert.deepEqual([status.datasets.sales.available, status.datasets.sales.undated], [true, null]);
    assert.equal(status.datasets.inventory.undated === null || typeof status.datasets.inventory.undated === "boolean", true);
  });
});

describe("Paged /records: additive pagination fields", () => {
  test("complete = !hasMore; window and windowIsDefault say which window was read", async () => {
    const s = await stack({ access: TOKEN });
    const def = await (await fetch(`${s.url}/sales/records?limit=200`)).json();
    assert.equal(def.pagination.windowIsDefault, true);
    assert.deepEqual(def.pagination.window, { dateFrom: def.window.dateFrom, dateTo: def.window.dateTo });
    assert.equal(def.pagination.complete, !def.pagination.hasMore);
    const first = await (await fetch(`${s.url}/sales/records?${qs({ dateFrom: "2025-05-01", dateTo: "2025-05-10", limit: "100" })}`)).json();
    assert.deepEqual([first.pagination.hasMore, first.pagination.complete, first.pagination.windowIsDefault], [true, false, false]);
    assert.deepEqual(first.pagination.window, { dateFrom: "2025-05-01", dateTo: "2025-05-10" });
    let page = first, pages = 1;
    while (page.pagination.nextCursor) { page = await (await fetch(`${s.url}/sales/records?${qs({ dateFrom: "2025-05-01", dateTo: "2025-05-10", limit: "100", cursor: page.pagination.nextCursor })}`)).json(); pages += 1; }
    assert.deepEqual([page.pagination.hasMore, page.pagination.complete], [false, true]);
    assert.ok(pages >= 2);
  });
});
