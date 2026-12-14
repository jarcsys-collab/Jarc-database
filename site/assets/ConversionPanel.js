// Column type changes through the server's conversion engine (G4), while /features reports columnConversion.enabled.
//
//   Change type (ColumnMenu / ColumnSettings → AppController.changeColumnType → open()):
//     1. preview   POST …/columns/:key/conversions/preview — every record of the board is checked by the server: how many
//                  values change, stay as they are, or can't be converted (masked examples only, never values), the estimate,
//                  and a warning when API keys read this board (a recently used one needs a tick to confirm).
//     2. confirm   POST …/columns/:key/conversions with the preview's token → 202. The column is read-only until it finishes.
//     3. progress  a status bar polls GET …/conversions/:id (percent, state); Cancel restores every value; Resume after a
//                  pause (switched off, the starter lost the right) or a failure. Blocked / failed / cancelled say what happened.
//     4. undo      for 7 days: from the toast when it finishes, and from Change type on the same column (POST …/undo/preview,
//                  then …/undo). Values edited since are kept and counted.
//   A cell edit refused with 409 COLUMN_CONVERTING shows a clear message (StorageService) and the bar for that board.
// Everything shown is escaped; the server sends counts, reason codes, masked examples and record IDs only.
class ConversionPanel {
  static POLL_MS = 1500;
  static TERMINAL = new Set(["blocked", "done", "cancelled", "undone"]);
  constructor(controller) {
    this.c = controller; this.track = null; this.timer = null; this.pending = null; this.shownBoard = null; this.lists = new Map();
    window.addEventListener("jarc-column-converting", (e) => { const id = e.detail?.boardId || this.c.model.board?.id; if (id) this.refreshBoard(id); });
  }
  get model() { return this.c.model; }
  get view() { return this.c.view; }
  get http() { return this.model.storage?.adapter?.http || null; }
  esc(v) { return this.view.escape(String(v ?? "")); }
  attr(v) { return this.view.attr(String(v ?? "")); }
  // The server has the engine switched on (the routes themselves decide who may use it).
  available() { return Boolean(this.http && this.model.features?.columnConversion?.enabled === true); }
  // Plan 21 §3 board list: whether THIS board uses the engine (true), S0-A's synchronous change (false), or not known yet
  // (null: the engine is tried and its answer decides). From GET /boards/:id/conversions (capabilities), cached per board.
  engineFor(boardId) { const l = this.lists.get(boardId); return l && typeof l.enabled === "boolean" ? l.enabled : null; }
  // ColumnMenu: this board's type-change capabilities (null until loaded; the server stays authoritative either way).
  typeChangeFor(boardId) { return this.lists.get(boardId)?.typeChange || null; }
  // Progress, cancel and undo also work while the switch is off (a paused job, a finished one): the board says so.
  boardState(boardId) { return this.model.storage?.adapter?.boards?.get?.(boardId)?.columnState || null; }
  async req(method, path, body) { return this.http.request(method, path, body === undefined ? undefined : JSON.stringify(body)); }
  serverCode(error) { return error?.cause?.serverCode || error?.serverCode || null; }
  typeLabel(type, multiple) { const t = String(type || ""); if (t === "dropdown_multiple" || (t === "dropdown" && multiple)) return "Dropdown (several values)"; return this.model.columnType(t)?.label || t; }
  n(v) { return Number(v || 0).toLocaleString(); }
  modal(inner, cls = "") { document.querySelector("#overlay-root").innerHTML = `<div class="overlay" data-action="close-overlay"><div class="modal confirm-modal conversion-dialog ${cls}" role="dialog" aria-modal="true" aria-labelledby="conversion-title">${inner}</div></div>`; }
  head(title) { return `<div class="modal-head"><h2 id="conversion-title">${this.esc(title)}</h2><button type="button" class="icon-button" data-action="close-overlay" aria-label="Close">×</button></div>`; }
  message(title, text) { this.view.showMessage(title, text); }

