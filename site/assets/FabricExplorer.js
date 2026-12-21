// Fabric Data → Inventory and Sales: one read-only explorer for every Fabric dataset, driven entirely by what the server reports
// (GET /api/v1/fabric/{dataset}/schema and /records). Columns, filters and sorts come from the schema, so a field the server
// leaves out (for example a sensitive one, for someone without that permission) never appears: no field name is hard-coded here.
//
// Browser storage holds one thing only: the names of the columns chosen per person and dataset
// ("jarc.fabric.columns.<user id>.<dataset>"; nothing without a known person), never a
// value read from Fabric. Rows, records and the schema live in this object's memory and are dropped with FabricDataPanel.forget().
// Every value is shown through AppView.escape()/attr(); path segments go through encodeURIComponent.
//
// ---- Phase 7: advanced filters (FabricFilterModel.js, FabricFilterBuilder.js)
// When the schema carries `filterModel` (the session mount's advanced schema) and FabricFilterModel is loaded, the Filters button
// opens the builder (a popover under the button; a drawer on phones) and the applied filter is sent as filter=<base64url JSON>
// (plus orderBy=field:dir,… when a column sort is chosen). Otherwise the builder offers the schema's legacy equality filters,
// sent as before (company=…, entryType=…). Legacy parameters in an address are turned into conditions once the advanced schema
// is known, and the address is rewritten. Only Apply (or removing a chip) changes what is applied; the builder edits a draft.
//
// ---- Hooks for the other Phase 7 modules (all optional for them; check with typeof):
//   openFilterFor(field, preset?)   opens the builder with the applied filter plus a new condition for `field` (preset:
//                                   {op, value, to, values, n, unit}); false when the field can't be filtered. addCondition(c)
//                                   is the same with c.field.
//   applyFilter(model|null)         validates against the schema and applies at once (one request) → {ok, errors}.
//   setDraft(model)                 opens the builder with this draft (not applied).
//   removeCondition(path)           removes an applied condition ("2", "1.0") or a whole group, one request.
//   setOrderBy([[field, dir], …])   column sort (≤ 3 orderable fields; [] = the default sort), one request.
//   hideColumn(name)                hides a column (at least one stays), one request.
//   getState() → {filter, dateFrom, dateTo, datePreset, q, searchField, orderBy, columns}   the APPLIED state.
//   setState(state)                 applies a whole state at once (saved filters), one request.
//   onStateChange(fn) → unsubscribe fn(getState()) after every applied change.
//   get(path, {signal})             GET through the panel's adapter (value lists); rejects with AbortError when aborted.
//   schemaInfo() → {fields, …}      the normalized schema (fields keep kind, operators [{op, class}], valueSource, orderable).
//   filterFields() / filterField(n) the fields the builder offers ({name, kind, ops, valueSource}); mode() → /status mode.
// Mount points: FabricColumnMenu.headerHtml(explorer, field) is drawn inside each column header (its trigger button);
// fabric-c-* actions go to FabricColumnMenu.onAction(explorer, action, target, event), contextmenu/Shift+F10 on the grid to
// FabricColumnMenu.onContextMenu. The builder mounts FabricValuePicker (new FabricValuePicker(explorer, field, {multi,
// selected, onApply, onCancel}).mount(el)) for list conditions on fields with valueSource distinct/search; without it, a tag
// input. FabricSavedFilters: the builder's "Save filter" applies the draft, then calls FabricSavedFilters.onAction(explorer,
// "fabric-s-save"); fabric-s-* actions, submits and keys are handed to it.

// ---- One person's Fabric Data request budget in this tab (All records only; FabricExplorer.budget(panel))
// The server allows one signed-in person 30 Fabric Data requests in any 10 s and 3 running at once, counted over every Fabric
// Data route together (status, schema, records, count, values, a record). That limit is the server's and is not raised here:
// every such request of the Fabric Data page goes through run(), which starts at most MAX_IN_FLIGHT at once and at most
// PER_WINDOW in any WINDOW_MS (+ MARGIN_MS, for the difference between when a request leaves here and when the server counts
// it), in the order they were asked for. A request cancelled while it waits is never sent and uses nothing; one cancelled
// while it runs gives its place back at once (the HTTP request is aborted). A request the server still refuses (429
// RATE_LIMITED, 503 FABRIC_BUSY) pauses the WHOLE budget for as long as the server said (Retry-After) plus a little jitter:
// nothing is sent earlier than that, whoever asks. Preferences and saved filters have their own server limits and don't pass
// through here. The budget is this tab's: a second tab of the same person is only seen through the server's refusals.
class FabricRequestBudget {
  static MAX_IN_FLIGHT = 2;         // the server allows 3
  static PER_WINDOW = 24;           // the server allows 30…
  static WINDOW_MS = 10000;         // …in any 10 s
  static MARGIN_MS = 500;
  static LIMITED_WAIT_MS = 10000;   // 429 without a usable Retry-After: the whole window (never earlier than the server could accept)
  static BUSY_WAIT_MS = 2000;       // 503 FABRIC_BUSY without a usable Retry-After (the server sends 2 s)
  static JITTER_MS = [100, 400];    // added to every such wait, so several pages never ask again at the same moment
  static NOTICE_MS = 750;           // a wait shorter than this isn't worth telling the person about
  static OVER_WAIT_MS = 120000;     // the server asked for longer than the 120 s this page waits on its own: the pause it gets
  // The rolling window and the pauses are measured on a clock that only moves forward (performance.now(), where there is one):
  // the computer's own clock being set back can't make a request look as if it were sent in the future and stall the queue.
  static CLOCK = { now: () => (typeof performance !== "undefined" && typeof performance?.now === "function" ? performance.now() : Date.now()), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t), random: () => Math.random() };
  static abortError() { return Object.assign(new Error("Aborted"), { name: "AbortError" }); }
  // A refusal that means "slow down" → { kind: "limited" | "busy", given, waitMs }, else null. given: the server named the wait.
  // over: true (only then present) when the server asked for LONGER than 120 s (StorageService: cause.retryAfterOver, or a
  // number above 120). That is never replaced by a shorter stand-in: the budget pauses for OVER_WAIT_MS and whoever was
  // loading stops as "paused" at once, without asking again on its own (FabricExplorer.assemble, wantCount).
  static refusal(error) {
    const B = FabricRequestBudget, named = error?.cause?.serverCode, code = named || error?.code, status = error?.cause?.status;
    const limited = code === "RATE_LIMITED" || (status === 429 && !named), busy = code === "FABRIC_BUSY";
    if (!limited && !busy) return null;
    const after = error?.cause?.retryAfter, number = typeof after === "number" && Number.isFinite(after) && after >= 0;
    if (error?.cause?.retryAfterOver === true || (number && after > 120)) return { kind: limited ? "limited" : "busy", given: true, over: true, waitMs: B.OVER_WAIT_MS };
    return { kind: limited ? "limited" : "busy", given: number, waitMs: number ? Math.ceil(after * 1000) : limited ? B.LIMITED_WAIT_MS : B.BUSY_WAIT_MS };
  }
  constructor(clock = null) { this.clock = clock || FabricRequestBudget.CLOCK; this.queue = []; this.sent = []; this.inFlight = 0; this.pausedUntil = 0; this.timer = null; }
  now() { return this.clock.now(); }
  // fn() → the request's promise; it is called only when the budget lets it start. signal: cancels it (AbortError) while it
  // waits or runs. onWait(ms): told when it has to wait noticeably for the rate or a pause (never for a free place alone).
  run(fn, { signal = null, onWait = null } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(FabricRequestBudget.abortError()); return; }
      const job = { fn, resolve, reject, signal, onWait: typeof onWait === "function" ? onWait : null, state: "queued", onAbort: null };
      if (signal && typeof signal.addEventListener === "function") { job.onAbort = () => this.cancel(job); signal.addEventListener("abort", job.onAbort, { once: true }); }
      this.queue.push(job); this.pump();
    });
  }
  cancel(job) {
    if (job.state === "queued") this.queue = this.queue.filter((j) => j !== job);
    else if (job.state === "running") this.inFlight -= 1; // its place is free again: the request itself was aborted
    else return;
    job.state = "done"; job.reject(FabricRequestBudget.abortError()); this.pump();
  }
  // How long until the next request may start, for the rate and a pause (0: now). A free place is not part of it.
  delay() {
    const B = FabricRequestBudget, t = this.now(), span = B.WINDOW_MS + B.MARGIN_MS;
    while (this.sent.length && t - this.sent[0] >= span) this.sent.shift();
    let wait = Math.max(0, this.pausedUntil - t);
    if (this.sent.length >= B.PER_WINDOW) wait = Math.max(wait, this.sent[this.sent.length - B.PER_WINDOW] + span - t);
    return wait;
  }
  pump() {
    const B = FabricRequestBudget;
    if (this.timer !== null) { this.clock.clearTimeout(this.timer); this.timer = null; }
    while (this.queue.length && this.inFlight < B.MAX_IN_FLIGHT) {
      const wait = this.delay();
      if (wait > 0) {
        this.timer = this.clock.setTimeout(() => { this.timer = null; this.pump(); }, wait);
        if (wait >= B.NOTICE_MS) for (const job of [...this.queue]) { try { job.onWait?.(wait); } catch { /* the caller's own concern */ } }
        return;
      }
      this.start(this.queue.shift());
    }
  }
  start(job) {
    job.state = "running"; this.inFlight += 1; this.sent.push(this.now());
    let request;
    try { request = Promise.resolve(job.fn()); } catch (error) { request = Promise.reject(error); }
    request.then((value) => this.settle(job, true, value), (error) => { this.note(error); this.settle(job, false, error); });
  }
  settle(job, ok, value) {
    if (job.state !== "running") return; // cancelled meanwhile: already answered, its place already given back
    job.state = "done"; this.inFlight -= 1;
    if (job.onAbort) { try { job.signal.removeEventListener?.("abort", job.onAbort); } catch { /* done */ } }
    if (ok) job.resolve(value); else job.reject(value);
    this.pump();
  }
  // A refusal pauses everything: the server's wait (or the stand-in for it) plus jitter. Returns the pause in ms, 0 for none.
  note(error) {
    const B = FabricRequestBudget, r = B.refusal(error);
    if (!r) return 0;
    const [lo, hi] = B.JITTER_MS, ms = r.waitMs + Math.round(lo + (hi - lo) * Math.min(1, Math.max(0, Number(this.clock.random?.() ?? 0.5))));
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + ms);
    return ms;
  }
  pausedFor() { return Math.max(0, this.pausedUntil - this.now()); }
}
if (typeof window !== "undefined") window.FabricRequestBudget = FabricRequestBudget;

