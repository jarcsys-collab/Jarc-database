// Board groups (Phase 8) and the board toolbar's menus. Loaded after AppView.js: adds view methods to AppView and
// defines BoardGroupActions, which AppController uses for every "group-…" and "toolbar-…" action.
//
// Permanent groups are the board's own data (BoardModel: groups, groupMeta, groupOf). The view's "Group by" is
// presentation only: it sections the current view by a column's values and never changes a record or a group.
Object.assign(AppView.prototype, {
  // ---- Table with the board's groups
  // One table, one header: each group is a <tbody> (its header row, then its records and an Add record row), so
  // column resizing, reordering and visibility work across the whole board.
  boardGroupsView(rows, model) {
    const filtering = model.filtersActive ?? Boolean(model.query || model.status !== "All" || model.quickFilter !== "all" || model.columnFilter || model.personFilter);
    const known = new Set(model.board.groups), archived = new Set(model.archivedGroupNames), editable = !model.board.source?.readOnly;
    // One pass over the rows (not one per group): each row goes to its group's list, keeping the rows' order.
    const byGroup = new Map(model.board.groups.map((name) => [name, []])), loose = [];
    for (const r of rows) { const list = byGroup.get(model.groupOf(r)); if (list) list.push(r); else loose.push(r); }
    // A search applied here only (search index off) that shows nothing yet: no rows are reserved for unloaded records (most
    // or all won't match), the controller loads one page at a time, group by group (AppController.syncVirtual), and a group
    // searched to its end is left out. With any match shown, everything is as for other views.
    this.searchEmpty = Boolean(filtering && !rows.length && model.textHereOnly);
    const sections = model.activeGroups.map((name) => ({ name, rows: byGroup.get(name) }))
      .filter((s) => !filtering || s.rows.length || (model.groupDisplayCount?.(s.name, 0) > 0 && !(this.searchEmpty && model.groupSearchedEmpty?.(s.name))));
    const shown = [...sections.flatMap((s) => (model.isGroupCollapsed(s.name) ? [] : s.rows)), ...loose];
    // Large board: only the rows near the viewport are in the page; the rest are spacers (see groupRowsHtml).
    const large = !this.printAll && (rows.length >= AppView.VIRTUAL_ROWS || Boolean(model.serverView));
    this.virtual = large ? new Map() : null;
    const bodies = sections.map((s) => this.groupSection(model, s.name, s.rows, { editable, large })).join("") + (loose.length ? this.groupSection(model, "", loose, { editable, loose: true, large }) : "");
    const hiddenCount = [...archived].reduce((n, name) => n + (byGroup.get(name)?.length || 0), 0);
    // The board's end actions (Add new group, archived groups) are the table's last <tbody>, after every group and everything
    // a group still reserves (unloaded pages, "Loading more"), so they show only at the true end of a long board and right
    // after the content of a short or collapsed one. Their cell spans the whole table and holds them sticky on the left, like
    // the group headings, so they stay in view however far the table is scrolled sideways. Editors only, as before.
    const endButtons = `${editable ? `<button type="button" class="add-group-button" data-action="group-new">${icon("plus")}<span>Add new group</span></button>` : ""}${archived.size ? `<button type="button" class="link-button archived-groups-button" data-action="group-archived" aria-haspopup="menu">${archived.size} archived group${archived.size === 1 ? "" : "s"}${hiddenCount ? ` · ${hiddenCount} record${hiddenCount === 1 ? "" : "s"}` : ""}</button>` : ""}`;
    const end = endButtons ? `<div class="board-end-actions">${endButtons}</div>` : "";
    // Such a search searched to the end with no match: the message, then the end actions, inside the list (full height).
    const quiet = `<div class="quiet-empty">${icon("records")}<span><strong>No records match</strong></span></div>`, inList = !bodies && this.searchEmpty;
    // Not before the count is in or after a failure (the records indicator says which). Until then, while pages are still coming:
    // how many loaded records the text has been checked against, out of the view's total when that's consistent with them.
    const progress = this.searchEmpty ? model.searchProgress : null, n = (x) => Number(x).toLocaleString();
    const checking = progress ? `<div class="search-progress" role="status"><span class="loading-spinner" aria-hidden="true"></span><span>Searched ${n(progress.checked)}${progress.total !== null ? ` of ${n(progress.total)}` : ""} record${(progress.total ?? progress.checked) === 1 ? "" : "s"}…</span></div>` : "";
    const endCell = (inList && model.searchSettled ? quiet : checking) + end;
    const endBody = endCell ? `<tbody class="board-end-actions-body"><tr class="board-end-row"><td colspan="${model.visibleColumns.length + model.systemColumnCount + 3}">${endCell}</td></tr></tbody>` : "";
    const table = bodies || inList ? this.table(shown, model, "", bodies + endBody) : `${quiet}${end}`;
    return `<section class="data-region board-groups">${table}</section>`;
  },
  groupHeaderRow(model, { name, label, color, count, collapsed, loose = false, editable = true, note = "", toggle = true, ids = [] }) {
    const span = model.visibleColumns.length + model.systemColumnCount + 3;
    return `<tr class="group-header-row"><th colspan="${span}" scope="rowgroup"><div class="group-header">
      ${toggle ? `<button type="button" class="group-toggle" data-action="group-toggle" data-group="${this.attr(name)}" aria-expanded="${!collapsed}" aria-label="${collapsed ? "Expand" : "Collapse"} ${this.attr(label)}" ${loose ? "disabled" : ""}>${icon("chevron")}</button>` : `<span class="group-toggle is-static" aria-hidden="true">${icon("group")}</span>`}
      <h3 class="group-name">${!loose && editable && toggle ? `<button type="button" data-action="group-rename" data-group="${this.attr(name)}" aria-description="Rename group" data-tooltip="${this.attr(label)}">${this.escape(label)}</button>` : `<span>${this.escape(label)}</span>`}</h3>
      <span class="group-count">${count} record${count === 1 ? "" : "s"}</span>${note ? `<small class="group-note">${note}</small>` : ""}
      ${loose && editable && count && model.activeGroups.length ? `<button type="button" class="button secondary small loose-move" data-action="group-pick" data-ids="${this.attr(ids.join(","))}" title="Records saved without a group. Choose where they belong — nothing moves until you pick a group.">${icon("group")} Move to a group…</button>` : ""}
      ${!loose && toggle ? `<button type="button" class="icon-button group-menu-button" data-action="group-menu" data-group="${this.attr(name)}" aria-haspopup="menu" aria-label="Actions for group ${this.attr(label)}">${icon("more")}</button>` : ""}
    </div></th></tr>`;
  },
  // The rows of a group that are near the viewport, between spacers that keep the scroll height right. The controller moves
  // the range as the table scrolls and rebuilds only that group's body (AppController.syncVirtual).
  groupRowsHtml(model, name, rows) {
    const key = `group:${name}`, span = model.visibleColumns.length + model.systemColumnCount + 3, h = this.rowHeight || AppView.ROW_HEIGHT;
    const first = !this.virtual.size, range = this.rowRanges?.get(key) || (first ? [0, AppView.ROW_WINDOW] : [0, 0]);
    const start = Math.min(range[0], rows.length), end = Math.min(range[1], rows.length);
    this.virtual.set(key, { name, count: rows.length, start, end });
    const spacer = (n) => (n > 0 ? `<tr class="row-spacer" aria-hidden="true" data-rows="${n}"><td colspan="${span}" style="height:${this.spacerHeight(n)}px"></td></tr>` : "");
    const more = model.groupHasMore?.(name), reserved = more && !this.searchEmpty ? model.groupReservedRows(name, rows.length) : 0;
    return spacer(start) + rows.slice(start, end).map((row) => this.row(row, model)).join("") + spacer(rows.length - end) + (more ? `<tr class="rows-loading" data-more-group="${this.attr(name)}"><td></td><td colspan="${span - 1}"><span class="empty-table-note">Loading more records…</span></td></tr>` : "") + (reserved > 0 ? `<tr class="row-spacer row-reserved" aria-hidden="true" data-rows="${reserved}"><td colspan="${span}" style="height:${this.spacerHeight(reserved)}px;background-size:100% ${this.rowPitch || h}px"></td></tr>` : "");
  },
  // Moves a group's window by adding and removing only the rows that enter and leave, so a wide board doesn't redraw rows that
  // stay in view. → false when the rows on screen aren't what was last drawn: the caller then rebuilds the group.
  moveGroupWindow(body, model, name, rows, [from, to]) {
    const key = `group:${name}`, info = this.virtual?.get(key), h = this.rowHeight || AppView.ROW_HEIGHT;
    if (!info || info.count !== rows.length || to <= from || to <= info.start || from >= info.end) return false;
    const shown = [...body.querySelectorAll(":scope > tr[data-record-context]")];
    if (shown.length !== info.end - info.start || shown.some((tr, i) => tr.dataset.recordContext !== String(rows[info.start + i]?.id))) return false;
    const staying = shown.filter((tr, i) => { const at = info.start + i; if (at >= from && at < to) return true; tr.remove(); return false; });
    if (!staying.length) return false;
    const html = (a, b) => rows.slice(a, b).map((row) => this.row(row, model)).join("");
    if (from < info.start) staying[0].insertAdjacentHTML("beforebegin", html(from, info.start));
    if (to > info.end) staying.at(-1).insertAdjacentHTML("afterend", html(info.end, to));
    for (const spacer of body.querySelectorAll(":scope > tr.row-spacer:not(.row-reserved)")) spacer.remove();
    const spacer = (n) => (n > 0 ? `<tr class="row-spacer" aria-hidden="true" data-rows="${n}"><td colspan="${model.visibleColumns.length + model.systemColumnCount + 3}" style="height:${this.spacerHeight(n)}px"></td></tr>` : "");
    const now = [...body.querySelectorAll(":scope > tr[data-record-context]")];
    now[0].insertAdjacentHTML("beforebegin", spacer(from));
    now.at(-1).insertAdjacentHTML("afterend", spacer(rows.length - to));
    this.virtual.set(key, { name, count: rows.length, start: from, end: to });
    return true;
  },
  groupSection(model, name, rows, { editable, loose = false, large = false }) {
    const collapsed = !loose && model.isGroupCollapsed(name), color = loose ? "#94a3b8" : model.groupColor(name), label = loose ? "No group" : name;
    const head = this.groupHeaderRow(model, { name, label, color, count: model.groupDisplayCount ? model.groupDisplayCount(name, rows.length) : rows.length, collapsed, loose, editable, ids: loose ? rows.map((r) => r.id) : [], note: loose ? "Saved without a group" : "" });
    const body = collapsed ? "" : (large ? this.groupRowsHtml(model, name, rows) : rows.map((row) => this.row(row, model)).join("")) + (editable && !loose ? this.quickAddRow(model, name, !rows.length && !model.groupDisplayCount?.(name, 0)) : "");
    return `<tbody class="board-group ${collapsed ? "is-collapsed" : ""} ${loose ? "is-loose" : ""}" style="--group-color:${this.cssColor(color)}" data-group="${this.attr(name)}" ${large && !collapsed ? `data-window-key="${this.attr(`group:${name}`)}"` : ""} aria-label="${this.attr(label)}">${head}${body}</tbody>`;
  },
  // View Group by: sections by a column's values (presentation only; no group actions).
  columnGroupsView(rows, model) {
    const column = model.groupByColumn, buckets = new Map();
    const order = column.type === "owner" ? [] : column.type === "checkbox" ? ["Checked", "Unchecked"] : model.effectiveOptions(column);
    for (const value of order) buckets.set(value, []);
    for (const r of rows) { const v = model.groupValue(r, column); (buckets.get(v) || buckets.set(v, []).get(v)).push(r); }
    const list = [...buckets].filter(([, l]) => l.length);
    if (!list.length) return `<section class="data-region board-groups"><div class="quiet-empty">${icon("records")}<span><strong>No records match</strong></span></div></section>`;
    const large = rows.length > AppView.LARGE_BOARD_ROWS;
    const rowsOf = (value, l, i) => { const key = `view:${column.key}:${value}`, shown = large ? l.slice(0, this.rowLimit(model, key, i ? AppView.ROW_WINDOW_NEXT_GROUP : AppView.ROW_WINDOW)) : l; return shown.map((row) => this.row(row, model)).join("") + (shown.length < l.length ? this.moreRowsRow(model, key, shown.length, l.length) : ""); };
    const bodies = list.map(([value, l], i) => `<tbody class="board-group view-group" style="--group-color:${this.cssColor(model.optionColor?.(column, value), "#64748b")}" data-view-group="${this.attr(value)}">${this.groupHeaderRow(model, { name: value, label: value, count: l.length, toggle: false, note: `Grouped by ${this.escape(column.label)}` })}${rowsOf(value, l, i)}</tbody>`).join("");
    return `<section class="data-region board-groups">${this.table(rows, model, "", bodies)}</section>`;
  },

  // ---- Group menus and dialogs
  collapseShortcutLabel() { return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || "") ? "⌘ G" : "Ctrl G"; },
  showGroupMenu(model, name) {
    const editable = !model.board.source?.readOnly, collapsed = model.isGroupCollapsed(name), list = model.board.groups, i = list.indexOf(name);
    const item = (action, ic, label, extra = "") => `<button role="menuitem" data-action="${action}" data-group="${this.attr(name)}" ${extra}>${icon(ic)} ${label}</button>`;
    const swatch = (c) => `<button type="button" role="menuitemradio" aria-checked="${model.groupColor(name) === c.value}" class="color-swatch" data-action="group-color" data-group="${this.attr(name)}" data-color="${c.value}" style="--swatch:${c.value}" aria-label="${c.name}" title="${c.name}"></button>`;
    const swatches = BoardModel.GROUP_COLORS.map(swatch).join("") + `</div><div class="swatch-row is-soft" role="group" aria-label="Muted colours">` + BoardModel.GROUP_SOFT.map(swatch).join("") + `</div><div class="swatch-row swatch-actions"><button type="button" class="link-button" data-action="group-rename" data-group="${this.attr(name)}">Custom…</button><button type="button" class="link-button" data-action="group-color-reset" data-group="${this.attr(name)}" ${model.board.groupMeta?.[name]?.color ? "" : "disabled"}>Reset to default</button>`;
    document.querySelector("#overlay-root").innerHTML = `<div class="popover group-menu-popover" role="menu" aria-label="Group ${this.attr(name)}"><div class="popover-title"><strong style="color:${this.cssColor(model.groupColor(name))}">${this.escape(name)}</strong><small>${(n=>`${n} record${n===1?"":"s"}`)(model.groupRows(name).length)}</small></div>
      ${item("group-toggle", "chevron", collapsed ? "Expand this group" : "Collapse this group")}${item("group-collapse-all", "layout", `Collapse all groups <kbd class="menu-kbd">${this.collapseShortcutLabel()}</kbd>`, 'aria-keyshortcuts="Control+G Meta+G"')}${item("group-expand-all", "layout", "Expand all groups")}
      ${editable ? `<div class="menu-divider" role="separator"></div>${item("group-add-record", "plus", "Add record")}${item("group-new-below", "plus", "Add group below")}${item("group-rename", "edit", "Rename group")}<div class="menu-section-label" role="presentation">Group colour · shared</div><div class="swatch-row" role="group" aria-label="Official JARC colours">${swatches}</div>
      <div class="menu-divider" role="separator"></div>${item("group-duplicate", "copy", "Duplicate group")}${item("group-duplicate-records", "copy", "Duplicate with records")}${item("group-move-up", "arrowUp", "Move group up", i <= 0 ? "disabled" : "")}${item("group-move-down", "arrowDown", "Move group down", i >= list.length - 1 ? "disabled" : "")}
      <div class="menu-divider" role="separator"></div>${item("group-archive", "archive", "Archive group", model.activeGroups.length <= 1 ? 'disabled title="A board keeps at least one visible group"' : "")}${item("group-delete", "trash", "Delete group", `class="danger" ${list.length <= 1 ? 'disabled title="A board keeps at least one group"' : ""}`)}` : `<p class="menu-note">This board is synced from monday.com and is read-only.</p>`}
    </div>`;
  },
  showGroupForm(model, { mode = "new", name = "", at = null } = {}) {
    const current = mode === "rename" ? name : model.uniqueGroupName("New group"), color = mode === "rename" ? model.groupColor(name) : model.nextGroupColor();
    const own = mode === "rename" ? model.board.groupMeta?.[name]?.color || "" : color, known = [...BoardModel.GROUP_COLORS, ...BoardModel.GROUP_SOFT].some((c) => c.value === own);
    const swatches = [...BoardModel.GROUP_COLORS, ...BoardModel.GROUP_SOFT].map((c) => `<label class="color-choice" title="${c.name}"><input type="radio" name="color" value="${c.value}" ${c.value === own ? "checked" : ""}><span style="--swatch:${c.value}" aria-hidden="true"></span><span class="sr-only">${c.name}</span></label>`).join("");
    this.overlay(`<form class="modal small-modal group-form" data-action="group-form" data-mode="${mode}" data-group="${this.attr(name)}" data-at="${at ?? ""}"><div class="modal-head"><div><div class="eyebrow">${this.escape(model.board.name)}</div><h2>${mode === "rename" ? "Rename group" : "New group"}</h2></div>${this.closeButton()}</div>
      <label class="field">Group name<input name="name" value="${this.attr(current)}" maxlength="200" required autofocus autocomplete="off"></label>
      <fieldset class="color-field"><legend>Colour</legend><div class="color-choices">${swatches}${mode === "rename" ? `<label class="color-choice is-default" title="Default colour"><input type="radio" name="color" value="" ${own ? "" : "checked"}><span aria-hidden="true" style="--swatch:${this.cssColor(color)}">A</span><span class="sr-only">Default colour</span></label>` : ""}</div>
        <div class="group-color-custom"><label>Custom HEX <input type="text" name="custom" data-action="group-color-hex" value="${own && !known ? this.attr(own) : ""}" placeholder="#00a5a8" maxlength="7" spellcheck="false" autocomplete="off"></label><input type="color" data-action="group-color-picker" value="${this.attr(this.cssColor(color))}" aria-label="Pick a custom group colour"><span class="group-color-preview" style="--group-color:${this.cssColor(color)}" aria-live="polite"><i></i><strong>${this.escape(current)}</strong></span></div></fieldset>
      <div class="modal-actions"><button type="button" class="button secondary" data-action="close-overlay">Cancel</button><button class="button primary" type="submit">${mode === "rename" ? "Save" : "Create group"}</button></div></form>`);
  },
  showGroupDelete(model, name) {
    const count = model.groupDisplayCount ? model.groupDisplayCount(name, model.groupRows(name).length) : model.groupRows(name).length, others = model.board.groups.filter((g) => g !== name);
    const choices = count ? `<fieldset class="delete-choice"><legend>${count} record${count === 1 ? "" : "s"} in this group</legend>
      <label class="radio-row"><input type="radio" name="mode" value="move" checked> Move them to <select name="moveTo" aria-label="Move records to">${others.map((g) => `<option value="${this.attr(g)}">${this.escape(g)}</option>`).join("")}</select></label>
      <label class="radio-row danger-text"><input type="radio" name="mode" value="delete"> Delete them permanently</label></fieldset>` : `<input type="hidden" name="mode" value="move"><input type="hidden" name="moveTo" value="${this.attr(others[0] || "")}">`;
    this.overlay(`<form class="modal small-modal" data-action="group-delete-form" data-group="${this.attr(name)}"><div class="modal-head"><div><div class="eyebrow">Delete group</div><h2>Delete “${this.escape(name)}”?</h2></div>${this.closeButton()}</div><p>${count ? "Choose what happens to its records." : "This group has no records."} Archive the group instead to hide it and keep it restorable.</p>${choices}<div class="modal-actions"><button type="button" class="button secondary" data-action="close-overlay">Cancel</button><button class="button danger" type="submit">Delete group</button></div></form>`);
  },
  showArchivedGroups(model) {
    const editable = !model.board.source?.readOnly;
    document.querySelector("#overlay-root").innerHTML = `<div class="popover group-menu-popover" role="menu" aria-label="Archived groups"><div class="popover-title"><strong>Archived groups</strong><small>Hidden from the table</small></div>${model.archivedGroupNames.map((g) => `<div class="archived-group-row"><span class="group-dot" style="background:${this.cssColor(model.groupColor(g))}"></span><span>${this.escape(g)} <small>${model.groupRows(g).length}</small></span>${editable ? `<button role="menuitem" class="button secondary small" data-action="group-restore" data-group="${this.attr(g)}">Restore</button>` : ""}</div>`).join("")}</div>`;
  },

  // Move records to a group: the record menu (one record) or the bulk bar (the selection).
  showGroupPicker(model, ids) {
    const current = ids.length === 1 ? model.groupOf(model.rows.find((r) => String(r.id) === String(ids[0]))) : null;
    document.querySelector("#overlay-root").innerHTML = `<div class="popover toolbar-menu-popover" role="menu" aria-label="Move to group"><div class="menu-section-label" role="presentation">Move ${ids.length === 1 ? "record" : `${ids.length} records`} to</div>${model.activeGroups.map((g) => `<button role="menuitemradio" aria-checked="${g === current}" class="${g === current ? "is-selected" : ""}" data-action="group-move-records" data-group="${this.attr(g)}" data-ids="${this.attr(ids.join(","))}"><span class="group-dot" style="background:${this.cssColor(model.groupColor(g))}"></span>${this.escape(g)}</button>`).join("")}</div>`;
  },
  // ---- Toolbar dropdowns (custom menus: themed in light and dark mode, unlike native select popups)
  toolbarMenuButton(kind, label, { active = false, iconName = "", title = "" } = {}) {
    return `<button type="button" class="tool-button menu-button ${active ? "active" : ""}" data-action="toolbar-menu" data-menu="${kind}" aria-haspopup="menu" aria-expanded="false" ${title ? `title="${this.attr(title)}"` : ""}>${iconName ? icon(iconName) : ""}<span>${label}</span>${icon("chevron")}</button>`;
  },
  // The items of one filter section (used by the Filter menu).
  toolbarMenuSection(model, kind, radio) {
    radio.kind = kind;
    let html = "";
    // T1: each choice reads and writes the board's one filter (BoardModel.quickShow / quickStatus / quickPeople).
    const show = model.quickShow ?? model.quickFilter, status = model.quickStatus ?? model.status, people = model.quickPeople ?? (model.personFilter ? [model.personFilter] : []);
    if (kind === "quick") html = [["all", "All records"], ["mine", "My records"], ["due", "Due soon"], ["recent", "Recently updated"]].map(([v, t]) => radio(v, t, show === v)).join("");
    if (kind === "status") { const statuses = model.statusColumn?.options?.length ? model.statusColumn.options : [...new Set(model.rows.map((r) => r[model.statusColumn?.key]).filter(Boolean))]; html = radio("All", "All statuses", status === "All") + statuses.map((s) => radio(s, this.pill(s, model.optionColor?.(model.statusColumn, s)), status === s)).join(""); }
    if (kind === "person") { html = radio("", "Everyone", !people.length) + this.peopleChoices(model).map((p) => radio(p, this.personChoiceLabel(model, p), people.length === 1 && people[0] === p)).join(""); }
    radio.kind = null;
    return html;
  },
  // Who the Person filter offers: "Me" (whoever is viewing) first, then everyone assigned on this board, then the workspace's
  // other people (GET /workspaces/:id/people: its members, or everyone under shared access — never more than that list shows),
  // then anyone chosen. The viewer's own entry is "Me".
  peopleChoices(model) {
    const key = model.ownerColumn?.key, chosen = model.quickPeople || [], me = model.me;
    const assigned = model.rows.flatMap((r) => model.valueList(r[key])), workspace = [...(model.people?.keys?.() || [])].sort((a, b) => model.personLabel(a).localeCompare(model.personLabel(b)));
    return [...new Set(["@me", ...assigned, ...workspace, ...chosen])].filter((p) => p !== me || chosen.includes(p));
  },
  personChoiceLabel(model, p) {
    const name = p === "@me" ? "Me" : model.personLabel(p);
    return `<span class="person-avatar" aria-hidden="true">${this.escape(p === "@me" ? "Me" : this.initials(name))}</span> ${this.escape(name)}${p === "@me" ? ' <small class="menu-hint">whoever is viewing</small>' : ""}`;
  },
  // The quick panel's header: how many records show, and the conditions as chips (T2 replaces this with value lists).
  quickFilterHead(model) {
    const q = model.quickProjection || { rules: [], advanced: 0, readOnly: false }, server = model.serverView, shown = model.visibleRows?.length ?? 0;
    const total = server ? null : model.rows.filter((r) => (model.showArchived ? r.archived : !r.archived)).length;
    const count = server ? (Number.isFinite(server.total) ? `${server.total.toLocaleString()} record${server.total === 1 ? "" : "s"} match` : "Counting records…") : `Showing ${shown.toLocaleString()} of ${total.toLocaleString()} records`;
    const chips = q.rules.map((r, i) => `<button role="menuitem" class="quick-chip" data-action="remove-filter" data-key="rule" data-index="${i}" aria-description="Remove this condition">${this.filterRuleText(model, r)} ${icon("close")}</button>`).join("");
    const more = q.advanced ? `<button role="menuitem" class="quick-chip quick-chip-advanced" data-action="view-filter">${q.readOnly ? `${q.advanced} condition${q.advanced === 1 ? "" : "s"} joined by “any of these”` : `+ ${q.advanced} advanced condition${q.advanced === 1 ? "" : "s"}`} · Edit in advanced</button>` : "";
    const note = q.readOnly ? `<p class="menu-note" role="note">These conditions match any of them, so they can only be changed in Advanced filters.</p>` : "";
    return `<div class="quick-filter-head" role="presentation"><strong>Quick filters</strong><small class="quick-filter-count" role="status">${count}</small></div>${chips || more ? `<div class="quick-chips" role="presentation">${chips}${more}</div>` : ""}${note}`;
  },
  showToolbarMenu(model, kind) {
    let kindNow = kind;
    const radio = (value, label, on, extra = "") => `<button role="menuitemradio" aria-checked="${on}" class="${on ? "is-selected" : ""}" data-action="toolbar-choose" data-menu="${this.attr(radio.kind || kindNow)}" data-value="${this.attr(value)}" ${extra}>${label}</button>`;
    let title = "", body = "";
    if (kind === "new") { title = "Create"; body = `<button role="menuitem" data-action="open-form">${icon("plus")} New record</button><button role="menuitem" data-action="group-new">${icon("group")} New group</button>`; }
    if (kind === "quick") { title = "Show"; body = [["all", "All records"], ["mine", "My records"], ["due", "Due soon"], ["recent", "Recently updated"]].map(([v, t]) => radio(v, t, model.quickFilter === v)).join(""); }
    if (kind === "status") { const statuses = model.statusColumn?.options?.length ? model.statusColumn.options : [...new Set(model.rows.map((r) => r[model.statusColumn?.key]).filter(Boolean))]; title = model.statusColumn?.label || "Status"; body = radio("All", "All statuses", model.status === "All") + statuses.map((s) => radio(s, this.pill(s, model.optionColor?.(model.statusColumn, s)), model.status === s)).join(""); }
    if (kind === "person") { title = "Person"; const people = [...new Set(model.rows.flatMap((r) => model.valueList(r[model.ownerColumn?.key])))]; body = radio("", "Everyone", !model.personFilter) + (people.length ? people.map((p) => radio(p, `<span class="person-avatar" aria-hidden="true">${this.escape(this.initials(model.personLabel(p)))}</span> ${this.escape(model.personLabel(p))}`, model.personFilter === p)).join("") : `<p class="menu-note">No one is assigned yet.</p>`); }
    if (kind === "filter" && this.quickFilters) { this.quickFilters.open(); return; } // T2: values with counts (QuickFilters.js)
    if (kind === "filter") {
      // Sections keep their own data-menu (person / status / quick), so each choice applies like its own menu.
      const sub = (k, t) => { const saved = kind; kind = k; const html = this.toolbarMenuSection(model, k, radio); kind = saved; return html ? `<div class="menu-section-label" role="presentation">${t}</div>${html}` : ""; };
      title = "Filter";
      const any = (model.filterConditionCount ?? 0) > 0 || model.personFilter || model.status !== "All" || model.quickFilter !== "all";
      const editable = model.quickEditable !== false;
      let sections = sub("quick", "Show") + (model.statusColumn ? sub("status", this.escape(model.statusColumn.label)) : "") + (model.ownerColumn ? sub("person", "Person") : "");
      if (!editable) sections = sections.replace(/data-action="toolbar-choose"/g, 'data-action="toolbar-choose" disabled aria-disabled="true"');
      const canSave = Boolean(model.activeView && model.viewChanged && model.canManageView?.(model.activeView));
      body = this.quickFilterHead(model) + sections + `<div class="menu-divider" role="separator"></div>${any ? `<button role="menuitem" data-action="toolbar-clear-filters">${icon("close")} Clear filters</button>` : ""}${canSave ? `<button role="menuitem" data-action="save-active-view">Save to this view</button>` : ""}<button role="menuitem" data-action="view-filter">${icon("filter")} Advanced filters…</button>`;
      document.querySelector("#overlay-root").innerHTML = `<div class="popover toolbar-menu-popover quick-filter-panel" role="menu" aria-label="Filter">${body}</div>`;
      return;
    }
    if (kind === "people") {
      // Several people at once (any of them); the menu stays open so more can be ticked.
      const chosen = model.quickPeople || [], editable = model.quickEditable !== false;
      const items = this.peopleChoices(model).map((p) => { const on = chosen.includes(p); return `<button role="menuitemcheckbox" aria-checked="${on}" class="${on ? "is-selected" : ""}" data-action="toolbar-person" data-value="${this.attr(p)}"${editable ? "" : ' disabled aria-disabled="true"'}>${this.personChoiceLabel(model, p)}</button>`; }).join("");
      body = items + (editable ? "" : `<p class="menu-note" role="note">The conditions match any of them, so people can only be changed in Advanced filters.</p>`) + (chosen.length && editable ? `<div class="menu-divider" role="separator"></div><button role="menuitem" data-action="toolbar-person-clear">${icon("close")} Clear person filter</button>` : "");
      const open = document.querySelector("#overlay-root .person-filter-menu");
      if (open) { const focus = document.activeElement?.dataset?.value; open.innerHTML = `<div class="menu-section-label" role="presentation">Person</div>${body}`; if (focus !== undefined) open.querySelector(`[data-value="${CSS.escape(focus)}"]`)?.focus(); return; }
      document.querySelector("#overlay-root").innerHTML = `<div class="popover toolbar-menu-popover person-filter-menu" role="menu" aria-label="Person"><div class="menu-section-label" role="presentation">Person</div>${body}</div>`;
      return;
    }
    if (kind === "groupby") { title = "Group by"; body = radio("", "Board groups", !model.groupBy) + model.groupByColumns.map((c) => radio(c.key, this.escape(c.label), model.groupBy === c.key)).join("") + `<p class="menu-note">Group by changes only how this view is shown.</p>`; }
    document.querySelector("#overlay-root").innerHTML = `<div class="popover toolbar-menu-popover" role="menu" aria-label="${this.attr(title)}"><div class="menu-section-label" role="presentation">${this.escape(title)}</div>${body}</div>`;
  }
});