  // ---- 1. Preview
  async open(column, type, multiple = false, button = null) {
    if (this.busy) return;
    const boardId = this.model.board?.id, target = this.typeLabel(type, multiple);
    this.busy = true; this.view.setBusy?.(button, true);
    this.modal(`${this.head(`Change “${column.label}” to ${target}?`)}<p class="conversion-checking" role="status" aria-live="polite">Checking every record on this board…</p>`);
    let preview = null, list = null, failure = null, listed = null;
    try {
      await this.model.whenSaved?.();
      // Both requests at once; the board's capabilities are awaited even when the preview fails, so a refusal can be read
      // for THIS board (plan 21 §3) rather than guessed.
      const asked = this.req("POST", `/boards/${boardId}/columns/${encodeURIComponent(column.key)}/conversions/preview`, { type, multiple: Boolean(multiple) });
      listed = this.list(boardId).catch(() => null);
      preview = (await asked)?.preview;
    } catch (error) { failure = error; }
    finally { list = await listed; this.busy = false; this.view.setBusy?.(button, false); }
    if (this.model.board?.id !== boardId) return;
    const undo = list?.items?.find((j) => j.kind === "convert" && j.columnKey === column.key && j.undoAvailable) || null;
    if (failure) return this.previewFailed(failure, column, type, multiple, target);
    if (!preview.allowed) { this.view.showConversionRefused({ column: column.label, target, details: StorageError.conversionDetails(preview) }); return; }
    this.pending = { boardId, column: { key: column.key, label: column.label }, type, multiple: Boolean(multiple), target, preview };
    this.renderPreview(undo && list?.canControl ? undo : null);
  }

  previewFailed(error, column, type, multiple, target) {
    const code = this.serverCode(error);
    // This board isn't listed for conversions (plan 21 §3): its type changes stay S0-A's (with S0-A's own rights), the engine
    // stays on for other boards. The engine's right is checked before the list, so "not allowed" can also mean "not listed".
    if (["CONVERSION_DISABLED", "CONVERSION_FORBIDDEN", "FRESH_SIGN_IN_REQUIRED"].includes(code) && this.lists.get(this.model.board?.id)?.boardListed === false) { this.c.changeColumnType(column.key, type, false); return; }
    // Switched off meanwhile, or this board's capabilities couldn't be read: the S0-A path for THIS board only (remembered per
    // board, never for the whole session: another board may still use the engine; a reload reads /features again).
    if (code === "CONVERSION_DISABLED") { const id = this.model.board?.id; if (id) this.lists.set(id, { ...(this.lists.get(id) || {}), enabled: false }); this.c.changeColumnType(column.key, type, false); return; }
    const texts = {
      CONVERSION_FORBIDDEN: "Only this workspace's admins (with a workspace membership) or a JARC administrator can change a column's type.",
      FRESH_SIGN_IN_REQUIRED: "Changing a column's type needs a recent sign-in. Sign out, sign in again, then try once more.",
      CONVERSION_UNAVAILABLE: "Column conversions aren't available on this server yet.",
      READ_ONLY_BOARD: "This board is synchronized from monday.com and is read-only in JARC."
    };
    const text = texts[code] || (error?.code === StorageError.CODES.OFFLINE ? "Can't reach the JARC server, so the column's values couldn't be checked." : "JARC couldn't check this column's values just now.");
    this.view.showConversionCheckFailed({ column: column.label, target, text, key: column.key, type, retry: !texts[code] });
  }

