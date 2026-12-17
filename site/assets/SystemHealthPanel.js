// System Health (JARC administrators): backend and database health, API response times, slow and failing endpoints, recent
// errors, slow MongoDB commands, integration reliability (monday.com, Google Drive) and background jobs — plus the Activity
// History audit trail. Shows only what the server reports (GET /api/v1/admin/system-health and /admin/activity); the server
// checks every request, so hiding the page from others is convenience, not protection.
//
// Who sees it (/features systemHealth, decided by the server: absent = no access): JARC administrators get { view, admin,
// activity } all true and the full report (scope "admin"); the System Health viewers (SYSTEM_HEALTH_VIEWER_OIDS) get view only
// and a redacted report (scope "viewer": some fields are absent, so every section below is drawn only when its data is there).
// Activity History (the audit trail, /admin/activity) is only for systemHealth.activity: no tab and no request for anyone else.
// A server that doesn't report systemHealth at all keeps the earlier rule (JARC administrators, auth.isSystemAdmin).
// The page has no actions that change anything (Refresh, tabs and a link to Integrations only), so viewers and administrators
// see the same controls.
class SystemHealthPanel {
  static TABS = [["overview", "Overview", "home"], ["integrations", "Integrations", "link"], ["activity", "Activity History", "refresh"]];
  static ACTIONS = [["", "All actions"], ["record.", "Records (any)"], ["record.created", "Record created"], ["record.updated", "Record updated"], ["record.deleted", "Record deleted"], ["records.", "Records in bulk"], ["attachment.", "Attachments (any)"], ["attachment.added", "Attachment added"], ["attachment.removed", "Attachment removed"], ["board.", "Boards"], ["workspace.", "Workspaces"], ["member.", "Members"], ["comment.", "Comments"], ["integration.", "Integrations"]];
  constructor(controller) {
    this.c = controller; this.tab = "overview"; this.health = null; this.error = ""; this.loading = false; this.timer = null;
    this.activity = { items: [], next: null, loading: false, error: "", filters: {}, loaded: false };
  }
  get view() { return this.c.view; }
  get adapter() { return this.c.model.storage?.adapter; }
  // What /features says for this person (null = not reported).
  get access() { const f = this.c.model.features?.systemHealth; return f && typeof f === "object" ? f : null; }
  // A server from before systemHealth was reported in /features (its features answer has no such key).
  get legacy() { const f = this.c.model.features; return Boolean(f && typeof f === "object" && !("systemHealth" in f)); }
  // Signed in with Microsoft (resource mode) and allowed by the server; the server enforces it regardless.
  get visible() { if (this.adapter?.mode !== "resource") return false; const a = this.access; return a ? a.view === true : this.legacy && Boolean(this.c.auth?.isSystemAdmin); }
  // The audit trail: administrators only (systemHealth.activity).
  get activityAllowed() { if (!this.visible) return false; const a = this.access; return a ? a.activity === true : Boolean(this.c.auth?.isSystemAdmin); }
  tabs() { return SystemHealthPanel.TABS.filter(([id]) => id !== "activity" || this.activityAllowed); }
  esc(v) { return this.view.escape(v ?? ""); }

  html() {
    if (!this.visible) return `<section class="page-head"><div><div class="eyebrow">Settings</div><h1>System Health</h1></div></section><div class="integration-card"><p>System Health is available to JARC administrators and System Health viewers who are signed in with Microsoft.</p></div>`;
    if (this.tab === "activity" && !this.activityAllowed) this.tab = "overview";
    if (this.tab !== "activity" && !this.health && !this.loading) setTimeout(() => this.load(), 0);
    if (this.tab === "activity" && !this.activity.loaded && !this.activity.loading) setTimeout(() => this.loadActivity(), 0);
    const tabs = this.tabs().map(([id, label, ic]) => `<button type="button" role="tab" data-action="health-tab" data-tab="${id}" aria-selected="${id === this.tab}" class="${id === this.tab ? "active" : ""}">${icon(ic)} ${label}</button>`).join("");
    return `<section class="page-head"><div><div class="eyebrow">Administration</div><h1>System Health</h1><p>How JARC is running right now: response times, errors, integrations and background jobs. Figures cover the time since the server last started.</p></div><div class="page-actions"><button class="button secondary" data-action="health-refresh">${icon("refresh")}<span>Refresh</span></button></div></section><div class="apitok-tabs health-tabs" role="tablist" aria-label="System Health sections">${tabs}</div><div id="health-root" class="health-page" aria-live="polite">${this.body()}</div>`;
  }
  redraw() { const root = document.querySelector("#health-root"); if (root) root.innerHTML = this.body(); }
  body() {
    if (this.tab === "activity") return this.activityAllowed ? this.activityHtml() : "";
    if (this.loading && !this.health) return `<div class="integration-card is-loading" role="status" aria-busy="true"><span class="loading-spinner" aria-hidden="true"></span> Loading System Health…</div>`;
    if (this.error && !this.health) return `<div class="integration-card"><div class="integration-alert" role="alert"><strong>System Health couldn't be loaded.</strong><span>${this.esc(this.error)}</span></div><div class="integration-actions"><button class="button secondary" data-action="health-refresh">${icon("refresh")} Try again</button></div></div>`;
    if (!this.health) return "";
    return (this.error ? `<p class="integration-alert" role="alert">Showing the last figures: ${this.esc(this.error)}</p>` : "") + (this.tab === "integrations" ? this.integrationsHtml() : this.overviewHtml());
  }

