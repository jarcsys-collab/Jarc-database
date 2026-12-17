// Fabric Data → API Management (Fabric API administrators only): read-only API keys for the Fabric data, their activity, and the
// documentation, in the compact Fabric app look (fabric-api.css: toolbar, tab strip, fx-grid tables, fx-dialog windows). The
// panel (FabricDataPanel.js) renders the app bar and tabs; this renders the body below them. The server enforces every rule
// (/api/v1/fabric/api-tokens); this only shows what it reports.
//
// A new key's secret exists only as text in the one dialog that reveals it: never in this object, browser storage, the model, an
// address or an example. It is gone when that dialog closes (its input is cleared first) or the session ends.
// While the server keeps encrypted copies of new keys (the list's keysViewable), a key's OWNER can also see their own key in its
// details, under the same rules (see "The key itself, in a key's details" below). Oversight never shows another person's key.
class FabricApiPanel {
  static TABS = [["tokens", "Keys"], ["activity", "Activity"], ["docs", "Documentation"]];
  static STATUS = { active: ["Active", "ok"], expired: ["Expired", "muted"], revoked: ["Revoked", "muted"], no_access: ["No access", "danger"] };
  static EVENTS = { "token.created": "Created", "token.revoked": "Revoked", "token.secret_viewed": "Key viewed by its owner", "token.secret_view_refused": "View by someone else refused", "token.auth_failed": "Wrong secret", "token.use_refused": "Request refused", "token.rate_limited": "Rate limited", "token.access_revoked": "Owner lost access" };
  static FAILURES = new Set(["token.auth_failed", "token.use_refused", "token.rate_limited", "token.access_revoked", "token.secret_view_refused"]);
  // Dataset scopes (at least one per key) and the sensitive-fields scope (only with Sales or Inventory, only from sensitive
  // readers). The Customer Ledger has its own scope (only from ledger readers) and its own sensitive scope (only with the ledger,
  // only from ledger-sensitive readers); neither sensitive scope ever covers the other's fields.
  // Purchase Orders likewise: its own scope (never ticked by default: DEFAULT_DATASETS) and its own sensitive scope (only with
  // Purchase Orders, only from people on its sensitive list). Sales Orders: its own scope too (never ticked by default; the Sales
  // scope never reads it); it has no sensitive fields, so no sensitive scope.
  static DATASET_SCOPES = [["sales", "fabric.sales.read", "Sales"], ["inventory", "fabric.inventory.read", "Inventory"], ["customerLedger", "fabric.customerLedger.read", "Customer Ledger"], ["purchaseOrders", "fabric.purchaseOrders.read", "Purchase Orders"], ["salesOrders", "fabric.salesOrders.read", "Sales Orders"], ["receivingReport", "fabric.receivingReport.read", "Receiving Report"], ["issuance", "fabric.issuance.read", "Issuance"]];
  static DEFAULT_DATASETS = ["sales", "inventory"];
  static SENSITIVE_SCOPE = "fabric.sensitive.read";
  static LEDGER_SENSITIVE_SCOPE = "fabric.customerLedger.sensitive.read";
  static PO_SENSITIVE_SCOPE = "fabric.purchaseOrders.sensitive.read";
  // The Receiving Report: its own scope (never ticked by default) and its own sensitive scope (only with it, only from people
  // on its sensitive list).
  static RR_SENSITIVE_SCOPE = "fabric.receivingReport.sensitive.read";
  // Issuance: its own scope (never ticked by default) and its own sensitive scope (only with it, only from people on its
  // sensitive list).
  static ISS_SENSITIVE_SCOPE = "fabric.issuance.sensitive.read";
  static SCOPES = { "fabric.sales.read": "Sales", "fabric.inventory.read": "Inventory", "fabric.sensitive.read": "Sensitive fields", "fabric.customerLedger.read": "Customer Ledger", "fabric.customerLedger.sensitive.read": "Customer Ledger sensitive fields", "fabric.purchaseOrders.read": "Purchase Orders", "fabric.purchaseOrders.sensitive.read": "Purchase Orders sensitive fields", "fabric.salesOrders.read": "Sales Orders", "fabric.receivingReport.read": "Receiving Report", "fabric.receivingReport.sensitive.read": "Receiving Report sensitive field", "fabric.issuance.read": "Issuance", "fabric.issuance.sensitive.read": "Issuance sensitive fields" };
  static SENSITIVE_SCOPES = new Set(["fabric.sensitive.read", "fabric.customerLedger.sensitive.read", "fabric.purchaseOrders.sensitive.read", "fabric.receivingReport.sensitive.read", "fabric.issuance.sensitive.read"]);
  static CODES = {
    FABRIC_API_ADMIN_REQUIRED: "Only Fabric API administrators can manage Fabric API keys.",
    FABRIC_DATA_FORBIDDEN: "You don't have access to Fabric Data.",
    TOKEN_LIMIT_REACHED: "You've reached the limit of active keys. Revoke one you no longer need.",
    TOKEN_NOT_ACTIVE: "This key has already ended.",
    FABRIC_SENSITIVE_ACCESS_REQUIRED: "You can't grant sensitive fields: only Fabric API administrators who may see them can.",
    FABRIC_CUSTOMER_LEDGER_ACCESS_REQUIRED: "You can't grant the Customer Ledger: only Fabric API administrators who may read it can.",
    FABRIC_CUSTOMER_LEDGER_SENSITIVE_ACCESS_REQUIRED: "You can't grant the Customer Ledger's sensitive fields: only Fabric API administrators who may see them can.",
    FABRIC_PURCHASE_ORDERS_ACCESS_REQUIRED: "You can't grant Purchase Orders: only Fabric API administrators who may read them can.",
    FABRIC_PURCHASE_ORDERS_SENSITIVE_ACCESS_REQUIRED: "You can't grant the Purchase Orders sensitive fields: only Fabric API administrators who may see them can.",
    FABRIC_SALES_ORDERS_ACCESS_REQUIRED: "You can't grant Sales Orders: only Fabric API administrators who may read them can.",
    FABRIC_RECEIVING_REPORT_ACCESS_REQUIRED: "You can't grant the Receiving Report: only Fabric API administrators who may read it can.",
    FABRIC_RECEIVING_REPORT_SENSITIVE_ACCESS_REQUIRED: "You can't grant the Receiving Report sensitive field: only Fabric API administrators who may see it can.",
    FABRIC_ISSUANCE_ACCESS_REQUIRED: "You can't grant Issuance: only Fabric API administrators who may read it can.",
    FABRIC_ISSUANCE_SENSITIVE_ACCESS_REQUIRED: "You can't grant the Issuance sensitive fields: only Fabric API administrators who may see them can.",
    INSUFFICIENT_SCOPE: "You can't grant sensitive fields: only Fabric API administrators who may see them can.",
    VALIDATION_ERROR: "Check the name, the expiry date and the datasets (choose at least one), then try again.",
    RATE_LIMITED: "Too many requests in a short time. Wait a few seconds, then try again."
  };
  static MAX_YEARS = 5;

