// Column System C1/D: one settings panel per column, in place of the overlapping screens it replaces (the "More settings"
// drawer, the separate label editor and the one-or-several values switch; the quick Rename dialog stays for the menu).
// Every section uses an existing API:
//   • Name, description, required, field identifier and default value → PATCH the board's columns (BoardModel.editColumn
//     and updateColumnConfig), as before. The default value is shown for the types whose registry entry lists "default".
//   • Labels (Status, Priority) and options (Dropdown) → the existing options call (PUT …/columns/:key/options) through
//     AppController.applyColumnOptions; removing labels that records use still asks first, with the count.
//     Removing labels is offered to workspace admins only; members can rename, add and reorder.
//   • Dropdown one ↔ several values → the existing toggle and its S0-A check (toggle-column-multiple), workspace admins only.
//   • Display (G3 / D12: the column's optional `settings`) → BoardModel.setColumnSettings, PATCH the board's columns. Number,
//     date, text and link formats (registry ids numberFormat / dateFormat / textFormat). Display only: stored values,
//     sorting, filters, search, CSV export and the APIs keep the raw value. Shown only when the server says it keeps them
//     (/features columnSettings), so an older server is never sent the field.
class ColumnSettings {
  constructor(view) { this.view = view; }
  static SAMPLE_DATE = "2026-03-05";
  // The Display section for the types whose registry entry lists numberFormat / dateFormat / textFormat; "" otherwise.
  formatSection(model, c) {
    const v = this.view, T = window.ColumnTypes, kinds = this.settingsOf(c);
    if (!T?.cleanSettings || !model.columnSettingsAvailable || !["numberFormat", "dateFormat", "textFormat"].some((k) => kinds.includes(k))) return "";
    const s = c.settings && typeof c.settings === "object" ? c.settings : {};
    const option = (value, label, current) => `<option value="${v.attr(value)}" ${String(value) === String(current) ? "selected" : ""}>${v.escape(label)}</option>`;
    const check = (name, label, on) => `<label class="checkbox-label full"><input type="checkbox" name="${name}" ${on ? "checked" : ""}> ${v.escape(label)}</label>`;
    let fields = "";
    if (c.type === "number") {
      const sample = T.formatNumber("1234.5", { type: "number", settings: { ...s } }) ?? "1,234.5";
      fields = `<label>Decimal places<select name="precision">${option("", "Automatic", s.precision ?? "")}${[0, 1, 2, 3, 4, 5, 6].map((n) => option(n, String(n), s.precision ?? "")).join("")}</select></label>`
        + `<label>Alignment<select name="align">${option("right", "Right", s.align || "right")}${option("left", "Left", s.align || "right")}</select></label>`
        + `<label>Prefix <small class="field-note">e.g. ₱ or $</small><input name="prefix" maxlength="8" value="${v.attr(s.prefix || "")}" autocomplete="off"></label>`
        + `<label>Suffix <small class="field-note">e.g. kg or %</small><input name="suffix" maxlength="8" value="${v.attr(s.suffix || "")}" autocomplete="off"></label>`
        + check("thousands", "Thousands separator (1,234)", s.thousands !== false)
        + `<p class="field-note full column-format-preview">Example: <strong>${v.escape(sample)}</strong></p>`;
    } else if (c.type === "date") {
      const example = (format) => T.formatDate(ColumnSettings.SAMPLE_DATE, { type: "date", settings: { displayFormat: format } });
      const names = { medium: "Short month", long: "Full month", iso: "Year-month-day", dmy: "Day/month/year", mdy: "Month/day/year" };
      fields = `<label class="full">Date format<select name="displayFormat">${T.DATE_FORMATS.map((f) => option(f, `${names[f]} (${example(f)})`, s.displayFormat || "medium")).join("")}</select></label>`
        + check("weekday", "Show the day of the week", s.weekday === true);
    } else if (c.type === "text") {
      fields = check("wrap", "Wrap long text (up to 3 lines per cell)", s.wrap === true);
    } else if (c.type === "link") {
      fields = `<label class="full">Show links as<select name="display">${option("url", "Full address (https://example.com/page)", s.display || "url")}${option("text", "Short text (example.com/page)", s.display || "url")}</select></label>`;
    }
    if (!fields) return "";
    return `<form class="column-settings-section column-format-section" data-action="column-format-form" aria-labelledby="column-settings-format"><h3 id="column-settings-format">Display</h3><p class="field-note">Changes how values look on this board only. Stored values, sorting, filters, search, CSV export and the API stay as they are.</p><input type="hidden" name="key" value="${v.attr(c.key)}"><input type="hidden" name="type" value="${v.attr(c.type)}"><div class="form-grid">${fields}</div><div class="column-settings-actions"><button class="button primary">Save display</button></div></form>`;
  }
  // The settings object the Display form describes (the model and server drop defaults and check every value).
  static formatFromForm(type, data) {
    const out = {};
    if (type === "number") {
      if (data.precision !== undefined && data.precision !== "") out.precision = Number(data.precision);
      out.thousands = data.thousands === "on" || data.thousands === true;
      out.prefix = String(data.prefix ?? ""); out.suffix = String(data.suffix ?? "");
      out.align = data.align === "left" ? "left" : "right";
    } else if (type === "date") {
      out.displayFormat = String(data.displayFormat || "medium"); out.weekday = data.weekday === "on" || data.weekday === true;
    } else if (type === "text") out.wrap = data.wrap === "on" || data.wrap === true;
    else if (type === "link") out.display = data.display === "text" ? "text" : "url";
    return out;
  }
  descriptor(type) { try { return window.ColumnTypes?.get?.(type) || null; } catch { return null; } }
  settingsOf(column) {
    const d = this.descriptor(column.type);
    if (d) return d.settings || [];
    // No registry: today's rules (labels for the option types; a default value for the rest except People/Files/Checkbox).
    if (["status", "priority"].includes(column.type)) return ["labels"];
    if (column.type === "dropdown") return ["options"];
    return ["owner", "files", "checkbox", "connect", "mirror"].includes(column.type) ? [] : ["default"];
  }
  defaultField(model, column) {
    const v = this.view, d = this.descriptor(column.type), value = column.defaultValue ?? "";
    if (column.type === "group") return `<label class="full">Default group <small class="field-note">for records added without one</small><select name="defaultValue" data-original="${v.attr(String(value))}"><option value="">None</option>${model.board.groups.map((g) => `<option value="${v.attr(g)}" ${g === value ? "selected" : ""}>${v.escape(g)}</option>`).join("")}</select></label>`;
    const type = { date: "date", number: "number", email: "email", tel: "tel", url: "url" }[d?.inputType || column.type] || "text";
    return `<label class="full">Default value <small class="field-note">new records start with it</small><input name="defaultValue" type="${type}" ${type === "number" ? 'step="any"' : ""} value="${v.attr(String(value))}" data-original="${v.attr(String(value))}" maxlength="10000" autocomplete="off"></label>`;
  }
  // Whether the person changed the default value field. A number, date or select field can't show every stored text (it
  // shows it as empty), so its value is compared with what the stored default looks like in that same field — never with
  // the stored text — and a stored default is not cleared because the field couldn't show it. invalid: the browser can't
  // read what was typed (validity.badInput, e.g. "-" in a number field); nothing is sent for it.
  static defaultEdit(field) {
    if (!field || field.dataset?.original === undefined) return { edited: false, invalid: false, value: "" };
    if (field.validity?.badInput) return { edited: false, invalid: true, value: "" };
    let shown = field.dataset.original;
    try { const probe = field.cloneNode(true); probe.value = field.dataset.original; shown = probe.value; } catch { /* compare with the text */ }
    const value = String(field.value ?? "");
    return { edited: value !== shown, invalid: false, value };
  }
  // Connect / Mirror: which board the column links (a name only when this person can open it) and, when its linked board was
  // deleted (C3.0-a broken), why its cells are empty. No IDs and no counts. Only while Connect is on (model.connectOn): with the
  // switch off the panel is exactly as before Connect (no section at all).
  linkSection(model, c) {
    if (!model.connectOn || (c.type !== "connect" && c.type !== "mirror")) return "";
    const v = this.view, access = model.accessState ? model.accessState(c.key) : model.relatedAccess?.(c.key);
    let text;
    if (access === "broken") text = "The linked board was deleted, so this column's links can't be shown and no new links can be added. You can delete the column, or keep it for its history.";
    else if (access === "connect-broken") text = "This mirror follows a Connect column whose linked board was deleted, so it has nothing to show.";
    // D-35-2 (JARC_MIRROR_COLUMNS): fixed texts, nothing about the linked board, the scope or any workspace.
    else if (access === "mirror-off") text = "Mirror columns are switched off, so this column shows no values for now. Its settings are kept.";
    else if (access === "mirror-out-of-scope") text = "Mirror columns aren't available for this board yet, so this column shows no values. Its settings are kept.";
    // Owner decision 2026-12-04 (supersedes "Linked board unavailable" of 2026-12-01): "Restricted", the same for a board this person
    // can't open and a deleted one they aren't authorized for (the server reports both as restricted).
    else if (access === "restricted") text = "Restricted. Its links can't be shown or changed here.";
    else if (c.type === "connect") { const b = (model.linkableBoards || []).find((x) => x.id === String(c.link?.boardId)); text = b ? `Links records of ${b.name} (${b.workspace}). Nothing is copied: the records stay on their own board.` : "Links records of another board."; }
    else return "";
    return `<section class="column-settings-section column-link-info${access === "broken" || access === "connect-broken" ? " is-broken" : ""}" aria-labelledby="column-settings-link"><h3 id="column-settings-link">Linked board</h3><p class="field-note">${v.escape(text)}</p></section>`;
  }
  html(model, key, { section = "general" } = {}) {
    const v = this.view, c = model.board.columns.find((item) => item.key === key); if (!c) return "";
    const settings = this.settingsOf(c), labels = settings.includes("labels") || settings.includes("options"), primary = c.key === "serial";
    const typeLabel = model.columnType(c.type)?.label || c.type, perm = window.ColumnMenu ? ColumnMenu.permissions(model) : { edit: true, admin: true };
    // Connect and Mirror can't be required or have a default value (the server refuses both).
    const relation = c.type === "connect" || c.type === "mirror";
    const general = `<form class="column-settings-section" data-action="column-settings-form" aria-labelledby="column-settings-general"><h3 id="column-settings-general">Name and details</h3><input type="hidden" name="key" value="${v.attr(c.key)}"><div class="form-grid"><label class="full">Column name<input name="label" required maxlength="50" value="${v.attr(c.label)}" ${section === "general" ? "autofocus" : ""}></label><label class="full">Description <small class="field-note">shown from the column's ⓘ button</small><textarea name="description" rows="3" maxlength="500" placeholder="${v.attr(v.columnPlaceholder(c.type))}">${v.escape(c.description || "")}</textarea></label>${settings.includes("default") && !relation ? this.defaultField(model, c) : ""}<label class="full">Field identifier <small class="field-note">metadata only</small><input name="connection" maxlength="200" value="${v.attr(c.connection || "")}" placeholder="Optional field identifier"></label>${relation ? "" : `<label class="checkbox-label full"><input type="checkbox" name="required" ${c.required ? "checked" : ""} ${primary ? "disabled checked" : ""}> Required in forms and quick create</label>`}</div><div class="column-settings-actions"><button class="button primary">Save details</button></div></form>`;
    const options = labels ? `<form class="column-settings-section option-editor" data-action="column-options-form" aria-labelledby="column-settings-labels"><h3 id="column-settings-labels">${c.type === "dropdown" ? "Options" : "Labels"}</h3><p class="field-note">${perm.admin ? "Renaming updates every record that uses it. Removing one clears it from those records, after you confirm." : `Renaming updates every record that uses it. <span class="option-remove-note">Only workspace admins can remove ${c.type === "dropdown" ? "options" : "labels"}.</span>`}</p><input type="hidden" name="key" value="${v.attr(c.key)}"><div class="option-list">${model.effectiveOptions(c).map((o) => v.optionRow(o, model.rows.filter((r) => model.valueList(r[key]).includes(o)).length, model.optionColor(c, o), { removable: Boolean(perm.admin) })).join("")}</div><button type="button" class="button ghost add-option-button" data-action="add-option-row">${v.iconHtml("plus")} Add ${c.type === "dropdown" ? "option" : "label"}</button><div class="column-settings-actions"><button class="button primary">Save ${c.type === "dropdown" ? "options" : "labels"}</button></div></form>` : "";
    // One ↔ several values goes through POST …/columns/:key/type (WORKSPACE_ADMIN), so only admins see it.
    const multiple = perm.admin && c.type === "dropdown" ?`<section class="column-settings-section" aria-labelledby="column-settings-values"><h3 id="column-settings-values">Values per record</h3><p class="field-note">${c.multiple ? "Each record can hold several options." : "Each record holds one option."} Going back to one value is checked on every record first; nothing is dropped.</p><button type="button" class="button secondary" data-action="toggle-column-multiple" data-key="${v.attr(c.key)}">${c.multiple ? "Allow one value only" : "Allow several values"}</button></section>` : "";
    const groups = c.type === "group" ? `<section class="column-settings-section"><h3>Groups</h3><p class="field-note">This column puts each record in one of the board's groups.</p><button type="button" class="button secondary" data-action="manage-groups">${v.iconHtml("group")} Manage groups</button></section>` : "";
    // Display settings: the same permission as the other column edits (MEMBER, PATCH /boards/:id), never on a read-only board.
    const format = perm.edit ? this.formatSection(model, c) : "";
    const body = this.linkSection(model, c) + (perm.edit ? `${section === "labels" ? options + general : section === "format" ? format + general + options : general + format + options}${multiple}${groups}` : '<p class="menu-note">You can view this board. Changing its columns needs an editor.</p>');
    return `<div class="overlay drawer-overlay" data-action="close-overlay"><div class="settings-drawer column-settings-drawer column-settings-panel" role="dialog" aria-label="${v.attr(c.label)} settings" data-key="${v.attr(c.key)}" data-section="${v.attr(section)}"><div class="modal-head"><div><div class="eyebrow">${v.columnTypeIcon(c.type)} ${v.escape(typeLabel)} column</div><h2>${v.escape(c.label)} settings</h2><p class="column-scope-note"><span class="column-scope-tag is-board">Everyone on this board</span> Changes here apply to the board itself.</p></div><button type="button" class="icon-button" data-action="close-overlay" aria-label="Close">${v.iconHtml("close")}</button></div><div class="column-settings-body">${body}</div></div></div>`;
  }
}
window.ColumnSettings = ColumnSettings;