  async load() {
    if (!this.visible || this.loading) return;
    this.loading = true; if (!this.health) this.redraw();
    try { this.health = await this.adapter.request("GET", "/admin/system-health"); this.error = ""; }
    catch (error) { this.error = `${error?.message || "The server didn't answer."}${error?.requestId ? ` (reference ${error.requestId})` : ""}`; }
    finally { this.loading = false; }
    this.redraw(); this.schedule();
  }
  // While the page is open and visible it refreshes itself every 30 seconds.
  schedule() {
    clearTimeout(this.timer);
    if (this.c.signedIn === false) return; // FU-AUTH-POLL: the session ended (sign-in screen): no more refreshes
    this.timer = setTimeout(() => { if (this.c.model.screen === "system-health" && document.visibilityState === "visible" && this.tab !== "activity") this.load(); else if (this.c.model.screen === "system-health") this.schedule(); }, 30000);
  }

  // ---- Overview
  tile(label, value, note = "", tone = "") { return `<div class="health-tile ${tone ? `is-${tone}` : ""}"><span class="health-tile-label">${label}</span><strong>${value}</strong>${note ? `<small>${note}</small>` : ""}</div>`; }
  ms(v) { return v === null || v === undefined ? "—" : `${Number(v).toLocaleString(undefined, { maximumFractionDigits: 1 })} ms`; }
  when(iso) { return iso ? this.view.relative(iso) : "—"; }
  // A number as text, or "—" when the report doesn't include it (the viewer scope leaves some fields out).
  num(v) { return typeof v === "number" && Number.isFinite(v) ? v.toLocaleString() : "—"; }
  has(v) { return v !== null && v !== undefined; }
  overviewHtml() {
    const h = this.health || {}, api = h.api || null, db = h.database || null, server = h.server || null, list = (v) => (Array.isArray(v) ? v : null);
    const tiles = [
      server ? this.tile("Backend", server.status === "ok" ? "Healthy" : "Degraded", [this.has(server.uptimeSeconds) ? `Up ${this.duration(server.uptimeSeconds)}` : "", this.has(server.version) ? this.esc(server.version) : ""].filter(Boolean).join(" · "), server.status === "ok" ? "good" : "bad") : "",
      db ? this.tile("MongoDB", db.status === "connected" ? "Connected" : "Unavailable", db.pingMs === null ? "No answer to ping" : this.has(db.pingMs) ? `Ping ${this.ms(db.pingMs)}` : "", db.status === "connected" ? "good" : "bad") : "",
      api ? this.tile("API requests", this.num(api.requests), this.has(api.serverErrors) ? `${api.serverErrors} server error${api.serverErrors === 1 ? "" : "s"}${this.has(api.errorRate) ? ` · ${api.errorRate}%` : ""}` : "", api.errorRate >= 5 ? "bad" : api.errorRate > 0 ? "warn" : "") : "",
      api && this.has(api.avgMs) ? this.tile("Average", this.ms(api.avgMs), this.has(api.p50Ms) ? `p50 ${this.ms(api.p50Ms)}` : "") : "",
      api && this.has(api.p95Ms) ? this.tile("p95", this.ms(api.p95Ms), this.has(api.p99Ms) ? `p99 ${this.ms(api.p99Ms)}` : "", api.p95Ms >= 2000 ? "warn" : "") : "",
      db && this.has(db.slow) ? this.tile("Slow database commands", this.num(db.slow), [this.has(db.slowThresholdMs) ? `≥ ${db.slowThresholdMs} ms` : "", this.has(db.failed) ? `${db.failed} failed` : ""].filter(Boolean).join(" · "), db.slow ? "warn" : "") : "",
      this.fabricTile()
    ].join("");
    const endpoint = (e) => `<tr><td><code>${this.esc(e.route)}</code></td><td data-label="Requests">${this.num(e.count)}</td><td data-label="Average">${this.ms(e.avgMs)}</td><td data-label="p95">${this.ms(e.p95Ms)}</td><td data-label="p99">${this.ms(e.p99Ms)}</td><td data-label="Errors">${e.serverErrors ? `<span class="health-bad">${e.serverErrors} (${e.errorRate}%)</span>` : "0"}</td></tr>`;
    const table = (rows, empty) => rows.length ? `<table class="account-table health-table"><thead><tr><th>Endpoint</th><th>Requests</th><th>Average</th><th>p95</th><th>p99</th><th>Server errors</th></tr></thead><tbody>${rows.map(endpoint).join("")}</tbody></table>` : `<p class="integration-note">${empty}</p>`;
    const summary = !Array.isArray(h.recentErrors) && h.errors && typeof h.errors === "object" ? h.errors : null;
    const recent = list(h.recentErrors), slowCmds = db ? list(db.slowCommands) : null, slowest = list(h.slowestEndpoints), failing = list(h.failingEndpoints), trend = list(h.trend);
    const errors = recent && (recent.length ? `<table class="account-table health-table"><thead><tr><th>When</th><th>Request</th><th>Status</th><th>Code</th><th>Reference</th></tr></thead><tbody>${recent.slice(0, 20).map((e) => `<tr><td>${this.when(e.at)}</td><td data-label="Request"><code>${this.esc(`${e.method} ${e.route}`)}</code></td><td data-label="Status">${e.status}</td><td data-label="Code">${this.esc(e.code || "—")}</td><td data-label="Reference"><code>${this.esc(e.requestId || "—")}</code></td></tr>`).join("")}</tbody></table>` : `<p class="integration-note">No errors since the server started.</p>`);
    const slow = slowCmds && (slowCmds.length ? `<table class="account-table health-table"><thead><tr><th>When</th><th>Command</th><th>Collection</th><th>Time</th><th>Result</th></tr></thead><tbody>${slowCmds.slice(0, 15).map((c) => `<tr><td>${this.when(c.at)}</td><td data-label="Command">${this.esc(c.command)}</td><td data-label="Collection">${this.esc(c.collection || "—")}</td><td data-label="Time">${this.ms(c.ms)}</td><td data-label="Result">${c.ok ? "OK" : `<span class="health-bad">Failed ${this.esc(c.code || "")}</span>`}</td></tr>`).join("")}</tbody></table>` : `<p class="integration-note">No database command has taken ${this.esc(db.slowThresholdMs ?? "")} ms or more.</p>`);
    const foot = [h.generatedAt ? `Generated ${this.view.time(h.generatedAt)}` : "", this.has(server?.memoryMb?.rss) ? `memory ${this.num(server.memoryMb.rss)} MB` : "", server?.node ? `Node.js ${this.esc(server.node)}` : ""].filter(Boolean).join(" · ");
    return `<div class="health-tiles">${tiles}</div>
      ${trend ? `<section class="integration-card health-section"><h2>Requests per minute</h2>${this.trendHtml(trend)}</section>` : ""}
      ${slowest ? `<section class="integration-card health-section"><h2>Slowest endpoints <small>by p95</small></h2>${table(slowest, "No requests have been timed yet.")}</section>` : ""}
      ${failing?.length ? `<section class="integration-card health-section"><h2>Failing endpoints</h2>${table(failing, "")}</section>` : ""}
      ${errors ? `<section class="integration-card health-section"><h2>Recent errors <small>server errors, refusals and rate limits</small></h2>${errors}</section>` : ""}
      ${summary ? `<section class="integration-card health-section"><h2>Errors <small>since the server started</small></h2>${this.errorSummaryHtml(summary)}</section>` : ""}
      ${slow ? `<section class="integration-card health-section"><h2>Slow database commands</h2>${slow}</section>` : ""}
      ${h.jobs && typeof h.jobs === "object" ? `<section class="integration-card health-section"><h2>Background jobs</h2>${this.jobsHtml()}</section>` : ""}
      ${foot ? `<p class="integration-note">${foot}.${recent ? " Use a reference to find the matching line in the server log." : ""}</p>` : ""}`;
  }
  // The viewer report's error counts (no request rows or references): { recent, byStatus: { 500: n }, byCode: { CODE: n } }.
  errorSummaryHtml(e) {
    const pairs = (o) => (o && typeof o === "object" ? Object.entries(o).filter(([, n]) => typeof n === "number") : []);
    const rows = [];
    if (typeof e.recent === "number") rows.push(["Recent errors", this.num(e.recent)]);
    const st = pairs(e.byStatus), cd = pairs(e.byCode);
    if (st.length) rows.push(["By status", st.map(([k, n]) => `${this.esc(k)}: ${this.num(n)}`).join(" · ")]);
    if (cd.length) rows.push(["By code", cd.map(([k, n]) => `${this.esc(k)}: ${this.num(n)}`).join(" · ")]);
    return rows.length ? `<dl class="integration-facts health-facts">${rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>` : `<p class="integration-note">No errors since the server started.</p>`;
  }
  // A small bar chart of the last hour's requests per minute, with errors marked; the numbers are in each bar's label.
  trendHtml(trend) {
    if (!trend.length) return `<p class="integration-note">No requests yet.</p>`;
    const max = Math.max(1, ...trend.map((t) => t.requests));
    return `<div class="health-trend" role="img" aria-label="Requests per minute over the last ${trend.length} minute${trend.length === 1 ? "" : "s"}, peak ${max}">${trend.map((t) => `<span class="health-bar ${t.errors ? "has-errors" : ""}" style="--h:${Math.max(4, Math.round((t.requests / max) * 100))}%" title="${this.esc(`${new Date(t.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}: ${t.requests} requests, ${t.errors} errors, average ${t.avgMs} ms`)}"></span>`).join("")}</div>`;
  }
  duration(s) { if (s < 120) return `${s} s`; if (s < 7200) return `${Math.round(s / 60)} min`; if (s < 172800) return `${Math.round(s / 3600)} h`; return `${Math.round(s / 86400)} days`; }
  jobsHtml() {
    const j = this.health.jobs || {}, rows = [];
    const m = j.integration?.monday;
    if (m && !m.unavailable) rows.push(["monday.com jobs", `${this.num(m.running)} running · ${this.num(m.queued)} queued · ${this.num(m.retry)} waiting to retry · ${this.num(m.failed)} failed`, m.failed ? "bad" : ""]);
    if (j.imports && !j.imports.unavailable) rows.push(["Excel and CSV imports", `${this.num(j.imports.active)} in progress · ${this.num(j.imports.failed)} failed`, j.imports.failed ? "warn" : ""]);
    rows.push(...this.conversionRows(j.conversions));
    if (Array.isArray(j.midAttachments)) for (const r of j.midAttachments) rows.push([`Attachment import ${this.esc(r.runId)}`, `${this.esc(r.status)}${r.mode ? ` (${this.esc(r.mode)})` : ""} · ${r.remaining ?? "?"} of ${r.totalFiles ?? "?"} files left${r.pausedReason ? ` · paused: ${this.esc(r.pausedReason)}` : ""}${r.lastError ? ` · last error: ${this.esc(r.lastError)}` : ""}`, r.status === "failed" ? "bad" : r.status === "paused" ? "warn" : ""]);
    // Relationship cleanup (Connect deletion cleanup jobs; administrators only, only while Connect is on): counts and words only.
    const rc = j.relationCleanup;
    if (rc && rc.unavailable) rows.push(["Relationship cleanup", "unavailable", "bad"]);
    else if (rc && rc.jobs) rows.push(["Relationship cleanup", `${this.esc(rc.status)} · ${this.num(rc.jobs.running)} running · ${this.num(rc.jobs.pending)} waiting · ${this.num(rc.jobs.held)} held · ${this.num(rc.jobs.completed24h)} done in 24 h${rc.oldestPendingAgeSec ? ` · oldest waiting ${this.duration(rc.oldestPendingAgeSec)}` : ""} · integrity ${this.esc(rc.integrity?.result || "unknown")}${rc.integrity?.at ? ` (${this.when(rc.integrity.at)})` : ""}`, rc.status === "healthy" ? "" : rc.status === "degraded" ? "warn" : "bad"]);
    if (j.searchIndex) rows.push(["Search index", `${this.esc(j.searchIndex.mode)}${j.searchIndex.mode !== "off" ? (j.searchIndex.ready ? " · ready" : " · catching up") : ""}`, ""]);
    if (j.recentFailures && !Array.isArray(j.recentFailures) && typeof j.recentFailures.count === "number" && j.recentFailures.count > 0) rows.push(["Recent failures", `${j.recentFailures.count}${j.recentFailures.byKind && typeof j.recentFailures.byKind === "object" ? ` · ${Object.entries(j.recentFailures.byKind).map(([k, n]) => `${this.esc(k)} ${this.num(n)}`).join(", ")}` : ""}`, "bad"]);
    for (const f of Array.isArray(j.recentFailures) ? j.recentFailures : []) rows.push([`Failed: ${this.esc(f.kind)}`, `${this.when(f.at)}${f.code ? ` · ${this.esc(f.code)}` : ""}`, "bad"]);
    return rows.length ? `<dl class="integration-facts health-facts">${rows.map(([k, v, tone]) => `<div class="${tone ? `is-${tone}` : ""}"><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>` : `<p class="integration-note">No background jobs on this server.</p>`;
  }

  // Column conversions (G4): administrators get the full summary (active jobs by board), viewers the counts. Never values.
  // Switched off and never used on this database (dormant): one row, nothing else to show.
  // The board list (JARC_COLUMN_CONVERSION_BOARD_IDS): counts only, one row when configured or when on with no board listed.
  conversionBoardRow(c) {
    const listed = c.boards ? c.boards.listed : c.boardsListed, notFound = c.boards ? c.boards.notFound : c.boardsNotFound;
    if (typeof listed !== "number") return [];
    if (!listed) return c.enabled ? [["Conversion boards", "none listed · no board can convert", "warn"]] : [];
    return [["Conversion boards", `${this.num(listed)} listed${typeof notFound === "number" ? ` · ${this.num(notFound)} not found` : ""}`, notFound ? "warn" : ""]];
  }
  conversionRows(c) {
    if (c?.dormant) return [["Column conversions", "switched off", ""], ...this.conversionBoardRow(c)];
    if (!c || c.unavailable) return c?.unavailable ? [["Column conversions", "Unavailable right now", "warn"]] : [];
    const counts = c.counts || { active: c.active, running: c.running, paused: c.paused, failed: c.failed, lockedColumns: c.lockedColumns };
    const rec = c.recovery || (c.recoveryAt ? { at: c.recoveryAt, ok: c.recoveryOk } : null);
    const b = c.backups || { documents: c.backupDocuments, heldWithoutExpiry: c.backupsHeld, storageBytes: c.backupStorageBytes };
    const mb = (n) => (typeof n === "number" ? `${(n / 1048576).toFixed(n < 1048576 ? 2 : 1)} MB` : "?");
    const rows = [["Column conversions", `${c.enabled ? "switched on" : "switched off"}${c.ready === false ? " · not ready" : ""} · ${this.num(counts.running)} running · ${this.num(counts.paused)} paused · ${this.num(counts.failed)} failed · ${this.num(counts.lockedColumns)} locked column${counts.lockedColumns === 1 ? "" : "s"}`, counts.failed ? "bad" : counts.paused ? "warn" : ""]];
    rows.push(...this.conversionBoardRow(c));
    for (const a of Array.isArray(c.active) ? c.active : []) rows.push([`Converting ${this.esc(a.boardName || a.boardId)} · ${this.esc(a.columnKey)}`, `${this.esc(a.kind === "undo" ? "undo" : `to ${a.to || "?"}`)} · ${this.esc(a.state)}${typeof a.percent === "number" ? ` ${a.percent} %` : ""} · since ${this.when(a.since)}${a.lastError ? ` · ${this.esc(a.lastError)}` : ""}${a.stale ? " · older than 7 days" : ""}`, a.state === "failed" ? "bad" : a.state === "paused" || a.stale ? "warn" : ""]);
    rows.push(["Conversion recovery", rec ? `${rec.ok ? "ok" : `failed${rec.error ? ` (${this.esc(rec.error)})` : ""}`} · ${this.when(rec.at)}${typeof rec.repaired === "number" && rec.repaired ? ` · ${rec.repaired} lock${rec.repaired === 1 ? "" : "s"} repaired` : ""}` : "not run yet", rec && !rec.ok ? "bad" : ""]);
    rows.push(["Conversion backups", `${this.num(b.documents)} kept · ${this.num(b.heldWithoutExpiry)} without expiry · about ${mb(b.storageBytes)} on disk`, b.heldWithoutExpiry ? "warn" : ""]);
    return rows;
  }

  // ---- Integration Reliability
  integrationsHtml() {
    const i = this.health.integrations || {};
    const card = (name, status, a, details, action) => {
      const state = status.unavailable ? "unknown" : status.enabled === false ? "off" : status.state || (status.connected ? "connected" : "not_connected");
      const label = { connected: "Connected", not_connected: "Not connected", needs_reconnect: "Needs reconnecting", unavailable: "Unavailable", setup_required: "Setup required", disabled: "Switched off", off: "Switched off on this server", unknown: "Status couldn't be read" }[state] || state;
      const tone = state === "connected" ? "good" : ["needs_reconnect", "unavailable", "unknown"].includes(state) ? "bad" : "";
      const act = a ? `<dl class="integration-facts health-facts"><div><dt>Last success</dt><dd>${this.when(a.lastSuccessAt)}</dd></div><div class="${a.lastFailureAt ? "is-warn" : ""}"><dt>Last failure</dt><dd>${a.lastFailureAt ? `${this.when(a.lastFailureAt)}${a.lastError ? ` · ${this.esc(a.lastError.op || "")} ${a.lastError.status ?? ""} ${this.esc(a.lastError.code || "")}` : ""}` : "None"}</dd></div><div><dt>Requests</dt><dd>${this.num(a.ok)} succeeded · ${this.num(a.failed)} failed · ${this.num(a.retries)} retried · ${this.num(a.timeouts)} timed out</dd></div><div class="${a.rateLimited ? "is-warn" : ""}"><dt>Rate limits</dt><dd>${a.rateLimited ? `${a.rateLimited} · last ${this.when(a.lastRateLimit?.at)}${a.lastRateLimit?.retryAfterMs ? `, asked to wait ${Math.round(a.lastRateLimit.retryAfterMs / 1000)} s` : ""}` : "None"}</dd></div></dl>${Array.isArray(a.history) && a.history.length ? `<details class="health-history"><summary>Recent retries and failures (${a.history.length})</summary><table class="account-table health-table"><thead><tr><th>When</th><th>Operation</th><th>Outcome</th><th>Status</th><th>Code</th></tr></thead><tbody>${a.history.slice(0, 25).map((e) => `<tr><td>${this.when(e.at)}</td><td data-label="Operation">${this.esc(e.op || "—")}</td><td data-label="Outcome">${this.esc(e.outcome)}</td><td data-label="Status">${e.status ?? "—"}</td><td data-label="Code">${this.esc(e.code || "—")}</td></tr>`).join("")}</tbody></table></details>` : ""}` : `<p class="integration-note">No requests to ${name} since the server started.</p>`;
      return `<section class="integration-card health-section"><div class="health-card-head"><h2>${name}</h2><span class="health-pill ${tone ? `is-${tone}` : ""}">${label}</span></div>${details}${act}${action}</section>`;
    };
    const m = i.monday && typeof i.monday === "object" ? i.monday : null, d = i.googleDrive && typeof i.googleDrive === "object" ? i.googleDrive : null;
    const mondayDetails = !m || m.unavailable || m.enabled === false ? "" : `<p class="integration-note">${m.account ? `Account ${this.esc(m.account)} · ` : ""}${this.num(m.importedBoards)} imported board${m.importedBoards === 1 ? "" : "s"} · sync ${(m.sync?.enabled ?? m.syncEnabled) ? ((m.sync?.paused ?? m.syncPaused) ? "paused" : "on") : "off"}${(m.sync?.lastSyncAt ?? m.lastSyncAt) ? ` · last sync ${this.when(m.sync?.lastSyncAt ?? m.lastSyncAt)}` : ""}</p>${m.sync?.lastError ? `<p class="integration-alert" role="alert">Last sync error: ${this.esc(m.sync.lastError)}</p>` : ""}${typeof m.failedJobs === "number" && m.failedJobs > 0 ? `<p class="integration-alert" role="alert">${m.failedJobs} failed job${m.failedJobs === 1 ? "" : "s"}. Retry them on the Integrations page.</p>` : ""}${Array.isArray(m.failedJobs) && m.failedJobs.length ? `<p class="integration-alert" role="alert">${m.failedJobs.length} failed job${m.failedJobs.length === 1 ? "" : "s"}: ${m.failedJobs.slice(0, 3).map((f) => `${this.esc(f.type)} (${f.attempts} attempt${f.attempts === 1 ? "" : "s"}${f.error ? `: ${this.esc(f.error)}` : ""})`).join("; ")}. Retry them on the Integrations page.</p>` : ""}`;
    const driveDetails = !d || d.unavailable || d.enabled === false ? "" : `<p class="integration-note">${d.activeForNewUploads ? "New uploads are stored in Google Drive." : "New uploads aren't stored in Google Drive."}${d.lastError ? ` Last problem: ${this.esc(d.lastError)}${d.lastErrorAt ? ` (${this.when(d.lastErrorAt)})` : ""}.` : d.hasError ? ` A problem was reported${d.lastErrorAt ? ` ${this.when(d.lastErrorAt)}` : ""}.` : ""}${d.canManage ? "" : " Only the Google Drive administrators set up for JARC can see its account details and manage it."}</p>`;
    const next = (state) => state === "needs_reconnect" ? "Reconnect it on the Integrations page." : state === "unavailable" ? "Check the connection on the Integrations page (Test connection)." : "";
    const goto = `<div class="integration-actions"><button class="button secondary" data-action="nav" data-screen="integrations">${icon("link")} Open Integrations</button></div>`;
    const tip = (s) => { const n = next(s.state); return n ? `<p class="integration-alert" role="alert">${n}</p>` : ""; };
    const cards = (m ? card("monday.com", m, m.activity, mondayDetails + tip(m), goto) : "") + (d ? card("Google Drive", d, d.activity, driveDetails + tip(d), goto) : "") + this.fabricHtml();
    return (cards || `<p class="integration-note">No integrations are reported on this server.</p>`)
      + `<p class="integration-note">Requests are retried automatically with increasing waits only when that is safe (reads, and uploads that can resume); changes are never repeated blindly. Counts cover the time since the server started.</p>`;
  }

  // ---- Fabric index health (only while Fabric Data is on: health.fabric). Fabric readers get the detail (detail: true);
  // everyone else only healthy / degraded / unavailable. Everything shown is escaped; missing values are "—".
  get fabric() { const f = this.health?.fabric; return f && typeof f === "object" ? f : null; }
  fabricStatus(s) { return { healthy: ["All OK", "good"], degraded: ["Needs attention", "bad"], unavailable: ["Unavailable", "bad"] }[s] || ["Unknown", "warn"]; }
  fabricTile() {
    const f = this.fabric;
    if (!f) return "";
    const [label, tone] = this.fabricStatus(f.status);
    let note = f.detail ? "" : "Details are for Fabric Data readers";
    if (f.detail && f.datasets) {
      const bad = Object.values(f.datasets).filter((d) => d && d.state !== "ok" && d.state !== "small_mode");
      const small = Object.values(f.datasets).filter((d) => d && d.state === "small_mode");
      note = bad.length ? bad.map((d) => `${this.esc(d.label)}: ${this.fabricStateLabel(d.state)}`).join(" · ") : small.map((d) => `${this.esc(d.label)}: small mode ${this.num(d.estimate)} / ${this.num(d.scanMax)}`).join(" · ");
    }
    return this.tile("Fabric indexes", label, note, tone);
  }
  fabricStateLabel(s) { return { ok: "Working", small_mode: "Working (small mode)", index_missing: "Waiting for an index", source_missing: "Being refreshed upstream", unavailable: "Can't reach Fabric", unsafe: "Off: the login is not read-only" }[s] || "Unknown"; }
  fabricHtml() {
    const f = this.fabric;
    if (!f) return "";
    const [label, tone] = this.fabricStatus(f.status);
    const head = (extra = "") => `<div class="health-card-head"><h2>Fabric index health</h2><span class="health-pill is-${tone}" data-fabric-status="${this.esc(f.status)}">${label}</span></div>${extra}`;
    if (!f.detail) return `<section class="integration-card health-section health-fabric">${head()}<p class="integration-note">${f.checkedAt ? `Checked ${this.when(f.checkedAt)}. ` : ""}Index names, sizes and dates are shown only to Fabric Data readers.</p></section>`;
    if (f.unavailable || !f.datasets) return `<section class="integration-card health-section health-fabric">${head()}<p class="integration-alert" role="alert">Fabric index health couldn't be read.</p></section>`;
    const keys = (k) => `{ ${Object.entries(k || {}).map(([n, d]) => `${this.esc(n)}: ${Number(d) === -1 ? -1 : 1}`).join(", ")} }`;
    const date = (v) => (v ? this.esc(this.view.time ? this.view.time(v) : v) : "—");
    const rows = Object.entries(f.datasets).map(([name, d]) => {
      const tone2 = d.state === "ok" ? "good" : d.state === "small_mode" ? (d.estimate >= 0.8 * (d.scanMax || 20000) ? "warn" : "") : "bad";
      const idx = (d.requiredIndexes || []).map((r) => `<tr><td><code>${this.esc(r.name)}</code></td><td data-label="Keys"><code>${keys(r.keys)}</code></td><td data-label="Status">${r.present === true ? "Present" : r.present === null ? "Unknown (Fabric couldn't be asked)" : r.nameTaken ? `<span class="health-bad">Exists but doesn't match</span>` : d.state === "small_mode" ? "Not created (not needed yet)" : `<span class="health-bad">Missing</span>`}${r.servedBy ? ` · served by <code>${this.esc(r.servedBy)}</code>` : ""}</td></tr>`).join("");
      const facts = [["Mode", this.esc(d.mode || "—")], ["Documents", d.mode === "small" ? `~${this.num(d.estimate)} of ${this.num(d.scanMax)} before indexes are needed` : `~${this.num(d.estimate)}`], ["Last verified", this.when(d.lastVerifiedAt)], ["Latest date", d.latestDate ? date(d.latestDate) : d.mode === "indexed" ? "—" : "— (read only through the index)"]];
      const reload = d.reload ? `<p class="integration-note">Data reloaded upstream ${this.when(d.reload.detectedAt)} (${d.reload.basis === "id" ? "all records replaced" : "the collection came back"}); this usually removes indexes.</p>` : "";
      const fix = (d.requiredIndexes || []).some((r) => r.present === false) ? this.fabricFixHtml(d) : "";
      return `<div class="health-fabric-dataset" data-dataset="${this.esc(name)}"><div class="health-card-head"><h3>${this.esc(d.label)}</h3><span class="health-pill ${tone2 ? `is-${tone2}` : ""}">${this.fabricStateLabel(d.state)}</span></div><dl class="integration-facts health-facts">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>${idx ? `<table class="account-table health-table"><thead><tr><th>Index</th><th>Keys</th><th>Status</th></tr></thead><tbody>${idx}</tbody></table>` : ""}${reload}${fix}</div>`;
    }).join("");
    const b = f.background;
    const foot = [f.checkedAt ? `Checked ${this.when(f.checkedAt)}` : "", f.connection ? `connection: ${this.esc(f.connection)}` : "", b ? (b.running ? `background check every ${this.num(b.everyMinutes)} min, last OK ${this.when(b.lastOkAt)}` : "background check off") : ""].filter(Boolean).join(" · ");
    return `<section class="integration-card health-section health-fabric">${head()}${rows}${foot ? `<p class="integration-note">${foot}.</p>` : ""}</section>`;
  }
  // "How to fix" for administrators: static text; only the index names and keys come from the report (escaped).
  fabricFixHtml(d) {
    const missing = (d.requiredIndexes || []).filter((r) => r.present === false);
    const coll = d.label === "Sales" ? "FactSales" : d.label === "Inventory" ? "FactInventory" : d.label === "Purchase Orders" ? "FactPurchaseOrders" : d.label === "Sales Orders" ? "FactSalesOrders" : d.label === "Receiving Report" ? "FactReceivingReport" : d.label === "Issuance" ? "FactIssuance" : "the collection";
    const keysJson = (k) => this.esc(JSON.stringify(k || {}).replace(/,/g, ", ").replace(/:/g, ": "));
    // A partial index (Issuance only) must be created WITH its partialFilterExpression, exactly as the report gives it.
    const partial = (r) => (r.partialFilterExpression && typeof r.partialFilterExpression === "object" ? `, partialFilterExpression: ${this.esc(JSON.stringify(r.partialFilterExpression))}` : "");
    const anyPartial = missing.some((r) => partial(r));
    const cmds = missing.map((r) => `<code>db.${coll}.createIndex(${keysJson(r.keys)}, { name: "${this.esc(r.name)}"${partial(r)} })</code>`).join("<br>");
    return `<details class="health-history health-fabric-fix"><summary>How to fix</summary><ol>
      <li><strong>Why:</strong> the data team's refresh replaced the collection, and a replaced collection loses its indexes. JARC's login is read-only and can't create them. <strong>Ask the data team to recreate these indexes after each refresh</strong> (best: as part of their refresh job).</li>
      <li><strong>Atlas UI</strong> (a role that may create indexes, e.g. Project Data Access Admin or Owner): Atlas → the Fabric Data project → Clusters → the Fabric cluster → Browse Collections → the Fabric database → <code>${coll}</code> → Indexes → Create Index → Fields: the keys above → Options: <code>{ "name": "&lt;index name&gt;" }</code> → Review → Confirm. Wait until the build finishes.</li>
      <li><strong>Shell</strong> (mongosh on the Fabric database with an index-builder login):<br>${cmds}</li>
      <li><strong>Check:</strong> within 5 minutes (or Refresh, at most a minute) this card shows Present. "Exists but doesn't match": drop that index and create it again with exactly these keys and no other options (not partial, sparse or collated).${anyPartial ? ` <strong>Exception:</strong> an index shown above with a <code>partialFilterExpression</code> is a partial index and must be created with exactly that expression (Atlas UI: Options → <code>{ "name": "&lt;index name&gt;", "partialFilterExpression": { … } }</code>, copied from the shell command); the same keys without it, or with a different expression, do not count.` : ""}</li>
    </ol></details>`;
  }

  // ---- Activity History
  async loadActivity({ more = false } = {}) {
    if (!this.activityAllowed || this.activity.loading) return;
    const a = this.activity; a.loading = true; a.error = ""; this.redraw();
    // The date boxes hold days; what is sent are the exact start and end of those days (a.query, from onSubmit).
    const params = new URLSearchParams(Object.entries({ ...a.filters, from: a.query?.from || "", to: a.query?.to || "" }).filter(([, v]) => v));
    if (more && a.next) params.set("before", a.next);
    params.set("limit", "50");
    try { const res = await this.adapter.request("GET", `/admin/activity?${params}`); a.items = more ? [...a.items, ...res.items] : res.items; a.next = res.next; a.loaded = true; }
    catch (error) { a.error = error?.message || "The activity history couldn't be loaded."; if (!more) a.items = []; a.loaded = true; }
    finally { a.loading = false; }
    this.redraw();
    if (more) document.querySelector("#health-root .health-activity-list tr:last-child")?.scrollIntoView({ block: "nearest" });
  }
  describe(e) {
    const what = { "record.created": "created a record", "record.updated": "updated a record", "record.deleted": "deleted a record", "records.created": "added records", "attachment.added": "added a file", "attachment.removed": "removed a file", "board.created": "created a board", "board.updated": "changed a board", "board.deleted": "deleted a board", "board.moved": "moved a board", "workspace.created": "created a workspace", "workspace.deleted": "deleted a workspace", "member.role_changed": "changed a member's role", "member.removed": "removed a member", "comment.created": "commented", "comment.updated": "edited a comment", "comment.deleted": "deleted a comment", "integration.imported": "imported from monday.com", "integration.synced": "synced from monday.com" }[e.action] || e.action;
    return `${this.esc(e.actorName || "Someone")} ${this.esc(what)}`;
  }
  activityHtml() {
    const a = this.activity, f = a.filters;
    const form = `<form class="health-filters" data-action="health-activity-filter" role="search" aria-label="Filter activity"><label>Search<input type="search" name="q" value="${this.esc(f.q)}" maxlength="100" placeholder="Summary or field" autocomplete="off"></label><label>Action<select name="action">${SystemHealthPanel.ACTIONS.map(([v, l]) => `<option value="${v}" ${f.action === v ? "selected" : ""}>${l}</option>`).join("")}</select></label><label>Person<input type="search" name="actor" value="${this.esc(f.actor)}" maxlength="100" placeholder="Name" autocomplete="off"></label><label>From<input type="date" name="from" value="${this.esc(f.from)}"></label><label>To<input type="date" name="to" value="${this.esc(f.to)}"></label><div class="health-filter-actions"><button class="button primary" type="submit">Apply</button><button class="button secondary" type="button" data-action="health-activity-clear" ${Object.values(f).some(Boolean) ? "" : "disabled"}>Clear</button></div></form>`;
    if (a.loading && !a.items.length) return `${form}<div class="integration-card is-loading" role="status" aria-busy="true"><span class="loading-spinner" aria-hidden="true"></span> Loading activity…</div>`;
    const error = a.error ? `<div class="integration-alert" role="alert"><strong>Activity couldn't be loaded.</strong><span>${this.esc(a.error)}</span><button class="button secondary small" data-action="health-activity-retry">Try again</button></div>` : "";
    if (!a.items.length) return `${form}${error}${a.error ? "" : `<div class="quiet-empty">${icon("refresh")}<span><strong>No activity matches</strong><small>${Object.values(f).some(Boolean) ? "Try a wider date range or fewer filters." : "Changes to records, files, boards and members appear here."}</small></span></div>`}`;
    const change = (c) => `<li><code>${this.esc(c.field)}</code>${c.from !== null || c.to !== null ? `: ${c.from === null ? "<em>empty</em>" : this.esc(c.from)} → ${c.to === null ? "<em>empty</em>" : this.esc(c.to)}` : ""}</li>`;
    const rows = a.items.map((e) => `<tr><td><time datetime="${this.esc(e.at)}" title="${this.esc(this.view.time(e.at))}">${this.esc(this.view.relative(e.at))}</time></td><td data-label="Event"><strong>${this.describe(e)}</strong>${e.summary ? `<small>${this.esc(e.summary)}</small>` : ""}${e.changes.length ? `<details><summary>${e.changes.length} field${e.changes.length === 1 ? "" : "s"} changed</summary><ul class="health-changes">${e.changes.map(change).join("")}</ul></details>` : ""}</td><td data-label="Board">${this.esc(e.boardName || "—")}</td><td data-label="Type"><code>${this.esc(e.action)}</code></td><td data-label="Reference"><code>${this.esc(e.requestId || "—")}</code></td></tr>`).join("");
    return `${form}${error}<table class="account-table health-table health-activity-list"><thead><tr><th>When</th><th>Event</th><th>Board</th><th>Type</th><th>Reference</th></tr></thead><tbody>${rows}</tbody></table><div class="health-more">${a.next ? `<button class="button secondary" data-action="health-activity-more" ${a.loading ? "disabled aria-busy=\"true\"" : ""}>${a.loading ? "Loading…" : "Show older activity"}</button>` : `<small>${a.items.length} entr${a.items.length === 1 ? "y" : "ies"} · that's everything${Object.values(f).some(Boolean) ? " for these filters" : ""}.</small>`}</div>`;
  }

  // ---- Events (routed here by AppController for every "health-…" action)
  onAction(action, target) {
    if (action === "health-tab") { this.tab = this.tabs().some(([id]) => id === target.dataset.tab) ? target.dataset.tab : "overview"; this.c.update(); document.querySelector(`[data-action="health-tab"][data-tab="${CSS.escape(this.tab)}"]`)?.focus(); return; }
    if (action === "health-refresh") { if (this.tab === "activity") this.loadActivity(); else this.load(); return; }
    if (action === "health-activity-more") { this.loadActivity({ more: true }); return; }
    if (action === "health-activity-retry") { this.loadActivity(); return; }
    if (action === "health-activity-clear") { this.activity.filters = {}; this.activity.query = {}; this.loadActivity(); }
  }
  onSubmit(action, data) {
    if (action !== "health-activity-filter") return;
    const clean = (v) => String(v || "").trim();
    // Dates are whole days in the browser's time zone: "to" includes the whole of that day.
    const day = (v, end) => { if (!v) return ""; const d = new Date(`${v}T${end ? "23:59:59.999" : "00:00:00"}`); return Number.isNaN(d.getTime()) ? "" : d.toISOString(); };
    this.activity.filters = { q: clean(data.q), action: clean(data.action), actor: clean(data.actor), from: clean(data.from), to: clean(data.to) };
    this.activity.query = { from: day(data.from, false), to: day(data.to, true) };
    this.loadActivity();
  }
}
