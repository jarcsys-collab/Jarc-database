// T2 Quick filters panel: the toolbar's Filter (main part). Anchored under Filter, kept inside the viewport (full width minus margins
// on narrow screens). Layout: a header (title, "Showing X of Y", the Show choice as a compact segmented control, Clear all, the
// saved-view action), "All columns" with the column chooser, compact columns side by side (horizontal scroll with ‹ › step
// buttons), each a bounded list of its values with counts (its own scroll; a search box past 15 values, always for text), and a
// footer link to Advanced filters (the same conditions). Values:
// coloured labels for status / dropdown / priority, avatars and names for people with "Me" first, Checked / Unchecked, date
// periods, the most frequent text and number values (numbers: "Range…" opens Advanced filters), Blank everywhere. Several values
// in a column match any of them; columns combine (all of them). Choices apply at once and write the board's ONE filter
// (FilterValues.setSelection); conditions the panel can't show stay and are listed as "+ N advanced conditions".
// Counts: FilterValues.countSource — computed here only for a completely loaded board; otherwise from the server
// (GET /boards/:id/records/facets, at most 8 columns per request, the columns in view first, debounced, latest answer wins),
// or none while the board is still arriving. Never counts of part of a board.
class QuickFilters {
  static SEARCH_FROM = 15;      // a value list gets a search box past this many values
  static TOP = 20;              // text and number columns: the most frequent values shown
  static ASK = QuickFilters.TOP + 1; // values asked of the server per column: the top values + Blank (review 12 I1; `more` says if there are others)
  static LABEL_MAX = 120;       // a longer value is shown shortened (its full text in the tooltip); it is still chosen whole
  static DEBOUNCE_MS = 250;
  static LOCAL_MAX = 2000;      // a loaded board larger than this (scrolled to the end) still counts on the server, when it can
  static HIDDEN_KEY = "jarc-quick-hidden:";
  constructor(controller) {
    this.c = controller;
    this.result = null;         // { sig, total, facets: { key: { values, more } }, today, source }
    this.searches = {};         // key → text typed in that column's search box
    this.searched = {};         // key → { text, values, more } from the server (a search within values)
    // failed: the TOTAL (the panel's record count) didn't load — the only panel-level failure. A column whose counts didn't load is
    // marked in result.facets[key] = { failed: true, reason } and keeps its own "Try again"; the other columns keep their counts.
    // Per panel OPENING (kept across signature changes, e.g. while the board is still arriving; reset by open() and Try again):
    //   attempts   key → failed requests that included it
    //   retryQueue keys asked again ONCE, alone (a transient failure of a batch: a healthy companion gets its counts even when
    //              another key of that batch keeps failing)
    //   exhausted  key → reason: failed for good this opening (validation, or a second failure); never asked again automatically
    // So a key that keeps failing is in at most 2 requests per opening, unless the person chooses Try again.
    // pending: key → the request (token) asking for it; a request only releases the keys it still owns.
    this.pending = new Map(); this.failed = false; this.attempts = new Map(); this.retryQueue = []; this.exhausted = new Map(); this.token = 0; this.timer = null; this.columnsOpen = false;
    if (typeof window !== "undefined") { const again = () => { if (this.isOpen()) this.refresh(); }; window.addEventListener("jarc-board-status", again); window.addEventListener("jarc-server-view", again); }
  }
  get model() { return this.c.model; }
  get view() { return this.c.view; }
  panel() { return document.querySelector("#overlay-root .quick-filter-panel"); }
  isOpen() { return Boolean(this.panel()); }

  // ---- Columns shown ----------------------------------------------------------------------------------------------------
  hiddenSet() {
    const id = this.model.board?.id; if (!id) return new Set();
    if (!this.hidden || this.hidden.board !== id) { let list = []; try { list = JSON.parse(localStorage.getItem(QuickFilters.HIDDEN_KEY + id) || "[]"); } catch { list = []; } this.hidden = { board: id, set: new Set(Array.isArray(list) ? list : []) }; }
    return this.hidden.set;
  }
  setHidden(key, hide) { const set = this.hiddenSet(); if (hide) set.add(key); else set.delete(key); try { localStorage.setItem(QuickFilters.HIDDEN_KEY + this.model.board.id, JSON.stringify([...set])); } catch { /* remembered for this page only */ } }
  columns() { const hidden = this.hiddenSet(); return FilterValues.quickColumns(this.model).filter((c) => !hidden.has(c.key) || FilterValues.selection(this.model, c.key).length); }

