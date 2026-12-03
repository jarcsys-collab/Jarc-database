// Advanced filters → the Value control of an "is / is not / includes / doesn't include" condition: a searchable list of the
// column's values, the chosen ones shown as removable chips. Browser script (window.FilterValuePicker); also exported for Node
// tests (module.exports).
//
// Where the suggestions come from (sourceFor):
//   values   text-like columns (Name, text, email, phone, link, …): the board's own values. A board whose records are all
//            loaded here (state "full") is read in the browser; otherwise the server is asked — GET /boards/:id/records/facets
//            ?keys=<column>&search&limit=50 (domain/record-facets.js): the same board access check (VIEWER), rate limiter,
//            one-at-a-time slot, cache and time budget as the Quick filter counts, so values beyond the loaded rows are offered
//            and nothing is ever read from a board this person can't open. Its counts are not shown.
//   options  status / priority / dropdown: the column's configured labels.
//   group    the board's groups.
//   people   the People directory this person was given (model.people) by stable ID, the name shown; "Me" = @me.
//   typed    anything else that still holds several values (a saved condition): chips and free typing, no suggestions.
// Search as you type: 250 ms debounce; the previous server request is aborted (AbortController) and every answer is checked
// against a sequence number, so a slow earlier answer never replaces a newer one. Answers are kept 15 s in memory (at most 100,
// per board + version + column + search + reader + workspace role). They are forgotten on sign-out (forget()), when another
// board's filters open, and on live changes (forgetChanges(): that board's answers on record / board changes; everything on
// workspace, member or access changes, or a resync).
// Text typed and not chosen is never dropped: reading the draft (Apply, Save, redraws) commits it (commitTyped) as an exact
// value where typing is allowed, or as the option whose label it names exactly.
// A failed request (no access, rate limit, offline) shows an error state and no values. Chosen values are kept EXACTLY (no
// trimming) in a hidden input (name="values-json") that AppController.readFilterDraft reads; a saved value that the list doesn't
// offer stays a chip until removed. Every value is written with textContent / properties, never as markup.
// Keyboard (in the search box): ↓/↑ move, Home/End, Enter chooses (never submits the form), Escape closes the list only (a
// second Escape closes the panel as before), Backspace on an empty box removes the last chip, Tab closes the list.
class FilterValuePicker {
  static DEBOUNCE = 250;
  static LIMIT = 50;        // values per request (the server allows 1–200)
  static SHOWN = 50;        // at most this many options drawn from a local list
  static SEARCH_MAX = 100;  // the server's facet search limit
  static VALUE_MAX = 500;   // the filter's value limit (domain/record-filter.js MAX.value)
  static MAX_VALUES = 100;  // values per condition (MAX.values)
  static TTL = 15000;
  static MAX_CACHE = 100;
  static LIST_CMPS = new Set(["in", "notIn", "anyToken", "noToken"]);
  static cache = new Map();
  static live = new Set();
  static ids = 0;