class BoardGroupActions {
  constructor(controller) { this.c = controller; }
  get model() { return this.c.model; }
  get view() { return this.c.view; }
  done(message, undo = true) { this.view.closeOverlay(); this.c.update(); if (message) this.view.toast(message, undo); }
  // An expanded group's rows fade in (opacity only; skipped for very large groups and with reduced motion).
  revealGroup(name) { const body = document.querySelector(`.board-group[data-group="${CSS.escape(name)}"]`); if (body && body.rows.length <= 60) this.view.play(body, "group-revealing"); }

  onAction(action, target) {
    const model = this.model, name = target.dataset.group ?? "";
    const readOnly = Boolean(model.board?.source?.readOnly);
    if (readOnly && !["group-menu", "group-toggle", "group-collapse-all", "group-expand-all", "group-archived", "toolbar-menu", "toolbar-choose", "toolbar-clear-filters", "toolbar-person", "toolbar-person-clear"].includes(action)) { this.view.toast("This board is synced from monday.com and is read-only"); return; }
    switch (action) {
      case "group-menu": return this.c.togglePanel(`group-menu-${name}`, () => this.view.showGroupMenu(model, name));
      case "group-toggle": { const collapsed = model.toggleGroupCollapsed(name); this.done(); if (!collapsed) this.revealGroup(name); return; }
      case "group-collapse-all": this.view.closeOverlay(); this.c.collapseAllBoardGroups({ via: "menu" }); return;
      case "group-expand-all": model.collapseAllGroups(false); return this.done();
      case "group-archived": return this.c.togglePanel("group-archived", () => this.view.showArchivedGroups(model));
      case "group-new": return this.view.showGroupForm(model, { mode: "new" });
      case "group-new-below": return this.view.showGroupForm(model, { mode: "new", at: model.board.groups.indexOf(name) + 1 });
      case "group-rename": return this.view.showGroupForm(model, { mode: "rename", name });
      case "group-color": if (model.setGroupColor(name, target.dataset.color)) this.done("Group colour changed"); else this.view.closeOverlay(); return;
      case "group-color-reset": if (model.resetGroupColor(name)) this.done("Group colour reset"); else this.view.closeOverlay(); return;
      case "group-add-record": { this.view.closeOverlay(); if (model.isGroupCollapsed(name)) model.toggleGroupCollapsed(name, false); this.c.update(); const trigger = this.c.root.querySelector(`.board-group[data-group="${CSS.escape(name)}"] [data-action="inline-add"]`); if (trigger) this.c.startInlineAdd(trigger); return; }
      case "group-duplicate": case "group-duplicate-records": {
        if (action === "group-duplicate-records" && model.serverView) { this.view.closeOverlay(); this.view.toast("A board this large can't duplicate a group with its records yet. Nothing was changed."); return; } const copy = model.duplicateGroup(name, { withRecords: action === "group-duplicate-records" }); return this.done(copy ? `Created ${copy}${action === "group-duplicate-records" ? " (records copied without files or updates)" : ""}` : ""); }
      case "group-move-up": case "group-move-down": if (model.moveGroup(name, action === "group-move-up" ? -1 : 1)) this.done("Group moved"); return;
      case "group-archive": if (model.archiveGroup(name, true)) this.done(`Archived ${name}`); else this.view.toast("A board keeps at least one visible group"); return;
      case "group-restore": if (model.archiveGroup(name, false)) this.done(`Restored ${name}`); return;
      case "group-delete": return this.view.showGroupDelete(model, name);
      case "group-pick": { const ids = target.dataset.id ? [target.dataset.id] : target.dataset.ids ? target.dataset.ids.split(",").filter(Boolean) : [...model.selected].map(String); if (ids.length) this.c.togglePanel("group-pick", () => this.view.showGroupPicker(model, ids)); return; }
      case "group-move-records": { const ids = String(target.dataset.ids || "").split(",").filter(Boolean); const n = model.moveToGroup(ids, name); if (n) model.selected.clear(); return this.done(n ? `Moved ${n} record${n === 1 ? "" : "s"} to ${name}` : ""); }
      case "toolbar-menu": return this.c.togglePanel(`toolbar-${target.dataset.menu}`, () => this.view.showToolbarMenu(model, target.dataset.menu));
      // T1: every filter choice writes the one filter (BoardModel); Clear filters clears every condition.
      case "toolbar-clear-filters": model.clearAllFilters(); model.selected.clear(); return this.done();
      case "toolbar-choose": {
        const value = target.dataset.value ?? "", kind = target.dataset.menu;
        if (kind === "quick") model.setQuickShow(value || "all");
        if (kind === "status") model.setQuickStatus(value || "All");
        if (kind === "person") { if (value) { model.clearPeople(); model.togglePerson(value); } else model.clearPeople(); }
        if (kind === "groupby") model.groupBy = value;
        model.selected.clear();
        return this.done(model.takeQuickNotice?.() || "", false);
      }
      case "toolbar-person": { model.togglePerson(target.dataset.value ?? ""); model.selected.clear(); this.c.update(); this.c.lastTrigger = this.c.root.querySelector('.board-tools [data-menu="people"]') || this.c.lastTrigger; this.view.showToolbarMenu(model, "people"); const root = this.c.root.querySelector("#overlay-root"); if (root) root.dataset.open = "toolbar-people"; return; }
      case "toolbar-person-clear": model.clearPeople(); model.selected.clear(); return this.done();
    }
  }
  onSubmit(action, data, form) {
    const model = this.model;
    if (action === "group-form") {
      const mode = form.dataset.mode, old = form.dataset.group, name = String(data.name || "").trim(), custom = String(data.custom || "").trim(), color = BoardModel.isGroupColor(custom) ? custom.toLowerCase() : String(data.color || "");
      if (custom && !BoardModel.isGroupColor(custom)) { this.view.toast("Use a 6-digit HEX colour like #3b82f6"); return; }
      if (!name) { this.view.toast("Give the group a name"); return; }
      if (mode === "rename") {
        if (name !== old && !model.renameGroup(old, name)) { this.view.showMessage("Group not renamed", "Another group already has that name."); return; }
        if (color) model.setGroupColor(name, color); else model.resetGroupColor(name);
        return this.done("Group updated");
      }
      if (!model.addGroup(name, { color, at: form.dataset.at === "" ? null : Number(form.dataset.at) })) { this.view.showMessage("Group not added", "Use a unique, non-empty group name."); return; }
      if (model.isGroupCollapsed(name)) model.toggleGroupCollapsed(name, false);
      return this.done(`Created ${name}`);
    }
    if (action === "group-delete-form") {
      const name = form.dataset.group, remove = data.mode === "delete";
      if (remove && model.serverView) { this.view.closeOverlay(); this.view.toast("A board this large can't delete a group with its records yet. Move them to another group instead. Nothing was changed."); return; }
        if (!model.deleteGroup(name, data.moveTo, { deleteRecords: remove })) { this.view.showMessage("Group not deleted", "A board keeps at least one group."); return; }
      return this.done(remove ? "Group and its records deleted" : `Group deleted · records moved to ${data.moveTo}`);
    }
  }
}