  // ---- Counts -------------------------------------------------------------------------------------------------------------
  // What the counts depend on: a new signature forgets the counts (and asks again).
  signature() { const q = this.model.serverQuery(); return JSON.stringify([this.model.board?.id, q.filter, q.also, q.q, q.archived, this.model.query.trim(), BoardModel.today(), this.model.rows.length]); }
  source() {
    const m = this.model, src = FilterValues.countSource(m);
    if (src === "local" && m.rows.length > QuickFilters.LOCAL_MAX && m.storage?.canFilterOnServer && m.boardLoadState?.()?.state) return "server";
    // Search text the server doesn't take (its board search isn't available) can't be counted on the server: no counts then.
    if (src === "server" && m.query.trim() && !m.serverQuery().q) return "search";
    return src;
  }
  ensureCounts() {
    const sig = this.signature(), src = this.source();
    if (!this.result || this.result.sig !== sig || this.result.source !== src) {
      this.result = { sig, source: src, total: null, facets: {}, today: null }; this.searched = {}; this.failed = false; this.retryQueue = []; this.pending.clear();
      for (const [k, reason] of this.exhausted) this.result.facets[k] = { values: [], more: false, failed: true, reason }; // still failed: Try again asks
    }
    // A complete board: counted again on every draw (at most LOCAL_MAX records, ~50 ms for 2,000), so an edit made here or by a
    // colleague (same number of records) is never shown with older counts.
    if (src === "local") { const r = FilterValues.localFacets(this.model, this.columns().map((c) => c.key)); Object.assign(this.result, { total: r.total, facets: r.facets, today: r.today }); return; }
    if (src === "server") this.schedule();
  }
  // The columns in view (and just beyond) whose counts aren't here yet, at most 8 per request. Only real Quick filter columns: the
  // "Show" choices (data-key="") and anything else in the strip that isn't one of this.columns() are never asked for (an empty key
  // made the server refuse the whole request).
  wanted() {
    const panel = this.panel(), cols = this.columns(), have = this.result?.facets || {}, real = new Set(cols.map((c) => c.key).filter(Boolean));
    let inView = [...real];
    const strip = panel?.querySelector(".quick-cols");
    if (strip) { const box = strip.getBoundingClientRect(); inView = [...strip.querySelectorAll(".quick-col")].filter((el) => { const r = el.getBoundingClientRect(); return r.right >= box.left - 40 && r.left <= box.right + 260; }).map((el) => el.dataset.key); }
    return [...new Set(inView)].filter((k) => k && real.has(k) && !have[k] && !this.pending.has(k) && !this.exhausted.has(k) && !this.retryQueue.includes(k)).slice(0, FilterValues.MAX_KEYS);
  }
  schedule() { clearTimeout(this.timer); this.timer = setTimeout(() => this.fetch(), QuickFilters.DEBOUNCE_MS); }
  // Why a request failed, for its columns: rate-limited (429, already asked once more by the adapter), timeout (503 / 504 / no answer
  // in time), network (offline), validation (400: never asked again automatically), other.
  static failureReason(error) {
    const C = (typeof StorageError !== "undefined" && StorageError.CODES) || {};
    switch (error?.code) {
      case C.RATE_LIMITED: return "rate-limited";
      case C.SERVICE_UNAVAILABLE: return "timeout";
      case C.OFFLINE: return "network";
      case C.VALIDATION_ERROR: return "validation";
      default: return "other";
    }
  }
  // Transient failures are asked again once, automatically, through the adapter's usual budget and in-flight queue. Not
  // rate-limited (the adapter already asked again after a 429) and never validation.
  static AUTO_RETRY = Object.freeze(new Set(["timeout", "network"]));
  async fetch() {
    if (!this.isOpen() || this.source() !== "server") return;
    let ask;
    // A key waiting for its one automatic retry goes first, alone.
    const queued = this.retryQueue.find((k) => !this.pending.has(k) && !this.result.facets[k]);
    if (queued) { this.retryQueue = this.retryQueue.filter((k) => k !== queued); ask = [queued]; }
    else {
      const keys = this.wanted(); if (!keys.length && (this.result.total !== null || this.failed)) return; // the total failed: wait for Try again
      // Only the total is missing: any real column not asked yet (never one that failed or is being asked); none left → stop.
      ask = keys.length ? keys : this.columns().map((c) => c.key).filter((k) => k && !this.result.facets[k] && !this.pending.has(k) && !this.exhausted.has(k) && !this.retryQueue.includes(k)).slice(0, 1);
      if (!ask.length) { if (this.result.total === null && this.exhausted.size) { this.failed = true; this.refresh(); } return; }
    }
    const token = ++this.token, sig = this.result.sig, q = this.model.serverQuery();
    ask.forEach((k) => this.pending.set(k, token)); this.refresh();
    try {
      const r = await this.model.storage.adapter.facets(this.model.board.id, { keys: ask, filter: q.filter, also: q.also, q: q.q, archived: q.archived, limit: QuickFilters.ASK });
      if (!this.result || this.result.sig !== sig) return; // the conditions changed meanwhile: this answer is for other conditions
      this.result.total = r.total; this.result.today = r.today; Object.assign(this.result.facets, r.facets); this.failed = false;
    } catch (error) {
      // Counted for this opening whatever happened to the conditions meanwhile, so a changing signature can't re-ask a failing key.
      const reason = QuickFilters.failureReason(error), again = [];
      for (const k of ask) {
        const n = (this.attempts.get(k) || 0) + 1; this.attempts.set(k, n);
        // Transient kinds, and a 400 on a batch (one column may be gone, e.g. deleted meanwhile): each key asked once more ALONE, so the
        // healthy ones get their counts. A 400 on a key asked alone is final.
        if ((QuickFilters.AUTO_RETRY.has(reason) || (reason === "validation" && ask.length > 1)) && n === 1) again.push(k); else this.exhausted.set(k, reason);
      }
      if (!this.result || this.result.sig !== sig) { this.retryQueue.push(...again); return; }
      if (error?.details?.reason === "restricted-filter") this.model.noteRefusedFilter?.(this.model.board.id, error.details.field);
      // Only the columns of THIS request failed; every other column keeps its counts. The panel-level note is for the total only.
      for (const k of ask) if (this.exhausted.has(k)) this.result.facets[k] = { values: [], more: false, failed: true, reason }; else delete this.result.facets[k];
      this.retryQueue.push(...again.filter((k) => !this.retryQueue.includes(k)));
      if (this.result.total === null && !this.retryQueue.length && !this.wanted().length) this.failed = true;
    } finally { ask.forEach((k) => { if (this.pending.get(k) === token) this.pending.delete(k); }); }
    // Scheduling continues after a failure: queued retries and the other columns in view (never failed or pending ones).
    if (this.isOpen()) { this.refresh(); if (token === this.token && (this.retryQueue.length || this.wanted().length)) this.schedule(); }
  }
  // A search within one column's values on the server (text past the top values).
  async searchServer(key, text) {
    const sig = this.result?.sig, q = this.model.serverQuery();
    try {
      const r = await this.model.storage.adapter.facets(this.model.board.id, { keys: [key], filter: q.filter, also: q.also, q: q.q, archived: q.archived, search: text, limit: 50 });
      if (this.result?.sig !== sig || (this.searches[key] || "") !== text) return;
      this.searched[key] = { text, ...r.facets[key] };
    } catch { this.searched[key] = { text, values: [], more: false, failed: true }; }
    if (this.isOpen()) this.refresh();
  }