  // Which suggestions a condition's Value control offers; null = it has another control (or none).
  static sourceFor(column, cmp) {
    if (!FilterValuePicker.LIST_CMPS.has(cmp)) return null;
    switch (column?.type) {
      case "status": case "priority": case "dropdown": return "options";
      case "group": return "group";
      case "owner": return "people";
      case "date": return "date"; // a saved list of dates (e.g. an older "is not"): chips, typed dates checked as dates
      case "checkbox": case "files": case "connect": case "mirror": return "typed";
      case undefined: case null: return "typed";
      default: return "values";
    }
  }
  static parse(json) { try { const v = JSON.parse(json); return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; } catch { return []; } }
  static forget() { FilterValuePicker.cache.clear(); for (const p of [...FilterValuePicker.live]) p.destroy(); }
  static forgetBoard(boardId) { for (const [k, v] of FilterValuePicker.cache) if (String(v.boardId) === String(boardId)) FilterValuePicker.cache.delete(k); }
  // Live changes (AppController onChanges / resync): a board's answers go when its records or the board change; any workspace,
  // member, role or access change (or an event without a board) empties the cache, so permissions are never served stale.
  static forgetChanges(events) {
    for (const e of events || []) {
      const action = String(e?.action || "");
      if (!e?.boardId || action === "board.moved" || !/^(records?|board|group|column|view|form|integration|legacy)\./.test(action)) { FilterValuePicker.cache.clear(); return; }
      FilterValuePicker.forgetBoard(e.boardId);
    }
  }
  // Every picker in a freshly drawn Advanced filters form. Pickers of an earlier drawing are stopped (their requests aborted).
  static mountAll(form, model) {
    for (const [k, v] of FilterValuePicker.cache) if (String(v.boardId) !== String(model?.board?.id)) FilterValuePicker.cache.delete(k); // another board
    for (const p of [...FilterValuePicker.live]) if (!p.root.isConnected || (form && form.contains && !form.contains(p.root))) p.destroy();
    if (!form || typeof form.querySelectorAll !== "function") return [];
    return [...form.querySelectorAll("[data-fvp]")].filter((el) => !el.fvp).map((el) => new FilterValuePicker(el, model));
  }

  constructor(root, model) {
    this.root = root; this.model = model; root.fvp = this;
    this.key = root.dataset.key; this.cmp = root.dataset.cmp; this.source = root.dataset.fvp;
    this.column = (model?.board?.columns || []).find((c) => c.key === this.key) || null;
    this.hidden = root.querySelector('input[name="values-json"]');
    this.values = FilterValuePicker.parse(this.hidden?.value || "[]");
    this.chips = root.querySelector(".fvp-chips"); this.input = root.querySelector(".fvp-search"); this.list = root.querySelector(".fvp-list"); this.status = root.querySelector(".fvp-status");
    this.id = `fvp-${(FilterValuePicker.ids += 1)}`; this.list.id = `${this.id}-list`;
    this.input.setAttribute("aria-controls", this.list.id);
    this.items = []; this.active = -1; this.seq = 0; this.timer = null; this.controller = null; this.state = "idle"; this.more = false; this.note = "";
    this.on(this.input, "focus", () => { if (!this.quiet) this.open(); });
    this.on(this.input, "click", () => this.open());
    this.on(this.input, "input", () => { this.showError(""); this.updateHint(); this.searchSoon(); });
    this.on(this.input, "keydown", (e) => this.keydown(e));
    this.on(this.input, "blur", () => setTimeout(() => { if (!this.root.contains(document.activeElement)) this.close(); }, 0));
    this.on(this.root.querySelector(".fvp-box"), "mousedown", (e) => { if (e.target === e.currentTarget || e.target === this.chips) { e.preventDefault(); this.input.focus(); } });
    this.on(this.list, "mousedown", (e) => e.preventDefault()); // keeps the focus (and the list) in the search box
    this.on(this.list, "click", (e) => { const li = e.target.closest?.("[data-index]"); if (li) this.choose(Number(li.dataset.index)); else if (e.target.closest?.("[data-retry]")) this.load(); });
    this.reflow = () => { if (!this.root.isConnected) this.destroy(); else this.place(); };
    this.drawChips();
    FilterValuePicker.live.add(this);
  }
  on(el, type, fn) { el?.addEventListener(type, fn); }
  // Focus for a refused Apply: the box gets the focus but the list stays closed, so the row's reason stays in view. Typing,
  // ↓ or a click opens the list as usual.
  focusQuietly() { this.close(); this.quiet = true; try { this.input.focus(); } finally { this.quiet = false; } }
  destroy() { this.close(); clearTimeout(this.timer); this.controller?.abort(); FilterValuePicker.live.delete(this); if (this.root) this.root.fvp = null; }