  renderPreview(undo) {
    const p = this.pending, pv = p.preview, s = pv.summary || {}, api = pv.apiImpact || {};
    const seconds = Number(pv.engine?.seconds || 0), time = seconds < 90 ? `about ${Math.max(1, seconds)} seconds` : `about ${Math.round(seconds / 60)} minutes`;
    const rows = [`${this.n(s.changed)} value${s.changed === 1 ? "" : "s"} will be converted`, `${this.n(s.unchanged)} record${s.unchanged === 1 ? "" : "s"} stay as they are (already fit, or empty)`];
    const apiNote = api.level === "none" || !api.level ? "" : `<div class="conversion-api ${api.level === "confirm" ? "is-confirm" : ""}" role="note"><strong>API keys read this board.</strong> ${this.n(api.activeTokens)} active key${api.activeTokens === 1 ? "" : "s"}${api.recentlyUsed ? `, ${this.n(api.recentlyUsed)} used in the last 30 days` : ""}. The column ID stays the same; integrations will see the new type when the conversion finishes.${api.level === "confirm" ? `<label class="conversion-confirm"><input type="checkbox" data-action="conversion-api-confirm"> Integrations that read this column can handle ${this.esc(p.target)}</label>` : ""}</div>`;
    const undoNote = undo ? `<p class="conversion-undo-note">The last type change of this column can still be undone until ${this.esc(new Date(undo.undoUntil).toLocaleDateString())}. <button type="button" class="link-button" data-action="conversion-undo" data-id="${this.attr(undo.id)}">Undo it instead</button></p>` : "";
    this.modal(`${this.head(`Change “${p.column.label}” to ${p.target}?`)}<p class="conversion-scope">Checked all ${this.n(s.total)} record${s.total === 1 ? "" : "s"} on this board. Every value can be stored as ${this.esc(p.target)}, so nothing will be lost.</p><ul class="conversion-counts">${rows.map((r) => `<li>${this.esc(r)}</li>`).join("")}</ul><p class="conversion-how">It runs on the server and takes ${this.esc(time)}. Meanwhile this column is read-only for everyone (other columns stay editable). A backup of every changed value is kept, and you can undo the change for 7 days.</p>${apiNote}${undoNote}<p class="dialog-error" role="alert" hidden></p><div class="modal-actions"><button type="button" class="button secondary" data-action="close-overlay">Cancel</button><button type="button" class="button primary" data-action="conversion-start" ${api.level === "confirm" ? "disabled" : ""}>Start conversion</button></div>`, "conversion-preview");
  }

  // ---- 2. Start
  async start(button) {
    const p = this.pending; if (!p || this.busy) return;
    const confirmApi = Boolean(document.querySelector('#overlay-root [data-action="conversion-api-confirm"]')?.checked);
    this.busy = true; this.view.setBusy?.(button, true);
    try {
      const res = await this.req("POST", `/boards/${p.boardId}/columns/${encodeURIComponent(p.column.key)}/conversions`, { type: p.type, multiple: p.multiple, previewToken: p.preview.previewToken, ...(Number.isInteger(p.preview.summary?.total) ? { previewTotal: p.preview.summary.total } : {}), ...(confirmApi ? { confirmApiImpact: true } : {}) });
      this.pending = null; this.view.closeOverlay();
      this.follow(p.boardId, res.conversion, p.column.label);
      window.dispatchEvent(new CustomEvent("jarc-board-revalidate", { detail: { boardId: p.boardId } }));
    } catch (error) {
      const code = this.serverCode(error);
      if (error?.code === StorageError.CODES.CONVERSION_REFUSED && error.details && error.details.reason !== "preview_stale") { this.view.showConversionRefused({ column: p.column.label, target: p.target, details: error.details }); return; }
      // PREVIEW_STALE (O9): values of THIS column changed after the preview (edits of other columns never cause it).
      const texts = { PREVIEW_STALE: "Values in this column changed since you checked it. Refresh the preview: close this and choose the new type again.", CONVERSION_REFUSED: "Some values don't fit the new type.", COLUMN_BUSY: "This column is already being converted.", BOARD_BUSY: "Another column of this board is being converted, or an import is running. Try again when it has finished.", CONFLICT: "The board changed since you checked it. Check it again.", API_CONFIRMATION_REQUIRED: "Confirm that integrations can handle the new type first.", CONVERSION_DISABLED: "Column conversions were just switched off on this server.", FRESH_SIGN_IN_REQUIRED: "Changing a column's type needs a recent sign-in. Sign out and sign in again." };
      const box = document.querySelector("#overlay-root .dialog-error");
      if (box) { box.hidden = false; box.textContent = `${texts[code] || StorageError.describe(error?.code).message} Nothing was changed.`; } else this.message("Column not changed", `${texts[code] || "The conversion couldn't start."} Nothing was changed.`);
    } finally { this.busy = false; this.view.setBusy?.(button, false); }
  }