  // ---- Rendering ---------------------------------------------------------------------------------------------------------
  esc(v) { return this.view.escape(v); }
  attr(v) { return this.view.attr(v); }
  // A value not among those returned: 0 when the server returned every value; unknown (null) when there were more.
  // A truncated entry (a value over 500 characters) is the one with the same beginning AND the same hash: two long values that
  // begin alike are two entries with their own counts, never one merged count.
  static same(x, value, truncated, hash) { return x.value === value && Boolean(x.truncated) === truncated && (!truncated || (x.hash ?? null) === (hash ?? null)); }
  countOf(key, value, truncated = false, hash = null) { const f = this.result?.facets?.[key]; if (!f || f.failed) return null; const hit = f.values.find((x) => QuickFilters.same(x, value, truncated, hash)); return hit ? hit.count : f.more ? null : 0; }
  shortLabel(text) { const t = String(text); return t.length > QuickFilters.LABEL_MAX ? `${t.slice(0, QuickFilters.LABEL_MAX)}…` : t; }
  // The values a column offers, as [{ value, label (HTML), text (for search) }].
  choices(column) {
    const m = this.model, v = this.view, facet = this.result?.facets?.[column.key], chosen = FilterValues.selection(m, column.key);
    const seen = new Set(), list = [];
    const add = (value, label, text, truncated = false, hash = null) => { const id = truncated ? `\u0001${hash ?? ""}\u0001${value}` : value; if (seen.has(id)) return; seen.add(id); list.push({ value, label, text: String(text ?? value), truncated, hash }); };
    const dot = (tone = "", color = "") => `<span class="quick-dot${tone ? "" : " is-neutral"}"${tone ? ` data-tone="${this.attr(tone)}"` : ""}${color ? ` style="--tone:${this.attr(color)}"` : ""} aria-hidden="true"></span>`;
    const blank = () => add("", `${dot()}<span class="quick-blank">Blank</span>`, "Blank");
    const facetValues = (facet?.values || []).map((x) => x.value);
    switch (column.type) {
      case "status": case "priority": case "dropdown":
        for (const o of [...m.effectiveOptions(column), ...facetValues.filter((x) => x !== ""), ...chosen.filter((x) => x !== "")]) { const color = m.optionColor?.(column, o) || ""; add(o, `${dot(v.tone?.(o) || "gray", /^#[0-9a-f]{3,8}$/i.test(color) ? color : "")}<span class="quick-text">${this.esc(o)}</span>`, o); }
        blank(); break;
      case "owner": {
        const me = m.me, person = (id) => (id === "@me" ? "Me" : m.personLabel(id));
        add("@me", `<span class="person-avatar" aria-hidden="true">Me</span> Me <small class="menu-hint">whoever is viewing</small>`, "Me");
        const ids = [...facetValues.filter((x) => x && x !== me), ...chosen.filter((x) => x !== "@me" && x !== "")];
        if (this.searches[column.key]) for (const [id] of m.people || []) if (id !== me) ids.push(id);
        for (const id of ids) add(id, `<span class="person-avatar" aria-hidden="true">${this.esc(v.initials(person(id)))}</span> ${this.esc(person(id))}`, person(id));
        if (chosen.includes(me) && me) add(me, `<span class="person-avatar" aria-hidden="true">${this.esc(v.initials(person(me)))}</span> ${this.esc(person(me))}`, person(me));
        blank(); break;
      }
      case "checkbox": add("true", `<span class="quick-box is-checked" aria-hidden="true">&#10003;</span> Checked`, "Checked"); add("false", `<span class="quick-box" aria-hidden="true"></span> Unchecked`, "Unchecked"); break;
      case "date": for (const p of FilterValues.DATE_BUCKETS) add(p, `${dot()}<span class="quick-text">${this.esc(FilterValues.BUCKET_LABELS[p])}</span>`, FilterValues.BUCKET_LABELS[p]); blank(); break;
      case "group": for (const g of m.board.groups || []) add(g, `<span class="group-dot" style="background:${v.cssColor(m.groupColor?.(g))}" aria-hidden="true"></span> ${this.esc(g)}`, g); add("", `<span class="quick-blank">No group</span>`, "No group"); break;
      default: {
        // A value longer than the server returns whole (truncated: over 500 characters, more than any filter can name) is shown
        // with its count but can't be chosen here (Advanced filters → contains finds it).
        const searched = this.searched[column.key];
        const source = searched && searched.text === (this.searches[column.key] || "") ? searched.values : facet?.values || [];
        const top = this.searches[column.key] ? source : source.filter((x) => x.value !== "").slice(0, QuickFilters.TOP);
        for (const x of [...top, ...chosen.map((value) => ({ value }))]) if (x.value !== "") add(x.value, `${dot()}<span class="quick-text">${this.esc(this.shortLabel(x.value))}</span>${x.truncated ? '<small class="menu-hint"> (long text)</small>' : ""}`, x.value, Boolean(x.truncated), x.truncated ? x.hash ?? null : null);
        blank();
      }
    }
    return list;
  }
  countText(key, value, truncated = false, hash = null) {
    const src = this.result?.source, searched = this.searched[key];
    if (src === "refused" || src === "search") return "";
    if (searched && searched.text === (this.searches[key] || "") && searched.values) { const hit = searched.values.find((x) => QuickFilters.same(x, value, truncated, hash)); if (hit) return hit.count.toLocaleString(); }
    if (this.result?.facets?.[key]?.failed) return "";
    if (this.pending.has(key) || !this.result?.facets?.[key]) return src === "pending" || src === "server" ? "…" : "";
    if (key === this.model.ownerColumn?.key && value === "@me") { const n = this.countOf(key, this.model.me); return (n ?? 0).toLocaleString(); }
    const n = this.countOf(key, value, truncated, hash);
    return n === null ? "" : n.toLocaleString();
  }
  columnHtml(column, editable, first = false) {
    const m = this.model, chosen = FilterValues.selection(m, column.key), text = (this.searches[column.key] || "").trim().toLowerCase();
    let list = this.choices(column);
    const searchable = list.length > QuickFilters.SEARCH_FROM || ["text", "email", "phone", "link", "number", "owner"].includes(column.type);
    if (text) list = list.filter((x) => x.text.toLowerCase().includes(text) || chosen.includes(x.value));
    const facet = this.result?.facets?.[column.key], more = facet?.more && !text;
    const items = list.map((x, j) => {
      const on = !x.truncated && (chosen.includes(x.value) || (x.value === "@me" && chosen.includes("@me"))), n = this.countText(column.key, x.value, x.truncated, x.hash), zero = n === "0" && !on;
      const long = ` title="${this.attr(x.truncated ? `${this.shortLabel(x.text)} — too long to choose here: use Advanced filters (contains)` : x.text)}"`;
      const off = !editable || x.truncated;
      return `<button type="button" role="checkbox" aria-checked="${on}" class="quick-value${on ? " is-on" : ""}${zero ? " is-zero" : ""}${x.truncated ? " is-truncated" : ""}"${first && !j && !x.truncated && !editable ? " autofocus" : ""}${long} data-action="qf-value" data-key="${this.attr(column.key)}" data-value="${this.attr(x.value)}"${off ? ' disabled aria-disabled="true"' : ""}><span class="quick-value-label">${x.label}</span><span class="quick-count" aria-label="${n ? `${n} records` : ""}">${this.esc(n)}</span></button>`;
    }).join("");
    const label = this.esc(column.label || column.key);
    return `<section class="quick-col" data-key="${this.attr(column.key)}" aria-label="${this.attr(column.label || column.key)}">
      <header class="quick-col-head"><strong>${label}</strong>${chosen.length && editable ? `<button type="button" class="icon-button quick-col-clear" data-action="qf-clear" data-key="${this.attr(column.key)}" aria-label="Clear ${this.attr(column.label || column.key)}" title="Clear">${icon("close")}</button>` : ""}</header>
      ${searchable ? `<input type="search" class="quick-search" data-action="qf-search" data-key="${this.attr(column.key)}" value="${this.attr(this.searches[column.key] || "")}" placeholder="Search ${this.attr(column.label || column.key)}" aria-label="Search ${this.attr(column.label || column.key)} values" maxlength="100">` : ""}
      <div class="quick-values" role="group" aria-label="${this.attr(column.label || column.key)} values">${items || '<p class="menu-note">No values.</p>'}</div>
      ${facet?.failed ? `<p class="menu-note quick-failed" role="note">Couldn't load · <button type="button" class="link-button" data-action="qf-retry-col" data-key="${this.attr(column.key)}">Try again</button></p>` : ""}
      ${more ? `<p class="menu-note quick-more">More values: search to find one.</p>` : ""}
      ${column.type === "number" ? `<button type="button" class="button secondary small quick-range" data-action="qf-range" data-key="${this.attr(column.key)}">Range…</button>` : ""}
    </section>`;
  }
  // The Show choice (All / My records / Due soon / Recently updated): a compact segmented control in the header. Not a column: no
  // data-key, never among the columns asked for counts. (quick-col-show is kept as a hook for existing checks.)
  showHtml(editable) {
    const m = this.model, show = m.quickShow ?? m.quickFilter;
    const opts = [["all", "All records"], ["mine", "My records"], ["due", "Due soon"], ["recent", "Recently updated"]].filter(([v]) => v === "all" || v === "recent" || (v === "mine" ? m.ownerColumn : m.dueColumn?.()));
    // Focus starts here, on the chosen Show option (the panel's first column), as it started in the Filter menu before T2: the arrow
    // keys then move through the choices (review 12: phase8-ui no longer moves focus itself).
    return `<div class="quick-show quick-col-show" role="radiogroup" aria-label="Show">${opts.map(([v, t]) => `<button type="button" role="radio" aria-checked="${show === v}" class="quick-show-option${show === v ? " is-on" : ""}"${show === v && editable ? " autofocus" : ""} data-action="qf-show" data-value="${v}"${editable ? "" : ' disabled aria-disabled="true"'}>${t}</button>`).join("")}</div>`;
  }
  // "Showing X of Y records" ("Showing all of Y records" when nothing narrows them): the panel header here and in Advanced filters.
  // result: this panel's counts (null from Advanced filters: then the board's own total).
  static showingText(m, result = null, server = Boolean(m.serverView)) {
    const src = result?.source, loadTotal = m.boardLoadState?.()?.total;
    // The board is still arriving and nothing counts it on the server: its total isn't known yet (never "all of 0").
    if (!server && (m.boardLoadState?.()?.state || "full") !== "full") return "Loading records…";
    const all = server ? (Number.isFinite(loadTotal) ? loadTotal : null) : m.rows.filter((r) => (m.showArchived ? r.archived : !r.archived)).length;
    const shown = server ? (Number.isFinite(result?.total) && src === "server" ? result.total : Number.isFinite(m.serverView?.total) ? m.serverView.total : null) : (m.visibleRows?.length ?? 0);
    if (shown === null) return "Counting records…";
    if (all === null) return `${shown.toLocaleString()} record${shown === 1 ? "" : "s"} match`;
    return shown === all ? `Showing all of ${all.toLocaleString()} record${all === 1 ? "" : "s"}` : `Showing ${shown.toLocaleString()} of ${all.toLocaleString()} records`;
  }
  headHtml() {
    const m = this.model, src = this.result?.source, server = src === "server" || src === "search" || (src === "pending" && m.serverView);
    let count = QuickFilters.showingText(m, this.result, Boolean(server));
    if (src === "refused") count = "Counts aren't shown: this view uses a column you can't open.";
    const notes = [];
    if (src === "pending") notes.push("Counts appear once the board has loaded.");
    if (src === "search") notes.push("Counts aren't shown while searching a board this large: the search covers the loaded records only.");
    if (this.failed && this.result?.total === null) notes.push(`Counts didn't load. <button type="button" class="link-button" data-action="qf-retry">Try again</button>`);
    const q = m.quickProjection || { advanced: 0, readOnly: false }, adv = Math.max(0, q.readOnly ? q.advanced : FilterValues.advancedCount(m));
    const more = adv ? `<button type="button" class="quick-chip quick-chip-advanced" data-action="view-filter">${q.readOnly ? `${adv} condition${adv === 1 ? "" : "s"} joined by “any of these”` : `+ ${adv} advanced condition${adv === 1 ? "" : "s"}`} · Edit in advanced</button>` : "";
    const any = (m.filterConditionCount ?? 0) > 0 || m.status !== "All" || m.quickFilter !== "all" || Boolean(m.personFilter);
    // The saved-view action: offered on a view this person may change, usable once there is something to save.
    // Always shown (as in the reference layout); usable only on a saved view this person may change, once there is something to
    // save. The tooltip says why it can't be used.
    const canManage = Boolean(m.activeView && m.canManageView?.(m.activeView)), canSave = canManage && Boolean(m.viewChanged);
    const whyNot = !m.activeView ? "Open a saved view to save these filters to it" : !canManage ? "You can't change this view" : "Nothing to save";
    return `<div class="quick-filter-head">
      <div class="quick-filter-title"><strong>Quick filters</strong><small class="quick-filter-count" role="status" aria-live="polite">${this.esc(count)}</small></div>
      <div class="quick-filter-actions">
        ${this.showHtml(m.quickEditable !== false)}
        <button type="button" class="link-button quick-head-action" data-action="qf-clear-all"${any ? "" : ' disabled aria-disabled="true"'}>Clear all</button>
        <button type="button" class="button secondary small quick-save" data-action="save-active-view"${canSave ? "" : ` disabled aria-disabled="true" title="${this.attr(whyNot)}"`}>Save to this view</button>
        <button type="button" class="icon-button" data-action="close-overlay" aria-label="Close">${icon("close")}</button>
      </div></div>
      ${more ? `<div class="quick-chips">${more}</div>` : ""}
      ${q.readOnly ? `<p class="menu-note" role="note">These conditions match any of them, so they can only be changed in Advanced filters.</p>` : ""}
      ${notes.map((n) => `<p class="menu-note quick-note" role="note">${n}</p>`).join("")}`;
  }
  chooserHtml() {
    if (!this.columnsOpen) return "";
    const hidden = this.hiddenSet();
    return `<div class="quick-chooser" role="group" aria-label="Columns in quick filters">${FilterValues.quickColumns(this.model).map((c) => `<label class="quick-chooser-item"><input type="checkbox" data-action="qf-column-toggle" data-key="${this.attr(c.key)}" ${hidden.has(c.key) ? "" : "checked"}> ${this.esc(c.label || c.key)}</label>`).join("")}</div>`;
  }
  html() {
    const m = this.model, editable = m.quickEditable !== false;
    const cols = this.columns();
    // Focus starts on the chosen Show option (enhanceOverlay focuses [autofocus]); read-only, on the first column's first value.
    return `${this.headHtml()}<div class="quick-section-head"><strong>All columns</strong><button type="button" class="link-button" data-action="qf-columns" aria-expanded="${this.columnsOpen}">${icon("columns")} Choose columns</button></div>${this.chooserHtml()}
      <div class="quick-cols-wrap"><button type="button" class="quick-step" data-action="qf-step" data-dir="-1" aria-label="Scroll columns left" title="Scroll left">‹</button><div class="quick-cols">${cols.map((c, i) => this.columnHtml(c, editable, i === 0)).join("") || '<p class="menu-note">No columns to filter here.</p>'}</div><button type="button" class="quick-step" data-action="qf-step" data-dir="1" aria-label="Scroll columns right" title="Scroll right">›</button></div>
      <div class="quick-filter-foot"><button type="button" class="link-button quick-switch" data-action="view-filter">Switch to advanced filters</button></div>`;
  }
  open() {
    if (this.result?.source === "server") this.result = null; // each opening asks the server again (its cache keeps that cheap)
    this.attempts.clear(); this.exhausted.clear(); this.retryQueue = []; // a new opening: failed columns are asked again
    this.ensureCounts();
    document.querySelector("#overlay-root").innerHTML = `<div class="popover toolbar-menu-popover quick-filter-panel" role="dialog" aria-label="Quick filters">${this.html()}</div>`;
    this.place(this.panel());
    if (typeof window !== "undefined" && !this.onResize) { this.onResize = () => { if (this.isOpen()) this.place(this.panel()); else { window.removeEventListener("resize", this.onResize); this.onResize = null; } }; window.addEventListener("resize", this.onResize); }
    if (this.result?.source === "server") this.schedule();
  }
  // Where the person is in the panel: horizontal and per-column scroll, and the focused control.
  snapshot() {
    const panel = this.panel(); if (!panel) return null;
    const strip = panel.querySelector(".quick-cols"), a = document.activeElement;
    return { x: strip?.scrollLeft || 0, ys: Object.fromEntries([...panel.querySelectorAll(".quick-col")].map((el) => [el.dataset.key, el.querySelector(".quick-values")?.scrollTop || 0])), focus: panel.contains(a) ? { action: a.dataset.action, key: a.dataset.key, value: a.dataset.value, caret: a.selectionStart } : null };
  }
  anchor() { return this.c.root?.querySelector?.('.board-tools [data-action="toolbar-menu"][data-menu="filter"]') || null; }
  // Under the Filter button (as every toolbar menu is placed); a bottom sheet on phones (CSS).
  // Left-aligned to the button, shifted to stay on screen; never past the bottom (the panel's height is bounded by CSS and its
  // parts scroll inside). Up to 600 px wide: the full width minus 12 px margins.
  static NARROW = 600;
  place(panel) {
    if (!panel || typeof innerWidth === "undefined") return;
    const a = this.anchor(), r = a?.getBoundingClientRect?.() || { left: 12, bottom: 12 };
    if (innerWidth <= QuickFilters.NARROW) { panel.style.left = "12px"; panel.style.right = "12px"; panel.style.width = "auto"; }
    else { panel.style.width = ""; panel.style.right = "auto"; panel.style.left = Math.max(12, Math.min(r.left, innerWidth - panel.offsetWidth - 12)) + "px"; }
    panel.style.top = Math.max(12, Math.min(r.bottom + 6, innerHeight - panel.offsetHeight - 12)) + "px";
  }
  // Re-draws the open panel in place: scroll positions and the focused control stay. A board redraw that replaced the overlay
  // (after a choice) opens it again where it was.
  refresh(saved = null) {
    let panel = this.panel();
    if (!panel && saved) {
      const root = document.querySelector("#overlay-root"); if (!root) return;
      root.innerHTML = `<div class="popover toolbar-menu-popover quick-filter-panel" role="dialog" aria-modal="true" aria-label="Quick filters" data-enhanced="1"></div>`; root.dataset.open = "toolbar-filter";
      panel = this.panel();
    }
    if (!panel) return;
    this.ensureCounts();
    const state = saved || this.snapshot(), x = state.x, ys = state.ys, focus = state.focus;
    panel.innerHTML = this.html();
    this.place(panel);
    const next = panel.querySelector(".quick-cols"); if (next) next.scrollLeft = x;
    panel.querySelectorAll(".quick-col").forEach((el) => { const v = el.querySelector(".quick-values"); if (v && ys[el.dataset.key]) v.scrollTop = ys[el.dataset.key]; });
    if (focus?.action) {
      const sel = `[data-action="${focus.action}"]${focus.key !== undefined ? `[data-key="${CSS.escape(focus.key)}"]` : ""}${focus.value !== undefined ? `[data-value="${CSS.escape(focus.value)}"]` : ""}`;
      const el = panel.querySelector(sel); if (el) { el.focus(); if (focus.caret !== null && focus.caret !== undefined && el.setSelectionRange) try { el.setSelectionRange(focus.caret, focus.caret); } catch { /* not a text field */ } }
    }
    if (next && !next.dataset.watch) { next.dataset.watch = "1"; next.addEventListener("scroll", () => { this.steps(); if (this.result?.source === "server" && this.wanted().length) this.schedule(); }, { passive: true }); }
    this.steps();
  }
  // ‹ › are usable only when there is more to see that way.
  steps() {
    const strip = this.panel()?.querySelector(".quick-cols"); if (!strip) return;
    const [back, forward] = this.panel().querySelectorAll(".quick-step"), max = strip.scrollWidth - strip.clientWidth;
    if (back) back.disabled = strip.scrollLeft <= 1; if (forward) forward.disabled = strip.scrollLeft >= max - 1;
  }
  changed(error) {
    if (error) { this.view.toast(error); return; }
    const saved = this.snapshot();
    this.model.selected?.clear?.(); this.c.update(); this.refresh(saved || undefined);
  }