  constructor(fabric) { this.f = fabric; this.forget(); }
  // Also on sign-out / session end: an open one-time-key dialog loses its value. (`secret` stays null: kept for older callers.)
  forget() {
    this.tab = "tokens"; this.items = null; this.events = null; this.listScope = ""; this.issuable = null; this.loading = false; this.error = ""; this.activityLoading = false; this.activityError = ""; this.pending = null; this.secret = null; this.keysViewable = false; this.seq = (this.seq || 0) + 1;
    for (const id of ["#fabric-api-secret", "#fabric-api-shown-secret"]) {
      const input = typeof document !== "undefined" ? document.querySelector?.(id) : null;
      if (input) { input.value = ""; input.setAttribute?.("value", ""); }
    }
  }
  get c() { return this.f.c; }
  get view() { return this.c.view; }
  get adapter() { return this.f.adapter; }
  // The list response's issuable.sensitive once loaded; else features.fabricData.canGrantSensitive when the server sends it;
  // otherwise sensitive (cost: its older name, kept by the server for one release). The server refuses the scope anyway
  // (403 FABRIC_SENSITIVE_ACCESS_REQUIRED).
  get canGrantSensitive() {
    if (typeof this.issuable?.sensitive === "boolean") return this.issuable.sensitive;
    const f = this.f.features;
    if (!f) return false;
    if (typeof f.canGrantSensitive === "boolean") return f.canGrantSensitive;
    return f.sensitive === true || (f.sensitive === undefined && f.cost === true);
  }
  // Ownership: what the server reports, never decided here (it enforces every rule). Oversight = this person sees and manages
  // everyone's keys: the list response's scope ("all" | "own") once loaded, else features.apiOversight. Otherwise the list and
  // the activity hold only their own keys (each key has mine: boolean). ownershipKnown is false for a server that reports
  // neither (older release: any administrator managed any key).
  get oversight() { return this.listScope ? this.listScope === "all" : this.f.features?.apiOversight === true; }
  get ownershipKnown() { return Boolean(this.listScope) || typeof this.f.features?.apiOversight === "boolean"; }
  mine(t) { return t?.mine === true; }
  // Revoke only for an active key this person may manage: with oversight any, otherwise their own (from an older server, every
  // active key, as before).
  canRevoke(t) { return t?.status === "active" && (!this.ownershipKnown || this.oversight || this.mine(t)); }
  ownerHtml(t) { return this.mine(t) ? `<span class="fx-api__you">Created by you</span>` : this.esc(t.owner?.name || "A former user"); }
  // The Customer Ledger scopes: offered only when the server says this person may issue them (the list response's issuable, else
  // features.canGrantCustomerLedger / the ledger being in /features datasets). Unknown: not offered. The server refuses them anyway
  // (403 FABRIC_CUSTOMER_LEDGER_ACCESS_REQUIRED / _SENSITIVE_ACCESS_REQUIRED).
  get canGrantCustomerLedger() {
    if (typeof this.issuable?.customerLedger === "boolean") return this.issuable.customerLedger;
    const f = this.f.features;
    if (typeof f?.canGrantCustomerLedger === "boolean") return f.canGrantCustomerLedger;
    return Boolean(this.f.datasetAllowed && this.f.datasetAllowed("customerLedger"));
  }
  get canGrantCustomerLedgerSensitive() {
    if (!this.canGrantCustomerLedger) return false;
    if (typeof this.issuable?.customerLedgerSensitive === "boolean") return this.issuable.customerLedgerSensitive;
    return this.f.features?.canGrantCustomerLedgerSensitive === true;
  }
  // The Purchase Orders scopes: offered only when the server's list response says so (issuable). Unknown (an older server): not
  // offered. The server refuses them anyway (403 FABRIC_PURCHASE_ORDERS_ACCESS_REQUIRED / _SENSITIVE_ACCESS_REQUIRED).
  get canGrantPurchaseOrders() { return this.issuable?.purchaseOrders === true; }
  get canGrantPurchaseOrdersSensitive() { return this.canGrantPurchaseOrders && this.issuable?.purchaseOrdersSensitive === true; }
  // Sales Orders likewise: offered only when the server's list response says so (403 FABRIC_SALES_ORDERS_ACCESS_REQUIRED otherwise).
  get canGrantSalesOrders() { return this.issuable?.salesOrders === true; }
  // The Receiving Report scopes likewise (403 FABRIC_RECEIVING_REPORT_ACCESS_REQUIRED / _SENSITIVE_ACCESS_REQUIRED otherwise).
  get canGrantReceivingReport() { return this.issuable?.receivingReport === true; }
  get canGrantReceivingReportSensitive() { return this.canGrantReceivingReport && this.issuable?.receivingReportSensitive === true; }
  // The Issuance scopes likewise (403 FABRIC_ISSUANCE_ACCESS_REQUIRED / _SENSITIVE_ACCESS_REQUIRED otherwise).
  get canGrantIssuance() { return this.issuable?.issuance === true; }
  get canGrantIssuanceSensitive() { return this.canGrantIssuance && this.issuable?.issuanceSensitive === true; }
  // The datasets a key may be given: sales and inventory as /features lists them (without the panel's check: both), and the
  // Customer Ledger, Purchase Orders and Sales Orders only for someone who may issue them.
  get datasetScopes() {
    return FabricApiPanel.DATASET_SCOPES.filter(([ds]) => (ds === "customerLedger" ? this.canGrantCustomerLedger
      : ds === "purchaseOrders" ? this.canGrantPurchaseOrders
      : ds === "salesOrders" ? this.canGrantSalesOrders
      : ds === "receivingReport" ? this.canGrantReceivingReport
      : ds === "issuance" ? this.canGrantIssuance
      : (ds === "sales" || ds === "inventory") && (this.f.datasetAllowed ? this.f.datasetAllowed(ds) : true)));
  }
  esc(v) { return this.view.escape(v ?? ""); }
  api(method, path, body) { return this.adapter.request(method, `/fabric/api-tokens${path}`, body); }
  message(error) {
    const code = error?.cause?.serverCode || error?.code;
    const text = FabricApiPanel.CODES[code] || (typeof StorageError === "function" && StorageError.describe ? StorageError.describe(error)?.message : "") || "That didn't work.";
    return `${text}${error?.requestId ? ` (reference ${error.requestId})` : ""}`;
  }
  date(iso, fallback = "Never") { if (!iso) return fallback; const d = new Date(iso); return Number.isNaN(d.getTime()) ? "—" : this.esc(d.toLocaleDateString(undefined, { dateStyle: "medium" })); }
  dateTime(iso, fallback = "Never") { if (!iso) return fallback; const d = new Date(iso); return Number.isNaN(d.getTime()) ? "—" : this.esc(d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })); }
  overlayRoot() { return typeof document !== "undefined" ? document.querySelector("#overlay-root") : null; }
  focus(selector) { if (typeof document !== "undefined") document.querySelector(selector)?.focus?.(); }

  // ---- Loading: the list and the activity together (on entry and Refresh), or the activity alone (Activity → Refresh). No polling.
  ensure() { if (this.tab !== "docs" && !this.items && !this.loading && !this.error) this.load(); }
  refresh() { this.items = null; this.events = null; this.error = ""; this.activityError = ""; this.load(); }
  async load() {
    if (this.loading) return;
    const seq = this.seq; this.loading = true; this.f.redraw();
    try {
      const [list, activity] = await Promise.all([this.api("GET", ""), this.api("GET", "/activity")]);
      if (seq !== this.seq) return;
      this.items = Array.isArray(list?.tokens) ? list.tokens : [];
      this.listScope = list?.scope === "all" || list?.scope === "own" ? list.scope : "";
      this.issuable = list?.issuable && typeof list.issuable === "object" ? list.issuable : null;
      // keysViewable: the server keeps encrypted copies of new keys, so an owner can see their own key in its details.
      this.keysViewable = list?.keysViewable === true;
      this.events = Array.isArray(activity?.items) ? activity.items : []; this.error = "";
    } catch (error) { if (seq !== this.seq) return; this.error = this.message(error); }
    finally { if (seq === this.seq) this.loading = false; }
    this.f.redraw();
  }
  // One GET /activity: refused requests are logged after the list was loaded, so they only show after this (or a full Refresh).
  async refreshActivity() {
    if (this.activityLoading || this.loading) return;
    const seq = this.seq; this.activityLoading = true; this.activityError = ""; this.f.redraw();
    try {
      const activity = await this.api("GET", "/activity");
      if (seq !== this.seq) return;
      this.events = Array.isArray(activity?.items) ? activity.items : [];
    } catch (error) { if (seq !== this.seq) return; this.activityError = this.message(error); }
    finally { if (seq === this.seq) this.activityLoading = false; }
    this.f.redraw();
  }

  // ---- Body: toolbar, tab strip, then the chosen tab
  toolbarHtml() {
    // The same toolbar on every tab (nothing moves when switching): on Documentation, Refresh keeps its place but is hidden and
    // out of the tab order; the active-key count stays.
    const docs = this.tab === "docs", activity = this.tab === "activity", busy = this.loading || (activity && this.activityLoading);
    const refresh = docs ? `<button type="button" class="fx-btn fx-api__placeholder" disabled aria-hidden="true" tabindex="-1">${icon("refresh")}<span>Refresh</span></button>` : `<button type="button" class="fx-btn" data-action="${activity ? "fabric-api-activity-refresh" : "fabric-api-refresh"}" data-focus-key="api-refresh" ${busy ? 'disabled aria-busy="true"' : ""} aria-description="${activity ? "Load the latest activity" : "Reload the keys and their activity"}">${icon("refresh")}<span>${busy ? "Refreshing…" : "Refresh"}</span></button>`;
    const count = Array.isArray(this.items) ? this.items.filter((t) => t.status === "active").length : null;
    const context = `<span class="fx-toolbar__context"${count === null ? ' aria-hidden="true"' : ""}><span class="fx-toolbar__label">Active keys</span> <strong>${count === null ? "–" : count.toLocaleString()}</strong></span>`;
    return `<div class="fx-toolbar fx-api__toolbar" role="toolbar" aria-label="API keys"><button type="button" class="fx-btn" data-action="fabric-api-new">${icon("plus")}<span>Create key</span></button>${refresh}<span class="fx-sep" aria-hidden="true"></span><span class="fx-api__note">${icon("lock")}<span>Read-only keys for Sales and Inventory</span></span><span class="fx-toolbar__spacer"></span>${context}</div>`;
  }
  tabsHtml() {
    return `<div class="fx-tabs fx-api__tabs apitok-tabs fabric-tabs" role="tablist" aria-label="API Management sections">${FabricApiPanel.TABS.map(([id, label]) => {
      const on = id === this.tab, n = id === "tokens" && Array.isArray(this.items) ? ` (${this.items.length})` : "";
      return `<button type="button" role="tab" id="fabric-atab-${id}" data-action="fabric-api-tab" data-tab="${id}" aria-selected="${on}" aria-controls="fabric-api-body" tabindex="${on ? 0 : -1}" class="fx-tab${on ? " is-active active" : ""}" data-text="${label}${n}">${label}${n}</button>`;
    }).join("")}</div>`;
  }
  html() {
    let body;
    if (this.tab === "docs") body = typeof FabricApiDocs === "object" ? FabricApiDocs.html((v) => this.esc(v), window.location.origin) : "";
    else if (this.error && !this.items) body = `<div class="fx-status fx-status--error" role="alert"><span class="fx-status__msg"><strong>Fabric API keys couldn't be loaded.</strong> ${this.esc(this.error)}</span><button type="button" class="fx-btn" data-action="fabric-api-refresh" data-focus-key="retry">${icon("refresh")}<span>Try again</span></button></div>`;
    else if (!this.items) body = this.f.skeleton(6, 3);
    else body = this.tab === "activity" ? this.activityHtml() : this.tokensHtml();
    return `<section class="fx-api fabric-api fx-api--${this.tab}" aria-label="API Management">${this.toolbarHtml()}${this.tabsHtml()}<div id="fabric-api-body" class="fx-api__panel" role="tabpanel" aria-labelledby="fabric-atab-${this.tab}">${body}</div></section>`;
  }
  // Datasets first, then the sensitive badge (warning tone); an unknown scope shows as its (escaped) name.
  scopeBadges(scopes) {
    const list = Array.isArray(scopes) ? scopes.filter((s) => typeof s === "string") : [];
    const order = (s) => (FabricApiPanel.SENSITIVE_SCOPES.has(s) ? 1 : 0);
    return [...list].sort((a, b) => order(a) - order(b)).map((s) => `<span class="account-badge ${FabricApiPanel.SENSITIVE_SCOPES.has(s) ? "is-warn fabric-sensitive" : ""}">${this.esc(FabricApiPanel.SCOPES[s] || s)}</span>`).join(" ") || `<span class="fx-null" title="No value" aria-label="No value">—</span>`;
  }
  tokensHtml() {
    const items = this.items || [];
    const who = !this.ownershipKnown ? "Every Fabric API key, whoever created it; any Fabric API administrator can revoke any key."
      : this.oversight ? "Every Fabric API key, whoever created it: you oversee them all and can revoke any key."
      : "Your Fabric API keys: you can revoke only the keys you created.";
    const note = `<p class="fx-status fx-status--info fx-api__intro" role="note"><span class="fx-status__msg">${who} Keys read only the datasets they were given through <code>/api/v1/external/fabric/…</code>, never boards, and stop working as soon as their owner loses Fabric Data access.</span></p>`;
    if (!items.length) return `${note}<div class="fx-grid__empty fx-api__empty"><strong>No Fabric API keys yet</strong><span>Create one per integration (Power BI, Power Automate, n8n or a script).</span></div>`;
    const rows = items.map((t) => {
      const [label, tone] = FabricApiPanel.STATUS[t.status] || [t.status || "Unknown", "muted"];
      const revoked = t.status === "revoked" && t.revokedBy?.name ? ` <small class="fx-api__sub">by ${this.esc(t.revokedBy.name)}</small>` : "";
      const requests = Number.isFinite(Number(t.requestCount)) ? Number(t.requestCount).toLocaleString() : "—";
      const details = `<button type="button" class="fx-btn fx-btn--sm" data-action="fabric-api-details" data-id="${this.esc(t.id)}" data-focus-key="details-${this.esc(t.id)}" aria-label="Connection details of ${this.esc(t.name)}">Connection details</button>`;
      const action = `${details}${this.canRevoke(t) ? ` <button type="button" class="fx-btn fx-btn--danger fx-btn--sm" data-action="fabric-api-revoke" data-id="${this.esc(t.id)}" data-focus-key="revoke-${this.esc(t.id)}" aria-label="Revoke ${this.esc(t.name)}">Revoke</button>` : ""}`;
      return `<tr><th class="fx-grid__frozen" scope="row" data-label="Name"><strong>${this.esc(t.name)}</strong>${t.description ? `<small class="fx-api__sub" title="${this.esc(t.description)}">${this.esc(t.description)}</small>` : ""}</th><td data-label="Prefix" class="fx-api__mono"><code>${this.esc(t.prefix)}…</code></td><td data-label="Datasets">${this.scopeBadges(t.scopes)}</td><td data-label="Status"><span class="account-badge fx-api__status is-${tone}">${this.esc(label)}</span>${revoked}</td><td data-label="Owner">${this.ownerHtml(t)}</td><td data-label="Created">${this.date(t.createdAt)}</td><td data-label="Expires">${t.status === "revoked" ? "—" : this.date(t.expiresAt)}</td><td data-label="Last used">${this.dateTime(t.lastUsedAt)}</td><td data-label="Requests" class="fx-grid__num fabric-num">${requests}</td><td data-label="" class="fx-api__actions">${action}</td></tr>`;
    }).join("");
    // With only a few keys the grid still fills the pane; a short hint sits in its empty area instead of a blank page.
    const hint = items.length < 6 ? `<div class="fx-api__gridhint"><span>${items.length === 1 ? "1 key" : `${items.length} keys`}. Create one key per integration (Power BI, Power Automate, n8n or a script), so each can be revoked on its own.</span><button type="button" class="fx-btn" data-action="fabric-api-new" data-focus-key="api-new-hint">${icon("plus")}<span>Create key</span></button></div>` : "";
    return `${note}<div class="fx-grid fx-api__grid${hint ? " has-hint" : ""}" role="region" aria-label="Fabric API keys" tabindex="0"><table class="fx-grid__table fabric-api-tokens"><thead><tr><th class="fx-grid__frozen">Name</th><th>Prefix</th><th>Datasets</th><th>Status</th><th>Owner</th><th>Created</th><th>Expires</th><th>Last used</th><th class="fx-grid__num">Requests</th><th><span class="sr-only">Actions</span></th></tr></thead><tbody>${rows}</tbody></table>${hint}</div>`;
  }
  activityHtml() {
    const events = this.events || [];
    const error = this.activityError ? `<div class="fx-status fx-status--error" role="alert"><span class="fx-status__msg"><strong>The activity couldn't be refreshed.</strong> ${this.esc(this.activityError)}</span></div>` : "";
    const scope = this.ownershipKnown && !this.oversight ? "The latest audit entries for your Fabric API keys" : "The latest entries of the Fabric key audit log";
    const note = `<p class="fx-status fx-status--info fx-api__intro" role="note"><span class="fx-status__msg">${scope}: created, revoked, and refused or failed requests. It doesn't update by itself: use Refresh to see the newest entries.</span></p>`;
    if (!events.length) return `${note}${error}<div class="fx-grid__empty fx-api__empty"><span>No Fabric API key events yet.</span></div>`;
    const who = (p) => (p ? this.esc(p.name || "A former user") : `<span class="fx-null" title="No value" aria-label="No value">—</span>`);
    const rows = events.map((e) => `<tr><th class="fx-grid__frozen" scope="row" data-label="When">${this.dateTime(e.at, "—")}</th><td data-label="Event"><span class="account-badge is-${FabricApiPanel.FAILURES.has(e.action) ? "warn" : "ok"}">${this.esc(FabricApiPanel.EVENTS[e.action] || e.action)}</span>${e.count > 1 ? ` <small class="fx-api__sub" data-view-count>(${Number(e.count)} times; latest shown)</small>` : ""}${e.reason ? ` <small class="fx-api__sub">(${this.esc(e.reason)})</small>` : ""}</td><td data-label="Key">${e.token ? `<strong>${this.esc(e.token.name || "Unknown key")}</strong>${e.token.prefix ? ` <code class="fx-api__mono">${this.esc(e.token.prefix)}…</code>` : ""}` : "—"}</td><td data-label="By">${who(e.actor || (e.actorName ? { name: e.actorName } : null))}</td><td data-label="Owner">${who(e.owner)}</td></tr>`).join("");
    return `${note}${error}<div class="fx-grid fx-api__grid" role="region" aria-label="Fabric API activity" tabindex="0" ${this.activityLoading ? 'aria-busy="true"' : ""}><table class="fx-grid__table fabric-api-activity"><thead><tr><th class="fx-grid__frozen">When</th><th>Event</th><th>Key</th><th>By</th><th>Owner</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  // ---- Dialogs (fx-dialog inside the app's overlay root, which handles Escape, outside clicks and the focus trap)
  dialogHead(id, title, { close = true } = {}) {
    return `<div class="fx-dialog__head"><h2 id="${id}" class="fx-dialog__title"><span class="fx-dialog__eyebrow">API Management</span>${this.esc(title)}</h2>${close ? `<button type="button" class="fx-btn fx-btn--icon" data-action="close-overlay" aria-label="Close">${icon("close")}</button>` : ""}</div>`;
  }

  // ---- Create key
  localDate(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }
  dateInput(days) { return this.localDate(new Date(Date.now() + days * 86400000)); }
  latestExpiry() {
    if (typeof ApiTokensPanel === "function" && ApiTokensPanel.latestExpiry) return ApiTokensPanel.latestExpiry();
    const now = new Date(), d = new Date(now); d.setUTCFullYear(now.getUTCFullYear() + FabricApiPanel.MAX_YEARS); return new Date(d.getTime() - 2 * 60 * 1000);
  }
  // The end of the chosen local day (clamped to the 5-year limit), or null for a date that isn't offered.
  endOfDay(value) {
    const text = String(value || ""), max = this.localDate(this.latestExpiry());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || text < this.dateInput(1) || text > max) return null;
    const [y, m, d] = text.split("-").map(Number), at = new Date(y, m - 1, d, 23, 59, 59);
    if (Number.isNaN(at.getTime()) || at.getDate() !== d) return null;
    const latest = this.latestExpiry();
    return (at > latest ? latest : at).toISOString();
  }
  showCreate(error = "", values = {}) {
    const chosen = Array.isArray(values.datasets) ? values.datasets : this.datasetScopes.map(([ds]) => ds).filter((ds) => FabricApiPanel.DEFAULT_DATASETS.includes(ds));
    const datasets = this.datasetScopes.map(([ds, scope, label]) => `<label class="fx-api__check"><input type="checkbox" name="ds-${ds}" value="${ds}" ${chosen.includes(ds) ? "checked" : ""}> <span>${label}</span> <code class="fx-api__scope">${scope}</code></label>`).join("");
    const sensitive = this.canGrantSensitive ? `<label class="fx-api__check fx-api__check--sensitive"><input type="checkbox" name="sensitive" ${values.sensitive ? "checked" : ""}> <span>Sensitive fields</span> <code class="fx-api__scope">${FabricApiPanel.SENSITIVE_SCOPE}</code><small class="fx-api__hint">Adds the restricted cost and price fields of the chosen datasets (listed in Documentation). Only for integrations that need them.</small></label>` : "";
    const ledgerSensitive = this.canGrantCustomerLedgerSensitive ? `<label class="fx-api__check fx-api__check--sensitive"><input type="checkbox" name="ledgerSensitive" ${values.ledgerSensitive ? "checked" : ""}> <span>Customer Ledger sensitive fields</span> <code class="fx-api__scope">${FabricApiPanel.LEDGER_SENSITIVE_SCOPE}</code><small class="fx-api__hint">Adds the Customer Ledger's restricted fields (listed in Documentation). Only with Customer Ledger; Sensitive fields above never include them.</small></label>` : "";
    const poSensitive = this.canGrantPurchaseOrdersSensitive ? `<label class="fx-api__check fx-api__check--sensitive"><input type="checkbox" name="poSensitive" ${values.poSensitive ? "checked" : ""}> <span>Purchase Orders sensitive fields</span> <code class="fx-api__scope">${FabricApiPanel.PO_SENSITIVE_SCOPE}</code><small class="fx-api__hint">Adds the Purchase Orders restricted fields: contacts, staff logins and vendor addresses (listed in Documentation). Only with Purchase Orders; Sensitive fields above never include them.</small></label>` : "";
    const rrSensitive = this.canGrantReceivingReportSensitive ? `<label class="fx-api__check fx-api__check--sensitive"><input type="checkbox" name="rrSensitive" ${values.rrSensitive ? "checked" : ""}> <span>Receiving Report sensitive field</span> <code class="fx-api__scope">${FabricApiPanel.RR_SENSITIVE_SCOPE}</code><small class="fx-api__hint">Adds the Receiving Report's restricted field: the assigned staff login (listed in Documentation). Only with Receiving Report; no other sensitive choice includes it.</small></label>` : "";
    const issSensitive = this.canGrantIssuanceSensitive ? `<label class="fx-api__check fx-api__check--sensitive"><input type="checkbox" name="issSensitive" ${values.issSensitive ? "checked" : ""}> <span>Issuance sensitive fields</span> <code class="fx-api__scope">${FabricApiPanel.ISS_SENSITIVE_SCOPE}</code><small class="fx-api__hint">Adds the Issuance restricted fields: the two free-text fields and one unclassified field (listed in Documentation). Only with Issuance; no other sensitive choice includes them.</small></label>` : "";
    this.view.overlay(`<form class="fx-dialog fx-api-dialog" role="dialog" aria-modal="true" data-action="fabric-api-create-form" aria-labelledby="fabric-api-new-title">${this.dialogHead("fabric-api-new-title", "Create API key")}
      <div class="fx-dialog__body"><p class="fx-api__lead">The key reads the Fabric datasets you choose, read-only. It can't reach boards.</p>
      <div class="fx-api__form">
      <label class="fx-api__field"><span class="fx-field__label">Name</span><input class="fx-input" name="name" required maxlength="100" autocomplete="off" value="${this.esc(values.name || "")}" placeholder="For example: Power BI sales report"></label>
      <label class="fx-api__field"><span class="fx-field__label">Description <small>(optional)</small></span><input class="fx-input" name="description" maxlength="500" autocomplete="off" value="${this.esc(values.description || "")}"></label>
      <label class="fx-api__field"><span class="fx-field__label">Expires on</span><input class="fx-input" type="date" name="expires" required min="${this.dateInput(1)}" max="${this.localDate(this.latestExpiry())}" value="${this.esc(values.expires || this.dateInput(90))}" aria-describedby="fabric-api-expiry-help"><small id="fabric-api-expiry-help" class="fx-api__hint">Any date from tomorrow up to ${FabricApiPanel.MAX_YEARS} years from today.</small></label>
      <fieldset class="fx-fieldgroup fx-api__scopes" aria-describedby="fabric-api-scope-help"><legend class="fx-fieldgroup__legend">Datasets (choose at least one)</legend>${datasets}${sensitive}${ledgerSensitive}${poSensitive}${rrSensitive}${issSensitive}<small id="fabric-api-scope-help" class="fx-api__hint">Every key is read-only.</small></fieldset>
      </div><p class="fx-api-dialog__error apitok-error" role="alert">${this.esc(error)}</p></div>
      <div class="fx-dialog__foot"><button type="button" class="fx-btn" data-action="close-overlay">Cancel</button><button type="submit" class="fx-btn fx-btn--primary">Create key</button></div></form>`, "apitok-overlay fx-api-overlay");
    this.focus('[data-action="fabric-api-create-form"] input[name="name"]');
  }
  async submitCreate(form) {
    const el = form.elements, datasets = this.datasetScopes.filter(([ds]) => Boolean(el[`ds-${ds}`]?.checked));
    const values = { name: String(el.name?.value || "").trim(), description: String(el.description?.value || "").trim(), expires: el.expires?.value, sensitive: Boolean(this.canGrantSensitive && el.sensitive?.checked), ledgerSensitive: Boolean(this.canGrantCustomerLedgerSensitive && el.ledgerSensitive?.checked), poSensitive: Boolean(this.canGrantPurchaseOrdersSensitive && el.poSensitive?.checked), rrSensitive: Boolean(this.canGrantReceivingReportSensitive && el.rrSensitive?.checked), issSensitive: Boolean(this.canGrantIssuanceSensitive && el.issSensitive?.checked) };
    const picked = datasets.map(([ds]) => ds);
    const say = (text) => { const out = form.querySelector(".apitok-error"); if (out) out.textContent = text; };
    if (!values.name) { say("Give the key a name."); return; }
    if (!datasets.length) { say("Choose at least one dataset: Sales or Inventory."); return; }
    if (values.sensitive && !picked.includes("sales") && !picked.includes("inventory")) { say("Sensitive fields apply to Sales or Inventory: choose one of them, or clear Sensitive fields."); return; }
    if (values.ledgerSensitive && !picked.includes("customerLedger")) { say("Customer Ledger sensitive fields need Customer Ledger: choose it, or clear them."); return; }
    if (values.poSensitive && !picked.includes("purchaseOrders")) { say("Purchase Orders sensitive fields need Purchase Orders: choose it, or clear them."); return; }
    if (values.rrSensitive && !picked.includes("receivingReport")) { say("The Receiving Report sensitive field needs Receiving Report: choose it, or clear it."); return; }
    if (values.issSensitive && !picked.includes("issuance")) { say("Issuance sensitive fields need Issuance: choose it, or clear them."); return; }
    const expiresAt = this.endOfDay(values.expires);
    if (!expiresAt) { say(`Choose an expiry date from tomorrow up to ${FabricApiPanel.MAX_YEARS} years from today.`); return; }
    const body = { name: values.name, scopes: [...datasets.map(([, scope]) => scope), ...(values.sensitive ? [FabricApiPanel.SENSITIVE_SCOPE] : []), ...(values.ledgerSensitive ? [FabricApiPanel.LEDGER_SENSITIVE_SCOPE] : []), ...(values.poSensitive ? [FabricApiPanel.PO_SENSITIVE_SCOPE] : []), ...(values.rrSensitive ? [FabricApiPanel.RR_SENSITIVE_SCOPE] : []), ...(values.issSensitive ? [FabricApiPanel.ISS_SENSITIVE_SCOPE] : [])], expiresAt };
    if (values.description) body.description = values.description;
    const button = form.querySelector(".fx-btn--primary"); if (button) button.disabled = true;
    try { const result = await this.api("POST", "", body); this.reveal(result); }
    catch (error) { say(this.message(error)); if (button) button.disabled = false; }
  }
  // The one time a secret is shown: only as the value of #fabric-api-secret. Escape and outside clicks don't close it
  // (data-keep-open); "I've saved it" clears the input, then closes.
  reveal(result) {
    const secret = typeof result?.secret === "string" ? result.secret : "";
    const t = result?.token || {};
    const root = this.overlayRoot(); if (!root) return;
    root.innerHTML = `<div class="overlay apitok-overlay fx-api-overlay" data-keep-open="1"><div class="fx-dialog fx-api-dialog apitok-modal" role="dialog" aria-modal="true" aria-labelledby="fabric-api-reveal-title">${this.dialogHead("fabric-api-reveal-title", "API key created", { close: false })}
      <div class="fx-dialog__body">${this.keysViewable === true
        ? `<div class="fx-status fx-status--warn" role="status" data-key-note="viewable"><span class="fx-status__msg"><strong>Copy this key now.</strong> Keep it in a secure backend or an approved secret store, never in public JavaScript, an address or a shared file. Closing this window forgets it here. You, and only you, can see it again in the key's details until the key is revoked.</span></div>`
        : `<div class="fx-status fx-status--warn" role="status"><span class="fx-status__msg"><strong>Copy this key now. It is shown once: you won't see it again.</strong> Keep it in a secure backend or an approved secret store, never in public JavaScript, an address or a shared file. Closing this window forgets it.</span></div>`}
      <div class="fx-api__secret apitok-secret"><input id="fabric-api-secret" class="fx-field__value fx-field__value--key" type="text" readonly spellcheck="false" autocomplete="off" aria-label="Your Fabric API key" value="${this.esc(secret)}"><button type="button" class="fx-btn" data-action="fabric-api-copy">${icon("copy")}<span>Copy key</span></button></div>
      <dl class="fx-api__review apikey-review"><div><dt>Name</dt><dd>${this.esc(t.name)}</dd></div><div><dt>Expires</dt><dd>${this.dateTime(t.expiresAt, "—")}</dd></div><div><dt>Datasets</dt><dd>Read-only · ${this.scopeBadges(t.scopes)}</dd></div></dl>
      ${this.connectionHtml(t)}</div>
      <div class="fx-dialog__foot"><button type="button" class="fx-btn fx-btn--primary" data-action="fabric-api-done">I've saved it</button></div></div></div>`;
    const input = typeof document !== "undefined" ? document.querySelector("#fabric-api-secret") : null;
    input?.focus?.(); input?.select?.();
  }
  async copySecret(button) {
    const input = typeof document !== "undefined" ? document.querySelector("#fabric-api-secret") : null;
    const secret = input?.value || "";
    if (!secret) return;
    try { await navigator.clipboard.writeText(secret); }
    catch { input.select(); try { document.execCommand("copy"); } catch { this.view.toast("Select the key and copy it"); return; } }
    const label = button?.querySelector?.("span"); if (label) label.textContent = "Copied"; else if (button) button.textContent = "Copied";
    this.view.toast("Fabric API key copied");
  }
  done() {
    const input = typeof document !== "undefined" ? document.querySelector("#fabric-api-secret") : null;
    if (input) { input.value = ""; input.setAttribute?.("value", ""); }
    this.view.closeOverlay(); this.refresh();
  }

  // ---- Connection details: a new key's dialog and Connection details on an existing key. Addresses, rules and a placeholder for
  // the key, never a secret (an existing key's secret isn't known here at all). The addresses use this server's own origin, as the
  // Documentation and the board keys' details do (ApiTokensPanel.endpoint).
  // The numbers are the server's: validation.js LIMITS (recordPageMax 200, recordPageDefault 100, maxDays 92, defaultDays 30),
  // datasets.js (Sales always windowed; Inventory's window optional while it is small; sort=entryNo needs company, no dates),
  // external-fabric.js FABRIC_RATE (60 a minute, FABRIC_API_RATE_PER_MINUTE), fabric/router.js (30 per 10 s, 3 at once).
  static LIMITS = Object.freeze({ pageMax: 200, pageDefault: 100, maxDays: 92, defaultDays: 30, perMinute: 60, burst: 30, burstSeconds: 10, inFlight: 3 });
  base() { return `${window.location.origin}/api/v1/external/fabric`; }
  datasetsOf(t) { const scopes = Array.isArray(t?.scopes) ? t.scopes : []; return FabricApiPanel.DATASET_SCOPES.filter(([, scope]) => scopes.includes(scope)); }
  urlsOf(ds) { return { schema: `${this.base()}/${ds}/schema`, records: `${this.base()}/${ds}/records`, export: `${this.base()}/${ds}/export` }; }
  copyButton(value, label, text = "Copy") { return `<button type="button" class="fx-btn fx-btn--sm" data-action="fabric-api-copy-value" data-copy="${this.esc(value)}" data-label="${this.esc(label)}" aria-label="Copy ${this.esc(label)}">${icon("copy")}<span>${this.esc(text)}</span></button>`; }
  // "GET <url>" with Copy (the address alone), like the board keys' endpoint rows.
  endpointRow(label, url, copyLabel) { return `<div class="fx-api-conn__row"><dt>${this.esc(label)}</dt><dd><code><span class="fx-api-conn__verb">GET</span> ${this.esc(url)}</code>${this.copyButton(url, copyLabel)}</dd></div>`; }
  // Plain text for "Copy connection details": datasets, full addresses and the rules. A placeholder stands for the key.
  connectionText(t) {
    const L = FabricApiPanel.LIMITS, base = this.base(), datasets = this.datasetsOf(t);
    const sensitive = Array.isArray(t?.scopes) && t.scopes.includes(FabricApiPanel.SENSITIVE_SCOPE);
    const lines = [`JARC Fabric API: ${t?.name || "API key"}${t?.prefix ? ` (${t.prefix}…)` : ""}, read-only`, "",
      "Method: GET (read-only)",
      "Header: Authorization: Bearer <your API key>",
      "Never put the key in the URL: it is refused with 400 TOKEN_IN_QUERY. Keep it in a secret store or a secure property.", "",
      "Base URL (a prefix, not callable by itself: add /{dataset}/export, /{dataset}/schema or /{dataset}/records):", `  ${base}`, "",
      "Authorized datasets:"];
    for (const [ds, scope, label] of datasets) { const u = this.urlsOf(ds); lines.push(`  ${label} (dataset ID: ${ds}, scope ${scope})`, `    Schema:  GET ${u.schema}`, `    Export:  GET ${u.export}   (primary: every row, the full history)`, `    Records: GET ${u.records}   (advanced: one page)`); }
    if (!datasets.length) lines.push("  None: this key has no dataset scope.");
    if (datasets.some(([ds]) => ds === "customerLedger")) lines.push(`  Customer Ledger sensitive fields: ${t.scopes.includes(FabricApiPanel.LEDGER_SENSITIVE_SCOPE) ? "included (fabric.customerLedger.sensitive.read), while the key's owner may still see them" : "not included"}`);
    if (datasets.some(([ds]) => ds === "purchaseOrders")) lines.push(`  Purchase Orders sensitive fields: ${t.scopes.includes(FabricApiPanel.PO_SENSITIVE_SCOPE) ? "included (fabric.purchaseOrders.sensitive.read), while the key's owner may still see them" : "not included"}`);
    if (datasets.some(([ds]) => ds === "receivingReport")) lines.push(`  Receiving Report sensitive field: ${t.scopes.includes(FabricApiPanel.RR_SENSITIVE_SCOPE) ? "included (fabric.receivingReport.sensitive.read), while the key's owner may still see it" : "not included"}`);
    if (datasets.some(([ds]) => ds === "issuance")) lines.push(`  Issuance sensitive fields: ${t.scopes.includes(FabricApiPanel.ISS_SENSITIVE_SCOPE) ? "included (fabric.issuance.sensitive.read), while the key's owner may still see them" : "not included"}`);
    lines.push(`  Sensitive fields: ${sensitive ? "included (fabric.sensitive.read), while the key's owner may still see them" : "not included"}`,
      `  Status of the key's datasets: GET ${base}/status`, "",
      "Primary: all data (the full history, not the default window):",
      `  GET ${base}/{dataset}/export with no dateFrom/dateTo streams every row the key may read as NDJSON (one JSON object per line):`,
      "  earliest to latest date, future-dated rows included, then the rows without a date. No page size, no date limit.",
      "  Complete ONLY when the last line is {\"type\":\"end\",\"complete\":true}. No end line = incomplete (a failure, never success).",
      "  A response stops after 10 minutes with \"complete\":false: continue with cursor=<its cursor>, or resumeFrom=<its resumeFrom>",
      "  after 400 CURSOR_EXPIRED, and keep each row id once. One export per key at a time (429 EXPORT_IN_PROGRESS: wait Retry-After).", "",
      "Advanced: paging through /records (one window at a time; a last page finishes only that query, never the full history):",
      `  limit: 1 to ${L.pageMax} rows per page (${L.pageDefault} by default). Use limit=${L.pageMax}.`,
      "  Leave cursor out of the first request. While pagination.hasMore is true, repeat the same request with cursor=<pagination.nextCursor>.",
      "  A refused cursor (400 VALIDATION_ERROR, for example after a server restart): start again from the first page.",
      "  That query is finished only when a page says hasMore: false (pagination.complete: true). hasMore: true without a nextCursor can't be continued: treat it as incomplete.", "",
      "Dates:",
      `  dateFrom and dateTo: YYYY-MM-DD, UTC days, both inclusive, at most ${L.maxDays} days per request. Read longer periods in slices.`,
      `  Sales is always windowed: without dates the server uses the ${L.defaultDays} days ending at the newest data (see the response's window; pagination.windowIsDefault is true). That is NOT all the data.`,
      "  Inventory: the same, except that while GET /status reports it as small, leaving the dates out returns every row.",
      "  Inventory sort=entryNo needs company (company=~ for none) and refuses dateFrom and dateTo.", "",
      "Other parameters: q, sort, dir (asc or desc), fields (a comma list from the schema) and the schema's filters. Anything else answers 400 VALIDATION_ERROR.",
      "Response: { dataset, mode, fields, items: [{ id, values }], pagination: { limit, hasMore, nextCursor, complete, window, windowIsDefault }, window, sort }", "",
      "Rate limits (per key):",
      `  ${L.perMinute} requests per minute unless an administrator set another limit (X-RateLimit-Limit, X-RateLimit-Remaining and X-RateLimit-Reset say), at most ${L.burst} requests in ${L.burstSeconds} seconds, and ${L.inFlight} requests at the same time.`,
      "  On 429 RATE_LIMITED or 503 FABRIC_BUSY, wait the Retry-After seconds, then retry. Fetch pages one after another.");
    return lines.join("\n");
  }
  connectionHtml(t) {
    const L = FabricApiPanel.LIMITS, base = this.base(), datasets = this.datasetsOf(t), c = (x) => `<code>${this.esc(x)}</code>`;
    const cards = datasets.map(([ds, scope, label]) => { const u = this.urlsOf(ds); return `<li class="fx-api-conn__ds"><div class="fx-api-conn__name"><strong>${this.esc(label)}</strong><span>Dataset ID ${c(ds)}${this.copyButton(ds, `${label} dataset ID`, "Copy ID")}</span></div><dl class="fx-api-conn__list">${this.endpointRow("Schema endpoint", u.schema, `${label} schema endpoint`)}${this.endpointRow("Export endpoint (primary: every row)", u.export, `${label} export endpoint`)}${this.endpointRow("Records endpoint (advanced: one page)", u.records, `${label} records endpoint`)}</dl></li>`; }).join("");
    return `<section class="fx-api-conn" aria-labelledby="fabric-api-conn-title"><div class="fx-api-conn__head"><h3 id="fabric-api-conn-title">Authorized datasets and endpoints</h3><button type="button" class="fx-btn fx-btn--sm" data-action="fabric-api-copy-conn" data-copy="${this.esc(this.connectionText(t))}">${icon("copy")}<span>Copy connection details</span></button></div>
      <dl class="fx-api-conn__list"><div class="fx-api-conn__row"><dt>Base URL <small>(prefix)</small></dt><dd><code>${this.esc(base)}</code>${this.copyButton(base, "Base URL")}</dd></div><div class="fx-api-conn__row"><dt>Header</dt><dd><code>Authorization: Bearer &lt;your API key&gt;</code>${this.copyButton("Authorization: Bearer <your API key>", "Header")}</dd></div></dl>
      <p class="fx-api-conn__prefix" role="note">The base URL is a prefix, not callable by itself (it answers 404): add ${c("/{dataset}/export")}, ${c("/{dataset}/records")} or ${c("/{dataset}/schema")}, as in the endpoints below.</p>
      ${cards ? `<ul class="fx-api-conn__datasets">${cards}</ul>` : `<p class="fx-api-conn__prefix">This key has no dataset scope.</p>`}
      <ul class="fx-api-conn__rules"><li>${c("GET")} only, with the key in the ${c("Authorization")} header. A key in the URL is refused (${c("400 TOKEN_IN_QUERY")}).</li><li><strong>Primary:</strong> for <strong>all</strong> data (the full history, not the default window), use ${c("GET /{dataset}/export")} with no dates. It is complete only when its last line is ${c('{"type":"end","complete":true}')}; without that line it is incomplete. A response stops after 10 minutes with ${c('"complete":false')} and a cursor: continue from it. One export per key at a time.</li><li><strong>Advanced:</strong> ${c("/records")} gives up to ${L.pageMax} rows per page (${c(`limit=${L.pageMax}`)}). While ${c("pagination.hasMore")} is true, send ${c("pagination.nextCursor")} back as ${c("cursor")}; ${c("hasMore: false")} finishes only that query (that window).</li><li>${c("dateFrom")} and ${c("dateTo")}: ${c("YYYY-MM-DD")}, UTC days, at most ${L.maxDays} days. Sales is always windowed (the ${L.defaultDays} days up to the newest data by default).</li><li>${L.perMinute} requests per minute per key by default, ${L.burst} in ${L.burstSeconds} seconds, ${L.inFlight} at once. On ${c("429")} or ${c("503")}, wait the ${c("Retry-After")} seconds.</li></ul></section>`;
  }
  // An existing key: what it can read and where, never its secret.
  showDetails(t) {
    const [label, tone] = FabricApiPanel.STATUS[t.status] || [t.status || "Unknown", "muted"];
    const ended = t.status !== "active" ? `<div class="fx-status fx-status--warn" role="note"><span class="fx-status__msg"><strong>This key no longer works (${this.esc(label)}).</strong> Requests with it are refused. Create a new key to connect again.</span></div>` : "";
    this.view.overlay(`<div class="fx-dialog fx-api-dialog fx-api-dialog--wide" role="dialog" aria-modal="true" aria-labelledby="fabric-api-details-title">${this.dialogHead("fabric-api-details-title", t.name || "API key")}
      <div class="fx-dialog__body"><dl class="fx-api__review apikey-review"><div><dt>Key</dt><dd><code>${this.esc(t.prefix)}…</code> <span class="account-badge fx-api__status is-${tone}">${this.esc(label)}</span></dd></div><div><dt>Owner</dt><dd>${this.ownerHtml(t)}</dd></div><div><dt>Expires</dt><dd>${t.status === "revoked" ? "Revoked" : this.dateTime(t.expiresAt, "—")}</dd></div><div><dt>Datasets</dt><dd>Read-only · ${this.scopeBadges(t.scopes)}</dd></div></dl>
      ${ended}${this.keyNoteHtml(t)}
      ${this.connectionHtml(t)}</div>
      <div class="fx-dialog__foot"><button type="button" class="fx-btn fx-btn--primary" data-action="close-overlay">Done</button></div></div>`, "apitok-overlay fx-api-overlay");
    this.focus('.fx-api-overlay .fx-dialog__foot [data-action="close-overlay"]');
    if (this.viewsKey(t)) this.loadShownKey(t);
  }
  // ---- The key itself, in a key's details (only while the server keeps encrypted copies: the list's keysViewable). Shown to the
  // key's OWNER only (never through oversight), in full and unmasked, every time the details open: asked from the server on each
  // open (POST /fabric/api-tokens/:id/secret, audited there) and held only as the value of #fabric-api-shown-secret. Never on this
  // object, in the model, in browser storage, in an address or in the page's HTML text, never logged; cleared however the dialog
  // goes (Done, ✕, Escape, a click outside, another window: watchShownKey) or the session ends (forget). An answer that arrives
  // after the dialog closed is dropped. An expired key is shown with an Expired label: viewing never makes it usable.
  viewsKey(t) { return this.keysViewable === true && this.mine(t) && t.status !== "revoked"; }
  keyStatus(kind, tone, title, text) { return `<div class="fx-status fx-status--${tone} fx-api-conn__secret" role="note" data-key-note="${kind}"><span class="fx-status__msg"><strong>${title}</strong> ${text}</span></div>`; }
  // What the details say about the key's value. Without encrypted copies: exactly the text there has always been.
  keyNoteHtml(t) {
    if (this.keysViewable !== true) return `<div class="fx-status fx-status--info fx-api-conn__secret" role="note"><span class="fx-status__msg"><strong>The secret isn't shown again.</strong> It was shown once, when the key was created: use the copy stored then. If it's lost, create a new key and revoke this one.</span></div>`;
    if (!this.mine(t)) return this.keyStatus("owner-only", "info", "Only its owner can view this key.", `The key itself is shown only to ${this.esc(t.owner?.name || "the person who created it")}.`);
    if (t.status === "revoked") return this.keyStatus("revoked", "info", "This key was revoked, so it can't be shown.", "It no longer works.");
    const expired = t.status === "expired" ? `<p class="fx-api-conn__prefix" data-key-expired><span class="account-badge is-muted">Expired</span> This key has expired: requests with it are refused, and viewing it doesn't change that.</p>` : "";
    return `<div class="fx-api__shown" id="fabric-api-shown" data-id="${this.esc(t.id)}">${expired}<div class="fx-api__secret apitok-secret"><input id="fabric-api-shown-secret" class="fx-field__value fx-field__value--key" type="text" readonly spellcheck="false" autocomplete="off" autocapitalize="off" aria-label="Your Fabric API key" aria-describedby="fabric-api-shown-note" value="" placeholder="Loading your key…"><button type="button" class="fx-btn" data-action="fabric-api-copy-key" disabled>${icon("copy")}<span>Copy key</span></button></div><p class="fx-api-conn__prefix" id="fabric-api-shown-note" role="status" aria-live="polite"></p></div>`;
  }
  keyUnavailableHtml(reason) {
    if (reason === "created_before_storage") return this.keyStatus("created_before_storage", "info", "This key can't be shown.", "It was created before JARC kept an encrypted copy of new keys: only a one-way digest of it was stored, so nobody can show it again. It keeps working exactly as before. If you'd like a key you can view here later, you can create a new key. That's your choice: nothing changes unless you do.");
    if (reason === "revoked") return this.keyStatus("revoked", "info", "This key was revoked, so it can't be shown.", "It no longer works.");
    if (reason === "unreadable") return this.keyStatus("unreadable", "warn", "JARC couldn't open the stored copy of this key.", "The key itself keeps working. Use the copy stored when it was created, and tell a JARC administrator that this key can't be shown.");
    if (reason === "owner-only") return this.keyStatus("owner-only", "info", "Only its owner can view this key.", "The key itself is shown only to the person who created it.");
    if (reason === "not_configured") return this.keyStatus("not_configured", "info", "The secret isn't shown again.", "It was shown once, when the key was created: use the copy stored then.");
    // The request itself was refused or never arrived (keyFailure): say which, so nobody takes a busy minute for a lost key.
    if (reason === "rate_limited") return this.keyStatus("rate_limited", "warn", "Too many views in the last minute.", "A key can be shown only a few times a minute. Try again in a minute: close this window, wait, then open the key's details again. The key itself isn't affected.");
    if (reason === "not_found") return this.keyStatus("not_found", "warn", "This key can't be shown.", "It no longer exists, or it isn't one of your keys. Close this window and refresh the list to see your current keys.");
    if (reason === "signed_out") return this.keyStatus("signed_out", "warn", "Your session has ended.", "Sign in to JARC again, then open the key's details once more. The key itself isn't affected.");
    if (reason === "forbidden") return this.keyStatus("forbidden", "warn", "Your JARC account can't view Fabric API keys right now.", "Nothing was shown. If you think this is a mistake, ask a JARC administrator.");
    if (reason === "offline") return this.keyStatus("offline", "warn", "Can't reach the JARC server.", "Check your connection, then close this window and open the key's details again. The key itself isn't affected.");
    return this.keyStatus("error", "warn", "The key couldn't be loaded just now.", "Close this window and open the key's details again to try once more. The key itself isn't affected.");
  }
  // Why a request for the key failed, from the server's own code (cause.serverCode) or the HTTP client's: which note
  // keyUnavailableHtml shows. Anything unrecognised is the general "couldn't be loaded just now".
  keyFailure(error) {
    const code = error?.cause?.serverCode || null, plain = error?.code || null, is = (...codes) => codes.includes(code) || codes.includes(plain);
    if (is("API_KEY_OWNER_ONLY")) return "owner-only";
    if (is("RATE_LIMITED")) return "rate_limited";
    if (is("NOT_FOUND")) return "not_found";
    if (is("UNAUTHENTICATED", "CSRF_INVALID")) return "signed_out";
    if (is("FORBIDDEN", "ACCOUNT_DISABLED", "ACCOUNT_PENDING")) return "forbidden";
    if (is("OFFLINE")) return "offline";
    return "error";
  }
  // Every open starts from an empty field (keyNoteHtml) and asks again: a key shown earlier was cleared when its dialog went
  // (watchShownKey), so a request that fails now leaves no earlier value anywhere: the field is replaced by the note for that
  // failure.
  async loadShownKey(t) {
    const seq = this.seq;
    const box = () => { const el = typeof document !== "undefined" ? document.querySelector("#fabric-api-shown") : null; return el && el.dataset.id === t.id && seq === this.seq ? el : null; };
    let answer = null, reason = "error";
    try { answer = await this.api("POST", `/${encodeURIComponent(t.id)}/secret`, {}); }
    catch (error) { reason = this.keyFailure(error); }
    const el = box();
    if (!el) return; // closed, another key opened, or the session ended meanwhile: the answer is dropped
    const input = el.querySelector("#fabric-api-shown-secret"), button = el.querySelector('[data-action="fabric-api-copy-key"]'), note = el.querySelector("#fabric-api-shown-note");
    if (answer?.available === true && typeof answer.secret === "string" && answer.secret && input) {
      input.value = answer.secret; input.removeAttribute("placeholder");
      this.watchShownKey(input);
      if (button) button.disabled = false;
      if (note) note.textContent = `${t.status === "expired" ? "This key has expired, so it no longer works. " : ""}Shown because you own this key; each time it is shown is recorded in Activity. Keep it in a secure backend or an approved secret store, never in an address, a web page or a shared file.`;
      return;
    }
    el.outerHTML = this.keyUnavailableHtml(answer && answer.available === false && typeof answer.reason === "string" ? answer.reason : reason);
  }
  // The field's value is cleared as soon as the field leaves the page, whatever removed it (✕, Escape, a click outside, another
  // window, a redraw), so the key isn't left on a detached element.
  watchShownKey(input) {
    if (typeof MutationObserver !== "function" || typeof document === "undefined" || !document.body) return;
    const watcher = new MutationObserver(() => { if (input.isConnected) return; input.value = ""; watcher.disconnect(); });
    watcher.observe(document.body, { childList: true, subtree: true });
  }
  async copyShownKey(button) {
    const input = typeof document !== "undefined" ? document.querySelector("#fabric-api-shown-secret") : null;
    const value = input?.value || "";
    if (!value) return;
    try { await navigator.clipboard.writeText(value); }
    catch { input.select(); try { document.execCommand("copy"); } catch { this.view.toast("Select the key and copy it"); return; } }
    const label = button?.querySelector?.("span"); if (label) label.textContent = "Copied"; else if (button) button.textContent = "Copied";
    this.view.toast("Fabric API key copied");
  }
  async copyText(text, label) {
    if (!text) return;
    try { await navigator.clipboard.writeText(text); this.view.toast(`${label} copied`); }
    catch { this.view.toast(`Select the ${label.toLowerCase()} and copy it`); }
  }

  // ---- Revoke (confirm first; focus starts on Cancel)
  showRevoke(t) {
    this.pending = t;
    this.view.overlay(`<form class="fx-dialog fx-api-dialog" role="dialog" aria-modal="true" data-action="fabric-api-revoke-form" aria-labelledby="fabric-api-revoke-title" aria-describedby="fabric-api-revoke-text">${this.dialogHead("fabric-api-revoke-title", `Revoke ${t.name || "this key"}?`)}
      <div class="fx-dialog__body"><div class="fx-status fx-status--warn"><span class="fx-status__msg" id="fabric-api-revoke-text">Anything using this key stops reading Fabric Data immediately. This can't be undone.${t.owner?.name && !this.mine(t) ? ` It belongs to <strong>${this.esc(t.owner.name)}</strong>.` : ""}</span></div>
      <p class="fx-api-dialog__error apitok-error" role="alert"></p></div>
      <div class="fx-dialog__foot"><button type="button" class="fx-btn" data-action="close-overlay">Cancel</button><button type="submit" class="fx-btn fx-btn--danger">Revoke key</button></div></form>`, "apitok-overlay fx-api-overlay");
    this.focus('[data-action="fabric-api-revoke-form"] .fx-dialog__foot [data-action="close-overlay"]');
  }
  async submitRevoke(form) {
    const t = this.pending;
    if (!t) return;
    const button = form.querySelector(".fx-btn--danger"); if (button) button.disabled = true;
    try { await this.api("POST", `/${encodeURIComponent(t.id)}/revoke`, {}); this.pending = null; this.view.closeOverlay(); this.view.toast("Fabric API key revoked"); this.refresh(); }
    catch (error) { const el = form.querySelector(".apitok-error"); if (el) el.textContent = this.message(error); if (button) button.disabled = false; }
  }

  // ---- Events (FabricDataPanel passes every "fabric-api-…" action here)
  onAction(action, target) {
    if (action === "fabric-api-tab") { this.tab = FabricApiPanel.TABS.some(([id]) => id === target.dataset.tab) ? target.dataset.tab : "tokens"; this.f.redraw(); this.ensure(); this.f.focusTab("fabric-atab", this.tab); return; }
    if (action === "fabric-api-refresh") { this.refresh(); return; }
    if (action === "fabric-api-activity-refresh") { this.refreshActivity(); return; }
    if (action === "fabric-api-new") { this.showCreate(); return; }
    if (action === "fabric-api-revoke") { const t = (this.items || []).find((x) => x.id === target.dataset.id); if (t && this.canRevoke(t)) this.showRevoke(t); return; }
    if (action === "fabric-api-details") { const t = (this.items || []).find((x) => x.id === target.dataset.id); if (t) this.showDetails(t); return; }
    if (action === "fabric-api-copy-value") { this.copyText(target.dataset.copy, target.dataset.label || "Value"); return; }
    if (action === "fabric-api-copy-conn") { this.copyText(target.dataset.copy, "Connection details"); return; }
    if (action === "fabric-api-copy") { this.copySecret(target); return; }
    if (action === "fabric-api-copy-key") { this.copyShownKey(target); return; }
    if (action === "fabric-api-done") { this.done(); return; }
    if (action === "fabric-api-copy-example") { const el = document.querySelector(`#fabric-api-example-${CSS.escape(target.dataset.example || "")}`); if (el) navigator.clipboard?.writeText(el.textContent).then(() => this.view.toast("Example copied"), () => this.view.toast("Select the example and copy it")); }
  }
  // Arrow keys, Home and End on the tab strip: FabricDataPanel.onKeydown (".fabric-tabs [role=tab]", roving tabindex).
  onSubmit(action, form) {
    if (action === "fabric-api-create-form") { this.submitCreate(form); return; }
    if (action === "fabric-api-revoke-form") this.submitRevoke(form);
  }
}