  // ---- 3. Progress
  async list(boardId) { const l = await this.req("GET", `/boards/${boardId}/conversions`); this.lists.set(boardId, l); (this.model.conversionCaps ||= {})[boardId] = l?.typeChange || null; return l; }
  // Called by AppController.update(): when the shown board changes, look for a conversion in progress on it.
  boardShown() {
    const id = this.model.screen === "board" ? this.model.board?.id : null;
    if (id === this.shownBoard) return;
    this.shownBoard = id; this.render();
    if (id && (this.track?.boardId !== id)) { const st = this.boardState(id); if (st && Object.values(st).some((c) => c.converting)) this.refreshBoard(id); }
    // Switch on: this board's capabilities (engine or S0-A, size limit) for Change type. One request per board shown; none
    // while the switch is off.
    if (id && this.available() && !this.lists.has(id)) this.list(id).catch(() => null);
  }
  async refreshBoard(boardId) {
    if (!this.http) return;
    try {
      const l = await this.list(boardId);
      const active = l.items?.find((j) => j.active);
      if (active && this.track?.job?.id !== active.id) this.follow(boardId, active, this.labelOf(active.columnKey));
    } catch { /* not allowed to view, or offline: nothing to show */ }
  }
  labelOf(key) { return this.model.board?.columns?.find((c) => c.key === key)?.label || key; }
  follow(boardId, job, label) { this.track = { boardId, job, label }; this.render(); this.schedule(); }
  schedule() { clearTimeout(this.timer); if (this.track && this.c.signedIn !== false && !ConversionPanel.TERMINAL.has(this.track.job.state)) this.timer = setTimeout(() => this.poll(), ConversionPanel.POLL_MS); }
  async poll() {
    const t = this.track; if (!t) return;
    try { t.job = (await this.req("GET", `/boards/${t.boardId}/conversions/${t.job.id}`)).conversion; }
    catch { this.schedule(); return; } // offline for a moment: try again
    this.render();
    if (ConversionPanel.TERMINAL.has(t.job.state)) this.finished(t); else this.schedule();
  }
  finished(t) {
    const j = t.job, label = t.label, to = this.typeLabel(j.to), from = this.typeLabel(j.from);
    this.track = null; this.render();
    window.dispatchEvent(new CustomEvent("jarc-board-revalidate", { detail: { boardId: t.boardId } }));
    const canControl = this.lists.get(t.boardId)?.canControl !== false;
    if (j.state === "done" && j.kind === "undo") { this.view.toast(`“${label}” is ${to} again · ${this.n(j.counts?.restored)} restored${j.counts?.skipped ? ` · ${this.n(j.counts.skipped)} edited since were kept` : ""}${j.missing ? ` · ${this.n(j.missing)} deleted since (nothing to restore)` : ""}`, true); return; }
    if (j.state === "done") {
      const toast = this.view.toast(`“${label}” is now ${to} · ${this.n(j.counts?.changed)} value${j.counts?.changed === 1 ? "" : "s"} converted${j.removed ? ` · ${this.n(j.removed)} record${j.removed === 1 ? "" : "s"} removed since the preview` : ""}`, j.undoAvailable && canControl ? { label: "Undo", onClick: () => this.undoCheck(t.boardId, j.id, label) } : true);
      if (toast) toast.dataset.kind = "conversion-done";
      return;
    }
    if (j.state === "cancelled") { this.view.toast(`Conversion of “${label}” cancelled · original values restored${j.missing ? ` · ${this.n(j.missing)} deleted meanwhile (nothing to restore)` : ""}${j.conflicts ? ` · ${this.n(j.conflicts)} record${j.conflicts === 1 ? "" : "s"} need a look` : ""}`, true); return; }
    if (j.state === "blocked") {
      const stale = j.reasons?.PREVIEW_STALE;
      if (stale) this.message(`“${label}” wasn't converted`, "Values in this column were changed after the conversion started (by something that doesn't respect the conversion lock), so nothing was converted. Check the column again to see the current counts.");
      else this.view.showConversionRefused({ column: label, target: to, details: StorageError.conversionDetails({ incompatible: j.counts?.unresolved, lossy: j.reasons, examples: j.examples, total: j.counts?.total }) });
      return;
    }
    if (j.state === "undone") this.view.toast(`The change of “${label}” to ${from} was undone`, true);
  }