  // ---- Values -----------------------------------------------------------------------------------------------------------
  label(v) {
    if (v === "") return "(empty)";
    if (v === "@me") return "Me (whoever is viewing)";
    // A People value that isn't a user ID (an older or migrated name) shows as it is, as the table and the old editor did.
    if (this.source === "people" && /^user:[0-9a-f]{24}$/.test(v)) { const p = this.model?.people?.get?.(v); return p?.displayName || (this.model?.peopleLoaded ? "Unknown person" : "…"); }
    return v;
  }
  // The text typed and not chosen, committed before the draft is applied (never silently dropped). → { ok, error? }
  //   values / typed  the exact text (spaces kept), as "Use “…”" does; refused past the value or count limits
  //   options / group one label (or stored value) it names exactly, ignoring case; anything else is refused
  //   people          exactly one person whose name or email it names exactly, or "me" (never a guessed ID); a search text is
  //                   never turned into a legacy-name condition
  //   date            a real date as YYYY-MM-DD
  // Only spaces typed is refused (never a filter on spaces by accident, never silently ignored); a saved value with spaces is a
  // chip and is never touched here.
  // A refusal leaves the text in the box and returns the reason, so Apply stops with the row marked.
  commitTyped() {
    const text = this.text(); if (!text) return { ok: true };
    if (!text.trim()) return { ok: false, error: "Only spaces typed: clear the box or enter a value." };
    let value = null, error = "";
    if (["values", "typed"].includes(this.source)) value = text;
    else if (this.source === "date") {
      const t = text.trim(), d = /^\d{4}-\d{2}-\d{2}$/.test(t) ? new Date(`${t}T00:00:00Z`) : null;
      if (d && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === t) value = t; else error = `“${t}” isn't a date: enter it as YYYY-MM-DD (for example 2026-12-31).`;
    } else {
      const t = text.trim().toLowerCase(), all = this.localItems("").filter((x) => x.value !== "" && !x.typed);
      const hits = all.filter((x) => x.label.toLowerCase() === t || x.value.toLowerCase() === t || String(x.hint || "").toLowerCase() === t || (x.value === "@me" && t === "me"));
      if (hits.length === 1) value = hits[0].value;
      else error = this.source === "people" ? (hits.length ? `More than one person matches “${text.trim()}”: choose one from the list.` : `No one in the directory matches “${text.trim()}”: choose a person from the list.`)
        : `“${text.trim()}” isn't one of this column's ${this.source === "group" ? "groups" : "choices"}: choose from the list.`;
    }
    if (!error && value.length > FilterValuePicker.VALUE_MAX) error = `A value can be at most ${FilterValuePicker.VALUE_MAX} characters.`;
    if (!error && !this.has(value) && this.values.length >= FilterValuePicker.MAX_VALUES) error = `A condition can have at most ${FilterValuePicker.MAX_VALUES} values.`;
    if (error) return { ok: false, error };
    if (!this.has(value)) { this.values = [...this.values, value]; this.save(); }
    this.input.value = ""; this.drawChips();
    return { ok: true };
  }
  save() { if (this.hidden) this.hidden.value = JSON.stringify(this.values); }
  has(v) { return this.values.includes(v); }
  toggle(v) {
    if (this.has(v)) this.values = this.values.filter((x) => x !== v);
    else {
      if (this.values.length >= FilterValuePicker.MAX_VALUES) { this.say(`A condition can have at most ${FilterValuePicker.MAX_VALUES} values.`); return; }
      if (v.length > FilterValuePicker.VALUE_MAX) { this.say(`A value can be at most ${FilterValuePicker.VALUE_MAX} characters.`); return; }
      this.values = [...this.values, v];
    }
    this.save(); this.drawChips(); this.say(`${this.has(v) ? "Added" : "Removed"} ${this.label(v)}. ${this.values.length} chosen.`);
  }
  say(text) { if (this.status) this.status.textContent = text; }
  drawChips() {
    const box = this.chips; if (!box) return;
    box.replaceChildren();
    this.values.forEach((v, i) => {
      const chip = document.createElement("span"); chip.className = "fvp-chip"; chip.setAttribute("role", "listitem"); chip.dataset.index = String(i);
      const text = document.createElement("span"); text.className = "fvp-chip-text"; text.textContent = this.label(v); text.title = v === this.label(v) ? v : `${this.label(v)} (${v})`;
      const x = document.createElement("button"); x.type = "button"; x.className = "fvp-chip-remove"; x.textContent = "×"; x.setAttribute("aria-label", `Remove ${this.label(v)}`);
      x.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); this.values = this.values.filter((_, j) => j !== i); this.save(); this.drawChips(); if (this.isOpen()) this.drawList(); this.input.focus(); this.say(`Removed ${this.label(v)}. ${this.values.length} chosen.`); });
      chip.append(text, x); box.append(chip);
    });
    this.input.placeholder = this.values.length ? "Add more…" : this.source === "typed" ? "Type a value, then Enter" : this.source === "date" ? "Type a date (YYYY-MM-DD), then Enter" : "Search or choose values";
    this.updateHint();
  }
  // Nothing chosen (and nothing typed): said on the row, so leaving the condition out on Apply is never a surprise, and never
  // read as "is empty". A saved "(empty)" is a chosen value, so it never shows this.
  updateHint() {
    let hint = this.root.querySelector(".fvp-removal");
    if (!hint) { hint = document.createElement("p"); hint.className = "fvp-removal"; this.root.append(hint); }
    // Anything typed, even only spaces, hides it: spaces get their own reason on Apply, never both messages at once.
    const none = !this.values.length && !this.text();
    hint.hidden = !none; hint.textContent = none ? "No value chosen: this condition will be removed when you apply." : "";
  }
  // A refused typed value (Apply): shown on the row until the text changes.
  showError(text) {
    let el = this.root.querySelector(".fvp-error-text");
    if (!el) { el = document.createElement("p"); el.className = "fvp-error-text"; el.setAttribute("role", "alert"); el.id = `${this.id}-error`; this.root.append(el); }
    el.textContent = text || ""; el.hidden = !text;
    this.root.classList.toggle("is-invalid", Boolean(text));
    if (text) { this.input.setAttribute("aria-invalid", "true"); this.input.setAttribute("aria-describedby", el.id); } else { this.input.removeAttribute("aria-invalid"); this.input.removeAttribute("aria-describedby"); }
  }

  // ---- List ---------------------------------------------------------------------------------------------------------------
  isOpen() { return !this.list.hidden; }
  open() {
    if (this.isOpen()) return;
    this.list.hidden = false; this.input.setAttribute("aria-expanded", "true");
    window.addEventListener("resize", this.reflow); document.addEventListener("scroll", this.reflow, true);
    this.load();
  }
  close() {
    if (!this.list || this.list.hidden) return;
    this.list.hidden = true; this.input.setAttribute("aria-expanded", "false"); this.input.removeAttribute("aria-activedescendant"); this.active = -1;
    window.removeEventListener("resize", this.reflow); document.removeEventListener("scroll", this.reflow, true);
    clearTimeout(this.timer); this.controller?.abort(); this.controller = null;
  }
  searchSoon() { if (!this.isOpen()) this.open(); clearTimeout(this.timer); this.timer = setTimeout(() => this.load(), FilterValuePicker.DEBOUNCE); }
  text() { return String(this.input.value || ""); }

  // The board's values for the search text: in the browser when every record is here, otherwise from the server.
  valueMode() {
    const m = this.model, state = m?.boardLoadState?.()?.state || "full";
    if (state === "full") return "local";
    if (m?.storage?.canFilterOnServer && typeof m.storage.adapter?.facets === "function") return "server";
    return "partial";
  }
  async load() {
    const seq = (this.seq += 1), text = this.text();
    clearTimeout(this.timer); this.controller?.abort(); this.controller = null;
    this.more = false; this.note = "";
    if (this.source !== "values") { this.items = this.localItems(text); this.state = "ready"; return this.drawList(); }
    const mode = this.valueMode();
    if (mode !== "server") { this.items = this.localItems(text); this.note = mode === "partial" ? "From the records loaded so far." : ""; this.state = "ready"; return this.drawList(); }
    const search = text.trim().slice(0, FilterValuePicker.SEARCH_MAX);
    if (text.trim().length > FilterValuePicker.SEARCH_MAX) { this.items = this.withTyped([], text); this.state = "ready"; this.note = "Search uses the first 100 characters; the full text can still be added."; return this.drawList(); }
    const m = this.model, board = m.board, cacheKey = JSON.stringify([board.id, board.version ?? null, this.key, search, m.me ?? null, m.workspace?.role ?? null]);
    const hit = FilterValuePicker.cache.get(cacheKey);
    if (hit && Date.now() - hit.at < FilterValuePicker.TTL) { this.fromAnswer(hit.facet, text); return this.drawList(); }
    this.state = "loading"; this.items = []; this.drawList();
    const controller = typeof AbortController === "function" ? new AbortController() : null; this.controller = controller;
    try {
      const r = await m.storage.adapter.facets(board.id, { keys: [this.key], search: search || null, limit: FilterValuePicker.LIMIT, signal: controller?.signal });
      if (seq !== this.seq || !this.isOpen()) return;
      const facet = r?.facets?.[this.key];
      if (!facet || facet.failed || !Array.isArray(facet.values)) throw new Error("no values");
      const clean = { values: facet.values.filter((x) => x && typeof x.value === "string").map((x) => ({ value: x.value, truncated: Boolean(x.truncated) })), more: Boolean(facet.more) };
      FilterValuePicker.cache.set(cacheKey, { at: Date.now(), boardId: board.id, facet: clean });
      while (FilterValuePicker.cache.size > FilterValuePicker.MAX_CACHE) FilterValuePicker.cache.delete(FilterValuePicker.cache.keys().next().value);
      this.fromAnswer(clean, text);
    } catch (error) {
      if (seq !== this.seq || error?.name === "AbortError" || controller?.signal?.aborted) return;
      this.items = []; this.state = "error"; // no values, no counts, no detail from the server
    } finally { if (this.controller === controller) this.controller = null; }
    if (seq === this.seq && this.isOpen()) this.drawList();
  }
  fromAnswer(facet, text) {
    this.items = this.withTyped(facet.values.map((x) => ({ value: x.value, label: x.value === "" ? "(empty)" : x.value, disabled: x.truncated })), text);
    this.more = facet.more; this.state = "ready";
  }
  // The text typed, offered as an exact value when the list doesn't hold it (a value the first page doesn't show, or a new one).
  withTyped(items, text) {
    if (this.source === "date" && /^\d{4}-\d{2}-\d{2}$/.test(text.trim()) && !items.some((x) => x.value === text.trim())) return [{ value: text.trim(), label: `Use “${text.trim()}”`, typed: true }, ...items];
    if (!["values", "typed"].includes(this.source) || !text.trim() || items.some((x) => x.value === text && !x.disabled)) return items;
    if (text.length > FilterValuePicker.VALUE_MAX) return items;
    return [{ value: text, label: `Use “${text}”`, typed: true }, ...items];
  }
  localItems(text) {
    const m = this.model, c = this.column, needle = text.trim().toLowerCase();
    let all = [];
    if (this.source === "options") all = (c?.options || []).map((o) => String(o)).map((o) => ({ value: o, label: o }));
    else if (this.source === "group") all = (m?.board?.groups || []).map((g) => String(typeof g === "string" ? g : g?.name ?? "")).filter(Boolean).map((g) => ({ value: g, label: g }));
    else if (this.source === "people") all = [{ value: "@me", label: "Me (whoever is viewing)" }, ...[...(m?.people?.entries?.() || [])].map(([id, p]) => ({ value: String(id), label: p?.displayName || String(id), hint: p?.email || "" }))];
    else if (this.source === "values") {
      const n = new Map();
      for (const row of m?.rows || []) {
        if (row?.archived) continue;
        const raw = row?.[this.key], list = Array.isArray(raw) ? (raw.length ? raw : [""]) : [raw];
        for (const v of new Set(list.map((x) => (x === null || x === undefined ? "" : typeof x === "boolean" ? String(x) : String(x))))) n.set(v, (n.get(v) || 0) + 1);
      }
      all = [...n].sort((a, b) => (b[0] === "") - (a[0] === "") || b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([v]) => ({ value: v, label: v === "" ? "(empty)" : v, disabled: v.length > FilterValuePicker.VALUE_MAX }));
    }
    if (this.source !== "values" && this.source !== "typed") all = [{ value: "", label: "(empty)" }, ...all];
    let hits = needle ? all.filter((x) => x.value !== "" && (x.label.toLowerCase().includes(needle) || String(x.hint || "").toLowerCase().includes(needle) || x.value.toLowerCase().includes(needle))) : all;
    if (this.source === "values" && needle) hits = all.filter((x) => x.value.toLowerCase().includes(needle));
    if (hits.length > FilterValuePicker.SHOWN) { this.more = true; hits = hits.slice(0, FilterValuePicker.SHOWN); }
    return this.withTyped(hits, text);
  }
  drawList() {
    const list = this.list; if (!list || list.hidden) return;
    list.replaceChildren(); list.setAttribute("aria-busy", this.state === "loading" ? "true" : "false");
    const note = (cls, text) => { const p = document.createElement("div"); p.className = `fvp-note ${cls}`; p.setAttribute("role", "presentation"); p.textContent = text; list.append(p); return p; };
    if (this.state === "loading") { note("fvp-loading", "Loading values…"); this.say("Loading values…"); this.place(); return; }
    if (this.state === "error") {
      const p = note("fvp-error", "Values couldn't be loaded. ");
      const retry = document.createElement("button"); retry.type = "button"; retry.className = "link-button fvp-retry"; retry.dataset.retry = "1"; retry.textContent = "Try again"; p.append(retry);
      this.say("Values couldn't be loaded."); this.place(); return;
    }
    this.items.forEach((x, i) => {
      const li = document.createElement("div"); li.className = `fvp-option${x.typed ? " is-typed" : ""}${x.disabled ? " is-disabled" : ""}`; li.id = `${this.id}-opt-${i}`;
      li.setAttribute("role", "option"); li.setAttribute("aria-selected", String(this.has(x.value))); li.dataset.index = String(i);
      if (x.disabled) { li.setAttribute("aria-disabled", "true"); li.title = "Too long to filter on"; }
      const box = document.createElement("span"); box.className = "fvp-check"; box.setAttribute("aria-hidden", "true"); box.textContent = this.has(x.value) ? "✓" : "";
      const text = document.createElement("span"); text.className = "fvp-option-text"; text.textContent = x.label; if (!x.typed) text.title = x.label;
      li.append(box, text);
      if (x.hint) { const h = document.createElement("small"); h.className = "fvp-hint"; h.textContent = x.hint; li.append(h); }
      list.append(li);
    });
    if (!this.items.length) note("fvp-empty", this.text().trim() ? "No matching values." : "No values yet.");
    if (this.more) note("fvp-more", "More values exist: type to narrow the list.");
    if (this.note) note("fvp-more", this.note);
    if (this.active >= this.items.length) this.active = this.items.length - 1;
    this.highlight();
    this.say(this.items.length ? `${this.items.length} value${this.items.length === 1 ? "" : "s"} shown.` : "No matching values.");
    this.place();
  }
  highlight() {
    const opts = [...this.list.querySelectorAll(".fvp-option")];
    opts.forEach((o, i) => o.classList.toggle("is-active", i === this.active));
    const cur = opts[this.active];
    if (cur) {
      this.input.setAttribute("aria-activedescendant", cur.id);
      // Scrolls the list only (never the panel or the page behind it).
      const l = this.list, top = cur.offsetTop, bottom = top + cur.offsetHeight;
      if (top < l.scrollTop) l.scrollTop = top; else if (bottom > l.scrollTop + l.clientHeight) l.scrollTop = bottom - l.clientHeight;
    } else this.input.removeAttribute("aria-activedescendant");
  }
  choose(i) {
    const x = this.items[i]; if (!x || x.disabled) return;
    this.active = i; this.toggle(x.value);
    if (x.typed) { this.input.value = ""; this.load(); } else this.drawList();
  }
  move(to) { if (!this.items.length) return; this.active = Math.max(0, Math.min(this.items.length - 1, to)); this.highlight(); }
  keydown(e) {
    if (e.isComposing) return;
    const stop = () => { e.preventDefault(); e.stopPropagation(); };
    switch (e.key) {
      case "ArrowDown": stop(); if (!this.isOpen()) this.open(); else this.move(this.active + 1); return;
      case "ArrowUp": stop(); if (this.isOpen()) this.move(this.active - 1); return;
      case "Home": if (this.isOpen() && !this.text()) { stop(); this.move(0); } return;
      case "End": if (this.isOpen() && !this.text()) { stop(); this.move(this.items.length - 1); } return;
      case "Enter": stop(); if (!this.isOpen()) { this.open(); return; } if (this.active >= 0) this.choose(this.active); else { const t = this.items.findIndex((x) => x.typed); if (t >= 0) this.choose(t); } return;
      case "Escape": if (this.isOpen()) { stop(); this.close(); } return; // the list only; a second Escape closes the panel as before
      case "Tab": this.close(); return;
      case "Backspace": if (!this.text() && this.values.length) { stop(); const v = this.values.at(-1); this.values = this.values.slice(0, -1); this.save(); this.drawChips(); if (this.isOpen()) this.drawList(); this.say(`Removed ${this.label(v)}. ${this.values.length} chosen.`); } return;
      default:
    }
  }
  // The list sits under the box (above it when there isn't room), inside the viewport, whatever panel holds it. It is fixed:
  // its containing block is found by measuring (a transformed panel moves the origin), so it never escapes the screen.
  place() {
    const list = this.list, box = this.root.querySelector(".fvp-box") || this.input; if (!list || list.hidden || !box?.getBoundingClientRect) return;
    const vw = window.innerWidth || document.documentElement.clientWidth, vh = window.innerHeight || document.documentElement.clientHeight, gap = 8, r = box.getBoundingClientRect();
    if (r.bottom < 0 || r.top > vh) { this.close(); return; }
    list.style.position = "fixed"; list.style.left = "0px"; list.style.top = "0px";
    const origin = list.getBoundingClientRect();
    const width = Math.min(Math.max(r.width, 240), vw - 2 * gap);
    const left = Math.max(gap, Math.min(r.left, vw - width - gap));
    const below = vh - r.bottom - gap, above = r.top - gap, down = below >= 180 || below >= above;
    const maxH = Math.max(80, Math.min(320, (down ? below : above) - 4));
    list.style.width = `${width}px`; list.style.maxHeight = `${maxH}px`; list.style.left = `${left - origin.left}px`;
    const h = Math.min(list.scrollHeight || maxH, maxH);
    list.style.top = `${(down ? r.bottom + 4 : Math.max(gap, r.top - 4 - h)) - origin.top}px`;
  }
}

if (typeof module === "object" && module.exports) module.exports = FilterValuePicker;
else if (typeof window !== "undefined") window.FilterValuePicker = FilterValuePicker;
