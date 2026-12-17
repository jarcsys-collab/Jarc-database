// Developer → API Keys: Create API key (four guided steps), the one time a secret is shown, and a key's Connection details.
// Added to ApiTokensPanel (loaded after it). The server decides everything (services/api-token-service.js): which workspaces and
// boards may be chosen, each board's workspace (read from the database, never from this page), duplicates, limits and expiry.
//
//   1 Details    name, optional description, access, expiry (up to 5 calendar years). Access is a radio group: Read only (the
//                default) or Read and write records (scopes ["read", "records.write"]): create records, update their values and
//                archive them on the chosen boards, never delete or change columns, never beyond what the owner may do. It is
//                offered only when the server says so (/options writeAvailable); otherwise it is shown disabled, with the reason.
//   2 Boards     every shared workspace the administrator may issue keys for, read afresh each time the window opens; boards from
//                several workspaces can be chosen. Only the boards of expanded (or searched) workspaces are drawn, a page at a
//                time, and the choice is kept in memory, so searching or collapsing never loses it. Future boards are never added.
//   3 Review     everything that will be created, and an explicit confirmation
//   4 Created    the secret, ONCE (never stored in the browser, the model or an address), and every board's endpoints to copy
//
// Connection details show the same endpoints for an existing key. Without encrypted copies on the server (the key list has no
// keysViewable: JARC_API_TOKEN_REVEAL_KEY unset) they never show its secret: the server never returns it again. With them, the
// key's OWNER sees their own key there in full, every time (see "The key itself, in Connection details" below); nobody else does.
(() => {
  const P = window.ApiTokensPanel;
  if (!P) return;
  const STEPS = [["details", "Details"], ["boards", "Boards"], ["review", "Review"], ["created", "Created"]];
  const PAGE = 200; // boards drawn per workspace before "Show more"
  // Primary first (the export: every record, complete only with the final end line), then the cURL quick check (it detects an
  // incomplete export but doesn't continue), then the Advanced paged ones.
  const EXAMPLES = [["fetch", "Primary: Node.js export"], ["python", "Primary: Python export"], ["powerbi", "Primary: Power BI / Power Query export"], ["curl", "Quick check: cURL export (detects an incomplete export; doesn't continue)"], ["automate", "Advanced: Power Automate HTTP (pages through /records)"], ["n8n", "Advanced: n8n HTTP Request (pages through /records)"], ["apps", "Advanced: Google Apps Script (pages through /records)"], ["postman", "Advanced: Postman (one page of /records)"]];

  P.WRITE_REASONS = Object.freeze({ WRITE_DISABLED: "write access is switched off on this server, so new keys can only read.", API_KEY_CREATION_NOT_PERMITTED: "your account isn't permitted to create API keys. Ask the JARC Super Admin to allow it in Account Management." });
  // Up to 10 board names, then "and n more" (names are escaped by the caller).
  const nameList = (names, esc) => { const shown = names.slice(0, 10).map((n) => `“${esc(n)}”`).join(", "); return names.length > 10 ? `${shown} and ${names.length - 10} more` : shown; };

  Object.assign(P.prototype, {
    boardLimit() { return this.limits?.boardsPerToken || 100; },

    // ---- Opening: a new choice every time, and the workspaces and boards read again (boards created or imported since appear).
    showCreate() {
      const gen = (this.wiz?.gen || 0) + 1;
      this.wiz = { gen, step: 0, name: "", description: "", expires: this.dateInput(90), access: "read", selected: new Map(), expanded: new Set(), shown: new Map(), query: "", loadError: "", error: "", busy: false, confirmed: false, dropped: 0 };
      this.renderWizard();
      this.refreshWizard(gen);
    },
    async refreshWizard(gen) {
      let failed = "";
      const before = this.options;
      try { await this.refreshOptions(); } catch (error) { failed = this.message(error); }
      const w = this.wiz;
      if (!w || w.gen !== gen || !this.wizardForm()) return; // closed, or opened again meanwhile: a late answer changes nothing
      w.loadError = failed;
      // The panel's earlier list lets the person reach Review before this fresh one arrives: a selection it changes is handled
      // exactly as after a refused create (selectionChanged), never silently.
      const removed = failed ? [] : this.pruneSelection(before);
      if (this.selectionChanged(removed)) return;
      if (w.step === 1) this.drawPicker(); else if (w.step === 0) { this.updateNav(); this.drawAccess(); }
    },
    // Boards were just removed from the selection (pruneSelection's result). On Review, what the person confirmed is no longer what
    // would be created: back to Boards, confirmation cleared, the removed boards named. On Boards: drawn again, so they no longer
    // show as ticked. Returns whether it acted (false: nothing removed, or on Details, where Boards shows the notice later).
    selectionChanged(removed) {
      const w = this.wiz;
      if (!w || !removed.length) return false;
      if (w.step === 2) {
        w.confirmed = false; w.step = 1;
        w.error = `Your selection changed: ${nameList(removed.map((r) => r.name), (v) => v)} ${removed.length === 1 ? "was" : "were"} removed. Check the boards, then continue to Review again.`;
        this.renderWizard();
        return true;
      }
      if (w.step === 1) { this.drawPicker(); return true; }
      return false;
    },
    // Boards that disappeared since they were chosen are dropped (the server would refuse them anyway), and the person is told.
    // For a write key, boards the server says they can't give write access to (canWrite false) are taken out too, and counted.
    // Each removed board's name is kept for the notice (from `before`, the list as it was when the board was chosen, for a board
    // that is no longer listed). Returns the removed boards [{ id, name, why: "gone" | "write" }].
    pruneSelection(before = this.options) {
      const w = this.wiz, listed = new Map((this.options || []).flatMap((s) => s.boards.map((b) => [b.id, b])));
      const names = new Map([...(before || []), ...(this.options || [])].flatMap((s) => s.boards.map((b) => [b.id, b.name])));
      const removed = [];
      w.droppedNames = w.droppedNames || []; w.notWritableNames = w.notWritableNames || [];
      for (const id of [...w.selected.keys()]) {
        const name = names.get(id) || "A board that is no longer listed";
        if (!listed.has(id)) { w.selected.delete(id); w.dropped += 1; w.droppedNames.push(name); removed.push({ id, name, why: "gone" }); }
        else if (!this.writableHere(listed.get(id))) { w.selected.delete(id); w.notWritable = (w.notWritable || 0) + 1; w.notWritableNames.push(name); removed.push({ id, name, why: "write" }); }
      }
      return removed;
    },
    // After the server refused the create (VALIDATION_ERROR, WRITE_NOT_PERMITTED): read the list again and prune the selection.
    // If that changed the selection while the person is on Review, what they confirmed is no longer what would be created: they
    // are sent back to Boards, the confirmation is cleared, and the removed boards are named.
    // unchanged: what to say when the fresh list removes nothing (optional; the current message stays otherwise).
    refreshAfterRefusal(gen, { unchanged = "" } = {}) {
      const before = this.options;
      return this.refreshOptions().then(() => {
        const w = this.wiz;
        if (!w || w.gen !== gen) return;
        const removed = this.pruneSelection(before);
        if (!this.selectionChanged(removed) && !removed.length && unchanged) this.say(unchanged);
      }).catch(() => {});
    },
    // JARC_FEATURE_API_WRITE=restricted: /options writeBoardsRestricted. A board outside the server's list is canWrite false too,
    // and the server doesn't say which reason applies, so the wording stays general.
    writeRestricted() { return this.write?.restricted === true; },
    notWritableLabel() { return this.writeRestricted() ? "Not available for write keys: API writes are limited to specific boards right now" : "Read only for you: can't be chosen for a write key"; },
    // Whether a board may be chosen for the key being made: always for a Read only key; for a write key only when the server's
    // /options says this person could give it write access now (canWrite: Member or above as the key would act, and not a
    // read-only synchronized board). The server checks it again when the key is created (403 WRITE_NOT_PERMITTED).
    writableHere(board) { return this.wiz?.access !== "read_write" || board?.canWrite !== false; },
    selectableBoards(s) { return s.boards.filter((b) => this.writableHere(b)); },
    wizardForm() { const form = document.querySelector('#overlay-root form.apikey-wizard'); return form && this.wiz && form.dataset.gen === String(this.wiz.gen) ? form : null; },
    spaces() { return (this.options || []).filter((s) => s.boards.length); },
    workspaceOf(id) { return (this.options || []).find((s) => s.id === id) || null; },

    renderWizard() {
      const w = this.wiz, step = w.step;
      const steps = STEPS.slice(0, 3).map(([, label], i) => `<li class="${i < step ? "done" : ""}" ${i === step ? 'aria-current="step"' : ""}><span aria-hidden="true">${i < step ? "✓" : i + 1}</span>${label}</li>`).join("");
      const body = step === 0 ? this.detailsHtml() : step === 1 ? this.pickerHtml() : this.reviewHtml();
      const next = step === 2 ? `<button class="button primary" data-role="create" ${w.confirmed && !w.busy ? "" : "disabled"}>${w.busy ? "Creating…" : "Create API key"}</button>` : `<button class="button primary" data-role="next">Next</button>`;
      this.view.overlay(`<form class="modal apitok-modal apikey-wizard" data-action="apitok-create-form" data-gen="${w.gen}" data-step="${STEPS[step][0]}" novalidate role="dialog" aria-modal="true" aria-labelledby="apikey-wiz-title">
        <div class="modal-head"><div><div class="eyebrow">API Keys</div><h2 id="apikey-wiz-title">Create API key</h2></div>${this.view.closeButton()}</div>
        <ol class="apikey-steps" aria-label="Steps">${steps}</ol>
        <div class="apikey-step-body">${body}</div>
        <p class="account-empty apitok-error" role="alert">${this.esc(w.error)}</p>
        <div class="modal-actions">${step > 0 ? `<button type="button" class="button secondary" data-action="apitok-wiz-back">Back</button>` : ""}<span class="modal-spacer"></span><button type="button" class="button secondary" data-action="apitok-cancel">Cancel</button>${next}</div></form>`, "apitok-overlay apikey-overlay");
      if (step === 1) this.afterPicker();
      const focus = step === 0 ? '[name="name"]' : step === 1 ? '[data-action="apitok-wiz-search"]' : '[data-action="apitok-wiz-confirm"]';
      document.querySelector(`#overlay-root form.apikey-wizard ${focus}`)?.focus();
      this.updateNav();
    },
    // The Next button waits for the board list on step 2.
    updateNav() {
      const form = this.wizardForm(), next = form?.querySelector('[data-role="next"]');
      if (next && this.wiz.step === 1) next.disabled = !this.options || !this.spaces().length;
    },
    say(text) { if (this.wiz) this.wiz.error = text; const el = this.wizardForm()?.querySelector(".apitok-error"); if (el) el.textContent = text; },

    // ---- Step 1
    detailsHtml() {
      const w = this.wiz;
      return `<div class="form-grid"><label class="full">API key name<input name="name" required maxlength="100" placeholder="Power BI Company Reports" autocomplete="off" value="${this.esc(w.name)}"></label>
        <label class="full">Description <small class="field-note">optional</small><textarea name="description" rows="2" maxlength="500" placeholder="What this key is for, and who looks after the integration">${this.esc(w.description)}</textarea></label>
        ${this.accessHtml()}
        <label>Expires on<input type="date" name="expires" required min="${this.dateInput(1)}" max="${this.maxDateInput()}" value="${this.esc(w.expires)}" aria-describedby="apitok-expiry-help"><small id="apitok-expiry-help" class="muted">Tomorrow up to ${P.MAX_YEARS} years from today (${this.date(P.latestExpiry().toISOString())}).</small></label></div>`;
    },
    // Access: a native radio group (arrow keys move between the two, Tab leaves it). "Read and write records" is disabled, with
    // the reason written out (no hover text), unless the server says write keys may be created now.
    writeState() {
      const info = this.write, limits = info?.limits || {};
      if (info?.available) {
        const rate = Number(limits.ratePerMinute) || 30;
        return { enabled: true, reason: `Write keys allow ${rate} writes a minute. Before each write JARC checks that you can still edit the board; if not, the key stops writing (reads go on).` };
      }
      // /options writeReason is the server's refusal CODE (WRITE_DISABLED, API_KEY_CREATION_NOT_PERMITTED): written out in words.
      if (info?.known) return { enabled: false, reason: `Not available: ${(Object.hasOwn(P.WRITE_REASONS, info.reason) ? P.WRITE_REASONS[info.reason] : "") || info.reason || P.WRITE_REASONS.WRITE_DISABLED}` };
      if (this.options || this.wiz?.loadError) return { enabled: false, reason: "Not available: this server doesn't offer write access, so new keys can only read." };
      return { enabled: false, reason: "Checking whether write access is available…" };
    },
    accessHtml() {
      const w = this.wiz, s = this.writeState(), write = w.access === "read_write" && s.enabled;
      return `<fieldset class="full apikey-access" id="apikey-access"><legend>Access</legend>
        <label class="apikey-access-option"><input type="radio" name="access" value="read" data-action="apitok-wiz-access" aria-describedby="apikey-read-help" ${write ? "" : "checked"}><span><strong>Read only</strong><small id="apikey-read-help">Reads the chosen boards. Nothing can be changed through the API.</small></span></label>
        <label class="apikey-access-option${s.enabled ? "" : " is-disabled"}" id="apikey-write-option"><input type="radio" name="access" value="read_write" data-action="apitok-wiz-access" aria-describedby="apikey-write-help apikey-write-reason" ${write ? "checked" : ""} ${s.enabled ? "" : "disabled"}><span><strong>Read and write records</strong><small id="apikey-write-help">Also creates records, updates their values and archives them on the chosen boards. Never deletes records or changes columns, and never does more than you can do yourself.</small></span></label>
        <p class="apikey-access-reason" id="apikey-write-reason" role="status">${this.esc(s.reason)}</p></fieldset>`;
    },
    // When the answer arrives on step 1: the write choice is enabled or disabled in place (focus stays where it is).
    drawAccess() {
      const form = this.wizardForm(), box = form?.querySelector('input[name="access"][value="read_write"]');
      if (!box) return;
      const s = this.writeState();
      box.disabled = !s.enabled;
      form.querySelector("#apikey-write-option")?.classList.toggle("is-disabled", !s.enabled);
      const reason = form.querySelector("#apikey-write-reason"); if (reason) reason.textContent = s.reason;
      if (!s.enabled && box.checked) { box.checked = false; const read = form.querySelector('input[name="access"][value="read"]'); if (read) read.checked = true; this.wiz.access = "read"; }
    },
    readDetails(form) {
      const w = this.wiz;
      w.name = form.elements.name.value.trim(); w.description = form.elements.description.value.trim(); w.expires = form.elements.expires.value;
      w.access = form.elements.access?.value === "read_write" ? "read_write" : "read";
      if (w.access === "read_write" && !this.writeState().enabled) { w.access = "read"; return "Write access isn't available. Choose Read only."; }
      if (!w.name) return "Give the API key a name.";
      if (w.name.length > 100) return "The name can be at most 100 characters.";
      if (w.description.length > 500) return "The description can be at most 500 characters.";
      if (!this.endOfDay(w.expires)) return this.expiryProblem();
      return "";
    },

    // ---- Step 2: the board picker
    pickerHtml() {
      const w = this.wiz;
      return `<div class="apikey-picker"><div class="apikey-picker-bar"><label class="apikey-search">${icon("search")}<input type="search" data-action="apitok-wiz-search" value="${this.esc(w.query)}" placeholder="Search workspaces and boards" aria-label="Search workspaces and boards" aria-controls="apikey-workspaces" autocomplete="off"></label>
        <span class="apikey-count" id="apikey-count" role="status" aria-live="polite"></span><button type="button" class="button secondary small" data-action="apitok-wiz-clear">Clear selection</button></div>
        <div class="apikey-workspaces" id="apikey-workspaces" aria-busy="${this.options ? "false" : "true"}"></div>
        <div class="apikey-chosen" id="apikey-chosen"></div>
        <p class="account-note">The key ${w.access === "read_write" ? "reads, and creates, updates and archives records on," : "reads"} only the boards you select, from as many workspaces as you need (up to ${this.boardLimit()}). Boards created later are never added: create a new key to include them.${w.access === "read_write" ? (this.writeRestricted() ? " API writes are limited to specific boards right now: boards marked <strong>Not available for write keys</strong> can't be chosen for this key. A Read only key can include them." : " For write access you must be able to edit records on every board you select: boards marked <strong>Read only for you</strong> (you can't add or edit records there, or the board is synchronized and read-only) can't be chosen for this key. A Read only key can include them.") : ""}</p></div>`;
    },
    // Enter in the search box applies the search at once; it doesn't submit the form and move on to the review.
    afterPicker() {
      document.querySelector('#overlay-root form.apikey-wizard [data-action="apitok-wiz-search"]')?.addEventListener("keydown", (event) => {
        if (event.key === "Enter") { event.preventDefault(); clearTimeout(this.searchTimer); if (this.wiz) this.wiz.query = event.target.value; this.drawPicker(); }
      });
      this.drawPicker();
    },
    // The workspaces and the visible boards (search, expanded sections and paging decide which), then the counts and the summary.
    drawPicker() {
      const w = this.wiz, area = document.querySelector("#apikey-workspaces");
      if (!area) return;
      const retry = `<button type="button" class="button secondary small" data-action="apitok-boards-retry">Try again</button>`;
      this.updateNav();
      if (!this.options) {
        area.setAttribute("aria-busy", w.loadError ? "false" : "true");
        area.innerHTML = w.loadError ? `<p class="account-empty" role="alert">Couldn't load the workspaces and boards. ${this.esc(w.loadError)}</p>${retry}` : `<p role="status"><span class="loading-spinner" aria-hidden="true"></span> Loading workspaces and boards…</p>`;
        this.drawCounts();
        return;
      }
      area.setAttribute("aria-busy", "false");
      const stale = w.loadError ? `<p class="account-empty" role="status">Couldn't refresh the list, so it may be out of date. ${retry}</p>` : "";
      const esc = (v) => this.esc(v), named = (list) => (list?.length ? `: ${nameList(list, esc)}` : "");
      const dropped = (w.dropped ? `<p class="account-alert is-warn" role="status"><span>${w.dropped} selected board${w.dropped === 1 ? " is" : "s are"} no longer available and ${w.dropped === 1 ? "was" : "were"} removed from your selection${named(w.droppedNames)}.</span></p>` : "")
        + (w.notWritable && w.access === "read_write" ? `<p class="account-alert is-warn" role="status"><span>${w.notWritable} selected board${w.notWritable === 1 ? " is" : "s are"} ${this.writeRestricted() ? "not available for write keys (API writes are limited to specific boards right now)" : "Read only for you"} and ${w.notWritable === 1 ? "was" : "were"} removed from this write key's selection${named(w.notWritableNames)}. A Read only key can include ${w.notWritable === 1 ? "it" : "them"}.</span></p>` : "");
      const spaces = this.spaces();
      if (!spaces.length) { area.innerHTML = `${stale}<p class="account-empty" role="status">There are no boards you can create a key for yet. Boards appear here as soon as they're created or imported.</p>`; this.drawCounts(); return; }
      const q = w.query.trim().toLowerCase();
      const sections = spaces.map((s) => {
        const wsHit = !q || s.name.toLowerCase().includes(q);
        const boards = wsHit ? s.boards : s.boards.filter((b) => b.name.toLowerCase().includes(q) || b.id === q);
        if (!boards.length) return "";
        return this.workspaceSectionHtml(s, boards, Boolean(q) || w.expanded.has(s.id));
      }).join("");
      area.innerHTML = `${dropped}${stale}${sections || `<p class="account-empty" role="status">No workspaces or boards match “${this.esc(w.query)}”.</p>`}`;
      area.querySelectorAll('input[data-action="apitok-wiz-all"]').forEach((box) => { const s = this.workspaceOf(box.value), n = s ? s.boards.filter((b) => w.selected.has(b.id)).length : 0; box.indeterminate = n > 0 && n < (s ? this.selectableBoards(s).length : 0); });
      this.drawCounts();
    },
    workspaceSectionHtml(s, boards, open) {
      const w = this.wiz, id = this.esc(s.id), picked = s.boards.filter((b) => w.selected.has(b.id)).length;
      const limit = w.shown.get(s.id) || PAGE, list = open ? boards.slice(0, limit) : [];
      // A write key: a board this person can't give write access to stays listed (never silently left out), marked and disabled.
      const row = (b) => {
        const ok = this.writableHere(b), note = ok ? "" : `<small class="apikey-board-note" id="apikey-ro-${this.esc(b.id)}">${this.esc(this.notWritableLabel())}</small>`;
        return `<label class="apitok-check apikey-board${ok ? "" : " is-disabled"}"><input type="checkbox" name="board" data-action="apitok-wiz-board" value="${this.esc(b.id)}" data-ws="${id}" ${w.selected.has(b.id) ? "checked" : ""} ${ok ? "" : `disabled aria-describedby="apikey-ro-${this.esc(b.id)}"`}><span>${this.esc(this.withArchived(b))}${note ? ` ${note}` : ""}</span></label>`;
      };
      const rows = list.map(row).join("");
      const more = open && boards.length > limit ? `<button type="button" class="button secondary small" data-action="apitok-wiz-more" data-ws="${id}">Show ${Math.min(PAGE, boards.length - limit)} more of ${boards.length - limit}</button>` : "";
      const selectable = this.selectableBoards(s).length;
      const all = selectable > 0 && picked === selectable;
      return `<section class="apikey-ws ${open ? "is-open" : ""}" data-ws="${id}"><div class="apikey-ws-head">
        <button type="button" class="apikey-ws-toggle" data-action="apitok-wiz-toggle" data-ws="${id}" aria-expanded="${open}" aria-controls="apikey-ws-${id}">${icon(open ? "chevron" : "right")}<strong>${this.esc(this.withArchived(s))}</strong><small>${s.boards.length} board${s.boards.length === 1 ? "" : "s"}</small></button>
        <span class="apikey-ws-picked" data-picked="${id}">${picked ? `${picked} selected` : ""}</span>
        <label class="apitok-check apikey-ws-all"><input type="checkbox" data-action="apitok-wiz-all" value="${id}" ${all ? "checked" : ""} ${selectable ? "" : "disabled"} aria-label="Select all ${selectable} ${selectable === s.boards.length ? "" : "selectable "}boards in ${this.esc(s.name)}"><span>Select all</span></label></div>
        <div class="apikey-board-list" id="apikey-ws-${id}" role="group" aria-label="Boards in ${this.esc(s.name)}" ${open ? "" : "hidden"}>${rows}${more}</div></section>`;
    },
    // Counts, the selected boards (grouped by workspace) and each section's "n selected", updated without redrawing the list.
    drawCounts() {
      const w = this.wiz, count = document.querySelector("#apikey-count"), chosen = document.querySelector("#apikey-chosen");
      const groups = this.selectedGroups(), n = w.selected.size;
      if (count) count.textContent = n ? `${n} board${n === 1 ? "" : "s"} · ${groups.length} workspace${groups.length === 1 ? "" : "s"} selected` : "No boards selected";
      if (chosen) chosen.innerHTML = n ? `<h3 class="sr-only">Selected boards</h3>${groups.map(({ workspace, boards }) => `<div class="apikey-chosen-ws"><strong>${this.esc(workspace.name)}</strong><ul>${boards.map((b) => `<li><span>${this.esc(b.name)}</span><button type="button" class="icon-button apikey-remove" data-action="apitok-wiz-remove" data-id="${this.esc(b.id)}" aria-label="Remove ${this.esc(b.name)}">${icon("close")}</button></li>`).join("")}</ul></div>`).join("")}` : "";
      for (const s of this.spaces()) {
        const picked = s.boards.filter((b) => w.selected.has(b.id)).length;
        const label = document.querySelector(`#apikey-workspaces [data-picked="${CSS.escape(s.id)}"]`); if (label) label.textContent = picked ? `${picked} selected` : "";
        const selectable = this.selectableBoards(s).length;
        const box = document.querySelector(`#apikey-workspaces input[data-action="apitok-wiz-all"][value="${CSS.escape(s.id)}"]`); if (box) { box.checked = selectable > 0 && picked === selectable; box.indeterminate = picked > 0 && picked < selectable; }
      }
    },
    // The selection as [{ workspace, boards }], in the order of the workspace list and of each workspace's boards.
    selectedGroups() {
      const w = this.wiz;
      return (this.options || []).map((s) => ({ workspace: s, boards: s.boards.filter((b) => w.selected.has(b.id)) })).filter((g) => g.boards.length);
    },
    select(ids, on, wsId) {
      const w = this.wiz;
      if (on) {
        const adding = ids.filter((id) => !w.selected.has(id));
        if (w.selected.size + adding.length > this.boardLimit()) { this.say(`One API key can cover at most ${this.boardLimit()} boards. Create another key for the rest.`); return false; }
        for (const id of adding) w.selected.set(id, wsId);
      } else for (const id of ids) w.selected.delete(id);
      this.say("");
      return true;
    },
    wizardSearch(value) {
      const w = this.wiz;
      if (!w) return;
      w.query = value;
      clearTimeout(this.searchTimer);
      this.searchTimer = setTimeout(() => this.drawPicker(), 120);
    },

    // ---- Step 3
    reviewHtml() {
      const w = this.wiz, groups = this.selectedGroups(), n = w.selected.size, expiresAt = this.endOfDay(w.expires), write = w.access === "read_write";
      return `<dl class="apikey-review"><div><dt>API key name</dt><dd>${this.esc(w.name)}</dd></div>${w.description ? `<div><dt>Description</dt><dd>${this.esc(w.description)}</dd></div>` : ""}<div><dt>Access</dt><dd data-review="access">${write ? `<strong>Read and write records</strong>: reads these boards, and creates records, updates their values and archives them. Never deletes records or changes columns, and never does more than you can do yourself.` : `<strong>Read only</strong>: reads these boards. Nothing can be changed through the API.`}</dd></div><div><dt>Expires</dt><dd>${expiresAt ? this.dateTime(expiresAt) : "—"}</dd></div><div><dt>Boards</dt><dd>${n} board${n === 1 ? "" : "s"} in ${groups.length} workspace${groups.length === 1 ? "" : "s"}</dd></div></dl>
        <div class="apikey-review-boards">${groups.map(({ workspace, boards }) => `<section><h3>${this.esc(workspace.name)} <small>${boards.length} board${boards.length === 1 ? "" : "s"}</small></h3><ul>${boards.map((b) => `<li>${this.esc(this.withArchived(b))}</li>`).join("")}</ul></section>`).join("")}</div>
        <label class="apitok-check apikey-confirm"><input type="checkbox" data-action="apitok-wiz-confirm" ${w.confirmed ? "checked" : ""}><span>${write ? `I confirm this key may read these ${n} board${n === 1 ? "" : "s"} and create, update and archive their records, and only these.` : `I confirm this key may read these ${n} board${n === 1 ? "" : "s"}, and only these.`}</span></label>`;
    },
    async createKey(form) {
      const w = this.wiz;
      if (w.busy) return; // a second click while the first request runs does nothing
      if (!w.confirmed) { this.say("Tick the confirmation to create the key."); return; }
      const expiresAt = this.endOfDay(w.expires);
      if (!expiresAt) { this.say(this.expiryProblem()); return; }
      w.busy = true;
      const button = form.querySelector('[data-role="create"]'); if (button) { button.disabled = true; button.textContent = "Creating…"; }
      const gen = w.gen;
      try {
        // No workspace is sent: the server reads each board's workspace itself.
        const result = await this.api("POST", "", { name: w.name, ...(w.description ? { description: w.description } : {}), boardIds: [...w.selected.keys()], scopes: w.access === "read_write" ? ["read", "records.write"] : ["read"], expiresAt });
        if (this.wiz?.gen !== gen) return;
        this.reveal(result, "API key created");
      } catch (error) {
        if (this.wiz?.gen !== gen) return;
        w.busy = false;
        // The browser reads only the error's code, never the server's text (StorageService.js). Name, description and expiry were
        // checked here already, so a refusal means a selected board is no longer available: the list is read again, and boards that
        // disappeared are taken out of the selection (shown on the Boards step).
        // The server's own code (cause.serverCode; the HTTP client reports a 403 as FORBIDDEN): ApiTokensPanel.serverCode.
        const code = ApiTokensPanel.serverCode(error);
        if (code === "VALIDATION_ERROR") {
          this.say("A selected board is no longer available, or you can no longer create keys for it. Checking the list of boards again…");
          this.refreshAfterRefusal(gen, { unchanged: "A selected board was refused, but the list of boards, read again just now, still offers every board you chose. Try again, or go Back to Boards and check your selection." });
        } else {
          // Write refused: WRITE_DISABLED (switched off meanwhile: read again, so Back shows the choice disabled) or
          // WRITE_NOT_PERMITTED (the issuer can't edit records on a chosen board). Read only, or other boards, still work.
          if (code === "WRITE_DISABLED") this.refreshOptions().catch(() => {});
          // Write permission changed since the list was read: read it again, so Back marks the boards that can't be written now.
          if (code === "WRITE_NOT_PERMITTED") this.refreshAfterRefusal(gen);
          this.say(this.message(error));
        }
        if (button) { button.disabled = !w.confirmed; button.textContent = "Create API key"; }
      }
    },

    // ---- Moving between steps
    submitWizard(form) {
      const w = this.wiz;
      if (!w || form.dataset.gen !== String(w.gen)) return;
      // Going (back) to Boards with write access chosen: boards that can't be written leave the selection, and the person is told.
      if (w.step === 0) { const problem = this.readDetails(form); if (problem) { this.say(problem); return; } w.error = ""; w.notWritable = 0; w.notWritableNames = []; if (this.options) this.pruneSelection(); w.step = 1; this.renderWizard(); return; }
      if (w.step === 1) { if (!this.options) return; if (!w.selected.size) { this.say("Select at least one board."); return; } w.error = ""; w.confirmed = false; w.step = 2; this.renderWizard(); return; }
      this.createKey(form);
    },
    onWizardAction(action, target) {
      const w = this.wiz;
      if (action === "apitok-copy-all") { this.copyText(target.dataset.copy || this.endpointsText(this.revealed || this.connected), "Endpoints"); return; }
      if (action === "apitok-conn-close") { this.forgetShownKey(); this.connected = null; this.backToTab(this.tab); return; }
      if (action === "apitok-copy-key") { this.copyShownKey(target); return; }
      if (!w) return;
      if (action === "apitok-boards-retry") { w.loadError = ""; this.drawPicker(); this.refreshWizard(w.gen); return; }
      if (action === "apitok-wiz-back") { if (w.busy) return; const form = this.wizardForm(); if (w.step === 0 || !form) return; w.error = ""; w.step -= 1; this.renderWizard(); return; }
      if (action === "apitok-wiz-toggle") { const id = target.dataset.ws; if (w.expanded.has(id)) w.expanded.delete(id); else w.expanded.add(id); this.drawPicker(); document.querySelector(`#apikey-workspaces [data-action="apitok-wiz-toggle"][data-ws="${CSS.escape(id)}"]`)?.focus(); return; }
      if (action === "apitok-wiz-more") { const id = target.dataset.ws; w.shown.set(id, (w.shown.get(id) || PAGE) + PAGE); this.drawPicker(); document.querySelector(`#apikey-workspaces [data-action="apitok-wiz-toggle"][data-ws="${CSS.escape(id)}"]`)?.focus(); return; }
      if (action === "apitok-wiz-clear") { w.selected.clear(); w.dropped = 0; w.notWritable = 0; w.droppedNames = []; w.notWritableNames = []; this.say(""); this.drawPicker(); return; }
      if (action === "apitok-wiz-remove") { w.selected.delete(target.dataset.id); const box = document.querySelector(`#apikey-workspaces input[data-action="apitok-wiz-board"][value="${CSS.escape(target.dataset.id)}"]`); if (box) box.checked = false; this.drawCounts(); document.querySelector('#overlay-root [data-action="apitok-wiz-search"]')?.focus(); }
    },
    onWizardChange(input) {
      const w = this.wiz, change = input.dataset.action;
      if (change === "apitok-conn-example") { this.showExample(input.value); return; }
      if (!w) return;
      if (change === "apitok-wiz-board") { if (!this.select([input.value], input.checked, input.dataset.ws)) input.checked = false; this.drawCounts(); return; }
      if (change === "apitok-wiz-all") {
        const s = this.workspaceOf(input.value); if (!s) return;
        // On: only the boards that may be chosen for this key; off: every board of the workspace.
        if (!this.select((input.checked ? this.selectableBoards(s) : s.boards).map((b) => b.id), input.checked, s.id)) input.checked = false;
        document.querySelectorAll(`#apikey-workspaces input[data-action="apitok-wiz-board"][data-ws="${CSS.escape(s.id)}"]`).forEach((box) => { box.checked = w.selected.has(box.value); });
        this.drawCounts(); return;
      }
      if (change === "apitok-wiz-access") { if (input.checked) w.access = input.value === "read_write" && this.writeState().enabled ? "read_write" : "read"; return; }
      if (change === "apitok-wiz-confirm") { w.confirmed = input.checked; const button = this.wizardForm()?.querySelector('[data-role="create"]'); if (button) button.disabled = !w.confirmed || w.busy; }
    },

    // ---- Step 4, and rotation: the one time a secret is shown. Escape and outside clicks don't close it (data-keep-open).
    reveal(result, title) {
      this.secret = result.secret; this.revealed = result.token; this.wiz = null;
      const t = result.token, spaces = this.groupsOf(t);
      document.querySelector("#overlay-root").innerHTML = `<div class="overlay apitok-overlay apikey-overlay" data-keep-open="1"><div class="modal apitok-modal apikey-created" role="dialog" aria-modal="true" aria-labelledby="apitok-reveal-title"><div class="modal-head"><div><div class="eyebrow">${this.esc(t.name)}</div><h2 id="apitok-reveal-title">${this.esc(title)}</h2></div></div>
        ${this.keysViewable === true
          ? `<div class="account-alert is-warn" role="status" data-key-note="viewable"><strong>Copy this API key now.</strong><span>Keep it in a secure backend or approved secret store, never in public JavaScript, an address or a shared file. Closing this window forgets it here. You, and only you, can see it again under Connection details on the key's card until the key is revoked.</span></div>`
          : `<div class="account-alert is-warn" role="status"><strong>Copy this API key now. You won't see it again.</strong><span>Keep it in a secure backend or approved secret store, never in public JavaScript, an address or a shared file. Closing this window forgets it; after that, only a new or rotated key gives a secret.</span></div>`}
        <div class="apitok-secret"><input id="apitok-secret" type="text" readonly spellcheck="false" autocomplete="off" aria-label="Your API key" value="${this.esc(result.secret)}"><button type="button" class="button primary" data-action="apitok-copy">Copy API key</button></div>
        <dl class="apikey-review"><div><dt>API key name</dt><dd>${this.esc(t.name)}</dd></div><div><dt>Expires</dt><dd>${this.dateTime(t.expiresAt)}</dd></div><div><dt>Access</dt><dd>${this.accessBadge(t)}</dd></div><div><dt>Boards</dt><dd>${(n => `${n} board${n === 1 ? "" : "s"}`)(spaces.reduce((sum, g) => sum + g.boards.length, 0))} in ${spaces.length} workspace${spaces.length === 1 ? "" : "s"}</dd></div></dl>
        ${this.connectionHtml(t)}
        <div class="modal-actions"><button type="button" class="button primary" data-action="apitok-done">I've saved it</button></div></div></div>`;
      document.querySelector("#apitok-secret")?.select();
    },

    // ---- Connection details of an existing key: its boards and endpoints, never its secret.
    showConnection(t) {
      this.connected = t;
      const [label, tone] = P.STATUS[t.status] || ["Unknown", "muted"];
      const own = t.mine && t.canRotate ? "rotate it (Rotate on the key's card) or create a new key" : "create a new key (only its owner can rotate it)";
      this.view.overlay(`<div class="modal apitok-modal apikey-created apikey-details" role="dialog" aria-modal="true" aria-labelledby="apikey-details-title"><div class="modal-head"><div><div class="eyebrow">Connection details</div><h2 id="apikey-details-title">${this.esc(t.name)}</h2></div>${this.view.closeButton()}</div>
        <dl class="apikey-review"><div><dt>Key</dt><dd><code>${this.esc(t.prefix)}…</code> <span class="account-badge is-${tone}">${label}</span></dd></div><div><dt>Owner</dt><dd>${this.esc(this.ownerName(t))}</dd></div><div><dt>Expires</dt><dd>${t.status === "revoked" ? "Revoked" : this.dateTime(t.expiresAt)}</dd></div><div><dt>Access</dt><dd>${this.accessBadge(t)}</dd></div></dl>
        ${this.keyNoteHtml(t, own)}
        ${this.connectionHtml(t)}
        <div class="modal-actions"><button type="button" class="button secondary" data-action="apitok-key-activity" data-id="${this.esc(t.id)}">View activity</button><button type="button" class="button secondary" data-action="apitok-key-explorer" data-id="${this.esc(t.id)}">Open in API Explorer</button><span class="modal-spacer"></span><button type="button" class="button primary" data-action="apitok-conn-close">Done</button></div></div>`, "apitok-overlay apikey-overlay");
      if (this.viewsKey(t)) this.loadShownKey(t);
    },

    // ---- The key itself, in Connection details (only while the server keeps encrypted copies: the key list's keysViewable).
    // Shown to the key's OWNER only, in full and unmasked, every time the details open: it is asked for again on each open
    // (POST /me/api-tokens/:id/secret, audited by the server) and exists only as the value of #apikey-shown-secret. It is never
    // kept on this object, in the model, in browser storage, in an address or in the page's HTML text, never logged, and it is
    // cleared however the window goes (Done, ✕, Escape, a click outside, another window: watchShownKey). An answer that arrives
    // after the window closed is dropped. An expired key is shown with an Expired label: viewing never makes it usable.
    viewsKey(t) { return this.keysViewable === true && t?.mine === true && t.status !== "revoked"; },
    keyAlert(kind, tone, title, text) { return `<div class="account-alert is-${tone}" role="note" data-key-note="${kind}"><strong>${title}</strong><span>${text}</span></div>`; },
    // What Connection details say about the key's value. Without encrypted copies: exactly the text there has always been.
    keyNoteHtml(t, own) {
      const once = `<div class="account-alert is-ok" role="note"><strong>The secret isn't shown again.</strong><span>It was shown once, when the key was created. Use the copy you stored then. If it's lost, ${own}.</span></div>`;
      if (this.keysViewable !== true) return once;
      if (!t.mine) return this.keyAlert("owner-only", "ok", "Only its owner can view this key.", `You can see what it reaches${this.admin() ? " and revoke it" : ""}, but the key itself is shown only to ${this.esc(t.owner?.name || "the person who created it")}.`);
      if (t.status === "revoked") return this.keyAlert("revoked", "ok", "This key was revoked, so it can't be shown.", "It no longer works.");
      const id = this.esc(t.id);
      const expired = t.status === "expired" ? `<p class="account-note" data-key-expired><span class="account-badge is-muted">Expired</span> This key has expired: requests with it are refused, and viewing it doesn't change that.</p>` : "";
      return `<div class="apikey-shown" id="apikey-shown" data-id="${id}">${expired}<div class="apitok-secret"><input id="apikey-shown-secret" type="text" readonly spellcheck="false" autocomplete="off" autocapitalize="off" aria-label="Your API key" aria-describedby="apikey-shown-note" value="" placeholder="Loading your key…"><button type="button" class="button primary" data-action="apitok-copy-key" disabled>Copy API key</button></div><p class="account-note" id="apikey-shown-note" role="status" aria-live="polite"></p></div>`;
    },
    keyUnavailableHtml(t, reason) {
      const choice = t.mine && t.canRotate && t.status === "active" ? "rotate this one (Rotate on the key's card) or create a new key" : "create a new key";
      if (reason === "created_before_storage") return this.keyAlert("created_before_storage", "ok", "This key can't be shown.", `It was created before JARC kept an encrypted copy of new keys: only a one-way digest of it was stored, so nobody can show it again. It keeps working exactly as before. If you'd like a key you can view here later, you can ${choice}. That's your choice: nothing changes unless you do.`);
      if (reason === "revoked") return this.keyAlert("revoked", "ok", "This key was revoked, so it can't be shown.", "It no longer works.");
      if (reason === "unreadable") return this.keyAlert("unreadable", "warn", "JARC couldn't open the stored copy of this key.", "The key itself keeps working. Use the copy you stored when it was created, and tell a JARC administrator that this key can't be shown.");
      if (reason === "owner-only") return this.keyAlert("owner-only", "ok", "Only its owner can view this key.", "The key itself is shown only to the person who created it.");
      if (reason === "not_configured") return this.keyAlert("not_configured", "ok", "The secret isn't shown again.", "It was shown once, when the key was created. Use the copy you stored then.");
      // The request itself was refused or never arrived (keyFailure): say which, so nobody takes a busy minute for a lost key.
      if (reason === "rate_limited") return this.keyAlert("rate_limited", "warn", "Too many views in the last minute.", "A key can be shown only a few times a minute. Try again in a minute: close this window, wait, then open Connection details again. The key itself isn't affected.");
      if (reason === "not_found") return this.keyAlert("not_found", "warn", "This key can't be shown.", "It no longer exists, or it isn't one of your keys. Close this window and refresh the list to see your current keys.");
      if (reason === "signed_out") return this.keyAlert("signed_out", "warn", "Your session has ended.", "Sign in to JARC again, then open Connection details once more. The key itself isn't affected.");
      if (reason === "forbidden") return this.keyAlert("forbidden", "warn", "Your JARC account can't view API keys right now.", "Nothing was shown. If you think this is a mistake, ask a JARC administrator.");
      if (reason === "offline") return this.keyAlert("offline", "warn", "Can't reach the JARC server.", "Check your connection, then close this window and open Connection details again. The key itself isn't affected.");
      return this.keyAlert("error", "warn", "The key couldn't be loaded just now.", "Close this window and open Connection details again to try once more. The key itself isn't affected.");
    },
    // Why a request for the key failed, from the server's own code (ApiTokensPanel.serverCode) or the HTTP client's: which note
    // keyUnavailableHtml shows. Anything unrecognised is the general "couldn't be loaded just now".
    keyFailure(error) {
      const code = P.serverCode(error), plain = error?.code, is = (...codes) => codes.includes(code) || codes.includes(plain);
      if (code === "API_KEY_OWNER_ONLY") return "owner-only";
      if (is("RATE_LIMITED")) return "rate_limited";
      if (is("NOT_FOUND")) return "not_found";
      if (is("UNAUTHENTICATED", "CSRF_INVALID")) return "signed_out";
      if (is("FORBIDDEN", "ACCOUNT_DISABLED", "ACCOUNT_PENDING")) return "forbidden";
      if (is("OFFLINE")) return "offline";
      return "error";
    },
    // Every open starts from an empty field (keyNoteHtml) and asks again: a key shown earlier was cleared when its window went
    // (forgetShownKey, watchShownKey), so a request that fails now leaves no earlier value anywhere: the field is replaced by
    // the note for that failure.
    async loadShownKey(t) {
      const box = () => { const el = document.querySelector("#apikey-shown"); return el && el.dataset.id === t.id && this.connected === t ? el : null; };
      let answer = null, reason = "error";
      try { answer = await this.api("POST", `/${encodeURIComponent(t.id)}/secret`, {}); }
      catch (error) { reason = this.keyFailure(error); }
      const el = box();
      if (!el) return; // closed (or another key opened) meanwhile: the answer is dropped
      const input = el.querySelector("#apikey-shown-secret"), button = el.querySelector('[data-action="apitok-copy-key"]'), note = el.querySelector("#apikey-shown-note");
      if (answer?.available === true && typeof answer.secret === "string" && answer.secret && input) {
        input.value = answer.secret; input.removeAttribute("placeholder");
        this.watchShownKey(input);
        if (button) button.disabled = false;
        if (note) note.textContent = `${t.status === "expired" ? "This key has expired, so it no longer works. " : ""}Shown because you own this key; each time it is shown is recorded in API Activity. Keep it in a secure backend or approved secret store, never in an address, a web page or a shared file.`;
        return;
      }
      el.outerHTML = this.keyUnavailableHtml(t, answer && answer.available === false && typeof answer.reason === "string" ? answer.reason : reason);
    },
    async copyShownKey(button) {
      const input = document.querySelector("#apikey-shown-secret"), value = input?.value || "";
      if (!value) return;
      try { await navigator.clipboard.writeText(value); }
      catch { input.select(); try { document.execCommand("copy"); } catch { this.view.toast("Select the key and copy it"); return; } }
      button.textContent = "Copied";
      this.view.toast("API key copied");
    },
    // Leaving Connection details: the shown key is cleared before the window goes.
    forgetShownKey() { const input = document.querySelector("#apikey-shown-secret"); if (input) input.value = ""; },
    // Every other way the window can go (✕, Escape, a click outside, another window replacing it, the app redrawing): the
    // field's value is cleared as soon as the field leaves the page, so the key isn't left on a detached element.
    watchShownKey(input) {
      if (typeof MutationObserver !== "function" || !document.body) return;
      const watcher = new MutationObserver(() => { if (input.isConnected) return; input.value = ""; watcher.disconnect(); });
      watcher.observe(document.body, { childList: true, subtree: true });
    },

    // The key's boards grouped by workspace, for display and copying: only the boards and workspaces the server returns visibly
    // (named and available). Members-only privacy: nothing else is listed, named or counted, so no placeholder rows.
    groupsOf(t) {
      const boards = P.shownBoards(t), groups = [];
      for (const s of P.shownSpaces(t)) { const inSpace = boards.filter((b) => b.workspaceId === s.id); if (inSpace.length) groups.push({ workspace: s, boards: inSpace }); }
      return groups;
    },
    boardUrls(id) { return { board: this.endpoint(this.boardPath(id)), records: this.endpoint(this.boardPath(id, "/records")), export: this.endpoint(this.boardPath(id, "/records/export")) }; },
    // Shown as "GET <url>" (or POST for a write key's create); Copy copies the address alone.
    endpointRow(label, url, verb = "GET") { return `<div class="apitok-copy-row apikey-endpoint"><dt>${this.esc(label)}</dt><dd><code><span class="apikey-verb">${verb}</span> ${this.esc(url)}</code>${this.copyButton(url, label)}</dd></div>`; },
    // Plain text for "Copy all endpoints": names, IDs and addresses. Never the secret.
    endpointsText(t) {
      if (!t) return "";
      const write = P.accessOf(t) === "read_write";
      const lines = [`JARC API key: ${t.name} (${t.prefix}…, ${P.accessLabel(t).toLowerCase()})`, `Base URL: ${this.endpoint("")}`, "Header: Authorization: Bearer YOUR_JARC_API_TOKEN", "",
        "Primary: Export = every record of the board (NDJSON), no dates, no page size. Complete ONLY when the last line is",
        "  {\"type\":\"end\",\"complete\":true}; an end line with \"complete\":false (10-minute response limit) means continue with cursor=;",
        "  no end line means incomplete. One export per key at a time (429 EXPORT_IN_PROGRESS: wait Retry-After). Keep each record id once.",
        "Advanced: Records = one page (100 by default, at most 500 with limit=); follow pagination.nextCursor. A last page only finishes that query.", ""];
      if (write) lines.push("Writes: Content-Type: application/json. Create needs an Idempotency-Key header; update and archive need expectedVersion.", `  Update:  PATCH ${this.endpoint("/records/RECORD_ID")}`, `  Archive: POST ${this.endpoint("/records/RECORD_ID/archive")}`, "");
      for (const g of this.groupsOf(t)) {
        lines.push(`${g.workspace.name}`);
        for (const b of g.boards) { const u = this.boardUrls(b.id); lines.push(`  ${b.name} (${b.id})`, `    Board:   GET ${u.board}`, `    Export:  GET ${u.export}`, `    Records: GET ${u.records}`); if (write) lines.push(`    Create:  POST ${u.records}`); }
        lines.push("");
      }
      return lines.join("\n").trimEnd();
    },
    connectionHtml(t) {
      const groups = this.groupsOf(t), first = groups[0]?.boards[0]?.id || "BOARD_ID", write = P.accessOf(t) === "read_write";
      const board = (b) => { const u = this.boardUrls(b.id); return `<li class="apikey-conn-board"><div class="apikey-conn-name"><strong>${this.esc(b.name)}</strong><span><code>${this.esc(b.id)}</code>${this.copyButton(b.id, "Board ID", "Copy ID")}</span></div><dl class="apitok-copy-list">${this.endpointRow("Board endpoint", u.board)}${this.endpointRow("Export endpoint (primary: every record)", u.export)}${this.endpointRow("Records endpoint (advanced: one page)", u.records)}${write ? this.endpointRow("Create a record", u.records, "POST") : ""}</dl></li>`; };
      const writeNote = write ? `<p class="account-note">This key can also write records. Create with <code>POST</code> on a board's records endpoint and an <code>Idempotency-Key</code> header; update with <code>PATCH /records/RECORD_ID</code> and archive with <code>POST /records/RECORD_ID/archive</code>, both with the <code>expectedVersion</code> you read. Developer → Documentation has examples. It never deletes records or changes columns.</p>` : "";
      return `<section class="apikey-conn" aria-labelledby="apikey-conn-title"><div class="apikey-section-head"><h3 id="apikey-conn-title">Authorized boards and endpoints</h3><button type="button" class="button secondary small" data-action="apitok-copy-all" data-copy="${this.esc(this.endpointsText(t))}">Copy all endpoints</button></div>
        <dl class="apitok-copy-list">${this.copyRow("Base URL", this.endpoint(""), "Base URL")}${this.copyRow("Header", "Authorization: Bearer YOUR_JARC_API_TOKEN", "Header")}</dl>
        ${groups.length ? groups.map((g) => `<div class="apikey-conn-ws"><h4>${this.esc(g.workspace.name)} <small>${g.boards.length} board${g.boards.length === 1 ? "" : "s"}</small></h4><ul class="apikey-conn-list">${g.boards.map((b) => board(b)).join("")}</ul></div>`).join("") : ""}
        <p class="account-note"><strong>Primary:</strong> the <strong>export endpoint</strong> (<code>GET …/records/export</code>) returns every record of the board in one streamed response (NDJSON), with no dates and no page size. It is complete <strong>only</strong> when its last line is <code>{"type":"end","complete":true}</code>: a response without that line is incomplete. A response stops after 10 minutes with <code>"complete":false</code> and a <code>cursor</code>: continue from it. Each key runs one export at a time (another gets <code>429 EXPORT_IN_PROGRESS</code>: wait <code>Retry-After</code>).</p>
        <p class="account-note"><strong>Advanced:</strong> the <strong>records endpoint</strong> returns one page, 100 records by default (up to 500 with <code>?limit=500</code>), with <code>pagination.nextCursor</code> for the next page. <code>pagination.complete: true</code> on the last page means only that this query is finished, not that you hold all the data. The <strong>board endpoint</strong> returns the board with its columns and groups. Each board is read separately: there is no single request for several boards.</p>${writeNote}</section>
        <section class="apikey-connect" aria-labelledby="apikey-connect-title"><h3 id="apikey-connect-title">Connect an application</h3>
        <ol class="apikey-howto"><li>Store the API key in the application's secure credentials, never in the address or a shared file.</li><li>Send it with every request as <code>Authorization: Bearer YOUR_JARC_API_TOKEN</code>.</li><li>Read every record with the export endpoint (the Primary examples). Treat a missing <code>{"type":"end","complete":true}</code> line as a failure, follow <code>"complete":false</code> end lines to their cursor, keep each record id once, and wait <code>Retry-After</code> on <code>429</code> or <code>503</code>. Page through <code>/records</code> (the Advanced examples) only when your tool can't read a streamed response.</li></ol>
        <label class="apikey-example-pick">Example<select data-action="apitok-conn-example" data-board="${this.esc(first)}">${EXAMPLES.map(([id, label]) => `<option value="${id}">${this.esc(label)}</option>`).join("")}</select></label>
        <div id="apikey-example">${this.exampleHtml(EXAMPLES[0][0], first)}</div></section>`;
    },
    showExample(kind) {
      const pick = document.querySelector('#overlay-root [data-action="apitok-conn-example"]'), box = document.querySelector("#apikey-example");
      if (box) box.innerHTML = this.exampleHtml(kind, pick?.dataset.board || "BOARD_ID");
    },
    // Copy-ready examples with a placeholder in place of the secret. They come from ApiTokenDocs.examples (loaded before this
    // file), the same tested code as Developer → Documentation: the Primary ones read every record with the export and fail
    // without its final complete end line; the Advanced ones page through /records and fail unless the paged query finished.
    exampleHtml(kind, boardId) {
      const base = this.endpoint("");
      const label = EXAMPLES.find(([id]) => id === kind)?.[1] || "Example";
      const ex = window.ApiTokenDocs.examples(window.location.origin, boardId);
      const automateHow = `ADVANCED: pages through /records. A finished loop means this paged query is finished; for every record, prefer\nthe export endpoint from a script (the Primary examples).\nPower Automate: a "Do until" loop around this HTTP action reads every page (500 records each).\n  1. Initialize variable cursor (String, empty = the first page) and records (Array).\n  2. Do until @empty(variables('cursor')), with Change limits → Count 5000 and Timeout PT12H.\n     The defaults (60 rounds = 30,000 records, or 1 hour) stop the loop early WITHOUT an error.\n  3. Inside: this HTTP action; Append to array records: body('HTTP')?['items'];\n     Set variable cursor: @{coalesce(body('HTTP')?['pagination']?['nextCursor'], '')}\n  4. After the loop, a Condition: unless body('HTTP')?['pagination']?['hasMore'] is false, Terminate as Failed (incomplete).\n  The retry policy asks for the SAME page again after 429 or 503. Power Automate's retry policy can't read Retry-After,\n  so it waits a fixed minute: at least the longest Retry-After the per-minute read limit sends (60 s). Keep the key in a secure environment variable or\n  Azure Key Vault, and turn on Secure Inputs and Outputs. For very large boards, use the export endpoint from a script.\n\n`;
      const text = ({
        powerbi: ex.m,
        automate: automateHow + ex.automate,
        n8n: ex.n8n,
        apps: ex.apps,
        fetch: ex.jsExport,
        python: ex.python,
        postman: `${ex.postman}\n\nBase URL for other requests: ${base}`,
        curl: ex.curlExport
      })[kind] || "";
      return this.codeBlock("conn", label, text);
    }
  });
})();