  // The status bar (fixed, outside the redrawn board, so it survives re-renders): only for the board on screen.
  render() {
    let bar = document.getElementById("conversion-status");
    const t = this.track, show = t && t.boardId === this.shownBoard && !ConversionPanel.TERMINAL.has(t.job.state);
    if (!show) { bar?.remove(); return; }
    if (!bar) {
      bar = document.createElement("div"); bar.id = "conversion-status"; bar.className = "conversion-status"; bar.setAttribute("role", "status"); bar.setAttribute("aria-live", "polite");
      bar.addEventListener("click", (e) => { const b = e.target.closest("[data-action]"); if (b) this.onAction(b.dataset.action, b); }); // outside #app: its own handler
      document.body.appendChild(bar);
    }
    const j = t.job, to = this.typeLabel(j.to), name = `“${t.label}”`, pct = Number.isFinite(j.percent) ? j.percent : 0;
    const canControl = this.lists.get(t.boardId)?.canControl !== false;
    const text = {
      grace: `Preparing to convert ${name} to ${to}…`, checking: `Checking ${name} before converting…`, applying: `Converting ${name} to ${to}…`,
      verifying: `Checking the converted values of ${name}…`, publishing: `Finishing the conversion of ${name}…`,
      cancelling: j.kind === "undo" ? `Cancelling the undo of ${name}…` : `Cancelling: restoring the original values of ${name}…`,
      paused: j.switchedOff ? `The conversion of ${name} is paused: conversions are switched off on this server.` : j.lastError === "BOARD_NOT_ENABLED" ? `The conversion of ${name} is paused: conversions aren't turned on for this board any more.` : j.lastError === "ACTOR_LOST" ? `The conversion of ${name} is paused: the person who started it can no longer convert columns.` : `The conversion of ${name} is paused.`,
      failed: `The conversion of ${name} stopped before finishing (${j.lastError || "error"}). Nothing was published; resume it, or cancel to restore the original values.`
    }[j.state] || `Converting ${name}…`;
    const resumeOk = j.resumable && canControl && (j.kind === "undo" || (this.available() && this.engineFor(t.boardId) !== false));
    const buttons = `${resumeOk ? `<button type="button" class="button secondary" data-action="conversion-resume" data-id="${this.attr(j.id)}" data-board="${this.attr(t.boardId)}">Resume</button>` : ""}${j.cancellable && canControl && !j.cancelRequested ? `<button type="button" class="button secondary" data-action="conversion-cancel" data-id="${this.attr(j.id)}" data-board="${this.attr(t.boardId)}">Cancel</button>` : ""}`;
    bar.dataset.state = j.state;
    bar.innerHTML = `<div class="conversion-status-text"><strong>${this.esc(text)}</strong><small>${j.state === "failed" || j.state === "paused" ? "This column stays read-only until the conversion is resumed or cancelled." : "This column is read-only until it finishes. Other columns stay editable."}</small></div><div class="conversion-progress" role="progressbar" aria-label="Conversion progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><span></span></div><div class="conversion-status-actions">${buttons}</div>`;
    bar.querySelector(".conversion-progress span").style.width = `${Math.max(0, Math.min(100, pct))}%`; // CSSOM, not an inline style attribute (CSP)
  }

  async control(kind, target) {
    const boardId = target.dataset.board, id = target.dataset.id; if (!boardId || !id || this.busy) return;
    this.busy = true; this.view.setBusy?.(target, true);
    try { const res = await this.req("POST", `/boards/${boardId}/conversions/${id}/${kind}`); if (this.track?.job?.id === id) { this.track.job = res.conversion; this.render(); this.schedule(); } }
    catch (error) {
      const code = this.serverCode(error);
      // CONVERSION_DISABLED: the switch is off, or (plan 21 §3) this board isn't one of the boards conversions are turned on for.
      const offHere = this.lists.get(boardId)?.boardListed === false || this.track?.job?.lastError === "BOARD_NOT_ENABLED";
      this.message(kind === "cancel" ? "Not cancelled" : "Not resumed", { CONVERSION_DISABLED: offHere ? "Conversions aren't turned on for this board, so it can't be resumed now. You can still cancel it." : "Conversions are switched off on this server, so it can't be resumed now. You can still cancel it.", CONVERSION_FORBIDDEN: "Only this workspace's admins or a JARC administrator can do this.", FRESH_SIGN_IN_REQUIRED: "This needs a recent sign-in. Sign out and sign in again.", CONVERSION_PUBLISHING: "It is already being published and can no longer be cancelled.", NOT_RESUMABLE: "It isn't paused any more." }[code] || StorageError.describe(error?.code).message);
    } finally { this.busy = false; this.view.setBusy?.(target, false); }
  }