  // ---- Actions -------------------------------------------------------------------------------------------------------------
  onAction(action, target) {
    const m = this.model, key = target.dataset.key, value = target.dataset.value ?? "";
    switch (action) {
      // A truncated (long text) entry is never a condition: its label is only the value's beginning (the button is disabled too).
      case "qf-value": if (target.disabled || target.classList?.contains("is-truncated")) return undefined; return this.changed(FilterValues.toggle(m, key, value));
      case "qf-clear-all": m.clearAllFilters(); return this.changed("");
      case "qf-clear": return this.changed(FilterValues.setSelection(m, key, []));
      case "qf-show": { m.setQuickShow(value || "all"); const note = m.takeQuickNotice?.(); this.changed(""); if (note) this.view.toast(note); return; }
      case "qf-retry": this.failed = false; this.result = null; this.attempts.clear(); this.exhausted.clear(); this.retryQueue = []; this.ensureCounts(); this.refresh(); return;
      // One column asked again (by hand: not counted against the automatic retry). Never while it is already being asked.
      case "qf-retry-col": { if (!this.result?.facets?.[key]?.failed || this.pending.has(key)) return; delete this.result.facets[key]; this.exhausted.delete(key); this.attempts.delete(key); this.refresh(); this.schedule(); return; }
      case "qf-columns": this.columnsOpen = !this.columnsOpen; this.refresh(); return;
      case "qf-step": { const strip = this.panel()?.querySelector(".quick-cols"); if (strip) strip.scrollBy({ left: Number(target.dataset.dir || 1) * Math.max(160, strip.clientWidth - 80), behavior: "smooth" }); return; }
      case "qf-column-toggle": this.setHidden(key, !target.checked); this.refresh(); return;
      case "qf-range": {
        // Advanced filters with a "between" condition on this number column to fill in (the draft applies with Apply).
        this.view.closeOverlay();
        const draft = JSON.parse(JSON.stringify(m.viewFilter || { op: "and", rules: [] }));
        if (draft.op === "or" && ((draft.rules || []).length + (draft.groups || []).length) > 1) { this.c.filterDraft = { op: "and", rules: [{ key, cmp: "between", values: ["", ""] }], groups: [draft] }; }
        else { draft.op = "and"; draft.rules = [...(draft.rules || []), { key, cmp: "between", values: ["", ""] }]; this.c.filterDraft = draft; }
        this.view.showViewFilter(m, this.c.filterDraft, { anchor: this.c.root.querySelector(".board-tools [data-action=view-filter]") });
        return;
      }
    }
  }
  onInput(target) {
    const key = target.dataset.key; if (key === undefined) return;
    this.searches[key] = target.value.slice(0, 100);
    const column = FilterValues.quickColumns(this.model).find((c) => c.key === key), text = this.searches[key].trim();
    if (this.result?.source === "server" && text && column && ["text", "email", "phone", "link", "number"].includes(column.type)) {
      clearTimeout(this.searchTimer); this.searchTimer = setTimeout(() => this.searchServer(key, text), QuickFilters.DEBOUNCE_MS);
    }
    this.refresh();
  }
}
if (typeof window !== "undefined") window.QuickFilters = QuickFilters;