class FabricExplorer {
  static DATASETS = { inventory: "Inventory", sales: "Sales", customerLedger: "Customer Ledger", purchaseOrders: "Purchase Orders", salesOrders: "Sales Orders", receivingReport: "Receiving Report", issuance: "Issuance" };
  // Datasets whose view states how recent the source is: the label of the line built from /status latestDate, or from its
  // latestDateNotAfterToday when the server reports one (freshnessHtml).
  // The date is always the server's, never written here. Other datasets show nothing extra.
  // Sales Orders: the source has no "loaded on" value, so the line states the newest BUSINESS date only and says so: it never
  // reads as "the data is current up to today".
  static LATEST_DATE_LABELS = { purchaseOrders: "Latest order date in the source", salesOrders: "Latest posting date in the source (a business date, not a load time)", receivingReport: "Latest posting date in the source (a business date, not a load time)", issuance: "Latest issuance date in the source (a business date, not a load time)" };
  // A row whose date is not a real date (the server's item.dateStatus; issuance only): what the date cell shows instead of a
  // blank, so "the source has no date" and "the source holds a placeholder, the real date is unknown" are told apart.
  static DATE_STATUS_LABELS = { undated: { text: "No date", title: "The source has no date for this row" }, placeholder: { text: "Placeholder date (unknown)", title: "The source holds a placeholder date for this row: the real date is unknown" } };
  // The label for a row's date field, or null: only for the dataset's own date field, and only for a status listed above.
  static dateStatusLabel(status, field, dateField) { return typeof status === "string" && field && field === dateField && Object.hasOwn(FabricExplorer.DATE_STATUS_LABELS, status) ? FabricExplorer.DATE_STATUS_LABELS[status] : null; }
  // A schema filter of type "present" (sales orders itemLines: the line has an item number, or has none) is a toolbar choice,
  // sent as its own parameter (itemLines=true|false). The wording per filter name; any other name gets a generic wording.
  static PRESENT_FILTERS = { itemLines: { label: "Lines", all: "All lines", yes: "Item lines only", no: "Non-item lines only" } };
  static presentWords(f) { return Object.hasOwn(FabricExplorer.PRESENT_FILTERS, f.name) ? FabricExplorer.PRESENT_FILTERS[f.name] : { label: FabricExplorer.humanize(f.name), all: "All rows", yes: "With a value", no: "Without a value" }; }
  static PAGE_SIZES = [50, 100, 200];
  static DEFAULT_LIMIT = 100;
  static RESERVED = new Set(["dateFrom", "dateTo", "q", "sort", "dir", "limit", "cursor", "fields", "filter", "orderBy", "searchField"]);
  static SEARCH_DELAY = 300;
  static MAX_ORDER = 3;
  static NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
  // A field name as a source spells it: letters, digits, "_" and ".", and also "#", "/" and "'" (the Issuance source's own
  // names, never renamed). Names are only ever compared with the schema's list, shown through escape()/attr() and sent through
  // URLSearchParams / encodeURIComponent; none becomes an element id or a selector.
  static FIELD = /^[A-Za-z_][A-Za-z0-9_.#/']{0,127}$/;
  static ID = /^[A-Fa-f0-9]{24}$/;
  static DAY = /^\d{4}-\d{2}-\d{2}$/;
  static STORAGE_PREFIX = "jarc.fabric.columns.";
  static NUMERIC = new Set(["int", "long", "double", "decimal", "number", "integer", "float"]);
  static MAX_FILTERS = 20;

  // ---- All records and an editable "Rows per page" (options.allRecords, on only for Fabric Data's own explorers; off, every
  // line below is unused and the explorer behaves exactly as before):
  //   - no dates chosen → the request says window=all (never together with dates): every row is reachable page by page;
  //   - the page size is the signed-in person's own setting, kept by the server (GET/PUT {apiBase}/preferences) and shared by
  //     every Fabric dataset; nothing about it is written to browser storage or to the address;
  //   - a page larger than one request is assembled from requests of at most CHUNK rows, one after another;
  //   - the total comes from {apiBase}/{dataset}/count, asked separately; more than VIRTUAL_MIN rows are drawn as a window;
  //   - every Fabric Data request (rows, total, value lists, schema, a record, the status) goes through the person's one
  //     request budget (FabricRequestBudget above), so a large page and quick changes stay under the server's limit;
  //   - the largest page size is the server's maxRowsPerPage (5,000 for now: a chosen operational limit, not a technical
  //     impossibility; the number is never written here).
  static DEFAULT_ROWS = 200;        // until /preferences names the server's own default
  static CHUNK = 200;               // the most rows one /records request may ask for
  // A request of a page refused as rate-limited or (after the page's first request) busy is asked again, never earlier than
  // the server said (its Retry-After; the budget holds everything back until then). At most MAX_RETRIES times per request and
  // MAX_RETRY_WAIT_MS of waiting per page load; then the page stops, says it is paused, and offers Try again.
  static MAX_RETRIES = 3;
  static MAX_RETRY_WAIT_MS = 30000;
  static MAX_EMPTY = 3;             // answers in a row without rows but with "more": the page is reported incomplete
  static LATEST_DAYS = 92;          // "Use the latest N days" when /status names no limit
  static VIRTUAL_MIN = 500;         // more rows than this are drawn as a window over the list (desktop / tablet grid)
  static VIRTUAL_FIRST = 60;        // rows in the HTML before the window is measured
  static VIRTUAL_OVERSCAN = 20;     // rows kept drawn above and below what is visible
  static ROW_HEIGHT = 28;           // the grid's row height until it is measured (fabric-explorer.css --fx-h-row)
  static CARD_CHUNK = 200;          // phone cards: drawn in batches of this many
  static PHONE = "(max-width: 620px)";
  static PREFS = new WeakMap();     // panel → the signed-in person's rows-per-page setting (memory only)
  static BUDGETS = new WeakMap();   // panel → { user, budget }: the signed-in person's request budget (FabricRequestBudget)
  // The one budget of a panel's signed-in person. Another person signed in on this page: a new one (the limit is per person).
  static budget(panel) {
    if (!panel || typeof panel !== "object") return new FabricRequestBudget();
    const user = FabricExplorer.userId(panel); let b = FabricExplorer.BUDGETS.get(panel);
    if (!b || b.user !== user) { b = { user, budget: new FabricRequestBudget() }; FabricExplorer.BUDGETS.set(panel, b); }
    return b.budget;
  }
  static num(v) { return Number(v).toLocaleString(); }
  static phone() { try { return Boolean(typeof window !== "undefined" && window.matchMedia?.(FabricExplorer.PHONE)?.matches); } catch { return false; } }
  // What was typed in "Rows per page" → { ok: true, value } or { ok: false, message }. Digits only (spaces around them are
  // ignored): a blank, zero, negative, fractional or non-numeric entry, or one above the server's maximum, is refused as it
  // is, never rounded, clamped or replaced. max null: the server's maximum isn't known here (the server checks on saving).
  static parseRows(text, max = null) {
    const t = typeof text === "string" ? text.trim() : typeof text === "number" ? String(text) : "";
    const range = Number.isInteger(max) && max > 0 ? `a whole number from 1 to ${FabricExplorer.num(max)}` : "a whole number, 1 or more";
    if (!t) return { ok: false, message: `Rows per page is empty. Enter ${range}.` };
    if (/^-\s*\d+([.,]\d+)?$/.test(t)) return { ok: false, message: `Rows per page can't be negative. Enter ${range}.` };
    if (!/^\d+$/.test(t)) return { ok: false, message: `Rows per page must be ${range}, in digits only (no decimals, separators or letters).` };
    if (/^0+$/.test(t)) return { ok: false, message: `Rows per page can't be zero. Enter ${range}.` };
    const digits = t.replace(/^0+/, "");
    if (digits.length > 9) return { ok: false, message: `That number is too large. Enter ${range}.` };
    const value = Number(digits);
    // The maximum is the server's current limit (a chosen one, which may be raised later): said as such, never as impossible.
    if (Number.isInteger(max) && max > 0 && value > max) return { ok: false, message: `Rows per page can be at most ${FabricExplorer.num(max)} for now (you entered ${FabricExplorer.num(value)}).` };
    return { ok: true, value };
  }
  // GET/PUT …/preferences → what is used of it, or null when the answer isn't in the expected shape.
  static readPrefs(data) {
    const int = (v) => (Number.isInteger(v) && v >= 1 && v <= 999999999 ? v : null);
    if (!data || typeof data !== "object" || !(data.rowsPerPage === null || int(data.rowsPerPage))) return null;
    // outOfRange (GET only): the server holds a number above its current maximum and uses none of it (rowsPerPage is then null).
    return { value: data.rowsPerPage, def: int(data.defaultRowsPerPage) || FabricExplorer.DEFAULT_ROWS, max: int(data.maxRowsPerPage), outOfRange: data.storedOutOfRange === true && data.rowsPerPage === null };
  }
  // Said once, next to the field, when the saved number is above the server's current limit (so the default is in use).
  static outOfRangeText(s) {
    const N = FabricExplorer.num;
    return `Your saved rows per page is above the current limit${s.max ? ` of ${N(s.max)}` : ""}, so ${N(s.def)} (the default) is used. Enter a number to save a new one.`;
  }
  // GET …/count → { kind: exact | estimate | atLeast | unavailable, total }. Anything unexpected is "unavailable", never a number.
  static readCount(data) {
    const kind = data && typeof data === "object" && ["exact", "estimate", "atLeast"].includes(data.kind) ? data.kind : "unavailable";
    return kind !== "unavailable" && Number.isInteger(data.total) && data.total >= 0 ? { kind, total: data.total } : { kind: "unavailable", total: null };
  }
  // The total as the footer words it; "" while it is being counted is never a number from another filter.
  static totalText(count) {
    if (!count) return "counting the total…";
    if (count.kind === "exact") return `of ${FabricExplorer.num(count.total)}`;
    if (count.kind === "estimate") return `of about ${FabricExplorer.num(count.total)} (source estimate)`;
    if (count.kind === "atLeast") return `of more than ${FabricExplorer.num(count.total)}`;
    return "total not available (Refresh to ask again)"; // Refresh counts again (refresh → dropCount → wantCount)
  }
  // The rows to draw for a scroll position: { start, end } (end exclusive) around what is visible, OVERSCAN rows each side.
  // A start above 0 is odd, so the one spacer row before it keeps the even/odd striping of every row as in the whole list.
  static windowRange(scrollTop, viewHeight, rowHeight, total, overscan = FabricExplorer.VIRTUAL_OVERSCAN) {
    const h = rowHeight > 0 ? rowHeight : FabricExplorer.ROW_HEIGHT, n = Math.max(0, Math.floor(total) || 0);
    const first = Math.min(Math.max(0, Math.floor((Number(scrollTop) || 0) / h)), Math.max(0, n - 1)), visible = Math.max(1, Math.ceil((Number(viewHeight) || 0) / h) + 1);
    let start = Math.max(0, first - overscan); const end = Math.min(n, first + visible + overscan);
    if (start > 0 && start % 2 === 0) start -= 1;
    return { start, end, first, visible };
  }

  // ---- Pure helpers (also used by FabricDataPanel for the address bar, and by tests)
  static isDay(v) { if (typeof v !== "string" || !FabricExplorer.DAY.test(v)) return false; const d = new Date(`${v}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v; }
  static clean(v, max) { const t = typeof v === "string" ? v.trim() : ""; return t.length <= max && !/[\u0000-\u001f\u007f]/.test(t) ? t : ""; }
  static emptyQuery() { return { dateFrom: "", dateTo: "", q: "", sort: "", dir: "", limit: FabricExplorer.DEFAULT_LIMIT, filters: {}, filter: null, orderBy: [] }; }
  static model() { return FabricExplorer.global("FabricFilterModel"); }
  // orderBy=field:asc,field2:desc → [[field, dir]] (at most 3 distinct fields); anything else is dropped.
  static parseOrderBy(text) {
    if (typeof text !== "string" || !text) return [];
    const out = [];
    for (const part of text.split(",").slice(0, FabricExplorer.MAX_ORDER + 1)) {
      const m = /^([A-Za-z_][A-Za-z0-9_#/']{0,127}):(asc|desc)$/.exec(part); // also "#", "/" and "'" (see FIELD)
      if (!m || out.some(([f]) => f === m[1])) return [];
      out.push([m[1], m[2]]);
    }
    return out.length <= FabricExplorer.MAX_ORDER ? out : [];
  }
  static formatOrderBy(list) { return (Array.isArray(list) ? list : []).map(([f, d]) => `${f}:${d === "asc" ? "asc" : "desc"}`).join(","); }
  // A query string → what the explorer asks for. Anything invalid is dropped (the address may have been typed or edited); filter
  // names are checked against the schema later, and the server checks everything again.
  static parseQuery(search) {
    const p = new URLSearchParams(search || ""), q = FabricExplorer.emptyQuery();
    const from = p.get("dateFrom"), to = p.get("dateTo");
    if (FabricExplorer.isDay(from) && FabricExplorer.isDay(to)) { q.dateFrom = from; q.dateTo = to; }
    q.q = FabricExplorer.clean(p.get("q"), 100);
    const sort = p.get("sort"); q.sort = typeof sort === "string" && FabricExplorer.NAME.test(sort) ? sort : "";
    q.dir = p.get("dir") === "asc" || p.get("dir") === "desc" ? p.get("dir") : "";
    const limit = Number(p.get("limit")); q.limit = FabricExplorer.PAGE_SIZES.includes(limit) ? limit : FabricExplorer.DEFAULT_LIMIT;
    // filter=: a well-formed v1 model only (decoded, canonical); fields and operators are checked against the schema later.
    const M = FabricExplorer.model(), raw = p.get("filter");
    if (M && raw) { try { q.filter = M.decode(raw); } catch { q.filter = null; } }
    q.orderBy = FabricExplorer.parseOrderBy(p.get("orderBy"));
    for (const [k, v] of p) {
      if (FabricExplorer.RESERVED.has(k) || !FabricExplorer.NAME.test(k) || Object.hasOwn(q.filters, k) || Object.keys(q.filters).length >= FabricExplorer.MAX_FILTERS) continue;
      const t = FabricExplorer.clean(v, 100); if (t) q.filters[k] = t;
    }
    return q;
  }
  // The query string for a query: only what is set, filters in name order (one spelling per page).
  static formatQuery(q) {
    const p = new URLSearchParams();
    if (!q) return "";
    if (q.dateFrom && q.dateTo) { p.set("dateFrom", q.dateFrom); p.set("dateTo", q.dateTo); }
    if (q.q) p.set("q", q.q);
    for (const k of Object.keys(q.filters || {}).sort()) if (q.filters[k] !== "" && q.filters[k] !== null && q.filters[k] !== undefined) p.set(k, String(q.filters[k]));
    const M = FabricExplorer.model(), enc = M && q.filter ? M.encode(q.filter) : "";
    if (enc) p.set("filter", enc);
    if (Array.isArray(q.orderBy) && q.orderBy.length) p.set("orderBy", FabricExplorer.formatOrderBy(q.orderBy));
    if (q.sort) p.set("sort", q.sort);
    if (q.dir) p.set("dir", q.dir);
    if (q.limit && q.limit !== FabricExplorer.DEFAULT_LIMIT) p.set("limit", String(q.limit));
    const s = p.toString();
    return s ? `?${s.replace(/%7E/g, "~")}` : ""; // "~" (no company) is a safe URL character: shown as typed
  }
  static recordPath(dataset, id) { return `/fabric/${encodeURIComponent(dataset)}/records/${encodeURIComponent(id)}`; }
  static keyNames(k) {
    if (Array.isArray(k)) return k.map((x) => (typeof x === "string" ? x : Array.isArray(x) ? x[0] : x?.field ?? x?.name)).filter((s) => typeof s === "string");
    if (k && typeof k === "object") return Object.keys(k);
    return [];
  }
  // The schema as the explorer uses it, whatever reasonable shape the server sends (arrays or name → definition objects).
  static normalize(schema) {
    const s = schema && typeof schema === "object" ? schema : {};
    const fields = (Array.isArray(s.fields) ? s.fields : []).filter((f) => f && typeof f.name === "string" && FabricExplorer.FIELD.test(f.name))
      .map((f) => {
        // Phase 7 capability metadata (advanced schema only): the operators the server allows on this field, with their class.
        const operators = (Array.isArray(f.operators) ? f.operators : []).map((o) => (typeof o === "string" ? { op: o, class: "" } : o && typeof o.op === "string" ? { op: o.op, class: o.class === "fast" || o.class === "bounded" ? o.class : "" } : null)).filter((o) => o && /^[A-Za-z]{1,32}$/.test(o.op));
        const kind = ["text", "number", "date", "bool", "category"].includes(f.kind) ? f.kind : "";
        return { name: f.name, type: typeof f.type === "string" ? f.type.toLowerCase() : "", sensitive: f.sensitive === true, filterable: f.filterable === true, sortable: f.sortable === true, searchable: f.searchable === true,
          kind, operators, ops: operators.map((o) => o.op), valueSource: f.valueSource === "distinct" || f.valueSource === "search" ? f.valueSource : "none", orderable: f.orderable === true, requiresDateWindow: f.requiresDateWindow === true };
      });
    const byName = new Map(fields.map((f) => [f.name, f]));
    const filters = [];
    const addFilter = (name, d) => {
      if (typeof name !== "string" || !FabricExplorer.NAME.test(name) || filters.some((f) => f.name === name)) return;
      const def = d && typeof d === "object" ? d : { field: typeof d === "string" ? d : name };
      const options = Array.isArray(def.options) ? def.options : Array.isArray(def.values) ? def.values : null;
      filters.push({ name, field: typeof def.field === "string" ? def.field : name, type: String(def.type || "string").toLowerCase(), label: typeof def.label === "string" ? def.label : "", options: options ? options.filter((o) => o === null || typeof o === "string" || typeof o === "number" || typeof o?.value === "string" || o?.value === null).slice(0, 500) : null });
    };
    if (Array.isArray(s.filters)) s.filters.forEach((d) => (typeof d === "string" ? addFilter(d, null) : addFilter(d?.name ?? d?.param ?? d?.key, d)));
    else if (s.filters && typeof s.filters === "object") Object.entries(s.filters).forEach(([k, d]) => addFilter(k, d));
    const sorts = [];
    const addSort = (name, d) => {
      if (typeof name !== "string" || !FabricExplorer.NAME.test(name) || sorts.some((x) => x.name === name)) return;
      const keys = FabricExplorer.keyNames(Array.isArray(d) || (d && typeof d === "object" && !d.fields && !d.keys) ? d : d?.fields ?? d?.keys);
      // requiresCompany: the server lists this sort one company at a time (company=… or ~); dateRange false: no dates with it.
      // lead: the column the sort is named after (schema sorts[].field), when the server says so.
      const lead = typeof d?.field === "string" && FabricExplorer.FIELD.test(d.field) ? d.field : typeof d?.lead === "string" && FabricExplorer.FIELD.test(d.lead) ? d.lead : "";
      sorts.push({ name, fields: keys, lead, label: typeof d?.label === "string" ? d.label : "", default: d?.default === true, requiresCompany: d?.requiresCompany === true, dateRange: d?.dateRange !== false });
    };
    if (Array.isArray(s.sorts)) s.sorts.forEach((d) => (typeof d === "string" ? addSort(d, []) : addSort(d?.name ?? d?.key, d)));
    else if (s.sorts && typeof s.sorts === "object") Object.entries(s.sorts).forEach(([k, d]) => addSort(k, d));
    // The server's default sort (schema sorts[].default) first: the explorer treats sorts[0] as the one used without ?sort=.
    const def = sorts.findIndex((x) => x.default);
    if (def > 0) sorts.unshift(...sorts.splice(def, 1));
    const defaults = (Array.isArray(s.defaultColumns) ? s.defaultColumns : []).filter((n) => byName.has(n));
    const recordKey = FabricExplorer.keyNames(s.recordKey).filter((n) => byName.has(n));
    // Advanced (Phase 7): the schema publishes filterModel (version 1), the date window rules and the orderBy limit.
    const fm = s.filterModel && typeof s.filterModel === "object" && (s.filterModel.version === undefined || s.filterModel.version === 1) ? s.filterModel : null;
    const dw = s.dateWindow && typeof s.dateWindow === "object" ? s.dateWindow : null;
    const num = (v, lo, hi) => (Number.isInteger(v) && v >= lo && v <= hi ? v : null);
    const dateWindow = dw ? { field: typeof dw.field === "string" ? dw.field : "", required: dw.required === true, defaultDays: num(dw.defaultDays, 1, 3660), maxDays: num(dw.maxDays, 1, 3660) } : null;
    const searchFields = (Array.isArray(s.searchFields) ? s.searchFields : []).filter((x) => x && typeof x.field === "string" && byName.has(x.field)).map((x) => ({ field: x.field, match: x.match === "prefix" ? "prefix" : "contains" }));
    const maxOrder = num(s.orderBy?.maxKeys, 1, FabricExplorer.MAX_ORDER) || FabricExplorer.MAX_ORDER;
    return { label: typeof s.label === "string" ? s.label : "", fields, byName, filters, sorts, defaultColumns: [...new Set(defaults)], dateField: typeof s.dateField === "string" ? s.dateField : "", companyField: typeof s.companyField === "string" ? s.companyField : "", recordKey,
      advanced: Boolean(fm), filterModel: fm, dateWindow, searchFields, maxOrder };
  }
  static humanize(name) { const t = String(name).replace(/_/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().trim(); return t ? t[0].toUpperCase() + t.slice(1) : ""; }
  // Optional collaborators (FabricFieldMeta.js, FabricRecordView.js): used when loaded, never required.
  static global(name) {
    let g;
    try { g = name === "FabricFieldMeta" ? (typeof FabricFieldMeta !== "undefined" ? FabricFieldMeta : undefined) : name === "FabricRecordView" ? (typeof FabricRecordView !== "undefined" ? FabricRecordView : undefined) : undefined; } catch { g = undefined; }
    if (g === undefined && typeof window !== "undefined" && window) g = window[name];
    return g && (typeof g === "object" || typeof g === "function") ? g : null;
  }
  static NULL_MARK = `<span class="fx-null" title="No value"><span aria-hidden="true">—</span><span class="sr-only">No value</span></span>`;

  // Options (another module reusing the explorer, e.g. the People directory); every default is Fabric Data's own:
  //   apiBase "/fabric" (schema, records, record, values), routeBase "/fabric" (page addresses), datasets FabricExplorer.DATASETS
  //   (labels), idPattern FabricExplorer.ID (record IDs), savedFiltersBase "/fabric/saved-filters", recordRenderer null (an object
  //   with html(explorer, record, schema) that draws the record page instead of FabricRecordView), rootSelector "#fabric-root"
  //   (the region the explorer is drawn in), errorInfo null (FabricDataPanel.errorInfo), schemaLabels false (true: column labels
  //   come from the schema's fields[].label). The column-names key stays "jarc.fabric.columns.<user>.<dataset>" (dataset names
  //   differ per module, so the keys never meet). dateWindow true (false: the data has no date window, so the footer shows no
  //   "Showing … dates" text and the empty state doesn't suggest other dates). fieldGroups null (an object { "": "Heading",
  //   "<group>": "Heading" }: the Columns list and the filter's field list get a heading per schema fields[].group, drawn only
  //   when the schema has fields of at least two of those groups).
  //   allRecords false (true, Fabric Data only: no automatic date window, the person's own editable rows per page, pages
  //   assembled from bounded requests, a separate total and windowed drawing; see the notes at DEFAULT_ROWS above).
  static defaultOptions() { return { apiBase: "/fabric", routeBase: "/fabric", datasets: FabricExplorer.DATASETS, idPattern: FabricExplorer.ID, savedFiltersBase: "/fabric/saved-filters", recordRenderer: null, rootSelector: "#fabric-root", errorInfo: null, schemaLabels: false, dateWindow: true, fieldGroups: null, allRecords: false }; }
  get hasDateWindow() { return this.opts?.dateWindow !== false; }
  get all() { return this.opts?.allRecords === true; }
  // The fields split into headed groups (options.fieldGroups), in the order the groups are named there; null without the
  // option or when only one group is present (then the lists stay flat, exactly as before).
  fieldSections(fields) {
    const groups = this.opts?.fieldGroups;
    if (!groups || typeof groups !== "object" || !Array.isArray(fields)) return null;
    const raw = Array.isArray(this.schema?.data?.fields) ? this.schema.data.fields : [];
    const groupOf = (name) => { const g = raw.find((f) => f && f.name === name)?.group; return typeof g === "string" && Object.hasOwn(groups, g) ? g : ""; };
    const sections = Object.keys(groups).map((key) => ({ key, label: String(groups[key] || ""), fields: fields.filter((f) => groupOf(f.name) === key) })).filter((s) => s.fields.length);
    return sections.length > 1 ? sections : null;
  }
  constructor(panel, dataset, options = {}) {
    this.p = panel; this.ds = dataset; this.listeners = [];
    const d = FabricExplorer.defaultOptions(), o = options && typeof options === "object" ? options : {};
    this.opts = { ...d, ...Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) };
    if (typeof this.opts.idPattern?.test !== "function") this.opts.idPattern = d.idPattern;
    this.reset();
    // A right-click on this dataset's grid opens the cell menu (FabricColumnMenu, when loaded); elsewhere the browser's menu.
    if (typeof document !== "undefined") document.addEventListener?.("contextmenu", (event) => {
      if (this.recordId || !event?.target?.closest?.(`${this.rootSelector} [data-grid="${this.ds}"]`)) return;
      const C = FabricExplorer.global("FabricColumnMenu"); if (C && typeof C.onContextMenu === "function") C.onContextMenu(this, event);
    });
    // All records: leaving "Rows per page" applies what was typed, also when a redraw in between (a page that finished loading)
    // made the browser forget that the field was edited. Not while focus is only being put back into the field after a redraw.
    if (typeof document !== "undefined" && this.all) document.addEventListener?.("focusout", (event) => {
      const t = event?.target;
      if (t?.dataset?.action !== "fabric-x-rows" || t.dataset.ds !== this.ds || !t.closest?.(this.rootSelector)) return;
      const text = String(t.value ?? "");
      setTimeout(() => {
        const a = document.activeElement;
        if (a?.dataset?.action === "fabric-x-rows" && a.dataset.ds === this.ds) return;
        if (this.rows.draft !== null && this.rows.draft === FabricExplorer.draftText(text) && !this.rows.error) this.applyRowsSoon(text);
      }, 0);
    });
    // Leaving the field by pressing a button: applying redraws the toolbar, and a button replaced between the press and the
    // release never gets its click. So while the pointer is down the entry waits, and is applied right after the click.
    // The flag can't stay set when the release never arrives here (the pointer was cancelled, the window lost focus while it
    // was down, the release happened outside the page): the next key press, and the window losing focus, clear it too, and
    // an entry that was waiting is applied then.
    if (typeof document !== "undefined" && this.all) {
      const flush = () => setTimeout(() => { this.pointerDown = false; this.flushRows(); }, 0);
      document.addEventListener?.("pointerdown", () => { this.pointerDown = true; }, true);
      for (const name of ["pointerup", "pointercancel", "click", "keydown"]) document.addEventListener?.(name, flush, true);
      if (typeof window !== "undefined") window.addEventListener?.("blur", flush);
    }
  }
  // An entry applied because the field was left (never Enter): at once, or right after the click that took the focus away.
  applyRowsSoon(text) {
    if (this.pointerDown) { this.pendingRows = String(text ?? ""); return false; }
    return this.applyRows(text);
  }
  flushRows() {
    const text = this.pendingRows;
    if (text === null || text === undefined) return;
    this.pendingRows = null;
    // The click itself may have dealt with the field (Reset, or the same entry applied): then there is nothing left to do.
    if (this.rows.draft !== null && this.rows.draft === FabricExplorer.draftText(text) && !this.rows.error && !this.prefs().saving) this.applyRows(text);
  }
  // What is kept of an entry to show it again: the whole text is validated, but an absurdly long paste isn't echoed in full.
  static draftText(text) { return String(text ?? "").slice(0, 200); }
  reset() {
    clearTimeout(this.searchTimer); clearTimeout(this.columnTimer); this.columnTimer = null; this.columnsDirty = false;
    try { this.aborter?.abort(); } catch { /* done */ }
    this.aborter = null;
    // All records: the total of the applied filter, the "Rows per page" field's draft and message, the load's progress and the
    // drawn window (memory only). The person's page size itself is the panel's (FabricExplorer.PREFS): dropped here too, so the
    // next person at this computer never starts from someone else's setting.
    try { this.count?.aborter?.abort(); } catch { /* done */ }
    this.count = { key: null, data: null, loading: false, seq: 0, aborter: null };
    this.rows = FabricExplorer.freshRows(); this.progress = null; this.vs = null; this.gridData = null; this.prefsWait = null;
    this.reload = false; this.pendingRows = null; // Refresh asked for the page again; an entry waiting for a click to finish
    if (this.p) FabricExplorer.PREFS.delete(this.p);
    if (this.fb?.picker) { try { this.fb.picker.inst.destroy(); } catch { /* gone */ } }
    // The filter builder's draft (FabricFilterBuilder): memory only, dropped with everything else.
    this.fb = { open: false, draft: null, dates: { dateFrom: "", dateTo: "" }, errors: [], picking: "", values: "", picker: null, tags: {}, notice: "" };
    this.query = FabricExplorer.emptyQuery(); this.draft = null; this.page = { cursor: null, stack: [] };
    this.schema = FabricExplorer.slot(); this.records = FabricExplorer.slot(); this.record = FabricExplorer.slot();
    this.info = null; this.columns = null; this.recordId = ""; this.chooser = false; this.columnFilter = ""; this.fieldFilter = ""; this.hideEmpty = false; this.problem = ""; this.notice = "";
    // List view only (memory, never storage): the selected row and the last page shown (kept on screen while the next loads).
    // The company shortcuts of Phase 4 are gone: Company is an ordinary filter field (with its value list), and the Objects
    // panel (FabricObjects.js) is the navigation.
    this.selectedId = ""; this.shown = null;
    // The server's default date window from the last answer without chosen dates: shown while the next page loads, so the
    // required window's chip never drops out of the chips row for a moment (the answer then replaces it).
    this.defaultWindow = null;
  }
  // The rows of the page on screen (FabricRecordView reads these for prev/next; nothing is fetched for it).
  get items() { const d = this.records.data; return Array.isArray(d?.items) ? d.items : []; }
  static slot() { return { key: null, data: null, loading: false, error: null, seq: 0 }; }
  static freshRows() { return { draft: null, error: "", note: "" }; }
  forget() { this.reset(); }
  get apiBase() { return this.opts?.apiBase || "/fabric"; }
  get routeBase() { return this.opts?.routeBase || "/fabric"; }
  get datasets() { return this.opts?.datasets || FabricExplorer.DATASETS; }
  get idPattern() { return this.opts?.idPattern || FabricExplorer.ID; }
  get savedFiltersBase() { return this.opts?.savedFiltersBase || "/fabric/saved-filters"; }
  get recordRenderer() { const r = this.opts?.recordRenderer; return r && (typeof r === "object" || typeof r === "function") && typeof r.html === "function" ? r : null; }
  get rootSelector() { return this.opts?.rootSelector || "#fabric-root"; }
  validId(id) { return typeof id === "string" && this.idPattern.test(id); }
  errorInfo(error) { const f = this.opts?.errorInfo; return typeof f === "function" ? f(error) : FabricDataPanel.errorInfo(error); }
  get label() { return this.info?.label || this.datasets[this.ds] || this.ds; }
  esc(v) { return this.p.esc(v); }
  attr(v) { return this.p.attr(v); }
  // Per person and dataset ("jarc.fabric.columns.<user id>.<dataset>"), like FabricObjects' key; "" (nothing stored or read)
  // when no person is known. The unscoped key of earlier versions ("jarc.fabric.columns.<dataset>") is ignored and removed.
  static userId(panel) {
    const c = panel?.c || {}, raw = c.auth?.userId || String(c.model?.me || "").replace(/^user:/, "");
    return typeof raw === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(raw) ? raw : "";
  }
  get storageKey() { const id = FabricExplorer.userId(this.p); return id ? `${FabricExplorer.STORAGE_PREFIX}${id}.${this.ds}` : ""; }
  dropLegacyColumns() { try { window.localStorage?.removeItem(`${FabricExplorer.STORAGE_PREFIX}${this.ds}`); } catch { /* storage blocked */ } }
  get statusInfo() {
    const d = this.p.status?.datasets?.[this.ds];
    if (d && typeof d === "object") return d;
    const s = typeof this.p.statusFor === "function" ? this.p.statusFor(this.ds) : null; // the panel's summary, when it offers one
    return s && typeof s === "object" ? s : null;
  }

  // ---- Route (FabricDataPanel.applyRoute / routeForUrl)
  state() { return `${FabricExplorer.formatQuery(this.query)}|${this.recordId}`; }
  applyQuery(q) {
    // All records: the page size is the person's saved setting, never the address's (an old bookmarked limit= is ignored).
    if (q && this.all) q = { ...q, limit: FabricExplorer.DEFAULT_LIMIT };
    if (!q || FabricExplorer.formatQuery(q) === FabricExplorer.formatQuery(this.query)) return;
    this.query = { ...FabricExplorer.emptyQuery(), ...q, filters: { ...(q.filters || {}) }, filter: q.filter || null, orderBy: Array.isArray(q.orderBy) ? q.orderBy.map((k) => [...k]) : [] }; this.draft = null; this.page = { cursor: null, stack: [] }; this.problem = "";
    if (this.fb.open) { FabricExplorer.global("FabricFilterBuilder")?.destroyPicker?.(this); this.fb.open = false; this.fb.draft = null; }
  }
  openRecord(id) {
    const next = this.validId(id) ? id : "";
    if (next !== this.recordId) { this.recordId = next; this.fieldFilter = ""; this.record = FabricExplorer.slot(); }
  }
  listHref() { return `${this.routeBase}/${this.ds}${FabricExplorer.formatQuery(this.query)}`; }
  recordHref(id) { return `${this.routeBase}/${this.ds}/records/${encodeURIComponent(id)}${FabricExplorer.formatQuery(this.query)}`; }
  recordApiPath(id) { return `${this.apiBase}/${encodeURIComponent(this.ds)}/records/${encodeURIComponent(id)}`; }

  // ---- Columns (names only in browser storage)
  savedColumns() {
    this.dropLegacyColumns();
    if (!this.storageKey) return null;
    try { const raw = window.localStorage?.getItem(this.storageKey); const v = raw ? JSON.parse(raw) : null; return Array.isArray(v) ? v.filter((n) => typeof n === "string") : null; } catch { return null; }
  }
  saveColumns() {
    const names = (this.columns || []).filter((n) => this.info?.byName.has(n));
    if (!this.storageKey) return; // no known person: not remembered
    try { window.localStorage?.setItem(this.storageKey, JSON.stringify(names)); } catch { /* a convenience: it simply isn't remembered */ }
  }
  defaultColumns() { const d = this.info?.defaultColumns || []; return d.length ? [...d] : (this.info?.fields || []).slice(0, 8).map((f) => f.name); }
  chooseColumns() {
    const saved = (this.savedColumns() || []).filter((n) => this.info.byName.has(n));
    this.columns = saved.length ? [...new Set(saved)] : this.defaultColumns();
  }
  toggleColumn(name, on) {
    if (!this.info?.byName.has(name) || !this.columns) return false;
    const has = this.columns.includes(name);
    if (on && !has) this.columns = [...this.columns, name];
    else if (!on && has) { if (this.columns.length === 1) { this.p.announce("Keep at least one column."); return false; } this.columns = this.columns.filter((n) => n !== name); }
    else return false;
    this.saveColumns(); return true;
  }
  // Ticking columns in the chooser changes the choice (and what is remembered) at once; the page is asked for once per batch:
  // COLUMN_DELAY after the last tick, or when the chooser closes (Done), whichever comes first.
  static COLUMN_DELAY = 300;
  queueColumns() {
    this.columnsDirty = true; clearTimeout(this.columnTimer);
    this.columnTimer = setTimeout(() => this.applyColumns(), FabricExplorer.COLUMN_DELAY);
    if (typeof document === "undefined") return;
    const ds = this.ds, count = document.querySelector(`#fabric-${ds}-col-count`), badge = document.querySelector(`#fabric-${ds}-head [data-focus-key="cols"] .fx-btn__count`);
    if (count) count.textContent = this.colCountText();
    if (badge) badge.textContent = `(${this.columns.length})`;
  }
  applyColumns() {
    clearTimeout(this.columnTimer); this.columnTimer = null;
    if (!this.columnsDirty) return false;
    this.columnsDirty = false; this.page = { cursor: null, stack: [] };
    const list = () => (typeof document !== "undefined" ? document.querySelector(`#fabric-${this.ds}-col-list`) : null), top = list()?.scrollTop || 0;
    this.redrawAfter();
    const after = list(); if (after && top) after.scrollTop = top;
    return true;
  }
  resetColumns() { clearTimeout(this.columnTimer); this.columnsDirty = false; this.dropLegacyColumns(); if (this.storageKey) { try { window.localStorage?.removeItem(this.storageKey); } catch { /* storage blocked */ } } this.columns = this.defaultColumns(); }

  // ---- Loading
  blocked() {
    const s = this.p.status;
    if (!s) return null;
    if (s.available === false) return this.errorInfo({ cause: { serverCode: s.reason || "FABRIC_UNAVAILABLE" } });
    if (Array.isArray(s.access?.datasets) && !s.access.datasets.includes(this.ds)) return { kind: "forbidden", code: "FABRIC_DATASET_FORBIDDEN", message: `You don't have access to ${this.datasets[this.ds] || "this dataset"}.`, reference: "" };
    // The panel's summary (statusFor) is the one reading of /status; the raw dataset entry is the fallback without it.
    const st = typeof this.p.statusFor === "function" ? this.p.statusFor(this.ds) : null;
    const d = st && typeof st === "object" ? st : this.statusInfo;
    if (!d) return null;
    const mode = String(d.mode || "").toLowerCase().replace(/[-_]/g, "");
    if (d.available === false || mode === "indexrequired" || mode === "unavailable" || mode === "sourcemissing") return this.errorInfo({ cause: { serverCode: typeof d.reason === "string" && d.reason ? d.reason : mode === "unavailable" ? "FABRIC_UNAVAILABLE" : mode === "sourcemissing" ? "FABRIC_SOURCE_MISSING" : "FABRIC_INDEX_REQUIRED" } });
    return null;
  }
  schemaPath() { return `${this.apiBase}/${encodeURIComponent(this.ds)}/schema`; }
  // over (All records only): { limit, cursor } for one request of an assembled page (null: left out), count: true for the
  // total's path (…/count with the same filters, without sort, page or columns). Without it: the request as it always was.
  recordsPath(over = null) {
    const q = this.query, info = this.info, p = new URLSearchParams(), count = over?.count === true;
    if (q.dateFrom && q.dateTo && this.datesApply()) { p.set("dateFrom", q.dateFrom); p.set("dateTo", q.dateTo); }
    // No dates in this request: all records, said explicitly (the server's default for a request without it is unchanged).
    else if (this.all) p.set("window", "all");
    if (q.q) p.set("q", q.q);
    for (const f of info.filters) { const v = q.filters[f.name]; if (v !== undefined && v !== "") p.set(f.name, v); }
    // Advanced: a sort listed one company at a time still takes company= (the legacy parameter the server checks for it): the
    // top-level "Company equals …" condition is sent that way and left out of filter=.
    const M = FabricExplorer.model();
    if (this.isAdvanced() && q.filter) {
      let model = q.filter;
      const cc = this.activeSort()?.requiresCompany && !q.orderBy.length ? this.companyCondition() : null, cf = this.companyFilter();
      if (cc && cf && !p.has(cf.name)) { p.set(cf.name, cc.value); model = M.removeAt(model, cc.path); }
      const enc = M.encode(model);
      if (enc) p.set("filter", enc);
    }
    if (count) return `${this.apiBase}/${encodeURIComponent(this.ds)}/count?${p}`;
    if (this.isAdvanced() && q.orderBy.length) p.set("orderBy", FabricExplorer.formatOrderBy(q.orderBy));
    else {
      if (q.sort && info.sorts.some((s) => s.name === q.sort)) p.set("sort", q.sort);
      if (q.dir) p.set("dir", q.dir);
    }
    const limit = over && Object.hasOwn(over, "limit") ? over.limit : q.limit, cursor = over && Object.hasOwn(over, "cursor") ? over.cursor : this.page.cursor;
    if (limit) p.set("limit", String(limit));
    if (cursor) p.set("cursor", cursor);
    p.set("fields", this.columns.join(","));
    return `${this.apiBase}/${encodeURIComponent(this.ds)}/records?${p}`;
  }
  ensure() {
    // All records: a dataset that isn't the one on screen asks for nothing, whoever calls (a save that finished after the
    // person moved on, the column or search timer, a late answer). It loads, with the settings of that moment, when it is shown.
    if (this.all && this.idle()) return;
    if (this.blocked()) return;
    if (this.all) this.prefsReady(); // asked once per person, next to the schema: the first page waits for both
    this.want(this.schema, this.schemaPath());
    if (!this.info) return;
    if (this.recordId) { this.want(this.record, this.recordApiPath(this.recordId)); return; }
    if (this.migrateLegacy()) this.p.syncUrl?.();
    const problem = this.rangeProblem() || this.sortProblem();
    if (problem !== this.problem) { this.problem = problem; this.p.redraw(); this.startMode = "full"; }
    if (this.problem) return;
    if (!this.all) { this.want(this.records, this.recordsPath()); return; }
    if (!this.prefsReady()) return;
    const key = this.pageKey();
    // reload (Refresh): the same page again, kept on screen meanwhile, and its total counted again.
    if (this.records.key !== key || this.reload) { const again = this.reload; this.reload = false; this.assemble(key, { keep: again }); }
  }

  // ---- All records: the person's rows per page (GET/PUT {apiBase}/preferences), kept per panel and person in memory
  prefs() {
    const user = FabricExplorer.userId(this.p); let s = FabricExplorer.PREFS.get(this.p);
    // Another person signed in on this page: nothing of the previous person's setting is used.
    if (!s || s.user !== user) { s = { user, state: "new", value: null, def: FabricExplorer.DEFAULT_ROWS, max: null, problem: "", saving: false, seq: 0, promise: null }; FabricExplorer.PREFS.set(this.p, s); }
    return s;
  }
  prefsPath() { return `${this.apiBase}/preferences`; }
  // The rows of one page: the person's saved number, else the default (200). Without the option: the query's limit, as before.
  get pageSize() { if (!this.all) return this.query.limit; const s = this.prefs(); return s.value ?? s.def; }
  // True once the setting is known (or couldn't be read: the default is used, and the toolbar says so). The first call asks.
  prefsReady() {
    const s = this.prefs();
    if (s.state === "ready" || s.state === "failed") return true;
    const current = () => FabricExplorer.PREFS.get(this.p) === s;
    if (s.state === "new") this.askPrefs(s);
    const asked = s.promise;
    if (this.prefsWait !== asked) {
      this.prefsWait = asked;
      asked.then(() => {
        if (this.prefsWait === asked) this.prefsWait = null;
        if (!current() || this.p.denied || this.idle()) return;
        this.startMode = ""; this.ensure();
        if (this.startMode !== "full") this.p.redraw();
      });
    }
    return false;
  }
  // GET …/preferences into s (state "loading" until it answers). The first time, a failure means the default is used and the
  // toolbar says so. Asked AGAIN (Refresh after a failure or after a save whose outcome wasn't confirmed), the number in use
  // stays in use until the answer: the label and the rows on screen never disagree meanwhile; a failure then keeps it, still
  // marked as not confirmed. The preferences route has its own server limit (not the Fabric Data one).
  askPrefs(s) {
    const current = () => FabricExplorer.PREFS.get(this.p) === s, known = s.known === true;
    s.state = "loading";
    s.promise = Promise.resolve().then(() => this.p.adapter.request("GET", this.prefsPath())).then((data) => {
      if (!current()) return;
      const r = FabricExplorer.readPrefs(data);
      if (r) { s.value = r.value; s.def = r.def; s.max = r.max; s.state = "ready"; s.problem = ""; s.known = true; s.unconfirmed = false; s.outOfRange = r.outOfRange; }
      else if (known) s.state = "ready";
      else { s.state = "failed"; s.problem = "Your saved rows per page couldn't be read"; }
    }, () => {
      if (!current()) return;
      if (known) s.state = "ready"; else { s.state = "failed"; s.problem = "Your saved rows per page couldn't be loaded"; }
    }).then(() => {
      // The saved number is above the server's current limit: said once per person on this page, next to the field of the
      // dataset on screen (the message goes when the person types, saves or refreshes), and read out once.
      if (current() && s.state === "ready" && s.outOfRange && !s.toldOutOfRange) {
        s.toldOutOfRange = true;
        const text = FabricExplorer.outOfRangeText(s), x = this.shownExplorer();
        if (x && !x.rows.error && !x.rows.note && x.rows.draft === null) x.rows = { draft: null, error: "", note: text };
        this.p.announce?.(text);
      }
      if (!current() || s.state !== "failed" || s.told) return;
      s.told = true; this.p.announce?.(`${s.problem}, so ${FabricExplorer.num(s.def)} rows per page (the default) is used for now. Choose Refresh to try again.`);
    });
    return s.promise;
  }
  // Fabric Data shows one dataset at a time: an explorer that isn't the one on screen starts nothing on its own. No dataset is
  // on screen at all while the app shows another screen (boards, home…): then every explorer is idle (away()).
  idle() { const v = this.p?.route?.view; return this.away() || (typeof this.p?.isDataset === "function" && typeof v === "string" && v !== this.ds); }
  // True while the app is on a screen other than Fabric Data (the panel's controller says which; unknown: not away).
  // All records only (Fabric Data's own explorers): another module's explorer is never "away".
  away() { const screen = this.p?.c?.model?.screen; return Boolean(this.all) && typeof screen === "string" && screen !== "fabric"; }
  // The panel calls this for every dataset but the one on screen, and for every dataset once the person has left Fabric Data
  // (FabricDataPanel.leftScreen): a page still being assembled there is abandoned (its late answers are ignored, its request
  // cancelled, its places in the request budget given back); the dataset loads again when it is opened.
  pause() {
    if (!this.all || !this.records.loading) return;
    this.records.seq += 1; this.records.loading = false; this.records.key = null; this.progress = null;
    try { this.aborter?.abort(); } catch { /* done */ }
    this.aborter = null;
  }
  // The field's entry (text), or null for "Reset to the default": checked here, saved by the server, and only then used.
  applyRows(text) {
    const s = this.prefs();
    if (!this.all || s.saving || s.state === "loading" || s.state === "new") return false;
    if (text === null) return this.saveRows(null);
    const r = FabricExplorer.parseRows(text, s.max), now = this.pageSize;
    if (!r.ok) {
      const error = `${r.message} Nothing was changed: still ${FabricExplorer.num(now)} per page.`, draft = FabricExplorer.draftText(text);
      if (this.rows.error === error && this.rows.draft === draft) return false; // Enter, then leaving the field: said once
      this.rows = { draft, error, note: "", invalid: true }; this.redrawInPlace(); this.p.announce(error); // invalid: the ENTRY was refused
      return false;
    }
    if (r.value === now && s.state === "ready" && !s.unconfirmed) { this.rows = FabricExplorer.freshRows(); this.redrawInPlace(); return false; }
    return this.saveRows(r.value);
  }
  // The explorer on screen (the one whose rows, field and messages the person sees): this one, unless the person has moved to
  // another dataset since; null when no dataset is on screen (the API page).
  shownExplorer() { if (!this.idle()) return this; if (this.away()) return null; const x = this.p?.explorer; return x && x.all ? x : null; }
  // A write whose outcome isn't known: the browser's timeout or a broken connection (StorageService marks error.unconfirmed),
  // a gateway answer, or no HTTP answer at all. The server may or may not have saved it.
  static unconfirmedSave(error) {
    const status = error?.cause?.status, code = error?.code;
    return error?.unconfirmed === true || status === 502 || status === 504 || code === "OFFLINE" || (!status && !error?.cause?.serverCode && (code === "SERVICE_UNAVAILABLE" || code === "INTERNAL_ERROR"));
  }
  async saveRows(value) {
    const s = this.prefs(), seq = ++s.seq, before = this.pageSize, N = FabricExplorer.num;
    const wanted = value === null ? `the default (${N(s.def)})` : N(value);
    s.saving = true; this.rows = { draft: value === null ? null : String(value), error: "", note: "Saving…" }; this.redrawInPlace();
    const current = () => FabricExplorer.PREFS.get(this.p) === s && s.seq === seq;
    // What the person sees of the outcome is the dataset on screen WHEN IT IS KNOWN (they may have moved on meanwhile).
    const show = (rows, announce) => {
      const x = this.shownExplorer();
      if (x !== this) this.rows = FabricExplorer.freshRows();
      if (x) { x.rows = rows; x.redrawInPlace(); } else this.p.redraw?.();
      if (announce) this.p.announce(announce);
    };
    let r = null, reason = "", unknown = false, entryRefused = false; // entryRefused: the server said the NUMBER is not acceptable
    try { r = FabricExplorer.readPrefs(await this.p.adapter.request("PUT", this.prefsPath(), { rowsPerPage: value })); if (!r) unknown = true; }
    catch (error) {
      if (!current()) return false;
      const info = this.errorInfo(error);
      if (info.kind === "denied") { s.saving = false; this.p.deny(); return false; }
      unknown = FabricExplorer.unconfirmedSave(error); entryRefused = info.code === "VALIDATION_ERROR";
      reason = info.code === "VALIDATION_ERROR" ? "the server didn't accept that number." : info.code === "METHOD_NOT_ALLOWED" || info.code === "NOT_FOUND" ? "this server can't save the setting yet." : info.message;
    }
    if (!current()) return false;
    let confirmed = Boolean(r);
    if (!r && unknown) {
      // Not confirmed: never "nothing was changed". What the server holds is read once, and that is what is reported and used.
      try { r = FabricExplorer.readPrefs(await this.p.adapter.request("GET", this.prefsPath())); } catch { r = null; }
      if (!current()) return false;
      if (!r) {
        s.saving = false; s.unconfirmed = true;
        const error = `Couldn't confirm whether ${wanted} rows per page was saved: the server didn't answer in time. It may or may not have been saved. This page still uses ${N(before)} per page; choose Refresh to see the saved value.`;
        show({ draft: null, error, note: "" }, error);
        return false;
      }
    }
    s.saving = false;
    if (!r) {
      const error = `Couldn't save ${wanted} rows per page as your default: ${reason} Nothing was changed: still ${N(before)} per page.`;
      show({ draft: value === null ? null : String(value), error, note: "", ...(entryRefused ? { invalid: true } : {}) }, error);
      return false;
    }
    s.value = r.value; s.def = r.def; s.max = r.max; s.state = "ready"; s.problem = ""; s.known = true; s.unconfirmed = false;
    const now = this.pageSize, asked = value === null ? r.def : value;
    if (!confirmed && now === before && now !== asked) {
      // The save wasn't confirmed and the server still holds the number in use: said as read, nothing is reloaded.
      // It may still land (the request can reach the server after this read): the outcome stays "not confirmed", so the next
      // Refresh reads the setting again and uses what the server then holds (rows, field and label together).
      s.unconfirmed = true;
      const error = `The save of ${wanted} rows per page wasn't confirmed, and the server still holds ${N(now)}: this page keeps ${N(now)} per page. Press Enter in the field to try again.`;
      show({ draft: value === null ? null : String(value), error, note: "" }, error);
      return false;
    }
    // Never a silent substitution: if the server kept another number than the one entered, the message says which.
    const note = now !== asked ? `The server ${confirmed ? "saved" : "holds"} ${N(now)} rows per page, not ${N(asked)}.` : value === null ? `Back to the default: ${N(now)} rows per page.` : `Saved: ${N(now)} rows per page is your default for every Fabric dataset.`;
    // Every Fabric dataset starts again at its first page with the new size; its filters, sort and columns stay.
    for (const x of Object.values(this.p.explorers || {})) if (x && x.all) { x.page = { cursor: null, stack: [] }; x.rows = FabricExplorer.freshRows(); }
    this.rows = FabricExplorer.freshRows(); this.notice = "";
    // Only the dataset on screen loads at the new size (its rows and its "per page" label change together); every other one
    // loads with it when it is next shown (ensure() asks for nothing while a dataset isn't on screen).
    const x = this.shownExplorer();
    if (x) { x.rows = { draft: null, error: "", note }; x.notice = ""; x.redrawAfter(); } else this.p.redraw?.();
    this.p.announce(note);
    return true;
  }

  // ---- All records: one page of pageSize rows, assembled from requests of at most CHUNK rows that follow nextCursor
  // A Fabric Data GET of this explorer. All records: through the person's request budget (FabricRequestBudget), cancellable
  // by its signal (the HTTP request itself, when the adapter can: fabricGet). Without the option: the adapter, as before.
  // live (optional): asked at the moment the budget lets the request leave; false → it is not sent (AbortError), for a request
  // that waited in the budget while the person went somewhere else.
  getJson(path, signal = null, onWait = null, live = null) {
    const a = this.p.adapter, send = () => (live && !live() ? Promise.reject(FabricRequestBudget.abortError()) : typeof a.fabricGet === "function" ? a.fabricGet(path, { signal }) : a.request("GET", path));
    return this.all ? this.budget().run(send, { signal, onWait }) : send();
  }
  budget() { return FabricExplorer.budget(this.p); }
  pageKey() { return `${this.pageSize}|${this.recordsPath({ limit: null, cursor: this.page.cursor })}`; }
  // One run per load: any newer load (dataset, sort, filter, search, dates, page size, page, refresh) moves records.seq on and
  // aborts this run's signal, so nothing it still receives is used and nothing it still had waiting is sent. resume:
  // { items, cursor, last } continues a page that stopped part-way (Retry) from where it stopped.
  async assemble(key, { keep = false, resume = null } = {}) {
    const X = FabricExplorer, slot = this.records, seq = ++slot.seq, size = this.pageSize;
    try { this.aborter?.abort(); } catch { /* done */ }
    const ctrl = typeof AbortController === "function" ? new AbortController() : null; this.aborter = ctrl;
    // Also stale once the explorer was reset (sign-out, another person): this.records is then another slot.
    const stale = () => this.records !== slot || slot.seq !== seq || Boolean(ctrl?.signal?.aborted);
    const items = resume ? [...resume.items] : []; let cursor = resume ? resume.cursor : this.page.cursor, last = resume?.last || null, sent = 0, empty = 0, path = "", failure = null, waited = 0;
    if (!keep && !resume) slot.data = null;
    slot.key = key; slot.loading = true; slot.error = null;
    // This run's own progress: a newer run has its own, and an older run ending never clears or touches it.
    const progress = { loaded: items.length, size, waiting: 0, pacing: false }; this.progress = progress;
    const show = () => { if (this.progress === progress) this.showProgress(); };
    const onWait = (ms) => { if (stale()) return; progress.waiting = ms; show(); };
    // A total counted for another filter is dropped at once (never shown next to these rows); the same filter keeps its total.
    if (this.count.key !== this.countPath()) this.dropCount();
    if (this.markBusy()) this.startMode = "inplace"; else { this.p.redraw(); this.startMode = "full"; }
    if (size > X.CHUNK) this.p.announce(`Loading up to ${X.num(size)} ${this.label} rows…`);
    try {
      while (items.length < size) {
        // The person left this dataset (or Fabric Data) while the page was loading: nothing more is asked; it loads again
        // when it is shown. (FabricDataPanel pauses it at once when it sees the screen change; this is the same, at the latest
        // before the next request.)
        if (this.idle()) { this.pause(); return; }
        const limit = Math.min(X.CHUNK, size - items.length);
        path = this.recordsPath({ limit, cursor });
        let data = null;
        for (let attempt = 0; ; attempt += 1) {
          // The budget decides when this request leaves (pacing a large page, and holding everything back after a refusal).
          progress.pacing = attempt === 0;
          try { data = await this.getJson(path, ctrl?.signal, onWait, () => !this.idle()); break; }
          catch (error) {
            if (stale()) return;
            if (this.idle()) { this.pause(); return; } // left meanwhile: not an error of this page, and nothing is asked again
            // Rate-limited: wait and go on, on any request. Busy: only once the page has rows (a first request fails as before).
            const r = FabricRequestBudget.refusal(error);
            if (!r || (r.kind === "busy" && !sent && !r.over)) throw error;
            // The budget is paused until the server's Retry-After (plus jitter) has passed: the next attempt waits in it, so it
            // is never earlier than the server said. Too many attempts or too long in all: stop, and say the page is paused.
            // The server asked for longer than this page waits on its own (over): paused at once, nothing is asked again here.
            const wait = this.budget().pausedFor();
            if (r.over || attempt >= X.MAX_RETRIES || waited + wait > X.MAX_RETRY_WAIT_MS) throw Object.assign(error, { fabricPaused: { waitMs: wait, over: r.over === true } });
            waited += wait; progress.waiting = wait; show();
          }
        }
        if (stale()) return;
        if (this.idle()) { this.pause(); return; }
        progress.waiting = 0; sent += 1;
        if (!data || !Array.isArray(data.items) || data.items.length > limit) throw Object.assign(new Error("Unexpected answer"), { code: "FABRIC_BAD_ANSWER" });
        for (const it of data.items) items.push(it);
        last = data;
        if (sent === 1 || !this.count.key) this.wantCount(); // after the first rows, never before them
        const pg = data.pagination || {}, next = pg.hasMore && typeof pg.nextCursor === "string" && pg.nextCursor ? pg.nextCursor : null;
        // A page of at most one request's rows is that request's answer, as it always was (the server fills a request whenever
        // it has more). A larger page goes on from nextCursor until it has its rows or the server has no more.
        if (!next || size <= X.CHUNK) break;
        cursor = next;
        empty = data.items.length ? 0 : empty + 1;
        if (empty >= X.MAX_EMPTY) throw Object.assign(new Error("No progress"), { code: "FABRIC_BAD_ANSWER" });
        progress.loaded = items.length; show();
      }
    } catch (error) { if (stale()) return; failure = error; }
    finally { if (slot.seq === seq) slot.loading = false; if (this.progress === progress) this.progress = null; if (ctrl && this.aborter === ctrl) this.aborter = null; }
    if (failure) {
      let info = failure.code === "FABRIC_BAD_ANSWER" ? { kind: "generic", code: "FABRIC_BAD_ANSWER", message: "Fabric Data sent an answer this page doesn't understand. Try again in a moment.", reference: "" } : this.errorInfo(failure);
      if (info.kind === "denied") { this.p.deny(); return; }
      info = this.allError(this.filterError(info, path), path, failure);
      // Stopped after waiting as the server asked: said as what it is. Nothing more is asked until the person chooses to.
      if (failure.fabricPaused) info = { ...info, kind: "paused", paused: true, message: FabricExplorer.pausedText(failure.fabricPaused.waitMs, items.length ? "Retry" : "Try again", failure.fabricPaused.over) };
      // The page's start cursor is no longer accepted (cursors are signed per server process): first page, with a short note.
      if (!items.length && info.code === "VALIDATION_ERROR" && this.page.cursor && path.includes("cursor=")) {
        slot.error = null; slot.key = null;
        this.page = { cursor: null, stack: [] }; this.notice = "That page is no longer available, so the list starts again from the first page.";
        this.p.announce(this.notice); this.ensure(); return;
      }
      // Rows already loaded stay, labelled as part of the page: never shown as the page, never as the whole dataset.
      if (items.length) slot.data = this.assembled(items, last, size, { loaded: items.length, requested: size, cursor, last, code: info.code, message: info.code === "VALIDATION_ERROR" ? "The server no longer accepts this position in the list (it may have restarted)." : info.message, reference: info.reference });
      else slot.error = info;
    } else slot.data = this.assembled(items, last, size, null);
    if (slot.data) this.shown = { data: slot.data, cols: (this.columns || []).join(",") };
    if (this.p.denied) return;
    this.p.redraw(); this.announce(slot);
  }
  // The assembled page in the shape the rest of the explorer reads (items, pagination, window). complete only when the
  // server said so on the last request; blocked: the server has more rows but gave no cursor to continue from.
  assembled(items, last, size, partial) {
    const pg = last?.pagination || {}, next = !partial && pg.hasMore && typeof pg.nextCursor === "string" && pg.nextCursor ? pg.nextCursor : null;
    return { items, assembled: true, partial: partial || null, window: last?.window || null, access: last?.access,
      pagination: { limit: size, hasMore: Boolean(next), nextCursor: next, complete: !partial && !pg.hasMore && pg.complete === true, blocked: !partial && Boolean(pg.hasMore) && !next } };
  }
  // Retry on a page that stopped part-way: continues from where it stopped; from the page's start when that position is gone.
  resume() {
    const d = this.records.data, p = d?.partial;
    if (!this.all || !p || this.records.loading) return;
    const key = this.pageKey();
    if (this.records.key !== key || p.code === "VALIDATION_ERROR" || p.code === "FABRIC_BAD_ANSWER") { this.records.key = null; this.redrawAfter(); return; }
    this.startMode = ""; this.assemble(key, { keep: true, resume: { items: d.items, cursor: p.cursor, last: p.last } });
  }
  // The page stopped because the server kept asking to slow down: what is true now, and what the person can do.
  // over: the server asked for longer than two minutes; how long exactly isn't kept, so no number of seconds is claimed.
  static pausedText(waitMs, button = "Try again", over = false) {
    const s = Math.ceil((Number(waitMs) || 0) / 1000);
    if (over) return `Paused: the server asked to slow down (it asked to wait more than 2 minutes). Nothing more is requested until you choose ${button}; wait a few minutes first, or the server may refuse again.`;
    return `Paused: the server asked to slow down${s > 0 ? ` (it asked to wait about ${s} s)` : ""}. Nothing more is requested until you choose ${button}; it then continues as soon as the server allows.`;
  }
  progressText() {
    const g = this.progress, N = FabricExplorer.num;
    // A wait is said for a page of any size (a page of one request still waits when the server asked to slow down).
    const wait = g && g.waiting >= FabricRequestBudget.NOTICE_MS ? ` ${g.pacing ? "Keeping within the server's request limit" : "The server asked to slow down"}: continuing in ${Math.ceil(g.waiting / 1000)} s.` : "";
    if (!g || g.size <= FabricExplorer.CHUNK) return `Loading…${wait}`;
    return `Loading ${N(g.loaded)} of ${N(g.size)}…${wait}`;
  }
  // The progress in place (no redraw): the footer's range and the line above a first load's placeholder.
  showProgress() {
    if (typeof document === "undefined") return;
    const text = this.progressText(), waiting = Boolean(this.progress && this.progress.waiting >= FabricRequestBudget.NOTICE_MS);
    // data-fx-quiet: the line above a one-request page's placeholder, shown only while there is a wait to explain.
    document.querySelectorAll?.(`${this.rootSelector} .fx-explorer[data-ds="${this.ds}"] [data-fx-progress]`)?.forEach?.((el) => { el.textContent = text; if (el.hasAttribute?.("data-fx-quiet")) el.hidden = !waiting; });
    // A page of one request kept on screen while it loads again: its footer says "Loading…", and a wait when there is one.
    if (this.progress && this.progress.size <= FabricExplorer.CHUNK && this.records.loading) document.querySelectorAll?.(`${this.rootSelector} .fx-explorer[data-ds="${this.ds}"] .fabric-results[aria-busy="true"] .fx-gridfoot__range`)?.forEach?.((el) => { el.textContent = text; });
  }
  // ---- All records: the total of the applied filter (GET …/count), asked on its own so the rows never wait for it
  countPath() { return this.info ? this.recordsPath({ count: true }) : ""; }
  dropCount() { const c = this.count; try { c.aborter?.abort(); } catch { /* done */ } c.seq += 1; c.key = null; c.data = null; c.loading = false; c.aborter = null; }
  wantCount() {
    const c = this.count, key = this.countPath();
    if (!key || c.key === key) return;
    this.dropCount();
    const seq = c.seq, ctrl = typeof AbortController === "function" ? new AbortController() : null;
    c.key = key; c.loading = true; c.aborter = ctrl;
    // Refused as rate-limited or busy: asked once more, after the wait the server named (the budget holds it back until then).
    // Still no total after that: "not available", and Refresh asks again (refresh → dropCount). Not asked again on its own
    // when the server asked for longer than this page waits (refusal.over), or once the person has left this dataset.
    const ask = (again) => this.getJson(key, ctrl?.signal).catch((error) => { const r = again && c.seq === seq ? FabricRequestBudget.refusal(error) : null; if (r && !r.over && !this.idle()) return ask(false); throw error; });
    Promise.resolve().then(() => ask(true)).then((data) => FabricExplorer.readCount(data), () => ({ kind: "unavailable", total: null })).then((data) => {
      if (c.seq !== seq) return; // another filter since: this answer is not its total
      c.data = data; c.loading = false; c.aborter = null; this.showTotal();
    });
  }
  // The total for the filter on screen, or null while it isn't known for exactly this filter.
  get total() { const c = this.count; return c.data && c.key && c.key === this.countPath() ? c.data : null; }
  showTotal() {
    if (typeof document === "undefined") return;
    const text = FabricExplorer.totalText(this.total);
    document.querySelectorAll?.(`${this.rootSelector} .fx-explorer[data-ds="${this.ds}"] [data-fx-total]`)?.forEach?.((el) => { el.textContent = text; });
  }
  // The sort in use (the query's, or the server's default) and the company filter the schema offers.
  activeSort() { const sorts = this.info?.sorts || []; return sorts.find((s) => s.name === this.query.sort) || sorts[0] || null; }
  companyFilter() { const info = this.info; return info?.filters.find((f) => f.name === "company" || (info.companyField && f.field === info.companyField)) || null; }
  // A sort the server lists one company at a time (schema sorts[].requiresCompany) is sent only with a company chosen.
  sortProblem() {
    const s = this.activeSort();
    if (!s?.requiresCompany || this.query.orderBy.length) return "";
    const c = this.companyFilter();
    if (c && this.query.filters[c.name]) return "";
    if (this.companyCondition()) return "";
    return `Sorting by ${s.label || FabricExplorer.humanize(s.name).toLowerCase()} lists one company at a time. Choose a company${c ? " (~ for rows without one)" : ""}, or sort by another column.`;
  }
  datesApply() { return this.query.orderBy.length > 0 || this.activeSort()?.dateRange !== false; }

  // ---- Phase 7: the filter model and the hooks for the other modules (documented at the top of this file)
  isAdvanced() { return Boolean(this.info?.advanced && FabricExplorer.model()); }
  // Without the advanced schema the builder offers the schema's legacy equality filters (one per field, AND only).
  legacyFilters() { return Boolean(this.info && !this.isAdvanced() && FabricExplorer.model()); }
  // The fields the builder offers: only those the server gave operators (never sensitive, dotted or disabled ones).
  filterFields() {
    const info = this.info; if (!info) return [];
    if (this.isAdvanced()) return info.fields.filter((f) => f.ops.length).map((f) => ({ name: f.name, kind: f.kind || FabricExplorer.model().kindOf(f.type), ops: f.ops, classes: f.operators, valueSource: f.valueSource, type: f.type }));
    if (!FabricExplorer.model()) return [];
    // A "present" filter is the toolbar's own choice (presentHtml), never a builder field: its field may have an equality too.
    return info.filters.filter((f) => FabricExplorer.FIELD.test(f.field) && f.type !== "present").map((f) => {
      const bool = f.type === "bool" || f.type === "boolean", company = this.isCompany(f);
      return { name: f.field, legacy: f.name, kind: bool ? "bool" : company ? "category" : "text", ops: bool ? ["isTrue", "isFalse"] : company ? ["eq", "blank"] : ["eq"], classes: [], valueSource: "none", type: f.type };
    });
  }
  filterField(name) { return this.filterFields().find((f) => f.name === name) || null; }
  // All records: dates are never required (no dates = every row), so the date chip is an ordinary, removable filter.
  windowRequired() { if (this.all) return false; return this.info?.dateWindow ? this.info.dateWindow.required : Boolean(this.info?.dateField && this.maxDays); }
  defaultDays() { const d = this.info?.dateWindow?.defaultDays ?? this.statusInfo?.window?.defaultDays; return Number.isInteger(d) && d > 0 ? d : null; }
  // The applied filter as a model: the query's (advanced) or the legacy equality filters as conditions.
  appliedModel() {
    const M = FabricExplorer.model(); if (!M) return null;
    if (this.isAdvanced()) return this.query.filter || null;
    const items = [];
    for (const f of this.filterFields()) {
      const v = this.query.filters[f.legacy];
      if (v === undefined || v === "") continue;
      if (f.kind === "bool") items.push({ field: f.name, op: v === "false" ? "isFalse" : "isTrue" });
      else if (f.kind === "category" && v === "~") items.push({ field: f.name, op: "blank" });
      else items.push({ field: f.name, op: "eq", value: v });
    }
    return items.length ? { v: 1, op: "and", items } : null;
  }
  legacyFromModel(model) {
    const out = {};
    for (const it of model?.items || []) {
      const f = this.filterFields().find((x) => x.name === it.field);
      if (!f || !it.op) continue;
      out[f.legacy] = it.op === "isTrue" ? "true" : it.op === "isFalse" ? "false" : it.op === "blank" ? "~" : FabricExplorer.clean(String(it.value ?? ""), 100);
    }
    return out;
  }
  // The top-level "Company equals X" (or "is blank" → ~) when there is exactly one condition on the company field.
  companyCondition() {
    const M = FabricExplorer.model(), cf = this.info?.companyField, m = this.query.filter;
    if (!M || !cf || !m || !this.isAdvanced() || m.op !== "and") return null;
    const hits = m.items.map((it, i) => ({ it, path: String(i) })).filter(({ it }) => !M.isGroup(it) && it.field === cf);
    if (hits.length !== 1) return null;
    const { it, path } = hits[0];
    if (it.op === "eq" && typeof it.value === "string" && it.value && it.value.length <= 100) return { path, value: it.value };
    if (it.op === "blank" || (it.op === "eq" && it.value === null)) return { path, value: "~" };
    return null;
  }
  // Legacy parameters (company=…, entryType=…) once the advanced schema is known: each one the schema still offers as an
  // equality becomes a condition; the rest (a filter the advanced model doesn't take, such as open=) stays a parameter.
  migrateLegacy() {
    const M = FabricExplorer.model(), info = this.info, q = this.query;
    if (!this.isAdvanced() || !Object.keys(q.filters).length) return false;
    // An OR filter gets the conditions AND-ed next to it (as a nested group), when that stays within the depth limit.
    let root = q.filter ? M.clone(q.filter) : M.empty();
    if (root.op === "or" && root.items.length) { if (root.items.some((it) => M.isGroup(it))) return false; root = { v: 1, op: "and", items: [{ op: "or", items: root.items }] }; }
    const items = root.items, filters = { ...q.filters };
    let changed = false;
    for (const f of info.filters) {
      const v = filters[f.name]; if (v === undefined || v === "") continue;
      if (f.type === "present") continue; // stays its own parameter (itemLines=true|false): never "field equals true"
      const field = info.byName.get(f.field); if (!field || !field.ops.length) continue;
      let c = null;
      if (field.kind === "bool" && (v === "true" || v === "false") && field.ops.includes(v === "true" ? "isTrue" : "isFalse")) c = { field: f.field, op: v === "true" ? "isTrue" : "isFalse" };
      else if (v === "~" && this.isCompany(f) && field.ops.includes("blank")) c = { field: f.field, op: "blank" };
      else if (field.ops.includes("eq") && field.kind !== "bool" && (field.kind !== "number" || M.isDecimal(v))) c = { field: f.field, op: "eq", value: v };
      if (!c || M.count(root) >= M.LIMITS.maxConditions) continue;
      items.push(c); delete filters[f.name]; changed = true;
    }
    if (!changed) return false;
    this.query = { ...q, filters, filter: M.canonical(root) };
    return true;
  }
  // Apply a model (and the builder's dates) as the applied filter: one request, page 1.
  commitFilter(model, dates = {}) {
    const M = FabricExplorer.model(), next = { ...this.query, ...dates, filters: { ...this.query.filters } };
    if (this.isAdvanced()) next.filter = model ? M.canonical(model) : null;
    else next.filters = this.legacyFromModel(model);
    if (FabricExplorer.formatQuery(next) === FabricExplorer.formatQuery(this.query)) { this.redrawInPlace(); return false; }
    this.query = next; this.page = { cursor: null, stack: [] }; this.notice = "";
    this.after(); return true;
  }
  builder() { return FabricExplorer.global("FabricFilterBuilder"); }
  openFilterFor(field, preset = null) { const B = this.builder(); if (!B || !this.info || this.recordId) return false; if (field && !this.filterField(field)) { this.p.announce("That column can't be used in filters."); return false; } return B.open(this, { field, preset }); }
  addCondition(c) { return this.openFilterFor(c?.field || "", c && typeof c === "object" ? c : null); }
  setDraft(model) { const B = this.builder(), M = FabricExplorer.model(); if (!B || !M || !this.info) return false; B.open(this); if (M.isGroup(model)) { this.fb.draft = M.clone(model); this.redrawInPlace(); } return true; }
  applyFilter(model) {
    const M = FabricExplorer.model(); if (!M || !this.info) return { ok: false, errors: [{ path: "", message: "Filters aren't available yet." }] };
    if (model !== null && model !== undefined && !M.isGroup(model)) return { ok: false, errors: [{ path: "", message: "This filter isn't in a format this page understands." }] };
    const fields = new Map(this.filterFields().map((f) => [f.name, { kind: f.kind, operators: f.ops }]));
    const r = M.validate(model || null, fields);
    if (!r.ok) return r;
    if (this.fb.open) { this.builder()?.destroyPicker?.(this); this.fb.open = false; this.fb.draft = null; }
    this.commitFilter(model ? M.canonical(model) : null);
    return { ok: true, errors: [] };
  }
  removeCondition(path) {
    const M = FabricExplorer.model(), m = this.appliedModel();
    if (!M || !m || !M.at(m, path) || path === "") return false;
    const next = M.removeAt(m, path);
    this.commitFilter(M.canonical(next)); return true;
  }
  setOrderBy(keys) {
    const list = (Array.isArray(keys) ? keys : []).map((k) => (Array.isArray(k) ? [k[0], k[1]] : k && typeof k === "object" ? [k.field, k.dir] : [])).filter(([f]) => typeof f === "string" && this.info?.byName.get(f)?.orderable);
    const seen = new Set(), clean = list.filter(([f]) => (seen.has(f) ? false : (seen.add(f), true))).slice(0, this.info?.maxOrder || FabricExplorer.MAX_ORDER).map(([f, d]) => [f, d === "asc" ? "asc" : "desc"]);
    if (!this.isAdvanced()) return false;
    this.setQuery({ orderBy: clean, ...(clean.length ? { sort: "", dir: "" } : {}) }); return true;
  }
  hideColumn(name) { if (!this.toggleColumn(name, false)) return false; this.columnsDirty = true; this.applyColumns(); return true; }
  getState() {
    const q = this.query, M = FabricExplorer.model(), m = this.appliedModel();
    // All records: dates are applied only as a pair; one date alone (a problem the page names) is never part of the state.
    if (this.all && Boolean(q.dateFrom) !== Boolean(q.dateTo)) return { filter: m && M ? M.clone(m) : null, dateFrom: null, dateTo: null, datePreset: null, q: q.q || "", searchField: null, orderBy: q.orderBy.map((k) => [...k]), columns: [...(this.columns || [])] };
    return { filter: m && M ? M.clone(m) : null, dateFrom: q.dateFrom || null, dateTo: q.dateTo || null, datePreset: null, q: q.q || "", searchField: null, orderBy: q.orderBy.map((k) => [...k]), columns: [...(this.columns || [])] };
  }
  setState(state) {
    const s = state && typeof state === "object" ? state : {}, M = FabricExplorer.model();
    const day = (v) => (FabricExplorer.isDay(v) ? v : "");
    let dates = { dateFrom: day(s.dateFrom), dateTo: day(s.dateTo) };
    if (!dates.dateFrom || !dates.dateTo) dates = { dateFrom: "", dateTo: "" };
    const cols = Array.isArray(s.columns) ? s.columns.filter((n) => this.info?.byName.has(n)) : [];
    if (cols.length) { this.columns = [...new Set(cols)]; this.saveColumns(); }
    const model = M && M.isGroup(s.filter) ? M.canonical(s.filter) : null;
    const orderBy = (Array.isArray(s.orderBy) ? s.orderBy : []).map((k) => (Array.isArray(k) ? [k[0], k[1] === "asc" ? "asc" : "desc"] : [])).filter(([f]) => typeof f === "string" && this.info?.byName.get(f)?.orderable).slice(0, FabricExplorer.MAX_ORDER);
    const next = { ...this.query, ...dates, q: FabricExplorer.clean(typeof s.q === "string" ? s.q : "", 100), orderBy: this.isAdvanced() ? orderBy : [], filters: this.isAdvanced() ? {} : this.legacyFromModel(model), filter: this.isAdvanced() ? model : null };
    if (orderBy.length) { next.sort = ""; next.dir = ""; }
    if (this.fb.open) { this.builder()?.destroyPicker?.(this); this.fb.open = false; this.fb.draft = null; }
    clearTimeout(this.searchTimer); this.draft = null;
    this.query = next; this.page = { cursor: null, stack: [] }; this.notice = "";
    this.after();
    return true;
  }
  onStateChange(fn) { if (typeof fn !== "function") return () => {}; this.listeners.push(fn); return () => { this.listeners = this.listeners.filter((g) => g !== fn); }; }
  emitState() { if (!this.listeners.length) return; const s = this.getState(); for (const fn of [...this.listeners]) { try { fn(s); } catch { /* a listener's problem stays its own */ } } }
  // A GET through the panel's adapter (the value picker's /values). The adapter can't cancel the HTTP request itself; an aborted
  // signal makes this promise reject with AbortError at once, so the caller never sees a stale answer.
  get(path, { signal } = {}) {
    const abortError = () => Object.assign(new Error("Aborted"), { name: "AbortError" });
    // All records: value lists share the person's request budget with the rows and the total, and are really cancelled.
    if (this.all) return this.getJson(path, signal || null);
    if (signal?.aborted) return Promise.reject(abortError());
    const req = Promise.resolve().then(() => this.p.adapter.request("GET", path));
    if (!signal || typeof signal.addEventListener !== "function") return req;
    return new Promise((resolve, reject) => { signal.addEventListener("abort", () => reject(abortError()), { once: true }); req.then(resolve, reject); });
  }
  schemaInfo() { return this.info; }
  mode() { return String(this.statusInfo?.mode || ""); }
  want(slot, path) { if (slot.key !== path) this.load(slot, path); }
  async load(slot, path, { keep = false } = {}) {
    const seq = ++slot.seq;
    if (!keep) slot.data = null;
    slot.key = path; slot.loading = true; slot.error = null;
    // The start of a page load: when the page on screen stays (same columns), it is only marked busy in place; the one full
    // redraw comes with the answer. startMode tells redrawAfter() what was drawn.
    if (slot === this.records && this.markBusy()) this.startMode = "inplace";
    else { this.p.redraw(); this.startMode = "full"; }
    // A newer page request supersedes this one: its controller is aborted and the sequence number moves on, so a slow, older
    // answer never replaces a newer one (the adapter takes no signal, so the guard is what drops the stale answer).
    let ctrl = null;
    if (slot === this.records) { try { this.aborter?.abort(); } catch { /* done */ } ctrl = typeof AbortController === "function" ? new AbortController() : null; this.aborter = ctrl; }
    const stale = () => slot.seq !== seq || Boolean(ctrl?.signal?.aborted);
    try {
      // All records: the schema and a record count against the same server limit, so they go through the same budget.
      const data = await (this.all ? this.budget().run(() => this.p.adapter.request("GET", path), { signal: ctrl?.signal || null }) : this.p.adapter.request("GET", path));
      if (stale()) return;
      slot.data = data;
      if (slot === this.schema) { this.info = FabricExplorer.normalize(data); this.chooseColumns(); }
      if (slot === this.records && data && Array.isArray(data.items)) this.shown = { data, cols: (this.columns || []).join(",") };
      if (slot === this.records && data?.window?.defaulted && data.window.dateFrom && data.window.dateTo) this.defaultWindow = data.window; // only a window the server says it chose (never an empty "all" window)
    } catch (error) {
      if (stale()) return;
      slot.error = this.errorInfo(error);
      if (slot === this.records) slot.error = this.filterError(slot.error, path);
      if (slot.error.kind === "denied") { slot.loading = false; this.p.deny(); return; }
      // A page cursor the server no longer accepts (cursors are signed per server process, so a restart or a deploy ends them):
      // back to the first page with a short note, instead of an error. Only for a request that carried a cursor, so it can't loop.
      if (slot === this.records && slot.error.code === "VALIDATION_ERROR" && this.page.cursor && path.includes("cursor=")) {
        slot.loading = false; slot.error = null; slot.key = null;
        this.page = { cursor: null, stack: [] }; this.notice = "That page is no longer available, so the list starts again from the first page.";
        this.p.announce(this.notice); this.ensure(); return;
      }
    } finally { if (slot.seq === seq) slot.loading = false; if (ctrl && this.aborter === ctrl) this.aborter = null; }
    if (this.p.denied) return;
    this.p.redraw(); this.announce(slot);
    if (slot === this.schema && this.info) this.ensure();
  }
  // A failed page with an advanced filter or column sort: the message says what to change (the server's code only: its text and
  // details are never shown). The applied filter stays as it was, with Try again and Edit filters.
  static FILTER_MESSAGES = {
    VALIDATION_ERROR: "The server didn't accept this filter or sort: a field, operator or value may not be allowed (or no longer available). Change it in Filters, or clear the filters.",
    FABRIC_RANGE_TOO_LARGE: "Too many rows in this date window to filter. Narrow the dates, or add an exact condition such as Company equals or is one of.",
    FABRIC_TIMEOUT: "This filter took too long. Narrow the dates, or use exact conditions (equals, is one of, begins with) instead of contains or does not equal.",
    FABRIC_INDEX_REQUIRED: "This sort or filter needs an index the data team hasn't added yet. Use the default sort, or another filter.",
    RATE_LIMITED: "Too many requests in a short time. Wait a few seconds, then choose Try again.",
    FABRIC_BUSY: "Fabric Data is busy. Wait a moment, then choose Try again."
  };
  filterError(info, path) {
    if (!info || !/[?&](filter|orderBy)=/.test(String(path || ""))) return info;
    const message = FabricExplorer.FILTER_MESSAGES[info.code];
    return message ? { ...info, message, filter: true } : { ...info, filter: true };
  }
  // All records, no dates in the request: what a refusal means there, and what to choose instead (the server's code only).
  static ALL_CODES = new Set(["FABRIC_RANGE_TOO_LARGE", "FABRIC_TIMEOUT", "VALIDATION_ERROR"]);
  // error: the failed request's error. Its checked details (error.cause.details, StorageError.fabricDetails) tell a "needs a
  // range" refusal (details.all: the request is fine, but not across all records) from any other invalid filter or sort,
  // which keeps its own message. The server's text is never shown.
  allError(info, path, error = null) {
    const text = String(path || "");
    if (!this.all || !info || !FabricExplorer.ALL_CODES.has(info.code) || !/[?&]window=all(&|$)/.test(text)) return info;
    const raw = error?.cause?.details, details = raw && typeof raw === "object" ? raw : {};
    if (info.code === "VALIDATION_ERROR" && details.all !== true) return info;
    const N = FabricExplorer.num, count = (v) => (Number.isInteger(v) && v >= 0 ? v : null), rows = count(details.rows), max = count(details.max);
    const days = this.maxDays || FabricExplorer.LATEST_DAYS, dated = Boolean(this.info?.dateField) && this.datesApply(), choose = `${dated ? `a date range (up to ${days} days) or ` : ""}an exact company (Company equals)`;
    const size = rows !== null && max !== null && rows > max ? `more than ${N(max)} rows would have to be read` : "too many rows would have to be read";
    const message = info.code === "FABRIC_TIMEOUT" ? `This took too long across all records. Choose ${choose}, then try again.`
      : info.code === "VALIDATION_ERROR" ? `This search or filter needs a narrower range: it can't run across all records. Choose ${choose}, then try again.`
        : `This search or filter can't run across all records: ${size}. Choose ${choose}, then try again.`;
    return { ...info, message, all: true, kind: "range" };
  }
  // "Use the latest N days": the explicit dates it would set, ending at the latest source date that isn't after today.
  latestWindow() {
    if (!this.all || !this.info?.dateField || !this.datesApply()) return null;
    const days = this.maxDays || FabricExplorer.LATEST_DAYS, today = (typeof FabricDataPanel === "function" && typeof FabricDataPanel.today === "function" ? FabricDataPanel.today() : new Date().toISOString().slice(0, 10));
    const st = this.statusInfo, v = st && typeof st === "object" && Object.hasOwn(st, "latestDateNotAfterToday") ? st.latestDateNotAfterToday : st?.latestDate;
    const latest = typeof v === "string" && FabricExplorer.isDay(v.slice(0, 10)) ? v.slice(0, 10) : "", dateTo = latest && latest <= today ? latest : today;
    const dateFrom = new Date(Date.parse(`${dateTo}T00:00:00Z`) - (days - 1) * 86400000).toISOString().slice(0, 10);
    return { days, dateFrom, dateTo };
  }
  announce(slot) {
    if (slot.error) { this.p.announce(slot.error.message); return; }
    if (this.all && slot === this.records && slot.data) {
      const d = slot.data, n = d.items.length, N = FabricExplorer.num;
      if (d.partial) this.p.announce(`Loaded ${N(d.partial.loaded)} of ${N(d.partial.requested)} requested ${this.label} rows: incomplete. ${d.partial.message}`);
      else this.p.announce(n ? `${N(n)} ${this.label} rows on this page${d.pagination.hasMore ? ", more available" : d.pagination.complete ? ", end of the results" : ""}` : `No ${this.label} rows match`);
      return;
    }
    if (slot === this.records && slot.data) { const n = Array.isArray(slot.data.items) ? slot.data.items.length : 0; this.p.announce(n ? `${n} ${this.label} rows shown${slot.data.pagination?.hasMore ? ", more available" : ""}` : `No ${this.label} rows match`); }
  }
  refresh() {
    const again = (slot) => { if (slot.key) this.load(slot, slot.key, { keep: true }); };
    again(this.schema);
    if (this.recordId) again(this.record);
    else if (this.all) {
      // All records: the page is assembled again and its total counted again (also a total that wasn't available). A setting
      // that couldn't be read, or a save whose outcome wasn't confirmed, is asked again first: the rows then load with what
      // the server holds (ensure() goes on when it answers; reload makes it load the same page again, total included).
      const s = this.prefs();
      if ((s.state === "failed" || (s.state === "ready" && s.unconfirmed)) && !s.saving) {
        this.askPrefs(s);
        for (const x of Object.values(this.p.explorers || {})) if (x && x.all && (x.rows.error || x.rows.note)) x.rows = FabricExplorer.freshRows();
      }
      this.dropCount();
      this.reload = true;
      if (this.records.error) this.records.key = null; // a failed page is asked for again too
      this.redrawAfter();
      if (this.reload && this.prefs().state !== "loading") this.reload = false; // nothing to load again right now (e.g. a date problem)
    } else again(this.records);
  }
  retry() { for (const slot of [this.schema, this.records, this.record]) if (slot.error) slot.key = null; this.ensure(); }

  // ---- Filters
  // The dates as shown: the ones chosen, or else the window the server used (it is authoritative).
  shownWindow() {
    if (!this.datesApply()) return { dateFrom: "", dateTo: "" };
    if (this.query.dateFrom && this.query.dateTo) return { dateFrom: this.query.dateFrom, dateTo: this.query.dateTo };
    if (this.all) return { dateFrom: "", dateTo: "" }; // all records: there is no window unless the person chose one
    // While a page loads (its data is cleared), the last default window stands in for the one the answer will bring.
    const s = this.records, w = s.data ? s.data.window : s.loading ? this.defaultWindow : null, day = (v) => (typeof v === "string" && FabricExplorer.isDay(v.slice(0, 10)) ? v.slice(0, 10) : "");
    return { dateFrom: day(w?.dateFrom), dateTo: day(w?.dateTo) };
  }
  rangeProblem() {
    const { dateFrom: from, dateTo: to } = this.query;
    if ((!from && !to) || !this.datesApply()) return "";
    if (!FabricExplorer.isDay(from) || !FabricExplorer.isDay(to)) return "Enter both dates as real days.";
    if (from > to) return "The start date must be on or before the end date.";
    return "";
  }
  get maxDays() {
    // /status datasets.{ds}.window.maxDays is this dataset's own limit; null there means none (small-mode inventory).
    const w = this.statusInfo?.window;
    if (w && typeof w === "object" && Object.hasOwn(w, "maxDays") && w.maxDays === null) return null;
    const d = Number((w && typeof w === "object" ? w.maxDays : undefined) ?? this.statusInfo?.maxDays ?? this.statusInfo?.limits?.maxDays ?? this.p.status?.limits?.maxDays);
    return Number.isInteger(d) && d > 0 && d <= 3660 ? d : null;
  }
  setQuery(changes) {
    const next = { ...this.query, ...changes, filters: { ...this.query.filters, ...(changes.filters || {}) } };
    for (const [k, v] of Object.entries(next.filters)) if (v === "" || v === null || v === undefined) delete next.filters[k];
    if (FabricExplorer.formatQuery(next) === FabricExplorer.formatQuery(this.query)) return;
    this.query = next; this.page = { cursor: null, stack: [] }; this.notice = "";
    if (this.rows) this.rows.note = "";
    this.after();
  }
  after() { this.redrawAfter(); this.p.syncUrl(); this.emitState(); }
  // After a change that may start a request: one full redraw at most before the answer. A load drawn in full already shows
  // the new state; one marked busy in place needs only the toolbar, filter bar and navigation brought up to date.
  redrawAfter() {
    this.startMode = "";
    this.ensure();
    if (this.startMode === "full") return;
    if (this.startMode !== "inplace" || !this.redrawChrome()) this.p.redraw();
  }
  setDate(edge, value) {
    const shown = this.shownWindow(), v = String(value || "");
    let from = edge === "from" ? v : this.query.dateFrom || shown.dateFrom, to = edge === "to" ? v : this.query.dateTo || shown.dateTo;
    if (!v) { from = ""; to = ""; } // a cleared date: back to the server's window
    // All records: no window supplies the other end, so one date alone is not a range. It is not dropped silently either: it is
    // kept, nothing is asked, and the page says what is missing (rangeProblem) until the other date is given or it is cleared.
    const lone = (a, b) => Boolean(a) !== Boolean(b), q = this.query;
    if (this.all && (from !== q.dateFrom || to !== q.dateTo) && (lone(from, to) || lone(q.dateFrom, q.dateTo))) {
      this.query = { ...q, dateFrom: from, dateTo: to }; this.page = { cursor: null, stack: [] }; this.notice = "";
      this.after(); return;
    }
    this.setQuery({ dateFrom: from, dateTo: to });
  }
  clearFilters() {
    clearTimeout(this.searchTimer); this.draft = null;
    if (this.fb.open) { this.builder()?.destroyPicker?.(this); this.fb.open = false; this.fb.draft = null; }
    // Filters and search only: the sort (named sort + direction, or column sorts), the page size and the columns stay. A named
    // sort listed one company at a time (requiresCompany) can't outlive the company filter it needs: it goes back to the default.
    const { limit, sort, dir, orderBy } = this.query;
    const keepSort = !(sort && (this.info?.sorts || []).find((s) => s.name === sort)?.requiresCompany);
    this.query = { ...FabricExplorer.emptyQuery(), limit, orderBy: [...(orderBy || [])], ...(keepSort ? { sort, dir } : {}) };
    this.page = { cursor: null, stack: [] }; this.after();
  }
  commitSearch() {
    clearTimeout(this.searchTimer);
    if (this.draft === null || this.draft === undefined) return;
    const q = FabricExplorer.clean(this.draft, 100); this.draft = null;
    this.setQuery({ q });
  }
  // The column a sort is led by: the schema's field, else its first key that isn't the company or _id.
  leadOf(s) { if (!s) return ""; if (s.lead) return s.lead; const skip = new Set([this.info?.companyField, "_id"]); return s.fields.filter((k) => !skip.has(k))[0] || s.fields[0] || ""; }
  sortFor(column) { return (this.info?.sorts || []).find((s) => this.leadOf(s) === column) || null; }
  // How a column takes part in the sort in use: primary (its arrow, aria-sort) or a later key of a compound sort ("then" n).
  sortRole(column) {
    // A column sort (orderBy, Phase 7): its first key is primary, the next ones "then 2nd/3rd", each with its own direction.
    const ob = this.query.orderBy;
    if (ob.length) { const i = ob.findIndex(([f]) => f === column); return i < 0 ? { primary: false, then: 0 } : { primary: i === 0, then: i === 0 ? 0 : i + 1, dir: ob[i][1] }; }
    const s = this.activeSort(), lead = this.leadOf(s);
    if (!s) return { primary: false, then: 0 };
    if (lead === column) return { primary: true, then: 0 };
    const later = s.fields.filter((k) => k !== lead && k !== "_id"), i = later.indexOf(column);
    return { primary: false, then: i >= 0 ? i + 2 : 0 };
  }
  // The order in words: "2nd", "3rd"… (header badges) and "second", "third"… (screen readers and tooltips).
  static ordinal(n) { return n === 2 ? "2nd" : n === 3 ? "3rd" : `${n}th`; }
  static ordinalWord(n) { return ["", "first", "second", "third", "fourth", "fifth", "sixth"][n] || `key ${n}`; }
  // The Sort control's tooltip: the whole order of the sort in use, and what the header marks mean.
  sortLegend() {
    const ob = this.query.orderBy;
    if (ob.length) return `Sorted by ${ob.map(([f, d], i) => `${i ? "then " : ""}${this.fieldLabel(f)} (${d === "asc" ? "ascending" : "descending"})`).join(", ")}, chosen from the column menus. Choose a sort here to go back to a standard order.`;
    const s = this.activeSort(), lead = this.leadOf(s);
    if (!s) return "";
    const dir = this.query.dir === "asc" ? "ascending" : "descending";
    const later = s.fields.filter((k) => k !== lead && k !== "_id");
    const parts = [`${lead ? this.fieldLabel(lead) : this.sortLabel(s)} (${dir}, ▲/▼ in its header)`, ...later.map((k, i) => `then ${this.fieldLabel(k)} (${FabricExplorer.ordinal(i + 2)})`)];
    return `Sorted by ${parts.join(", ")}. A "2nd"/"3rd" badge in a column header marks a later sort key. Click a column header to sort by it.`;
  }
  sortBy(name) {
    const sorts = this.info?.sorts || [];
    if (!sorts.some((s) => s.name === name)) return;
    const current = this.query.orderBy.length ? "" : this.query.sort || sorts[0]?.name, dir = this.query.dir || "desc";
    this.setQuery({ sort: name, dir: current === name ? (dir === "asc" ? "desc" : "asc") : "desc", orderBy: [] });
  }
  movePage(dir) {
    this.notice = "";
    const d = this.records.data;
    // All records: where each page starts is counted from the rows actually shown (page.start, with page.starts for the way
    // back), so "Rows a–b" is true even if a page came back shorter than its size.
    if (dir === "next") { const next = d?.pagination?.nextCursor; if (!d?.pagination?.hasMore || typeof next !== "string" || !next) return; this.page.stack.push(this.page.cursor); this.page.cursor = next; if (this.all) { (this.page.starts ||= []).push(this.page.start || 0); this.page.start = (this.page.start || 0) + (Array.isArray(d.items) ? d.items.length : 0); } }
    else { if (!this.page.stack.length) return; this.page.cursor = this.page.stack.pop(); if (this.all) this.page.start = (this.page.starts || []).pop() || 0; }
    this.ensure();
    if (typeof document !== "undefined") document.querySelector(`${this.rootSelector} [data-focus-key='results']`)?.scrollIntoView?.({ block: "nearest" });
  }

  // ---- Formatting
  isNumeric(type) { return FabricExplorer.NUMERIC.has(String(type || "").toLowerCase()); }
  cell(value, type) {
    if (value === null || value === undefined || value === "") return `<span class="muted">—</span>`;
    if (typeof value === "boolean") return value ? "Yes" : "No";
    if (String(type).toLowerCase() === "date" && typeof value === "string") {
      const d = new Date(value);
      if (Number.isNaN(d.getTime())) return this.esc(value);
      const midnight = d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0;
      let text;
      try { text = new Intl.DateTimeFormat(undefined, midnight ? { dateStyle: "medium", timeZone: "UTC" } : { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }).format(d); } catch { text = d.toISOString(); }
      return `<time datetime="${this.attr(value)}" title="${this.attr(value)}">${this.esc(text)}</time>`;
    }
    if (typeof value === "number") return this.esc(value.toLocaleString(undefined, { maximumFractionDigits: 6 }));
    if (typeof value === "object") { let t = ""; try { t = JSON.stringify(value); } catch { t = ""; } return this.esc(t); }
    return this.esc(String(value));
  }
  plain(value) { if (value === null || value === undefined) return ""; if (typeof value === "boolean") return value ? "Yes" : "No"; if (typeof value === "object") { try { return JSON.stringify(value); } catch { return ""; } } return String(value); }

  // Friendly labels and formatting come from FabricFieldMeta when it is loaded; without it, the field name and cell() as before.
  // Requests always use the original field names.
  fieldLabel(name) {
    if (this.opts?.schemaLabels && this.info) {
      const raw = Array.isArray(this.schema?.data?.fields) ? this.schema.data.fields.find((f) => f && f.name === name) : null, t = raw?.label;
      if (typeof t === "string" && t.trim() && t.length <= 80) return t.trim();
    }
    const m = FabricExplorer.global("FabricFieldMeta");
    if (m && typeof m.label === "function") { try { const t = m.label(this.ds, name); if (typeof t === "string" && t.trim()) return t.trim(); } catch { /* fall back */ } }
    return String(name);
  }
  filterLabel(f) {
    if (f.label) return f.label;
    if (f.type === "present") return FabricExplorer.presentWords(f).label;
    const m = FabricExplorer.global("FabricFieldMeta");
    if (m && typeof m.label === "function") { try { const t = m.label(this.ds, f.field); if (typeof t === "string" && t.trim()) return t.trim(); } catch { /* fall back */ } }
    return FabricExplorer.humanize(f.name);
  }
  sortLabel(s) { return s.label || (this.leadOf(s) ? this.fieldLabel(this.leadOf(s)) : "") || FabricExplorer.humanize(s.name); }
  // One grid cell: its inner HTML, a class for the cell itself (no wrapper element) and a tooltip only for a value long enough
  // to be cut off (cells are one line, at most 360px wide): 200 rows × 85 columns stay a light page.
  static TITLE_MIN = 40;
  gridCell(value, type, name) {
    // People directory (review 55 R-2): "still has JARC access" null means it can't be confirmed, never "No": an explicit marker.
    if (value === null && name === "jarcDisabledWithAccess") return { html: "Unknown", cls: "fx-unknown", title: "Can't be confirmed from what you can see" };
    const m = FabricExplorer.global("FabricFieldMeta");
    if (value === null || value === undefined || value === "") {
      // A blank that means something (sales orders: no item number = a non-item line) is labelled, never left as a bare dash.
      let blank = null;
      if (m && typeof m.blankText === "function") { try { blank = m.blankText(this.ds, name); } catch { blank = null; } }
      if (blank && typeof blank.text === "string" && blank.text) return { html: this.esc(blank.text), cls: "fx-null fx-blank-label", title: typeof blank.title === "string" ? blank.title : "" };
      return { html: FabricExplorer.NULL_MARK, cls: "", title: "" };
    }
    const long = (t) => (typeof t === "string" && t.length > FabricExplorer.TITLE_MIN ? t : "");
    if (m && typeof m.format === "function") {
      try {
        const r = m.format(value, type, name);
        if (r && typeof r.text === "string") return { html: this.esc(r.text), cls: typeof r.cls === "string" ? r.cls : "", title: long(r.text) ? (typeof r.title === "string" && r.title ? r.title : r.text) : "" };
      } catch { /* fall back */ }
    }
    return { html: this.cell(value, type), cls: "", title: typeof value === "string" && String(type).toLowerCase() !== "date" ? long(value) : "" };
  }

  // ---- The page
  html() {
    const blocked = this.blocked();
    if (blocked) return this.bannersHtml() + this.p.errorHtml(blocked, "fabric-refresh");
    if (this.schema.error) return this.p.errorHtml(this.schema.error, "fabric-x-retry", "", `data-ds="${this.ds}"`);
    if (!this.info) return `<div class="fabric-explorer fx-explorer">${this.p.skeleton(6, 6)}</div>`;
    if (this.recordId && this.recordRenderer) {
      // Another module's record page (options.recordRenderer): the raw record response, the normalized schema; it draws its own
      // loading, not-found and error states from this.record.
      let inner = "";
      try { inner = this.recordRenderer.html(this, this.record.data, this.info); } catch { inner = ""; }
      return `<div class="fabric-explorer fx-explorer fx-explorer--record" data-ds="${this.ds}">${typeof inner === "string" ? inner : ""}</div>`;
    }
    if (this.recordId) {
      // The record page is FabricRecordView's (it reads this.record, this.info, this.items…); the old detail is the fallback.
      const view = FabricExplorer.global("FabricRecordView");
      let inner = "";
      if (view && typeof view.html === "function") { try { inner = view.html(this); } catch { inner = ""; } }
      return `<div class="fabric-explorer fx-explorer fx-explorer--record" data-ds="${this.ds}">${this.bannersHtml()}${typeof inner === "string" && inner ? inner : this.recordHtml()}</div>`;
    }
    return `<div class="fabric-explorer fx-explorer" data-ds="${this.ds}">${this.bannersHtml()}${this.listHtml()}</div>`;
  }
  bannersHtml() {
    // The panel's app bar already shows the index advice once (FabricDataPanel.statusHtml): no second banner here.
    if (typeof this.p.statusHtml === "function") return "";
    const d = this.statusInfo;
    if (!d) return "";
    const missing = Array.isArray(d.missingIndexes) ? d.missingIndexes : [];
    const mode = String(d.mode || "").toLowerCase();
    if (!missing.length) return "";
    const list = `<details class="fx-status__more"><summary class="fx-status__toggle">Indexes recommended</summary><ul class="fx-status__details">${missing.map((m) => `<li><code>${this.esc(typeof m === "string" ? m : m?.name || "")}</code></li>`).join("")}</ul></details>`;
    const text = mode.startsWith("small") ? "This dataset is small enough to browse without indexes. Searches and sorting may be slower until the data team adds them." : "Some searches or sorts are waiting for the data team to add indexes.";
    return `<div class="fx-status fx-status--info fabric-banner is-index" role="status"><span class="fx-status__msg">${text}</span>${list}</div>`;
  }
  isCompany(f) { return f.name === "company" || Boolean(this.info?.companyField && f.field === this.info.companyField); }
  // ---- Toolbar, the active-filter chips (under the toolbar) and the builder popover: nothing here fetches.
  // Chips: search, the date window (required in Sales: shown, never removable), each legacy parameter and each applied condition.
  // Conditions in a nested group are chips of that group (joined by its AND/OR), each with its own ×.
  activeFilters() {
    const q = this.query, info = this.info, out = [], M = FabricExplorer.model();
    if (!info) return out;
    if (q.q) out.push({ key: "q", label: "Search", text: q.q });
    if (this.datesApply()) {
      if (q.dateFrom && q.dateTo) out.push({ key: "dates", label: "Dates", text: `${q.dateFrom} – ${q.dateTo}`, locked: this.windowRequired() && this.isAdvanced() });
      else if (this.windowRequired() && this.isAdvanced()) { const w = this.shownWindow(); if (w.dateFrom && w.dateTo) out.push({ key: "dates", label: "Dates", text: `${w.dateFrom} – ${w.dateTo} (default)`, locked: true }); }
    }
    for (const f of info.filters) { const v = q.filters[f.name]; if (v !== undefined && v !== null && v !== "") out.push({ key: `f:${f.name}`, label: this.filterLabel(f), text: this.optionText(f, String(v)), condition: true }); }
    if (M && this.isAdvanced() && q.filter) {
      const label = (n) => this.fieldLabel(n);
      for (const { path, condition, depth } of M.conditions(q.filter)) {
        const full = M.describe(condition, label), name = label(condition.field);
        out.push({ key: `c:${path}`, label: name, text: full.startsWith(name) ? full.slice(name.length).replace(/^:?\s*/, "") : full, condition: true, group: depth > 1 ? path.split(".")[0] : "" });
      }
    }
    return out;
  }
  conditionCount() { return this.activeFilters().filter((c) => c.condition).length; }
  optionText(f, v) {
    if (f.type === "present") { const w = FabricExplorer.presentWords(f); return v === "true" ? w.yes : v === "false" ? w.no : v; }
    if (f.type === "bool" || f.type === "boolean") return v === "true" ? "Yes" : v === "false" ? "No" : v;
    const company = this.isCompany(f), options = f.options || (company && Array.isArray(this.statusInfo?.companies) ? this.statusInfo.companies : []);
    const hit = options.find((o) => o !== null && typeof o === "object" && typeof o.label === "string" && (o.value === null ? "~" : String(o.value)) === v);
    if (hit) return hit.label;
    return company && v === "~" ? "No company" : v;
  }
  removeFilter(key) {
    if (key === "q") { clearTimeout(this.searchTimer); this.draft = null; this.setQuery({ q: "" }); return true; }
    if (key === "dates") { if (this.windowRequired() && this.isAdvanced()) return false; this.setQuery({ dateFrom: "", dateTo: "" }); return true; }
    if (typeof key === "string" && key.startsWith("c:")) { const M = FabricExplorer.model(), path = key.slice(2); if (!M || !this.query.filter || !M.parsePath(path)?.length) return false; return this.removeCondition(path); }
    const name = typeof key === "string" && key.startsWith("f:") ? key.slice(2) : "";
    if (!this.info?.filters.some((f) => f.name === name)) return false;
    this.setQuery({ filters: { [name]: "" } }); return true;
  }
  toolbarHtml() {
    const ds = this.ds, q = this.query, info = this.info, n = this.conditionCount(), B = this.builder(), open = Boolean(this.fb.open && B && FabricExplorer.model());
    // A short placeholder (never cut off); the searchable fields are in the tooltip and the input's description.
    const searchable = info.fields.filter((f) => f.searchable).map((f) => this.fieldLabel(f.name));
    const searchHelp = searchable.length ? `Searches ${searchable.join(", ")}` : "";
    const value = this.draft ?? q.q;
    const search = `<form class="fx-search" role="search" aria-label="Search ${this.attr(this.label)}" data-action="fabric-x-form" data-ds="${ds}"><span class="fx-search__icon" aria-hidden="true">${icon("search")}</span><input id="fabric-${ds}-q" class="fx-search__input" type="search" data-action="fabric-x-search" data-ds="${ds}" value="${this.attr(value)}" maxlength="100" placeholder="Search…" aria-label="Search"${searchHelp ? ` title="${this.attr(searchHelp)}" aria-describedby="fabric-${ds}-q-help"` : ""} autocomplete="off">${searchHelp ? `<span class="sr-only" id="fabric-${ds}-q-help">${this.esc(searchHelp)}</span>` : ""}${value ? `<button type="button" class="fx-btn fx-btn--icon fx-search__clear" data-action="fabric-x-search-clear" data-ds="${ds}" data-focus-key="search-clear" aria-label="Clear search">${icon("close")}</button>` : ""}</form>`;
    const badge = n ? `<span class="fx-badge"><span class="sr-only">, </span>${n}<span class="sr-only"> active</span></span>` : "";
    const ob = q.orderBy, custom = ob.length ? `<option value="" selected>${this.esc(`Columns: ${ob.map(([f]) => this.fieldLabel(f)).join(", ")}`)}</option>` : "";
    const active = ob.length ? null : this.activeSort(), dir = (ob.length ? ob[0][1] : q.dir) === "asc" ? "asc" : "desc", legend = this.attr(this.sortLegend());
    const sort = info.sorts.length > 1 || (ob.length && info.sorts.length) ? `<label class="fx-toolbar__field" title="${legend}">Sort<select id="fabric-${ds}-sort" data-action="fabric-x-sort-select" data-ds="${ds}">${custom}${info.sorts.map((s) => `<option value="${this.attr(s.name)}" ${active?.name === s.name ? "selected" : ""}>${this.esc(this.sortLabel(s))}</option>`).join("")}</select></label>` : active ? `<span class="fx-toolbar__text" title="${legend}">Sort <strong>${this.esc(this.sortLabel(active))}</strong></span>` : "";
    const order = info.sorts.length ? `<button type="button" class="fx-btn fx-btn--icon fx-explorer__dir" data-action="fabric-x-dir-toggle" data-ds="${ds}" data-focus-key="dir" aria-label="${dir === "asc" ? "Ascending. Switch to descending" : "Descending. Switch to ascending"}"><span aria-hidden="true">${dir === "asc" ? "▲" : "▼"}</span></button>` : "";
    // One choice per "present" filter of the schema (sales orders: all lines / item lines only / non-item lines only).
    const present = info.filters.filter((f) => f.type === "present").map((f) => {
      const w = FabricExplorer.presentWords(f), v = q.filters[f.name] === "true" || q.filters[f.name] === "false" ? q.filters[f.name] : "";
      return `<label class="fx-toolbar__field">${this.esc(w.label)}<select id="fabric-${ds}-present-${this.attr(f.name)}" data-action="fabric-x-present" data-ds="${ds}" data-name="${this.attr(f.name)}"><option value="" ${v === "" ? "selected" : ""}>${this.esc(w.all)}</option><option value="true" ${v === "true" ? "selected" : ""}>${this.esc(w.yes)}</option><option value="false" ${v === "false" ? "selected" : ""}>${this.esc(w.no)}</option></select></label>`;
    }).join("");
    return `<div class="fx-toolbar fx-explorer__toolbar" role="group" aria-label="${this.attr(this.label)} list tools">
      <button type="button" class="fx-btn" data-action="fabric-refresh" data-focus-key="x-refresh" aria-description="Load this page again">${icon("refresh")}<span>Refresh</span></button><span class="fx-sep" aria-hidden="true"></span>
      ${search}
      <span class="fx-fbpop"><button type="button" class="fx-btn" data-action="fabric-x-filters" data-ds="${ds}" data-focus-key="filters" aria-haspopup="dialog" aria-expanded="${open}" aria-controls="fabric-${ds}-fb"${n ? ` title="${n} condition${n === 1 ? "" : "s"} applied"` : ""}>${icon("filter")}<span>Filters</span>${badge}</button>${open ? B.html(this) : ""}</span>
      ${this.savedHtml("toolbarHtml")}
      <span class="fx-colpop"><button type="button" class="fx-btn" data-action="fabric-x-columns" data-ds="${ds}" data-focus-key="cols" aria-expanded="${this.chooser}" aria-controls="fabric-${ds}-chooser">${icon("columns")}<span>Columns</span> <small class="fx-btn__count">(${this.columns.length})</small></button>${this.chooser ? this.chooserHtml() : ""}</span>
      ${present}<span class="fx-sep" aria-hidden="true"></span><span class="fx-toolbar__sort">${sort}${order}</span>
      <span class="fx-toolbar__spacer"></span>
      ${this.all ? this.rowsHtml() : `<label class="fx-toolbar__field fx-toolbar__secondary">Rows per page<select id="fabric-${ds}-limit" data-action="fabric-x-limit" data-ds="${ds}">${FabricExplorer.PAGE_SIZES.map((v) => `<option value="${v}" ${q.limit === v ? "selected" : ""}>${v}</option>`).join("")}</select></label>`}</div>`;
  }
  // All records: "Rows per page" is a field to type in (any whole number up to the server's maximum; Enter or leaving the field
  // applies, Escape puts the current number back), with "Reset to 200" while the person's number differs from the default.
  // Its message line (what was refused and why, or what was saved) spans the toolbar's width under the controls.
  rowsHtml() {
    const ds = this.ds, s = this.prefs(), r = this.rows, N = FabricExplorer.num, now = this.pageSize, waiting = s.state === "new" || s.state === "loading";
    const value = r.draft ?? String(now), id = `fabric-${ds}-limit`;
    // The maximum is the server's (maxRowsPerPage): its current limit, said as that.
    const range = s.max ? `a whole number from 1 to ${N(s.max)} (the limit for now)` : "a whole number, 1 or more";
    const help = `Type ${range}, then press Enter or leave the field. It is saved as your own default for every Fabric dataset. Escape keeps ${N(now)}.`;
    const problem = !r.error && !r.note && s.state === "failed" ? `${s.problem}, so ${N(now)} rows per page (the default) is used for now. Choose Refresh to try again.` : "";
    // The message is the field's description; it is read out once through the panel's live region (announce), so it carries no
    // live role of its own (a role here would be read a second time, and again at every redraw of the toolbar).
    const msg = r.error ? `<span class="fx-rows__msg is-error" id="${id}-msg">${this.esc(r.error)}</span>` : r.note || problem ? `<span class="fx-rows__msg" id="${id}-msg">${this.esc(r.note || problem)}</span>` : "";
    const reset = s.state === "ready" && s.value !== null && s.value !== s.def ? `<button type="button" class="fx-btn fx-rows__reset" data-action="fabric-x-rows-reset" data-ds="${ds}" data-focus-key="rows-reset" title="Use the default of ${this.attr(N(s.def))} rows per page again"${s.saving ? " disabled" : ""}>Reset to ${this.esc(N(s.def))}</button>` : "";
    // No maxlength: a longer paste must reach the check whole (cut short, it would be judged as another number). aria-invalid
    // only for an ENTRY that was refused here (rows.invalid, set by applyRows alone), never for a valid entry the server
    // couldn't save or confirm: that is a message about the server, and the entry in the field is not wrong.
    return `<span class="fx-toolbar__field fx-toolbar__secondary fx-rows"><label for="${id}">Rows per page</label><input id="${id}" class="fx-rows__input" type="text" inputmode="numeric" autocomplete="off" spellcheck="false" data-action="fabric-x-rows" data-ds="${ds}" data-focus-key="rows" value="${this.attr(value)}" title="${this.attr(help)}" aria-describedby="${id}-help${msg ? ` ${id}-msg` : ""}"${r.error && r.invalid === true && r.draft !== null ? ' aria-invalid="true"' : ""}${waiting ? " disabled" : ""}${s.saving ? ' readonly aria-busy="true"' : ""}><span class="sr-only" id="${id}-help">${this.esc(help)}</span>${reset}</span>${msg}`;
  }
  chipHtml(c) {
    const remove = c.locked ? `<span class="sr-only">, required</span>` : `<button type="button" class="fx-chip__remove" data-action="fabric-x-chip" data-ds="${this.ds}" data-key="${this.attr(c.key)}" aria-label="Remove filter ${this.attr(c.label)}${c.key.startsWith("c:") ? `: ${this.attr(c.text)}` : ""}"><span aria-hidden="true">×</span></button>`;
    return `<span class="fx-chip fx-chip--filter${c.locked ? " is-locked" : ""}"><span class="fx-chip__text" title="${this.attr(`${c.label}: ${c.text}${c.locked ? " (required: change it in Filters)" : ""}`)}"><span class="fx-chip__label">${this.esc(c.label)}:</span> ${this.esc(c.text)}</span>${remove}</span>`;
  }
  // The info bar under the toolbar: one chip per active filter; a nested group's chips sit in one bracket with its AND/OR.
  filterbarHtml() {
    const chips = this.activeFilters(), M = FabricExplorer.model(), m = this.query.filter;
    const parts = []; let i = 0;
    while (i < chips.length) {
      const c = chips[i];
      if (!c.group) { parts.push(this.chipHtml(c)); i += 1; continue; }
      const g = chips.filter((x) => x.group === c.group), join = M && m ? M.at(m, c.group)?.op : "and";
      parts.push(`<span class="fx-chipgroup" role="group" aria-label="${join === "or" ? "Any of" : "All of"}"><span class="fx-chipgroup__join" aria-hidden="true">${join === "or" ? "any of" : "all of"}</span>${g.map((x) => this.chipHtml(x)).join(`<span class="fx-chipgroup__op">${join === "or" ? "or" : "and"}</span>`)}</span>`);
      i += g.length;
    }
    const rootOr = this.isAdvanced() && m?.op === "or" && m.items.length > 1 ? `<span class="fx-chipgroup__join">Rows matching any condition:</span>` : "";
    const info = chips.length ? `<div class="fx-filterbar__info" role="group" aria-label="Active filters">${rootOr}${parts.join("")}</div>` : "";
    // Clear filters: at the far right of this row, only while it has an applied filter to clear (never disabled, no space kept).
    const clear = this.hasClearableFilters(chips) ? `<button type="button" class="fx-btn fx-filterbar__clear" data-action="fabric-x-clear" data-ds="${this.ds}" data-focus-key="clear-top">${icon("close")}<span>Clear filters</span></button>` : "";
    return `<div class="fx-filterbar${chips.length ? "" : " is-empty"}" id="fabric-${this.ds}-filters">${info}${clear}</div>`;
  }
  // An applied filter that Clear filters (clearFilters) removes: search, a chosen date range, a legacy filter or a condition. The
  // required default Sales window is never one (it isn't in the query), nor is a sort alone, nor the builder's unapplied draft.
  hasClearableFilters(chips = this.activeFilters()) {
    const q = this.query;
    return chips.some((c) => c.condition || c.key === "q" || (c.key === "dates" && Boolean(q.dateFrom && q.dateTo)));
  }
  windowText() {
    const w = this.records.data?.window;
    if (!this.records.data || !this.hasDateWindow) return "";
    const day = (v) => { const d = typeof v === "string" ? new Date(`${v.slice(0, 10)}T00:00:00Z`) : null; if (!d || Number.isNaN(d.getTime())) return ""; try { return new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" }).format(d); } catch { return v.slice(0, 10); } };
    const from = day(w?.dateFrom), to = day(w?.dateTo);
    if (this.all) {
      // All records: dates are shown only when they limit the rows. Chosen by the person: as before. Not chosen, yet the
      // answer names a window (a server that didn't serve all records): said as it is, never as "All records".
      const chosen = Boolean(this.query.dateFrom && this.query.dateTo && this.datesApply());
      if (from && to) return chosen ? `Showing ${this.esc(from)} – ${this.esc(to)} (UTC)` : `Showing only ${this.esc(from)} – ${this.esc(to)} (UTC): the server limited this view, so this is not all records`;
      return this.hasClearableFilters() ? "Showing all dates" : "All records";
    }
    if (from && to) return `Showing ${this.esc(from)} – ${this.esc(to)} (UTC)`;
    return "Showing all dates";
  }
  // All records: "Latest source date: 10 Mar 2026 (UTC)" for a dataset without its own wording (freshnessText): information
  // about the source, never a filter. The date is /status latestDate as the server reports it.
  latestText() {
    if (!this.all || this.freshnessText() || Object.hasOwn(FabricExplorer.LATEST_DATE_LABELS, this.ds)) return "";
    const v = this.statusInfo?.latestDate;
    if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(v)) return "";
    const d = new Date(`${v.slice(0, 10)}T00:00:00Z`);
    if (Number.isNaN(d.getTime())) return "";
    let day = v.slice(0, 10);
    try { day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" }).format(d); } catch { /* keep the ISO day */ }
    return `Latest source date: ${day} (UTC)`;
  }
  // "Latest order date in the source: 1 Jan 2030 (UTC)": how recent the source itself is, from /status (the newest date it
  // holds, which can be well before today). When the server also reports latestDateNotAfterToday (a dataset that can hold
  // future-dated rows) that date is the one stated, so a single future-dated row never moves the line into the future; null
  // there means no line. "" for a dataset without a label, or while the server hasn't reported a date.
  freshnessText() {
    const label = Object.hasOwn(FabricExplorer.LATEST_DATE_LABELS, this.ds) ? FabricExplorer.LATEST_DATE_LABELS[this.ds] : "";
    const info = this.statusInfo;
    const v = info && typeof info === "object" && Object.hasOwn(info, "latestDateNotAfterToday") ? info.latestDateNotAfterToday : info?.latestDate;
    if (!label || typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(v)) return "";
    const d = new Date(`${v.slice(0, 10)}T00:00:00Z`);
    if (Number.isNaN(d.getTime())) return "";
    let day = v.slice(0, 10);
    try { day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" }).format(d); } catch { /* keep the ISO day */ }
    return `${label}: ${day} (UTC)`;
  }
  freshnessHtml() { const t = this.freshnessText(), c = this.rowCountsText(); return `${t ? `<span class="fabric-freshness" data-latest-date>${this.esc(t)}</span>` : ""}${c ? `<span class="fabric-freshness fabric-rowcounts" data-row-counts>${this.esc(c)}</span>` : ""}`; }
  // "Source rows: about 1,000 · shown here: 40 · without any value (left out): about 960": only for a dataset whose /status
  // reports rowCounts (issuance: the source holds rows that carry nothing, which are never shown). The three numbers are the
  // server's, stated separately; the source total is collection metadata (an estimate), so it and the difference say "about".
  // A number the server couldn't read is left out; "" when there is nothing to state.
  rowCountsText() {
    const c = this.statusInfo?.rowCounts;
    if (!c || typeof c !== "object") return "";
    const n = (v) => (Number.isInteger(v) && v >= 0 ? v.toLocaleString() : null), about = c.rawIsEstimate === false ? "" : "about ";
    const raw = n(c.raw), included = n(c.included), excluded = n(c.excluded);
    return [raw !== null ? `Source rows: ${about}${raw}` : "", included !== null ? `shown here: ${included}` : "", excluded !== null ? `without any value (left out): ${about}${excluded}` : ""].filter(Boolean).join(" · ");
  }
  colCountText() { return `${this.columns.length} of ${this.info.fields.length} columns shown.`; }
  chooserHtml() {
    const ds = this.ds, term = this.columnFilter.trim().toLowerCase();
    const keyOf = (f) => { const label = this.fieldLabel(f.name); return (label === f.name ? f.name : `${f.name} ${label}`).toLowerCase(); };
    const rowOf = (f) => {
      const on = this.columns.includes(f.name), label = this.fieldLabel(f.name), key = keyOf(f), hide = term && !key.includes(term);
      return `<label class="fabric-check" data-col="${this.attr(key)}" ${hide ? "hidden" : ""}><input type="checkbox" data-action="fabric-x-col" data-ds="${ds}" data-name="${this.attr(f.name)}" data-focus-key="col-${this.attr(f.name)}" ${on ? "checked" : ""}> ${label === f.name ? "" : `<span>${this.esc(label)}</span> `}<code>${this.esc(f.name)}</code> <small class="muted">${this.esc(f.type)}</small></label>`;
    };
    const sections = this.fieldSections(this.info.fields);
    const rows = sections ? sections.map((s, i) => {
      const inner = s.fields.map(rowOf).join(""), id = `fabric-${ds}-colgroup-${i}`, empty = Boolean(term) && s.fields.every((f) => !keyOf(f).includes(term));
      return `<div class="fabric-chooser-group" role="group" aria-labelledby="${id}" data-col-group${empty ? " hidden" : ""}><p class="fabric-chooser-group__title" id="${id}">${this.esc(s.label)}</p>${inner}</div>`;
    }).join("") : this.info.fields.map(rowOf).join("");
    return `<div class="fx-explorer__chooser fabric-chooser" id="fabric-${ds}-chooser" role="group" aria-label="Columns"><div class="fabric-chooser-head fx-chooser__head"><span class="fx-search fx-chooser__search"><span class="fx-search__icon" aria-hidden="true">${icon("search")}</span><input id="fabric-${ds}-col-filter" class="fx-search__input" type="search" data-action="fabric-x-col-filter" data-ds="${ds}" value="${this.attr(this.columnFilter)}" maxlength="64" autocomplete="off" placeholder="Find a column" aria-label="Find a column"></span><button type="button" class="fx-btn" data-action="fabric-x-columns-reset" data-ds="${ds}" data-focus-key="cols-reset">Default columns</button><button type="button" class="fx-btn" data-action="fabric-x-columns" data-ds="${ds}" data-focus-key="cols-done">Done</button></div><p class="fabric-help"><span id="fabric-${ds}-col-count">${this.colCountText()}</span> Your choice is remembered in this browser (column names only).</p><div class="fabric-chooser-list" id="fabric-${ds}-col-list">${rows}</div></div>`;
  }
  // While a new page loads, the last page stays on screen (dimmed, aria-busy, paging off) instead of a skeleton: no layout
  // jump. Only with the same columns; the very first load shows the skeleton.
  stalePage() { const s = this.records; return !s.data && s.loading && !s.error && !this.problem && this.shown && this.shown.cols === this.columns.join(",") ? this.shown.data : null; }
  // The toolbar, the filter bar and the column chooser: one region (#fabric-{ds}-head, display: contents) redrawn on its own.
  headHtml() { return `${this.toolbarHtml()}${this.filterbarHtml()}${this.savedHtml("noticeHtml")}`; }
  // FabricSavedFilters (F4) parts: its toolbar group and its notice above the grid, when loaded.
  savedHtml(part) {
    const S = FabricExplorer.global("FabricSavedFilters");
    if (!S || typeof S[part] !== "function" || !this.isAdvanced()) return "";
    try { const h = S[part](this); return typeof h === "string" ? h : ""; } catch { return ""; }
  }
  listHtml() {
    const s = this.records, ds = this.ds;
    const stale = this.stalePage();
    let results;
    // A problem found before any request (dates, a sort that needs a company): the message, and Filters to fix it.
    const edit = this.builder() && FabricExplorer.model() ? `<button type="button" class="fx-btn" data-action="fabric-x-filters" data-ds="${ds}" data-focus-key="edit-filters">${icon("filter")}<span>Edit filters</span></button>` : "";
    if (this.problem) results = `<div class="fx-status fx-status--warn fx-explorer__msg" role="status"><span class="fx-status__text" id="fabric-${ds}-problem"><strong>${this.rangeProblem() ? "Fix the dates to see rows." : "Choose a company to see rows in this order."}</strong> ${this.esc(this.problem)}</span>${edit}</div>`;
    else if (s.error) results = this.p.errorHtml(s.error, "fabric-x-retry", `${s.error.filter || this.conditionCount() ? edit : ""}${this.latestWindowHtml(s.error)}`, `data-ds="${ds}"`);
    else if (s.data && Array.isArray(s.data.items) && s.data.items.length) results = this.partialHtml(s.data, s.loading) + this.tableHtml(s.data, s.loading) + this.pagerHtml(s.data, s.loading);
    else if (stale && stale.items.length) results = this.tableHtml(stale, true) + this.pagerHtml(stale, true);
    else if (!s.data) {
      // A page of several requests shows its progress; a page of one request only a wait the server (or its limit) asked for.
      const g = this.all && s.loading ? this.progress : null, quiet = Boolean(g) && g.size <= FabricExplorer.CHUNK, waiting = Boolean(g) && g.waiting >= FabricRequestBudget.NOTICE_MS;
      results = `${g ? `<p class="fabric-help fx-progress" data-fx-progress${quiet ? ` data-fx-quiet${waiting ? "" : " hidden"}` : ""}>${this.esc(this.progressText())}</p>` : ""}${this.p.skeleton(Math.min(this.columns.length, 8))}`;
    }
    else if (this.all) {
      // All records: nothing matches. Clear filters (only when something is applied) returns to all records; the latest source
      // date is stated as information. A page that ended without the server confirming the end is not called empty for good.
      const clearable = this.hasClearableFilters(), fresh = this.freshnessText() || this.latestText(), pg = s.data.pagination || {};
      const why = pg.blocked ? "The server has more rows but can't continue from here. Add a filter or choose dates." : clearable ? `${this.hasDateWindow ? "Try other dates, another filter or different search text" : "Try another filter or different search text"}, or choose Clear filters to return to All records.` : "There are no rows to show.";
      results = `<div class="fx-grid__empty quiet-empty fabric-empty">${icon("search")}<span><strong>${clearable || pg.blocked ? "No rows match" : "No rows"}</strong><small>${why}</small>${fresh ? `<small class="fabric-freshness" data-latest-date>${this.esc(fresh)}.</small>` : ""}</span>${clearable ? `<button type="button" class="fx-btn" data-action="fabric-x-clear" data-ds="${ds}" data-focus-key="clear">Clear filters</button>` : ""}</div>`;
    }
    else results = `<div class="fx-grid__empty quiet-empty fabric-empty">${icon("search")}<span><strong>No rows match</strong><small>${this.hasDateWindow ? "Try other dates, another filter or different search text." : "Try another filter or different search text."}</small>${this.freshnessText() ? `<small class="fabric-freshness" data-latest-date>${this.esc(this.freshnessText())}. Nothing in the source is newer; Clear filters returns to the most recent 30 days of data.</small>` : ""}</span><button type="button" class="fx-btn" data-action="fabric-x-clear" data-ds="${ds}" data-focus-key="clear">Clear filters</button></div>`;
    const notice = this.notice ? `<p class="fx-status fx-status--info fabric-notice" role="status">${this.esc(this.notice)}</p>` : "";
    if (this.fb.open && this.fb.values) setTimeout(() => this.builder()?.syncPicker?.(this), 0); // mount the value picker once drawn
    if (this.fb.open) setTimeout(() => this.builder()?.place?.(this), 0); // keep the filter popover inside the viewport once drawn
    if (this.all) setTimeout(() => this.mountGrid(), 0); // a long page: its window (or its card batches) once drawn
    return `<div class="fx-explorer__head" id="fabric-${ds}-head">${this.headHtml()}</div>${notice}<div class="fx-explorer__split" id="fabric-${ds}-split"><div class="fx-explorer__main fabric-results" ${s.loading ? 'aria-busy="true"' : ""}>${results}</div></div>`;
  }
  // The column menu trigger (FabricColumnMenu, F3) when loaded, inside the header after the label.
  columnMenuHtml(name) {
    const C = FabricExplorer.global("FabricColumnMenu");
    if (!C || typeof C.headerHtml !== "function") return "";
    try { const h = C.headerHtml(this, name); return typeof h === "string" ? h : ""; } catch { return ""; }
  }
  // Fields with an applied condition (a filter mark in their header).
  filteredFields() { const M = FabricExplorer.model(), m = this.appliedModel(); return new Set(M && m ? M.conditions(m).map((c) => c.condition.field) : []); }
  headerHtml(name, i = 1, filtered = null) {
    const f = this.info.byName.get(name), sort = this.query.orderBy.length ? null : this.sortFor(name), role = this.sortRole(name), dir = (role.dir || this.query.dir) === "asc" ? "asc" : "desc";
    const isFiltered = (filtered || this.filteredFields()).has(name);
    const cls = [i === 0 ? "fx-grid__frozen" : "", this.isNumeric(f?.type) ? "fx-grid__num fabric-num" : "", isFiltered ? "is-filtered" : ""].filter(Boolean).join(" ");
    const mark0 = isFiltered ? `<span class="fx-col-filtered" title="Filtered" aria-hidden="true">${typeof icon === "function" ? icon("filter") : ""}</span><span class="sr-only">, filtered</span>` : "";
    const label = `${this.esc(this.fieldLabel(name))}${f?.sensitive ? ` <span class="account-badge is-warn fabric-sensitive" title="Sensitive field">S</span>` : ""}`;
    const lead = role.then ? (this.query.orderBy.length ? this.query.orderBy[0][0] : this.leadOf(this.activeSort())) : "";
    const title = `${name}${f?.type ? ` · ${f.type}` : ""}${role.then ? ` · sorted ${FabricExplorer.ordinalWord(role.then)}${lead ? `, after ${this.fieldLabel(lead)}` : ""}` : ""}${isFiltered ? " · filtered" : ""}`;
    // A later key of a compound sort: a small "2nd"/"3rd" badge attached to the label, and "sorted second" for screen readers.
    const then = role.then ? `<span class="fx-sort-then" aria-hidden="true">${FabricExplorer.ordinal(role.then)}</span><span class="sr-only">, sorted ${FabricExplorer.ordinalWord(role.then)}</span>` : "";
    // aria-sort only on the primary key of the sort in use; the arrow is drawn only there.
    const aria = role.primary ? ` aria-sort="${dir === "asc" ? "ascending" : "descending"}"` : "";
    const mark = role.primary ? `<span class="fx-sort-mark fabric-sort-mark" aria-hidden="true">${dir === "asc" ? "▲" : "▼"}</span>` : "";
    const menu = this.columnMenuHtml(name);
    if (!sort) return `<th scope="col" class="${cls}" title="${this.attr(title)}"${aria}>${label}${mark}${then}${mark0}${menu}</th>`;
    return `<th scope="col" class="${cls}" title="${this.attr(title)}"${aria}><button type="button" class="fx-grid__sort fabric-sort" data-action="fabric-x-sort" data-ds="${this.ds}" data-sort="${this.attr(sort.name)}" data-focus-key="sort-${this.attr(name)}" title="Sort by ${this.attr(sort.fields.filter((k) => k !== "_id").join(", ") || sort.name)}">${label}${mark}${then}</button>${mark0}${menu}</th>`;
  }
  tableHtml(d, busy = false) {
    const cols = this.columns.filter((n) => this.info.byName.has(n)), ds = this.ds;
    // Per column, worked out once: the type, the numeric class and the friendly label (escaped). The label is the cell's one
    // data attribute: the phone card shows it (CSS ::before attr(data-label)); the header's title still names the field.
    const meta = this.columnMeta(cols);
    // All records, a long page: only part of it is in the HTML. On a grid, a window of rows between two spacer rows that
    // stand for the rest (mountGrid draws what is scrolled to; the table states the real number of rows and each row its
    // place in it). On phone cards, the first batch, the rest appended in batches. A page of ordinary size: every row, as before.
    const total = d.items.length, cards = this.all && total > FabricExplorer.CARD_CHUNK && FabricExplorer.phone(), virtual = this.all && !cards && total > FabricExplorer.VIRTUAL_MIN;
    this.gridData = this.all ? d : null;
    if (virtual || cards) {
      const first = Math.min(total, virtual ? FabricExplorer.VIRTUAL_FIRST : FabricExplorer.CARD_CHUNK), h = this.rowHeight || FabricExplorer.ROW_HEIGHT;
      const rows = d.items.slice(0, first).map((item, i) => this.rowHtml(item, meta, ` aria-rowindex="${i + 2}"`)).join("") + (virtual ? FabricExplorer.spacerHtml(cols.length, (total - first) * h) : "");
      return `<div class="fx-grid fabric-explorer-scroll${busy ? " is-busy" : ""}" tabindex="0" data-focus-key="results" data-grid="${ds}" role="region" aria-label="${this.attr(`${this.label} rows, ${FabricExplorer.num(total)} on this page`)}"${busy ? ' aria-busy="true"' : ""}><table class="fx-grid__table fabric-explorer-table" aria-rowcount="${total + 1}"><thead><tr aria-rowindex="1">${((filtered) => cols.map((n, i) => this.headerHtml(n, i, filtered)).join(""))(this.filteredFields())}</tr></thead><tbody ${virtual ? "data-fx-virtual" : "data-fx-cards"}>${rows}</tbody></table></div>`;
    }
    const rows = d.items.map((item) => this.rowHtml(item, meta)).join("");
    return `<div class="fx-grid fabric-explorer-scroll${busy ? " is-busy" : ""}" tabindex="0" data-focus-key="results" data-grid="${ds}" role="region" aria-label="${this.attr(this.label)} rows"${busy ? ' aria-busy="true"' : ""}><table class="fx-grid__table fabric-explorer-table"><thead><tr>${((filtered) => cols.map((n, i) => this.headerHtml(n, i, filtered)).join(""))(this.filteredFields())}</tr></thead><tbody>${rows}</tbody></table></div>`;
  }
  columnMeta(cols) { return cols.map((name) => { const f = this.info.byName.get(name); return { name, type: f?.type, num: this.isNumeric(f?.type) ? "fx-grid__num fabric-num" : "", label: this.attr(this.fieldLabel(name)) }; }); }
  // One grid row. extra: attributes for the <tr> (a windowed row's place in the whole page).
  rowHtml(item, meta, extra = "") {
    const ds = this.ds, values = item && typeof item.values === "object" && item.values ? item.values : {}, id = this.validId(item?.id) ? item.id : "";
    const on = Boolean(id) && id === this.selectedId;
    return `<tr${extra}${id ? ` data-action="fabric-x-select" data-ds="${ds}" data-id="${id}"` : ""}${on ? ' class="is-selected" aria-selected="true"' : ""}>${meta.map((c, i) => {
      const v = Object.hasOwn(values, c.name) ? values[c.name] : null, empty = v === null || v === undefined || v === "";
      // A date the source doesn't have, or holds only as a placeholder (item.dateStatus), is labelled instead of left blank.
      const dated = empty ? FabricExplorer.dateStatusLabel(item?.dateStatus, c.name, this.info.dateField) : null;
      const shown = dated ? { html: this.esc(dated.text), cls: "fx-null fx-blank-label", title: dated.title } : this.gridCell(v, c.type, c.name);
      const inner = i === 0 && id ? `<a class="fx-link fabric-link" href="${this.attr(this.recordHref(id))}" data-action="fabric-x-open" data-ds="${ds}" data-id="${id}">${empty && !dated ? "Open" : shown.html}</a>` : shown.html;
      const cls = [i === 0 ? "fx-grid__frozen" : "", c.num, shown.cls].filter(Boolean).join(" "), title = shown.title ? ` title="${this.attr(shown.title)}"` : "";
      return i === 0 ? `<th scope="row" class="${this.attr(cls)}" data-label="${c.label}"${title}>${inner}</th>` : `<td data-label="${c.label}"${cls ? ` class="${this.attr(cls)}"` : ""}${title}>${inner}</td>`;
    }).join("")}</tr>`;
  }
  // ---- All records: a long page drawn as a window (grid) or in batches (phone cards)
  // A row that only takes the height of the rows not drawn (hidden from assistive technology: the table's aria-rowcount and each
  // row's aria-rowindex say where the drawn rows are in the page).
  static spacerHtml(cols, height) { return height > 0 ? `<tr class="fx-vrow" aria-hidden="true" data-fx-spacer><td colspan="${Math.max(1, cols)}" style="height:${Math.round(height)}px"></td></tr>` : ""; }
  // The <tbody> content for rows [start, end) of a page: spacer, rows, spacer.
  windowHtml(d, meta, start, end, rowHeight) {
    const total = d.items.length, rows = [];
    for (let i = start; i < end; i += 1) rows.push(this.rowHtml(d.items[i], meta, ` aria-rowindex="${i + 2}"`));
    return FabricExplorer.spacerHtml(meta.length, start * rowHeight) + rows.join("") + FabricExplorer.spacerHtml(meta.length, (total - end) * rowHeight);
  }
  // Called once the list is drawn: takes over a windowed <tbody> (scrolling redraws its window) or appends the card batches.
  // The nodes belong to one draw: a redraw makes new ones, and this is called again for them.
  mountGrid() {
    if (typeof document === "undefined" || !this.all || this.recordId) return;
    const grid = document.querySelector(`${this.rootSelector} [data-grid="${this.ds}"]`), body = grid?.querySelector?.("tbody[data-fx-virtual], tbody[data-fx-cards]"), d = this.gridData;
    if (!grid || !body || !d || this.vs?.body === body) return;
    const cols = this.columns.filter((n) => this.info.byName.has(n)), meta = this.columnMeta(cols);
    if (body.hasAttribute?.("data-fx-cards")) {
      // Phone cards: the rest of the page in batches, so a long page never blocks the screen while it is drawn.
      const v = this.vs = { body, grid, cards: true, next: Math.min(d.items.length, FabricExplorer.CARD_CHUNK) };
      const more = () => {
        if (this.vs !== v || body.isConnected === false || v.next >= d.items.length) return;
        const end = Math.min(d.items.length, v.next + FabricExplorer.CARD_CHUNK), html = [];
        for (let i = v.next; i < end; i += 1) html.push(this.rowHtml(d.items[i], meta, ` aria-rowindex="${i + 2}"`));
        body.insertAdjacentHTML("beforeend", html.join("")); v.next = end;
        setTimeout(more, 16);
      };
      setTimeout(more, 16);
      return;
    }
    const sample = body.querySelector("tr:not(.fx-vrow)"), measured = sample?.getBoundingClientRect?.().height;
    if (measured > 0) this.rowHeight = measured;
    const v = this.vs = { body, grid, d, meta, start: 0, end: Math.min(d.items.length, FabricExplorer.VIRTUAL_FIRST), rowHeight: this.rowHeight || FabricExplorer.ROW_HEIGHT, frame: 0, widths: [] };
    const queue = () => { if (v.frame) return; const run = () => { v.frame = 0; this.drawWindow(); }; v.frame = typeof requestAnimationFrame === "function" ? requestAnimationFrame(run) : setTimeout(run, 16); };
    grid.addEventListener?.("scroll", queue, { passive: true });
    if (typeof ResizeObserver === "function") { try { new ResizeObserver(queue).observe(grid); } catch { /* the scroll listener is enough */ } }
    this.drawWindow(true);
  }
  // Draws the rows around what is scrolled to. Nothing while the rows on screen (and a margin) are already drawn.
  //
  // LIMITS of a windowed page (more than VIRTUAL_MIN = 500 rows on the desktop / tablet grid; a smaller page draws every row
  // and has none of them). Only the rows near the scroll position exist in the document; the rest is two spacer rows. So:
  //   - the browser's own Find (Ctrl+F) finds text only in the rows drawn at that moment, not in the whole loaded page (the
  //     page's search box and filters ask the server and cover every record);
  //   - Select all / copy (Ctrl+A, Ctrl+C) takes only the drawn rows, as does anything else that reads the table from the page
  //     (printing, a screen reader's table navigation: aria-rowcount / aria-rowindex still state the true size and position);
  //   - column widths follow the rows drawn so far: a column only ever GROWS while scrolling (v.widths keeps the widest seen),
  //     it never shrinks back, and it is not sized for rows that have not been scrolled to yet.
  // Phone cards are not windowed (they are added in batches until all are there).
  drawWindow(force = false) {
    const v = this.vs;
    if (!v || v.cards || v.body.isConnected === false) return;
    const total = v.d.items.length, r = FabricExplorer.windowRange(v.grid.scrollTop, v.grid.clientHeight, v.rowHeight, total), margin = Math.floor(FabricExplorer.VIRTUAL_OVERSCAN / 2);
    const covered = (r.first - margin <= 0 ? v.start === 0 : v.start <= r.first - margin) && (r.first + r.visible + margin >= total ? v.end === total : v.end >= r.first + r.visible + margin);
    if (!force && covered) return;
    // Focus on a row's link stays on that row when it is still drawn; otherwise it moves to the grid (never lost to the page).
    const active = document.activeElement, inside = Boolean(active && v.body.contains(active)), id = inside ? active.dataset?.id || active.closest?.("tr")?.dataset?.id || "" : "";
    v.start = r.start; v.end = r.end;
    v.body.innerHTML = this.windowHtml(v.d, v.meta, r.start, r.end, v.rowHeight);
    if (inside) { const next = id && this.validId(id) ? v.body.querySelector(`a[data-id="${id}"]`) : null; (next || v.grid).focus?.({ preventScroll: true }); }
    // Column widths only grow while scrolling (the table sizes itself to the rows drawn), so the columns never jump back.
    const heads = v.grid.querySelectorAll?.("thead th") || [];
    heads.forEach?.((th, i) => { const w = Math.ceil(th.getBoundingClientRect?.().width || 0); if (w > (v.widths[i] || 0)) { v.widths[i] = w; th.style.minWidth = `${w}px`; } });
  }
  // All records: a page that stopped part-way. The rows loaded so far stay, named as what they are, with Retry.
  partialHtml(d, busy = false) {
    const p = this.all ? d?.partial : null;
    if (!p) return "";
    const N = FabricExplorer.num;
    return `<div class="fx-status fx-status--warn fx-explorer__msg fx-partial" role="alert"><span class="fx-status__text"><strong>Loaded ${N(p.loaded)} of ${N(p.requested)} requested — incomplete.</strong> ${this.esc(p.message)} The rows below are only part of this page.${p.reference ? ` <small class="fx-status__ref">Reference <code>${this.esc(p.reference)}</code></small>` : ""}</span><button type="button" class="fx-btn" data-action="fabric-x-resume" data-ds="${this.ds}" data-focus-key="resume"${busy ? " disabled" : ""}>${icon("refresh")}<span>Retry</span></button></div>`;
  }
  // All records: next to a refusal of a search or filter across all records, one explicit way on: dates the person can see.
  latestWindowHtml(error) {
    const w = error?.all ? this.latestWindow() : null;
    if (!w || (this.query.dateFrom && this.query.dateTo)) return "";
    return `<button type="button" class="fx-btn" data-action="fabric-x-latest-window" data-ds="${this.ds}" data-focus-key="latest-window" title="${this.attr(`Sets the dates to ${w.dateFrom} – ${w.dateTo} (UTC), ending at the latest source date. You can change or remove them in Filters.`)}">Use the ${w.days} days up to the latest source date</button>`;
  }
  // All records footer: the rows on this page, the total that matches (from /count, or said to be unknown), the chosen page
  // size, and whether there is more. A page that stopped part-way, or whose end the server didn't confirm, is named as such.
  rangeHtml(d, busy) {
    const N = FabricExplorer.num, size = this.pageSize, items = d.items || [], n = this.page.stack.length + 1, start = (this.page.start || 0) + 1, end = start + items.length - 1, pg = d.pagination || {};
    if (busy) return `<span data-fx-progress>${this.esc(this.progressText())}</span>`;
    // "up to": the page size is the most rows a page holds, not a promise of that many (the last page, a narrow filter).
    const per = `<span data-fx-size>up to ${N(size)} per page</span>`;
    if (d.partial) return `Page ${N(n)} · <span data-fx-rows>Loaded ${N(d.partial.loaded)} of ${N(d.partial.requested)} requested — incomplete</span> · ${per}`;
    // The last case: the server gave no further page but didn't confirm that these are the last rows. Said as exactly that.
    const tail = pg.hasMore ? "more available" : pg.blocked ? "more rows exist, but the server can't continue from here" : pg.complete ? "end of the results" : "no more rows were returned (the server didn't confirm the end)";
    return `Page ${N(n)} · <span data-fx-rows>Rows ${N(start)}–${N(end)}</span> <span data-fx-total>${this.esc(FabricExplorer.totalText(this.total))}</span> · ${per} · ${tail}`;
  }
  // Footer: the page and its rows, the date window and a short filter summary. Never a total: the server doesn't count.
  pagerHtml(d, busy = false) {
    const items = d.items || [], n = this.page.stack.length + 1, start = this.page.stack.length * this.query.limit + 1, end = start + items.length - 1;
    const more = Boolean(d.pagination?.hasMore && d.pagination?.nextCursor);
    const chips = this.activeFilters(), summary = chips.length ? chips.slice(0, 2).map((c) => `${c.label}: ${c.text.length > 32 ? `${c.text.slice(0, 31)}…` : c.text}`).join(" · ") + (chips.length > 2 ? ` · +${chips.length - 2}` : "") : "No filters";
    // A page of one request says "Loading…" (and a wait, if the server asked for one); a page of several shows its progress.
    const stepped = this.all && busy && this.pageSize > FabricExplorer.CHUNK;
    const range = this.all && (!busy || stepped) ? this.rangeHtml(d, busy) : busy ? this.esc(this.all ? this.progressText() : "Loading…") : `Page ${n.toLocaleString()} · Rows ${start.toLocaleString()}–${end.toLocaleString()}${more ? " · more available" : ""}`;
    // All records: the progress of a load isn't read out at every step (the start and the result are announced once).
    const latest = this.all ? this.latestText() : "";
    return `<div class="fx-gridfoot fabric-pager"><span class="fx-gridfoot__range" role="status"${stepped ? ' aria-live="off"' : ""}>${range}</span><span class="fx-gridfoot__ctx">${this.hasDateWindow ? `<span class="fabric-window">${this.windowText()}</span>` : ""}${this.freshnessHtml()}${latest ? `<span class="fabric-freshness" data-latest-date>${this.esc(latest)}</span>` : ""}<span class="fx-gridfoot__filters">${this.esc(summary)}</span></span><span class="fx-gridfoot__page fabric-pager-buttons"><button type="button" class="fx-btn" data-action="fabric-x-page" data-ds="${this.ds}" data-dir="prev" data-focus-key="prev" ${this.page.stack.length && !busy ? "" : "disabled"}>${icon("left")}<span>Previous</span></button><button type="button" class="fx-btn" data-action="fabric-x-page" data-ds="${this.ds}" data-dir="next" data-focus-key="next" ${more && !busy ? "" : "disabled"}><span>Next</span>${icon("right")}</button></span></div>`;
  }
  recordHtml() {
    const ds = this.ds, crumb = `<nav class="fabric-breadcrumb" aria-label="Breadcrumb"><a href="${this.attr(this.listHref())}" data-action="fabric-x-back" data-ds="${ds}">${icon("left")} ${this.esc(this.label)}</a><span aria-hidden="true">/</span><span aria-current="page">Record</span></nav>`;
    const s = this.record;
    if (s.error) return crumb + this.p.errorHtml(s.error, "fabric-x-retry", "", `data-ds="${ds}"`);
    const r = s.data?.record;
    if (!r) return crumb + this.p.skeleton(3, 8);
    const key = r.key && typeof r.key === "object" ? Object.entries(r.key) : [];
    const keyHtml = key.length ? `<dl class="fabric-record-key">${key.map(([k, v]) => `<div><dt><code>${this.esc(k)}</code></dt><dd>${this.cell(v, this.info.byName.get(k)?.type)}</dd></div>`).join("")}</dl>` : "";
    const fields = Array.isArray(r.fields) ? r.fields.filter((f) => f && typeof f.name === "string") : [];
    const term = this.fieldFilter.trim().toLowerCase();
    const rows = fields.map((f) => {
      const plain = this.plain(f.value), empty = f.value === null || f.value === undefined || f.value === "", hidden = (this.hideEmpty && empty) || (term && !`${f.name} ${plain}`.toLowerCase().includes(term));
      const sensitive = this.info.byName.get(f.name)?.sensitive ? ` <span class="account-badge is-warn fabric-sensitive">Sensitive</span>` : "";
      return `<tr data-field="${this.attr(`${f.name} ${plain}`.toLowerCase())}" data-empty="${empty}" ${hidden ? "hidden" : ""}><td data-label="Field"><code>${this.esc(f.name)}</code>${sensitive}</td><td data-label="Value">${this.cell(f.value, f.type)}</td><td data-label="Type"><small class="muted">${this.esc(f.type || "")}</small></td></tr>`;
    }).join("");
    const tools = `<div class="fabric-field-tools"><label class="fabric-search">Filter fields<input id="fabric-${ds}-field-filter" type="search" data-action="fabric-x-field-filter" data-ds="${ds}" value="${this.attr(this.fieldFilter)}" maxlength="100" placeholder="Field name or value" autocomplete="off"></label><label class="fabric-check"><input id="fabric-${ds}-hide-empty" type="checkbox" data-action="fabric-x-hide-empty" data-ds="${ds}" ${this.hideEmpty ? "checked" : ""}> Hide empty fields</label></div>`;
    return `${crumb}<div class="fabric-invoice-head"><h2>${this.esc(this.label)} record</h2></div>${keyHtml}${tools}<p class="fabric-help" id="fabric-${ds}-field-count">${fields.length} fields</p><div class="fabric-scroll" tabindex="0" role="region" aria-label="All fields"><table class="fabric-table fabric-fields"><thead><tr><th scope="col">Field</th><th scope="col">Value</th><th scope="col">Type</th></tr></thead><tbody id="fabric-${ds}-field-rows">${rows}</tbody></table></div><p class="integration-note">Record links aren't permanent: when the Fabric data is refreshed upstream, a saved link may no longer find its record.</p>`;
  }
  // Field and column filters work on what is drawn: typing never redraws the table or moves focus.
  filterRows() {
    if (typeof document === "undefined") return;
    const term = this.fieldFilter.trim().toLowerCase(); let shown = 0, all = 0;
    document.querySelectorAll(`#fabric-${this.ds}-field-rows tr`).forEach((tr) => { all += 1; const hide = (this.hideEmpty && tr.dataset.empty === "true") || (term && !tr.dataset.field.includes(term)); tr.hidden = Boolean(hide); if (!hide) shown += 1; });
    const count = document.querySelector(`#fabric-${this.ds}-field-count`); if (count) count.textContent = shown === all ? `${all} fields` : `${shown} of ${all} fields`;
  }
  filterColumns() {
    if (typeof document === "undefined") return;
    const term = this.columnFilter.trim().toLowerCase();
    document.querySelectorAll(`#fabric-${this.ds}-col-list [data-col]`).forEach((el) => { el.hidden = Boolean(term && !el.dataset.col.includes(term)); });
    // Headed groups (options.fieldGroups): a group with no matching column hides with its heading.
    document.querySelectorAll(`#fabric-${this.ds}-col-list [data-col-group]`).forEach((g) => { g.hidden = ![...g.querySelectorAll("[data-col]")].some((el) => !el.hidden); });
  }

  // ---- Events (FabricDataPanel passes every "fabric-x-…" event for this dataset here)
  // The selected row is marked in place (no redraw, so the grid keeps its scroll position); it is kept for the next render.
  selectRow(id) {
    if (!this.validId(id || "")) return;
    this.selectedId = id;
    if (typeof document === "undefined") return;
    document.querySelectorAll(`[data-grid="${this.ds}"] tbody tr`).forEach((tr) => { const on = tr.dataset?.id === id; tr.classList?.toggle("is-selected", on); if (on) tr.setAttribute?.("aria-selected", "true"); else tr.removeAttribute?.("aria-selected"); });
  }
  // The start of a load with the page kept on screen: dim it, aria-busy, "Loading…" and paging off, in place (no rebuild).
  markBusy() {
    if (typeof document === "undefined" || this.recordId || this.problem || this.records.error) return false;
    const s = this.records, d = s.data && Array.isArray(s.data.items) && s.data.items.length ? s.data : this.stalePage();
    if (!d || !Array.isArray(d.items) || !d.items.length) return false;
    const grid = document.querySelector(`${this.rootSelector} [data-grid="${this.ds}"]`), main = grid?.closest?.(".fabric-results");
    if (!grid || !main) return false;
    grid.classList?.add("is-busy"); grid.setAttribute?.("aria-busy", "true"); main.setAttribute?.("aria-busy", "true");
    const range = main.querySelector(".fx-gridfoot__range");
    if (range && this.all && this.pageSize > FabricExplorer.CHUNK) { range.setAttribute?.("aria-live", "off"); range.innerHTML = `<span data-fx-progress>${this.esc(this.progressText())}</span>`; }
    else if (range) range.textContent = this.all ? this.progressText() : "Loading…";
    const active = document.activeElement;
    main.querySelectorAll('[data-action="fabric-x-page"], [data-action="fabric-x-resume"]').forEach((b) => { b.disabled = true; });
    if (active && active.disabled && main.contains(active)) grid.focus?.({ preventScroll: true }); // as a full redraw would
    return true;
  }
  // Replaces one region's HTML, keeping focus (by id, else data-focus-key, else the fallback) and the caret, as the panel does.
  swap(el, html, outer = false, fallback = "") {
    const active = document.activeElement, inside = Boolean(active && el.contains(active));
    const id = inside ? active.id : "", key = inside ? active.dataset?.focusKey : "", own = el.id;
    let sel = null; if (inside) { try { sel = [active.selectionStart, active.selectionEnd]; } catch { sel = null; } }
    if (outer) el.outerHTML = html; else el.innerHTML = html;
    if (!inside) return;
    const esc = (v) => (typeof CSS !== "undefined" && CSS.escape ? CSS.escape(v) : v), scope = outer ? document.querySelector(`#${esc(own)}`) : el;
    const next = (id && document.querySelector(`#${esc(id)}`)) || (key && scope?.querySelector(`[data-focus-key="${esc(key)}"]`)) || (fallback && document.querySelector(`${this.rootSelector} ${fallback}`)) || null;
    if (!next || next.disabled) return;
    next.focus?.({ preventScroll: true });
    if (sel && sel[0] !== null && sel[0] !== undefined && typeof next.setSelectionRange === "function") { try { next.setSelectionRange(sel[0], sel[1]); } catch { /* not a text field */ } }
  }
  // The list's chrome without the grid: toolbar + filter bar + chooser (#fabric-{ds}-head), the navigation and its collapsed
  // state. False when the list isn't on screen as expected (or the notice line would change): the caller redraws in full.
  redrawChrome(fallback = "") {
    if (typeof document === "undefined" || this.recordId) return false;
    const ds = this.ds, root = this.rootSelector, head = document.querySelector(`${root} #fabric-${ds}-head`), split = document.querySelector(`${root} #fabric-${ds}-split`);
    if (!head || !split) return false;
    const note = document.querySelector(`${root} .fabric-notice`);
    if (Boolean(note) !== Boolean(this.notice)) return false;
    if (note && note.textContent !== this.notice) note.textContent = this.notice;
    this.swap(head, this.headHtml(), false, fallback);
    this.builder()?.syncPicker?.(this);
    this.builder()?.place?.(this);
    return true;
  }
  // A redraw for a view-only change (filter bar, navigation, chooser): no request and no grid rebuild; without the regions on
  // screen, a full redraw that keeps where the grid was scrolled to.
  redrawInPlace(fallback = "") {
    if (this.redrawChrome(fallback)) return;
    const find = () => (typeof document !== "undefined" ? document.querySelector(`[data-grid="${this.ds}"]`) : null);
    const before = find(), top = before?.scrollTop || 0, left = before?.scrollLeft || 0;
    this.p.redraw();
    const after = find(); if (after && before) { after.scrollTop = top; after.scrollLeft = left; }
    if (this.all) this.mountGrid(); // a windowed page: the rows at the kept scroll position, at once
  }
  focus(selector) { if (typeof document !== "undefined") document.querySelector(`${this.rootSelector} ${selector}`)?.focus?.({ preventScroll: true }); }
  onAction(action, target, event) {
    if (action.startsWith("fabric-r-")) { const view = FabricExplorer.global("FabricRecordView"); if (view && typeof view.onAction === "function") view.onAction(this, action, target, event); return; }
    if (action === "fabric-x-open") {
      const id = target.dataset.id;
      if (!this.validId(id || "")) return;
      const R = this.recordRenderer;
      this.selectedId = id;
      if (R && typeof R.rememberRow === "function") { try { R.rememberRow(this, id); } catch { /* the renderer's own concern */ } }
      this.openRecord(id); this.p.c.update();
      // With a record renderer, it places focus itself (its heading); Fabric's record page: the breadcrumb, as before.
      if (R) { if (typeof R.focusHeading === "function") { try { R.focusHeading(this); } catch { /* not drawn */ } } }
      else if (typeof document !== "undefined") document.querySelector(".fabric-breadcrumb a")?.focus?.();
      return;
    }
    // The builder (fabric-f-*), column menus (fabric-c-*) and saved filters (fabric-s-*): their own modules, when loaded.
    if (action.startsWith("fabric-f-")) { this.builder()?.onAction?.(this, action, target, event); return; }
    if (action.startsWith("fabric-c-")) { const C = FabricExplorer.global("FabricColumnMenu"); if (C && typeof C.onAction === "function") C.onAction(this, action, target, event); return; }
    if (action.startsWith("fabric-s-")) { const S = FabricExplorer.global("FabricSavedFilters"); if (S && typeof S.onAction === "function") S.onAction(this, action, target, event); return; }
    if (action === "fabric-x-select") { this.selectRow(target.dataset.id); return; }
    // Filters: opens the builder (a draft of the applied filter); pressed again while open, it closes without applying.
    if (action === "fabric-x-filters") {
      const B = this.builder();
      if (!B || !FabricExplorer.model() || !this.info) { this.p.announce("Filters aren't available right now."); return; }
      if (this.fb.open) B.close(this); else B.open(this);
      return;
    }
    if (action === "fabric-x-chip") {
      const key = target.dataset.key, chips = this.activeFilters(), i = chips.findIndex((c) => c.key === key);
      if (!this.removeFilter(key)) return;
      // Focus: the chip now in the removed one's place, else Filters.
      const next = this.activeFilters()[Math.min(i, this.activeFilters().length - 1)];
      if (next && !next.locked) this.focus(`[data-action="fabric-x-chip"][data-key="${next.key}"]`); else this.focus(`[data-action="fabric-x-filters"][data-ds="${this.ds}"]`);
      this.p.announce("Filter removed.");
      return;
    }
    if (action === "fabric-x-search-clear") { clearTimeout(this.searchTimer); this.draft = null; this.setQuery({ q: "" }); this.focus(`#fabric-${this.ds}-q`); return; }
    if (action === "fabric-x-dir-toggle") {
      const ob = this.query.orderBy;
      if (ob.length) { this.setQuery({ orderBy: ob.map(([f, d], i) => [f, i === 0 ? (d === "asc" ? "desc" : "asc") : d]) }); return; }
      if (this.info?.sorts.length) this.setQuery({ dir: this.query.dir === "asc" ? "desc" : "asc" }); return;
    }
    if (action === "fabric-x-back") { this.openRecord(""); this.p.c.update(); return; }
    if (action === "fabric-x-sort") { this.sortBy(target.dataset.sort); return; }
    if (action === "fabric-x-page") { this.movePage(target.dataset.dir); return; }
    if (action === "fabric-x-columns") {
      // Closing the chooser (Done or the Columns button) applies a pending column change at once; focus returns to Columns.
      // One popover at a time: opening the chooser closes the filter builder (its draft is discarded).
      if (this.fb.open) { this.builder()?.destroyPicker?.(this); this.fb.open = false; this.fb.draft = null; }
      const closing = this.chooser, back = `[data-action="fabric-x-columns"][data-ds="${this.ds}"][data-focus-key="cols"]`;
      this.chooser = !this.chooser;
      if (closing && this.applyColumns()) { if (target?.dataset?.focusKey === "cols-done") this.focus(back); return; }
      this.redrawInPlace(closing ? back : ""); return;
    }
    if (action === "fabric-x-columns-reset") { this.resetColumns(); this.page = { cursor: null, stack: [] }; this.redrawAfter(); return; }
    if (action === "fabric-x-retry") { this.retry(); return; }
    if (action === "fabric-x-clear") {
      this.clearFilters();
      // The row's Clear filters is gone once nothing is left to clear: focus goes to Filters, as after removing the last chip.
      if (target?.dataset?.focusKey === "clear-top") this.focus(`[data-action="fabric-x-filters"][data-ds="${this.ds}"]`);
      return;
    }
    if (action === "fabric-x-reload") { this.openRecord(""); this.records.key = null; this.p.c.update(); return; }
    // All records: Reset to the default page size; Retry on a page that stopped part-way; explicit dates after a refusal.
    if (action === "fabric-x-rows-reset") { if (this.all) { this.applyRows(null); this.focus(`#fabric-${this.ds}-limit`); } return; }
    if (action === "fabric-x-resume") { this.resume(); return; }
    if (action === "fabric-x-latest-window") {
      const w = this.latestWindow();
      if (w) { this.setQuery({ dateFrom: w.dateFrom, dateTo: w.dateTo }); this.p.announce(`Dates set to ${w.dateFrom} – ${w.dateTo} (UTC). Change or remove them in Filters.`); }
    }
  }
  onInput(target) {
    const action = target.dataset.action;
    if (action?.startsWith("fabric-r-")) { const view = FabricExplorer.global("FabricRecordView"); if (view && typeof view.onInput === "function") view.onInput(this, target); return; }
    if (action?.startsWith("fabric-f-")) { this.builder()?.onInput?.(this, target); return; }
    if (action?.startsWith("fabric-s-")) { const S = FabricExplorer.global("FabricSavedFilters"); if (S && typeof S.onInput === "function") S.onInput(this, target); return; }
    if (action?.startsWith("fabric-c-")) { const C = FabricExplorer.global("FabricColumnMenu"); if (C && typeof C.onInput === "function") C.onInput(this, target); return; }
    if (action === "fabric-x-search") { this.draft = target.value; clearTimeout(this.searchTimer); this.searchTimer = setTimeout(() => this.commitSearch(), FabricExplorer.SEARCH_DELAY); return; }
    // Rows per page: what is being typed is kept (a redraw meanwhile shows it again); nothing applies before Enter or leaving.
    if (action === "fabric-x-rows") { if (this.all && !this.prefs().saving) this.rows = { ...this.rows, draft: FabricExplorer.draftText(target.value), note: "" }; return; }
    if (action === "fabric-x-field-filter") { this.fieldFilter = target.value; this.filterRows(); return; }
    if (action === "fabric-x-col-filter") { this.columnFilter = target.value; this.filterColumns(); }
  }
  onChange(target) {
    const action = target.dataset.action;
    if (action?.startsWith("fabric-r-")) { const view = FabricExplorer.global("FabricRecordView"); if (view && typeof view.onChange === "function") view.onChange(this, target); return; }
    if (action?.startsWith("fabric-f-")) { this.builder()?.onChange?.(this, target); return; }
    if (action?.startsWith("fabric-s-")) { const S = FabricExplorer.global("FabricSavedFilters"); if (S && typeof S.onChange === "function") S.onChange(this, target); return; }
    // fabric-x-filter / fabric-x-date: one legacy equality filter or one date edge applied at once (kept for scripts and the
    // panel's compatibility; the builder is the UI).
    if (action === "fabric-x-filter") { const name = target.dataset.filter; if (this.info?.filters.some((f) => f.name === name)) this.setQuery({ filters: { [name]: FabricExplorer.clean(target.value, 100) } }); return; }
    if (action === "fabric-x-date") { this.setDate(target.dataset.edge === "to" ? "to" : "from", target.value); return; }
    if (action === "fabric-x-present") {
      const f = this.info?.filters.find((x) => x.type === "present" && x.name === target.dataset?.name);
      if (f && ["", "true", "false"].includes(target.value)) this.setQuery({ filters: { [f.name]: target.value } });
      return;
    }
    if (action === "fabric-x-limit") { const n = Number(target.value); if (!this.all && FabricExplorer.PAGE_SIZES.includes(n)) this.setQuery({ limit: n }); return; }
    // Editing finished by leaving the field (Enter is the keydown's): applied at once, or right after the click that took the
    // focus away, so the button that was pressed still gets its click.
    if (action === "fabric-x-rows") { this.applyRowsSoon(String(target.value ?? "")); return; }
    if (action === "fabric-x-sort-select") { if (this.info?.sorts.some((s) => s.name === target.value)) this.setQuery({ sort: target.value, orderBy: [] }); return; }
    if (action === "fabric-x-dir") { this.setQuery({ dir: target.value === "asc" ? "asc" : "desc" }); return; }
    if (action === "fabric-x-col") { if (this.toggleColumn(target.dataset.name, Boolean(target.checked))) this.queueColumns(); else target.checked = this.columns?.includes(target.dataset.name) ?? false; return; }
    if (action === "fabric-x-hide-empty") { this.hideEmpty = Boolean(target.checked); this.filterRows(); }
  }
  // Submits: the search form (fabric-x-form), the builder (fabric-f-form: Enter in a value applies) and saved-filter dialogs.
  onSubmit(action, form) {
    if (action === "fabric-f-form") { if (this.fb.open) this.builder()?.apply?.(this); return; }
    if (typeof action === "string" && action.startsWith("fabric-s-")) { const S = FabricExplorer.global("FabricSavedFilters"); if (S && typeof S.onSubmit === "function") S.onSubmit(this, action, form); return; }
    // The panel calls onSubmit() without arguments for fabric-x-form; Enter inside the builder still means Apply.
    const active = typeof document !== "undefined" ? document.activeElement : null;
    if (this.fb.open && active?.closest?.(`#fabric-${this.ds}-fb`)) { this.builder()?.apply?.(this); return; }
    if (this.draft !== null) this.commitSearch();
  }
  // Keys from the panel (only inside #fabric-root): the builder's (Escape, Enter in tags, arrows in the field list), saved-filter
  // menus, Shift+F10 / the context-menu key on a grid cell (the column menu), Escape in the column chooser; the record view's.
  onKeydown(event) {
    // Rows per page: Enter applies what is typed (also when it is unchanged, to try a failed save again); Escape puts the
    // number in use back and drops the message.
    if (this.all && !this.recordId && event?.target?.dataset?.action === "fabric-x-rows" && event.target.dataset.ds === this.ds && (event.key === "Enter" || event.key === "Escape")) {
      // A key that belongs to an input method (choosing a candidate with Enter, closing it with Escape) is not the person's
      // Enter or Escape for this field.
      if (event.isComposing || event.keyCode === 229) return;
      event.preventDefault?.();
      if (event.key === "Enter") { this.applyRows(String(event.target.value ?? "")); return; }
      if (this.prefs().saving) return;
      this.rows = FabricExplorer.freshRows(); event.target.value = String(this.pageSize);
      this.redrawInPlace(); this.p.announce(`Rows per page left at ${FabricExplorer.num(this.pageSize)}.`);
      return;
    }
    if (!this.recordId && this.fb.open && this.builder()?.onKeydown?.(this, event)) return;
    const S = FabricExplorer.global("FabricSavedFilters");
    if (!this.recordId && S && typeof S.onKeydown === "function" && S.onKeydown(this, event)) return;
    if (!this.recordId && ((event?.key === "F10" && event.shiftKey) || event?.key === "ContextMenu") && event.target?.closest?.(`[data-grid="${this.ds}"]`)) { const C = FabricExplorer.global("FabricColumnMenu"); if (C && typeof C.onContextMenu === "function" && C.onContextMenu(this, event)) return; }
    if (!this.recordId && this.chooser && event?.key === "Escape" && event.target?.closest?.(`#fabric-${this.ds}-chooser, [data-action="fabric-x-columns"][data-focus-key="cols"]`)) {
      event.preventDefault?.(); this.onAction("fabric-x-columns", { dataset: { action: "fabric-x-columns", ds: this.ds, focusKey: "cols-done" } }); return;
    }
    if (!this.recordId) return;
    const R = this.recordRenderer; if (R) { if (typeof R.onKeydown === "function") R.onKeydown(this, event); return; }
    const view = FabricExplorer.global("FabricRecordView"); if (view && typeof view.onKeydown === "function") view.onKeydown(this, event); }
}
if (typeof window !== "undefined") window.FabricExplorer = FabricExplorer;