  // ---- 4. Undo
  async undoCheck(boardId, id, label) {
    let p;
    try { p = (await this.req("POST", `/boards/${boardId}/conversions/${id}/undo/preview`)).preview; }
    catch (error) {
      const code = this.serverCode(error);
      this.message("Can't undo", { UNDO_EXPIRED: "The 7-day undo window has ended.", UNDO_UNAVAILABLE: "The column has changed since this conversion, so it can't be undone.", BACKUP_MISSING: "The backup of this conversion is incomplete, so it can't be undone.", CONVERSION_FORBIDDEN: "Only this workspace's admins or a JARC administrator can undo a conversion.", FRESH_SIGN_IN_REQUIRED: "Undoing needs a recent sign-in. Sign out and sign in again." }[code] || StorageError.describe(error?.code).message);
      return;
    }
    if (!p.allowed) { this.message(`Can't undo the change of “${label}”`, `${this.n(p.unresolved)} value${p.unresolved === 1 ? "" : "s"} edited since the conversion can't be stored in the old type. Edit ${p.unresolved === 1 ? "it" : "them"}, or keep the conversion. Nothing was changed.`); return; }
    this.pendingUndo = { boardId, id, label, boardVersion: p.boardVersion };
    this.modal(`${this.head(`Undo the type change of “${label}”?`)}<ul class="conversion-counts"><li>${this.esc(`${this.n(p.restorable)} value${p.restorable === 1 ? "" : "s"} go back to exactly what ${p.restorable === 1 ? "it was" : "they were"}`)}</li>${p.skipped ? `<li>${this.esc(`${this.n(p.skipped)} value${p.skipped === 1 ? " was" : "s were"} edited since and will be kept (converted back to the old type)`)}</li>` : ""}${p.newSince ? `<li>${this.esc(`${this.n(p.newSince)} record${p.newSince === 1 ? "" : "s"} added since stay as they are`)}</li>` : ""}${p.missing ? `<li>${this.esc(`${this.n(p.missing)} record${p.missing === 1 ? " was" : "s were"} deleted since: nothing to restore for ${p.missing === 1 ? "it" : "them"}`)}</li>` : ""}</ul><p class="conversion-how">The column is read-only while the undo runs.</p><p class="dialog-error" role="alert" hidden></p><div class="modal-actions"><button type="button" class="button secondary" data-action="close-overlay">Keep the conversion</button><button type="button" class="button primary" data-action="conversion-undo-confirm">Undo</button></div>`);
  }
  async undoStart(button) {
    const u = this.pendingUndo; if (!u || this.busy) return;
    this.busy = true; this.view.setBusy?.(button, true);
    try { const res = await this.req("POST", `/boards/${u.boardId}/conversions/${u.id}/undo`, { expectedVersion: u.boardVersion }); this.pendingUndo = null; this.view.closeOverlay(); this.follow(u.boardId, res.conversion, u.label); }
    catch (error) { const box = document.querySelector("#overlay-root .dialog-error"); const msg = this.serverCode(error) === "CONFLICT" ? "The board changed. Open Undo again." : StorageError.describe(error?.code).message; if (box) { box.hidden = false; box.textContent = `${msg} Nothing was changed.`; } }
    finally { this.busy = false; this.view.setBusy?.(button, false); }
  }

  onAction(action, target) {
    if (action === "conversion-start") return this.start(target);
    if (action === "conversion-api-confirm") { const start = document.querySelector('#overlay-root [data-action="conversion-start"]'); if (start) start.disabled = !target.checked; return undefined; }
    if (action === "conversion-cancel") return this.control("cancel", target);
    if (action === "conversion-resume") return this.control("resume", target);
    if (action === "conversion-undo") { const p = this.pending; return this.undoCheck(p?.boardId || this.model.board?.id, target.dataset.id, p?.column?.label || ""); }
    if (action === "conversion-undo-confirm") return this.undoStart(target);
    return undefined;
  }
}

window.ConversionPanel = ConversionPanel;
